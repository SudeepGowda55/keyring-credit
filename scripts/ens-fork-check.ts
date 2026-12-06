// Proves the ENS directory against ENSv2 on a Sepolia fork (anvil --fork-url <sepolia> --port 8546 --chain-id 11155111):
// publish, resolve, tamper, re-seat the committee, remove a record, the per-loan rights of the lender agent (EAC), each agent's
// own resolver with its key's status / last-vote role (EAC per agent), and retiring a name.
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import { createWalletClient, encodeFunctionData, http, labelhash, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { agentRecords, agentSelfWriter, dnsEncode, EnsAdmin, KEY, paymentTarget, resolveDirectory, resolverAbi, selfResource, UNIVERSAL_RESOLVER, userRegistryAbi,
  writeAgentSelf } from "../src/ens.ts";
import { accountsKey, encodeAccounts, encodePayment, erc7930Chain, hederaCoinType, htsAddress, lastVoteRecord, parseLastVote, PAYMENT_KEY, proofKey, SELF_KEYS } from "../src/ensRecords.ts";
import { erc7930 } from "../src/erc7930.ts";

const rpc = process.env.ENS_RPC ?? "http://127.0.0.1:8546";
const ok = (s: string) => console.log(`ok - ${s}`);
const parent = `kc${Date.now().toString(36)}.eth`;
const admin = new EnsAdmin(generatePrivateKey(), parent, rpc);
const fund = (a: Address) => admin.pub.request({ method: "anvil_setBalance" as any, params: [a, "0x8AC7230489E80000"] as any });
await fund(admin.me.address);

const agents = await admin.resolver("agents");
await admin.registerParent(agents);
assert.ok(await admin.ownsParent());
const sub = await admin.subregistry();
ok(`${parent} registered, agents resolver ${agents}, subregistry ${sub}`);

const card = (role: string, n: number) => {
  const k = PrivateKey.generateED25519();
  return { role, key: k, rec: agentRecords({ role, network: "local", account: `0.0.${1000 + n}`, topic: `0.0.${2000 + n}`, publicKey: k.publicKey.toStringDer(), context: `keyring-credit ${role} agent`,
    uaid: `uaid:aid:fork-check-${n};uid=0;registry=self;proto=keyring-credit;nativeId=hedera:local:0.0.${1000 + n}` }) };
};
const cards = ["lender", "liquidator", "oracle-a", "oracle-b", "oracle-c"].map(card);
for (const c of cards) {
  await admin.subname(sub, c.role, agents);
  await admin.setTexts(agents, `${c.role}.${parent}`, c.rec);
}
await admin.subname(sub, "committee", agents);
await admin.setTexts(agents, `committee.${parent}`, { [KEY.members]: "oracle-a,oracle-b,oracle-c", [KEY.threshold]: "2", [KEY.context]: "keyring-credit oracle committee" });

const d1 = await resolveDirectory({ parent, network: "local", pub: admin.pub });
assert.equal(d1.lender.account, "0.0.1000");
assert.deepEqual(d1.committee.members.map((m) => m.publicKey), cards.slice(2).map((c) => c.key.publicKey.toStringDer()));
assert.equal(d1.committee.threshold, 2);
ok(`resolved lender ${d1.lender.account} and a ${d1.committee.threshold}-of-${d1.committee.members.length} committee at block ${d1.block}`);

await assert.rejects(resolveDirectory({ parent, network: "testnet", pub: admin.pub }), /not testnet/);
ok("a directory published for another Hedera network is refused");

// tamper: a different key on oracle-b shows up in the directory, so the escrow key a borrower expects changes with it
const evil = PrivateKey.generateED25519().publicKey.toStringDer();
await admin.setTexts(agents, `oracle-b.${parent}`, { [KEY.publicKey]: evil });
const d2 = await resolveDirectory({ parent, network: "local", pub: admin.pub });
assert.equal(d2.committee.members[1].publicKey, evil);
const old = await resolveDirectory({ parent, network: "local", pub: admin.pub, block: BigInt(d1.block) });
assert.equal(old.committee.members[1].publicKey, cards[3].key.publicKey.toStringDer());
ok("a changed key is what the next read sees; a read pinned to the old block still sees the old key");

// re-seat the committee: oracle-b out, oracle-d in, by editing ENS only
const d = card("oracle-d", 9);
await admin.subname(sub, "oracle-d", agents);
await admin.setTexts(agents, `oracle-d.${parent}`, d.rec);
await admin.setTexts(agents, `committee.${parent}`, { [KEY.members]: "oracle-a,oracle-c,oracle-d" });
const d3 = await resolveDirectory({ parent, network: "local", pub: admin.pub });
assert.deepEqual(d3.committee.members.map((m) => m.name.split(".")[0]), ["oracle-a", "oracle-c", "oracle-d"]);
ok("committee re-seated (oracle-b out, oracle-d in) with one record");

await admin.setTexts(agents, `committee.${parent}`, { [KEY.threshold]: "" });
await assert.rejects(resolveDirectory({ parent, network: "local", pub: admin.pub }), /no "committee.threshold"/);
await admin.setTexts(agents, `committee.${parent}`, { [KEY.threshold]: "4" });
await assert.rejects(resolveDirectory({ parent, network: "local", pub: admin.pub }), /does not fit/);
await admin.setTexts(agents, `committee.${parent}`, { [KEY.threshold]: "2" });
ok("a missing or impossible threshold stops resolution (no loan can open)");

// EAC per loan: the lender agent registers loan-N names (with no roles on them) and writes each loan's records on that loan's own
// resolver; once a record is final its role there is revoked. ENSv2 resolver roles are per key, never per name, so a resolver of
// its own is what scopes the lender to one name.
const lenderEvm = privateKeyToAccount(generatePrivateKey());
await fund(lenderEvm.address);
await admin.grantRegistrar(sub, lenderEvm.address);
const lw = createWalletClient({ chain: sepolia, transport: http(rpc), account: lenderEvm });
const expiry = BigInt(Math.floor(Date.now() / 1000) + 90 * 86400);
const asLender = async (address: Address, abi: any[], functionName: string, args: unknown[]) => {
  const { request } = await admin.pub.simulateContract({ address, abi, functionName, args, account: lenderEvm } as any);
  const r = await admin.pub.waitForTransactionReceipt({ hash: await lw.writeContract(request as any) });
  assert.equal(r.status, "success");
};
const refused = (address: Address, abi: any[], functionName: string, args: unknown[]) =>
  assert.rejects(admin.pub.simulateContract({ address, abi, functionName, args, account: lenderEvm } as any));
const loanText = (label: string, key: string) => admin.pub.getEnsText({ name: `${label}.${parent}`, key, universalResolverAddress: UNIVERSAL_RESOLVER });
const r1 = await admin.loanResolver("loan-1", lenderEvm.address), r2 = await admin.loanResolver("loan-2", lenderEvm.address);
assert.notEqual(r1.toLowerCase(), r2.toLowerCase());
for (const [label, r] of [["loan-1", r1], ["loan-2", r2]] as const) {
  await asLender(sub, userRegistryAbi.abi, "register", [label, lenderEvm.address, "0x0000000000000000000000000000000000000000", r, 0n, expiry]);
  await asLender(r, resolverAbi.abi, "setText", [dnsEncode(`${label}.${parent}`), "loan.debtUsdc", label === "loan-1" ? "1000000" : "2000000"]);
}
assert.equal(await loanText("loan-1", "loan.debtUsdc"), "1000000");
assert.equal(await loanText("loan-2", "loan.debtUsdc"), "2000000");
ok("lender agent registered loan-1 and loan-2, each on its own resolver, and wrote their records");

await admin.revokeText(r1, lenderEvm.address);
await refused(r1, resolverAbi.abi, "setText", [dnsEncode(`loan-1.${parent}`), "loan.debtUsdc", "1"]);
await refused(r1, resolverAbi.abi, "multicall", [[encodeFunctionData({ abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`loan-1.${parent}`), "loan.owed", "x"] })]]);
ok("loan-1 final: its role on loan-1's resolver revoked, a rewrite of loan-1 reverts");

