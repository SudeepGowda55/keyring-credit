// On-chain agent identity: every agent gets an HCS-14 Universal Agent ID, linked both ways with its ENS name.
//   ENS  <name>  text "hcs14.uaid" = uaid:aid:<sha384 base58>;uid=0;registry=self;proto=keyring-credit;nativeId=hedera:<net>:<account>;domain=<name>
//   Hedera account memo "hcs-11:hcs://1/<topic>" -> HCS-1 file topic (submit key = the agent's own key, no admin key) holding an
//   HCS-11 profile whose "uaid" is that same UAID and whose properties.ens is that same ENS name.
// verifyIdentity() walks the whole loop from the ENS side; the borrower's guardian refuses to sign if any step fails.
import { AccountInfoQuery, AccountUpdateTransaction, PrivateKey, PublicKey, TopicCreateTransaction, TopicInfoQuery, TopicMessageSubmitTransaction,
  TransactionId } from "@hashgraph/sdk";
import type { Address, Hex } from "viem";
import { client, exec, mirror, network, type Party } from "./hedera.ts";
import { verifyErc8004 } from "./erc8004.ts";
import { aidDataFor, aidOf, hcs1Assemble, hcs1Chunks, nativeIdOf as nid, parseUaid, uaidOf, type AidData } from "./hcs14.ts";
import { accountsKey, checkConsent, encodeAccounts, HEDERA_CHAIN, proofKey, signConsent } from "./ensRecords.ts";
import type { Owned } from "./ens.ts";

export const UAID_KEY = "hcs14.uaid";
export { PROTO } from "./hcs14.ts";
const nativeIdOf = (account: string) => nid(account, network);
export const CAPS = { MARKET_INTELLIGENCE: 9, TRANSACTION_ANALYTICS: 10, FRAUD_DETECTION: 15, MULTI_AGENT_COORDINATION: 16, WORKFLOW_AUTOMATION: 18 };

/** Owner-side: create the agent's HCS-11 profile (HCS-1 file topic) and point its account memo at it. The agent signs both. */
export async function publishIdentity(agent: Party, o: { ensName: string; role: string; topic: string; model: string; bio: string; capabilities: number[] }) {
  const data = aidDataFor(o.ensName, agent.id.toString(), network);
  const uaid = uaidOf(data);
  const profile = { version: "1.0", type: 1, display_name: o.ensName, alias: o.ensName.split(".")[0], bio: o.bio, uaid,
    properties: { ens: o.ensName, role: o.role, hederaTopic: o.topic, hcs14: data },
    aiAgent: { type: 1, capabilities: o.capabilities, model: o.model, creator: "keyring-credit" } };
  const { memo, chunks } = hcs1Chunks(Buffer.from(JSON.stringify(profile)));
  const t = await exec(`HCS-11 profile topic for ${o.ensName} (HCS-1 file, submit key = agent)`, new TopicCreateTransaction().setTopicMemo(memo)
    .setSubmitKey(agent.key.publicKey).setTransactionId(TransactionId.generate(agent.id)), [agent.key]);
  if (!t.ok) throw new Error(`profile topic failed: ${t.status}`);
  const topicId = t.receipt!.topicId!.toString();
  for (const c of chunks) {
    const r = await exec(`  profile chunk -> ${topicId}`, new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(c)
      .setTransactionId(TransactionId.generate(agent.id)), [agent.key]);
    if (!r.ok) throw new Error(`profile chunk failed: ${r.status}`);
  }
  const m = await exec(`  ${agent.id} memo = hcs-11:hcs://1/${topicId}`, new AccountUpdateTransaction().setAccountId(agent.id)
    .setAccountMemo(`hcs-11:hcs://1/${topicId}`).setTransactionId(TransactionId.generate(agent.id)), [agent.key]);
  if (!m.ok) throw new Error(`memo update failed: ${m.status}`);
  return { uaid, profileTopic: topicId };
}

type Card = { name: string; account: string; publicKey: string; uaid: string; erc8004?: string; owned?: Owned; payTo?: Address | null };

