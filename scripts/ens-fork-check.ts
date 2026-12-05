// Proves the ENS directory against ENSv2 on a Sepolia fork (anvil --fork-url <sepolia> --port 8546 --chain-id 11155111):
// publish, resolve, tamper, re-seat the committee, remove a record, the per-loan rights of the lender agent (EAC), and retiring a name.
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import { createWalletClient, encodeFunctionData, http, labelhash, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { agentRecords, dnsEncode, EnsAdmin, KEY, resolveDirectory, resolverAbi, UNIVERSAL_RESOLVER, userRegistryAbi } from "../src/ens.ts";
import { accountsKey, encodeAccounts, hederaCoinType, PAYMENT_KEY, proofKey } from "../src/ensRecords.ts";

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

// retire: a name that left the committee is cleared in one multicall and listed in committee.retired; first give it what an
// aliased agent's name carries (ENSIP-28 accounts + proof, payment preference, addr on its Hedera chain and addr(60))
const alias = privateKeyToAccount(generatePrivateKey()).address;
await admin.setTexts(agents, `oracle-b.${parent}`, { [KEY.a2a]: "https://example.invalid/agent-card.json" },
  { [accountsKey(298)]: encodeAccounts([alias]), [proofKey(298, alias)]: "0x1234", [PAYMENT_KEY]: "0x0001000002012a00" }, { [hederaCoinType("local")]: alias, 60: alias });
assert.equal((await admin.pub.getEnsAddress({ name: `oracle-b.${parent}` }))?.toLowerCase(), alias.toLowerCase());
const ret = await admin.retire("oracle-b", { reason: "fork check", replacedBy: "oracle-d", force: true });
assert.ok(ret.hash && ["addr(60)", `addr(${hederaCoinType("local")})`, accountsKey(298), PAYMENT_KEY, KEY.a2a].every((k) => ret.cleared.includes(k)), ret.cleared.join(","));
assert.equal(await admin.pub.getEnsAddress({ name: `oracle-b.${parent}` }), null);
assert.equal((await admin.retire("oracle-b", { reason: "again", force: true })).hash, null);
assert.equal(await admin.pub.getEnsText({ name: `oracle-b.${parent}`, key: KEY.account }), null);
assert.match((await admin.pub.getEnsText({ name: `oracle-b.${parent}`, key: KEY.context })) ?? "", /RETIRED/);
assert.equal(await admin.pub.getEnsText({ name: `committee.${parent}`, key: KEY.retired }), "oracle-b");
await assert.rejects(admin.retire("oracle-a", { reason: "x", force: true }), /still in the directory/);
ok(`retired oracle-b in one multicall (${ret.cleared.length} records cleared incl. addr(60), ENSIP-28, payment, a2a; agent-context says RETIRED; committee.retired lists it); a second retire is a no-op; a current member cannot be retired`);
console.log("ENS FORK CHECK PASSED");
