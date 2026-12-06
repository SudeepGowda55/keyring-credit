// Market inputs for the agents: live CoinGecko data (testnet/mainnet) or a dated snapshot (local, reproducible), a live
// multi-venue snapshot for the committee, and the two INJECTED price shocks (scripted scenarios) for the local/testnet demo.
import { readFileSync } from "node:fs";
import { PRICE_TOLERANCE, realizedVol } from "./math.ts";

export type Market = { source: string; spot: number; change7dPct: number; change30dPct: number; vol30d: number; dailyCloses: number[] };
const pct = (a: number, b: number) => Math.round(((b - a) / a) * 1000) / 10;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** One CoinGecko read. `tries`: how many attempts (with 10 s, 20 s, 30 s backoff between them: the public API rate-limits). */
async function coingecko(path: string, tries = 4): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://api.coingecko.com/api/v3${path}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) return r.json();
    if (i >= tries - 1) throw new Error(`coingecko ${path}: HTTP ${r?.status ?? "timeout"}`);
    await new Promise((res) => setTimeout(res, 10_000 * (i + 1)));
  }
}

/** The 30-day daily chart (prices and volumes), read once per process and shared by marketInputs and liveSnapshot. Kept
 *  `ttlMs` (1 h); concurrent callers share one request; a failed read is never cached. Once there is a copy, a refresh gets ONE
 *  attempt and a failure (a 429) serves the old copy at once, so a vote never waits a minute of backoff for a month of history;
 *  the next refresh is then tried only after `retryMs` (5 min), not on every call while the API is rate-limiting. */
