// MCP server of one keyring-credit agent: POST /api/mcp/<label> (also /agents/<label>/mcp through web/vercel.json).
// Model Context Protocol over Streamable HTTP, stateless: every JSON-RPC 2.0 POST is answered with one application/json body,
// no session id, no SSE stream (GET / DELETE answer 405). Methods: initialize, ping, tools/list, tools/call; notifications get 202.
// Read-only, like the A2A endpoint it fronts: no key, no env, no model call. Tools:
//   latest_decision {type?}  the agent's newest decision on its own HCS topic       -> A2A skill latest-decision (same origin)
//   loan_status {n}          loan-N.keyring-credit.eth on Sepolia + its Hedera outcome -> A2A skill loan (same origin)
//   agent_card               the A2A agent card, built from the name's ENS records   -> /agents/<label>/.well-known/agent-card.json
//   committee                the directory as ENS states it at one Sepolia block: committee.members / committee.threshold,
//                            and lender, liquidator and each member's Hedera account, topic and endpoints (read here with viem)
// The two A2A-backed tools call the A2A function over HTTP on the same origin, so each read has one implementation.
// Lender only: quote_loan {usdc, collateralHbar, termDays, minLtv?} -> POST /api/quote (same origin): a quote from the pricing
// agent (it calls a model, so not read-only in cost, but it opens, signs and posts nothing).
import { BaseError, ContractFunctionRevertedError, createPublicClient, http, type Address } from "viem";
import { sepolia } from "viem/chains";

const PARENT = "keyring-credit.eth";
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const UR: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"; // ENSv2 Universal Resolver (Sepolia)
const TIMEOUT = 8000, A2A_TIMEOUT = 55000; // quote_loan waits on a model call (api/quote.ts)
const pub = createPublicClient({ chain: sepolia, transport: http(RPC, { timeout: TIMEOUT, retryCount: 1 }), batch: { multicall: true } });

// newest first; initialize answers with the client's version when it is one of these, else the newest
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER = { name: "keyring-credit-agent", title: "keyring-credit agent (read-only)", version: "1.0.0" };
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const DECISIONS = ["terms", "decline", "open", "committee", "liquidation", "repaid", "vote", "watch", "decision", "topup-request", "topup-recorded"];
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const QUOTE_TOOL = { name: "quote_loan", title: "Quote a loan from the pricing agent",
  description: "Asks the lender's pricing agent (the live agent's prompt and code bounds, on live CoinGecko HBAR data) to price a USDC loan against HBAR collateral: bounded LTV, liquidation LTV, APR and term with the model's reasoning, or its decline, plus what fixed rules would say. termDays and minLtv (optional) are hard requirements; usdc is the ask, sized by the agent's LTV. A quote only: no loan is opened, nothing is signed or posted to HCS. Rate limited (5 a minute per IP, a daily cap).",
  inputSchema: { type: "object", properties: { usdc: { type: "number", exclusiveMinimum: 0, description: "USDC asked" }, collateralHbar: { type: "number", exclusiveMinimum: 0, description: "HBAR offered as collateral" },
    termDays: { type: "integer", minimum: 1, maximum: 60, description: "the term required, days" }, minLtv: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "optional: the least LTV the borrower takes (minUsdc = minLtv x collateral value)" } },
    required: ["usdc", "collateralHbar", "termDays"], additionalProperties: false },
  annotations: { title: "Quote a loan from the pricing agent", readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } };
