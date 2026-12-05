// The guards an oracle and the borrower apply before anything is signed (src/checks.ts), and the seizure price (src/math.ts):
//   - a loan's ENS records are believed only where they match the lender agent's first HCS open message and the open transaction
//   - the code gate: no liquidation without a median breach at the oracle's own price, or a matured loan with lenders unpaid
//   - a live seizure is sized so that no signer refuses it, whichever way the prices differ
//   - the safety exit, as the guardian and as an oracle check it
import { test } from "node:test";
import assert from "node:assert/strict";
import { KeyList, PrivateKey } from "@hashgraph/sdk";
import { bindLoan, earlyMaturityProblem, openMemo, guardianExitProblems, keyContains, keyFingerprint, liquidationGateProblem, maturityVote, MIN_EXIT_LEAD_SECONDS, openMessage,
  openTxFromMirror, oracleExitProblems, repaidToLenders, scheduleFacts, type OpenTx, type ScheduleFacts } from "../src/checks.ts";
import { allocate, formatOwed, interestFor, LIVE_SEIZE_SLACK, liquidationPlan, liquidationProblems, PRICE_TOLERANCE, seizurePrice } from "../src/math.ts";
import { admitSnapshot } from "../src/market.ts";

// ---------------------------------------------------------------- an honest loan ----------------------------------------------
const escrow = "0.0.2001", borrower = "0.0.2003", keeper = "0.0.2002", usdc = "0.0.3000", topic = "0.0.4000";
const L1 = "0.0.1001", L2 = "0.0.1002";
const legs = [{ acct: L1, amount: 330_127 }, { acct: L2, amount: 220_085 }];
const terms = { ltv: 0.35, liqLtv: 0.45, aprPct: 12, termDays: 14 };
const principal = legs.reduce((s, l) => s + l.amount, 0);
const interest = interestFor(principal, terms.aprPct, terms.termDays);
const split = allocate(interest, legs.map((l) => l.amount));
const owed = legs.map((l, i) => ({ acct: l.acct, amount: l.amount + split[i] }));
const debt = owed.reduce((s, l) => s + l.amount, 0);
const openSec = 1_796_497_855, maturity = openSec + 5 + terms.termDays * 86_400;
const txId = "0.0.5000@1796497852.132041395";
const tx = (): OpenTx => ({ txId: "0.0.5000-1796497852-132041395", result: "SUCCESS", memo: openMemo(terms), consensus: `${openSec}.774706485`,
  hbar: [{ acct: "0.0.802", amount: 3_017_175 }, { acct: "0.0.5000", amount: -3_017_175 }, { acct: borrower, amount: -40e8 }, { acct: escrow, amount: 40e8 }],
  tokens: [...legs.map((l) => ({ token: usdc, acct: l.acct, amount: -l.amount })), { token: usdc, acct: borrower, amount: principal }] });
const msg = () => openMessage({ loan: "loan-1", escrow, exitSchedule: "0.0.6000", openTx: txId, usdcToken: usdc, debtUsdc: debt,
  owed: formatOwed(owed.map((o) => ({ lender: o.acct, amount: o.amount }))), terms, maturity,
  ens: { parent: "kc.eth", block: "123", lender: "lender.kc.eth", committee: ["oracle-a.kc.eth", "oracle-b.kc.eth", "oracle-c.kc.eth"], threshold: 2 } });
const ens = (): Record<string, string | null> => ({ "hedera.network": "testnet", "hedera.escrow": escrow, "hedera.exitSchedule": "0.0.6000",
  "terms.ltv": "0.35", "terms.liqLtv": "0.45", "terms.apr": "12", "terms.termDays": "14", "loan.debtUsdc": String(debt), "loan.borrower": borrower,
  "loan.maturity": String(maturity), "loan.usdcToken": usdc, "loan.owed": formatOwed(owed.map((o) => ({ lender: o.acct, amount: o.amount }))),
  "hcs.topic": topic, "hcs.sequence": "7" });
const bind = (o: { ens?: Record<string, string | null>; body?: any; seq?: number; atSec?: number | null; tx?: OpenTx | null; borrower?: string } = {}) =>
  bindLoan({ name: "loan-1.kc.eth", ens: o.ens ?? ens(), network: "testnet", lenderTopic: topic,
    open: { seq: o.seq ?? 7, atSec: o.atSec === undefined ? openSec + 2 : o.atSec, body: o.body ?? msg() }, tx: o.tx === undefined ? tx() : o.tx, borrower: o.borrower ?? borrower });
