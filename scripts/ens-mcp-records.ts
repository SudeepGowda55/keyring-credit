// Publishes each live agent's MCP server on its ENS name (ENSIP-26 key agent-endpoint[mcp], the same family as agent-endpoint[a2a]):
//   agent-endpoint[mcp] = https://keyring-credit.vercel.app/api/mcp/<label>   (web/api/mcp/[agent].ts, read-only, Streamable HTTP)
// and replaces "No MCP endpoint." in the name's agent-context with a sentence naming it, in one multicall per name.
// The agents are the directory as ENS resolves it (lender, liquidator, committee members): nothing hand-listed.
// Without --write it only prints what it would change. Needs ENS_PK (the owner of the parent) to write.
//   npx tsx scripts/ens-mcp-records.ts [--write] [--only <label>] [--parent keyring-credit.eth] [--network testnet]
import { formatEther, type Hex } from "viem";
import { EnsAdmin, ensPublic, ensRpc, KEY, resolveDirectory, UNIVERSAL_RESOLVER } from "../src/ens.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const parent = opt("--parent") ?? process.env.ENS_PARENT ?? "keyring-credit.eth";
const network = opt("--network") ?? "testnet";
const only = opt("--only");
const write = args.includes("--write");
const SITE = (process.env.SITE_URL ?? "https://keyring-credit.vercel.app").replace(/\/$/, "");
export const MCP_KEY = "agent-endpoint[mcp]";
// kept in step with scripts/ens-agent-cards.ts MCP_SENTENCE
const MCP_SENTENCE = "MCP server at agent-endpoint[mcp] (Streamable HTTP, read-only tools: latest_decision, loan_status, agent_card, committee).";
const NO_MCP = "No MCP endpoint.";

const pub = ensPublic(ensRpc());
const dir = await resolveDirectory({ parent, network, pub });
const names = [dir.lender, dir.liquidator, ...dir.committee.members].map((c) => c.name).filter((n, i, all) => all.indexOf(n) === i);
const read = (name: string, key: string) => pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
const admin = write ? new EnsAdmin(process.env.ENS_PK as Hex, parent, ensRpc()) : null;
if (write) {
  if (!process.env.ENS_PK) throw new Error("ENS_PK is not set");
  if (!(await admin!.ownsParent())) throw new Error(`${admin!.me.address} does not own ${parent}`);
  console.log(`signer ${admin!.me.address}, ${formatEther(await pub.getBalance({ address: admin!.me.address }))} Sepolia ETH`);
}
console.log(`directory of ${parent} at Sepolia block ${dir.block}: ${names.join(", ")}`);
for (const name of names) {
  const label = name.slice(0, -(parent.length + 1));
  if (only && label !== only) continue;
  const url = `${SITE}/api/mcp/${label}`;
  const [cur, context] = await Promise.all([read(name, MCP_KEY), read(name, KEY.context)]);
  const records: Record<string, string> = {};
  if (cur !== url) records[MCP_KEY] = url;
  if (context?.includes(NO_MCP)) records[KEY.context] = context.replace(NO_MCP, MCP_SENTENCE);
  if (!Object.keys(records).length) { console.log(`${name}: ${MCP_KEY} = ${cur} already, agent-context names it`); continue; }
  if (!admin) { console.log(`${name}: would set ${Object.keys(records).join(" + ")} (${MCP_KEY} now ${cur ?? "unset"} -> ${url})`); continue; }
  const resolver = await admin.resolverOf(name);
  if (!resolver) throw new Error(`${name} has no resolver`);
  const { hash } = await admin.setTexts(resolver, name, records);
  const [back, ctx] = await Promise.all([read(name, MCP_KEY), read(name, KEY.context)]);
  console.log(`${name}: set ${Object.keys(records).join(" + ")} on resolver ${resolver}: ${admin.local ? `fork:${hash}` : `https://sepolia.etherscan.io/tx/${hash}`}`);
  console.log(`  read back through the Universal Resolver: ${MCP_KEY} = ${back}; agent-context names MCP: ${!!ctx?.includes(MCP_SENTENCE)}`);
}
