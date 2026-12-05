// What an oracle checks for itself before it votes or signs: the lender agent's snapshot against its own data, its own
// liquidate vote (loan and age), and the scheduled liquidation's legs against the loan's ENS records and its own plan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { admitSnapshot, median, scriptedShock } from "../src/market.ts";
import { daysToMaturity, formatOwed, liquidateVoteProblem, liquidationPlan, liquidationProblems, parseOwed, PRICE_TOLERANCE,
  VOTE_TTL_SECONDS, voteKey, type CastVote } from "../src/math.ts";

const spot = 0.045, crash = 0.024;
const live = { kind: "live", venues: { binance: 0.0450, coinbase: 0.0451, kraken: 0.0449 } };

test("a live snapshot within tolerance of the oracle's own median is admitted, and priced at the oracle's own median", () => {
  const a = admitSnapshot(live, { demo: false, ownMedian: 0.0455 });
  assert.deepEqual(a, { ok: true, demo: false, theirs: 0.045, mine: 0.0455 });
});

test("a doctored live snapshot (crash prices labelled live) is refused as a mismatch with the oracle's own data", () => {
  const doctored = { ...scriptedShock("crash", spot, crash), kind: "live" };
  const a = admitSnapshot(doctored, { demo: true, ownMedian: spot, ownSource: "fixture close 0.045" });
  assert.equal(a.ok, false);
  if (a.ok) return;
  assert.equal(a.refused, "snapshot-mismatch");
  assert.match(a.reason, /my own data \(fixture close 0.045\) says 0.045: 46\.\d% apart, limit 3%/);
});

test("the tolerance is a hard edge, and the median (not one venue) is compared", () => {
  const at = (m: number) => admitSnapshot(live, { demo: false, ownMedian: m });
  assert.equal(at(0.045 / (1 + PRICE_TOLERANCE) + 1e-9).ok, true);
  assert.equal(at(0.045 / (1 + PRICE_TOLERANCE) - 1e-6).ok, false);
  const oneVenueOff = { kind: "live", venues: { ...live.venues, kraken: 0.01 } }; // median is still 0.045
  assert.equal(admitSnapshot(oneVenueOff, { demo: false, ownMedian: 0.045 }).ok, true);
});

test("a live snapshot is refused (fail closed) when the oracle cannot read its own data", () => {
  for (const ownMedian of [undefined, null, NaN, 0, -1]) {
    const a = admitSnapshot(live, { demo: true, ownMedian });
    assert.equal(a.ok, false);
    if (!a.ok) assert.equal(a.refused, "own-data-unavailable");
  }
});

test("injected scenarios are accepted only in demo mode", () => {
  for (const kind of ["wick", "wash", "crash"] as const) {
    const s = scriptedShock(kind, spot, crash);
    const off = admitSnapshot(s, { demo: false });
    assert.equal(off.ok, false);
    if (!off.ok) assert.equal(off.refused, "injected-without-demo-flag");
    assert.deepEqual(admitSnapshot(s, { demo: true }), { ok: true, demo: true, theirs: median(Object.values(s.venues)) });
  }
});

test("unlabelled, unknown-label, thin or broken snapshots are refused", () => {
  const bad = (snap: any) => { const a = admitSnapshot(snap, { demo: true, ownMedian: spot }); return a.ok ? "admitted" : a.refused; };
  assert.equal(bad({ venues: live.venues }), "bad-snapshot");
  assert.equal(bad({ kind: "manual", venues: live.venues }), "bad-snapshot");
  assert.equal(bad({ kind: "live", venues: { binance: 0.045, coinbase: 0.045 } }), "bad-snapshot");
  assert.equal(bad({ kind: "live", venues: { binance: 0.045, coinbase: 0.045, kraken: 0 } }), "bad-snapshot");
  assert.equal(bad({ kind: "live", venues: { binance: 0.045, coinbase: 0.045, kraken: "x" } }), "bad-snapshot");
  assert.equal(bad({ kind: "live", venues: {} }), "bad-snapshot");
  assert.equal(bad(null), "bad-snapshot");
});

