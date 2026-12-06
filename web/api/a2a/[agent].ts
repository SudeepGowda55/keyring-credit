// A2A JSON-RPC endpoint of one keyring-credit agent: POST /api/a2a/<label> (lender, liquidator, oracle-a, ...), and its agent card.
// Read-only. It holds no key, calls no model and reads no env: every answer comes from public data, found through ENS.
// The one exception is the lender's skill quote: it forwards {usdc, collateralHbar, termDays, minLtv?} to POST /api/quote (same origin,
// web/api/quote.ts), which asks the pricing model. A quote only: nothing is opened, signed or posted.
//   skill latest-decision  the agent's newest decision message on its own HCS topic (topic resolved from <label>.keyring-credit.eth,
//                          messages read from the Hedera mirror node); optional "type" (terms, vote, committee, decision, ...)
//   skill loan             what loan-N.keyring-credit.eth records on Sepolia (escrow, exit schedule, terms, debt and owed at open), read
//                          at one block through the ENSv2 Universal Resolver, joined with what happened since on Hedera (api/_lib/outcome.mjs):
//                          the loan's open message gives its run alias, then repaid / liquidation messages and the exit schedule's result
//   GET /agents/<label>/.well-known/agent-card.json (vercel.json rewrites it to GET /api/a2a/<label>?card=1): the A2A agent card, built
//                          from the name's ENS records at the latest Sepolia block on each request (cached 60 s). If ENS cannot be read the
//                          static snapshot written by scripts/ens-agent-cards.ts (/agents/<label>/agent-card.snapshot.json) is served instead.
// Methods: A2A 1.0 SendMessage / GetTask, and the 0.3 names message/send / tasks/get (each answered in its own dialect).
// Tasks are not stored: a task id names the exact read (HCS topic + sequence number, or loan + Sepolia block), so tasks/get
// repeats that read and returns the same data from any instance (a loan's outcome is read from the mirror node again).
import { BaseError, ContractFunctionRevertedError, createPublicClient, decodeFunctionResult, encodeFunctionData, http, namehash, parseAbi, toHex, type Address, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { aliasToEns, fromMirror, loanOutcome, type Outcome } from "../_lib/outcome.mjs";

export const PARENT = "keyring-credit.eth";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const UR: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"; // ENSv2 Universal Resolver (Sepolia)
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const TIMEOUT = 8000;
// one retry at most: a Vercel function has seconds, not the default three retries of 8 s each
const pub = createPublicClient({ chain: sepolia, transport: http(RPC, { timeout: TIMEOUT, retryCount: 1 }), batch: { multicall: true } });

// the decisions an agent writes on its topic (lender: terms, decline, open, committee, liquidation, repaid; oracle: vote, watch)
// and the lender node's own decision on each tick (decision: none / round / liquidate / liquidated)
export const DECISIONS = ["terms", "decline", "open", "committee", "liquidation", "repaid", "vote", "watch", "decision", "topup-request", "topup-recorded"];
const LOAN_KEYS = ["hedera.escrow", "hedera.network", "hedera.exitSchedule", "hcs.topic", "hcs.sequence", "loan.borrower", "loan.askUsdc", "loan.principalUsdc",
  "loan.debtUsdc", "loan.owed", "loan.maturity", "loan.usdcToken", "terms.ltv", "terms.liqLtv", "terms.apr", "terms.termDays"];
export const SKILLS = [
  { id: "latest-decision", name: "Latest decision on HCS", description: "Returns the agent's newest decision message from its own HCS topic (mirror node), with its sequence number and consensus time. Optional data field \"type\": one of " + DECISIONS.join(", ") + ".",
    tags: ["hedera", "hcs", "read-only"], examples: ["latest decision", "{\"skill\":\"latest-decision\",\"type\":\"terms\"}"] },
  { id: "loan", name: "Read a loan's ENS record and its outcome", description: "Resolves loan-N." + PARENT + " on Sepolia through the ENSv2 Universal Resolver (escrow, exit schedule, terms, debt and owed per lender as of opening) and joins what happened since from the Hedera mirror node: the run alias from its open message, then repaid, liquidation or safety-exit, with the transaction link, and the escrow's state now.",
    tags: ["ens", "ensv2", "read-only"], examples: ["loan 16", "{\"skill\":\"loan\",\"loan\":16}"] },
];
// the lender's only callable action over A2A: a quote from its pricing agent through /api/quote (never opens a loan)
export const QUOTE_SKILL = { id: "quote", name: "Quote an HBAR-backed USDC loan", description: "Asks the lender's pricing agent (the live agent's prompt and code bounds, on live CoinGecko data) for terms or a decline: data {\"skill\":\"quote\",\"usdc\":5,\"collateralHbar\":200,\"termDays\":14,\"minLtv\":0.3} (minLtv optional). Returns bounded LTV, liquidation LTV, APR and term with the model's reasoning, or its decline, and what fixed rules would say. A quote only: no loan is opened, nothing is signed or posted to HCS.",
  tags: ["defi", "lending", "llm", "quote"], examples: ["{\"skill\":\"quote\",\"usdc\":5,\"collateralHbar\":200,\"termDays\":14,\"minLtv\":0.3}"] };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/, TOPIC = /^0\.0\.\d{1,12}$/;
class RpcError extends Error {
  code: number; data?: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}
class Upstream extends Error {} // a public data source did not answer: the task fails, the request itself was fine

async function getJson(url: string) {
  let r: Response;
  try { r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { accept: "application/json" } }); }
  catch (e) { throw new Upstream(`${new URL(url).host} unreachable (${(e as Error).name})`); }
  if (r.status === 404) return null;
  if (!r.ok) throw new Upstream(`${new URL(url).host} answered ${r.status}`);
  return r.json() as Promise<any>;
}
// a record that is not set reads null; an RPC that does not answer is an upstream failure, never "not set"
async function text(name: string, key: string, blockNumber?: bigint) {
  try { return (await pub.getEnsText({ name, key, blockNumber, universalResolverAddress: UR })) || null; }
  catch (e) {
    if (answered(e)) return null; // the resolver answered with revert bytes: no such record
    throw new Upstream(`Sepolia RPC did not answer for ${name} ${key}`);
  }
}

