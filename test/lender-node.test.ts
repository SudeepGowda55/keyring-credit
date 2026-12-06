// What the long-running lender agent (src/agents/lender-node.ts) decides, without a network: which ENS names are its loans,
// which committee a loan belongs to, when watch votes trigger a round, when a loan is near its line or in default, when a
// round may become a liquidation, and the price a seizure is sized at so every signer's own check accepts it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { afterRound, decideLoan, DEFAULTS, foreignSecrets, isSecretEnv, liquidationLegs, LOAN_KEYS, loanFromRecords, nearLine, openFromMessage, seizePrice, watchTrigger,
  type LoanInput, type WatchMsg } from "../src/agents/lender-policy.ts";
import { allocate, formatOwed, interestFor, LIVE_SEIZE_SLACK, liquidationPlan, liquidationProblems, PRICE_TOLERANCE } from "../src/math.ts";
import { bindLoan, liquidationLegsProblems, openMemo, openMessage, repaymentFrom, unpaid } from "../src/checks.ts";

const TOPIC = "0.0.11750358";
const recs = {
  "hedera.network": "testnet", "hedera.escrow": "0.0.900", "hedera.exitSchedule": "0.0.901", "terms.liqLtv": "0.6", "loan.debtUsdc": "500000",
  "loan.borrower": "0.0.800", "loan.maturity": "1800000000", "loan.usdcToken": "0.0.700", "loan.owed": "0.0.501:300000,0.0.502:200000",
  "hcs.topic": TOPIC, "hcs.sequence": "3",
};
const opts = { network: "testnet", myTopic: TOPIC };

test("a loan-N name is this node's loan only if it was recorded on this lender agent's topic and network, with complete records", () => {
  const ok = loanFromRecords("loan-13.keyring-credit.eth", recs, opts);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.loan.owed, [{ acct: "0.0.501", amount: 300000 }, { acct: "0.0.502", amount: 200000 }]);
  const bad = (patch: Record<string, string | null>, why: RegExp) => {
    const r = loanFromRecords("loan-1.keyring-credit.eth", { ...recs, ...patch }, opts);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.why, why);
  };
  bad({ "hcs.topic": "0.0.11744300" }, /an earlier run's loan/);
  bad({ "hedera.network": "mainnet" }, /not testnet/);
  bad({ "hedera.escrow": null }, /no hedera.escrow/);
  bad({ "loan.owed": "0.0.501:300000,0.0.502:100000" }, /do not add up/);
  bad({ "loan.owed": "garbage" }, /malformed/);
  bad({ "terms.liqLtv": "1.2" }, /liqLtv/);
  bad({ "loan.debtUsdc": "0.5" }, /debtUsdc/);
  bad({ "loan.maturity": null }, /maturity/);
});

test("the loan's committee comes from the HCS open message, which must name the same escrow and exit as ENS", () => {
  const body = { type: "open", loan: "loan-1", escrow: "0.0.900", exitSchedule: "0.0.901",
    ens: { block: "12277675", committee: ["oracle-a.k.eth", "oracle-b.k.eth", "oracle-c.k.eth"], threshold: 2 } };
  const o = openFromMessage(body, { escrow: "0.0.900", exitSchedule: "0.0.901" });
  assert.equal(o.ok, true);
  if (o.ok) assert.deepEqual([o.open.committee.length, o.open.threshold, o.open.ensBlock, o.open.label], [3, 2, "12277675", "loan-1"]);
  assert.equal(openFromMessage({ ...body, escrow: "0.0.999" }, { escrow: "0.0.900", exitSchedule: "0.0.901" }).ok, false);
  assert.equal(openFromMessage({ ...body, exitSchedule: "0.0.999" }, { escrow: "0.0.900", exitSchedule: "0.0.901" }).ok, false);
  assert.equal(openFromMessage({ ...body, type: "terms" }, { escrow: "0.0.900", exitSchedule: null }).ok, false);
  assert.equal(openFromMessage({ ...body, ens: { committee: ["a"], threshold: 2 } }, { escrow: "0.0.900", exitSchedule: null }).ok, false);
});