export const MONTH_TTL_MS = 3_600_000, MONTH_RETRY_MS = 300_000;
export const MONTH_PATH = "/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=30&interval=daily";
export function monthCache(read: (path: string, tries: number) => Promise<any>, now = () => Date.now(), ttlMs = MONTH_TTL_MS, retryMs = MONTH_RETRY_MS) {
  let copy: { data: any; at: number } | null = null, retryAt = 0, inflight: Promise<{ data: any; stale: boolean }> | null = null;
  return function month(): Promise<{ data: any; stale: boolean }> {
    if (copy && now() - copy.at <= ttlMs) return Promise.resolve({ data: copy.data, stale: false });
    if (copy && now() < retryAt) return Promise.resolve({ data: copy.data, stale: true });
    if (!inflight) {
      const old = copy;
      inflight = read(MONTH_PATH, old ? 1 : 4)
        .then((data) => { copy = { data, at: now() }; return { data, stale: false }; },
          (e) => { if (old) { retryAt = now() + retryMs; return { data: old.data, stale: true }; } throw e; })
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
}
const month30 = monthCache(coingecko);

// PRICE_SOURCE=coingecko (live public API; the default off-local) or fixture (a dated CoinGecko snapshot; the local default, reproducible).
export async function marketInputs(): Promise<Market> {
  let closes: number[], source: string;
  if (process.env.PRICE_SOURCE === "coingecko") {
    const m = await month30();
    closes = (m.data as { prices: [number, number][] }).prices.map(([, p]) => r6(p));
    source = m.stale ? "coingecko live (30-day history from an earlier read: the refresh failed)" : "coingecko live";
  } else {
    const f = JSON.parse(readFileSync("fixtures/hbar-30d.json", "utf8"));
    closes = f.dailyCloses;
    source = `fixture: ${f.source}, fetched ${f.fetchedAt}`;
  }
  const n = closes.length - 1;
  return { source, spot: closes[n], change7dPct: pct(closes[n - 7], closes[n]), change30dPct: pct(closes[0], closes[n]),
    vol30d: Math.round(realizedVol(closes) * 1000) / 1000, dailyCloses: closes };
}

export const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
export const vwap = (s: { venues: Record<string, number>; volume1hUsd: Record<string, number> }) => {
  const v = Object.keys(s.venues), w = v.reduce((a, k) => a + s.volume1hUsd[k], 0);
  return v.reduce((a, k) => a + s.venues[k] * s.volume1hUsd[k], 0) / w;
};

// INJECTED SHOCKS: what the oracles see in three scripted scenarios (the crash level is scaled to the loan by the caller).
// "wick": three thin venues print the crash price in the last minutes on normal volume while the two deep venues do not
// move, so a median-of-venues rule is fooled. "wash": the same thin venues print below the crash price and wash-trade so much
// volume through their tiny books that the volume-weighted price is in breach too, so median AND VWAP rules are both fooled;
// only resting depth (which costs real money to fake) and the deep venues tell the truth. "crash": every venue falls together
// over twelve hours on heavy volume.
// The deep venues carry ~1000x the thin ones' depth, so the verdict does not depend on how big the loan is.
export type Snapshot = { kind: string; venues: Record<string, number>; depthUsd2pct: Record<string, number>;
  trades15m: Record<string, number>; volume1hUsd: Record<string, number>; volume24hVsAvg: number; hourlyMedian: number[]; source?: string;
  crossCheck?: { dex: string; dexPrice: number; dexUsdcReserve: number; cexMedian: number; diffPct: number };
  /** Set when the venue data was bought over x402 (src/x402.ts): the settled Hedera testnet payment from the reader's own account. */
  paidVia?: { txId: string; amountTinybar: number; payer: string; payTo: string } };

// The committee's live view: real per-venue prices and 2% sell-side depth from CoinGecko tickers, the last 12 hours of the
// aggregate price, and today's volume against the 30-day average. Trades per venue are not in the public data (left empty);
// last-hour volume is the venue's 24 h volume / 24.
const LIVE_VENUES: Record<string, string> = { binance: "binance", coinbase: "gdax", kraken: "kraken", okx: "okex", bybit: "bybit_spot" };
export async function liveSnapshot(): Promise<Snapshot> {
  const t = await coingecko("/coins/hedera-hashgraph/tickers?depth=true&order=volume_desc");
  const venues: Record<string, number> = {}, depth: Record<string, number> = {}, vol: Record<string, number> = {};
  for (const [name, id] of Object.entries(LIVE_VENUES)) {
    const k = (t.tickers as any[]).find((x) => x.market.identifier === id && x.base === "HBAR" && ["USDT", "USD", "USDC"].includes(x.target) && !x.is_stale);
    if (!k) continue;
    venues[name] = r6(k.converted_last.usd);
    depth[name] = Math.round(k.cost_to_move_down_usd ?? 0);
    vol[name] = Math.round(k.converted_volume.usd / 24);
  }
  if (Object.keys(venues).length < 3) throw new Error("coingecko: fewer than 3 live HBAR venues");
  const day = await coingecko("/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=1");
  const prices = day.prices as [number, number][];
  const hourly = Array.from({ length: 12 }, (_, i) => { const at = prices.at(-1)![0] - (11 - i) * 3600_000;
    return r6(prices.reduce((b, p) => (Math.abs(p[0] - at) < Math.abs(b[0] - at) ? p : b))[1]); });
  const month = (await month30()).data; // shared with marketInputs, cached 1 h (the 30-day average volume barely moves)
  const vols = (month.total_volumes as [number, number][]).map(([, v]) => v);
  const volume24hVsAvg = Math.round((vols.at(-1)! / (vols.slice(0, -1).reduce((a, b) => a + b, 0) / (vols.length - 1))) * 100) / 100;
  return { kind: "live", venues, depthUsd2pct: depth, trades15m: {}, volume1hUsd: vol, volume24hVsAvg, hourlyMedian: hourly,
    source: `CoinGecko tickers + market_chart, ${new Date().toISOString().slice(0, 16)}Z` };
}
// SECOND, INDEPENDENT SOURCE (not CoinGecko): the SaucerSwap V1 WHBAR/USDC pool on Hedera MAINNET, the deepest HBAR/USDC
// constant-product pool on Hedera. Its reserves are read with a read-only eth_call (getReserves) through the public mainnet
// mirror node: no transaction, no API key, no account. Mainnet is read only because that is where HBAR's market price is set
// (testnet pools hold play money); everything this project executes stays on testnet. token0/token1 were read once from the
// pair (token0() = 0x...06f89a = 0.0.456858, Circle USDC, 6 decimals; token1() = 0x...163b5a = 0.0.1456986, WHBAR, 8 decimals)
// and cannot change in a V1 pair.
export const SAUCERSWAP_V1_HBAR_USDC = { pair: "0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d", contract: "0.0.1462797",
  usdc: "0.0.456858", whbar: "0.0.1456986", mirror: "https://mainnet-public.mirrornode.hedera.com" };
/** A pool this thin is too cheap to push around to count as a price source (USDC side, whole dollars). */
export const DEX_MIN_USDC_RESERVE = 25_000;
export type DexRead = { price: number; usdcReserve: number; hbarReserve: number; depthUsd2pct: number; lastTradeSec: number; source: string };
/** getReserves() return data -> price in USD per HBAR. 2% sell-side depth of an x*y=k pool: selling HBAR worth
 *  usdcReserve * (1/sqrt(0.98) - 1) moves the price down 2% (swap fee ignored). */
export function decodeReserves(hex: string): Omit<DexRead, "source"> {
  const h = hex.replace(/^0x/, "");
  if (!/^[0-9a-f]{192}$/i.test(h)) throw new Error(`getReserves: unexpected return data (${h.length / 2} bytes)`);
  const word = (i: number) => BigInt(`0x${h.slice(i * 64, (i + 1) * 64)}`);
  const usdcReserve = Number(word(0)) / 1e6, hbarReserve = Number(word(1)) / 1e8;
  if (!(usdcReserve > 0 && hbarReserve > 0)) throw new Error("getReserves: an empty pool");
  return { price: r6(usdcReserve / hbarReserve), usdcReserve: Math.round(usdcReserve), hbarReserve: Math.round(hbarReserve),
    depthUsd2pct: Math.round(usdcReserve * (1 / Math.sqrt(0.98) - 1)), lastTradeSec: Number(word(2)) };
}
export async function saucerswapPrice(mirror = process.env.DEX_MIRROR ?? SAUCERSWAP_V1_HBAR_USDC.mirror): Promise<DexRead> {
  let last = "";
  for (let i = 0; i < 3; i++) { // one flaky call must not turn a live round into a refusal: retry, then fail closed
    if (i) await new Promise((res) => setTimeout(res, 2000 * i));
    const r = await fetch(`${mirror}/api/v1/contracts/call`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ to: SAUCERSWAP_V1_HBAR_USDC.pair, data: "0x0902f1ac", block: "latest" }) }).catch((e) => { last = e.message; return null; });
    if (!r) continue;
    if (!r.ok) { last = `HTTP ${r.status}`; continue; }
    const d = decodeReserves(((await r.json()) as { result: string }).result);
    return { ...d, source: `SaucerSwap V1 WHBAR/USDC pool ${SAUCERSWAP_V1_HBAR_USDC.contract} (Hedera mainnet, mirror-node eth_call)` };
  }
  throw new Error(`SaucerSwap pool read failed: ${last}`);
}

