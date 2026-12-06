// Generates the static A2A agent card of every agent in the ENS directory, from ENS only (nothing hand-typed):
//   web/public/agents/<label>/.well-known/agent-card.json   (A2A v1.0 well-known path, under each agent's own prefix)
// Each card is built by a2aCard() (src/ensRecords.ts) from what the agent's name resolves to on Sepolia at one block: Hedera
// account, key, HCS topic, HCS-14 UAID, ERC-8004 id, ENSIP-31 payment preference, agent-endpoint[web] and the role in its
// agent-context. Cards of names that left the directory (retired) are removed.
// Each card also names the agent's read-only A2A JSON-RPC endpoint (web/api/a2a/[agent].ts, deployed with the site): binding JSONRPC,
// A2A 1.0 and 0.3, skills latest-decision and loan, next to the HEDERA-HCS interface the agent acts on.
// With --set-ens (needs ENS_PK, the parent's owner) it then sets agent-endpoint[a2a] on each name to its card's URL, and updates
// the agent-context sentence about A2A to say the card names a read-only endpoint, one multicall per name. The site must be
// deployed for the URLs to answer.
//   npx tsx scripts/ens-agent-cards.ts [--set-ens] [--parent keyring-credit.eth] [--network testnet]
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Hex } from "viem";
import { EnsAdmin, ensData, ensPublic, ensRpc, KEY, resolveDirectory, UNIVERSAL_RESOLVER, type AgentCard } from "../src/ens.ts";
import { A2A_SENTENCE, a2aCard, a2aUrl, decodePayment, NO_A2A_SENTENCE, PAYMENT_KEY } from "../src/ensRecords.ts";
import { SKILLS as ENDPOINT_SKILLS } from "../web/api/a2a/[agent].ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const parent = opt("--parent") ?? process.env.ENS_PARENT ?? "keyring-credit.eth";
const network = opt("--network") ?? "testnet";
const SITE = process.env.SITE_URL ?? "https://keyring-credit.vercel.app";
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const OUT = new URL("../web/public/agents/", import.meta.url);
// agent-context sentence once the endpoint is live (src/ensRecords.ts A2A_SENTENCE said there is no A2A message server)
const ENDPOINT_SENTENCE = "A2A agent card at agent-endpoint[a2a]; it names a read-only A2A JSON-RPC endpoint (skills: latest decision from this agent's HCS topic, a loan's ENS record). The agent acts only on HCS. No MCP endpoint.";
// what agent-context said before the endpoint existed (A2A_SENTENCE until src/ensRecords.ts takes ENDPOINT_SENTENCE): kept literally,
// so --set-ens still finds and replaces it on chain once A2A_SENTENCE itself is the new text
const OLD_A2A_SENTENCE = "A2A agent card at agent-endpoint[a2a] (for discovery: skills, HCS topic, ERC-8004 id, payment; there is no A2A message server, the agent speaks only on HCS). No MCP endpoint.";
const endpointUrl = (label: string) => `${SITE.replace(/\/$/, "")}/api/a2a/${label}`;
/** a2aCard() describes a discovery-only card; add the callable endpoint, its skills, and say which skills happen only on HCS. */
function withEndpoint(card: ReturnType<typeof a2aCard>, label: string, topic: string) {
  const url = endpointUrl(label);
  const NO_SERVER = /There is no A2A message server: .*$/;
  if (!NO_SERVER.test(card.description)) throw new Error(`a2aCard() description changed; update withEndpoint() so ${card.name}'s card does not contradict its endpoint`);
  return { ...card,
    description: card.description.replace(NO_SERVER, `Read-only A2A JSON-RPC endpoint: ${url} (skills latest-decision and loan; public HCS and ENS reads, no key, no model call). ` +
      `The agent acts only on HCS: every decision it makes is a message on topic ${topic}, readable through the mirror node interface below.`),
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }, { url, protocolBinding: "JSONRPC", protocolVersion: "0.3" }, ...card.supportedInterfaces],
    skills: [...ENDPOINT_SKILLS.map((x) => ({ id: x.id, name: x.name, description: x.description, tags: x.tags, examples: x.examples })),
      ...card.skills.map((x) => ({ ...x, description: `${x.description} Performed on HCS and Hedera, not callable over A2A.`, tags: [...x.tags, "hcs-only"] }))] };
}