test("days to maturity counts down from the loan.maturity record in whole days", () => {
  const open = 1_800_000_000, mat = open + 30 * 86_400;
  assert.equal(daysToMaturity(mat, open), 30);
  assert.equal(daysToMaturity(mat, open + 60), 30); // a minute in: still day 30 (same number the model saw before)
  assert.equal(daysToMaturity(mat, open + 10 * 86_400 + 1), 20);
  assert.equal(daysToMaturity(mat, mat), 0);
  assert.equal(daysToMaturity(mat, mat + 86_400), 0);
});

test("loan.owed round-trips and rejects malformed or duplicate legs", () => {
  const s = formatOwed([{ lender: "0.0.1001", amount: 300_000 }, { lender: "0.0.1002", amount: 200_001 }]);
  assert.equal(s, "0.0.1001:300000,0.0.1002:200001");
  assert.deepEqual(parseOwed(s), [{ acct: "0.0.1001", amount: 300_000 }, { acct: "0.0.1002", amount: 200_001 }]);
  for (const x of [null, "", "0.0.1001", "0.0.1001:0", "0.0.1001:-5", "0.0.1001:1.5", "evil:100", "0.0.1001:1,0.0.1001:2"]) assert.equal(parseOwed(x), null, x ?? "null");
});

test("a liquidate vote counts only for its own round and loan, and only for VOTE_TTL_SECONDS", () => {
  const t0 = 1_800_000_000_000;
  const votes = new Map<string, CastVote>([[voteKey("loan-1-crash-4", "loan-1.kc.eth"), { vote: "liquidate", price: crash, demo: true, at: t0 }],
    [voteKey("loan-1-wash-2", "loan-1.kc.eth"), { vote: "hold", price: crash, demo: true, at: t0 }]]);
  assert.equal(liquidateVoteProblem(votes, "loan-1-crash-4", "loan-1.kc.eth", t0 + 60_000), null);
  assert.match(liquidateVoteProblem(votes, "loan-1-crash-4", "loan-3.kc.eth", t0)!, /did not vote liquidate on loan-3/);
  assert.match(liquidateVoteProblem(votes, "loan-1-wash-2", "loan-1.kc.eth", t0)!, /did not vote liquidate/);
  assert.match(liquidateVoteProblem(votes, "loan-1-crash-4", "loan-1.kc.eth", t0 + VOTE_TTL_SECONDS * 1000 + 1)!, /s old \(limit 900 s\)/);
});

// The liquidation the e2e schedules (protocol.ts liquidationBody), as legs.
const escrow = "0.0.2001", keeper = "0.0.2002", borrower = "0.0.2003", usdc = "0.0.3000";
const owed = [{ acct: "0.0.1001", amount: 610_000 }, { acct: "0.0.1002", amount: 407_000 }];
const debt = 1_017_000, bal = 400e8; // large enough that the seizure is not the whole escrow
const plan = liquidationPlan({ debtUsdc: debt, escrowTinybar: bal, price: crash, bufferBps: 300 });
const honest = () => ({
  hbar: [{ acct: escrow, amount: -bal }, { acct: keeper, amount: plan.seize }, { acct: borrower, amount: plan.toBorrower }],
  tokens: [{ token: usdc, transfers: [{ acct: keeper, amount: -debt }, ...owed], nfts: 0 }],
  escrow, escrowBal: bal, keeper, borrower, seize: plan.seize, exact: true, usdcToken: usdc, owed, debtUsdc: debt,
});

test("the honest liquidation passes", () => {
  assert.deepEqual(liquidationProblems(honest()), []);
});

test("a liquidation paying another token, or a second token, is refused", () => {
  const other = { ...honest(), tokens: [{ ...honest().tokens[0], token: "0.0.3999" }] };
  assert.match(liquidationProblems(other).join(";"), /moves tokens \[0\.0\.3999\], ENS records only 0\.0\.3000/);
  const two = { ...honest(), tokens: [...honest().tokens, { token: "0.0.3999", transfers: [{ acct: keeper, amount: -1 }, { acct: "0.0.6666", amount: 1 }], nfts: 0 }] };
  assert.ok(liquidationProblems(two).some((w) => w.startsWith("moves tokens")));
  const nft = { ...honest(), tokens: [{ ...honest().tokens[0], nfts: 1 }] };
  assert.ok(liquidationProblems(nft).some((w) => w.startsWith("moves tokens")));
});