// still holding the role on loan-2's resolver does not reach loan-1: a write there for loan-1 changes nothing loan-1 resolves to
await asLender(r2, resolverAbi.abi, "setText", [dnsEncode(`loan-1.${parent}`), "loan.debtUsdc", "1"]);
assert.equal(await loanText("loan-1", "loan.debtUsdc"), "1000000");
// and it cannot point loan-1 at a resolver it controls: it holds no roles on the loan names it registers
await refused(sub, userRegistryAbi.abi, "setResolver", [BigInt(labelhash("loan-1")), r2]);
// positive control: the same call from the parent's owner (root roles on the subregistry) would go through
await admin.pub.simulateContract({ address: sub, abi: userRegistryAbi.abi, functionName: "setResolver", args: [BigInt(labelhash("loan-1")), r2], account: admin.me } as any);
await refused(sub, userRegistryAbi.abi, "setResolver", [BigInt(labelhash("loan-1")), lenderEvm.address]);
ok("a write to another loan reverts or resolves to nothing: loan-2's role does not reach loan-1, and loan-1's resolver cannot be repointed");

await refused(agents, resolverAbi.abi, "setText", [dnsEncode(`oracle-a.${parent}`), KEY.publicKey, evil]);
await refused(agents, resolverAbi.abi, "setText", [dnsEncode(`oracle-a.${parent}`), KEY.context, "x"]);
ok("lender agent is refused on the agents' records");

