// HCS-14 + ERC-8004 identity on a real network, cheaply: one throwaway agent account gets an HCS-11 profile (HCS-1 file) and an
// account memo, then verifyIdentity walks the loop through the mirror node and must read the profile back. The agent then
// registers itself in the ERC-8004 registry and verifyErc8004 walks registry -> owner -> registration file -> ENS name. The account is
// deleted at the end (balance back to the operator); the profile topic stays (no admin key, by design).
// NETWORK=testnet OPERATOR_KEY=.. TESTNET_OPERATOR_ID=.. npx tsx scripts/identity-smoke.ts [ens-name]
import { AccountDeleteTransaction, PrivateKey, TransactionId } from "@hashgraph/sdk";
import { client, exec, hbarOf, linkOf, log, network, newAccount, operator, waitMirror, mirror } from "../src/hedera.ts";
import { publishIdentity, verifyIdentity } from "../src/identity.ts";
import { registerAgent, verifyErc8004 } from "../src/erc8004.ts";
import { hcs1Assemble } from "../src/hcs14.ts";

if (network === "local") throw new Error("needs a mirror node: run with NETWORK=testnet");
const name = process.argv[2] ?? "identity-smoke.keyring-credit.eth";
const h0 = await hbarOf(operator.id);
const key = PrivateKey.generateECDSA();
const agent = await newAccount("identity smoke agent", 2.5, key);
const sweepOnCrash = async () => { await exec("delete the smoke agent after a failure", new AccountDeleteTransaction().setAccountId(agent.id).setTransferAccountId(operator.id)
  .setTransactionId(TransactionId.generate(agent.id)), [key]); };
process.on("uncaughtException", async (e) => { log(`FAILED: ${e.message}`); await sweepOnCrash(); process.exit(1); });
const id = await publishIdentity(agent, { ensName: name, role: "identity smoke test", topic: "none", model: "none",
  bio: "Throwaway agent proving the HCS-14 / HCS-11 loop on a real network.", capabilities: [] });
log(`UAID ${id.uaid}`);
log(`profile topic ${linkOf("topic", id.profileTopic)}`);
await waitMirror(null);
let v = await verifyIdentity({ name, account: agent.id.toString(), publicKey: key.publicKey.toStringDer(), uaid: id.uaid });
for (let i = 0; i < 10 && !v.checkedProfile; i++) { await new Promise((r) => setTimeout(r, 3000)); v = await verifyIdentity({ name, account: agent.id.toString(), publicKey: key.publicKey.toStringDer(), uaid: id.uaid }); }
log(`verifyIdentity: problems=${JSON.stringify(v.problems)} profileReadFromMirror=${v.checkedProfile}`);
const wrong = await verifyIdentity({ name: `someone-else.${name.split(".").slice(1).join(".")}`, account: agent.id.toString(), publicKey: key.publicKey.toStringDer(), uaid: id.uaid });
log(`same UAID claimed by another ENS name: ${wrong.problems[0] ?? "accepted (BAD)"}`);

const reg = await registerAgent(agent, { ensName: name, description: "identity smoke test agent", profileTopic: id.profileTopic, web: "https://keyring-credit.vercel.app" });
log(`ERC-8004 agent ${reg.agentId}: register ${reg.registerTx}, agentURI ${reg.uriTx}`);
await waitMirror(reg.uriTx);
const e1 = await verifyErc8004({ name, account: agent.id.toString(), erc8004: reg.agentId });
const e2 = await verifyErc8004({ name: `someone-else.${name.split(".").slice(1).join(".")}`, account: agent.id.toString(), erc8004: reg.agentId });
const e3 = await verifyErc8004({ name, account: operator.id.toString(), erc8004: reg.agentId });
log(`verifyErc8004: ${JSON.stringify(e1)}; other ENS name: ${e2[0] ?? "accepted (BAD)"}; other account: ${e3[0] ?? "accepted (BAD)"}`);

// Can HOL tooling read the file? The standards SDK fetches HCS-1 profiles through the Kiloscribe CDN.
const cdn = await fetch(`https://kiloscribe.com/api/inscription-cdn/${id.profileTopic}?network=${network}`, { signal: AbortSignal.timeout(20_000) }).catch((e) => e);
const body = cdn instanceof Response ? await cdn.text() : String(cdn);
let cdnOk = false;
try { cdnOk = JSON.parse(body).uaid === id.uaid; } catch { /* not JSON */ }
log(`Kiloscribe CDN: HTTP ${cdn instanceof Response ? cdn.status : "error"} ${cdnOk ? "returned the profile JSON (HOL tooling can read it)" : `did not return the profile: ${body.slice(0, 120)}`}`);
const t = (await mirror<any>(`/api/v1/topics/${id.profileTopic}`)).body;
const msgs = (await mirror<any>(`/api/v1/topics/${id.profileTopic}/messages?order=asc`)).body.messages.map((m: any) => Buffer.from(m.message, "base64").toString());
log(`mirror reassembly: ${hcs1Assemble(msgs, t.memo).length} bytes, sha256 matches topic memo ${t.memo.slice(0, 16)}…`);

await exec("delete the smoke agent (balance to operator)", new AccountDeleteTransaction().setAccountId(agent.id).setTransferAccountId(operator.id)
  .setTransactionId(TransactionId.generate(agent.id)), [key]);
log(`operator ${h0 / 1e8} -> ${(await hbarOf(operator.id)) / 1e8} HBAR`);
log(v.checkedProfile && !v.problems.length && wrong.problems.length && !e1.length && e2.length && e3.length ? "IDENTITY SMOKE PASSED" : "IDENTITY SMOKE FAILED");
client.close();