// a revert counts as an answer only when revert bytes came back; a JSON-RPC error body (-32603, -32005, ...) is an RPC failure
export const answered = (e: unknown) => {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  return r instanceof ContractFunctionRevertedError && !!r.raw && r.raw !== "0x";
};
type Agent = { label: string; name: string; topic: string; network: string; mirror: string };
async function agentOf(label: string): Promise<Agent> {
  if (!LABEL.test(label)) throw new RpcError(-32602, `"${label.slice(0, 40)}" is not an agent label`);
  const name = `${label}.${PARENT}`;
  const [topic, network, context] = await Promise.all([text(name, "hedera.topic"), text(name, "hedera.network"), text(name, "agent-context")]);
  if (!topic || !network) throw new RpcError(-32602, context?.includes("RETIRED") ? `${name} is retired from the directory: ${context.split("\n").find((l) => l.startsWith("RETIRED")) ?? ""}`
    : `${name} publishes no hedera.topic / hedera.network: not an agent in the directory`, { ens: name });
  if (!TOPIC.test(topic) || !MIRROR[network]) throw new RpcError(-32602, `${name} records an unusable topic or network`, { ens: name, topic, network });
  return { label, name, topic, network, mirror: MIRROR[network] };
}

type Result = { summary: string; data: Record<string, unknown>; taskId: string };
const iso = (ts: string) => new Date(Number(ts.split(".")[0]) * 1000).toISOString();
const decode = (m: any) => { try { return JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { return null; } };
function line(m: Record<string, any>) {
  switch (m.type) {
    case "terms": return `terms for ${m.loan}: LTV ${m.terms?.ltv}, liquidation LTV ${m.terms?.liqLtv}, APR ${m.terms?.aprPct}%, ${m.terms?.termDays} d`;
    case "decline": return `declined ${m.loan ?? "a loan"}${m.reasoning ? `: ${m.reasoning}` : ""}`;
    case "committee": return `committee on ${m.loan} (${m.shock ?? m.round}): ${m.decision} (${m.votes})`;
    case "vote": return `${m.oracle} voted ${m.vote} on ${m.loan ?? m.round}${m.refused ? ` (refused: ${m.refused})` : ""}`;
    case "watch": return `${m.oracle} timer check of ${m.loan}: ${m.vote}`;
    case "liquidation": return `liquidation: seized ${m.seizedHbar} HBAR`;
    case "open": return `opened ${m.loan}, escrow ${m.escrow}`;
    case "repaid": return `${m.loan} repaid ${m.paidUsdc} USDC`;
    case "topup-request": return `asks ${m.hbar} HBAR top-up on ${m.loan} (LTV ${m.ltv} vs agreed ${m.termsLtv}; model ${m.model})`;
    case "topup-recorded": return `top-up recorded on ${m.loan}: +${m.amountHbar} HBAR, escrow ${m.escrowHbar} HBAR, LTV ${m.ltvBefore} -> ${m.ltvAfter}`;
    case "decision": return `lender node${m.loan ? ` on ${m.loan}` : ""}: ${m.act ?? m.action}${m.why ? ` (${m.why})` : ""}`;
    default: return `${m.type ?? "message"}${m.loan ? ` on ${m.loan}` : ""}`;
  }
}
// the lender's own messages name a loan by its run alias ("loan-3"); ENS calls it loan-N: say both when the topic ties them together
export function withEnsName(body: Record<string, any>, ens: Map<string, string>) {
  const n = typeof body.loan === "string" && !body.loan.includes(".") ? ens.get(body.loan) : undefined;
  return n ? { ...body, loan: `${body.loan} (ENS ${n.split(".")[0]})`, ensLoan: n } : body;
}
function fromMessage(a: Agent, msg: any, ens: Map<string, string> = new Map()): Result {
  const raw = decode(msg), seq = Number(msg.sequence_number);
  if (!raw || typeof raw !== "object") throw new Upstream(`HCS ${a.topic} #${seq} is not a JSON message`);
  const body = withEnsName(raw, ens);
  return { taskId: `kr1:${a.label}:decision:${a.topic}:${seq}`, summary: `${a.name} · HCS ${a.topic} #${seq} at ${iso(msg.consensus_timestamp)}: ${line(body)}`,
    data: { skill: "latest-decision", agent: a.name, network: a.network, topic: a.topic, sequence: seq, consensusTimestamp: msg.consensus_timestamp, at: iso(msg.consensus_timestamp),
      type: raw.type ?? null, ...(body.ensLoan ? { ensLoan: body.ensLoan } : {}), message: raw, source: `${a.mirror}/api/v1/topics/${a.topic}/messages/${seq}`, hashscan: `https://hashscan.io/${a.network}/topic/${a.topic}` } };
}
// newest first, up to 5 pages of 100: the lender node posts a decision every tick, so an older type can sit past the first page
async function latestDecision(a: Agent, type?: string): Promise<Result> {
  if (type != null && !DECISIONS.includes(type)) throw new RpcError(-32602, `type must be one of ${DECISIONS.join(", ")}`);
  const seen: any[] = [];
  let url: string | null = `${a.mirror}/api/v1/topics/${a.topic}/messages?order=desc&limit=100`, msg: any = null;
  for (let i = 0; url && i < 5 && !msg; i++) {
    const page: any = await getJson(url);
    const batch: any[] = page?.messages ?? [];
    seen.push(...batch);
    msg = batch.find((m: any) => { const b = decode(m); return b && (type ? b.type === type : DECISIONS.includes(b.type)); }) ?? null;
    url = page?.links?.next ? `${a.mirror}${page.links.next}` : null;
  }
  if (!msg) return { taskId: `kr1:${a.label}:none:${a.topic}:${type ?? "any"}`, summary: `${a.name}: no ${type ?? "decision"} message in the newest ${seen.length} on HCS ${a.topic}`,
    data: { skill: "latest-decision", agent: a.name, topic: a.topic, type: type ?? null, message: null } };
  return fromMessage(a, msg, await ensMapAround(a, Number(msg.sequence_number)));
}
// alias -> ENS name from the 100 messages before and the 100 after one message (a loan's rounds come after its terms and open, before
// its repaid): the same window for latest-decision and tasks/get, so both answer alike. Best effort: no map if the reads fail.
async function ensMapAround(a: Agent, seq: number) {
  const base = `${a.mirror}/api/v1/topics/${a.topic}/messages`;
  const [before, after] = await Promise.all([getJson(`${base}?sequencenumber=lte:${seq}&order=desc&limit=100`).catch(() => null),
    getJson(`${base}?sequencenumber=gte:${seq}&order=asc&limit=100`).catch(() => null)]);
  return aliasToEns([...(before?.messages ?? []), ...(after?.messages ?? [])].map(fromMirror));
}
async function decisionAt(a: Agent, topic: string, seq: number): Promise<Result> {
  if (topic !== a.topic) throw new RpcError(-32001, "Task not found", { reason: `${a.name} publishes on ${a.topic} now, not ${topic}` });
  const msg = await getJson(`${a.mirror}/api/v1/topics/${topic}/messages/${seq}`);
  if (!msg) throw new RpcError(-32001, "Task not found");
  return fromMessage(a, msg, await ensMapAround(a, seq));
}

const usdc = (micro: string | null) => (micro && /^\d+$/.test(micro) ? Number(micro) / 1e6 : null);
async function loan(a: Agent, n: number, at?: bigint): Promise<Result> {
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw new RpcError(-32602, "loan must be a whole number from 1 (loan-N." + PARENT + ")");
  const name = `loan-${n}.${PARENT}`;
  let block = at;
  try { block ??= await pub.getBlockNumber(); } catch { throw new Upstream("Sepolia RPC did not answer"); }
  const [vals, liquidatorTopic] = await Promise.all([Promise.all(LOAN_KEYS.map((k) => text(name, k, block))), text(`liquidator.${PARENT}`, "hedera.topic", block)]);
  const rec = Object.fromEntries(LOAN_KEYS.map((k, i) => [k, vals[i]]));
  const taskId = `kr1:${a.label}:loan:${n}:${block}`;
  const escrow = rec["hedera.escrow"], net = rec["hedera.network"] ?? "testnet";
  if (!escrow) return { taskId, summary: `${name} is not recorded (no hedera.escrow at Sepolia block ${block})`, data: { skill: "loan", ens: name, sepoliaBlock: String(block), found: false } };
  const ask = usdc(rec["loan.askUsdc"]), lent = usdc(rec["loan.principalUsdc"]), debt = usdc(rec["loan.debtUsdc"]);
  const maturitySec = rec["loan.maturity"] && /^\d+$/.test(rec["loan.maturity"]) ? Number(rec["loan.maturity"]) : null;
  const maturity = maturitySec ? new Date(maturitySec * 1000).toISOString() : null;
  const owed = (rec["loan.owed"] ?? "").split(",").map((x) => x.split(":")).filter((x) => x.length === 2).map(([lender, micro]) => ({ lender, usdc: usdc(micro) }));
  // what happened since the open, from the mirror node; a failed read leaves the ENS record standing and says so
  let outcome: Outcome | null = null, outcomeError: string | null = null;
  const topic = rec["hcs.topic"], seq = rec["hcs.sequence"];
  if (TOPIC.test(escrow) && MIRROR[net] && topic && TOPIC.test(topic) && seq && /^\d+$/.test(seq)) {
    try {
      outcome = await loanOutcome({ ensName: name, escrow, exitSchedule: rec["hedera.exitSchedule"] && TOPIC.test(rec["hedera.exitSchedule"]) ? rec["hedera.exitSchedule"] : null,
        hcsTopic: topic, hcsSeq: seq, liquidatorTopic: liquidatorTopic && TOPIC.test(liquidatorTopic) ? liquidatorTopic : null, maturity: maturitySec, network: net, mirror: MIRROR[net] }, getJson);
    } catch (e) { outcomeError = (e as Error).message; }
  } else outcomeError = `${name} records no usable hcs.topic / hcs.sequence for its open message`;
  const esc = outcome?.escrowNow;
  const summary = `${name}${outcome?.alias ? ` (run alias ${outcome.alias})` : ""}: ${ask != null ? `asked ${ask}, ` : ""}${lent != null ? `lent ${lent} USDC, ` : ""}${debt != null ? `debt at open ${debt} USDC` : "debt not recorded"}${maturity ? `, matures ${maturity.slice(0, 10)}` : ""}. ` +
    (outcome ? `Outcome: ${outcome.text}${outcome.links[0] ? ` (${outcome.links[0].url})` : ""}` : `Outcome not read: ${outcomeError}`) +
    `; escrow ${escrow}${esc ? ` ${esc.deleted ? "deleted" : `holds ${esc.hbar} HBAR`} now` : ""}`;
  return { taskId, summary,
    data: { skill: "loan", ens: name, runAlias: outcome?.alias ?? null, sepoliaBlock: String(block), found: true, records: rec, askUsdc: ask, lentUsdc: lent, debtUsdc: debt, maturity, owed,
      recordNote: "the ENS record is final at open: debt and owed are as of opening; the outcome is read from Hedera",
      outcome: outcome ? { kind: outcome.kind, text: outcome.text, at: outcome.at, links: outcome.links } : null, ...(outcomeError ? { outcomeError } : {}),
      escrowNow: esc ? { ...esc, readAt: new Date().toISOString() } : null,
      links: { ens: `https://sepolia.app.ens.domains/${name}`, escrow: `https://hashscan.io/${net}/account/${escrow}`, ...(rec["hedera.exitSchedule"] ? { exitSchedule: `https://hashscan.io/${net}/schedule/${rec["hedera.exitSchedule"]}` } : {}) } } };
}
function help(a: Agent): Result {
  const lender = a.label === "lender";
  return { taskId: `kr1:${a.label}:help`, summary: `${a.name} answers two read-only skills: "latest decision" (optionally "latest terms", "latest vote", ...) and "loan N" (loan-N.${PARENT})` +
    `${lender ? `, and "quote" (a data part {"skill":"quote","usdc":5,"collateralHbar":200,"termDays":14}): a quote from its pricing agent. It cannot open or sign anything over A2A` : `. It cannot open, price or sign anything over A2A`}: it acts only on HCS and Hedera.`,
    data: { skills: [...SKILLS, ...(lender ? [QUOTE_SKILL] : [])].map((s) => ({ id: s.id, description: s.description, examples: s.examples })) } };
}
// skill quote: one POST to /api/quote on the same origin, so the pricing has one implementation and one rate limit
async function quote(origin: string, args: Record<string, unknown>): Promise<Result> {
  const r = await fetch(`${origin}/api/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args), signal: AbortSignal.timeout(50_000) }).catch(() => null);
  const b = r ? await r.json().catch(() => null) : null;
  if (!r || !r.ok || !b) throw new Upstream(b?.error ?? `quote endpoint answered ${r?.status ?? "nothing"}`);
  const t = b.terms;
  const summary = b.decision === "decline" ? `the pricing agent declined: ${b.reasoning}`
    : `quote: LTV ${t.ltv}, liquidation LTV ${t.liqLtv}, APR ${t.aprPct}%, ${t.termDays} d, ${b.principalUsdc} USDC${b.meetsRequirements ? "" : ` (misses: ${(b.misses ?? []).join("; ")})`}. ${b.reasoning} (a quote only: no loan is opened)`;
  return { taskId: `kr1:lender:quote:${crypto.randomUUID()}`, summary, data: { skill: "quote", ...b } };
}


// ---------- the A2A agent card, from ENS (the same builder writes the static snapshots: scripts/ens-agent-cards.ts) ----------
const ROLE_SKILLS: Record<string, { id: string; name: string; description: string; tags: string[] }[]> = {
  lender: [
    { id: "price-loan", name: "Price an HBAR-backed USDC loan", description: "Reads the market and sets LTV, liquidation LTV, APR and term inside hard code limits; posts the terms on its HCS topic.", tags: ["defi", "lending", "hedera", "llm"] },
    { id: "open-loan", name: "Open a loan atomically", description: "Builds the 2-of-3 escrow from the ENS directory, schedules the immutable safety exit and opens the loan in one atomic transfer (lenders' allowances -> borrower, collateral -> escrow).", tags: ["hedera", "escrow", "scheduled-transactions"] },
    { id: "record-loan", name: "Record the loan in ENS", description: "Registers loan-N under the parent name with escrow, exit schedule, terms, debt and the HCS open message.", tags: ["ens", "ensv2"] },
  ],
  liquidator: [
    { id: "liquidate", name: "Execute a committee-approved liquidation", description: "Pays the lenders from its own USDC float in the same scheduled transfer that seizes the collateral the oracle committee priced.", tags: ["defi", "liquidation", "hedera"] },
  ],
  oracle: [
    { id: "vote-liquidation", name: "Vote hold or liquidate on a price round", description: "Checks the round's snapshot against its own market read and the loan's ENS record, asks its model, and posts a signed vote on its HCS topic.", tags: ["oracle", "llm", "risk"] },
    { id: "co-sign", name: "Co-sign a liquidation or safety exit", description: "Adds its ScheduleSign to a liquidation only after its own checks pass; never to anything else.", tags: ["hedera", "scheduled-transactions", "multisig"] },
  ],
};
export type CardInput = { name: string; label: string; role: string; account: string; network: string; topic: string; publicKey: string; uaid?: string; erc8004?: string;
  erc8004Registry?: string; web?: string; payment?: string; payIn?: string[]; status?: string; lastVote?: string; ensBlock: string; site: string; mirror: string };
/** A2A v1.0 AgentCard from what the agent's ENS name resolves to. "live": built on request; "snapshot": the static fallback file. */
export function buildCard(a: CardInput, source: "live" | "snapshot") {
  const kind = a.label === "lender" ? "lender" : a.label === "liquidator" ? "liquidator" : "oracle";
  const url = `${a.site.replace(/\/$/, "")}/api/a2a/${a.label}`;
  const mcp = `${a.site.replace(/\/$/, "")}/api/mcp/${a.label}`; // read-only MCP server over the same reads (web/api/mcp/[agent].ts), named by agent-endpoint[mcp]
  return {
    name: a.name,
    description: `keyring-credit ${a.role} agent on Hedera ${a.network} (account ${a.account}). ` +
      (source === "live" ? `Card built from ENS ${a.name} at Sepolia block ${a.ensBlock} when it was requested (cached up to 60 s). `
        : `Static snapshot generated from ENS ${a.name} at Sepolia block ${a.ensBlock}; served only when the live ENS read fails. `) +
      `Read-only A2A JSON-RPC endpoint: ${url} (skills latest-decision and loan: public HCS and ENS reads, no key, no model call${kind === "lender" ? "; skill quote: a quote from the pricing agent through /api/quote, never opens a loan" : ""}). ` +
      `MCP (Streamable HTTP, stateless, read-only tools latest_decision, loan_status, agent_card, committee${kind === "lender" ? ", plus quote_loan" : ""}): ${mcp}. ` +
      `The agent acts only on HCS: every decision it makes is a message on topic ${a.topic}, readable through the mirror node interface below.`,
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }, { url, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      { url: `${a.mirror}/api/v1/topics/${a.topic}/messages`, protocolBinding: "HEDERA-HCS", protocolVersion: "1.0" },
      { url: mcp, protocolBinding: "MCP", protocolVersion: "2025-06-18" }],
    provider: { organization: "keyring-credit", url: a.site },
    version: `ens-block-${a.ensBlock}`,
    ...(a.web ? { documentationUrl: a.web } : {}),
    capabilities: { streaming: false, pushNotifications: false, extensions: [{ uri: "https://docs.ens.domains/ensip/26", description: "Identity as published on the agent's ENS name (ENSIP-26/25/28/31, HCS-14)", required: false,
      params: { ens: a.name, hederaNetwork: a.network, hederaAccount: a.account, hederaTopic: a.topic, hederaPublicKey: a.publicKey, ...(a.uaid ? { hcs14Uaid: a.uaid } : {}),
        ...(a.erc8004 ? { erc8004AgentId: a.erc8004, erc8004Registry: a.erc8004Registry } : {}), ...(a.payment ? { paymentPreference: a.payment } : {}), ...(a.payIn?.length ? { payIn: a.payIn } : {}),
        ...(a.status ? { status: a.status } : {}), ...(a.lastVote ? { lastVote: a.lastVote } : {}) } }] },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [...[...SKILLS, ...(kind === "lender" ? [QUOTE_SKILL] : [])].map((x) => ({ id: x.id, name: x.name, description: x.description, tags: x.tags, examples: x.examples })),
      ...ROLE_SKILLS[kind].map((x) => ({ ...x, description: `${x.description} Performed on HCS and Hedera, not callable over A2A.`, tags: [...x.tags, "hcs-only"] }))],
  };
}
/** ENSIP-31 payment-preference (ERC-7930 entries) -> "eip155:<chain>:<token>" / "eip155:<chain> native"; null if malformed */
export function payInOf(v: string): string[] | null {
  if (!/^0x([0-9a-f]{2})*$/i.test(v)) return null;
  const b = Uint8Array.from((v.slice(2).match(/../g) ?? []).map((h) => parseInt(h, 16))), out: string[] = [];
  const hex = (x: Uint8Array) => Array.from(x, (y) => y.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < b.length;) {
    if (b.length - i < 6 || b[i] !== 0 || b[i + 1] !== 1 || b[i + 2] !== 0 || b[i + 3] !== 0 || !b[i + 4]) return null;
    const refLen = b[i + 4], alen = b[i + 5 + refLen], start = i + 6 + refLen;
    if ((alen !== 0 && alen !== 20) || b.length < start + alen) return null;
    const chain = BigInt(`0x${hex(b.slice(i + 5, i + 5 + refLen))}`).toString();
    out.push(alen ? `eip155:${chain}:0x${hex(b.slice(start, start + alen))}` : `eip155:${chain} native`);
    i = start + alen;
  }
  return out;
}
const UR_ABI = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes, address)"]);
const DATA_ABI = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);
// ENSIP-24 data record through the Universal Resolver: "0x" when unset; an unanswered RPC is an upstream failure
async function dataRecord(name: string, key: string, blockNumber: bigint): Promise<Hex> {
  try {
    const [res] = await pub.readContract({ address: UR, abi: UR_ABI, functionName: "resolve", blockNumber,
      args: [toHex(packetToBytes(name)), encodeFunctionData({ abi: DATA_ABI, functionName: "data", args: [namehash(name), key] })] });
    return decodeFunctionResult({ abi: DATA_ABI, functionName: "data", data: res });
  } catch (e) { if (answered(e)) return "0x"; throw new Upstream(`Sepolia RPC did not answer for ${name} ${key}`); }
}
const CARD_KEYS = ["hedera.account", "hedera.network", "hedera.topic", "hedera.publicKey", "hcs14.uaid", "erc8004.agentId", "erc8004.registry", "agent-endpoint[web]", "agent-context", "status", "last-vote"];
export async function cardFromEns(label: string, site: string) {
  if (!LABEL.test(label)) throw new RpcError(-32602, `"${label.slice(0, 40)}" is not an agent label`);
  const name = `${label}.${PARENT}`;
  let block: bigint;
  try { block = await pub.getBlockNumber(); } catch { throw new Upstream("Sepolia RPC did not answer"); }
  const [vals, pay] = await Promise.all([Promise.all(CARD_KEYS.map((k) => text(name, k, block))), dataRecord(name, "payment-preference", block)]);
  const r = Object.fromEntries(CARD_KEYS.map((k, i) => [k, vals[i]])) as Record<string, string | null>;
  const account = r["hedera.account"], network = r["hedera.network"], topic = r["hedera.topic"], publicKey = r["hedera.publicKey"];
  if (!account || !network || !topic || !publicKey) throw new RpcError(-32004, r["agent-context"]?.includes("RETIRED") ? `${name} is retired from the directory` : `${name} is not an agent in the directory (no Hedera account, key or topic)`, { ens: name });
  if (!TOPIC.test(topic) || !MIRROR[network]) throw new RpcError(-32004, `${name} records an unusable topic or network`, { ens: name });
  const role = r["agent-context"]?.match(/keyring-credit (.+?) agent on Hedera/)?.[1] ?? label;
  return buildCard({ name, label, role, account, network, topic, publicKey, uaid: r["hcs14.uaid"] ?? undefined, erc8004: r["erc8004.agentId"] ?? undefined,
    erc8004Registry: r["erc8004.registry"] ?? undefined, web: r["agent-endpoint[web]"] ?? undefined, payment: pay === "0x" ? undefined : pay, payIn: pay === "0x" ? [] : payInOf(pay) ?? [],
    status: r["status"] ?? undefined, lastVote: r["last-vote"] ?? undefined, ensBlock: String(block), site, mirror: MIRROR[network] }, "live");
}
const CARD_TTL = 60_000, CARD_BUDGET = 5_000;
const cardCache = new Map<string, { at: number; body: string; block: string }>();
const cardHeaders = (source: string, maxAge: number, extra: Record<string, string> = {}) => ({ "content-type": "application/json", "access-control-allow-origin": "*",
  "cache-control": `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=${maxAge * 5}`, "x-card-source": source, ...extra });
export async function cardResponse(label: string, origin: string, now = Date.now()): Promise<Response> {
  const key = `${origin}|${label}`, hit = cardCache.get(key);
  if (hit && now - hit.at < CARD_TTL) return new Response(hit.body, { headers: cardHeaders("ens-live (cached)", 60, { "x-ens-block": hit.block }) });
  try {
    // a slow RPC must leave time for the snapshot: give ENS CARD_BUDGET ms, then fall back
    let timer: ReturnType<typeof setTimeout> | undefined;
    const card = await Promise.race([cardFromEns(label, origin),
      new Promise<never>((_, no) => { timer = setTimeout(() => no(new Upstream(`ENS read took longer than ${CARD_BUDGET / 1000} s`)), CARD_BUDGET); })]).finally(() => clearTimeout(timer));
    const body = JSON.stringify(card, null, 2);
    cardCache.set(key, { at: now, body, block: card.version.replace("ens-block-", "") });
    return new Response(body, { headers: cardHeaders("ens-live", 60, { "x-ens-block": card.version.replace("ens-block-", "") }) });
  } catch (e) {
    if (e instanceof RpcError) return new Response(JSON.stringify({ error: e.message, ...(e.data ? { data: e.data } : {}) }), { status: 404, headers: cardHeaders("none", 60) });
    // ENS could not be read: the static snapshot of the last generated directory, said to be one
    const reason = e instanceof Upstream ? e.message : "card build failed";
    try {
      const r = await fetch(`${origin}/agents/${label}/agent-card.snapshot.json`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return new Response(await r.text(), { headers: cardHeaders("static-snapshot", 15, { "x-ens-error": reason.slice(0, 200) }) });
    } catch { /* no snapshot either */ }
    return new Response(JSON.stringify({ error: `ENS unreadable (${reason}) and no static snapshot for ${label}` }), { status: 503, headers: cardHeaders("none", 0) });
  }
}

// ---------- request parsing ----------
type Ask = { skill: "latest-decision"; type?: string } | { skill: "loan"; loan: number } | { skill: "quote"; args: Record<string, unknown> } | { skill: "help" };
export function parseAsk(message: any): Ask {
  const parts: any[] = Array.isArray(message?.parts) ? message.parts : [];
  for (const p of parts) {
    const d = p?.data;
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const skill = d.skill ?? d.skillId;
      if (skill === "loan") return { skill, loan: Number(String(d.loan ?? "").replace(/^loan-/, "").split(".")[0]) };
      if (skill === "latest-decision") return { skill, ...(d.type ? { type: String(d.type) } : {}) };
      if (skill === "quote") return { skill, args: { usdc: d.usdc, collateralHbar: d.collateralHbar, termDays: d.termDays, ...(d.minLtv != null ? { minLtv: d.minLtv } : {}) } };
    }
  }
  const t = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join(" ").toLowerCase();
  const n = t.match(/\bloan[-\s#]*(\d+)\b/);
  if (n) return { skill: "loan", loan: Number(n[1]) };
  if (/\b(latest|last|newest|decision|recent)\b/.test(t) || DECISIONS.some((x) => new RegExp(`\\b${x}\\b`).test(t))) {
    // "decision" alone means any decision; the lender node's tick messages are asked for as "node decision"
    const type = /\bnode decisions?\b/.test(t) ? "decision" : DECISIONS.find((x) => x !== "decision" && new RegExp(`\\b${x}s?\\b`).test(t));
    return { skill: "latest-decision", ...(type ? { type } : {}) };
  }
  return { skill: "help" };
}
export async function runTaskId(a: Agent, id: string): Promise<Result> {
  const m = id.match(/^kr1:([a-z0-9-]+):(decision|loan|help|none):?(.*)$/);
  if (!m || m[1] !== a.label) throw new RpcError(-32001, "Task not found");
  if (m[2] === "help") return help(a);
  if (m[2] === "none") { const [, type] = m[3].split(":"); return latestDecision(a, type === "any" ? undefined : type); }
  const [x, y] = m[3].split(":");
  if (m[2] === "decision" && TOPIC.test(x) && /^\d+$/.test(y)) return decisionAt(a, x, Number(y));
  if (m[2] === "loan" && /^\d+$/.test(x) && /^\d+$/.test(y)) return loan(a, Number(x), BigInt(y));
  throw new RpcError(-32001, "Task not found");
}

// ---------- A2A shapes: 1.0 (SendMessage, ROLE_*, TASK_STATE_*, member-named parts) or 0.3 (message/send, kind fields) ----------
const V1 = new Set(["SendMessage", "GetTask"]), V03 = new Set(["message/send", "tasks/get"]);
function task(v1: boolean, id: string, contextId: string, r: Result | null, failed?: string) {
  const textPart = (t: string) => (v1 ? { text: t } : { kind: "text", text: t });
  const status = { state: v1 ? (failed ? "TASK_STATE_FAILED" : "TASK_STATE_COMPLETED") : failed ? "failed" : "completed", timestamp: new Date().toISOString(),
    message: { ...(v1 ? {} : { kind: "message" }), role: v1 ? "ROLE_AGENT" : "agent", messageId: crypto.randomUUID(), taskId: id, contextId, parts: [textPart(failed ?? r!.summary)] } };
  const artifacts = r ? [{ artifactId: `${id}:result`, name: r.data.skill ? String(r.data.skill) : "help",
    parts: [textPart(r.summary), v1 ? { data: r.data, mediaType: "application/json" } : { kind: "data", data: r.data }] }] : [];
  return { ...(v1 ? {} : { kind: "task" }), id, contextId, status, artifacts };
}

const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
  "access-control-allow-headers": "content-type, a2a-version, a2a-extensions", "cache-control": "no-store" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 1), { status, headers: HEADERS });
const rpcError = (id: unknown, code: number, message: string, data?: unknown) => reply({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
// Vercel routes /api/a2a/<label> here with ?agent=<label>; the last path segment is the fallback (direct calls, tests)
// Vercel routes /api/a2a/<label> here with ?agent=<label>; a rewritten card request may still carry its original path
// (/agents/<label>/.well-known/agent-card.json), so the label is the segment before .well-known there
const labelOf = (req: Request) => {
  const u = new URL(req.url), q = u.searchParams.get("agent");
  if (q) return q;
  const parts = u.pathname.replace(/\/+$/, "").split("/");
  const wk = parts.indexOf(".well-known");
  return decodeURIComponent((wk > 0 ? parts[wk - 1] : parts.pop()) ?? "");
};
const wantsCard = (req: Request) => { const u = new URL(req.url); return u.searchParams.get("card") === "1" || u.pathname.endsWith("/agent-card.json"); };

export async function POST(req: Request): Promise<Response> {
  let body: any;
  try { body = await req.json(); } catch { return rpcError(null, -32700, "Invalid JSON payload"); }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return rpcError(body?.id, -32600, "Request payload validation error");
  const { id, method, params } = body;
  const version = req.headers.get("a2a-version");
  if (version && !/^(0\.3|1\.0)(\.\d+)?$/.test(version.trim())) return rpcError(id, -32009, "Version not supported", { supported: ["1.0", "0.3"] });
  if (!V1.has(method) && !V03.has(method)) return rpcError(id, -32601, "Method not found", { supported: [...V1, ...V03] });
  const v1 = V1.has(method);
  try {
    const a = await agentOf(labelOf(req));
    if (method === "GetTask" || method === "tasks/get") {
      if (typeof params?.id !== "string") return rpcError(id, -32602, "Invalid parameters", { need: "params.id" });
      let r: Result;
      try { r = await runTaskId(a, params.id); }
      catch (e) { if (e instanceof Upstream) return reply({ jsonrpc: "2.0", id, result: task(v1, params.id, `ctx-${params.id}`, null, e.message) }); throw e; }
      return reply({ jsonrpc: "2.0", id, result: task(v1, params.id, `ctx-${params.id}`, r) });
    }
    const message = params?.message;
    if (!message || !Array.isArray(message.parts)) return rpcError(id, -32602, "Invalid parameters", { need: "params.message.parts" });
    const ask = parseAsk(message);
    const contextId = typeof message.contextId === "string" ? message.contextId.slice(0, 100) : crypto.randomUUID();
    let r: Result;
    if (ask.skill === "quote" && a.label !== "lender") return rpcError(id, -32602, "Invalid parameters", { reason: "quote is the lender agent's skill: POST /api/a2a/lender" });
    try { r = ask.skill === "loan" ? await loan(a, ask.loan) : ask.skill === "latest-decision" ? await latestDecision(a, ask.type)
      : ask.skill === "quote" ? await quote(new URL(req.url).origin, ask.args) : help(a); }
    catch (e) {
      if (!(e instanceof Upstream)) throw e;
      const failId = `kr1:${a.label}:failed:${crypto.randomUUID()}`;
      return reply({ jsonrpc: "2.0", id, result: v1 ? { task: task(true, failId, contextId, null, e.message) } : task(false, failId, contextId, null, e.message) });
    }
    const t = task(v1, r.taskId, contextId, r);
    return reply({ jsonrpc: "2.0", id, result: v1 ? { task: t } : t });
  } catch (e) {
    if (e instanceof RpcError) return rpcError(id, e.code, e.message, e.data);
    if (e instanceof Upstream) return rpcError(id, -32603, "Internal error", { reason: e.message });
    return rpcError(id, -32603, "Internal error");
  }
}

// GET: a pointer for people who open the URL in a browser; the agent card is the machine-readable description
export async function GET(req: Request): Promise<Response> {
  const label = labelOf(req), origin = new URL(req.url).origin;
  if (!LABEL.test(label)) return rpcError(null, -32602, `"${label.slice(0, 40)}" is not an agent label`);
  if (wantsCard(req)) return cardResponse(label, origin);
  return reply({ endpoint: `${origin}/api/a2a/${label}`, protocol: "A2A JSON-RPC 2.0 over HTTP POST", methods: [...V1, ...V03], agentCard: `${origin}/agents/${label}/.well-known/agent-card.json`,
    skills: [...SKILLS.map((s) => s.id), ...(label === "lender" ? [QUOTE_SKILL.id] : [])], readOnly: "no key, no model call, no env: public HCS (mirror node) and ENS (Sepolia) reads only" + (label === "lender" ? "; the lender's skill quote forwards to /api/quote (a quote only, never opens a loan)" : ""),
    try: `curl -s ${origin}/api/a2a/${label} -H 'content-type: application/json' -H 'A2A-Version: 1.0' -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"role":"ROLE_USER","messageId":"m1","parts":[{"text":"latest decision"}]}}}'` });
}
// HEAD: same headers as GET, no body (curl -I on the card URL)
export async function HEAD(req: Request): Promise<Response> {
  const r = await GET(req);
  return new Response(null, { status: r.status, headers: r.headers });
}
export function OPTIONS(): Response { return new Response(null, { status: 204, headers: HEADERS }); }
