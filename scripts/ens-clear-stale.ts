// One-off cleanup: earlier runs (before publishAgent cleared the previous attestation) left ENSIP-25 records for ERC-8004
// agent ids that no longer belong to the name. For each `label:id` given, the record is read on Sepolia and, if still set
// and not the name's current erc8004.agentId, cleared in one multicall per name.
//   ENS_PK=... ENS_PARENT=keyring-credit.eth npx tsx scripts/ens-clear-stale.ts lender:354,359,366 liquidator:355,360
import type { Hex } from "viem";
import { KEY, UNIVERSAL_RESOLVER } from "../src/ens.ts";
import { ensip25Key } from "../src/erc7930.ts";
import { Fleet } from "../src/fleet.ts";

const parent = process.env.ENS_PARENT ?? "keyring-credit.eth";
const fleet = new Fleet(process.env.ENS_PK as Hex, parent, process.env.ENS_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com", "/dev/null");
await fleet.setup();
for (const arg of process.argv.slice(2)) {
  const [label, ids] = arg.split(":");
  const name = `${label}.${parent}`;
  const read = (key: string) => fleet.pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
  const current = await read(KEY.erc8004);
  const stale: Record<string, string> = {};
  for (const id of ids.split(",")) if (id !== current && (await read(ensip25Key(id)))) stale[ensip25Key(id)] = "";
  if (!Object.keys(stale).length) { console.log(`${name}: nothing stale (current agent ${current})`); continue; }
  const r = await fleet.setTexts(await fleet.resolverOf(name), name, stale); // the resolver the name uses (its own agent resolver once published with EAC)
  console.log(`${name}: cleared ${Object.keys(stale).length} stale ENSIP-25 records (current agent ${current}): https://sepolia.etherscan.io/tx/${r.hash}`);
}
process.exit(0); // the Hedera and viem clients keep sockets open