// ---------- ENSIP-28: the agent's Hedera account consents, with its own key, to being listed by its ENS name ----------
/** The account's EVM address on Hedera (its alias if it has one, else the long-zero form) and its secp256k1 key (compressed hex), if any. */
export async function accountEvm(account: string): Promise<{ evm: Address; key: string | null }> {
  if (network === "local") {
    const i = await new AccountInfoQuery().setAccountId(account).execute(client);
    const k = i.key instanceof PublicKey && i.key.type === "secp256k1" ? i.key.toStringRaw() : null;
    return { evm: `0x${String(i.contractAccountId).replace(/^0x/, "")}`.toLowerCase() as Address, key: k };
  }
  const a = (await mirror<any>(`/api/v1/accounts/${account}`)).body;
  if (!a?.evm_address) throw new Error(`mirror: no account ${account}`);
  return { evm: a.evm_address.toLowerCase(), key: a.key?._type === "ECDSA_SECP256K1" ? a.key.key : null };
}

/** ENSIP-28 data records for `name`: accounts[<chain>] = [the account], plus its proof signed by `key` (the account's own key). */
export async function consentRecords(name: string, p: { account: string; key: PrivateKey }, days = 90): Promise<Record<string, Hex>> {
  const chainId = HEDERA_CHAIN[network], { evm } = await accountEvm(p.account);
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + days * 86400);
  const proof = await signConsent({ privateKey: `0x${p.key.toStringRaw()}`, name, accountChainId: chainId, account: evm, expiresAt });
  return { [accountsKey(chainId)]: encodeAccounts([evm]), [proofKey(chainId, evm)]: proof };
}

/** The name must list the agent's Hedera account and hold a live proof for it. A Hedera account without an EVM alias cannot pass
 *  ENSIP-28's ecrecover (its address is not derived from its key), so the signer's key is then matched against the account's key. */
export async function verifyConsent(c: Card, now = Math.floor(Date.now() / 1000)): Promise<{ ok: boolean; how?: "ENSIP-28 ecrecover" | "Hedera account key"; why: string }> {
  const no = (why: string) => ({ ok: false, why: `owned-account consent broken for ${c.name}: ${why}` });
  const { evm, key } = await accountEvm(c.account);
  const chainId = c.owned?.chainId ?? HEDERA_CHAIN[network];
  const listed = c.owned?.accounts.find((a) => a.address.toLowerCase() === evm);
  if (!listed) return no(`accounts[${chainId}] does not list ${c.account} (${evm})`);
  const r = await checkConsent({ name: c.name, accountChainId: chainId, account: listed.address, record: listed.proof, now });
  if (r.ok) return { ok: true, how: "ENSIP-28 ecrecover", why: "signed by the listed account" };
  if (r.signerKey && key && r.signerKey.slice(2).toLowerCase() === key.toLowerCase()) return { ok: true, how: "Hedera account key", why: `signed by ${c.account}'s key` };
  return no(r.why);
}
const sameKey = (der: string, raw: string | undefined) => !!raw && PublicKey.fromString(der).toStringRaw().endsWith(raw.slice(-64));

/** Walk ENS -> UAID -> Hedera account memo -> HCS-11 profile -> back to the same ENS name. Returns problems (empty = linked both ways). */
export async function verifyIdentity(c: Card): Promise<{ problems: string[]; profileTopic?: string; checkedProfile: boolean }> {
  const bad = (why: string) => ({ problems: [`identity link broken for ${c.name}: ${why}`], checkedProfile: false });
  const u = parseUaid(c.uaid);
  if (!u || u.target !== "aid") return bad(`"${c.uaid}" is not an HCS-14 AID`);
  if (u.params.nativeId !== nativeIdOf(c.account)) return bad(`UAID names ${u.params.nativeId}, ENS names ${nativeIdOf(c.account)}`);
  if (u.params.domain !== c.name) return bad(`UAID belongs to ${u.params.domain}`);
  const data: AidData = { registry: u.params.registry, name: c.name, version: "1", protocol: u.params.proto, nativeId: u.params.nativeId, skills: [] };
  if (aidOf(data) !== u.id) return bad("UAID hash does not match its own fields");

  let memo: string, topicMemo: string, adminKey: unknown, submitRaw: string | undefined, messages: string[] | null = null;
  if (network === "local") { // no mirror node locally: paid queries for the memo and the topic; the profile's chunks cannot be read back
    memo = (await new AccountInfoQuery().setAccountId(c.account).execute(client)).accountMemo;
    const topic = memo.match(/^hcs-11:hcs:\/\/1\/(0\.0\.\d+)$/)?.[1];
    if (!topic) return bad(`account memo is "${memo}", not hcs-11:hcs://1/<topic>`);
    const ti = await new TopicInfoQuery().setTopicId(topic).execute(client);
    topicMemo = ti.topicMemo; adminKey = ti.adminKey; submitRaw = (ti.submitKey as PublicKey | null)?.toStringRaw();
  } else {
    memo = (await mirror<any>(`/api/v1/accounts/${c.account}`)).body?.memo ?? "";
    const topic = memo.match(/^hcs-11:hcs:\/\/1\/(0\.0\.\d+)$/)?.[1];
    if (!topic) return bad(`account memo is "${memo}", not hcs-11:hcs://1/<topic>`);
    const ti = (await mirror<any>(`/api/v1/topics/${topic}`)).body;
    topicMemo = ti?.memo ?? ""; adminKey = ti?.admin_key; submitRaw = ti?.submit_key?.key;
    const msgs = (await mirror<any>(`/api/v1/topics/${topic}/messages?limit=100&order=asc`)).body?.messages ?? [];
    messages = msgs.map((x: any) => Buffer.from(x.message, "base64").toString("utf8"));
  }
  const profileTopic = memo.slice("hcs-11:hcs://1/".length);
  if (!/^[0-9a-f]{64}:zstd:base64$/.test(topicMemo)) return bad(`profile topic ${profileTopic} is not an HCS-1 file`);
  if (adminKey) return bad(`profile topic ${profileTopic} has an admin key`);
  if (!sameKey(c.publicKey, submitRaw)) return bad(`profile topic ${profileTopic} is not writable only by the agent's ENS-published key`);
  if (!messages) return { problems: [], profileTopic, checkedProfile: false };
  let profile: any;
  try { profile = JSON.parse(hcs1Assemble(messages, topicMemo).toString("utf8")); } catch (e: any) { return bad(`profile ${profileTopic}: ${e.message}`); }
  if (profile.uaid !== c.uaid) return bad(`profile ${profileTopic} carries UAID ${profile.uaid}`);
  if (profile.properties?.ens !== c.name) return bad(`profile ${profileTopic} points back to ${profile.properties?.ens}`);
  return { problems: [], profileTopic, checkedProfile: true };
}