const pub = ensPublic(ensRpc());
const dir = await resolveDirectory({ parent, network, pub });
const block = BigInt(dir.block);
const text = async (name: string, key: string) => (await pub.getEnsText({ name, key, blockNumber: block, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)) || "";
const agents: AgentCard[] = [dir.lender, dir.liquidator, ...dir.committee.members].filter((c, i, all) => all.findIndex((x) => x.name === c.name) === i);

const written: { label: string; name: string; url: string }[] = [];
for (const c of agents) {
  const label = c.name.slice(0, -(parent.length + 1));
  const [context, web, registry] = await Promise.all([text(c.name, KEY.context), text(c.name, KEY.web), text(c.name, KEY.erc8004Registry)]);
  const role = context.match(/keyring-credit (.+?) agent on Hedera/)?.[1] ?? label;
  const pay = await ensData(pub, c.name, PAYMENT_KEY, block).catch(() => "0x" as Hex);
  const card = withEndpoint(a2aCard({ name: c.name, label, role, account: c.account, network: c.network, topic: c.topic, publicKey: c.publicKey, uaid: c.uaid,
    erc8004: c.erc8004, erc8004Registry: registry || undefined, web: web || undefined, payment: pay === "0x" ? undefined : pay,
    payIn: (pay === "0x" ? [] : decodePayment(pay) ?? []).map((e) => e.address ? `eip155:${e.chainId}:${e.address}` : `eip155:${e.chainId} native`),
    ensBlock: dir.block, site: SITE, mirror: MIRROR[c.network] ?? MIRROR.testnet }), label, c.topic);
  const dirUrl = new URL(`${label}/.well-known/`, OUT);
  mkdirSync(dirUrl, { recursive: true });
  writeFileSync(new URL("agent-card.json", dirUrl), JSON.stringify(card, null, 2) + "\n");
  written.push({ label, name: c.name, url: a2aUrl(SITE, label) });
  console.log(`card ${c.name} -> web/public/agents/${label}/.well-known/agent-card.json`);
}
// cards of names no longer in the directory (a retired oracle) go away with it
for (const l of readdirSync(OUT, { withFileTypes: true }))
  if (l.isDirectory() && !written.some((w) => w.label === l.name)) { rmSync(new URL(`${l.name}/`, OUT), { recursive: true }); console.log(`removed the card of ${l.name}.${parent} (not in the directory)`); }
writeFileSync(new URL("index.json", OUT), JSON.stringify({ parent, ensBlock: dir.block, network,
  note: "Generated from ENS by scripts/ens-agent-cards.ts. Each agent-card.json is an A2A v1.0 AgentCard; its JSONRPC interface is a read-only endpoint (latest HCS decision, loan records). The agents act on HCS.",
  agents: written.map((w) => ({ ...w, endpoint: endpointUrl(w.label) })) }, null, 2) + "\n");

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
      const old = [NO_A2A_SENTENCE, OLD_A2A_SENTENCE, A2A_SENTENCE].find((x) => context.includes(x));
      if (old) records[KEY.context] = context.replace(old, ENDPOINT_SENTENCE);
    }
    if (!Object.keys(records).length) { console.log(`${w.name}: agent-endpoint[a2a] already set`); continue; }
    const { hash } = await admin.setTexts(resolver, w.name, records);
    console.log(`${w.name}: ${Object.keys(records).join(" + ")} = ${w.url}: ${admin.local ? `fork:${hash}` : `https://sepolia.etherscan.io/tx/${hash}`}`);
  }
}