const problems = (r: ReturnType<typeof bind>) => (r.ok ? [] : r.problems).join("; ");

test("item 1: the honest loan binds, with every value taken from the open message", () => {
  const r = bind();
  assert.ok(r.ok, problems(r));
  if (!r.ok) return;
  assert.deepEqual({ debt: r.loan.debtUsdc, liq: r.loan.liqLtv, mat: r.loan.maturitySec, token: r.loan.usdcToken, owed: r.loan.owed, borrower: r.loan.borrower },
    { debt, liq: 0.45, mat: maturity, token: usdc, owed, borrower });
});

test("item 1: an ENS debt, token, owed, liqLtv or maturity rewritten after the open is refused", () => {
  const rewrite = (k: string, v: string, why: RegExp) => { const e = ens(); e[k] = v; const r = bind({ ens: e }); assert.equal(r.ok, false, k); assert.match(problems(r), why); };
  rewrite("loan.debtUsdc", String(debt * 50), /ENS loan\.debtUsdc is \d+, the open message says \d+/);
  rewrite("loan.usdcToken", "0.0.3999", /ENS loan\.usdcToken is 0\.0\.3999, the open message says 0\.0\.3000/);
  rewrite("loan.owed", `${L1}:${owed[0].amount * 50},${L2}:${owed[1].amount}`, /ENS loan\.owed is/);
  rewrite("loan.owed", `0.0.6666:${owed[0].amount},${L2}:${owed[1].amount}`, /ENS loan\.owed is/); // redirected to a stranger
  rewrite("terms.liqLtv", "0.05", /ENS terms\.liqLtv is 0\.05, the open message says 0\.45/);
  rewrite("loan.maturity", String(openSec + 10), /ENS loan\.maturity is/);
  rewrite("hedera.exitSchedule", "0.0.6001", /ENS hedera\.exitSchedule is 0\.0\.6001/);
  rewrite("loan.borrower", "0.0.6666", /ENS loan\.borrower is 0\.0\.6666, the escrow stakes to 0\.0\.2003/);
});

test("item 1: terms the lender agent changes in its own open message (and ENS) after the open are refused: the borrower signed the memo", () => {
  const lowered = { ...terms, ltv: 0.2, liqLtv: 0.3 }; // inside the bounds, but not what the borrower signed
  const r = bind({ body: { ...msg(), terms: lowered }, ens: { ...ens(), "terms.ltv": "0.2", "terms.liqLtv": "0.3" } });
  assert.equal(r.ok, false);
  assert.match(problems(r), /memo is "keyring-credit open terms 0\.35\/0\.45\/12\/14", not "keyring-credit open terms 0\.2\/0\.3\/12\/14": the borrower signed other terms/);
  assert.match(problems(bind({ tx: { ...tx(), memo: "keyring-credit open" } })), /memo is "keyring-credit open", not/, "an open without terms in its memo");
  assert.ok(Buffer.byteLength(openMemo({ ltv: 0.30000000000000004, liqLtv: 0.45000000000000007, aprPct: 12.345678901234567, termDays: 60 })) <= 100,
    "fits Hedera's 100-byte memo even with long floats");
});

test("item 1: the auditor's attack (rewrite debt, owed, token and liqLtv together, then post an honest round) is refused", () => {
  const e = ens();
  Object.assign(e, { "loan.debtUsdc": "999000000", "loan.owed": `${L1}:999000000`, "loan.usdcToken": "0.0.3999", "terms.liqLtv": "0.3" });
  const r = bind({ ens: e });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.problems.length >= 4, problems(r));
});