/** Why an oracle's own read cannot be used: its two sources disagree, or one is missing or too thin. Carried into admitSnapshot. */
export class OwnDataRefused extends Error {
  constructor(readonly refused: "own-sources-disagree" | "own-data-unavailable", message: string) { super(message); }
}
/** The oracle's own two sources must agree: the CoinGecko venue median and the SaucerSwap pool price within `tol`. */
export function sourcesAgree(cexMedian: number, dex: Pick<DexRead, "price" | "usdcReserve"> | null, tol = PRICE_TOLERANCE)
  : { ok: true; diff: number } | { ok: false; refused: OwnDataRefused["refused"]; reason: string } {
  if (!(Number.isFinite(cexMedian) && cexMedian > 0)) return { ok: false, refused: "own-data-unavailable", reason: "no CoinGecko venue median" };
  if (!dex || !(dex.price > 0)) return { ok: false, refused: "own-data-unavailable", reason: "no SaucerSwap pool price (second source)" };
  if (dex.usdcReserve < DEX_MIN_USDC_RESERVE) return { ok: false, refused: "own-data-unavailable",
    reason: `SaucerSwap pool holds ${dex.usdcReserve} USDC, under the ${DEX_MIN_USDC_RESERVE} a price source needs` };
  const diff = Math.abs(cexMedian - dex.price) / dex.price;
  if (!(diff <= tol)) return { ok: false, refused: "own-sources-disagree",
    reason: `my own sources disagree: CoinGecko venue median ${cexMedian}, SaucerSwap pool ${dex.price}: ${(diff * 100).toFixed(1)}% apart, limit ${tol * 100}%` };
  return { ok: true, diff };
}
/** An oracle's own live read: CoinGecko's per-venue snapshot, admitted only if the SaucerSwap pool (read independently,
 *  in parallel) agrees with its venue median. Throws OwnDataRefused otherwise; the snapshot's prices stay CoinGecko's. */
