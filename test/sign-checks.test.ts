// The oracle's whole sign decisions (src/checks.ts liquidationCheck, exitCheck), the borrower guardian's (openProblems), and the
// committee guard (directoryProblems), as pure functions over what the processes read from the network:
//   - r3 item 3: a liquidation schedule is judged as of its own consensus timestamp: HBAR anyone sends to the escrow afterwards
//     stays there and no longer blocks the liquidation; a smaller debit, or HBAR that left the escrow, is refused
//   - r3 item 9: each lender gets exactly its unpaid rest at that timestamp: never its full leg again after a partial repayment
//   - r3 item 13: balance changes between reads, a repayment in between, a stale vote
//   - r3 item 14: untagged payments count when the borrower has exactly one open loan with these lenders
//   - r3 item 11: threshold under 2, duplicate members, a member key that is the lender's, the liquidator's or the borrower's
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import { ALREADY_RAN, balanceBefore, directoryProblems, escrowKey, exitCheck, keyFromDirectory, liquidationCheck, openProblems, repaymentOf, repayMemo,
  scheduleDrift, soleOpenLoan, tsNanos, type BoundLoan, type DirLike, type LiquidationSchedule, type Repayment, type ScheduleFacts } from "../src/checks.ts";
import { liquidationPlan, voteKey, VOTE_TTL_SECONDS, type CastVote, type Owed } from "../src/math.ts";

// ---------------------------------------------------------------- a loan in breach, and its liquidation ---------------------------
const escrow = "0.0.2001", keeper = "0.0.2002", borrower = "0.0.2003", usdc = "0.0.3000", L1 = "0.0.1001", L2 = "0.0.1002";
const owed: Owed = [{ acct: L1, amount: 300_000 }, { acct: L2, amount: 200_000 }];
const debt = 500_000, bal = 40e8, crash = 0.02, BUF = 300; // LTV 500_000 / (40 HBAR x $0.02) = 0.625, past the 0.45 line
const nowMs = 1_796_600_000_000, nowSec = nowMs / 1000;
const loan: BoundLoan = { name: "loan-1.kc.eth", escrow, exitSchedule: "0.0.6000", borrower, debtUsdc: debt, owed, usdcToken: usdc, liqLtv: 0.45,
  maturitySec: nowSec + 86_400, openSec: nowSec - 86_400, openConsensus: `${nowSec - 86_400}.000000001`, terms: { ltv: 0.35, liqLtv: 0.45, aprPct: 12, termDays: 14 }, openSeq: 7 };
const round = "loan-1-crash-1";
const votes = (v: Partial<CastVote> = {}) => new Map<string, CastVote>([[voteKey(round, loan.name), { vote: "liquidate", price: crash, demo: true, at: nowMs - 5_000, ...v }]]);
const sum = (x: Owed) => x.reduce((s, l) => s + l.amount, 0);
const repaid = (p1: number, p2 = 0): Repayment => {
  const paid = [{ acct: L1, amount: Math.min(p1, 300_000) }, { acct: L2, amount: Math.min(p2, 200_000) }];
  const remaining = owed.map((l, i) => ({ acct: l.acct, amount: l.amount - paid[i].amount })).filter((l) => l.amount > 0);
  return { paid: paid.filter((l) => l.amount > 0), remaining, paidUsdc: sum(paid), remainingUsdc: sum(remaining), settled: sum(remaining) === 0 };
};
const unpaid = repaid(0);
/** The schedule the lender agent makes: escrow debited `escrowDebit`, keeper seizes debt + 3% at `price`, the rest to the borrower. */
function schedule(escrowDebit: number, legs: Owed = owed, price = crash): LiquidationSchedule {
  const p = liquidationPlan({ debtUsdc: sum(legs), escrowTinybar: escrowDebit, price, bufferBps: BUF });
  return { executed: false, deleted: false, hbar: [{ acct: escrow, amount: -escrowDebit }, { acct: keeper, amount: p.seize }, { acct: borrower, amount: p.toBorrower }],
    tokens: [{ token: usdc, transfers: [{ acct: keeper, amount: -sum(legs) }, ...legs], nfts: 0 }] };
}
type F = Parameters<typeof liquidationCheck>[0];
const check = (o: Partial<F> = {}) => liquidationCheck({ round, loan: loan.name, votes: votes(), nowMs, schedule: schedule(bal), bound: { ok: true, loan, keyHasMe: true },
  keeper, bufferBps: BUF, balAtSchedule: bal, balNow: bal, repaidAtSchedule: unpaid, repaidNow: unpaid, ...o });

