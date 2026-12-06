// GET /api/x402/market?pair=HBAR-USD: a paid HBAR market snapshot behind real x402 (protocol v2, HTTP transport), settled
// on Hedera testnet in HBAR through a public x402 facilitator (default https://x402.org/facilitator, Hedera "exact" scheme,
// cryptoTransfer method). Founder-run: the payTo account is the project's testnet operator, not any agent's.
//   no PAYMENT-SIGNATURE header -> 402 + base64 PAYMENT-REQUIRED header (the same PaymentRequired object as the JSON body)
//   PAYMENT-SIGNATURE header    -> facilitator /verify (against THIS server's requirements, never the client's echo) ->
//                                  read the snapshot (cached ~60 s) -> facilitator /settle (the facilitator co-signs as fee
//                                  payer and submits the client's partially signed transfer) -> 200 + base64 PAYMENT-RESPONSE
//                                  (also sent as X-PAYMENT-RESPONSE) with the Hedera transaction id.
// If the snapshot cannot be read the payment is NOT settled (503), so a client never pays for nothing.
// This function holds no secret and no Hedera key: the client signs, the facilitator pays the network fee and submits.
// The snapshot mirrors src/market.ts liveSnapshot (CoinGecko tickers + 1-day and 30-day charts) plus a SaucerSwap V1
// WHBAR/USDC reserve read on Hedera mainnet (read only). Settings (all public, none secret): X402_PAY_TO, X402_PRICE_TINYBAR,
// X402_FACILITATOR.

const NETWORK = "hedera:testnet", ASSET = "0.0.0";
const PAY_TO = process.env.X402_PAY_TO || "0.0.11742468"; // the founder's Hedera testnet operator (receives the data fees)
const PRICE_TINYBAR = String(Number(process.env.X402_PRICE_TINYBAR || 100_000)); // 0.001 HBAR per read
const FACILITATOR = (process.env.X402_FACILITATOR || "https://x402.org/facilitator").replace(/\/$/, "");
const FALLBACK_FEE_PAYER: Record<string, string> = { "https://x402.org/facilitator": "0.0.9185802", "https://api.testnet.blocky402.com": "0.0.7162784" };
const SNAP_TTL_MS = 60_000, SNAP_STALE_MAX_MS = 60_000, MONTH_TTL_MS = 3_600_000;

const HEADERS: Record<string, string> = { "content-type": "application/json", "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type, payment-signature, x-payment",
  "access-control-expose-headers": "payment-required, payment-response, x-payment-response", "cache-control": "no-store" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const reply = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 1), { status, headers: { ...HEADERS, ...extra } });

type Requirements = { scheme: "exact"; network: string; amount: string; asset: string; payTo: string; maxTimeoutSeconds: number; extra: { feePayer: string } };

