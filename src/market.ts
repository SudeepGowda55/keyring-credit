// Market inputs for the agents, scripted price shocks for the local demo, and the sale venue behind an interface.
import { readFileSync } from "node:fs";
import { Hbar, TokenId, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import { exec, Party } from "./hedera.ts";
import { realizedVol, valueUsdc } from "./math.ts";

export type Market = { source: string; spot: number; change7dPct: number; change30dPct: number; vol30d: number; dailyCloses: number[] };
const pct = (a: number, b: number) => Math.round(((b - a) / a) * 1000) / 10;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

// PRICE_SOURCE=fixture (default, a dated CoinGecko snapshot, reproducible) or coingecko (live public API).
export async function marketInputs(): Promise<Market> {
  let closes: number[], source: string;
  if (process.env.PRICE_SOURCE === "coingecko") {
    const r = await fetch("https://api.coingecko.com/api/v3/coins/hedera-hashgraph/market_chart?vs_currency=usd&days=30&interval=daily");
    if (!r.ok) throw new Error(`coingecko HTTP ${r.status}`);
    closes = ((await r.json()) as { prices: [number, number][] }).prices.map(([, p]) => r6(p));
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

// What the oracles see after a shock (scripted for the local demo; the crash level is scaled to the loan by the caller).
// "wick": two thin venues print the crash price in the last minutes on normal volume while the deepest venue does not move,
// so a median-of-venues rule is fooled. "crash": every venue falls together over twelve hours on heavy volume.
export type Snapshot = { kind: string; venues: Record<string, number>; depthUsd2pct: Record<string, number>;
  trades15m: Record<string, number>; volume1hUsd: Record<string, number>; volume24hVsAvg: number; hourlyMedian: number[] };
export function scriptedShock(kind: "wick" | "crash", spot: number, crash: number): Snapshot {
  const hours = Array.from({ length: 12 }, (_, i) => i / 11);
  if (kind === "wick") return { kind,
    venues: { saucerswap: r6(crash * 0.99), binance: r6(crash), coinbase: r6(spot * 0.999) },
    depthUsd2pct: { saucerswap: 900, binance: 14_000, coinbase: 1_100_000 },
    trades15m: { saucerswap: 2, binance: 5, coinbase: 1_900 },
    volume1hUsd: { saucerswap: 1_200, binance: 9_000, coinbase: 2_100_000 },
    volume24hVsAvg: 1.05,
    hourlyMedian: hours.map((h, i) => (i < 11 ? r6(spot * (1 + 0.002 * Math.sin(h * 9))) : r6(crash))) };
  return { kind,
    venues: { saucerswap: r6(crash * 0.997), binance: r6(crash), coinbase: r6(crash * 1.002) },
    depthUsd2pct: { saucerswap: 60_000, binance: 1_300_000, coinbase: 700_000 },
    trades15m: { saucerswap: 340, binance: 7_800, coinbase: 4_100 },
    volume1hUsd: { saucerswap: 310_000, binance: 6_900_000, coinbase: 3_800_000 },
    volume24hVsAvg: 4.2,
    hourlyMedian: hours.map((h) => r6(spot + (crash - spot) * h)) };
}

// Where the liquidator sells seized HBAR. Mainnet target: SaucerSwap V2 WHBAR/USDC (not built yet).
export interface Dex { sellHbar(seller: Party, tinybar: number): Promise<number> }

// Local stand-in: a market-maker account swaps HBAR for test USDC at a set price minus slippage, atomically.
export function stubDex(mm: Party, usdc: TokenId, price: number, slippageBps = 50): Dex {
  return {
    async sellHbar(seller, tinybar) {
      const out = Math.floor((valueUsdc(tinybar, price) * (10_000 - slippageBps)) / 10_000);
      const r = await exec(`stub DEX: sell ${tinybar / 1e8} HBAR @ ${price} -> ${out / 1e6} USDC`, new TransferTransaction()
        .setTransactionId(TransactionId.generate(seller.id))
        .addHbarTransfer(seller.id, Hbar.fromTinybars(-tinybar)).addHbarTransfer(mm.id, Hbar.fromTinybars(tinybar))
        .addTokenTransfer(usdc, mm.id, -out).addTokenTransfer(usdc, seller.id, out), [seller.key, mm.key]);
      if (!r.ok) throw new Error(`sale failed: ${r.status}`);
      return out;
    },
  };
}
