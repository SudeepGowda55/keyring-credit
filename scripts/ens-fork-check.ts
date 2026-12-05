// Proves the ENS directory against ENSv2 on a Sepolia fork (anvil --fork-url <sepolia> --port 8546 --chain-id 11155111):
// publish, resolve, tamper, re-seat the committee, remove a record, and the scoped rights of the lender agent.
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import { createWalletClient, http, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { agentRecords, dnsEncode, EnsAdmin, KEY, resolveDirectory, resolverAbi, userRegistryAbi } from "../src/ens.ts";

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

// EAC: the lender agent records loans under the parent on its own resolver, and cannot touch the agents' records
const lenderEvm = privateKeyToAccount(generatePrivateKey());
await fund(lenderEvm.address);
const loans = await admin.resolver("loans");
await admin.grantRegistrar(sub, lenderEvm.address);
await admin.grantText(loans, lenderEvm.address);
const lw = createWalletClient({ chain: sepolia, transport: http(rpc), account: lenderEvm });
const expiry = BigInt(Math.floor(Date.now() / 1000) + 90 * 86400);
await admin.pub.waitForTransactionReceipt({ hash: await lw.writeContract({ address: sub, abi: userRegistryAbi.abi, functionName: "register", args: ["loan-1", lenderEvm.address, "0x0000000000000000000000000000000000000000", loans, 0n, expiry] }) });
await admin.pub.waitForTransactionReceipt({ hash: await lw.writeContract({ address: loans, abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`loan-1.${parent}`), "hedera.escrow", "0.0.4242"] }) });
assert.equal(await admin.pub.getEnsText({ name: `loan-1.${parent}`, key: "hedera.escrow" }), "0.0.4242");
await assert.rejects(admin.pub.simulateContract({ address: agents, abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(`oracle-a.${parent}`), KEY.publicKey, evil], account: lenderEvm }));
ok("lender agent registered loan-1 and wrote its record; it is refused on the agents' records");
console.log("ENS FORK CHECK PASSED");