test("USDC redirected to another receiver, or split differently, is refused even when the sums match", () => {
  const redirected = { ...honest(), tokens: [{ token: usdc, transfers: [{ acct: keeper, amount: -debt }, { acct: "0.0.6666", amount: 610_000 }, owed[1]], nfts: 0 }] };
  assert.match(liquidationProblems(redirected).join(";"), /USDC goes to 0\.0\.1002:407000,0\.0\.6666:610000, ENS records the owed legs as 0\.0\.1001:610000,0\.0\.1002:407000/);
  const resplit = { ...honest(), tokens: [{ token: usdc, transfers: [{ acct: keeper, amount: -debt }, { acct: "0.0.1001", amount: 607_000 }, { acct: "0.0.1002", amount: 410_000 }], nfts: 0 }] };
  assert.equal(liquidationProblems(resplit).length, 1);
  const otherPayer = { ...honest(), tokens: [{ token: usdc, transfers: [{ acct: borrower, amount: -debt }, ...owed], nfts: 0 }] };
  assert.match(liquidationProblems(otherPayer).join(";"), /not paid by the keeper alone/);
});

test("owed legs that do not add up to the recorded debt are refused", () => {
  assert.match(liquidationProblems({ ...honest(), debtUsdc: debt + 1 }).join(";"), /add up to 1017000, not the recorded debt 1017001/);
});

test("the seizure: exact for an injected scenario; for a live round never more than the oracle's own plan", () => {
  const take = (k: number, exact: boolean) => ({ ...honest(), exact,
    hbar: [{ acct: escrow, amount: -bal }, { acct: keeper, amount: k }, { acct: borrower, amount: bal - k }] });
  assert.match(liquidationProblems(take(plan.seize + 1, true)).join(";"), /keeper 0\.0\.2002 gets \d+, my plan says \d+$/);
  assert.equal(liquidationProblems(take(plan.seize - 1, true)).length, 1);
  const slack = Math.ceil(plan.seize * (PRICE_TOLERANCE / (1 - PRICE_TOLERANCE)));
  assert.deepEqual(liquidationProblems(take(plan.seize, false)), []);
  assert.deepEqual(liquidationProblems(take(plan.seize - slack, false)), []);
  assert.equal(liquidationProblems(take(plan.seize - slack - 1, false)).length, 1);
  assert.equal(liquidationProblems(take(plan.seize + 1, false)).length, 1); // the borrower never loses more than my own price implies
  // a lender priced 3% under the oracle's own (a bigger seizure) is refused; 3% over is accepted
  const at = (f: number) => liquidationPlan({ debtUsdc: debt, escrowTinybar: bal, price: crash * f, bufferBps: 300 }).seize;
  assert.equal(liquidationProblems(take(at(1 - PRICE_TOLERANCE), false)).length, 1);
  assert.deepEqual(liquidationProblems(take(at(1 + PRICE_TOLERANCE), false)), []);
});

test("HBAR that does not empty the escrow, shorts the borrower or reaches a stranger is refused", () => {
  const h = honest();
  const keep = { ...h, hbar: [{ acct: escrow, amount: -(bal - 1) }, { acct: keeper, amount: plan.seize }, { acct: borrower, amount: plan.toBorrower - 1 }] };
  assert.ok(liquidationProblems(keep).some((w) => w.startsWith("does not empty the escrow")));
  const stranger = { ...h, hbar: [{ acct: escrow, amount: -bal }, { acct: keeper, amount: plan.seize }, { acct: borrower, amount: plan.toBorrower - 5 }, { acct: "0.0.6666", amount: 5 }] };
  const w = liquidationProblems(stranger).join(";");
  assert.match(w, /borrower 0\.0\.2003 gets/);
  assert.match(w, /not the escrow, the keeper or the borrower/);
});
