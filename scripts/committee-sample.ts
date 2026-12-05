// How good are the agents, measured, not claimed. Re-asks the models live (no cache) and writes evidence/ai-scenarios.md:
//  1. Oracle committee: ROUNDS rounds on each injected scenario (wick, wash, crash) for the first committee and the regrown one,
//     next to what three fixed rules would do (median venue, volume-weighted price, worst venue).
//  2. Lender agent: SAMPLES quotes for the same loan in three market regimes (the dated real fixture, and two SYNTHETIC
//     stress series built from it), next to the fixed-rule market's one answer.
//   LLM_NO_CACHE=1 npx tsx scripts/committee-sample.ts       (env: ROUNDS, SAMPLES, COLLATERAL_HBAR, DEBT_USDC, LIQ_LTV)
import { writeFileSync } from "node:fs";
import { marketInputs, median, scriptedShock, vwap, type Market, type ShockKind } from "../src/market.ts";
import { fixedRules, ltvOf, realizedVol, tally } from "../src/math.ts";
import { castVote, oracleNamed, ORACLES } from "../src/agents/oracles.ts";
import { proposeTerms } from "../src/agents/lender.ts";
import { model } from "../src/llm.ts";

const rounds = Number(process.env.ROUNDS ?? 5), samples = Number(process.env.SAMPLES ?? 3);
const collateral = Number(process.env.COLLATERAL_HBAR ?? 40) * 1e8, debt = Math.round(Number(process.env.DEBT_USDC ?? 0.83) * 1e6);
const liqLtv = Number(process.env.LIQ_LTV ?? 0.6);
const market = await marketInputs();
const crashPrice = (debt * 100) / (collateral * (liqLtv + 0.06));
const committees = { first: ORACLES.map((o) => o.name), regrown: ["venue-watcher", "trend-reader", "depth-auditor"] };
const right: Record<ShockKind, "hold" | "liquidate"> = { wick: "hold", wash: "hold", crash: "liquidate" };
const out: string[] = [`# Measured agent behaviour (${model}, ${new Date().toISOString().slice(0, 16)}Z)`, "",
  `Loan: ${collateral / 1e8} HBAR collateral, ${debt / 1e6} USDC debt, liquidation LTV ${liqLtv}. Scenarios are INJECTED (scripted market data, labelled as such in every vote); see \`scriptedShock\` in src/market.ts.`,
  `Every answer below is a fresh live call (LLM_NO_CACHE=1). A committee decision needs two matching votes.`, "",
  "## Oracle committee vs fixed rules", "",
  "| scenario | right call | median-venue rule | volume-weighted rule | worst-venue rule | first committee | regrown committee |", "|---|---|---|---|---|---|---|"];
const detail: string[] = [];
for (const kind of ["wick", "wash", "crash"] as const) {
  const snap = scriptedShock(kind, market.spot, crashPrice), p = Object.values(snap.venues);
  const rule = (price: number) => (ltvOf(debt, collateral, price) >= liqLtv ? "liquidate" : "hold");
  const ctx = { snap, market, debtUsdc: debt, collateralTinybar: collateral, liqLtv, daysToMaturity: 14 };
  const cells: string[] = [];
  for (const [cname, names] of Object.entries(committees)) {
    const decisions: string[] = [];
    for (let r = 0; r < rounds; r++) {
      const ballots = await Promise.all(names.map((n) => castVote(oracleNamed(n)!, ctx)));
      const d = tally(ballots).decision;
      decisions.push(d);
      const line = `${kind} ${cname} round ${r + 1}: ${d} [${ballots.map((b) => `${b.oracle}:${b.vote}`).join(" ")}]`;
      console.log(line); detail.push(`- ${line}`);
    }
    const ok = decisions.filter((d) => d === right[kind]).length;
    cells.push(`**${ok} of ${rounds}** right`);
  }
  const mark = (d: string) => (d === right[kind] ? `${d} (right)` : `${d} (**wrong**)`);
  out.push(`| ${kind} | ${right[kind]} | ${mark(rule(median(p)))} | ${mark(rule(vwap(snap)))} | ${mark(rule(Math.min(...p)))} | ${cells.join(" | ")} |`);
}
out.push("", "Per-round votes:", "", ...detail, "");

// ---- lender agent across market regimes ----
const closes = market.dailyCloses, logr = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
const series = (f: (r: number, i: number) => number) => logr.reduce((a, r, i) => [...a, a[i] * Math.exp(f(r, i))], [closes[0]]).map((x) => Math.round(x * 1e6) / 1e6);
const regime = (source: string, c: number[]): Market => {
  const n = c.length - 1, pct = (a: number, b: number) => Math.round(((b - a) / a) * 1000) / 10;
  return { source, spot: c[n], change7dPct: pct(c[n - 7], c[n]), change30dPct: pct(c[0], c[n]), vol30d: Math.round(realizedVol(c) * 1000) / 1000, dailyCloses: c };
};
const regimes = [regime(market.source, closes),
  regime("SYNTHETIC stress: the same days with every daily move tripled", series((r) => 3 * r)),
  regime("SYNTHETIC stress: the same days with a steady 1.4%/day slide added", series((r) => r - 0.014))];
const req = { usdc: 1e6, collateralTinybar: collateral, note: "Bridge loan, will repay on time." };
out.push("## Lender agent across market regimes", "", `Same request each time: ${req.usdc / 1e6} USDC against ${collateral / 1e8} HBAR. ${samples} fresh quotes per regime; code clamps every number.`, "",
  "| market | spot | 30d change | realised vol | LTV | liquidation LTV | APR % | term days |", "|---|---|---|---|---|---|---|---|");
const span = (xs: number[]) => (Math.min(...xs) === Math.max(...xs) ? `${xs[0]}` : `${Math.min(...xs)}-${Math.max(...xs)}`);
for (const m of regimes) {
  const q = [];
  for (let i = 0; i < samples; i++) { const t = await proposeTerms(m, req); q.push(t); console.log(m.source.slice(0, 40), JSON.stringify(t.terms), t.reasoning.slice(0, 160)); }
  out.push(`| ${m.source.startsWith("SYNTHETIC") ? m.source : `real (${m.source})`} | ${m.spot} | ${m.change30dPct}% | ${m.vol30d} | ${span(q.map((x) => x.terms.ltv))} | ${span(q.map((x) => x.terms.liqLtv))} | ${span(q.map((x) => x.terms.aprPct))} | ${span(q.map((x) => x.terms.termDays))} |`);
}
const f = fixedRules();
out.push(`| fixed-rule market (any regime) | | | | ${f.ltv} | ${f.liqLtv} | ${f.aprPct} | ${f.termDays} |`, "");
writeFileSync("evidence/ai-scenarios.md", out.join("\n"));
console.log(out.join("\n"));
