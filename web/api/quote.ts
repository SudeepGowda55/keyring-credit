// POST /api/quote {usdc, collateralHbar, termDays, minLtv?}: ask the lender's pricing agent for a quote on live HBAR data.
// Same prompt, request shape and code bounds as src/agents/lender.ts quoteTerms (mirrored in api/_lib/pricing.mjs), on the
// CoinGecko 30-day chart (as api/x402/market.ts reads it). Returns bounded terms + the model's reasoning, or its decline, and
// what the fixed rules would say. A quote only: it never opens a loan, holds no Hedera key and posts nothing to HCS.
// The borrower's hard requirements always go to the model (scripts/live-loan.ts, scripts/e2e.ts): termDays, and the least it
// takes, minUsdc = minLtv x collateral value when minLtv is given, else the code's LTV floor (usdc is the ask, sized by the model's
// LTV; requiring the full ask makes the model miss it by rounding dust). No free-text note is accepted.
// Model: Groq openai/gpt-oss-120b, openai/gpt-oss-20b on a 429. Env: GROQ_API_KEY.
import { BOUNDS, SYSTEM, fixedRules, interestFor, pricingInput, principalFor, readProposal, realizedVol, type Market } from "./_lib/pricing.mjs";

const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
const PER_IP_PER_MIN = 5, DAILY_CAP = 300, CACHE_MS = 5 * 60_000, MONTH_TTL_MS = 3_600_000;
// shortcut: limits, daily cap and cache are in-memory per function instance, so they reset on cold start and are not shared
// across instances; move them to a KV store (Upstash / Vercel KV) if the endpoint gets real traffic.
const hits = new Map<string, number[]>();
const cache = new Map<string, { at: number; body: Record<string, unknown> }>();
let day = { date: "", count: 0 };

const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type", "cache-control": "no-store" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 1), { status, headers: HEADERS });

class Quota extends Error {}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const pct = (a: number, b: number) => Math.round(((b - a) / a) * 1000) / 10;
let month: { closes: number[]; at: number } | null = null;
async function market(): Promise<Market> {
  if (!month || Date.now() - month.at > MONTH_TTL_MS) {
    const r = await fetch("https://api.coingecko.com/api/v3/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=30&interval=daily",
      { signal: AbortSignal.timeout(12_000), headers: { accept: "application/json" } }).catch(() => null);
    if (r?.ok) month = { closes: ((await r.json()) as { prices: [number, number][] }).prices.map(([, p]) => r6(p)), at: Date.now() };
    else if (!month) throw new Error(`coingecko market_chart: HTTP ${r?.status ?? "timeout"}`);
  }
  const closes = month.closes, n = closes.length - 1; // same fields as src/market.ts marketInputs
  return { source: `coingecko live, ${new Date(month.at).toISOString().slice(0, 16)}Z`, spot: closes[n], change7dPct: pct(closes[n - 7], closes[n]),
    change30dPct: pct(closes[0], closes[n]), vol30d: Math.round(realizedVol(closes) * 1000) / 1000, dailyCloses: closes };
}

async function ask(user: string): Promise<{ json: Record<string, unknown>; model: string }> {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Quota("no model key configured");
  for (const model of MODELS) {
    const r = await fetch(GROQ, { method: "POST", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, temperature: 0.2, response_format: { type: "json_object" }, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }] }) });
    if (r.status === 429) continue;
    if (!r.ok) throw new Error(`model HTTP ${r.status}`);
    const body = (await r.json()) as any;
    return { json: JSON.parse(body.choices?.[0]?.message?.content ?? ""), model };
  }
  throw new Quota("model rate limit on both models");
}