const now = 1_800_000_000;
const w = (member: string, vote: string, at: number, loan = "loan-13.k.eth"): WatchMsg => ({ member, at, body: { type: "watch", round: `watch-${at}`, loan, vote } });
const trig = (msgs: WatchMsg[], sinceSec = 0) => watchTrigger(msgs, { loan: "loan-13.k.eth", members: ["oracle-a", "oracle-b", "oracle-d"], threshold: 2,
  nowSec: now, windowSec: 1200, sinceSec });

test("two committee members' latest watch votes to liquidate the same loan fire a round; their round names need not match", () => {
  const r = trig([w("oracle-a", "liquidate", now - 100), w("oracle-b", "liquidate", now - 30), w("oracle-d", "hold", now - 20)]);
  assert.deepEqual(r, { fire: true, liquidate: ["oracle-a", "oracle-b"], seen: ["oracle-a", "oracle-b", "oracle-d"] });
});

test("watch votes do not fire: one member only, a later hold, another loan, a non-member, too old, or already answered", () => {
  assert.equal(trig([w("oracle-a", "liquidate", now - 10)]).fire, false);
  assert.equal(trig([w("oracle-a", "liquidate", now - 100), w("oracle-a", "liquidate", now - 50)]).fire, false, "one member twice is one member");
  assert.equal(trig([w("oracle-a", "liquidate", now - 100), w("oracle-b", "liquidate", now - 90), w("oracle-b", "hold", now - 10)]).fire, false, "a later hold cancels");
  assert.equal(trig([w("oracle-a", "liquidate", now - 10), w("oracle-b", "liquidate", now - 10, "loan-14.k.eth")]).fire, false);
  assert.equal(trig([w("oracle-a", "liquidate", now - 10), w("oracle-c", "liquidate", now - 10)]).fire, false, "oracle-c is not on this loan's committee");
  assert.equal(trig([w("oracle-a", "liquidate", now - 10), w("oracle-b", "liquidate", now - 1300)]).fire, false, "outside the 20-minute window");
  assert.equal(trig([w("oracle-a", "liquidate", now - 100), w("oracle-b", "liquidate", now - 90)], now - 60).fire, false, "answered at now-60");
  assert.equal(trig([{ member: "oracle-a", at: now - 5, body: { type: "vote", loan: "loan-13.k.eth", vote: "liquidate" } }, w("oracle-b", "liquidate", now - 5)]).fire, false,
    "a round vote is not a watch vote");
});

// a 0.5 USDC loan from two lenders; repaid(x, y): x and y micro-USDC paid to them, tagged to this loan
const OWED = [{ acct: "0.0.1001", amount: 300_000 }, { acct: "0.0.1002", amount: 200_000 }];
const repaid = (x: number, y: number) => repaymentFrom([{ acct: OWED[0].acct, amount: x }, { acct: OWED[1].acct, amount: y }], OWED);
const base: LoanInput = { open: true, ltv: 0.3, liqLtv: 0.6, nowSec: now, maturitySec: now + 86_400, debtUsdc: 500_000, repayment: unpaid(OWED),
  watch: { fire: false, liquidate: [] }, lastRoundSec: 0, pendingSchedule: false, exitExpirySec: now + 2 * 86_400, keeperShortBy: 0 };

test("healthy loan: nothing to do, and the reason names the LTV and the line", () => {
  const d = decideLoan(base);
  assert.equal(d.act, "none");
  assert.match(d.why, /LTV 0\.300 vs line 0\.6, not within 10% of it: healthy/);
});

test("near the line: a round once the median LTV is within the margin of the liquidation LTV, not before", () => {
  assert.equal(nearLine(0.54, 0.6, 0.1), true);
  assert.equal(nearLine(0.539, 0.6, 0.1), false);
  assert.deepEqual(decideLoan({ ...base, ltv: 0.55 }).trigger, "near-line");
  assert.equal(decideLoan({ ...base, ltv: 0.55 }).act, "round");
  assert.equal(decideLoan({ ...base, ltv: 0.53 }).act, "none");
  assert.equal(decideLoan({ ...base, ltv: null }).act, "none", "no price, no round");
});