const toolsFor = (label: string) => (label === "lender" ? [...TOOLS, QUOTE_TOOL] : TOOLS);
const TOOLS = [
  { name: "latest_decision", title: "Latest decision on HCS",
    description: "The agent's newest decision message from its own Hedera Consensus Service topic (read from the Hedera testnet mirror node; the topic is found through the agent's ENS name), with sequence number, consensus time and HashScan link. Optional type filters the decision kind.",
    inputSchema: { type: "object", properties: { type: { type: "string", enum: DECISIONS, description: "terms, decline, open, committee, liquidation, repaid (lender); vote, watch (oracles); decision (the lender node's tick); topup-request, topup-recorded (lender: collateral top-ups)" } }, additionalProperties: false },
    annotations: { title: "Latest decision on HCS", ...RO } },
  { name: "loan_status", title: "Loan record and outcome",
    description: `What loan-N.${PARENT} records on Sepolia through the ENSv2 Universal Resolver (escrow, safety-exit schedule, terms, debt and owed per lender at opening), joined with what happened since on Hedera testnet: repaid, liquidated or safety exit, with transaction links and the escrow's balance now.`,
    inputSchema: { type: "object", properties: { n: { type: "integer", minimum: 1, description: `the N of loan-N.${PARENT}` } }, required: ["n"], additionalProperties: false },
    annotations: { title: "Loan record and outcome", ...RO } },
  { name: "agent_card", title: "A2A agent card from ENS",
    description: "The agent's A2A v1.0 agent card, built from its ENS records (Hedera account, public key, HCS topic, HCS-14 UAID, ERC-8004 id, ENSIP-31 payment preference, status, last vote) at the latest Sepolia block.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { title: "A2A agent card from ENS", ...RO } },
  { name: "committee", title: "Agent directory and oracle committee",
    description: `The directory as ENS states it at one Sepolia block: committee.${PARENT} members and threshold (how many oracle signatures a liquidation needs), and for the lender, the liquidator and each committee member: Hedera account, HCS topic, status and A2A / MCP endpoints.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { title: "Agent directory and oracle committee", ...RO } },
];

class RpcError extends Error {
  code: number; data?: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}
type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const ok = (summary: string, data: Record<string, unknown>): ToolResult =>
  ({ content: [{ type: "text", text: summary }, { type: "text", text: JSON.stringify(data, null, 1) }], structuredContent: data });
const fail = (message: string, data?: Record<string, unknown>): ToolResult =>
  ({ content: [{ type: "text", text: message }], ...(data ? { structuredContent: data } : {}), isError: true });

async function fetchJson(url: string, init?: RequestInit) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(A2A_TIMEOUT) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: null as any }; }
}
// one A2A SendMessage with a data part naming the skill; the task's artifact carries the summary text and the JSON data
async function viaA2a(origin: string, label: string, data: Record<string, unknown>): Promise<ToolResult> {
  const endpoint = `${origin}/api/a2a/${label}`;
  let res;
  try {
    res = await fetchJson(endpoint, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", messageId: crypto.randomUUID(), parts: [{ data }] } } }) });
  } catch (e) { return fail(`A2A endpoint ${endpoint} did not answer (${(e as Error).name})`); }
  const b = res.body;
  if (!b) return fail(`A2A endpoint ${endpoint} answered ${res.status} without JSON`);
  if (b.error) return fail(`${b.error.message}${b.error.data?.reason ? `: ${b.error.data.reason}` : ""}`, { a2aError: b.error, a2a: endpoint });
  const t = b.result?.task;
  const parts: any[] = t?.artifacts?.[0]?.parts ?? [];
  const summary = parts.find((p) => typeof p.text === "string")?.text ?? t?.status?.message?.parts?.[0]?.text ?? "no answer";
  const out = parts.find((p) => p.data && typeof p.data === "object")?.data;
  if (!t || t.status?.state !== "TASK_STATE_COMPLETED" || !out) return fail(summary, { a2aTask: t?.id ?? null, state: t?.status?.state ?? null, a2a: endpoint });
  return ok(summary, { ...out, a2aTask: t.id, a2a: endpoint });
}
async function quoteLoan(origin: string, args: Record<string, unknown>): Promise<ToolResult> {
  let res;
  try { res = await fetchJson(`${origin}/api/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) }); }
  catch (e) { return fail(`quote endpoint did not answer (${(e as Error).name})`); }
  const b = res.body;
  if (res.status !== 200 || !b) return fail(b?.error ?? `quote endpoint answered ${res.status}`);
  const t = b.terms;
  return ok(b.decision === "decline" ? `The pricing agent declined: ${b.reasoning} (a quote only)` : `Quote: LTV ${t.ltv}, liquidation LTV ${t.liqLtv}, APR ${t.aprPct}%, ${t.termDays} d, ` +
    `${b.principalUsdc} USDC${b.meetsRequirements ? "" : ` (misses: ${(b.misses ?? []).join("; ")})`}. ${b.reasoning} (a quote only: no loan is opened)`, b);
}
async function agentCard(origin: string, label: string): Promise<ToolResult> {
  const url = `${origin}/agents/${label}/.well-known/agent-card.json`;
  let res;
  try { res = await fetchJson(url, { headers: { accept: "application/json" } }); }
  catch (e) { return fail(`agent card ${url} did not answer (${(e as Error).name})`); }
  if (res.status !== 200 || !res.body?.name) return fail(res.body?.error ?? `agent card ${url} answered ${res.status}`, { url });
  return ok(`${res.body.name}: A2A agent card, ${res.body.version}, ${res.body.skills?.length ?? 0} skills (${url})`, { url, card: res.body });
}