const num = (v: unknown) => (v === undefined || v === null || v === "" ? NaN : Number(v));
export async function POST(req: Request): Promise<Response> {
  let b: any;
  try { b = await req.json(); } catch { return json({ error: "body must be JSON: {usdc, collateralHbar, termDays, minLtv?}" }, 400); }
  const usdc = num(b?.usdc), hbar = num(b?.collateralHbar), termDays = num(b?.termDays), minLtv = b?.minLtv == null ? null : num(b.minLtv);
  if (!(usdc > 0 && usdc <= 1e6) || !(hbar > 0 && hbar <= 1e8) || !Number.isInteger(termDays) || termDays < BOUNDS.termDays[0] || termDays > BOUNDS.termDays[1]
    || (minLtv !== null && !(minLtv > 0 && minLtv <= 1)))
    return json({ error: `need usdc (0-1e6], collateralHbar (0-1e8], termDays (whole, ${BOUNDS.termDays.join("-")}), optional minLtv (0-1]` }, 400);

  const key = JSON.stringify([usdc, hbar, termDays, minLtv]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return json({ ...hit.body, cached: true });

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown", now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= PER_IP_PER_MIN) return json({ error: `rate limit: ${PER_IP_PER_MIN} quotes a minute per IP, try again shortly` }, 429);
  const today = new Date().toISOString().slice(0, 10);
  if (day.date !== today) day = { date: today, count: 0 };
  if (day.count >= DAILY_CAP) return json({ error: "quota reached, try later" }, 503);
  hits.set(ip, [...recent, now]);
  day.count++;

  let m: Market;
  try { m = await market(); } catch (e) { return json({ error: `market data unavailable, try later (${(e as Error).message})` }, 503); }
  const usdcMicro = Math.round(usdc * 1e6), tinybar = Math.round(hbar * 1e8), valueMicro = Math.floor((tinybar * m.spot) / 100);
  const minUsdc = minLtv !== null ? Math.floor(valueMicro * minLtv) : Math.min(usdcMicro, Math.floor(valueMicro * BOUNDS.ltv[0]));
  let q: { json: Record<string, unknown>; model: string };
  try { q = await ask(pricingInput(m, { usdc: usdcMicro, collateralTinybar: tinybar, note: "", requires: { minUsdc, termDays } })); }
  catch (e) {
    if (e instanceof Quota) return json({ error: "quota reached, try later" }, 503);
    return json({ error: `the pricing model did not answer usably, try again (${(e as Error).message.slice(0, 120)})` }, 502);
  }
  let p;
  try { p = readProposal(q.json); } catch (e) { return json({ error: `the model's answer was not usable terms: ${(e as Error).message}` }, 502); }

  const market_ = { hbarUsd: m.spot, change7dPct: m.change7dPct, change30dPct: m.change30dPct, realisedVol30dAnnualised: m.vol30d, source: m.source };
  const request = { usdc, collateralHbar: hbar, collateralUsd: Math.round(valueMicro / 1e4) / 100, requires: { minUsdc: minUsdc / 1e6, termDays, ...(minLtv !== null ? { minLtv } : {}) } };
  const fixed = fixedRules();
  const fixedPrincipal = principalFor(usdcMicro, tinybar, m.spot, fixed.ltv);
  const fixedRulesWouldSay = { ...fixed, principalUsdc: fixedPrincipal / 1e6, interestUsdc: interestFor(fixedPrincipal, fixed.aprPct, fixed.termDays) / 1e6 };
  let body: Record<string, unknown>;
  if (p.decision === "decline") body = { decision: "decline", reasoning: p.reasoning };
  else {
    let principal = principalFor(usdcMicro, tinybar, m.spot, p.terms.ltv);
    // the model rounds LTV (0.202 for a 0.2019 need): within that rounding of the required LTV, lend the required minimum
    if (principal < minUsdc && p.terms.ltv >= minUsdc / valueMicro - 0.005) principal = minUsdc;
    // the borrower walks away from terms outside its hard requirements (as scripts/live-loan.ts does)
    const misses = [...(p.terms.termDays !== termDays ? [`term ${p.terms.termDays} d, not the ${termDays} d required`] : []),
      ...(principal < minUsdc ? [`principal ${principal / 1e6} USDC is under the ${minUsdc / 1e6} required`] : [])];
    body = { decision: "lend", terms: p.terms, clamped: p.clamped, principalUsdc: principal / 1e6, interestUsdc: interestFor(principal, p.terms.aprPct, p.terms.termDays) / 1e6,
      meetsRequirements: misses.length === 0, ...(misses.length ? { misses } : {}), reasoning: p.reasoning };
  }
  body = { quoteOnly: "a quote only: no loan is opened, nothing is signed, nothing is posted to HCS", ...body, fixedRulesWouldSay, market: market_, request,
    model: q.model, bounds: BOUNDS, at: new Date().toISOString() };
  cache.set(key, { at: Date.now(), body });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return json(body);
}

export function GET(req: Request): Response {
  const o = new URL(req.url).origin;
  return json({ endpoint: `${o}/api/quote`, method: "POST", body: { usdc: "number", collateralHbar: "number", termDays: `whole number ${BOUNDS.termDays.join("-")}`, minLtv: "optional, 0-1" },
    does: "asks the lender's pricing agent (same prompt and code bounds as the live agent) for terms or a decline on live HBAR data",
    doesNot: "open a loan, sign anything, touch Hedera keys or post to HCS",
    try: `curl -s ${o}/api/quote -H 'content-type: application/json' -d '{"usdc":5,"collateralHbar":200,"termDays":14,"minLtv":0.3}'` });
}
export function OPTIONS(): Response { return new Response(null, { status: 204, headers: HEADERS }); }