test("watch trigger opens a round even on a healthy-looking LTV (the oracles' own data may differ from mine)", () => {
  const d = decideLoan({ ...base, watch: { fire: true, liquidate: ["oracle-a", "oracle-b"] } });
  assert.deepEqual([d.act, d.trigger], ["round", "watch"]);
  assert.match(d.why, /oracle-a \+ oracle-b/);
});

test("maturity default (the oracles' own rule, src/checks.ts maturityVote): matured and not paid in full opens a round; paid in full, or an unreadable ledger, does not", () => {
  const past = { ...base, maturitySec: now - 600 };
  assert.deepEqual([decideLoan(past).act, decideLoan(past).trigger], ["round", "maturity"]);
  assert.match(decideLoan(past).why, /DEFAULT: matured/);
  assert.equal(decideLoan({ ...past, repayment: repaid(300_000, 200_000) }).act, "none", "repaid in full (directly to the lenders, tagged): wait for the exit");
  assert.match(decideLoan({ ...past, repayment: repaid(300_000, 200_000) }).why, /not a default/);
  assert.equal(decideLoan({ ...past, repayment: repaid(400_000, 200_000) }).act, "none", "over-repaid");
  // dust or partial repayment no longer blocks the default: the round opens, and only the unpaid rest is liquidated
  assert.deepEqual([decideLoan({ ...past, repayment: repaid(1, 0) }).act, decideLoan({ ...past, repayment: repaid(1, 0) }).trigger], ["round", "maturity"]);
  assert.match(decideLoan({ ...past, repayment: repaid(300_000, 0) }).why, /repaid only 0\.3 of 0\.5 USDC .* liquidate the unpaid 0\.2 USDC by rule/);
  assert.equal(decideLoan({ ...past, repayment: repaid(500_000, 0) }).act, "round", "overpaying one lender does not pay the other");
  assert.equal(decideLoan({ ...past, repayment: null }).act, "none");
  assert.match(decideLoan({ ...past, repayment: null }).why, /fail closed/);
  assert.equal(decideLoan({ ...past, exitExpirySec: now + 60 }).act, "none", "the exit is about to return the collateral: it wins");
});

