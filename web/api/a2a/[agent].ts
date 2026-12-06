// A2A JSON-RPC endpoint of one keyring-credit agent: POST /api/a2a/<label> (lender, liquidator, oracle-a, ...).
// Read-only. It holds no key, calls no model and reads no env: every answer comes from public data, found through ENS.
//   skill latest-decision  the agent's newest decision message on its own HCS topic (topic resolved from <label>.keyring-credit.eth,
//                          messages read from the Hedera mirror node); optional "type" (terms, vote, committee, ...)
//   skill loan             what loan-N.keyring-credit.eth records on Sepolia (escrow, exit schedule, terms, debt, owed), read at one
//                          block through the ENSv2 Universal Resolver, plus the escrow's HBAR balance on the mirror node now
// Methods: A2A 1.0 SendMessage / GetTask, and the 0.3 names message/send / tasks/get (each answered in its own dialect).
// Tasks are not stored: a task id names the exact read (HCS topic + sequence number, or loan + Sepolia block), so tasks/get
// repeats that read and returns the same data from any instance.
import { BaseError, ContractFunctionRevertedError, createPublicClient, http, type Address } from "viem";
import { sepolia } from "viem/chains";

export const PARENT = "keyring-credit.eth";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const UR: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"; // ENSv2 Universal Resolver (Sepolia)
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const TIMEOUT = 8000;
const pub = createPublicClient({ chain: sepolia, transport: http(RPC, { timeout: TIMEOUT }), batch: { multicall: true } });

// the decisions an agent writes on its topic (lender: terms, decline, open, committee, liquidation, repaid; oracle: vote, watch)
export const DECISIONS = ["terms", "decline", "open", "committee", "liquidation", "repaid", "vote", "watch"];
const LOAN_KEYS = ["hedera.escrow", "hedera.network", "hedera.exitSchedule", "hcs.topic", "hcs.sequence", "loan.borrower", "loan.askUsdc", "loan.principalUsdc",
  "loan.debtUsdc", "loan.owed", "loan.maturity", "loan.usdcToken", "terms.ltv", "terms.liqLtv", "terms.apr", "terms.termDays"];
export const SKILLS = [
  { id: "latest-decision", name: "Latest decision on HCS", description: "Returns the agent's newest decision message from its own HCS topic (mirror node), with its sequence number and consensus time. Optional data field \"type\": one of " + DECISIONS.join(", ") + ".",
    tags: ["hedera", "hcs", "read-only"], examples: ["latest decision", "{\"skill\":\"latest-decision\",\"type\":\"terms\"}"] },
  { id: "loan", name: "Read a loan's ENS record", description: "Resolves loan-N." + PARENT + " on Sepolia through the ENSv2 Universal Resolver (escrow, exit schedule, terms, debt, owed per lender) and adds the escrow's HBAR balance from the Hedera mirror node.",
    tags: ["ens", "ensv2", "read-only"], examples: ["loan 16", "{\"skill\":\"loan\",\"loan\":16}"] },
];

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
    default: return `${m.type ?? "message"}${m.loan ? ` on ${m.loan}` : ""}`;
  }
}
function fromMessage(a: Agent, msg: any): Result {
  const body = decode(msg), seq = Number(msg.sequence_number);
  if (!body || typeof body !== "object") throw new Upstream(`HCS ${a.topic} #${seq} is not a JSON message`);
  return { taskId: `kr1:${a.label}:decision:${a.topic}:${seq}`, summary: `${a.name} · HCS ${a.topic} #${seq} at ${iso(msg.consensus_timestamp)}: ${line(body)}`,
    data: { skill: "latest-decision", agent: a.name, network: a.network, topic: a.topic, sequence: seq, consensusTimestamp: msg.consensus_timestamp, at: iso(msg.consensus_timestamp),
      type: body.type ?? null, message: body, source: `${a.mirror}/api/v1/topics/${a.topic}/messages/${seq}`, hashscan: `https://hashscan.io/${a.network}/topic/${a.topic}` } };
}
async function latestDecision(a: Agent, type?: string): Promise<Result> {
  if (type != null && !DECISIONS.includes(type)) throw new RpcError(-32602, `type must be one of ${DECISIONS.join(", ")}`);
  const page = await getJson(`${a.mirror}/api/v1/topics/${a.topic}/messages?order=desc&limit=100`);
  const msg = (page?.messages ?? []).find((m: any) => { const b = decode(m); return b && (type ? b.type === type : DECISIONS.includes(b.type)); });
  if (!msg) return { taskId: `kr1:${a.label}:none:${a.topic}:${type ?? "any"}`, summary: `${a.name}: no ${type ?? "decision"} message in the newest 100 on HCS ${a.topic}`,
    data: { skill: "latest-decision", agent: a.name, topic: a.topic, type: type ?? null, message: null } };
  return fromMessage(a, msg);
}
async function decisionAt(a: Agent, topic: string, seq: number): Promise<Result> {
  if (topic !== a.topic) throw new RpcError(-32001, "Task not found", { reason: `${a.name} publishes on ${a.topic} now, not ${topic}` });
  const msg = await getJson(`${a.mirror}/api/v1/topics/${topic}/messages/${seq}`);
  if (!msg) throw new RpcError(-32001, "Task not found");
  return fromMessage(a, msg);
}

