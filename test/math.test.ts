import { test } from "node:test";
import assert from "node:assert/strict";
import { boundTerms, allocate, tally, isLiquidatable, liquidationPlan, settle, exitExpirySeconds, interestFor,
  principalFor, ltvOf, realizedVol, MAX_SCHEDULE_SECONDS } from "../src/math.ts";

test("boundTerms clamps an over-eager proposal and reports it", () => {
  const { terms, clamped } = boundTerms({ ltv: 0.95, liqLtv: 0.99, aprPct: 0.1, termDays: 365 });
  assert.deepEqual(terms, { ltv: 0.6, liqLtv: 0.85, aprPct: 1, termDays: 60 });
  assert.equal(clamped.length, 4);
});

test("boundTerms keeps a 10-point cushion and rejects non-numbers", () => {
  assert.equal(boundTerms({ ltv: 0.5, liqLtv: 0.52, aprPct: 8, termDays: 14.7 }).terms.liqLtv, 0.6);
  assert.equal(boundTerms({ ltv: 0.5, liqLtv: 0.7, aprPct: 8, termDays: 14.7 }).terms.termDays, 14);
  assert.throws(() => boundTerms({ ltv: "lots", liqLtv: 0.7, aprPct: 8, termDays: 14 }));
});

test("exit expiry stays inside the 62-day schedule window for every allowed term", () => {
  assert.ok(exitExpirySeconds(0, 60) <= MAX_SCHEDULE_SECONDS);
  assert.throws(() => exitExpirySeconds(0, 62));
});

test("allocate always sums exactly and is pro-rata", () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(1_000_001, [30, 70]), [300_000, 700_001]);
  for (let i = 0; i < 200; i++) {
    const w = [1 + (i % 7), 3 + (i % 5), 11];
    assert.equal(allocate(9_999 + i, w).reduce((a, b) => a + b), 9_999 + i);
  }
  assert.throws(() => allocate(10, [0, 0]));
});

test("tally needs two matching votes; abstentions never sign", () => {
  assert.deepEqual(tally([{ oracle: "a", vote: "liquidate" }, { oracle: "b", vote: "hold" }, { oracle: "c", vote: "liquidate" }]),
    { decision: "liquidate", signers: ["a", "c"] });
  assert.equal(tally([{ oracle: "a", vote: "liquidate" }, { oracle: "b", vote: "hold" }, { oracle: "c", vote: "abstain" }]).decision, "none");
  assert.equal(tally([{ oracle: "a", vote: "hold" }, { oracle: "b", vote: "hold" }, { oracle: "c", vote: "liquidate" }]).decision, "hold");
});

test("a healthy loan before maturity is never liquidatable", () => {
  assert.equal(isLiquidatable({ ltvNow: 0.5, liqLtv: 0.75, nowSec: 10, maturitySec: 100 }), false);
  assert.equal(isLiquidatable({ ltvNow: 0.8, liqLtv: 0.75, nowSec: 10, maturitySec: 100 }), true);
  assert.equal(isLiquidatable({ ltvNow: 0.1, liqLtv: 0.75, nowSec: 100, maturitySec: 100 }), true); // unpaid at maturity
});

test("liquidation seizes debt + buffer and returns the rest", () => {
  // 100 USDC debt, 1000 HBAR in escrow, $0.13, 3% buffer -> 792.31 HBAR seized
  const p = liquidationPlan({ debtUsdc: 100e6, escrowTinybar: 1000e8, price: 0.13, bufferBps: 300 });
  assert.equal(p.seize, Math.ceil((103e6 * 100) / 0.13));
  assert.equal(p.seize + p.toBorrower, 1000e8);
  // underwater: everything is seized, nothing returned
  assert.deepEqual(liquidationPlan({ debtUsdc: 100e6, escrowTinybar: 100e8, price: 0.13, bufferBps: 300 }), { seize: 100e8, toBorrower: 0 });
});

test("settle pays lenders in full with surplus to borrower, or pro-rata when short", () => {
  assert.deepEqual(settle(105, [30, 70]), { toLenders: [30, 70], toBorrower: 5 });
  assert.deepEqual(settle(50, [30, 70]), { toLenders: [15, 35], toBorrower: 0 });
});

test("principal, interest and ltv agree", () => {
  const principal = principalFor(150e6, 1000e8, 0.2, 0.5); // 200 USDC of collateral, 50% -> 100 USDC cap
  assert.equal(principal, 100e6);
  assert.equal(interestFor(100e6, 10, 73), 2e6); // 10% APR for 73 days = 2%
  assert.equal(ltvOf(100e6, 1000e8, 0.2), 0.5);
});

test("realised volatility of a flat series is zero", () => {
  assert.equal(realizedVol([1, 1, 1, 1]), 0);
  assert.ok(realizedVol([1, 1.1, 1, 1.1, 1]) > 1);
});