test("r3 item 3: the honest schedule, judged at its own consensus time, is signed", () => {
  assert.deepEqual(check(), []);
});

test("r3 item 3: 1 tinybar sent to the escrow after the schedule was made: still signed (the tinybar stays in the escrow)", () => {
  assert.deepEqual(check({ balNow: bal + 1 }), []);
});

test("r3 item 3: 1 HBAR sent to the escrow after the schedule was made: still signed", () => {
  assert.deepEqual(check({ balNow: bal + 1e8 }), []);
});

test("r3 item 3: a debit below the escrow's balance at the schedule's creation is refused (it would leave collateral behind)", () => {
  const why = check({ schedule: schedule(bal - 1) }).join("; ");
  assert.match(why, /does not empty the escrow \(-3999999999 of 4000000000\)/);
});

test("r3 item 3: a live balance below the balance at the schedule's creation is refused (HBAR left the escrow since)", () => {
  assert.match(check({ balNow: bal - 1 }).join("; "), /holds 3999999999 tinybar now, less than the 4000000000 it held when the schedule was created/);
});

test("r3 item 9: full legs after a dust repayment are refused; the exact remainder at the schedule's creation is signed", () => {
  const dust = repaid(1);
  assert.match(check({ repaidAtSchedule: dust, repaidNow: dust }).join("; "), /0\.0\.1001 gets 300000; when the schedule was created it was still owed 299999/);
  assert.deepEqual(check({ schedule: schedule(bal, dust.remaining), repaidAtSchedule: dust, repaidNow: dust }), []);
  // L1 paid in full, L2 in part: only L2's 150 000 is owed. That rest is healthy at the crash price, so the gate opens only at maturity
  const part = repaid(300_000, 50_000), matured = { ok: true as const, loan: { ...loan, maturitySec: nowSec - 60 }, keyHasMe: true };
  assert.match(check({ schedule: schedule(bal, part.remaining), repaidAtSchedule: part, repaidNow: part }).join("; "), /code gate: LTV 0\.188/);
  assert.deepEqual(check({ bound: matured, schedule: schedule(bal, part.remaining), repaidAtSchedule: part, repaidNow: part }), []);
  assert.match(check({ bound: matured, schedule: schedule(bal, owed), repaidAtSchedule: part, repaidNow: part }).join("; "), /0\.0\.1001 gets 300000; .* still owed 0/,
    "the full legs after a partial repayment: L1 would be paid twice");
  assert.match(check({ bound: matured, schedule: schedule(bal, part.remaining.concat([{ acct: L1, amount: 1 }])), repaidAtSchedule: part, repaidNow: part }).join("; "),
    /0\.0\.1001 gets 1; .* still owed 0/);
});

test("r3 item 13: the balance changes between the lender agent's read and the schedule (the lender read 40 HBAR, 1 tinybar landed first): refused, and the lender agent's own check catches it", () => {
  // the lender agent sized the schedule from its read (bal); the escrow held bal + 1 at the schedule's consensus time
  assert.match(check({ balAtSchedule: bal + 1, balNow: bal + 1 }).join("; "), /does not empty the escrow/);
  assert.match(scheduleDrift({ escrowDebit: bal, balAtSchedule: bal + 1, legs: owed, owed, restAtSchedule: owed }).join("; "), /takes 4000000000 tinybar from the escrow, which held 4000000001/);
  // rescheduled from a fresh read: signed, and dust after that changes nothing
  assert.deepEqual(scheduleDrift({ escrowDebit: bal + 1, balAtSchedule: bal + 1, legs: owed, owed, restAtSchedule: owed }), []);
  assert.deepEqual(check({ schedule: schedule(bal + 1), balAtSchedule: bal + 1, balNow: bal + 7 }), []);
});