test("no round when the loan is closed, a schedule is pending, the exit is about due, in cooldown, or the keeper cannot pay", () => {
  const hot = { ...base, ltv: 0.59 };
  assert.equal(decideLoan({ ...hot, open: false }).act, "none");
  assert.equal(decideLoan({ ...hot, pendingSchedule: true }).act, "none");
  assert.match(decideLoan({ ...hot, exitExpirySec: now + 300 }).why, /exit is due in 300 s/);
  assert.equal(decideLoan({ ...hot, exitExpirySec: now + DEFAULTS.exitLeadSeconds + 1 }).act, "round");
  const cool = decideLoan({ ...hot, lastRoundSec: now - 10 * 60 });
  assert.deepEqual([cool.act, cool.trigger], ["none", "near-line"]);
  assert.match(cool.why, /cooldown 30 min/);
  assert.equal(decideLoan({ ...hot, lastRoundSec: now - 31 * 60 }).act, "round");
  assert.match(decideLoan({ ...hot, keeperShortBy: 5 }).why, /keeper's USDC float is 5 micro-USDC short/);
});

test("after a round: liquidate only on the committee's liquidate decision with enough signers AND the code gate", () => {
  // debt 0.5 USDC against 20 HBAR: at $0.04 the LTV is 0.625 (past a 0.6 line), at $0.05 it is 0.5
  const r = { decision: "liquidate", signers: ["oracle-a", "oracle-b"], threshold: 2, debtUsdc: 500_000, escrowTinybar: 20e8, price: 0.04, liqLtv: 0.6,
    nowSec: now, maturitySec: now + 3600, repayment: unpaid(OWED) };
  assert.equal(afterRound(r).liquidate, true);
  assert.equal(afterRound({ ...r, decision: "hold" }).liquidate, false);
  assert.equal(afterRound({ ...r, signers: ["oracle-a"] }).liquidate, false);
  const gate = afterRound({ ...r, price: 0.05 });
  assert.equal(gate.liquidate, false);
  assert.match(gate.why, /code gate refuses: code gate: LTV 0\.500/);
  assert.equal(afterRound({ ...r, price: 0.05, maturitySec: now - 1 }).liquidate, true, "matured and unpaid passes the gate on a healthy LTV");
  assert.equal(afterRound({ ...r, price: 0.05, maturitySec: now - 1, repayment: null }).liquidate, false, "matured, ledger unreadable: no");
  assert.equal(afterRound({ ...r, repayment: null }).liquidate, true, "a breach with the ledger unreadable: yes (full owed legs)");
  assert.match(afterRound({ ...r, repayment: repaid(300_000, 200_000) }).why, /pay them twice/);
  assert.equal(afterRound({ ...r, repayment: repaid(1, 0) }).liquidate, true, "dust + crash: liquidate");
  assert.equal(afterRound({ ...r, price: 0.05, maturitySec: now - 1, repayment: repaid(300_000, 0) }).liquidate, true, "partial + matured: liquidate the rest");
});

test("a liquidation pays each lender its unpaid rest, and the oracles accept those legs", () => {
  assert.deepEqual(liquidationLegs(OWED, unpaid(OWED)), { legs: OWED, debtUsdc: 500_000 });
  assert.deepEqual(liquidationLegs(OWED, null), { legs: OWED, debtUsdc: 500_000 }, "ledger unreadable: the full owed legs");
  assert.deepEqual(liquidationLegs(OWED, repaid(1, 0)), { legs: [{ acct: "0.0.1001", amount: 299_999 }, OWED[1]], debtUsdc: 499_999 });
  assert.deepEqual(liquidationLegs(OWED, repaid(300_000, 50_000)), { legs: [{ acct: "0.0.1002", amount: 150_000 }], debtUsdc: 150_000 });
  // both sides read the ledger up to the schedule's consensus time, so the lender agent's legs are exactly the oracle's rest
  const lender = liquidationLegs(OWED, repaid(300_000, 50_000)).legs;
  assert.deepEqual(liquidationLegsProblems(lender, { owed: OWED, remaining: repaid(300_000, 50_000).remaining }), []);
  // a payment the lender agent did not count (larger legs) or counted twice (smaller legs): refused either way (r3 item 9)
  assert.equal(liquidationLegsProblems(lender, { owed: OWED, remaining: repaid(300_000, 60_000).remaining }).length, 1);
  assert.equal(liquidationLegsProblems(liquidationLegs(OWED, repaid(300_000, 60_000)).legs, { owed: OWED, remaining: repaid(300_000, 50_000).remaining }).length, 1);
});

// The seizure the lender agent schedules must pass every signer's own liquidationProblems check, priced at that signer's own median.
function accepted(lenderPrice: number, oraclePrice: number, slackFraction?: number) {
  const debtUsdc = 1_050_000, escrowBal = 40e8, keeper = "0.0.10", borrower = "0.0.800", escrow = "0.0.900";
  const k = liquidationPlan({ debtUsdc, escrowTinybar: escrowBal, price: lenderPrice, bufferBps: 300 }).seize;
  const mine = liquidationPlan({ debtUsdc, escrowTinybar: escrowBal, price: oraclePrice, bufferBps: 300 }).seize;
  const owed = [{ acct: "0.0.501", amount: 630_000 }, { acct: "0.0.502", amount: 420_000 }];
  return liquidationProblems({ hbar: [{ acct: escrow, amount: -escrowBal }, { acct: keeper, amount: k }, { acct: borrower, amount: escrowBal - k }],
    tokens: [{ token: "0.0.700", transfers: [{ acct: keeper, amount: -debtUsdc }, ...owed], nfts: 0 }], escrow, escrowBal, keeper, borrower, seize: mine,
    exact: false, usdcToken: "0.0.700", owed, debtUsdc, slackFraction });
}

test("seizure price: sized at the lender's own plain median, a signer whose median is 1% HIGHER refuses it (the review's item 9)", () => {
  assert.notDeepEqual(accepted(0.045, 0.045 * 1.01), [], "the signer's own plan seizes less than the lender's");
  assert.deepEqual(accepted(0.045, 0.045 * 0.99), [], "a signer 1% lower accepts it");
});

test("seizure price: own median x (1 + tolerance/2) is accepted by signers 1% above and 1% below the lender's median", () => {
  const m = 0.045, sp = seizePrice(m, [{ label: "oracle-a", vote: "liquidate" }, { label: "oracle-b", vote: "liquidate" }], ["oracle-a", "oracle-b"]), p = sp.price;
  assert.match(sp.basis, /signers published no price/);
  assert.equal(p, m * (1 + PRICE_TOLERANCE / 2));
  for (const o of [m * 0.99, m, m * 1.01, m * 0.985, m * 1.0149]) assert.deepEqual(accepted(p, o), [], `oracle at ${o}`);
  assert.notDeepEqual(accepted(p, m * 1.02), [], "a signer 2% above sees a seizure larger than its own plan");
});

test("seizure price: when every signer published its price (math.ts seizurePrice), size at the highest; signers up to ~6% lower accept with LIVE_SEIZE_SLACK", () => {
  const ballots = [{ label: "oracle-a", vote: "liquidate", price: 0.0452 }, { label: "oracle-b", vote: "liquidate", price: 0.0447 }, { label: "oracle-d", vote: "hold", price: 0.06 }];
  const sp = seizePrice(0.045, ballots, ["oracle-a", "oracle-b"]);
  assert.deepEqual(sp, { price: 0.0452, basis: "highest signer price" }, "a non-signer's price is not used");
  for (const o of [0.0452, 0.0447, 0.0452 * 0.95]) assert.deepEqual(accepted(sp.price, o, LIVE_SEIZE_SLACK), [], `oracle at ${o}`);
  assert.match(seizePrice(0.045, [ballots[0], { label: "oracle-b", vote: "liquidate" }], ["oracle-a", "oracle-b"]).basis, /no price/, "one signer without a price: fall back");
});

test("the node refuses to run next to any signing key but its own and the keeper's", () => {
  const isSecret = isSecretEnv; // the predicate src/coordinator.ts strips agent envs with
  assert.deepEqual(foreignSecrets({ OPERATOR_KEY: "x", KEEPER_KEY: "y", ENS_PARENT: "k.eth", USDC_TOKEN_ID: "0.0.7" }, ["OPERATOR_KEY", "KEEPER_KEY"], isSecret), []);
  assert.deepEqual(foreignSecrets({ OPERATOR_KEY: "x", KEEPER_KEY: "y", ENS_PK: "z", OPENAI_API_KEY: "w", EMPTY_KEY: "", WALLET_MNEMONIC: "m", GITHUB_TOKEN: "t" },
    ["OPERATOR_KEY", "KEEPER_KEY"], isSecret), ["ENS_PK", "GITHUB_TOKEN", "OPENAI_API_KEY", "WALLET_MNEMONIC"]);
});

test("a new-format loan, read with exactly the node's LOAN_KEYS, binds as the oracles bind it (ENS = open message = open transaction)", () => {
  const terms = { ltv: 0.4, liqLtv: 0.6, aprPct: 10, termDays: 30 }, borrower = "0.0.800", escrow = "0.0.900", token = "0.0.700";
  const funded = [{ lender: "0.0.501", amount: 300_000 }, { lender: "0.0.502", amount: 200_000 }];
  const interest = interestFor(500_000, terms.aprPct, terms.termDays), split = allocate(interest, funded.map((f) => f.amount));
  const owed = formatOwed(funded.map((f, i) => ({ lender: f.lender, amount: f.amount + split[i] }))), debt = 500_000 + interest;
  const openSec = 1_800_000_000, maturity = openSec + terms.termDays * 86_400 + 5;
  const body = openMessage({ loan: "loan-4", escrow, exitSchedule: "0.0.901", openTx: "0.0.10@1799999999.000000001", usdcToken: token, debtUsdc: debt, owed, terms,
    maturity, ens: { parent: "k.eth", block: "1", lender: "lender.k.eth", committee: ["oracle-a.k.eth", "oracle-b.k.eth", "oracle-d.k.eth"], threshold: 2 } });
  const tx = { txId: "0.0.10-1799999999-000000001", result: "SUCCESS", memo: openMemo(terms), consensus: `${openSec}.000000002`,
    hbar: [{ acct: borrower, amount: -40e8 }, { acct: escrow, amount: 40e8 }],
    tokens: [{ token, acct: "0.0.501", amount: -300_000 }, { token, acct: "0.0.502", amount: -200_000 }, { token, acct: borrower, amount: 500_000 }] };
  const all: Record<string, string> = { "hedera.network": "testnet", "hedera.escrow": escrow, "hedera.exitSchedule": "0.0.901", "terms.ltv": "0.4", "terms.liqLtv": "0.6",
    "terms.apr": "10", "terms.termDays": "30", "loan.debtUsdc": String(debt), "loan.borrower": borrower, "loan.maturity": String(maturity), "loan.usdcToken": token,
    "loan.owed": owed, "hcs.topic": TOPIC, "hcs.sequence": "7", "unread.extra": "x" };
  const recs = Object.fromEntries(LOAN_KEYS.map((k) => [k, all[k] ?? null]));
  const l = loanFromRecords("loan-4.k.eth", recs, opts);
  assert.equal(l.ok, true);
  assert.equal(openFromMessage(body, { escrow, exitSchedule: "0.0.901" }).ok, true);
  const bind = (r: Record<string, string | null>) => bindLoan({ name: "loan-4.k.eth", ens: r, network: "testnet", lenderTopic: TOPIC,
    open: { seq: 7, atSec: openSec + 20, body }, tx, borrower });
  const b = bind(recs);
  assert.deepEqual(b.ok ? [] : b.problems, []);
  const short = bind({ ...recs, "terms.apr": null });
  assert.equal(short.ok, false, "without terms.apr (missing from the node's old key list) the loan would never bind");
});

test("only a definite answer marks a name as another run's loan; an unread record is retried", () => {
  const r = loanFromRecords("loan-2.k.eth", { ...recs, "hcs.topic": "0.0.1" }, opts);
  assert.equal(!r.ok && r.foreign, true);
  const u = loanFromRecords("loan-2.k.eth", { ...recs, "hcs.topic": null }, opts);
  assert.equal(!u.ok && !u.foreign, true);
  const d = loanFromRecords("loan-2.k.eth", { ...recs, "loan.owed": null }, opts);
  assert.equal(!d.ok && !d.foreign, true);
});

test("r3 item 3: after a liquidation: ran, nothing pending; announced but unsigned, pending 30 min; stale (never announced), nothing pending and retried at once", async () => {
  const { afterLiquidation } = await import("../src/agents/lender-policy.ts");
  assert.deepEqual(afterLiquidation({ executedAt: "1796522460.063051105", stale: null, scheduleId: "0.0.9", nowSec: 100 }), { pending: null, retryNow: false });
  assert.deepEqual(afterLiquidation({ executedAt: null, stale: null, scheduleId: "0.0.9", nowSec: 100 }), { pending: { id: "0.0.9", until: 1900 }, retryNow: false });
  assert.deepEqual(afterLiquidation({ executedAt: null, stale: ["the schedule takes 4000000000 tinybar from the escrow, which held 4000000001 when it was created"],
    scheduleId: "0.0.9", nowSec: 100 }), { pending: null, retryNow: true });
});
