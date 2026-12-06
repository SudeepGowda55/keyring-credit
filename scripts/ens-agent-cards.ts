// Writes the static snapshot of every agent's A2A card, from ENS only (nothing hand-typed):
//   web/public/agents/<label>/agent-card.snapshot.json
// The card URL every agent's agent-endpoint[a2a] names, /agents/<label>/.well-known/agent-card.json, is answered by the A2A function
// (web/vercel.json rewrites it to web/api/a2a/[agent].ts), which builds the card from ENS on each request. That function falls back
// to this snapshot only when it cannot read ENS. Both are built by the same buildCard() (web/api/a2a/[agent].ts), from what the
// agent's name resolves to on Sepolia: Hedera account, key, HCS topic, HCS-14 UAID, ERC-8004 id, ENSIP-31 payment preference,
// agent-endpoint[web], the role in its agent-context, and the status / last-vote records the agent writes itself.
// The snapshot sits outside .well-known on purpose: a static file at the card URL would be served before the rewrite.
// Snapshots of names that left the directory (retired) are removed.
// With --set-ens (needs ENS_PK, the parent's owner) it then sets agent-endpoint[a2a] on each name to its card's URL, and updates
// the agent-context sentence about A2A to say the card names a read-only endpoint, one multicall per name. The site must be
// deployed for the URLs to answer.
//   npx tsx scripts/ens-agent-cards.ts [--set-ens] [--parent keyring-credit.eth] [--network testnet]
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Hex } from "viem";
import { EnsAdmin, ensData, ensPublic, ensRpc, KEY, resolveDirectory, UNIVERSAL_RESOLVER, type AgentCard } from "../src/ens.ts";
import { A2A_SENTENCE, a2aUrl, decodePayment, NO_A2A_SENTENCE, PAYMENT_KEY, SELF_KEYS } from "../src/ensRecords.ts";
import { buildCard } from "../web/api/a2a/[agent].ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const parent = opt("--parent") ?? process.env.ENS_PARENT ?? "keyring-credit.eth";
const network = opt("--network") ?? "testnet";
const SITE = process.env.SITE_URL ?? "https://keyring-credit.vercel.app";
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const OUT = new URL("../web/public/agents/", import.meta.url);
// agent-context sentence once the endpoint is live (src/ensRecords.ts A2A_SENTENCE said there is no A2A message server)
// and since web/api/mcp/[agent].ts: the MCP server named by agent-endpoint[mcp] (scripts/ens-mcp-records.ts sets it and this sentence)
const MCP_SENTENCE = "MCP server at agent-endpoint[mcp] (Streamable HTTP, read-only tools: latest_decision, loan_status, agent_card, committee).";
const PRE_MCP_SENTENCE = "A2A agent card at agent-endpoint[a2a]; it names a read-only A2A JSON-RPC endpoint (skills: latest decision from this agent's HCS topic, a loan's ENS record). The agent acts only on HCS. No MCP endpoint.";
const ENDPOINT_SENTENCE = PRE_MCP_SENTENCE.replace("No MCP endpoint.", MCP_SENTENCE);
// what agent-context said before the endpoint existed (A2A_SENTENCE until src/ensRecords.ts takes ENDPOINT_SENTENCE): kept literally,
// so --set-ens still finds and replaces it on chain once A2A_SENTENCE itself is the new text
const OLD_A2A_SENTENCE = "A2A agent card at agent-endpoint[a2a] (for discovery: skills, HCS topic, ERC-8004 id, payment; there is no A2A message server, the agent speaks only on HCS). No MCP endpoint.";
const endpointUrl = (label: string) => `${SITE.replace(/\/$/, "")}/api/a2a/${label}`;
const mcpUrl = (label: string) => `${SITE.replace(/\/$/, "")}/api/mcp/${label}`;
const pub = ensPublic(ensRpc());
const dir = await resolveDirectory({ parent, network, pub });
const block = BigInt(dir.block);
const text = async (name: string, key: string) => (await pub.getEnsText({ name, key, blockNumber: block, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)) || "";
const agents: AgentCard[] = [dir.lender, dir.liquidator, ...dir.committee.members].filter((c, i, all) => all.findIndex((x) => x.name === c.name) === i);

const written: { label: string; name: string; url: string }[] = [];
for (const c of agents) {
  const label = c.name.slice(0, -(parent.length + 1));
  const [context, web, registry, status, lastVote] = await Promise.all([text(c.name, KEY.context), text(c.name, KEY.web), text(c.name, KEY.erc8004Registry),
    text(c.name, SELF_KEYS.status), text(c.name, SELF_KEYS.lastVote)]);
  const role = context.match(/keyring-credit (.+?) agent on Hedera/)?.[1] ?? label;
  const pay = await ensData(pub, c.name, PAYMENT_KEY, block).catch(() => "0x" as Hex);
  const card = buildCard({ name: c.name, label, role, account: c.account, network: c.network, topic: c.topic, publicKey: c.publicKey, uaid: c.uaid,
    erc8004: c.erc8004, erc8004Registry: registry || undefined, web: web || undefined, payment: pay === "0x" ? undefined : pay,
    payIn: (pay === "0x" ? [] : decodePayment(pay) ?? []).map((e) => e.address ? `eip155:${e.chainId}:${e.address}` : `eip155:${e.chainId} native`),
    status: status || undefined, lastVote: lastVote || undefined, ensBlock: dir.block, site: SITE, mirror: MIRROR[c.network] ?? MIRROR.testnet }, "snapshot");
  const dirUrl = new URL(`${label}/`, OUT);
  mkdirSync(dirUrl, { recursive: true });
  rmSync(new URL(".well-known/", dirUrl), { recursive: true, force: true }); // an old static card here would shadow the live one
  writeFileSync(new URL("agent-card.snapshot.json", dirUrl), JSON.stringify(card, null, 2) + "\n");
  written.push({ label, name: c.name, url: a2aUrl(SITE, label) });
  console.log(`snapshot ${c.name} -> web/public/agents/${label}/agent-card.snapshot.json (served live at ${a2aUrl(SITE, label)}; MCP ${mcpUrl(label)})`);
}
// cards of names no longer in the directory (a retired oracle) go away with it
for (const l of readdirSync(OUT, { withFileTypes: true }))
  if (l.isDirectory() && !written.some((w) => w.label === l.name)) { rmSync(new URL(`${l.name}/`, OUT), { recursive: true }); console.log(`removed the card of ${l.name}.${parent} (not in the directory)`); }
writeFileSync(new URL("index.json", OUT), JSON.stringify({ parent, ensBlock: dir.block, network,
  note: "Generated from ENS by scripts/ens-agent-cards.ts. Each url is an A2A v1.0 AgentCard built from ENS on request (web/api/a2a/[agent].ts); snapshot is the static fallback written at ensBlock. Its JSONRPC interface is a read-only endpoint (latest HCS decision, loan records and outcomes); mcp is a read-only MCP server (Streamable HTTP) over the same reads plus the committee directory. The agents act on HCS.",
  agents: written.map((w) => ({ ...w, snapshot: `${SITE.replace(/\/$/, "")}/agents/${w.label}/agent-card.snapshot.json`, endpoint: endpointUrl(w.label), mcp: mcpUrl(w.label) })) }, null, 2) + "\n");

if (args.includes("--set-ens")) {
  const pk = process.env.ENS_PK as Hex | undefined;
  if (!pk) throw new Error("ENS_PK is not set");
  const admin = new EnsAdmin(pk, parent, ensRpc());
  if (!(await admin.ownsParent())) throw new Error(`${admin.me.address} does not own ${parent}`);
  for (const w of written) {
    const resolver = await admin.resolverOf(w.name); // each agent name has a resolver of its own (EAC per agent); older names the shared one
    const [cur, context] = await Promise.all([pub.getEnsText({ name: w.name, key: KEY.a2a, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null),
      pub.getEnsText({ name: w.name, key: KEY.context, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)]);
    const records: Record<string, string> = {};
    if (cur !== w.url) records[KEY.a2a] = w.url;
    if (context && !context.includes(ENDPOINT_SENTENCE)) {
      const old = [NO_A2A_SENTENCE, OLD_A2A_SENTENCE, A2A_SENTENCE, PRE_MCP_SENTENCE].find((x) => context.includes(x));
      if (old) records[KEY.context] = context.replace(old, ENDPOINT_SENTENCE);
    }
    if (!Object.keys(records).length) { console.log(`${w.name}: agent-endpoint[a2a] already set`); continue; }
    const { hash } = await admin.setTexts(resolver, w.name, records);
    console.log(`${w.name}: ${Object.keys(records).join(" + ")} = ${w.url}: ${admin.local ? `fork:${hash}` : `https://sepolia.etherscan.io/tx/${hash}`}`);
  }
}