test("r3 item 13: a repayment in between: before the schedule it changes the legs (refused, the lender agent reschedules); after it, nothing, unless it pays in full", () => {
  const p = repaid(100_000);
  // landed before the schedule's consensus: the lender agent's full legs are too large
  assert.match(check({ repaidAtSchedule: p, repaidNow: p }).join("; "), /0\.0\.1001 gets 300000; .* still owed 200000/);
  assert.match(scheduleDrift({ escrowDebit: bal, balAtSchedule: bal, legs: owed, owed, restAtSchedule: p.remaining }).join("; "), /0\.0\.1001 gets 300000/);
  // landed after it: the schedule is judged on what was owed when it was made, so the payment does not block it
  assert.deepEqual(check({ repaidAtSchedule: unpaid, repaidNow: p }), []);
  // a full repayment after it: the lenders would be paid twice
  assert.match(check({ repaidAtSchedule: unpaid, repaidNow: repaid(300_000, 200_000) }).join("; "), /since repaid the lenders in full .* pay them twice/);
  // no ledger to read (locally only): the full owed legs
  assert.deepEqual(check({ repaidAtSchedule: null, repaidNow: null }), []);
});

test("r3 item 13: a stale vote, no vote, a hold vote or another round's vote signs nothing; a late signer finds it already ran", () => {
  assert.match(check({ votes: votes({ at: nowMs - (VOTE_TTL_SECONDS + 1) * 1000 }) })[0], /is 901 s old \(limit 900 s\)/);
  assert.match(check({ votes: votes({ vote: "hold" }) })[0], /I did not vote liquidate/);
  assert.match(check({ votes: new Map() })[0], /I did not vote liquidate/);
  assert.match(check({ round: "loan-1-crash-2" })[0], /I did not vote liquidate on loan-1\.kc\.eth in loan-1-crash-2/);
  assert.deepEqual(check({ schedule: { ...schedule(bal), executed: true } }), [ALREADY_RAN]);
  assert.deepEqual(check({ bound: { ok: false, problems: ["ENS loan.debtUsdc is 1, the open message says 500000"] } }), ["ENS loan.debtUsdc is 1, the open message says 500000"]);
  assert.deepEqual(check({ bound: { ok: true, loan, keyHasMe: false } }), ["my key is not in this escrow's key"]);
  assert.ok(check({ schedule: { ...schedule(bal), deleted: true } }).includes("deleted"));
});

test("r3 item 13: the code gate runs on the balance at the schedule's creation; a live round's seizure may be a little smaller, never larger", () => {
  // a healthy loan before maturity: no liquidation, whatever was sent to the escrow
  assert.match(check({ votes: votes({ price: 0.1 }) }).join("; "), /code gate: LTV 0\.125/);
  // 1 000 HBAR sent after the schedule: the gate still measures the 40 HBAR that were there
  assert.deepEqual(check({ balNow: bal + 1000e8 }), []);
  // live (not demo): the lender agent priced it 2% higher (smaller seizure): accepted; 2% lower (larger seizure): refused
  const live = votes({ demo: false });
  assert.deepEqual(check({ votes: live, schedule: schedule(bal, owed, crash * 1.02) }), []);
  assert.match(check({ votes: live, schedule: schedule(bal, owed, crash * 0.98) }).join("; "), /keeper 0\.0\.2002 gets \d+, my plan says/);
});