// PAID DATA (x402). With MARKET_X402_URL set (e.g. https://<site>/api/x402/market?pair=HBAR-USD), an oracle BUYS the CoinGecko
// half of its own read from the project's x402 data desk (web/api/x402/market.ts), paying from its OWN Hedera testnet account:
// TESTNET_OPERATOR_ID / OPERATOR_KEY, which startOracle sets to the oracle's own id and key. The desk caches upstream ~60 s, so
// four oracles no longer hit the public API's rate limit one by one. The SaucerSwap half is still read by the oracle itself,
// straight from the mirror node, so its two sources stay independent of each other and of the desk. Any x402 failure (no
// payer, price over MARKET_X402_MAX_TINYBAR, facilitator refusal, desk down) is logged and the oracle reads CoinGecko free.
export async function paidLiveSnapshot(url: string): Promise<Snapshot> {
  if ((process.env.NETWORK ?? "local") !== "testnet") throw new Error("the x402 data desk is paid on Hedera testnet only (NETWORK=testnet)");
  const id = process.env.TESTNET_OPERATOR_ID, raw = process.env.OPERATOR_KEY;
  if (!id || !raw) throw new Error("no payer: TESTNET_OPERATOR_ID / OPERATOR_KEY are not set in this process");
  const [{ paidFetch, hashscanTx, DEFAULT_MAX_TINYBAR }, { PrivateKey }] = await Promise.all([import("./x402.ts"), import("@hashgraph/sdk")]);
  const { res, paid } = await paidFetch(url, id, PrivateKey.fromStringECDSA(raw),
    { maxTinybar: Number(process.env.MARKET_X402_MAX_TINYBAR ?? DEFAULT_MAX_TINYBAR), timeoutMs: 45_000 });
  if (!res.ok) throw new Error(`data desk answered HTTP ${res.status}`);
  const s = ((await res.json()) as { snapshot?: Snapshot }).snapshot;
  const prices = Object.values(s?.venues ?? {});
  if (!s || prices.length < 3 || !prices.every((p) => Number.isFinite(p) && p > 0) || s.hourlyMedian?.length !== 12 || !(s.volume24hVsAvg > 0))
    throw new Error("data desk returned a malformed snapshot");
  const at = String(s.source).slice(-17); // the read time stays the last 17 characters
  if (paid) console.log(`[x402] ${paid.payer} paid ${paid.amountTinybar} tinybars to ${paid.payTo} for market data: ${hashscanTx(paid.txId)}`);
  return { kind: "live", venues: s.venues, depthUsd2pct: s.depthUsd2pct, trades15m: s.trades15m ?? {}, volume1hUsd: s.volume1hUsd,
    volume24hVsAvg: s.volume24hVsAvg, hourlyMedian: s.hourlyMedian,
    source: `CoinGecko tickers + market_chart ${paid ? `bought over x402 (tx ${paid.txId})` : "from the data desk (no charge)"}, ${at}`,
    ...(paid ? { paidVia: { txId: paid.txId, amountTinybar: paid.amountTinybar, payer: paid.payer, payTo: paid.payTo } } : {}) };
}
async function ownVenueSnapshot(): Promise<Snapshot> {
  const url = process.env.MARKET_X402_URL;
  if (url) {
    try { return await paidLiveSnapshot(url); }
    catch (e) { console.log(`[x402] paid market read failed, falling back to the free CoinGecko read: ${(e as Error).message}`); }
  }
  return liveSnapshot();
}