// ---------- committee: read the records here, at one block ----------
const text = async (name: string, key: string, blockNumber: bigint) => {
  try { return (await pub.getEnsText({ name, key, blockNumber, universalResolverAddress: UR })) || null; }
  catch (e) {
    // revert bytes from the resolver mean "not set"; a JSON-RPC error body is an RPC failure (as in the A2A function)
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (r instanceof ContractFunctionRevertedError && !!r.raw && r.raw !== "0x") return null;
    throw e;
  }
};
const MEMBER_KEYS = ["hedera.account", "hedera.topic", "hedera.network", "status", "agent-endpoint[a2a]", "agent-endpoint[mcp]"];
async function committee(): Promise<ToolResult> {
  let block: bigint;
  try { block = await pub.getBlockNumber(); } catch { return fail("Sepolia RPC did not answer"); }
  try {
    const cname = `committee.${PARENT}`;
    const [membersRaw, thresholdRaw, retiredRaw] = await Promise.all([text(cname, "committee.members", block), text(cname, "committee.threshold", block), text(cname, "committee.retired", block)]);
    const members = (membersRaw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const threshold = Number(thresholdRaw);
    // the same rule the agents apply (src/ens.ts): at least 2 signatures, at most the member count
    const thresholdOk = Number.isInteger(threshold) && threshold >= 2 && threshold <= members.length;
    const agent = async (label: string, role: string) => {
      const name = `${label}.${PARENT}`;
      const v = await Promise.all(MEMBER_KEYS.map((k) => text(name, k, block)));
      const r = Object.fromEntries(MEMBER_KEYS.map((k, i) => [k, v[i]]));
      return { label, role, ens: name, account: r["hedera.account"], topic: r["hedera.topic"], network: r["hedera.network"], status: r.status,
        a2aCard: r["agent-endpoint[a2a]"], mcp: r["agent-endpoint[mcp]"], hashscan: r["hedera.account"] ? `https://hashscan.io/${r["hedera.network"] ?? "testnet"}/account/${r["hedera.account"]}` : null };
    };
    const [lender, liquidator, ...oracles] = await Promise.all([agent("lender", "lender"), agent("liquidator", "liquidator"), ...members.map((m) => agent(m, "oracle"))]);
    const summary = `committee.${PARENT} at Sepolia block ${block}: ${members.length} oracles (${members.join(", ") || "none"}), ${thresholdRaw ?? "no"} of them must sign` +
      `${thresholdOk ? "" : " (INVALID threshold: the agents refuse this directory)"}; lender ${lender.account ?? "unset"}, liquidator ${liquidator.account ?? "unset"}`;
    return ok(summary, { sepoliaBlock: String(block), committee: cname, members, threshold: thresholdRaw, thresholdValid: thresholdOk,
      retired: (retiredRaw ?? "").split(",").map((s) => s.trim()).filter(Boolean), lender, liquidator, oracles, ens: `https://sepolia.app.ens.domains/${cname}` });
  } catch (e) { return fail(`Sepolia RPC did not answer (${(e as Error).name})`); }
}

async function callTool(origin: string, label: string, name: unknown, args: any): Promise<ToolResult> {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  switch (name) {
    case "latest_decision":
      if (a.type != null && !DECISIONS.includes(a.type)) throw new RpcError(-32602, `type must be one of ${DECISIONS.join(", ")}`);
      return viaA2a(origin, label, { skill: "latest-decision", ...(a.type ? { type: a.type } : {}) });
    case "loan_status": {
      const n = Number(a.n);
      if (!Number.isInteger(n) || n < 1 || n > 100000) throw new RpcError(-32602, `n must be a whole number from 1 (loan-N.${PARENT})`);
      return viaA2a(origin, label, { skill: "loan", loan: n });
    }
    case "agent_card": return agentCard(origin, label);
    case "committee": return committee();
    case "quote_loan":
      if (label !== "lender") throw new RpcError(-32602, "quote_loan is the lender agent's tool: /api/mcp/lender");
      return quoteLoan(origin, { usdc: a.usdc, collateralHbar: a.collateralHbar, termDays: a.termDays, ...(a.minLtv != null ? { minLtv: a.minLtv } : {}) });
    default: throw new RpcError(-32602, `Unknown tool: ${String(name).slice(0, 60)}`);
  }
}

const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS, DELETE",
  "access-control-allow-headers": "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id", "access-control-expose-headers": "mcp-protocol-version", "cache-control": "no-store" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const rpcError = (id: unknown, code: number, message: string, data?: unknown) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
// /api/mcp/<label> (Vercel adds ?agent=<label>) or the rewritten /agents/<label>/mcp
const labelOf = (req: Request) => {
  const u = new URL(req.url), q = u.searchParams.get("agent");
  if (q) return q;
  const parts = u.pathname.replace(/\/+$/, "").split("/");
  if (parts[parts.length - 1] === "mcp" && parts[parts.length - 3] === "agents") parts.pop();
  return decodeURIComponent(parts.pop() ?? "");
};

export async function POST(req: Request): Promise<Response> {
  const label = labelOf(req), origin = new URL(req.url).origin;
  const hv = req.headers.get("mcp-protocol-version");
  if (hv && !VERSIONS.includes(hv.trim())) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Unsupported MCP-Protocol-Version ${hv.slice(0, 20)}`, data: { supported: VERSIONS } } }, 400);
  let body: any;
  try { body = await req.json(); } catch { return rpcError(null, -32700, "Parse error"); }
  if (Array.isArray(body)) return rpcError(null, -32600, "Batches are not supported (MCP 2025-06-18 and later)");
  if (!body || typeof body !== "object" || body.jsonrpc !== "2.0") return rpcError(body?.id, -32600, "Invalid Request");
  // a notification (initialized, cancelled, ...) or a response to us: accepted, nothing to answer
  if (body.id === undefined || body.id === null || typeof body.method !== "string") return new Response(null, { status: 202, headers: HEADERS });
  const { id, method, params } = body;
  if (!LABEL.test(label)) return rpcError(id, -32602, `"${label.slice(0, 40)}" is not an agent label`);
  try {
    switch (method) {
      case "initialize": {
        const want = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        return json({ jsonrpc: "2.0", id, result: { protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { ...SERVER, name: `${SERVER.name}-${label}`, title: `${label}.${PARENT} (read-only MCP)` },
          instructions: `Read-only MCP server of the keyring-credit agent ${label}.${PARENT} (Hedera testnet, ENSv2 on Sepolia). It cannot open or sign anything: the agent acts only on its HCS topic.${label === "lender" ? " Tool quote_loan asks its pricing agent for a quote (no loan is opened)." : " It cannot price anything."} Tools read its newest HCS decision, a loan-N.${PARENT} record with its outcome, its A2A card from ENS, and the oracle committee. A2A: ${origin}/agents/${label}/.well-known/agent-card.json` } });
      }
      case "ping": return json({ jsonrpc: "2.0", id, result: {} });
      case "tools/list": return json({ jsonrpc: "2.0", id, result: { tools: toolsFor(label) } });
      case "tools/call": return json({ jsonrpc: "2.0", id, result: await callTool(origin, label, params?.name, params?.arguments) });
      default: return rpcError(id, -32601, `Method not found: ${method.slice(0, 60)}`);
    }
  } catch (e) {
    if (e instanceof RpcError) return rpcError(id, e.code, e.message, e.data);
    return rpcError(id, -32603, "Internal error");
  }
}
// no server-to-client stream and no sessions: GET and DELETE are not offered (Streamable HTTP lets a server answer 405)
const notAllowed = () => new Response(JSON.stringify({ error: "POST JSON-RPC 2.0 messages here (MCP Streamable HTTP, stateless); no SSE stream, no sessions" }),
  { status: 405, headers: { ...HEADERS, allow: "POST, OPTIONS" } });
export function GET(): Response { return notAllowed(); }
export function DELETE(): Response { return notAllowed(); }
export function OPTIONS(): Response { return new Response(null, { status: 204, headers: HEADERS }); }
