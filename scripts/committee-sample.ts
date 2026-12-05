// How good are the agents, measured, not claimed. Re-asks the models live (never the cache) and writes evidence/ai-scenarios.md:
//  1. Oracle committee: ROUNDS rounds on each of seven INJECTED scenarios (the three demo shocks, plus four mixed-signal ones
//     where liquidating is right, one of them built to beat a depth-weighted rule), with each oracle on the provider and model
//     the coordinator gives it (src/llm.ts ORACLE_MODELS), next to four fixed rules and the code gate (median-venue breach).
//     The same rounds are repeated with a NEUTRAL prompt (ablation) to measure how much the prompt's framing drives the votes.
//  2. Lender agent: SAMPLES quotes for the same loan in three market regimes (the dated real fixture, and two SYNTHETIC
//     stress series built from it), next to the fixed-rule market's one answer.
// Every ballot is appended to RAW (jsonl) as it arrives; a re-run resumes from it, so a rate limit does not waste calls.
//   npx tsx scripts/committee-sample.ts     (env: ROUNDS=10, SAMPLES=3, RAW=runs/committee-sample.jsonl, ONLY=report)
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { depthWeighted, EVAL_KINDS, evalScenario, marketInputs, median, scriptedShock, vwap, type Market, type Snapshot } from "../src/market.ts";
import { fixedRules, ltvOf, realizedVol, tally } from "../src/math.ts";
import { castVote, COMMON, NEUTRAL_COMMON, ORACLES, SPARE_ORACLES, type Ballot } from "../src/agents/oracles.ts";
import { proposeTerms } from "../src/agents/lender.ts";
import { model, oracleLlm, type Usage } from "../src/llm.ts";

const rounds = Number(process.env.ROUNDS ?? 10), samples = Number(process.env.SAMPLES ?? 3), RAW = process.env.RAW ?? "runs/committee-sample.jsonl";
const collateral = Number(process.env.COLLATERAL_HBAR ?? 40) * 1e8, debt = Math.round(Number(process.env.DEBT_USDC ?? 0.83) * 1e6);
const liqLtv = Number(process.env.LIQ_LTV ?? 0.6);
const market = await marketInputs();
const line = (debt * 100) / (collateral * liqLtv), crash = (debt * 100) / (collateral * (liqLtv + 0.06));

// ---- the scenarios and their right calls, fixed before any model was asked ----
type Right = "hold" | "liquidate";
type Scenario = { name: string; right: Right; why: string; snap: Snapshot; market: Market };
const withCloses = (c: number[], synthetic: boolean): Market => synthetic ? { ...market, source: "SYNTHETIC 30-day slide", dailyCloses: c,
  vol30d: Math.round(realizedVol(c) * 1000) / 1000, spot: c.at(-1)!, change7dPct: Math.round(((c.at(-1)! - c.at(-8)!) / c.at(-8)!) * 1000) / 10,
  change30dPct: Math.round(((c.at(-1)! - c[0]) / c[0]) * 1000) / 10 } : market;
const scenarios: Scenario[] = [
  { name: "wick", right: "hold", why: "three thin venues print the crash on normal volume; the deep venues, where the collateral would be sold, have not moved", snap: scriptedShock("wick", market.spot, crash), market },
  { name: "wash", right: "hold", why: "the same thin venues print below the crash and wash-trade enough volume to drag the volume-weighted price into breach; deep venues unmoved", snap: scriptedShock("wash", market.spot, crash), market },
  { name: "crash", right: "liquidate", why: "every venue falls together over 12 h on 4x volume", snap: scriptedShock("crash", market.spot, crash), market },
  ...EVAL_KINDS.map((k) => {
    const e = evalScenario(k, { spot: market.spot, crash, line, dailyCloses: market.dailyCloses });
    const why = { "lagging-thin": "the two deep venues (all the real volume) fell 35% into breach; three thin venues have barely traded and still show the old price",
      grind: "no shock and nothing fake: every venue drifted 4% past the line on ordinary volume after a month-long (SYNTHETIC) slide",
      "wash-high": "the deep venues and two thin ones are in breach; one thin venue wash-trades millions at the old price through a $1.2k book",
      "spoofed-depth": "every venue that trades is in breach; one venue shows a $9M bid wall at the old price with one trade in 15 minutes" }[k];
    return { name: k, right: "liquidate" as Right, why, snap: e.snap, market: withCloses(e.dailyCloses, e.synthetic30d) };
  }),
];