await admin.revokeText(r2, lenderEvm.address);
await refused(r2, resolverAbi.abi, "setText", [dnsEncode(`loan-2.${parent}`), "loan.debtUsdc", "1"]);
assert.equal(await loanText("loan-2", "loan.debtUsdc"), "2000000");
ok("loan-2 final: revoked too; both loan records are now fixed for the lender agent");

// ---------- EAC per agent: each agent name on a resolver of its own; the agent's own EVM key may write status and last-vote there ----------
// ENSv2 setter roles are scoped to one record key on one resolver (resource = keccak256(key), any name the resolver serves), so the
// name scope again comes from the resolver serving only that name.
const agentKey = (label: string) => ({ pk: generatePrivateKey(), label });
const ka = agentKey("oracle-a"), kc = agentKey("oracle-c");
const evmOf = (k: { pk: `0x${string}` }) => privateKeyToAccount(k.pk).address;
for (const k of [ka, kc]) await fund(evmOf(k));
const before = await resolveDirectory({ parent, network: "local", pub: admin.pub });
assert.equal((await admin.resolverOf(`oracle-a.${parent}`)).toLowerCase(), agents.toLowerCase());
// move oracle-a and oracle-c (published on the shared agents resolver above) onto their own resolvers, records unchanged
const ma = await admin.migrateAgent("oracle-a", evmOf(ka)), mc = await admin.migrateAgent("oracle-c", evmOf(kc));
assert.ok(ma.moved && mc.moved);
const ra = await admin.resolverOf(`oracle-a.${parent}`), rc = await admin.resolverOf(`oracle-c.${parent}`);
assert.equal(ra.toLowerCase(), (await admin.resolverAddress("agent:oracle-a")).toLowerCase());
assert.equal(rc.toLowerCase(), (await admin.resolverAddress("agent:oracle-c")).toLowerCase());
assert.ok(![agents.toLowerCase(), rc.toLowerCase()].includes(ra.toLowerCase()));
const after = await resolveDirectory({ parent, network: "local", pub: admin.pub });
assert.deepEqual({ ...after, block: "" }, { ...before, block: "" });
assert.equal((await admin.migrateAgent("oracle-a")).moved, false);
ok(`oracle-a and oracle-c moved to resolvers of their own (${ra}, ${rc}) with every record intact: the directory read through the Universal Resolver is unchanged; a second migrate is a no-op`);

