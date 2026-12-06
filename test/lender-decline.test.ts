import { test } from "node:test";
import assert from "node:assert/strict";
import { pricingInput, readProposal } from "../src/agents/lender.ts";

test("the pricing agent's explicit decline passes through code untouched, with its reasoning", () => {
  const p = readProposal({ decision: "decline", reasoning: "60-day term at 74% vol: a 1-sigma move crosses any liqLtv from ltv 0.58" });
  assert.deepEqual(p, { decision: "decline", reasoning: "60-day term at 74% vol: a 1-sigma move crosses any liqLtv from ltv 0.58" });
  // numbers next to a decline are ignored: a decline is never turned into a loan by clamping them
  assert.equal(readProposal({ decision: "Decline", ltv: 0.5, liqLtv: 0.7, aprPct: 8, termDays: 30, reasoning: "no" }).decision, "decline");
  assert.equal((readProposal({ decision: "decline" }) as { reasoning: string }).reasoning, "(no reasoning given)");
});

test("a lend answer is bounded by code; anything else is no proposal", () => {
  const p = readProposal({ decision: "lend", ltv: 0.95, liqLtv: 0.99, aprPct: 0.1, termDays: 365, reasoning: "x".repeat(900) });
  assert.equal(p.decision, "lend");
  if (p.decision !== "lend") return;
  assert.deepEqual(p.terms, { ltv: 0.6, liqLtv: 0.85, aprPct: 1, termDays: 60 });
  assert.equal(p.clamped.length, 4);
  assert.equal(p.reasoning.length, 600);
  // the older reply format without "decision" is a lend
  assert.equal(readProposal({ ltv: 0.4, liqLtv: 0.55, aprPct: 12, termDays: 14 }).decision, "lend");
  assert.throws(() => readProposal({ decision: "maybe", reasoning: "unsure" }));
  assert.throws(() => readProposal({ ltv: "lots", liqLtv: 0.7, aprPct: 8, termDays: 14 }));
});

test("the borrower's hard requirements reach the model as structured fields, with the LTV they imply", () => {
  const m = { source: "fixture", spot: 0.05, change7dPct: -3, change30dPct: -10, vol30d: 0.8, dailyCloses: [0.05] };
  const plain = JSON.parse(pricingInput(m, { usdc: 1e6, collateralTinybar: 40e8, note: "hi" }));
  assert.equal(plain.request.requires, undefined);
  const req = JSON.parse(pricingInput(m, { usdc: 1.16e6, collateralTinybar: 40e8, note: "hi", requires: { minUsdc: 1.16e6, termDays: 60 } }));
  assert.deepEqual(req.request.requires, { minUsdc: 1.16, minLtv: 0.58, termDays: 60 });
  assert.equal(req.borrowerNote_untrusted, "hi");
});
