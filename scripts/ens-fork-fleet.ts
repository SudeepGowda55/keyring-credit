// Runs the Fleet calls scripts/e2e.ts makes (publishAgent, setPayment, setRecord, fundAgent, agentEacAll, the lender wallet's
// refusedOnAgents, retire) on a local Sepolia fork, under a fresh random parent owned by a fresh random key. The stand-in agent is a
// real Hedera testnet account with an ECDSA EVM alias (read from the mirror node; no Hedera transaction is sent), so publishAgent
// takes the path an e2e agent takes: its key matches the alias, it gets the status / last-vote role and its writes go through.
//   NETWORK=testnet NO_DOTENV=1 TESTNET_OPERATOR_ID=<alias account> OPERATOR_KEY=<its ECDSA key> ENS_RPC=http://127.0.0.1:8546 \
//     npx tsx scripts/ens-fork-fleet.ts
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentSelfWriter, KEY, paymentTarget, resolveDirectory, UNIVERSAL_RESOLVER, writeAgentSelf } from "../src/ens.ts";
import { erc7930Chain, HEDERA_CHAIN, parseLastVote } from "../src/ensRecords.ts";
import { AGENT_GAS_ETH, Fleet } from "../src/fleet.ts";
import { network, operator } from "../src/hedera.ts";
import { accountEvm } from "../src/identity.ts";

const rpc = process.env.ENS_RPC ?? "http://127.0.0.1:8546";
if (!/127\.0\.0\.1|localhost/.test(rpc)) throw new Error("fork only: ENS_RPC must be a local Sepolia fork");
if (network !== "testnet") throw new Error("NETWORK=testnet: the stand-in agent is read from the testnet mirror node");
const ok = (s: string) => console.log(`ok - ${s}`);
const parent = `kf${Date.now().toString(36)}.eth`;
const fleet = new Fleet(generatePrivateKey(), parent, rpc, process.env.ENS_LOG ?? "/dev/null");
const fund = (a: Address, wei = "0x8AC7230489E80000") => fleet.pub.request({ method: "anvil_setBalance" as any, params: [a, wei] as any });
await fund(fleet.me.address);
await fleet.setup();

// the stand-in agent: this process's operator account and key (an ECDSA alias account), and a throwaway key on a second name
const agent = operator, { evm } = await accountEvm(agent.id.toString());
const agentEvm = privateKeyToAccount(`0x${agent.key.toStringRaw()}`).address;
assert.equal(evm.toLowerCase(), agentEvm.toLowerCase(), "the stand-in account must carry its ECDSA key's EVM alias");
await fund(agentEvm, "0x0"); // as a fresh e2e agent: no Sepolia ETH, so publishAgent funds it
const HBAR = { entries: [erc7930Chain(HEDERA_CHAIN.testnet)], label: "HBAR on Hedera testnet" };
const card = (label: string, key: PrivateKey) => ({ role: `oracle ${label}`, account: agent.id.toString(), topic: "0.0.9999", publicKey: key.publicKey.toStringDer(),
  network: "testnet", uaid: `uaid:aid:fork-fleet;uid=0;registry=self;proto=keyring-credit;nativeId=hedera:testnet:${agent.id}`, key, pay: HBAR });
await fleet.publishAgent("oracle-a", card("oracle-a", agent.key));
const throwaway = PrivateKey.generateECDSA();
await fleet.publishAgent("oracle-b", card("oracle-b", throwaway)); // key does not match the account's alias: no write role, no funding
await fleet.publishAgent("lender", { ...card("lender", agent.key), role: "lender" });
await fleet.publishAgent("liquidator", { ...card("liquidator", throwaway), role: "liquidator" });
await fleet.publishCommittee(["oracle-a", "oracle-b"], 2);