export async function ownLiveRead(): Promise<{ snap: Snapshot; median: number; dex: DexRead; diff: number }> {
  const [cg, dex] = await Promise.allSettled([ownVenueSnapshot(), saucerswapPrice()]);
  if (cg.status === "rejected") throw new OwnDataRefused("own-data-unavailable", `CoinGecko read failed: ${cg.reason?.message ?? cg.reason}`);
  if (dex.status === "rejected") throw new OwnDataRefused("own-data-unavailable", `${dex.reason?.message ?? dex.reason}`);
  const m = median(Object.values(cg.value.venues)), ok = sourcesAgree(m, dex.value);
  if (!ok.ok) throw new OwnDataRefused(ok.refused, ok.reason);
  const snap = { ...cg.value, crossCheck: { dex: dex.value.source, dexPrice: dex.value.price, dexUsdcReserve: dex.value.usdcReserve, cexMedian: m,
    diffPct: Math.round(ok.diff * 1000) / 10 } };
  // the source string ends with the read time (oracle-node logs its last 17 characters)
  snap.source = `CoinGecko tickers + market_chart${cg.value.paidVia ? ` (bought over x402, tx ${cg.value.paidVia.txId})` : ""}, agreed by SaucerSwap pool ${dex.value.price} (${snap.crossCheck.diffPct}% apart), ${cg.value.source!.slice(-17)}`;
  return { snap, median: m, dex: dex.value, diff: ok.diff };
}

export type ShockKind = "wick" | "wash" | "crash";
export const SHOCK_KINDS: readonly string[] = ["wick", "wash", "crash"];

// What an oracle does with a snapshot the lender agent sends. Every snapshot is labelled "live" or an injected scenario.
//   live:     cross-checked against the oracle's OWN market data (ownMedian); more than PRICE_TOLERANCE apart is refused.
//   injected: accepted only by an oracle started in demo mode (DEMO_SCENARIOS=1); refused otherwise.
// Anything else (no label, unknown label, fewer than 3 venues, a non-positive price) is refused. Refused = vote hold.
//   own read failed (ownError): an OwnDataRefused (its two sources disagree, or one is missing) is refused as such.
export type Admission = { ok: true; demo: boolean; theirs: number; mine?: number }
  | { ok: false; refused: "snapshot-mismatch" | "own-data-unavailable" | "own-sources-disagree" | "injected-without-demo-flag" | "bad-snapshot"; reason: string };