const usdc = (micro: string | null) => (micro && /^\d+$/.test(micro) ? Number(micro) / 1e6 : null);
async function loan(a: Agent, n: number, at?: bigint): Promise<Result> {
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw new RpcError(-32602, "loan must be a whole number from 1 (loan-N." + PARENT + ")");
  const name = `loan-${n}.${PARENT}`;
  let block = at;
  try { block ??= await pub.getBlockNumber(); } catch { throw new Upstream("Sepolia RPC did not answer"); }
  const vals = await Promise.all(LOAN_KEYS.map((k) => text(name, k, block)));
  const rec = Object.fromEntries(LOAN_KEYS.map((k, i) => [k, vals[i]]));
  const taskId = `kr1:${a.label}:loan:${n}:${block}`;
  const escrow = rec["hedera.escrow"], net = rec["hedera.network"] ?? "testnet";
  if (!escrow) return { taskId, summary: `${name} is not recorded (no hedera.escrow at Sepolia block ${block})`, data: { skill: "loan", ens: name, sepoliaBlock: String(block), found: false } };
  let escrowNow: Record<string, unknown> | null = null;
  if (TOPIC.test(escrow) && MIRROR[net]) {
    const acct = await getJson(`${MIRROR[net]}/api/v1/accounts/${escrow}`).catch(() => null);
    if (acct) escrowNow = { hbar: Number(acct.balance?.balance ?? 0) / 1e8, deleted: !!acct.deleted, readAt: new Date().toISOString() };
  }
  const ask = usdc(rec["loan.askUsdc"]), lent = usdc(rec["loan.principalUsdc"]), debt = usdc(rec["loan.debtUsdc"]);
  const maturity = rec["loan.maturity"] && /^\d+$/.test(rec["loan.maturity"]) ? new Date(Number(rec["loan.maturity"]) * 1000).toISOString() : null;
  const owed = (rec["loan.owed"] ?? "").split(",").map((x) => x.split(":")).filter((x) => x.length === 2).map(([lender, micro]) => ({ lender, usdc: usdc(micro) }));
  return { taskId, summary: `${name}: ${ask != null ? `asked ${ask}, ` : ""}${lent != null ? `lent ${lent} USDC, ` : ""}${debt != null ? `owes ${debt} USDC` : "debt not recorded"}${maturity ? ` by ${maturity.slice(0, 10)}` : ""}; escrow ${escrow}${escrowNow ? ` holds ${escrowNow.hbar} HBAR${escrowNow.deleted ? " (deleted)" : ""} now` : ""}`,
    data: { skill: "loan", ens: name, sepoliaBlock: String(block), found: true, records: rec, askUsdc: ask, lentUsdc: lent, debtUsdc: debt, maturity, owed, escrowNow,
      links: { ens: `https://sepolia.app.ens.domains/${name}`, escrow: `https://hashscan.io/${net}/account/${escrow}`, ...(rec["hedera.exitSchedule"] ? { exitSchedule: `https://hashscan.io/${net}/schedule/${rec["hedera.exitSchedule"]}` } : {}) } } };
}
function help(a: Agent): Result {
  return { taskId: `kr1:${a.label}:help`, summary: `${a.name} answers two read-only skills: "latest decision" (optionally "latest terms", "latest vote", ...) and "loan N" (loan-N.${PARENT}). It cannot open, price or sign anything over A2A: it acts only on HCS and Hedera.`,
    data: { skills: SKILLS.map((s) => ({ id: s.id, description: s.description, examples: s.examples })) } };
}

// ---------- request parsing ----------
type Ask = { skill: "latest-decision"; type?: string } | { skill: "loan"; loan: number } | { skill: "help" };
export function parseAsk(message: any): Ask {
  const parts: any[] = Array.isArray(message?.parts) ? message.parts : [];
  for (const p of parts) {
    const d = p?.data;
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const skill = d.skill ?? d.skillId;
      if (skill === "loan") return { skill, loan: Number(String(d.loan ?? "").replace(/^loan-/, "").split(".")[0]) };
      if (skill === "latest-decision") return { skill, ...(d.type ? { type: String(d.type) } : {}) };
    }
  }
  const t = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join(" ").toLowerCase();
  const n = t.match(/\bloan[-\s#]*(\d+)\b/);
  if (n) return { skill: "loan", loan: Number(n[1]) };
  if (/\b(latest|last|newest|decision|recent)\b/.test(t) || DECISIONS.some((x) => new RegExp(`\\b${x}\\b`).test(t))) {
    const type = DECISIONS.find((x) => new RegExp(`\\b${x}s?\\b`).test(t));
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

const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, a2a-version, a2a-extensions", "cache-control": "no-store" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 1), { status, headers: HEADERS });
const rpcError = (id: unknown, code: number, message: string, data?: unknown) => reply({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
// Vercel routes /api/a2a/<label> here with ?agent=<label>; the last path segment is the fallback (direct calls, tests)
const labelOf = (req: Request) => { const u = new URL(req.url); return u.searchParams.get("agent") ?? decodeURIComponent(u.pathname.replace(/\/+$/, "").split("/").pop() ?? ""); };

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
    try { r = ask.skill === "loan" ? await loan(a, ask.loan) : ask.skill === "latest-decision" ? await latestDecision(a, ask.type) : help(a); }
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
  return reply({ endpoint: `${origin}/api/a2a/${label}`, protocol: "A2A JSON-RPC 2.0 over HTTP POST", methods: [...V1, ...V03], agentCard: `${origin}/agents/${label}/.well-known/agent-card.json`,
    skills: SKILLS.map((s) => s.id), readOnly: "no key, no model call, no env: public HCS (mirror node) and ENS (Sepolia) reads only",
    try: `curl -s ${origin}/api/a2a/${label} -H 'content-type: application/json' -H 'A2A-Version: 1.0' -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"role":"ROLE_USER","messageId":"m1","parts":[{"text":"latest decision"}]}}}'` });
}
export function OPTIONS(): Response { return new Response(null, { status: 204, headers: HEADERS }); }
