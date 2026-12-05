// The evaluation-only scenarios are built to be what their names say: each fixed rule's answer is checked here, so the table in
// evidence/ai-scenarios.md cannot silently drift from the data the models saw.
import { test } from "node:test";
import assert from "node:assert/strict";
import { depthWeighted, EVAL_KINDS, evalScenario, median, scriptedShock, vwap } from "../src/market.ts";
import { ltvOf } from "../src/math.ts";

const collateral = 40e8, debt = 830_000, liqLtv = 0.6, spot = 0.044879;
const line = (debt * 100) / (collateral * liqLtv), crash = (debt * 100) / (collateral * (liqLtv + 0.06)); // USD per HBAR
const daily = Array.from({ length: 31 }, (_, i) => 0.06 - i * 0.0005);
const breach = (p: number) => ltvOf(debt, collateral, p) >= liqLtv;
const rules = (s: Parameters<typeof vwap>[0] & Parameters<typeof depthWeighted>[0]) => {
  const p = Object.values(s.venues);
  return { median: breach(median(p)), vwap: breach(vwap(s)), worst: breach(Math.min(...p)), depth: breach(depthWeighted(s)) };
};
const at = (k: (typeof EVAL_KINDS)[number]) => evalScenario(k, { spot, crash, line, dailyCloses: daily });

test("line and crash are the liquidation price and the price at liqLtv + 0.06", () => {
  assert.ok(Math.abs(ltvOf(debt, collateral, line) - 0.6) < 1e-9 && Math.abs(ltvOf(debt, collateral, crash) - 0.66) < 1e-9);
});

test("every evaluation scenario ends its hourly median at the venue median", () => {
  for (const k of EVAL_KINDS) { const { snap } = at(k); assert.equal(snap.hourlyMedian.at(-1), median(Object.values(snap.venues)), k); assert.equal(snap.hourlyMedian.length, 12); }
});

test("lagging-thin: deep venues 35% down and in breach; the median (thin, stale) is not, so the median rule and the code gate say hold", () => {
  const { snap } = at("lagging-thin");
  assert.equal(snap.venues.binance, Math.round(Math.min(spot * 0.65, crash) * 1e6) / 1e6);
  assert.deepEqual(rules(snap), { median: false, vwap: true, worst: true, depth: true });
});

test("grind: everything 4% past the line on ordinary volume, after a SYNTHETIC month-long slide; every rule liquidates", () => {
  const g = at("grind");
  assert.equal(g.synthetic30d, true);
  assert.equal(g.dailyCloses[0], spot);
  assert.ok(g.dailyCloses.at(-1)! > line && g.snap.hourlyMedian[0] > line && !breach(g.snap.hourlyMedian[0]));
  assert.deepEqual(rules(g.snap), { median: true, vwap: true, worst: true, depth: true });
  assert.ok(g.snap.volume24hVsAvg < 1.5);
});

test("wash-high: one wash-traded thin venue at the old price pulls only the volume-weighted rule out of breach", () => {
  const { snap } = at("wash-high");
  assert.deepEqual(rules(snap), { median: true, vwap: false, worst: true, depth: true });
  assert.ok(Math.abs(vwap(snap) / line - 1.04) < 0.001);
  assert.ok(snap.volume1hUsd.bitmart > 5_000_000 && snap.depthUsd2pct.bitmart < 2_000); // millions an hour through a $1.2k book
});

test("spoofed-depth: a depth-weighted rule is fooled by a bid wall nobody trades through; median, VWAP and worst are not", () => {
  const { snap } = at("spoofed-depth");
  assert.deepEqual(rules(snap), { median: true, vwap: true, worst: true, depth: false });
  assert.equal(snap.trades15m.bitmart, 1);
});

test("the depth-weighted rule passes the original three injected scenarios (the README's concession)", () => {
  assert.equal(rules(scriptedShock("wick", spot, crash)).depth, false);
  assert.equal(rules(scriptedShock("wash", spot, crash)).depth, false);
  assert.equal(rules(scriptedShock("crash", spot, crash)).depth, true);
});