for (const k of Object.values(SELF_KEYS)) {
  const [, resource] = (await admin.pub.readContract({ address: ra, abi: resolverAbi.abi, functionName: "decodeSetter",
    args: [encodeFunctionData({ abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`oracle-a.${parent}`), k, ""] })] })) as [string, bigint, bigint];
  assert.equal(resource, selfResource(k));
}
assert.deepEqual(await admin.selfRoles(ra, evmOf(ka)), ["status", "last-vote"]);
assert.deepEqual(await admin.selfRoles(ra, evmOf(kc)), []);
ok(`oracle-a's key holds the text role for exactly "status" and "last-vote" on its own resolver (setter resources = keccak256(key), as decodeSetter says)`);

const vote = { round: "fork-1", loan: `loan-1.${parent}`, vote: "hold", at: new Date().toISOString(), topic: "0.0.2002" };
const w1 = await writeAgentSelf(ka.pk, `oracle-a.${parent}`, { status: "voted hold on loan-1", lastVote: lastVoteRecord(vote) }, rpc);
assert.equal(w1.from, evmOf(ka));
const agentText = (label: string, key: string) => admin.pub.getEnsText({ name: `${label}.${parent}`, key, universalResolverAddress: UNIVERSAL_RESOLVER });
assert.equal(await agentText("oracle-a", KEY.status), "voted hold on loan-1");
assert.deepEqual(parseLastVote(await agentText("oracle-a", KEY.lastVote)), vote);
ok(`oracle-a wrote its own status and last-vote with its own key (${w1.from}), read back through the Universal Resolver`);

const asAgent = (k: { pk: `0x${string}` }) => privateKeyToAccount(k.pk);
const refusedAs = (k: { pk: `0x${string}` }, address: Address, abi: any[], functionName: string, args: unknown[]) =>
  assert.rejects(admin.pub.simulateContract({ address, abi, functionName, args, account: asAgent(k) } as any));
const evil2 = PrivateKey.generateECDSA().publicKey.toStringDer();
await refusedAs(ka, ra, resolverAbi.abi, "setText", [dnsEncode(`oracle-a.${parent}`), KEY.publicKey, evil2]);
await refusedAs(ka, ra, resolverAbi.abi, "setText", [dnsEncode(`oracle-a.${parent}`), KEY.account, "0.0.666"]);
await refusedAs(ka, ra, resolverAbi.abi, "setAddress", [dnsEncode(`oracle-a.${parent}`), 60n, evmOf(ka)]);
await refusedAs(ka, ra, resolverAbi.abi, "setData", [dnsEncode(`oracle-a.${parent}`), PAYMENT_KEY, "0x"]);
await refusedAs(ka, ra, resolverAbi.abi, "multicall", [[encodeFunctionData({ abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`oracle-a.${parent}`), KEY.status, "ok"] }),
  encodeFunctionData({ abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`oracle-a.${parent}`), KEY.publicKey, evil2] })]]);
await refusedAs(ka, ra, resolverAbi.abi, "grantSetterRoles", [encodeFunctionData({ abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`oracle-a.${parent}`), KEY.publicKey, ""] }), evmOf(ka)]);
await assert.rejects(writeAgentSelf(ka.pk, `oracle-c.${parent}`, { status: "x" }, rpc)); // oracle-c's own resolver: no role there
await refusedAs(ka, rc, resolverAbi.abi, "setText", [dnsEncode(`oracle-c.${parent}`), KEY.publicKey, evil2]);
await refusedAs(ka, sub, userRegistryAbi.abi, "setResolver", [BigInt(labelhash("oracle-c")), ra]);
await refusedAs(ka, sub, userRegistryAbi.abi, "setResolver", [BigInt(labelhash("oracle-a")), evmOf(ka)]);
// a status written for oracle-c on oracle-a's own resolver goes through but resolves to nothing: that resolver does not serve oracle-c
const { request: stray } = await admin.pub.simulateContract({ address: ra, abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`oracle-c.${parent}`), KEY.status, "forged"], account: asAgent(ka) } as any);
await admin.pub.waitForTransactionReceipt({ hash: await createWalletClient({ chain: sepolia, transport: http(rpc), account: asAgent(ka) }).writeContract(stray as any) });
assert.equal(await agentText("oracle-c", KEY.status), null);
assert.equal((await resolveDirectory({ parent, network: "local", pub: admin.pub })).committee.members[0].publicKey, before.committee.members[0].publicKey);
ok("oracle-a is refused on hedera.publicKey, hedera.account, addr, payment data, a mixed multicall and granting itself roles; refused on oracle-c's resolver; cannot re-point either name; a status it writes for oracle-c on its own resolver resolves to nothing");