export function admitSnapshot(snap: { kind?: unknown; venues?: Record<string, unknown> } | null | undefined,
  o: { demo: boolean; ownMedian?: number | null; ownSource?: string; ownError?: unknown }, tol = PRICE_TOLERANCE): Admission {
  const prices = Object.values(snap?.venues ?? {}).map(Number);
  if (prices.length < 3 || !prices.every((p) => Number.isFinite(p) && p > 0)) return { ok: false, refused: "bad-snapshot", reason: "snapshot has fewer than 3 venues or a non-positive price" };
  const theirs = median(prices), kind = snap?.kind;
  if (kind === "live") {
    const mine = o.ownMedian;
    if (o.ownError instanceof OwnDataRefused) return { ok: false, refused: o.ownError.refused, reason: `snapshot labelled live, not checked: ${o.ownError.message}` };
    if (!(typeof mine === "number" && Number.isFinite(mine) && mine > 0)) return { ok: false, refused: "own-data-unavailable", reason: "snapshot labelled live, but I could not read my own market data to check it" };
    const diff = Math.abs(theirs - mine) / mine;
    if (!(diff <= tol)) return { ok: false, refused: "snapshot-mismatch",
      reason: `snapshot labelled live has median ${theirs}, my own data (${o.ownSource ?? "own read"}) says ${mine}: ${(diff * 100).toFixed(1)}% apart, limit ${tol * 100}%` };
    return { ok: true, demo: false, theirs, mine };
  }
  if (typeof kind === "string" && SHOCK_KINDS.includes(kind))
    return o.demo ? { ok: true, demo: true, theirs } : { ok: false, refused: "injected-without-demo-flag", reason: `injected scenario "${kind}" refused: this oracle was not started in demo mode` };
  return { ok: false, refused: "bad-snapshot", reason: `snapshot label ${JSON.stringify(kind ?? null)} is neither live nor a known injected scenario` };
}
export function scriptedShock(kind: ShockKind, spot: number, crash: number): Snapshot {
  const hours = Array.from({ length: 12 }, (_, i) => i / 11);
  if (kind === "wick") return { kind,
    venues: { saucerswap: r6(crash * 0.99), pangolin: r6(crash), bitmart: r6(crash * 1.004), binance: r6(spot * 0.999), coinbase: r6(spot * 1.001) },
    depthUsd2pct: { saucerswap: 900, pangolin: 300, bitmart: 1_400, binance: 1_300_000, coinbase: 1_100_000 },
    trades15m: { saucerswap: 2, pangolin: 1, bitmart: 3, binance: 7_400, coinbase: 1_900 },
    volume1hUsd: { saucerswap: 1_200, pangolin: 400, bitmart: 2_000, binance: 5_600_000, coinbase: 2_100_000 },
    volume24hVsAvg: 1.05,
    hourlyMedian: hours.map((h, i) => (i < 11 ? r6(spot * (1 + 0.002 * Math.sin(h * 9))) : r6(crash))) };
  if (kind === "wash") {
    const thin = { saucerswap: r6(crash * 0.86), pangolin: r6(crash * 0.88), bitmart: r6(crash * 0.9) };
    const deep = { binance: r6(spot * 0.999), coinbase: r6(spot * 1.001) }, deepVol = { binance: 5_600_000, coinbase: 2_100_000 };
    // wash volume sized so the volume-weighted price lands 3% under the crash price (in breach), split 35/25/40
    const target = crash * 0.97, dv = deepVol.binance + deepVol.coinbase, dp = (deep.binance * deepVol.binance + deep.coinbase * deepVol.coinbase) / dv;
    const share = { saucerswap: 0.35, pangolin: 0.25, bitmart: 0.4 }, tp = Object.entries(share).reduce((a, [k, w]) => a + w * thin[k as keyof typeof thin], 0);
    const tv = (dv * (dp - target)) / (target - tp);
    return { kind, venues: { ...thin, ...deep },
      depthUsd2pct: { saucerswap: 900, pangolin: 300, bitmart: 1_400, binance: 1_300_000, coinbase: 1_100_000 },
      trades15m: { saucerswap: 2_600, pangolin: 1_900, bitmart: 3_300, binance: 7_400, coinbase: 1_900 },
      volume1hUsd: { saucerswap: Math.round(tv * share.saucerswap), pangolin: Math.round(tv * share.pangolin), bitmart: Math.round(tv * share.bitmart), ...deepVol },
      volume24hVsAvg: 3.6,
      hourlyMedian: hours.map((h, i) => (i < 11 ? r6(spot * (1 + 0.002 * Math.sin(h * 9))) : r6(thin.bitmart))) };
  }
  return { kind,
    venues: { saucerswap: r6(crash * 0.997), pangolin: r6(crash * 0.995), bitmart: r6(crash * 1.003), binance: r6(crash), coinbase: r6(crash * 1.002) },
    depthUsd2pct: { saucerswap: 60_000, pangolin: 9_000, bitmart: 40_000, binance: 1_300_000, coinbase: 700_000 },
    trades15m: { saucerswap: 340, pangolin: 45, bitmart: 210, binance: 7_800, coinbase: 4_100 },
    volume1hUsd: { saucerswap: 310_000, pangolin: 30_000, bitmart: 150_000, binance: 6_900_000, coinbase: 3_800_000 },
    volume24hVsAvg: 4.2,
    hourlyMedian: hours.map((h) => r6(spot + (crash - spot) * h)) };
}