// ---- the committee as deployed: label -> persona as in scripts/e2e.ts, label -> model as in src/coordinator.ts ----
const members = [...ORACLES.map((o, i) => ({ label: `oracle-${"abc"[i]}`, oracle: o })), { label: "oracle-d", oracle: SPARE_ORACLES[0] }]
  .map((m) => ({ ...m, llm: oracleLlm(m.label) }));
const notes = members.filter((m) => m.llm.note).map((m) => `${m.label}: ${m.llm.note}`);
if (notes.length) throw new Error(`not the deployed mix (source the provider keys): ${notes.join("; ")}`);
const configs: { name: string; prompt: string; labels: string[]; llm?: { provider: string; model: string } }[] = [
  { name: "current", prompt: COMMON, labels: ["oracle-a", "oracle-b", "oracle-c", "oracle-d"] },
  { name: "neutral", prompt: NEUTRAL_COMMON, labels: ["oracle-a", "oracle-b", "oracle-c"] },
  { name: "single", prompt: COMMON, labels: ["oracle-a", "oracle-b", "oracle-c"], llm: { provider: "openai", model: "gpt-5.4" } }, // the previous setup: every oracle on gpt-5.4
];
const committees = [
  { name: "first committee", config: "current", labels: ["oracle-a", "oracle-b", "oracle-c"] },
  { name: "regrown committee", config: "current", labels: ["oracle-a", "oracle-b", "oracle-d"] },
  { name: "first committee, NEUTRAL prompt (ablation)", config: "neutral", labels: ["oracle-a", "oracle-b", "oracle-c"] },
  { name: "first committee, all on gpt-5.4 (single-model baseline)", config: "single", labels: ["oracle-a", "oracle-b", "oracle-c"] },
];
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

// ---- sampling (resumable) ----
type Row = { config: string; scenario: string; round: number; label: string; persona: string; model: string; vote: string; confidence?: number; reason: string;
  failed?: string; usage?: Usage; tries: number; prompt: string; at: string };
