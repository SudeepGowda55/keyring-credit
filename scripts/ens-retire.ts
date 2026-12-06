// Retires an agent that has left the directory (a pruned oracle whose Hedera account the sweep deleted): one multicall on the
// name's own resolver clears every record that still names its account, key, HCS topic, HCS-14 and ERC-8004 identity (with the
// ENSIP-25 attestation), ENSIP-28 accounts and proofs, ENSIP-31 payment preference, endpoints, addr, status and last-vote records,
// revokes its key's status / last-vote role and sets agent-context to a retired note; a second one on the committee's resolver adds
// the label to committee.retired (the live panel shows it as RETIRED). Logic: EnsAdmin.retire (src/ens.ts).
// Refuses the lender, the liquidator, every current committee member, and an agent whose Hedera account is not deleted.
// ENS_PK (the parent's owner) from the environment.
//   npx tsx scripts/ens-retire.ts oracle-c [--replaced-by oracle-d] [--reason "..."] [--parent keyring-credit.eth] [--force]
import type { Hex } from "viem";
import { EnsAdmin, ensRpc } from "../src/ens.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const label = args[0];
if (!label || label.startsWith("--")) throw new Error("usage: ens-retire.ts <label> [--replaced-by <label>] [--reason <text>] [--parent <name>] [--force]");
const parent = opt("--parent") ?? process.env.ENS_PARENT ?? "keyring-credit.eth";
const pk = process.env.ENS_PK as Hex | undefined;
if (!pk) throw new Error("ENS_PK is not set");
const admin = new EnsAdmin(pk, parent, ensRpc());
if (!(await admin.ownsParent())) throw new Error(`${admin.me.address} does not own ${parent}`);

const r = await admin.retire(label, { reason: opt("--reason") ?? "pruned from the oracle committee", replacedBy: opt("--replaced-by"), force: args.includes("--force") });
if (!r.hash) console.log(`${r.name}: already retired, nothing to do`);
else console.log(`${r.name} retired (${r.cleared.length} records cleared: ${r.cleared.join(", ")}): ${admin.local ? `fork:${r.hash}` : `https://sepolia.etherscan.io/tx/${r.hash}`}`);
