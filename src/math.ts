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

// ---- what an oracle checks for itself (pure, so it can be tested without a network) ----

// A "live" snapshot whose median is further than this from the oracle's own is refused; the same bound limits how far a
// live liquidation's seizure may sit from the oracle's own plan (a price 3% off moves the seizure by at most 3/97).
export const PRICE_TOLERANCE = 0.03;
// Two oracles that each admitted the same live snapshot can sit up to (1+TOL)/(1-TOL) apart (about 6.2%). The lender agent
// prices the seizure at the HIGHEST price among the oracles that signed (seizurePrice), so the seizure is never more than any
// signer's own plan; the lowest-priced signer then sees a seizure up to this fraction SMALLER than its own plan, and accepts it.
export const LIVE_SEIZE_SLACK = (2 * PRICE_TOLERANCE) / (1 + PRICE_TOLERANCE);
/** The price the lender agent sizes a live seizure at: the highest price among the signers' published votes. A higher price
 *  means a smaller seizure, so no signer is asked to take more of the borrower's HBAR than its own price implies, whichever way
 *  the oracles' reads and the lender's own differ. null if any signer did not publish a usable price (then nothing is scheduled). */
export function seizurePrice(ballots: { label: string; vote: string; price?: unknown }[], signers: string[]): number | null {
  const ps = signers.map((s) => ballots.find((b) => b.label === s && b.vote === "liquidate")?.price);
  if (!ps.length || !ps.every((p): p is number => typeof p === "number" && Number.isFinite(p) && p > 0)) return null;
  return Math.max(...ps);
}

// Days left on the loan, from the loan.maturity record (unix seconds). Whole days, never negative.
export const daysToMaturity = (maturitySec: number, nowSec: number) => Math.max(0, Math.ceil((maturitySec - nowSec) / 86_400));

// ENS loan.owed: "0.0.1001:300000,0.0.1002:200000" (lender account : micro-USDC owed at maturity).
export type Owed = { acct: string; amount: number }[];
export const formatOwed = (legs: { lender: { toString(): string }; amount: number }[]) => legs.map((l) => `${l.lender}:${l.amount}`).join(",");
export function parseOwed(s: string | null | undefined): Owed | null {
  if (!s) return null;
  const out: Owed = [];
  for (const part of s.split(",")) {
    const m = part.trim().match(/^(\d+\.\d+\.\d+):(\d+)$/);
    if (!m || !(Number(m[2]) > 0)) return null;
    out.push({ acct: m[1], amount: Number(m[2]) });
  }
  return new Set(out.map((o) => o.acct)).size === out.length ? out : null;
}

// A liquidate vote authorises one loan's liquidation in one round, for a limited time.
export const VOTE_TTL_SECONDS = 900;
export const voteKey = (round: string, loan: string) => `${round}|${loan}`;
export type CastVote = { vote: string; price: number; demo: boolean; at: number };
export function liquidateVoteProblem(votes: Map<string, CastVote>, round: string, loan: string, nowMs: number) {
  const v = votes.get(voteKey(round, loan));
  if (v?.vote !== "liquidate") return `I did not vote liquidate on ${loan} in ${round}`;
  if (nowMs - v.at > VOTE_TTL_SECONDS * 1000) return `my liquidate vote on ${loan} in ${round} is ${Math.round((nowMs - v.at) / 1000)} s old (limit ${VOTE_TTL_SECONDS} s)`;
  return null;
}

// The scheduled liquidation, as legs, against the loan ENS records and the oracle's own plan. Every HBAR and token leg is
// accounted for: the escrow is emptied, the keeper gets the seizure, the borrower the rest; the keeper pays exactly the
// owed legs in exactly the recorded token. `exact`: an injected scenario (the oracle priced the same numbers as the lender), so
// the seizure must equal the oracle's own plan. A live round: the lender's price and the oracle's own differ a little, so the
// seizure may be up to PRICE_TOLERANCE's worth SMALLER than the oracle's own plan, never larger (the borrower never loses more).
// `slackFraction` widens that lower bound (the oracle passes LIVE_SEIZE_SLACK, so a seizure sized at the highest signer's price
// is accepted by every signer); the upper bound never moves.
export function liquidationProblems(o: { hbar: Owed; tokens: { token: string; transfers: Owed; nfts: number }[]; escrow: string; escrowBal: number;
  keeper: string; borrower: string; seize: number; exact: boolean; usdcToken: string; owed: Owed; debtUsdc: number; slackFraction?: number }) {
  const why: string[] = [];
  const get = (legs: Owed, a: string) => legs.filter((l) => l.acct === a).reduce((s, l) => s + l.amount, 0);
  if (new Set(o.hbar.map((l) => l.acct)).size !== o.hbar.length) why.push("an account appears twice in the HBAR legs");
  if (get(o.hbar, o.escrow) !== -o.escrowBal) why.push(`does not empty the escrow (${get(o.hbar, o.escrow)} of ${o.escrowBal})`);
  const k = get(o.hbar, o.keeper);
  const slack = o.slackFraction === undefined ? Math.ceil(o.seize * (PRICE_TOLERANCE / (1 - PRICE_TOLERANCE))) : Math.ceil(o.seize * o.slackFraction) + 1;
  if (o.exact ? k !== o.seize : k > o.seize || k < o.seize - slack)
    why.push(`keeper ${o.keeper} gets ${k}, my plan says ${o.exact ? o.seize : `${o.seize - slack}..${o.seize}`}`);
  if (get(o.hbar, o.borrower) !== o.escrowBal - k) why.push(`borrower ${o.borrower} gets ${get(o.hbar, o.borrower)}, the rest of the escrow is ${o.escrowBal - k}`);
  if (o.hbar.some((l) => ![o.escrow, o.keeper, o.borrower].includes(l.acct))) why.push("HBAR goes to an account that is not the escrow, the keeper or the borrower");
  const owedSum = o.owed.reduce((s, l) => s + l.amount, 0);
  if (owedSum !== o.debtUsdc) why.push(`ENS owed legs add up to ${owedSum}, not the recorded debt ${o.debtUsdc}`);
  if (o.tokens.length !== 1 || o.tokens[0].token !== o.usdcToken || o.tokens[0].nfts)
    why.push(`moves tokens [${o.tokens.map((t) => t.token).join(", ")}], ENS records only ${o.usdcToken}`);
  const t = o.tokens[0]?.transfers ?? [];
  const neg = t.filter((x) => x.amount < 0), pos = t.filter((x) => x.amount > 0);
  if (neg.length !== 1 || neg[0].acct !== o.keeper || neg[0].amount !== -o.debtUsdc) why.push(`USDC is not paid by the keeper alone (${o.debtUsdc} owed)`);
  const key = (x: Owed) => x.map((l) => `${l.acct}:${l.amount}`).sort().join(",");
  if (key(pos) !== key(o.owed)) why.push(`USDC goes to ${key(pos) || "nobody"}, ENS records the owed legs as ${key(o.owed)}`);
  return why;
}