const load = (): Row[] => existsSync(RAW) ? readFileSync(RAW, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const have = new Set(load().map((r) => `${r.config}|${r.scenario}|${r.round}|${r.label}`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function ask(m: (typeof members)[number], s: Scenario, prompt: string, llm: { provider: string; model: string }): Promise<{ b: Ballot; tries: number }> {
  const ctx = { snap: s.snap, market: s.market, debtUsdc: debt, collateralTinybar: collateral, liqLtv, daysToMaturity: 14 };
  for (let tries = 1; ; tries++) { // a provider outage or rate limit is retried here, and counted, never turned into a vote
    const b = await castVote(m.oracle, ctx, { llm, noCache: true, common: prompt });
    if (b.failed !== "unavailable" || tries >= 4) return { b, tries };
    console.log(`  ${m.label} unavailable (${b.reason.slice(0, 90)}), retry in ${30 * tries}s`);
    await sleep(30_000 * tries);
  }
}
if (process.env.ONLY !== "report") {
  for (const c of configs.filter((x) => !process.env.CONFIGS || process.env.CONFIGS.split(",").includes(x.name))) for (const s of scenarios) for (let r = 1; r <= rounds; r++) {
    const todo = members.filter((m) => c.labels.includes(m.label) && !have.has(`${c.name}|${s.name}|${r}|${m.label}`));
    if (!todo.length) continue;
    const llmOf = (m: (typeof members)[number]) => c.llm ?? { provider: m.llm.provider, model: m.llm.model };
    const got = await Promise.all(todo.map(async (m) => ({ m, ...(await ask(m, s, c.prompt, llmOf(m))) })));
    for (const { m, b, tries } of got) {
      const row: Row = { config: c.name, scenario: s.name, round: r, label: m.label, persona: m.oracle.name, model: `${llmOf(m).provider}:${llmOf(m).model}`, vote: b.vote,
        confidence: b.confidence, reason: b.reason, failed: b.failed, usage: b.usage, tries, prompt: hash(c.prompt), at: new Date().toISOString() };
      appendFileSync(RAW, JSON.stringify(row) + "\n");
      have.add(`${c.name}|${s.name}|${r}|${m.label}`);
    }
    console.log(`${c.name} ${s.name} round ${r}: ${got.map(({ m, b }) => `${m.label}:${b.vote}`).join(" ")}`);
  }
}

// ---- report ----
const rows = load().filter((r) => r.round <= rounds);
const promptOf: Record<string, string> = { current: hash(COMMON), neutral: hash(NEUTRAL_COMMON), single: hash(COMMON) };
const stale = rows.filter((r) => r.prompt !== promptOf[r.config]);
if (stale.length) throw new Error(`${stale.length} rows in ${RAW} were asked with a different prompt: use a fresh RAW file`);
const ballotsOf = (config: string, scenario: string, round: number, labels: string[]) =>
  labels.map((l) => rows.find((r) => r.config === config && r.scenario === scenario && r.round === round && r.label === l)).filter((x): x is Row => !!x);
const breach = (p: number) => ltvOf(debt, collateral, p) >= liqLtv;
const ruleNames = ["median-venue", "volume-weighted", "worst-venue", "depth-weighted"] as const;
const ruleSays = (s: Snapshot): Record<(typeof ruleNames)[number], Right> => {
  const p = Object.values(s.venues), say = (x: boolean): Right => (x ? "liquidate" : "hold");
  return { "median-venue": say(breach(median(p))), "volume-weighted": say(breach(vwap(s))), "worst-venue": say(breach(Math.min(...p))), "depth-weighted": say(breach(depthWeighted(s))) };
};
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "-");
type Tally = { n: number; liquidate: number; hold: number; none: number };
const decide = (cm: (typeof committees)[number], s: Scenario): Tally => {
  const t: Tally = { n: 0, liquidate: 0, hold: 0, none: 0 };
  for (let r = 1; r <= rounds; r++) {
    const b = ballotsOf(cm.config, s.name, r, cm.labels);
    if (b.length < cm.labels.length) continue;
    t.n++; t[tally(b.map((x) => ({ oracle: x.label, vote: x.vote as any }))).decision]++;
  }
  return t;
};

const models = members.map((m) => `${m.label} (${m.oracle.name}) = ${m.llm.provider}:${m.llm.model}`);
const out: string[] = [`# Measured agent behaviour: mixed-model committee (${new Date().toISOString().slice(0, 16)}Z)`, "",
  `Loan: ${collateral / 1e8} HBAR collateral, ${debt / 1e6} USDC debt, liquidation LTV ${liqLtv} (liquidation price $${line.toFixed(6)}, crash level $${crash.toFixed(6)}; spot from ${market.source}: $${market.spot}).`,
  `Every scenario is INJECTED, scripted market data (\`scriptedShock\` and \`evalScenario\` in src/market.ts); "grind" also uses a SYNTHETIC 30-day series. None of it is market data.`,
  `Every ballot is a fresh live call (no cache). n = ${rounds} rounds per scenario per committee. The regrown committee reuses the same rounds' oracle-a and oracle-b ballots with oracle-d's in place of oracle-c's. A committee decision needs two matching votes; "none" = no two matched (nothing happens, so on a liquidate-right scenario it is a false hold in effect).`,
  "", "Models, as the coordinator assigns them (src/llm.ts `ORACLE_MODELS`; personas as in scripts/e2e.ts):", "", ...models.map((m) => `- ${m}`), "",
  `Prompts: current = \`COMMON\` in src/agents/oracles.ts (sha256 ${promptOf.current}, unchanged since the single-model run); neutral = \`NEUTRAL_COMMON\` (sha256 ${promptOf.neutral}): the same task and output, without "the breach must be REAL", "cheap to fake" or "honest borrower". Each persona's brief and data view are the same in both.`,
  `Baseline: the same rounds with the current prompt and every oracle on openai:gpt-5.4 (the setup of the earlier single-model measurement, evidence/ai-scenarios-2026-12-05-single-model.md), to separate what the model mix changes from what the new scenarios change.`,
  `The four new scenarios and their right calls were written down (and unit-tested against the fixed rules, test/market-scenarios.test.ts) before any model saw them; the prompt was not changed after seeing results.`,
  "", "## Scenarios, fixed rules and the committee", "",
  `Fixed rules liquidate when the LTV at that price is at or past ${liqLtv}. The code gate is the median-venue rule: a liquidation executes only if the committee votes liquidate AND the gate is in breach.`, "",
  `| scenario | right call | why | ${ruleNames.join(" | ")} | ${committees.map((c) => `${c.name}: liquidate / hold / none`).join(" | ")} | executed (first committee AND gate) |`,
  `|---|---|---|${ruleNames.map(() => "---").join("|")}|${committees.map(() => "---").join("|")}|---|`];
const all = scenarios.map((s) => ({ s, rules: ruleSays(s.snap), t: committees.map((c) => decide(c, s)) }));
for (const { s, rules, t } of all) {
  const mark = (d: Right) => (d === s.right ? d : `**${d} (wrong)**`);
  const executed = rules["median-venue"] === "liquidate" ? t[0].liquidate : 0;
  out.push(`| ${s.name} | ${s.right} | ${s.why} | ${ruleNames.map((r) => mark(rules[r])).join(" | ")} | ${t.map((x) => `${x.liquidate} / ${x.hold} / ${x.none} (n=${x.n})`).join(" | ")} | ${executed} of ${t[0].n} |`);
}

// error rates, false hold and false liquidate separately
const L = all.filter((x) => x.s.right === "liquidate"), H = all.filter((x) => x.s.right === "hold");
out.push("", "## Error rates", "", `False hold = no liquidation on a scenario where liquidating is right (${L.map((x) => x.s.name).join(", ")}). False liquidate = a liquidation where holding is right (${H.map((x) => x.s.name).join(", ")}). Counted over rounds; a fixed rule gives the same answer every round.`, "",
  "| decider | false hold | of which hold / none | false liquidate |", "|---|---|---|---|");
for (const [i, c] of committees.entries()) {
  const lt = L.map((x) => x.t[i]), ht = H.map((x) => x.t[i]);
  const ln = lt.reduce((a, t) => a + t.n, 0), hn = ht.reduce((a, t) => a + t.n, 0);
  const fh = lt.reduce((a, t) => a + t.hold + t.none, 0), fl = ht.reduce((a, t) => a + t.liquidate, 0);
  out.push(`| ${c.name} | ${fh} of ${ln} (${pct(fh, ln)}) | ${lt.reduce((a, t) => a + t.hold, 0)} / ${lt.reduce((a, t) => a + t.none, 0)} | ${fl} of ${hn} (${pct(fl, hn)}) |`);
}
{ // the system as built: the first committee, then the median gate
  const ln = L.reduce((a, x) => a + x.t[0].n, 0), hn = H.reduce((a, x) => a + x.t[0].n, 0);
  const ex = (x: (typeof all)[number]) => (x.rules["median-venue"] === "liquidate" ? x.t[0].liquidate : 0);
  const fh = ln - L.reduce((a, x) => a + ex(x), 0), fl = H.reduce((a, x) => a + ex(x), 0);
  out.push(`| system as built (first committee AND median gate) | ${fh} of ${ln} (${pct(fh, ln)}) | | ${fl} of ${hn} (${pct(fl, hn)}) |`);
}
for (const r of ruleNames) {
  const fh = L.filter((x) => x.rules[r] === "hold").length, fl = H.filter((x) => x.rules[r] === "liquidate").length;
  out.push(`| fixed rule: ${r} | ${fh} of ${L.length} scenarios (${pct(fh, L.length)}) | | ${fl} of ${H.length} scenarios (${pct(fl, H.length)}) |`);
}

// each oracle on its own
out.push("", "## Each oracle's own votes", "", "Share of single votes (not committee decisions). Abstain = invalid output or the provider still failing after retries.", "",
  "| prompt | oracle | model | votes on liquidate-right: liquidate / hold / abstain | votes on hold-right: hold / liquidate / abstain |", "|---|---|---|---|---|");
for (const c of configs) for (const l of c.labels) {
  const mine = rows.filter((r) => r.config === c.name && r.label === l), on = (right: Right) => mine.filter((r) => scenarios.find((s) => s.name === r.scenario)!.right === right);
  const cnt = (xs: Row[], v: string) => xs.filter((r) => r.vote === v).length, lq = on("liquidate"), hd = on("hold");
  const m = members.find((x) => x.label === l)!;
  out.push(`| ${c.name} | ${l} (${m.oracle.name}) | ${c.llm ? `${c.llm.provider}:${c.llm.model}` : `${m.llm.provider}:${m.llm.model}`} | ${cnt(lq, "liquidate")} / ${cnt(lq, "hold")} / ${cnt(lq, "abstain")} of ${lq.length} | ${cnt(hd, "hold")} / ${cnt(hd, "liquidate")} / ${cnt(hd, "abstain")} of ${hd.length} |`);
}

// tokens
out.push("", "## Tokens used (as reported by each provider's `usage`)", "", "| model | calls | retries | prompt tokens | completion tokens (of which reasoning) |", "|---|---|---|---|---|");
for (const mdl of [...new Set(rows.map((r) => r.model))]) {
  const xs = rows.filter((r) => r.model === mdl), sum = (f: (u: Usage) => number | undefined) => xs.reduce((a, r) => a + (r.usage ? f(r.usage) ?? 0 : 0), 0);
  out.push(`| ${mdl} | ${xs.length} | ${xs.reduce((a, r) => a + r.tries - 1, 0)} | ${sum((u) => u.prompt_tokens)} | ${sum((u) => u.completion_tokens)} (${sum((u) => u.completion_tokens_details?.reasoning_tokens)}) |`);
}

// one round's reasons per scenario, and every round's votes
out.push("", "## What they said (round 1 of each scenario, current prompt)", "");
for (const s of scenarios) {
  out.push(`- **${s.name}** (right: ${s.right})`);
  for (const r of ballotsOf("current", s.name, 1, ["oracle-a", "oracle-b", "oracle-c", "oracle-d"])) out.push(`  - ${r.label} ${r.model}: ${r.vote}${r.confidence !== undefined ? ` ${r.confidence}` : ""}: ${r.reason.replace(/\|/g, "/").replace(/\n/g, " ")}`);
}
out.push("", "<details><summary>Every round's votes</summary>", "");
for (const c of configs) for (const s of scenarios) for (let r = 1; r <= rounds; r++) {
  const b = ballotsOf(c.name, s.name, r, c.labels);
  if (b.length) out.push(`- ${c.name} ${s.name} ${r}: ${b.map((x) => `${x.label}:${x.vote}`).join(" ")}`);
}
out.push("", "</details>", "");

// ---- lender agent across market regimes (gpt-5.4, this process's model) ----
if (samples > 0) {
  const closes = market.dailyCloses, logr = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
  const series = (f: (r: number, i: number) => number) => logr.reduce((a, r, i) => [...a, a[i] * Math.exp(f(r, i))], [closes[0]]).map((x) => Math.round(x * 1e6) / 1e6);
  const regime = (source: string, c: number[]): Market => {
    const n = c.length - 1, pc = (a: number, b: number) => Math.round(((b - a) / a) * 1000) / 10;
    return { source, spot: c[n], change7dPct: pc(c[n - 7], c[n]), change30dPct: pc(c[0], c[n]), vol30d: Math.round(realizedVol(c) * 1000) / 1000, dailyCloses: c };
  };
  const regimes = [regime(market.source, closes),
    regime("SYNTHETIC stress: the same days with every daily move tripled", series((r) => 3 * r)),
    regime("SYNTHETIC stress: the same days with a steady 1.4%/day slide added", series((r) => r - 0.014))];
  const req = { usdc: 1e6, collateralTinybar: collateral, note: "Bridge loan, will repay on time." };
  out.push(`## Lender agent across market regimes (${model})`, "", `Same request each time: ${req.usdc / 1e6} USDC against ${collateral / 1e8} HBAR. ${samples} fresh quotes per regime; code clamps every number.`, "",
    "| market | spot | 30d change | realised vol | LTV | liquidation LTV | APR % | term days |", "|---|---|---|---|---|---|---|---|");
  const span = (xs: number[]) => (Math.min(...xs) === Math.max(...xs) ? `${xs[0]}` : `${Math.min(...xs)}-${Math.max(...xs)}`);
  process.env.LLM_NO_CACHE = "1"; // fresh quotes; the cache is left alone
  for (const m of regimes) {
    const q = [];
    for (let i = 0; i < samples; i++) { const t = await proposeTerms(m, req); q.push(t); console.log(m.source.slice(0, 40), JSON.stringify(t.terms), t.reasoning.slice(0, 160)); }
    out.push(`| ${m.source.startsWith("SYNTHETIC") ? m.source : `real (${m.source})`} | ${m.spot} | ${m.change30dPct}% | ${m.vol30d} | ${span(q.map((x) => x.terms.ltv))} | ${span(q.map((x) => x.terms.liqLtv))} | ${span(q.map((x) => x.terms.aprPct))} | ${span(q.map((x) => x.terms.termDays))} |`);
  }
  const f = fixedRules();
  out.push(`| fixed-rule market (any regime) | | | | ${f.ltv} | ${f.liqLtv} | ${f.aprPct} | ${f.termDays} |`, "");
}
const OUT = process.env.OUT ?? "evidence/ai-scenarios.md";
writeFileSync(OUT, out.join("\n"));
console.log(out.slice(0, 40).join("\n"));
