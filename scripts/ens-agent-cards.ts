// Generates the static A2A agent card of every agent in the ENS directory, from ENS only (nothing hand-typed):
//   web/public/agents/<label>/.well-known/agent-card.json   (A2A v1.0 well-known path, under each agent's own prefix)
// Each card is built by a2aCard() (src/ensRecords.ts) from what the agent's name resolves to on Sepolia at one block: Hedera
// account, key, HCS topic, HCS-14 UAID, ERC-8004 id, ENSIP-31 payment preference, agent-endpoint[web] and the role in its
// agent-context. Cards of names that left the directory (retired) are removed.
// With --set-ens (needs ENS_PK, the parent's owner) it then sets agent-endpoint[a2a] on each name to its card's URL, and updates
// the agent-context sentence that said no A2A endpoint is published, one multicall per name. The site must be deployed for the
// URLs to answer.
//   npx tsx scripts/ens-agent-cards.ts [--set-ens] [--parent keyring-credit.eth] [--network testnet]
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Hex } from "viem";
import { EnsAdmin, ensData, ensPublic, ensRpc, KEY, resolveDirectory, UNIVERSAL_RESOLVER, type AgentCard } from "../src/ens.ts";
import { A2A_SENTENCE, a2aCard, a2aUrl, decodePayment, NO_A2A_SENTENCE, PAYMENT_KEY } from "../src/ensRecords.ts";

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const parent = opt("--parent") ?? process.env.ENS_PARENT ?? "keyring-credit.eth";
const network = opt("--network") ?? "testnet";
const SITE = process.env.SITE_URL ?? "https://keyring-credit.vercel.app";
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const OUT = new URL("../web/public/agents/", import.meta.url);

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
  const card = a2aCard({ name: c.name, label, role, account: c.account, network: c.network, topic: c.topic, publicKey: c.publicKey, uaid: c.uaid,
    erc8004: c.erc8004, erc8004Registry: registry || undefined, web: web || undefined, payment: pay === "0x" ? undefined : pay,
    payIn: (pay === "0x" ? [] : decodePayment(pay) ?? []).map((e) => e.address ? `eip155:${e.chainId}:${e.address}` : `eip155:${e.chainId} native`),
    ensBlock: dir.block, site: SITE, mirror: MIRROR[c.network] ?? MIRROR.testnet });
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
  note: "Generated from ENS by scripts/ens-agent-cards.ts. Each agent-card.json is an A2A v1.0 AgentCard for discovery; there is no A2A message server, the agents speak on HCS.",
  agents: written }, null, 2) + "\n");

if (args.includes("--set-ens")) {
  const pk = process.env.ENS_PK as Hex | undefined;
  if (!pk) throw new Error("ENS_PK is not set");
  const admin = new EnsAdmin(pk, parent, ensRpc());
  if (!(await admin.ownsParent())) throw new Error(`${admin.me.address} does not own ${parent}`);
  const resolver = await admin.resolver("agents");
  for (const w of written) {
    const [cur, context] = await Promise.all([pub.getEnsText({ name: w.name, key: KEY.a2a, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null),
      pub.getEnsText({ name: w.name, key: KEY.context, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)]);
    const records: Record<string, string> = {};
    if (cur !== w.url) records[KEY.a2a] = w.url;
    if (context?.includes(NO_A2A_SENTENCE)) records[KEY.context] = context.replace(NO_A2A_SENTENCE, A2A_SENTENCE);
    if (!Object.keys(records).length) { console.log(`${w.name}: agent-endpoint[a2a] already set`); continue; }
    const { hash } = await admin.setTexts(resolver, w.name, records);
    console.log(`${w.name}: ${Object.keys(records).join(" + ")} = ${w.url}: ${admin.local ? `fork:${hash}` : `https://sepolia.etherscan.io/tx/${hash}`}`);
  }
}