test("r3 item 3: the escrow balance at a past consensus time is the balance now minus every movement since (failed rows too)", () => {
  const rows = [{ result: "SUCCESS", transfers: [{ account: "0.0.5", amount: -1 }, { account: escrow, amount: 1 }] },
    { result: "SUCCESS", transfers: [{ account: "0.0.6", amount: -1e8 }, { account: escrow, amount: 1e8 }, { account: "0.0.98", amount: 0 }] },
    { result: "INSUFFICIENT_PAYER_BALANCE", transfers: [{ account: escrow, amount: -12 }, { account: "0.0.3", amount: 12 }] }];
  assert.equal(balanceBefore(bal + 1 + 1e8 - 12, rows, escrow), bal);
  assert.equal(balanceBefore(bal, [], escrow), bal);
  assert.ok(tsNanos("1796522453.523104388") < tsNanos("1796522453.6"));
  assert.equal(tsNanos("1796522453"), 1_796_522_453_000_000_000n);
  assert.throws(() => tsNanos("soon"), /not a consensus timestamp/);
});

// ---------------------------------------------------------------- repayment up to a time; untagged payments ------------------------
const row = (memo: string | null, amount: number, ts: string, to = L1, payer = borrower) => ({ result: "SUCCESS", consensus_timestamp: ts,
  memo_base64: memo === null ? "" : Buffer.from(memo).toString("base64"), transfers: [], token_transfers: [{ token_id: usdc, account: payer, amount: -amount }, { token_id: usdc, account: to, amount }] });

test("r3 item 9: repayment up to the schedule's consensus timestamp: a payment after it is not counted", () => {
  const rows = [row(repayMemo(escrow), 1, "1796600000.000000001"), row(repayMemo(escrow), 100_000, "1796600010.5")];
  const at = (until: string | null) => repaymentOf(rows, { borrower, token: usdc, owed, escrow, until }).paidUsdc;
  assert.equal(at(null), 100_001);
  assert.equal(at("1796600010.499999999"), 1);
  assert.equal(at("1796600010.5"), 100_001, "a row at exactly the timestamp counts");
  assert.equal(at("1796599999"), 0);
});

test("r3 item 14: an untagged payment counts when the loan is the borrower's only open loan with these lenders; a payment tagged to another loan never does", () => {
  const rows = [row(null, 100_000, "1796600000.1"), row("thanks for the loan", 50_000, "1796600000.2", L2), row(repayMemo("0.0.2101"), 7, "1796600000.3"),
    row("keyring-credit repay", 9, "1796600000.4"), row(null, 11, "1796600000.5", L1, "0.0.7777")];
  const o = { borrower, token: usdc, owed, escrow };
  assert.equal(repaymentOf(rows, o).paidUsdc, 0, "tagged only (the default)");
  assert.equal(repaymentOf(rows, { ...o, untagged: true }).paidUsdc, 150_000, "untagged and other-memo payments count; repay memos for another escrow (or none) and other payers do not");
  // which loans the borrower has open with these lenders
  const me = { name: "loan-1.kc.eth", borrower, owed };
  assert.equal(soleOpenLoan(me, [me]), true);
  assert.equal(soleOpenLoan(me, []), true);
  assert.equal(soleOpenLoan(me, [me, { name: "loan-2.kc.eth", borrower, owed: [{ acct: L2, amount: 5 }] }]), false, "a second open loan sharing lender L2");
  assert.equal(soleOpenLoan(me, [me, { name: "loan-2.kc.eth", borrower, owed: [{ acct: "0.0.1009", amount: 5 }] }]), true, "a second loan with other lenders");
  assert.equal(soleOpenLoan(me, [me, { name: "loan-3.kc.eth", borrower: "0.0.2999", owed }]), true, "another borrower's loan");
  assert.equal(soleOpenLoan(me, null), false, "unknown: tagged only");
});