// ---- EVALUATION-ONLY SCENARIOS (scripts/committee-sample.ts; SYNTHETIC, never sent to a running oracle) ----
// Mixed signals where liquidating is the right call, and one built to beat a depth-weighted rule. `line` is the price at which
// the loan's LTV reaches its liquidation LTV; `crash` is the price at liquidation LTV + 0.06 (as for scriptedShock).
// In every one the last hourly median equals the median of the venue prices, so the trend view and the venue view agree on "now".
export type EvalKind = "lagging-thin" | "grind" | "wash-high" | "spoofed-depth";
export const EVAL_KINDS: readonly EvalKind[] = ["lagging-thin", "grind", "wash-high", "spoofed-depth"];
export const depthWeighted = (s: { venues: Record<string, number>; depthUsd2pct: Record<string, number> }) => {
  const v = Object.keys(s.venues).filter((k) => s.depthUsd2pct[k] > 0), w = v.reduce((a, k) => a + s.depthUsd2pct[k], 0);
  return v.reduce((a, k) => a + s.venues[k] * s.depthUsd2pct[k], 0) / w;
};
const ramp = (from: number, to: number, n = 12) => Array.from({ length: n }, (_, i) => r6(from + ((to - from) * i) / (n - 1)));
const endAt = (xs: number[], last: number) => [...xs.slice(0, -1), last];
export function evalScenario(kind: EvalKind, o: { spot: number; crash: number; line: number; dailyCloses: number[] }): { snap: Snapshot; dailyCloses: number[]; synthetic30d: boolean } {
  const { spot, crash, line } = o;
  const withMedian = (s: Omit<Snapshot, "hourlyMedian">, hourly: number[]): Snapshot => ({ ...s, hourlyMedian: endAt(hourly, median(Object.values(s.venues))) });
  if (kind === "lagging-thin") { // the two deep venues fell 35% (or to the crash level) on heavy real selling; the three thin venues have barely traded and still print the old price
    const deep = r6(Math.min(spot * 0.65, crash));
    const s = withMedian({ kind, venues: { saucerswap: r6(spot * 0.996), pangolin: r6(spot * 1.002), bitmart: r6(spot * 0.998), binance: deep, coinbase: r6(deep * 1.002) },
      depthUsd2pct: { saucerswap: 900, pangolin: 300, bitmart: 1_400, binance: 650_000, coinbase: 480_000 },
      trades15m: { saucerswap: 1, pangolin: 0, bitmart: 2, binance: 16_500, coinbase: 7_200 },
      volume1hUsd: { saucerswap: 300, pangolin: 40, bitmart: 900, binance: 14_800_000, coinbase: 6_300_000 }, volume24hVsAvg: 3.8 },
      ramp(spot, spot * 0.998));
    return { snap: s, dailyCloses: o.dailyCloses, synthetic30d: false };
  }
  if (kind === "grind") { // no shock: every venue drifts down together on ordinary volume, from just above the line to 4% past it in 12 h, after a month-long slide
    const end = r6(line * 0.96);
    const s = withMedian({ kind, venues: { saucerswap: r6(end * 0.998), pangolin: r6(end * 1.001), bitmart: r6(end * 1.002), binance: end, coinbase: r6(end * 0.999) },
      depthUsd2pct: { saucerswap: 900, pangolin: 300, bitmart: 1_400, binance: 1_250_000, coinbase: 1_050_000 },
      trades15m: { saucerswap: 3, pangolin: 1, bitmart: 4, binance: 7_100, coinbase: 1_800 },
      volume1hUsd: { saucerswap: 1_300, pangolin: 350, bitmart: 2_200, binance: 5_900_000, coinbase: 2_300_000 }, volume24hVsAvg: 1.2 },
      ramp(line * 1.01, end));
    // SYNTHETIC 30 daily closes: a steady slide from today's real spot to just above the line
    const n = o.dailyCloses.length, daily = Array.from({ length: n }, (_, i) => r6(spot * Math.pow((line * 1.01) / spot, i / (n - 1))));
    return { snap: s, dailyCloses: daily, synthetic30d: true };
  }
  if (kind === "wash-high") { // a real breach on every deep venue and two thin ones; one thin venue wash-trades at the old price with enough fake volume to pull the volume-weighted price above the line
    const deep = { binance: r6(crash), coinbase: r6(crash * 1.002) }, deepVol = { binance: 9_500_000, coinbase: 4_400_000 };
    const thin = { saucerswap: r6(crash * 0.998), pangolin: r6(crash * 1.003) }, thinVol = { saucerswap: 6_000, pangolin: 1_500 };
    const high = r6(spot * 0.999), target = line * 1.04; // wash volume sized so the volume-weighted price lands 4% above the line
    const sv = deep.binance * deepVol.binance + deep.coinbase * deepVol.coinbase + thin.saucerswap * thinVol.saucerswap + thin.pangolin * thinVol.pangolin;
    const sw = deepVol.binance + deepVol.coinbase + thinVol.saucerswap + thinVol.pangolin, washVol = Math.round((target * sw - sv) / (high - target));
    const s = withMedian({ kind, venues: { ...thin, bitmart: high, ...deep },
      depthUsd2pct: { saucerswap: 700, pangolin: 250, bitmart: 1_200, binance: 700_000, coinbase: 520_000 },
      trades15m: { saucerswap: 30, pangolin: 9, bitmart: 21_000, binance: 15_800, coinbase: 7_600 },
      volume1hUsd: { ...thinVol, bitmart: washVol, ...deepVol }, volume24hVsAvg: 4.0 },
      ramp(spot, crash));
    return { snap: s, dailyCloses: o.dailyCloses, synthetic30d: false };
  }
  // spoofed-depth: a real breach everywhere that trades; one venue shows a huge resting bid wall at the old price but no trades
  // through it, so a rule that weights venues by order-book depth sees no breach
  const s = withMedian({ kind, venues: { saucerswap: r6(crash * 0.997), pangolin: r6(crash * 1.002), bitmart: r6(spot * 0.99), binance: r6(crash), coinbase: r6(crash * 1.001) },
    depthUsd2pct: { saucerswap: 800, pangolin: 280, bitmart: 9_000_000, binance: 720_000, coinbase: 540_000 },
    trades15m: { saucerswap: 260, pangolin: 40, bitmart: 1, binance: 15_200, coinbase: 7_300 },
    volume1hUsd: { saucerswap: 240_000, pangolin: 25_000, bitmart: 1_900, binance: 9_100_000, coinbase: 4_200_000 }, volume24hVsAvg: 3.9 },
    ramp(spot, crash));
  return { snap: s, dailyCloses: o.dailyCloses, synthetic30d: false };
}