// ---- facilitator ----
let feePayerCache: { id: string; at: number } | null = null;
async function feePayer(): Promise<string> {
  if (feePayerCache && Date.now() - feePayerCache.at < 3_600_000) return feePayerCache.id;
  try {
    const r = await fetch(`${FACILITATOR}/supported`, { signal: AbortSignal.timeout(8_000) });
    const s = await r.json() as { kinds?: { x402Version: number; scheme: string; network: string; extra?: { feePayer?: string } }[] };
    const k = s.kinds?.find((x) => x.x402Version === 2 && x.scheme === "exact" && x.network === NETWORK && x.extra?.feePayer);
    if (k?.extra?.feePayer) { feePayerCache = { id: k.extra.feePayer, at: Date.now() }; return k.extra.feePayer; }
  } catch { /* fall through */ }
  const f = FALLBACK_FEE_PAYER[FACILITATOR];
  if (!f) throw new Error(`facilitator ${FACILITATOR} does not advertise exact/${NETWORK}`);
  return f;
}
async function requirements(): Promise<Requirements> {
  return { scheme: "exact", network: NETWORK, amount: PRICE_TINYBAR, asset: ASSET, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { feePayer: await feePayer() } };
}
async function facilitator(op: "verify" | "settle", paymentPayload: unknown, paymentRequirements: Requirements): Promise<any> {
  const r = await fetch(`${FACILITATOR}/${op}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }), signal: AbortSignal.timeout(op === "settle" ? 40_000 : 15_000) });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { isValid: false, success: false, errorReason: `facilitator ${op} HTTP ${r.status}: ${text.slice(0, 200)}` }; }
}

// ---- the snapshot (same sources and shape as src/market.ts liveSnapshot) ----
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
async function coingecko(path: string): Promise<any> {
  const r = await fetch(`https://api.coingecko.com/api/v3${path}`, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`coingecko ${path.split("?")[0]}: HTTP ${r.status}`);
  return r.json();
}
let month: { data: any; at: number } | null = null;
async function month30(): Promise<any> {
  if (month && Date.now() - month.at < MONTH_TTL_MS) return month.data;
  try { const data = await coingecko("/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=30&interval=daily"); month = { data, at: Date.now() }; return data; }
  catch (e) { if (month) return month.data; throw e; }
}
const LIVE_VENUES: Record<string, string> = { binance: "binance", coinbase: "gdax", kraken: "kraken", okx: "okex", bybit: "bybit_spot" };
const SAUCER = { pair: "0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d", contract: "0.0.1462797", mirror: "https://mainnet-public.mirrornode.hedera.com" };
async function saucerswap(): Promise<{ price: number; usdcReserve: number; hbarReserve: number; source: string } | null> {
  try {
    const r = await fetch(`${SAUCER.mirror}/api/v1/contracts/call`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ to: SAUCER.pair, data: "0x0902f1ac", block: "latest" }) });
    const h = ((await r.json()) as { result: string }).result.replace(/^0x/, "");
    const usdc = Number(BigInt(`0x${h.slice(0, 64)}`)) / 1e6, hbar = Number(BigInt(`0x${h.slice(64, 128)}`)) / 1e8;
    return { price: r6(usdc / hbar), usdcReserve: Math.round(usdc), hbarReserve: Math.round(hbar), source: `SaucerSwap V1 WHBAR/USDC pool ${SAUCER.contract} (Hedera mainnet)` };
  } catch { return null; }
}
async function readSnapshot() {
  const t = await coingecko("/coins/hedera-hashgraph/tickers?depth=true&order=volume_desc");
  const venues: Record<string, number> = {}, depth: Record<string, number> = {}, vol: Record<string, number> = {};
  for (const [name, id] of Object.entries(LIVE_VENUES)) {
    const k = (t.tickers as any[]).find((x) => x.market.identifier === id && x.base === "HBAR" && ["USDT", "USD", "USDC"].includes(x.target) && !x.is_stale);
    if (!k) continue;
    venues[name] = r6(k.converted_last.usd); depth[name] = Math.round(k.cost_to_move_down_usd ?? 0); vol[name] = Math.round(k.converted_volume.usd / 24);
  }
  if (Object.keys(venues).length < 3) throw new Error("coingecko: fewer than 3 live HBAR venues");
  const [day, m, dex] = await Promise.all([coingecko("/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=1"), month30(), saucerswap()]);
  const prices = day.prices as [number, number][];
  const hourly = Array.from({ length: 12 }, (_, i) => { const at = prices.at(-1)![0] - (11 - i) * 3600_000;
    return r6(prices.reduce((b, p) => (Math.abs(p[0] - at) < Math.abs(b[0] - at) ? p : b))[1]); });
  const vols = (m.total_volumes as [number, number][]).map(([, v]) => v);
  const volume24hVsAvg = Math.round((vols.at(-1)! / (vols.slice(0, -1).reduce((a, b) => a + b, 0) / (vols.length - 1))) * 100) / 100;
  const readAt = new Date().toISOString();
  return { snapshot: { kind: "live", venues, depthUsd2pct: depth, trades15m: {}, volume1hUsd: vol, volume24hVsAvg, hourlyMedian: hourly,
    source: `CoinGecko tickers + market_chart via x402 desk, ${readAt.slice(0, 16)}Z` }, dex, readAt };
}
let snap: { data: Awaited<ReturnType<typeof readSnapshot>>; at: number } | null = null, inflight: Promise<void> | null = null;
/** One upstream read per minute per instance however many agents pay; nothing older than 60 s is ever served (a failed refresh = 503, unsettled). */
async function snapshot() {
  if (!snap || Date.now() - snap.at > SNAP_TTL_MS) {
    inflight ??= readSnapshot().then((data) => { snap = { data, at: Date.now() }; }).finally(() => { inflight = null; });
    try { await inflight; } catch (e) { if (!snap || Date.now() - snap.at > SNAP_STALE_MAX_MS) throw e; }
  }
  return { ...snap!.data, cacheAgeSec: Math.round((Date.now() - snap!.at) / 1000) };
}