/** Every agent in the directory (lender, liquidator, committee) must be linked both ways; used by the lender agent and the guardian. */
export async function identityProblems(dir: { lender: Card; liquidator: Card; committee: { members: Card[] } }) {
  // one Hedera account has one profile: a second name for the same account (the lite run's lender-as-liquidator) must carry its UAID
  const byAccount = new Map<string, Card>(), alias: string[] = [], distinct: Card[] = [];
  for (const c of [dir.lender, dir.liquidator, ...dir.committee.members]) {
    const first = byAccount.get(c.account);
    if (!first) { byAccount.set(c.account, c); distinct.push(c); }
    else if (first.name !== c.name && first.uaid !== c.uaid) alias.push(`identity link broken for ${c.name}: same account as ${first.name} but a different UAID`);
  }
  const res = await Promise.all(distinct.map(verifyIdentity));
  // testnet: each agent's ERC-8004 token must be owned by its ENS-named account and its registration file must name it back
  const erc = network === "testnet" ? await Promise.all(distinct.map(verifyErc8004)) : [];
  // every name (an alias too: the proof binds the name) lists its Hedera account with that account's signed consent; counted on
  // every network, a refusal reason on testnet only (locally it is reported by the run's own assertion, not gating the loans)
  const cons = await Promise.all([dir.lender, dir.liquidator, ...dir.committee.members].map((c) => verifyConsent(c)
    .catch((e) => ({ ok: false, why: `owned-account consent for ${c.name} cannot be checked: ${String(e.message).slice(0, 80)}` }))));
  const consentProblems = network === "testnet" ? cons.filter((x) => !x.ok).map((x) => x.why) : [];
  // ENSIP-11: each name's addr on its Hedera chain is the agent's own account (pay the name, pay the agent)
  const payTo = await Promise.all([dir.lender, dir.liquidator, ...dir.committee.members].map(async (c) =>
    !!c.payTo && c.payTo.toLowerCase() === (await accountEvm(c.account).catch(() => ({ evm: "" }))).evm.toLowerCase()));
  return { problems: [...alias, ...res.flatMap((r) => r.problems), ...erc.flat(), ...consentProblems],
    profiles: res.filter((r) => r.checkedProfile).length, linked: res.filter((r) => !r.problems.length).length,
    erc8004: network === "testnet" ? erc.filter((p) => !p.length).length : 0, consent: cons.filter((x) => x.ok).length,
    // ENSIP-28 as written (the recovered signer IS the listed account): agents created with their ECDSA key's EVM alias
    ecrecover: cons.filter((x) => x.ok && "how" in x && x.how === "ENSIP-28 ecrecover").length, payTo: payTo.filter(Boolean).length };
}