// a long-running agent: posts merge while one write is in flight; the newest values land
const queue = agentSelfWriter(kc.pk, `oracle-c.${parent}`, { rpc, log: () => {} });
for (let i = 1; i <= 4; i++) queue.post({ status: `voted hold #${i}`, lastVote: lastVoteRecord({ ...vote, round: `fork-q${i}` }) });
await queue.idle();
assert.equal(await agentText("oracle-c", KEY.status), "voted hold #4");
assert.ok(queue.stats().sent <= 2 && !queue.stats().failed, JSON.stringify(queue.stats()));
ok(`oracle-c's writer queue: 4 posts -> ${queue.stats().sent} transactions, newest values resolve`);

// re-publish oracle-a for a new key (a new run's agent): the old key loses its role in the same multicall
const ka2 = agentKey("oracle-a");
await fund(evmOf(ka2));
const rep = await admin.publishAgentRecords("oracle-a", { [KEY.status]: "republished" }, {}, { 60: evmOf(ka) }, evmOf(ka2)); // addr(60) still the old key: it is what gets revoked
assert.deepEqual(rep.revoked, []); // addr(60) read BEFORE this write was unset: nothing to revoke yet
assert.equal(await agentText("oracle-a", KEY.status), "republished");
assert.equal(await agentText("oracle-a", KEY.lastVote), null); // a newly granted key starts blank: the old key's vote is not its vote
const rep2 = await admin.publishAgentRecords("oracle-a", {}, {}, { 60: evmOf(ka2) }, evmOf(ka2));
assert.deepEqual(rep2.revoked.map((a) => a.toLowerCase()), [evmOf(ka).toLowerCase()]);
assert.deepEqual(await admin.selfRoles(ra, evmOf(ka)), []);
await assert.rejects(writeAgentSelf(ka.pk, `oracle-a.${parent}`, { status: "stale key" }, rpc));
await writeAgentSelf(ka2.pk, `oracle-a.${parent}`, { status: "new key" }, rpc);
assert.equal(await agentText("oracle-a", KEY.status), "new key");
ok("a re-published name blanks last-vote and revokes the previous agent key's status / last-vote role in the same multicall; the new key writes, the old one is refused");

// a new label is registered straight onto its own resolver
const ke = agentKey("oracle-e");
const pe = await admin.publishAgentRecords("oracle-e", card("oracle-e", 11).rec, {}, { 60: evmOf(ke) }, evmOf(ke));
assert.equal((await admin.resolverOf(`oracle-e.${parent}`)).toLowerCase(), pe.resolver.toLowerCase());
assert.equal(pe.hashes.length, 2); // records + roles in one multicall, then register
ok("a new agent label: records and roles in one multicall, then registered on its own resolver (2 transactions + its resolver's deploy)");