// ---- handler ----
export async function GET(req: Request): Promise<Response> {
  const u = new URL(req.url), pair = (u.searchParams.get("pair") ?? "HBAR-USD").toUpperCase();
  if (pair !== "HBAR-USD") return reply({ error: `unknown pair ${pair}: only HBAR-USD is served` }, 400);
  let reqs: Requirements;
  try { reqs = await requirements(); } catch (e) { return reply({ error: (e as Error).message }, 503); }
  const resource = { url: `${u.origin}${u.pathname}?pair=${pair}`, description: "HBAR/USD market snapshot: 5 venue prices, 2% depth, 12 h hourly medians, volume vs 30-day average (CoinGecko) + SaucerSwap pool price", mimeType: "application/json" };
  const sig = req.headers.get("payment-signature") ?? req.headers.get("x-payment");
  const required = (error: string) => { const pr = { x402Version: 2, error, resource, accepts: [reqs] };
    return reply(pr, 402, { "payment-required": b64(pr) }); };
  if (!sig) return required("PAYMENT-SIGNATURE header is required");
  let payload: any;
  try { payload = JSON.parse(Buffer.from(sig, "base64").toString("utf8")); } catch { return required("PAYMENT-SIGNATURE is not base64 JSON"); }
  if (payload?.x402Version !== 2 || typeof payload?.payload?.transaction !== "string") return required("expected an x402 v2 Hedera exact payload");
  const a = payload.accepted ?? {};
  if (a.scheme !== reqs.scheme || a.network !== reqs.network || a.asset !== reqs.asset || a.payTo !== reqs.payTo || String(a.amount) !== reqs.amount)
    return required("the accepted offer does not match this server's requirements");
  const v = await facilitator("verify", payload, reqs).catch((e) => ({ isValid: false, invalidReason: String(e?.message ?? e) }));
  if (!v.isValid) return required(`payment invalid: ${v.invalidReason ?? v.errorReason ?? "facilitator refused"}`);
  let data: Awaited<ReturnType<typeof snapshot>>;
  try { data = await snapshot(); } catch (e) { return reply({ error: `market data unavailable, payment NOT settled: ${(e as Error).message}` }, 503); }
  const s = await facilitator("settle", payload, reqs).catch((e) => ({ success: false, errorReason: String(e?.message ?? e) }));
  const settled = { success: !!s.success, transaction: s.transaction ?? s.transactionId ?? "", network: s.network ?? NETWORK, payer: s.payer ?? v.payer ?? "",
    ...(s.success ? {} : { errorReason: s.errorReason ?? "settle failed" }) };
  const ph = { "payment-response": b64(settled), "x-payment-response": b64(settled) };
  if (!s.success) { const pr = { x402Version: 2, error: `settlement failed: ${settled.errorReason}`, resource, accepts: [reqs] };
    return reply(pr, 402, { ...ph, "payment-required": b64(pr) }); }
  return reply({ pair, ...data, payment: { ...settled, payer: v.payer ?? settled.payer, amountTinybar: Number(reqs.amount), payTo: reqs.payTo,
    facilitator: FACILITATOR, hashscan: `https://hashscan.io/testnet/transaction/${settled.transaction}` },
    label: "founder-run data desk on Hedera testnet; prices are live public market data" }, 200, ph);
}
export function OPTIONS(): Response { return new Response(null, { status: 204, headers: HEADERS }); }
