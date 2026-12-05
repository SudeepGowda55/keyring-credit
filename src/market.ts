// Market inputs for the agents: live CoinGecko data (testnet/mainnet) or a dated snapshot (local, reproducible), a live
// multi-venue snapshot for the committee, and the two INJECTED price shocks (scripted scenarios) for the local/testnet demo.
import { readFileSync } from "node:fs";
import { PRICE_TOLERANCE, realizedVol } from "./math.ts";

export type Market = { source: string; spot: number; change7dPct: number; change30dPct: number; vol30d: number; dailyCloses: number[] };
const pct = (a: number, b: number) => Math.round(((b - a) / a) * 1000) / 10;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

async function coingecko(path: string): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://api.coingecko.com/api/v3${path}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) return r.json();
    if (i >= 3) throw new Error(`coingecko ${path}: HTTP ${r?.status ?? "timeout"}`);
    await new Promise((res) => setTimeout(res, 10_000 * (i + 1))); // the public API rate-limits
  }
}

// PRICE_SOURCE=coingecko (live public API; the default off-local) or fixture (a dated CoinGecko snapshot; the local default, reproducible).
export async function marketInputs(): Promise<Market> {
  let closes: number[], source: string;
  if (process.env.PRICE_SOURCE === "coingecko") {
    closes = ((await coingecko("/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=30&interval=daily")) as { prices: [number, number][] }).prices.map(([, p]) => r6(p));
    source = "coingecko live";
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
  trades15m: Record<string, number>; volume1hUsd: Record<string, number>; volume24hVsAvg: number; hourlyMedian: number[]; source?: string };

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
  const month = await coingecko("/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=30&interval=daily");
  const vols = (month.total_volumes as [number, number][]).map(([, v]) => v);
  const volume24hVsAvg = Math.round((vols.at(-1)! / (vols.slice(0, -1).reduce((a, b) => a + b, 0) / (vols.length - 1))) * 100) / 100;
  return { kind: "live", venues, depthUsd2pct: depth, trades15m: {}, volume1hUsd: vol, volume24hVsAvg, hourlyMedian: hourly,
    source: `CoinGecko tickers + market_chart, ${new Date().toISOString().slice(0, 16)}Z` };
}
export type ShockKind = "wick" | "wash" | "crash";
export const SHOCK_KINDS: readonly string[] = ["wick", "wash", "crash"];

// What an oracle does with a snapshot the lender agent sends. Every snapshot is labelled "live" or an injected scenario.
//   live:     cross-checked against the oracle's OWN market data (ownMedian); more than PRICE_TOLERANCE apart is refused.
//   injected: accepted only by an oracle started in demo mode (DEMO_SCENARIOS=1); refused otherwise.
// Anything else (no label, unknown label, fewer than 3 venues, a non-positive price) is refused. Refused = vote hold.
export type Admission = { ok: true; demo: boolean; theirs: number; mine?: number }
  | { ok: false; refused: "snapshot-mismatch" | "own-data-unavailable" | "injected-without-demo-flag" | "bad-snapshot"; reason: string };
export function admitSnapshot(snap: { kind?: unknown; venues?: Record<string, unknown> } | null | undefined,
  o: { demo: boolean; ownMedian?: number | null; ownSource?: string }, tol = PRICE_TOLERANCE): Admission {
  const prices = Object.values(snap?.venues ?? {}).map(Number);
  if (prices.length < 3 || !prices.every((p) => Number.isFinite(p) && p > 0)) return { ok: false, refused: "bad-snapshot", reason: "snapshot has fewer than 3 venues or a non-positive price" };
  const theirs = median(prices), kind = snap?.kind;
  if (kind === "live") {
    const mine = o.ownMedian;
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
