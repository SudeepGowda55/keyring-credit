// Moves the published agent names (lender, liquidator, every committee member) onto resolvers of their own, records unchanged,
// and gives each name's addr(60) key (the agent's own EVM key) the text role for "status" and "last-vote" only (EAC per agent).
// The next e2e run does the same inside publishAgent; this script moves the names a run already published without a new run.
// Checks afterwards: the directory read through the Universal Resolver is identical, and each agent key may write its two
// records, is refused on hedera.publicKey, is refused on another agent's resolver, and cannot re-point a name.
//   ENS_PK (the parent's owner); ENS_RPC (default: a local Sepolia fork at http://127.0.0.1:8546)
//   npx tsx scripts/ens-migrate-agents.ts [--parent keyring-credit.eth] [--network testnet] [--sepolia]   (--sepolia: real Sepolia txs)
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { KEY, resolveDirectory, UNIVERSAL_RESOLVER } from "../src/ens.ts";
import { Fleet } from "../src/fleet.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const parent = opt("--parent") ?? process.env.ENS_PARENT ?? "keyring-credit.eth";
const network = opt("--network") ?? "testnet";
const rpc = process.env.ENS_RPC ?? "http://127.0.0.1:8546";
const pk = process.env.ENS_PK ? (process.env.ENS_PK.startsWith("0x") ? process.env.ENS_PK : `0x${process.env.ENS_PK}`) as Hex : undefined;
if (!pk) throw new Error("ENS_PK is not set");
const fleet = new Fleet(pk, parent, rpc, process.env.ENS_LOG ?? "/dev/null");
if (!fleet.local && !args.includes("--sepolia")) throw new Error(`${rpc} is not a local fork: pass --sepolia to send real Sepolia transactions`);
if (!(await fleet.ownsParent())) throw new Error(`${fleet.me.address} does not own ${parent}`);
if (fleet.local) await fleet.pub.request({ method: "anvil_setBalance" as any, params: [fleet.me.address, "0x8AC7230489E80000"] as any });
await fleet.setup();
const ok = (s: string) => console.log(`ok - ${s}`);

const before = await resolveDirectory({ parent, network, pub: fleet.pub });
const labels = [before.lender, before.liquidator, ...before.committee.members].map((c) => c.name.split(".")[0]);
const start = await fleet.pub.getTransactionCount({ address: fleet.me.address });
const writers = new Map<string, `0x${string}` | null>();
for (const label of [...new Set(labels)]) {
  const m = await fleet.migrateAgent(label);
  const writer = (await fleet.pub.getEnsAddress({ name: `${label}.${parent}`, coinType: 60n, universalResolverAddress: UNIVERSAL_RESOLVER })) as `0x${string}` | null;
  writers.set(label, writer);
  console.log(`${label}.${parent}: ${m.moved ? `moved to ${m.resolver} (${m.hashes.map((h) => fleet.txLink(h)).join(", ")})` : `already on its own resolver ${m.resolver}`}; writer ${writer ?? "none"}`);
}
const sent = (await fleet.pub.getTransactionCount({ address: fleet.me.address })) - start;
const after = await resolveDirectory({ parent, network, pub: fleet.pub });
assert.deepEqual({ ...after, block: "" }, { ...before, block: "" });
ok(`${labels.length} names on resolvers of their own (${sent} owner transactions); the directory through the Universal Resolver is identical (accounts, keys, topics, HCS-14, ERC-8004 + ENSIP-25, ENSIP-28 proofs, payment, addr)`);

const committee = await fleet.resolverOf(`committee.${parent}`);
assert.equal(committee.toLowerCase(), fleet.agents.toLowerCase());
assert.ok(await fleet.pub.getEnsText({ name: `committee.${parent}`, key: KEY.members, universalResolverAddress: UNIVERSAL_RESOLVER }));
ok("committee.<parent> stays on the shared agents resolver (only the owner writes it)");

for (const [label, writer] of writers) {
  if (!writer) { console.log(`skip ${label}: no addr(60), so no agent key to scope`); continue; }
  const other = labels.find((l) => l !== label && writers.get(l) !== writer)!;
  const e = await fleet.agentEac(label, writer, other);
  assert.ok(e.ok, `${label}: ${JSON.stringify(e)}`);
}
ok("each agent key: may write status + last-vote on its own name only; refused on hedera.publicKey and agent-context there, refused on another agent's resolver, cannot re-point a name");
console.log("ENS MIGRATE CHECK PASSED");
process.exit(0);
