// Pure loan math. Units: USDC in integer micro-units (6 decimals), HBAR in integer tinybars, price in USD per HBAR.

export const MAX_SCHEDULE_SECONDS = 5_356_800; // ~62 days: the network rejects schedules further out
export const GRACE_SECONDS = 86_400; // exit fires one day after maturity
export const BOUNDS = {
  ltv: [0.2, 0.6],
  liqLtv: [0.3, 0.85],
  aprPct: [1, 40],
  termDays: [1, 60], // 60 days + 1 day grace stays under the 62-day schedule limit
} as const;
export type Terms = { ltv: number; liqLtv: number; aprPct: number; termDays: number };

const clamp = (x: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, x));

// The model only proposes. Every number is checked here; anything clamped is reported so it can be published.
export function boundTerms(p: Record<string, unknown>): { terms: Terms; clamped: string[] } {
  const clamped: string[] = [];
  const num = (k: keyof Terms) => {
    const v = Number(p[k]);
    if (!Number.isFinite(v)) throw new Error(`proposal field ${k} is not a number`);
    return v;
  };
  const t = {} as Terms;
  for (const k of ["ltv", "liqLtv", "aprPct", "termDays"] as const) {
    const v = num(k);
    t[k] = clamp(v, BOUNDS[k]);
    if (t[k] !== v) clamped.push(`${k} ${v} -> ${t[k]}`);
  }
  t.termDays = Math.floor(t.termDays);
  const minLiq = Math.round((t.ltv + 0.1) * 100) / 100; // keep a 10-point cushion between borrowing and liquidation
  if (t.liqLtv < minLiq) { clamped.push(`liqLtv ${t.liqLtv} -> ${minLiq} (cushion)`); t.liqLtv = minLiq; }
  return { terms: t, clamped };
}

// What a static-parameter lending market would have offered, published next to the model's terms.
export const fixedRules = (): Terms => ({ ltv: 0.5, liqLtv: 0.75, aprPct: 10, termDays: 30 });

export const valueUsdc = (tinybar: number, price: number) => Math.floor((tinybar * price) / 100);
export const ltvOf = (debtUsdc: number, tinybar: number, price: number) => debtUsdc / ((tinybar * price) / 100);
export const principalFor = (requestedUsdc: number, tinybar: number, price: number, ltv: number) =>
  Math.min(requestedUsdc, Math.floor(valueUsdc(tinybar, price) * ltv));
// Fixed interest for the whole term (no early-repay discount).
export const interestFor = (principal: number, aprPct: number, termDays: number) =>
  Math.ceil((principal * aprPct * termDays) / (100 * 365));

export function exitExpirySeconds(openSec: number, termDays: number) {
  const exp = openSec + termDays * 86_400 + GRACE_SECONDS;
  if (exp - openSec > MAX_SCHEDULE_SECONDS) throw new Error("exit would exceed the 62-day schedule limit");
  return exp;
}

// Split an integer total by weights; largest-remainder so the parts always sum to the total exactly.
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0) || !Number.isInteger(total) || total < 0) throw new Error("allocate: bad input");
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left-- <= 0) break; out[i]++; }
  return out;
}

export type Vote = { oracle: string; vote: "liquidate" | "hold" | "abstain" };
// 2-of-3: a decision needs two matching votes; only those voters sign.
export function tally(votes: Vote[]) {
  for (const d of ["liquidate", "hold"] as const) {
    const signers = votes.filter((v) => v.vote === d).map((v) => v.oracle);
    if (signers.length >= 2) return { decision: d, signers };
  }
  return { decision: "none" as const, signers: [] as string[] };
}

// Code gate on top of the committee: a healthy loan before maturity can never be liquidated.
export const isLiquidatable = (o: { ltvNow: number; liqLtv: number; nowSec: number; maturitySec: number }) =>
  o.ltvNow >= o.liqLtv || o.nowSec >= o.maturitySec;

// Seize just enough HBAR to cover debt plus a slippage buffer; the rest goes back to the borrower in the same transfer.
export function liquidationPlan(o: { debtUsdc: number; escrowTinybar: number; price: number; bufferBps: number }) {
  const need = Math.ceil((o.debtUsdc * (10_000 + o.bufferBps) * 100) / (10_000 * o.price));
  const seize = Math.min(o.escrowTinybar, need);
  return { seize, toBorrower: o.escrowTinybar - seize };
}

// After the sale: lenders get what they are owed (pro-rata if short), any surplus goes to the borrower.
export function settle(proceedsUsdc: number, owed: number[]) {
  const debt = owed.reduce((a, b) => a + b, 0);
  const pay = Math.min(proceedsUsdc, debt);
  return { toLenders: pay === debt ? owed.slice() : allocate(pay, owed), toBorrower: proceedsUsdc - pay };
}

// Annualised realised volatility from daily closes.
export function realizedVol(closes: number[]) {
  const r = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) * Math.sqrt(365);
}