// ---------------------------------------------------------------- the committee guard, and the guardian before the open ------------
const k = () => PrivateKey.generateED25519();
const lenderK = k(), liqK = k(), borrowerK = k(), oa = k(), ob = k(), oc = k();
const agent = (name: string, key: PrivateKey, account: string) => ({ name: `${name}.kc.eth`, account, publicKey: key.publicKey.toStringDer() });
const dir = (o: { threshold?: number; members?: ReturnType<typeof agent>[]; liquidator?: ReturnType<typeof agent> } = {}): DirLike => ({ parent: "kc.eth",
  lender: agent("lender", lenderK, "0.0.10"), liquidator: o.liquidator ?? agent("liquidator", liqK, "0.0.11"),
  committee: { threshold: o.threshold ?? 2, members: o.members ?? [agent("oracle-a", oa, "0.0.21"), agent("oracle-b", ob, "0.0.22"), agent("oracle-c", oc, "0.0.23")] } });

test("r3 item 11: the honest 2-of-3 committee passes; the lender agent and the liquidator may share an account and key (the lite run)", () => {
  assert.deepEqual(directoryProblems(dir()), []);
  assert.deepEqual(directoryProblems(dir(), borrowerK.publicKey.toStringRaw()), []);
  assert.deepEqual(directoryProblems(dir({ liquidator: agent("liquidator", lenderK, "0.0.10") })), []);
});

test("r3 item 11: threshold under 2, or over the member count, is refused", () => {
  assert.match(directoryProblems(dir({ threshold: 1 })).join("; "), /committee threshold 1 does not fit 3 members/);
  assert.match(directoryProblems(dir({ threshold: 0 })).join("; "), /threshold 0 does not fit/);
  assert.match(directoryProblems(dir({ threshold: 4 })).join("; "), /threshold 4 does not fit 3 members/);
  assert.match(directoryProblems(dir({ threshold: 1, members: [agent("oracle-a", oa, "0.0.21")] })).join("; "), /threshold 1 does not fit 1 members/);
});

test("r3 item 11: a member listed twice (same key, or same account) is refused", () => {
  const twiceKey = dir({ members: [agent("oracle-a", oa, "0.0.21"), agent("oracle-b", oa, "0.0.22"), agent("oracle-c", oc, "0.0.23")] });
  assert.match(directoryProblems(twiceKey).join("; "), /oracle-a\.kc\.eth and oracle-b\.kc\.eth have the same key/);
  const twiceAcct = dir({ members: [agent("oracle-a", oa, "0.0.21"), agent("oracle-b", ob, "0.0.21"), agent("oracle-c", oc, "0.0.23")] });
  assert.match(directoryProblems(twiceAcct).join("; "), /oracle-a\.kc\.eth and oracle-b\.kc\.eth have the same account/);
  const sameName = dir({ members: [agent("oracle-a", oa, "0.0.21"), agent("oracle-a", oa, "0.0.21"), agent("oracle-c", oc, "0.0.23")] });
  assert.equal(directoryProblems(sameName).length, 2, "committee.members naming one oracle twice: same key and same account");
});