test("item 1: a second, later open message that agrees with the rewritten ENS is not believed (only the first one counts)", () => {
  // the lender agent posts a fresh "open" for the same escrow with liqLtv 0.3 and points hcs.sequence at it; the oracle reads
  // the FIRST open for the escrow (#7), so hcs.sequence and every rewritten value disagree with it
  const e = ens(); Object.assign(e, { "hcs.sequence": "31", "terms.liqLtv": "0.3" });
  const r = bind({ ens: e });
  assert.equal(r.ok, false);
  assert.match(problems(r), /ENS hcs\.sequence is 31, but the first open message for escrow 0\.0\.2001 is #7/);
  assert.match(problems(r), /ENS terms\.liqLtv is 0\.3/);
});

test("item 1: an open message posted long after the open, or on another topic, is refused", () => {
  assert.match(problems(bind({ atSec: openSec + 3600 })), /posted 3599 s after the open \(window 0\.\.900 s\)/);
  assert.match(problems(bind({ atSec: openSec - 10 })), /posted -11 s after the open/);
  assert.equal(bind({ atSec: null }).ok, true); // locally there is no consensus time on the audit copy
  const e = ens(); e["hcs.topic"] = "0.0.4999";
  assert.match(problems(bind({ ens: e })), /ENS hcs\.topic is 0\.0\.4999, but ENS names 0\.0\.4000 as the lender agent's topic/);
});

test("item 1: an open message that lies about the open transaction is refused (token, lenders, amounts, interest)", () => {
  const lie = (patch: Record<string, unknown>, why: RegExp) => {
    const body = { ...msg(), ...patch };
    const e = ens();
    if ("usdcToken" in patch) e["loan.usdcToken"] = String(patch.usdcToken);
    if ("owed" in patch) e["loan.owed"] = String(patch.owed);
    if ("debtUsdc" in patch) e["loan.debtUsdc"] = String(patch.debtUsdc);
    const r = bind({ body, ens: e });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.match(problems(r), why);
  };
  lie({ usdcToken: "0.0.3999" }, /the open moved tokens \[0\.0\.3000\], the open message says 0\.0\.3999/);
  lie({ owed: `0.0.6666:${owed[0].amount},${L2}:${owed[1].amount}` }, /owed lenders \[0\.0\.1002,0\.0\.6666\] are not the lenders who funded the open/);
  const big = [{ acct: L1, amount: owed[0].amount + 50_000 }, owed[1]];
  lie({ owed: formatOwed(big.map((o) => ({ lender: o.acct, amount: o.amount }))), debtUsdc: big[0].amount + big[1].amount }, /0\.0\.1001 is owed \d+, outside its principal 330127 \.\. principal \+ interest \d+/);
  lie({ debtUsdc: debt + 1 }, /owed legs add up to \d+, not debtUsdc \d+/);
  const r = bind({ body: { ...msg(), terms: { ...terms, liqLtv: 0.3 } }, ens: { ...ens(), "terms.liqLtv": "0.3" } });
  assert.match(problems(r), /liqLtv 0\.3 is less than 10 points above ltv 0\.35/);
  assert.match(problems(bind({ body: { ...msg(), terms: { ...terms, aprPct: 400 } }, ens: { ...ens(), "terms.apr": "400" } })), /outside the bounds/);
});

test("item 1: the open transaction must be the successful open of this escrow by this borrower", () => {
  assert.match(problems(bind({ tx: { ...tx(), result: "AMOUNT_EXCEEDS_ALLOWANCE" } })), /is AMOUNT_EXCEEDS_ALLOWANCE, not SUCCESS/);
  assert.match(problems(bind({ tx: { ...tx(), memo: "keyring-credit repay" } })), /memo is "keyring-credit repay"/);
  assert.match(problems(bind({ tx: null })), /not found on the ledger/);
  assert.match(problems(bind({ tx: { ...tx(), txId: "0.0.5000-1796497999-1" } })), /ledger answered with/);
  const otherBorrower = { ...ens(), "loan.borrower": "0.0.2009" };
  assert.match(problems(bind({ borrower: "0.0.2009", ens: otherBorrower })), /moved \d+ tinybar into escrow 0\.0\.2001 and 0 from the borrower 0\.0\.2009/);
  const noCollateral = { ...tx(), hbar: tx().hbar.filter((l) => l.acct !== escrow && l.acct !== borrower) };
  assert.match(problems(bind({ tx: noCollateral })), /moved 0 tinybar into escrow/);
});

test("item 1: maturity must be after the open and within the term; a short demo maturity is fine", () => {
  const at = (m: number) => bind({ body: { ...msg(), maturity: m }, ens: { ...ens(), "loan.maturity": String(m) } });
  assert.equal(at(openSec + 180).ok, true);
  assert.match(problems(at(openSec - 1)), /is not after the open/);
  assert.match(problems(at(openSec + terms.termDays * 86_400 + 3600)), /within its 14-day term/);
});

test("item 2: outside demo mode an oracle requires the full term, so the lender agent cannot make a healthy loan default early", () => {
  const short = bind({ body: { ...msg(), maturity: openSec + 180 }, ens: { ...ens(), "loan.maturity": String(openSec + 180) } });
  assert.ok(short.ok, problems(short)); // bindLoan alone accepts it (the demo loan 4)
  if (!short.ok) return;
  assert.match(earlyMaturityProblem(short.loan, false)!, /before the end of the 14-day term.*only in demo mode/);
  assert.equal(earlyMaturityProblem(short.loan, true), null);
  const honest = bind();
  assert.ok(honest.ok);
  if (honest.ok) assert.equal(earlyMaturityProblem(honest.loan, false), null);
  const skewed = bind({ body: { ...msg(), maturity: openSec + terms.termDays * 86_400 - 30 }, ens: { ...ens(), "loan.maturity": String(openSec + terms.termDays * 86_400 - 30) } });
  assert.ok(skewed.ok && earlyMaturityProblem(skewed.loan, false) === null, "a few seconds of clock skew is allowed");
});

test("item 1: an older open message without the loan fields, and a message too big for one HCS chunk, are refused", () => {
  const old = { type: "open", loan: "loan-1", escrow, exitSchedule: "0.0.6000", openTx: txId, ens: {} };
  assert.match(problems(bind({ body: old })), /lacks debtUsdc, owed, usdcToken, maturity/);
  assert.throws(() => openMessage({ ...msg(), owed: "x".repeat(900), terms, ens: {} } as any), /must fit one HCS chunk untrimmed/);
  assert.ok(Buffer.byteLength(JSON.stringify(msg())) < 1000);
});

test("item 1: a mirror-node transaction row parses into the facts the binding reads", () => {
  const row = { transaction_id: "0.0.11750344-1796497852-132041395", result: "SUCCESS", consensus_timestamp: "1796497855.774706485",
    memo_base64: Buffer.from("keyring-credit open").toString("base64"), scheduled: false,
    transfers: [{ account: "0.0.802", amount: 3017175, is_approval: false }, { account: "0.0.11750354", amount: -4000000000, is_approval: false }],
    token_transfers: [{ token_id: "0.0.11744219", account: "0.0.11750351", amount: -330127, is_approval: true }] };
  assert.deepEqual(openTxFromMirror(row), { txId: "0.0.11750344-1796497852-132041395", result: "SUCCESS", memo: "keyring-credit open", consensus: "1796497855.774706485",
    hbar: [{ acct: "0.0.802", amount: 3017175 }, { acct: "0.0.11750354", amount: -4000000000 }], tokens: [{ token: "0.0.11744219", acct: "0.0.11750351", amount: -330127 }] });
});

// ---------------------------------------------------------------- item 6 / item 2: the code gate, default, repayment ------------
const crash = 0.024, spot = 0.046, bal = 40e8;
const gate = (o: Partial<Parameters<typeof liquidationGateProblem>[0]> = {}) => liquidationGateProblem({ debtUsdc: debt, escrowTinybar: bal, price: spot,
  liqLtv: 0.45, nowSec: openSec + 60, maturitySec: maturity, repaidUsdc: 0, ...o });

test("item 6: a healthy loan before maturity is never liquidated, whatever the votes", () => {
  assert.match(gate()!, /code gate: LTV 0\.30\d at my price 0\.046 is under the liquidation line 0\.45/);
  assert.match(gate({ repaidUsdc: null })!, /code gate/);
});

test("item 6: a median breach at the oracle's own price passes the gate", () => {
  const breach = (debt * 100) / (bal * 0.45); // the price where LTV = liqLtv exactly
  assert.equal(gate({ price: breach }), null);
  assert.equal(gate({ price: crash }), null);
  assert.equal(gate({ price: crash, repaidUsdc: null }), null); // locally there is no mirror node: the breach alone decides
  assert.match(gate({ price: breach * 1.0001 })!, /under the liquidation line/);
});

test("item 6 / item 2: past maturity, the gate passes only with the lenders unpaid on the ledger", () => {
  assert.equal(gate({ nowSec: maturity }), null);
  assert.match(gate({ nowSec: maturity, repaidUsdc: null })!, /could not read the ledger/);
  assert.match(gate({ nowSec: maturity, repaidUsdc: 1 })!, /already paid the lenders 0\.000001 USDC since the open: a liquidation would pay them twice/);
  assert.match(gate({ price: crash, repaidUsdc: debt })!, /would pay them twice/); // repaid directly, then the price crashed: no
});

test("item 2: a matured, unpaid loan is a default: the oracle votes liquidate by rule; before maturity the model decides", () => {
  assert.equal(maturityVote({ nowSec: maturity - 1, maturitySec: maturity, repaidUsdc: 0, debtUsdc: debt }), null);
  assert.equal(maturityVote({ nowSec: maturity, maturitySec: maturity, repaidUsdc: 0, debtUsdc: debt })!.vote, "liquidate");
  assert.match(maturityVote({ nowSec: maturity, maturitySec: maturity, repaidUsdc: 0, debtUsdc: debt })!.reason, /^DEFAULT: matured at .* liquidate by rule$/);
  assert.equal(maturityVote({ nowSec: maturity + 9, maturitySec: maturity, repaidUsdc: 5, debtUsdc: debt })!.vote, "hold");
  assert.equal(maturityVote({ nowSec: maturity + 9, maturitySec: maturity, repaidUsdc: null, debtUsdc: debt })!.vote, "hold");
});

test("item 2: repayment is what the borrower itself paid the loan's lenders, read from the ledger", () => {
  const row = (result: string, ...tt: [string, string, number][]) => ({ result, token_transfers: tt.map(([token_id, account, amount]) => ({ token_id, account, amount })) });
  const opts = { borrower, token: usdc, owed };
  assert.equal(repaidToLenders([], opts), 0);
  // the open itself (borrower receives), a liquidation (the keeper pays), a failed payment, another token, a payment to a stranger
  assert.equal(repaidToLenders([
    row("SUCCESS", [usdc, L1, -330_127], [usdc, borrower, 330_127]),
    row("SUCCESS", [usdc, keeper, -debt], [usdc, L1, owed[0].amount], [usdc, L2, owed[1].amount]),
    row("INSUFFICIENT_TOKEN_BALANCE", [usdc, borrower, -debt], [usdc, L1, owed[0].amount], [usdc, L2, owed[1].amount]),
    row("SUCCESS", ["0.0.3999", borrower, -5], ["0.0.3999", L1, 5]),
    row("SUCCESS", [usdc, borrower, -7], [usdc, "0.0.6666", 7]),
  ], opts), 0);
  assert.equal(repaidToLenders([row("SUCCESS", [usdc, borrower, -debt], [usdc, L1, owed[0].amount], [usdc, L2, owed[1].amount])], opts), debt); // loan 3's direct pay
  assert.equal(repaidToLenders([row("SUCCESS", [usdc, borrower, -100], [usdc, L2, 100])], opts), 100);
});

// ---------------------------------------------------------------- item 9: the seizure price ------------------------------------
const plan = (price: number) => liquidationPlan({ debtUsdc: debt, escrowTinybar: bal, price, bufferBps: 300 });
const check = (oraclePrice: number, lenderPrice: number, slackFraction?: number) => {
  const k = plan(lenderPrice).seize;
  return liquidationProblems({ hbar: [{ acct: escrow, amount: -bal }, { acct: keeper, amount: k }, { acct: borrower, amount: bal - k }],
    tokens: [{ token: usdc, transfers: [{ acct: keeper, amount: -debt }, ...owed], nfts: 0 }], escrow, escrowBal: bal, keeper, borrower,
    seize: plan(oraclePrice).seize, exact: false, usdcToken: usdc, owed, debtUsdc: debt, slackFraction });
};
const ballots = (pa: number, pb: number) => [{ label: "oracle-a", vote: "liquidate", price: pa }, { label: "oracle-b", vote: "liquidate", price: pb }];

test("item 9: medians 1% apart, either way round: the seizure priced at the highest signer price is accepted by both", () => {
  for (const [pa, pb] of [[crash, crash * 1.01], [crash * 1.01, crash]]) {
    for (const lender of [crash * 0.995, crash * 1.005, crash * 1.02]) { // the lender's own median below, between, above both
      const p = seizurePrice(ballots(pa, pb), ["oracle-a", "oracle-b"])!;
      assert.equal(p, Math.max(pa, pb));
      assert.deepEqual(check(pa, p, LIVE_SEIZE_SLACK), [], `a at ${pa}, priced at ${p} (lender ${lender})`);
      assert.deepEqual(check(pb, p, LIVE_SEIZE_SLACK), [], `b at ${pb}, priced at ${p} (lender ${lender})`);
      // sizing at the lender's own median instead was the inversion bug: one of the two refuses when the lender's is the lowest
      if (lender < Math.min(pa, pb)) assert.ok(check(Math.max(pa, pb), lender, LIVE_SEIZE_SLACK).length === 1);
    }
  }
});

test("item 9: at the edge of what the admission check lets in (two oracles ~6% apart) both still accept, and never more than their own plan", () => {
  const m = crash, lo = m / (1 + PRICE_TOLERANCE) * (1 + 1e-12), hi = m / (1 - PRICE_TOLERANCE) * (1 - 1e-12);
  const snap = { kind: "live", venues: { a: m, b: m, c: m } };
  assert.ok(admitSnapshot(snap, { demo: false, ownMedian: lo }).ok && admitSnapshot(snap, { demo: false, ownMedian: hi }).ok);
  const p = seizurePrice(ballots(lo, hi), ["oracle-a", "oracle-b"])!;
  assert.deepEqual(check(lo, p, LIVE_SEIZE_SLACK), []);
  assert.deepEqual(check(hi, p, LIVE_SEIZE_SLACK), []);
  assert.equal(check(lo, p).length, 1); // the old 3% slack alone refused this
  assert.equal(check(hi, hi * 0.999, LIVE_SEIZE_SLACK).length, 1); // a seizure above the oracle's own plan is still refused
  assert.equal(check(lo, hi * 1.001, LIVE_SEIZE_SLACK).length, 1); // and one priced past the widest admitted spread
});

test("item 9: no seizure price unless every signer published one; non-signers and hold votes do not count", () => {
  assert.equal(seizurePrice([{ label: "oracle-a", vote: "liquidate", price: crash }, { label: "oracle-b", vote: "liquidate" }], ["oracle-a", "oracle-b"]), null);
  assert.equal(seizurePrice([{ label: "oracle-a", vote: "liquidate", price: "0.03" }], ["oracle-a"]), null);
  assert.equal(seizurePrice([], []), null);
  const bs = [...ballots(crash, crash * 1.01), { label: "oracle-c", vote: "hold", price: crash * 2 }];
  assert.equal(seizurePrice(bs, ["oracle-a", "oracle-b"]), crash * 1.01);
  assert.equal(seizurePrice(bs, ["oracle-a", "oracle-c"]), null);
});

// ---------------------------------------------------------------- item 16: the safety exit --------------------------------------
const now = 1_800_000_000, amount = 39.95e8, expirySec = now + 300;
const exit = (o: Partial<ScheduleFacts> = {}): ScheduleFacts => ({ adminKey: false, waitForExpiry: true, executed: false, deleted: false, payer: escrow,
  expirySec, hbar: [{ acct: escrow, amount: -amount }, { acct: borrower, amount }], tokenLegs: 0, ...o });
const g = (s: ScheduleFacts, o: Partial<Parameters<typeof guardianExitProblems>[1]> = {}) =>
  guardianExitProblems(s, { escrow, borrower, amount, expirySec, nowSec: now, ...o }).join("; ");
const orc = (s: ScheduleFacts, o: Partial<Parameters<typeof oracleExitProblems>[1]> = {}) =>
  oracleExitProblems(s, { escrow, borrower, keyInEscrow: true, nowSec: now, scheduleId: "0.0.6000", pinnedExit: null, ...o }).join("; ");

test("item 16: the honest exit passes the guardian and the oracle", () => {
  assert.equal(g(exit()), "");
  assert.equal(orc(exit()), "");
  assert.equal(orc(exit(), { pinnedExit: "0.0.6000" }), "");
});

test("item 16: wrong payer", () => {
  assert.match(g(exit({ payer: borrower })), /exit is not paid by the escrow/);
  assert.match(orc(exit({ payer: "0.0.5000" })), /exit is not paid by the escrow/);
});

test("item 16: an admin key (deletable) or no wait for expiry (runs early)", () => {
  assert.match(g(exit({ adminKey: true })), /exit has an admin key \(could be deleted\)/);
  assert.match(orc(exit({ adminKey: true })), /exit has an admin key/);
  assert.match(g(exit({ waitForExpiry: false })), /does not wait for expiry/);
  assert.match(orc(exit({ waitForExpiry: false })), /does not wait for expiry/);
});

test("item 16: an extra leg (HBAR to a third account, or any token)", () => {
  const extra = exit({ hbar: [{ acct: escrow, amount: -amount }, { acct: borrower, amount: amount - 5 }, { acct: "0.0.6666", amount: 5 }] });
  assert.match(g(extra), /exit moves 2001:-3995000000 2003:3994999995 6666:5, expected 2001:-3995000000 2003:3995000000/);
  assert.match(orc(extra), /exit moves more than escrow HBAR to one account/);
  assert.match(g(exit({ tokenLegs: 1 })), /exit moves/);
  assert.match(orc(exit({ tokenLegs: 1 })), /more than escrow HBAR/);
});

test("item 16: a wrong receiver", () => {
  const stranger = exit({ hbar: [{ acct: escrow, amount: -amount }, { acct: "0.0.6666", amount }] });
  assert.match(g(stranger), /expected/);
  assert.match(orc(stranger), /exit pays 0\.0\.6666, the escrow stakes to 0\.0\.2003/);
  assert.match(orc(exit(), { borrower: undefined }), /the escrow stakes to undefined/);
  assert.match(g(exit({ hbar: [{ acct: escrow, amount: -amount }, { acct: borrower, amount: amount - 1 }] })), /expected/); // short-paid
});

test("item 16: my key not in the escrow", () => {
  assert.match(orc(exit(), { keyInEscrow: false }), /my key is not in this escrow's key/);
});

test("item 16: early expiry (an exit due in seconds would fire against an empty escrow), and too far out", () => {
  assert.match(g(exit({ expirySec: now + 30 }), { expirySec: now + 30 }), /exit is due too soon/);
  assert.match(g(exit({ expirySec: now + 301 })), /exit expiry differs/);
  assert.match(orc(exit({ expirySec: now + 5 })), /exit is due in 5 s \(minimum 60 s\)/);
  assert.equal(orc(exit({ expirySec: now + MIN_EXIT_LEAD_SECONDS })), "");
  assert.match(orc(exit({ expirySec: now + 62 * 86_400 + 1 })), /exit is too far out/);
});

test("item 16: once the escrow has an exit, no second one is signed", () => {
  assert.match(orc(exit(), { scheduleId: "0.0.6001", pinnedExit: "0.0.6000" }), /this escrow's exit is 0\.0\.6000, not 0\.0\.6001: I sign one exit per escrow/);
});

test("item 16: an executed or deleted exit is reported by the guardian; a deleted one is refused by the oracle", () => {
  assert.match(g(exit({ executed: true })), /already executed or deleted/);
  assert.match(orc(exit({ deleted: true })), /exit deleted/);
});

test("item 16: the escrow key check finds an oracle inside the committee KeyList, and fingerprints compare whole keys", () => {
  const [b, l, a, o2, o3, x] = Array.from({ length: 6 }, () => PrivateKey.generateED25519().publicKey);
  const key = new KeyList([b, l, new KeyList([a, o2, o3], 2)], 2);
  assert.ok(keyContains(key, a.toStringRaw()));
  assert.ok(keyContains(key, l.toStringRaw()));
  assert.equal(keyContains(key, x.toStringRaw()), false);
  assert.equal(keyContains(null, a.toStringRaw()), false);
  assert.equal(keyFingerprint(key), keyFingerprint(new KeyList([b, l, new KeyList([a, o2, o3], 2)], 2)));
  assert.notEqual(keyFingerprint(key), keyFingerprint(new KeyList([b, l, new KeyList([a, o2, x], 2)], 2)));
  assert.notEqual(keyFingerprint(key), keyFingerprint(new KeyList([b, l, new KeyList([a, o2, o3], 1)], 2)));
});

test("item 16: ScheduleInfo from the network maps to the facts the checks read", () => {
  const info: any = { adminKey: null, waitForExpiry: true, executed: null, deleted: null, payerAccountId: { toString: () => escrow },
    expirationTime: { seconds: { toNumber: () => expirySec } },
    schedulableTransactionBody: { cryptoTransfer: { transfers: { accountAmounts: [{ accountID: { accountNum: 2001 }, amount: -amount }, { accountID: { accountNum: 2003 }, amount }] } } } };
  assert.deepEqual(scheduleFacts(info), exit());
});