// item 9 support: paymentTarget reads the ENSIP-31 preference and the ENSIP-11 addr on the agent's Hedera chain
const longZero = htsAddress("0.0.4242");
await admin.setTexts(rc, `oracle-c.${parent}`, {}, { [PAYMENT_KEY]: encodePayment([erc7930Chain(298)]) }, { [hederaCoinType("local")]: longZero });
const pt = await paymentTarget(`oracle-c.${parent}`, { network: "local", pub: admin.pub });
assert.deepEqual([pt.asset, pt.account, pt.addr, pt.chainId], [{ kind: "native" }, "0.0.4242", longZero, 298]);
const tokenAddr = htsAddress("0.0.5005");
await admin.setTexts(rc, `oracle-c.${parent}`, {}, { [PAYMENT_KEY]: encodePayment([erc7930(1, tokenAddr), erc7930(298, tokenAddr)]) });
const pt2 = await paymentTarget(`oracle-c.${parent}`, { network: "local", pub: admin.pub });
assert.deepEqual(pt2.asset, { kind: "token", address: tokenAddr, tokenId: "0.0.5005" });
await admin.setTexts(rc, `oracle-c.${parent}`, {}, { [PAYMENT_KEY]: "0x0001" });
await assert.rejects(paymentTarget(`oracle-c.${parent}`, { network: "local", pub: admin.pub }), /malformed/);
await assert.rejects(paymentTarget(`oracle-a.${parent}`, { network: "local", pub: admin.pub }), /not set/);
ok("paymentTarget: HBAR to 0.0.4242 from the preference + addr; an HTS token entry picked by chain (0.0.5005); a void or missing preference throws");

// retire: a name that left the committee is cleared and listed in committee.retired; first give it what an aliased agent's name
// carries (ENSIP-28 accounts + proof, payment preference, addr on its Hedera chain and addr(60)), on a resolver of its own with
// its key's status / last-vote role: the retire also revokes that role
const kb = agentKey("oracle-b");
const alias = evmOf(kb);
await fund(alias);
await admin.migrateAgent("oracle-b", alias);
const rb = await admin.resolverOf(`oracle-b.${parent}`);
await admin.setTexts(rb, `oracle-b.${parent}`, { [KEY.a2a]: "https://example.invalid/agent-card.json" },
  { [accountsKey(298)]: encodeAccounts([alias]), [proofKey(298, alias)]: "0x1234", [PAYMENT_KEY]: "0x0001000002012a00" }, { [hederaCoinType("local")]: alias, 60: alias });
await writeAgentSelf(kb.pk, `oracle-b.${parent}`, { status: "about to be pruned" }, rpc);
assert.equal((await admin.pub.getEnsAddress({ name: `oracle-b.${parent}` }))?.toLowerCase(), alias.toLowerCase());
const ret = await admin.retire("oracle-b", { reason: "fork check", replacedBy: "oracle-d", force: true });
assert.ok(ret.hash && ["addr(60)", `addr(${hederaCoinType("local")})`, accountsKey(298), PAYMENT_KEY, KEY.a2a, KEY.status].every((k) => ret.cleared.includes(k)), ret.cleared.join(","));
assert.deepEqual(ret.revoked.map((a) => a.toLowerCase()), [alias.toLowerCase()]);
await assert.rejects(writeAgentSelf(kb.pk, `oracle-b.${parent}`, { status: "still here" }, rpc));
assert.equal(await admin.pub.getEnsAddress({ name: `oracle-b.${parent}` }), null);
assert.equal((await admin.retire("oracle-b", { reason: "again", force: true })).hash, null);
assert.equal(await admin.pub.getEnsText({ name: `oracle-b.${parent}`, key: KEY.account }), null);
assert.match((await admin.pub.getEnsText({ name: `oracle-b.${parent}`, key: KEY.context })) ?? "", /RETIRED/);
assert.equal(await admin.pub.getEnsText({ name: `committee.${parent}`, key: KEY.retired }), "oracle-b");
await assert.rejects(admin.retire("oracle-a", { reason: "x", force: true }), /still in the directory/);
ok(`retired oracle-b on its own resolver (${ret.cleared.length} records cleared incl. addr(60), ENSIP-28, payment, a2a, status; its key's status / last-vote role revoked; agent-context says RETIRED; committee.retired lists it); a second retire is a no-op; a current member cannot be retired`);
console.log("ENS FORK CHECK PASSED");