test("r3 item 11: a member key that is the lender agent's, the liquidator's or the borrower's is refused", () => {
  const withLender = dir({ members: [agent("oracle-a", lenderK, "0.0.21"), agent("oracle-b", ob, "0.0.22"), agent("oracle-c", oc, "0.0.23")] });
  assert.match(directoryProblems(withLender).join("; "), /oracle-a\.kc\.eth's key is also the key of the lender agent \(lender\.kc\.eth\)/);
  const withLiq = dir({ members: [agent("oracle-a", oa, "0.0.21"), agent("oracle-b", liqK, "0.0.22"), agent("oracle-c", oc, "0.0.23")] });
  assert.match(directoryProblems(withLiq).join("; "), /oracle-b\.kc\.eth's key is also the key of the liquidator/);
  const withBorrower = dir({ members: [agent("oracle-a", oa, "0.0.21"), agent("oracle-b", ob, "0.0.22"), agent("oracle-c", borrowerK, "0.0.23")] });
  assert.deepEqual(directoryProblems(withBorrower), [], "the directory alone does not know the borrower");
  assert.match(directoryProblems(withBorrower, borrowerK.publicKey.toStringRaw()).join("; "), /oracle-c\.kc\.eth's key is also the key of the borrower/);
  assert.match(directoryProblems(dir({ members: [agent("oracle-a", oa, "0.0.21"), { ...agent("oracle-b", ob, "0.0.22"), publicKey: "zz" }, agent("oracle-c", oc, "0.0.23")] })).join("; "),
    /oracle-b\.kc\.eth publishes an unreadable hedera\.publicKey/);
});

// the guardian's whole check before the open, with the network's AccountInfo.key and ScheduleInfo stubbed as plain values
const amount = 39e8, expirySec = nowSec + 15 * 86_400;
const exitFacts = (o: Partial<ScheduleFacts> = {}): ScheduleFacts => ({ adminKey: false, waitForExpiry: true, executed: false, deleted: false, payer: escrow,
  expirySec, hbar: [{ acct: escrow, amount: -amount }, { acct: borrower, amount }], tokenLegs: 0, ...o });
const signedBy = (...keys: PrivateKey[]) => keys.map((x) => x.publicKey.toStringRaw());
const guard = (o: Partial<Parameters<typeof openProblems>[0]> = {}) => openProblems({ dir: dir(), borrowerKey: borrowerK.publicKey,
  escrowKey: keyFromDirectory(borrowerK.publicKey, dir()), schedule: exitFacts(), exitSigners: signedBy(lenderK, oa, ob), escrow, borrower, amount, expirySec, nowSec, ...o });

test("r3 item 13: verifyBeforeOpen's decision (stubbed AccountInfo + ScheduleInfo): the honest open passes", () => {
  assert.deepEqual(guard(), []);
});

test("r3 item 13 / item 11: verifyBeforeOpen refuses a 1-of-3 committee, an escrow key other than ENS's, a bad exit, a short-signed exit", () => {
  const weak = dir({ threshold: 1 });
  assert.match(guard({ dir: weak, escrowKey: keyFromDirectory(borrowerK.publicKey, weak) }).join("; "), /threshold 1 does not fit/);
  const swapped = escrowKey(borrowerK.publicKey, lenderK.publicKey, [oa.publicKey, ob.publicKey, k().publicKey], 2);
  assert.match(guard({ escrowKey: swapped }).join("; "), /escrow key is not the key ENS publishes for kc\.eth/);
  assert.match(guard({ escrowKey: null }).join("; "), /escrow key is not the key ENS publishes/);
  assert.match(guard({ schedule: exitFacts({ adminKey: true }) }).join("; "), /admin key/);
  assert.match(guard({ exitSigners: signedBy(lenderK, oa) }).join("; "), /exit is signed by 1 of the committee \(oracle-a\), needs 2/);
  assert.match(guard({ exitSigners: signedBy(oa, ob) }).join("; "), /exit is not signed by lender\.kc\.eth/);
  // the borrower's own key seated on the committee: refused even though the escrow key matches ENS
  const mine = dir({ members: [agent("oracle-a", oa, "0.0.21"), agent("oracle-b", ob, "0.0.22"), agent("oracle-c", borrowerK, "0.0.23")] });
  assert.match(guard({ dir: mine, escrowKey: keyFromDirectory(borrowerK.publicKey, mine) }).join("; "), /oracle-c\.kc\.eth's key is also the key of the borrower/);
});

test("r3 item 13: sign-exit, as one decision: already ran, or the exit problems", () => {
  const o = { escrow, borrower, keyInEscrow: true, nowSec, scheduleId: "0.0.6000", pinnedExit: null };
  assert.deepEqual(exitCheck(exitFacts(), o), []);
  assert.deepEqual(exitCheck(exitFacts({ executed: true }), o), [ALREADY_RAN]);
  assert.match(exitCheck(exitFacts(), { ...o, keyInEscrow: false }).join("; "), /my key is not in this escrow's key/);
  assert.match(exitCheck(exitFacts(), { ...o, pinnedExit: "0.0.6001" }).join("; "), /I sign one exit per escrow/);
});