const ra = await fleet.resolverOf(`oracle-a.${parent}`), rb = await fleet.resolverOf(`oracle-b.${parent}`);
assert.equal(ra.toLowerCase(), (await fleet.resolverAddress("agent:oracle-a")).toLowerCase());
assert.equal(rb.toLowerCase(), (await fleet.resolverAddress("agent:oracle-b")).toLowerCase());
assert.equal((await fleet.resolverOf(`committee.${parent}`)).toLowerCase(), fleet.agents.toLowerCase());
assert.equal(fleet.writerOfLabel.get("oracle-a")?.toLowerCase(), agentEvm.toLowerCase());
assert.equal(fleet.writerOfLabel.has("oracle-b"), false);
assert.deepEqual(await fleet.selfRoles(ra, agentEvm), ["status", "last-vote"]);
assert.deepEqual(await fleet.selfRoles(rb, agentEvm), []);
assert.ok((await fleet.pub.getBalance({ address: agentEvm })) > 0n);
const d = await resolveDirectory({ parent, network: "testnet", pub: fleet.pub }).catch((e) => e as Error);
// resolveDirectory on testnet also wants the ERC-8004 records, which this stand-in does not publish: the card reads up to there
assert.match(String((d as Error).message ?? ""), /erc8004\.agentId/);
const t = (label: string, key: string) => fleet.pub.getEnsText({ name: `${label}.${parent}`, key, universalResolverAddress: UNIVERSAL_RESOLVER });
assert.equal(await t("oracle-a", KEY.account), agent.id.toString());
assert.ok(!(await t("oracle-a", KEY.status))); // a newly granted key starts blank
ok(`publishAgent: oracle-a and oracle-b on resolvers of their own (${ra}, ${rb}); committee on the shared one; oracle-a's alias key ${agentEvm} holds status + last-vote and was funded with ${AGENT_GAS_ETH} ETH; oracle-b's non-matching key got nothing`);

await fleet.setPayment("oracle-a", HBAR.entries);
await fleet.setRecord("oracle-b", KEY.context, "set through setRecord");
assert.equal(await t("oracle-b", KEY.context), "set through setRecord");
await fleet.setRecord("committee", KEY.threshold, "2");
const pt = await paymentTarget(`oracle-a.${parent}`, { network: "testnet", pub: fleet.pub });
assert.deepEqual([pt.asset, pt.account], [{ kind: "native" }, agent.id.toString()]);
assert.notEqual(await fleet.pub.getEnsResolver({ name: `oracle-a.${parent}`, universalResolverAddress: UNIVERSAL_RESOLVER }), fleet.agents);
ok(`setPayment / setRecord write on each name's own resolver (committee stays shared); paymentTarget(oracle-a) = HBAR to ${pt.account} (mirror lookup of the alias)`);

const fresh = privateKeyToAccount(generatePrivateKey()).address;
const h = await fleet.fundAgent(fresh, "fresh");
assert.ok(h && (await fleet.pub.getBalance({ address: fresh })) > 0n);
assert.equal(await fleet.fundAgent(fresh, "fresh"), null); // topped up only below AGENT_GAS_ETH
ok("fundAgent sends once, then skips a key that already holds the gas allowance");

const eac = await fleet.agentEacAll();
assert.ok(eac.length >= 1 && eac.every((e) => e.ok), JSON.stringify(eac));
const lw = await fleet.lenderWallet();
assert.ok(await lw.refusedOnAgents("oracle-a"));
assert.ok(await lw.refusedOnAgents("oracle-b"));
ok(`agentEacAll: ${eac.map((e) => `${e.label} vs ${(e as any).other}`).join(", ")} all ok; the lender agent's EVM key is refused on oracle-a's and oracle-b's own resolvers`);

// the oracle-node wiring: the HCS vote message it posts becomes its own status + last-vote, written by its own key
const writer = agentSelfWriter(`0x${agent.key.toStringRaw()}`, `oracle-a.${parent}`, { rpc, topic: "0.0.9999", log: () => {} });
writer.noteHcs({ type: "watch", round: "watch-1", loan: `loan-1.${parent}`, vote: "hold" }); // ignored
writer.noteHcs({ type: "vote", round: "loan-1-live-1", loan: `loan-1.${parent}`, vote: "hold", price: 0.05 });
await writer.idle();
assert.deepEqual(writer.stats(), { sent: 1, failed: 0 });
const lv = parseLastVote(await t("oracle-a", KEY.lastVote));
assert.equal(lv?.round, "loan-1-live-1");
assert.equal(lv?.topic, "0.0.9999");
assert.match((await t("oracle-a", KEY.status)) ?? "", /^voted hold on loan-1 at /);
await assert.rejects(writeAgentSelf(`0x${agent.key.toStringRaw()}`, `oracle-b.${parent}`, { status: "x" }, rpc));
ok("noteHcs: a watch vote writes nothing; a round vote becomes status + last-vote, written by the agent's own key (1 tx); its key is refused on oracle-b");

// re-seat and retire oracle-b the way e2e.ts does (force: its Hedera account is a live stand-in)
await fleet.publishCommittee(["oracle-a"], 1);
const ret = await fleet.retire("oracle-b", { reason: "fork fleet check", force: true });
assert.ok(ret.hash && ret.cleared.includes(KEY.account));
assert.equal(await t("committee", KEY.retired), "oracle-b");
ok(`retire on oracle-b's own resolver plus committee.retired on the shared one (${ret.cleared.length} records cleared)`);
console.log("ENS FORK FLEET CHECK PASSED");
process.exit(0);
