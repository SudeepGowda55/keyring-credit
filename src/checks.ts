// What the oracles and the borrower's guardian check before they sign anything, as pure functions over plain data, so every
// refusal is unit-tested without a network (test/guards*.test.ts). The network reads that feed them live in src/protocol.ts and
// src/agents/oracle-node.ts. Nothing here imports the Hedera client, so tests import it without any key in the environment.
//
//   bindLoan               a loan's ENS records are only believed where they match the lender agent's first HCS "open" message
//                          for that escrow, and that message only where it matches the open transaction on the ledger
//   repaymentOf            what the borrower paid back on ONE loan, per lender: only payments tagged to this loan's escrow count
//   liquidationGateProblem no liquidation unless the LTV at MY price is in breach, or the loan matured with lenders unpaid
//   maturityVote           a matured loan whose lenders are not paid in full is a default: a rule vote, no market judgment needed
//   liquidationLegsProblems a liquidation pays each lender only its unpaid rest (never more than its owed leg)
//   seatDecision           a retired oracle stops; a removed one stops once no open escrow holds its key
//   guardianExitProblems   the borrower's check of the safety exit before it lets the open happen
//   oracleExitProblems     an oracle's check of a safety exit before it adds its signature
import { KeyList, PublicKey, type Key, type ScheduleInfo } from "@hashgraph/sdk";
import { BOUNDS, interestFor, ltvOf, MAX_SCHEDULE_SECONDS, parseOwed, type Owed } from "./math.ts";

/** The guardian refuses to open, and an oracle refuses to sign, an exit due sooner than this (it would fire against an empty escrow). */
export const MIN_EXIT_LEAD_SECONDS = 60;
export const OPEN_MEMO = "keyring-credit open";
/** The open transaction's memo carries the terms, so the borrower's signature on the open covers them: the lender agent cannot
 *  publish a lower liquidation LTV (or other terms) in its open message after the open. */
export const openMemo = (t: { ltv: number; liqLtv: number; aprPct: number; termDays: number }) => `${OPEN_MEMO} terms ${t.ltv}/${t.liqLtv}/${t.aprPct}/${t.termDays}`;
/** The open message must follow the open transaction within this window (it is published right after the open). */
export const OPEN_MESSAGE_WINDOW_SECONDS = 900;
/** The lender agent reads the clock a few seconds after the open to set loan.maturity; this much is allowed past open + term. */
export const MATURITY_SLACK_SECONDS = 600;
const HCS_CHUNK_BYTES = 1000; // src/hcs.ts trims the longest string past this: an open message must never need trimming

// ---------------------------------------------------------------- schedules (safety exit) ----------------------------------------

export type ScheduleFacts = { adminKey: boolean; waitForExpiry: boolean; executed: boolean; deleted: boolean; payer: string; expirySec: number;
  hbar: Owed; tokenLegs: number };
const acctNum = (x: any) => `0.0.${x?.accountNum?.toString()}`;
/** ScheduleInfo (network answer) -> the plain facts the checks below read. */
export function scheduleFacts(s: ScheduleInfo): ScheduleFacts {
  const body = s.schedulableTransactionBody?.cryptoTransfer;
  return { adminKey: !!s.adminKey, waitForExpiry: !!s.waitForExpiry, executed: !!s.executed, deleted: !!s.deleted,
    payer: s.payerAccountId?.toString() ?? "", expirySec: s.expirationTime?.seconds.toNumber() ?? 0,
    hbar: (body?.transfers?.accountAmounts ?? []).map((x) => ({ acct: acctNum(x.accountID), amount: Number(x.amount) })),
    tokenLegs: body?.tokenTransfers?.length ?? 0 };
}

/** Does `k` (an account key: a key or nested KeyLists) contain the public key whose raw hex is `raw`? */
export function keyContains(k: Key | null | undefined, raw: string): boolean {
  if (k instanceof PublicKey) return k.toStringRaw() === raw;
  if (k instanceof KeyList) return k.toArray().some((x) => keyContains(x, raw));
  return false;
}
/** A key's shape and members, e.g. "2of[borrower,lender,2of[a,b,c]]": two keys are the same key exactly when these are equal. */
export const keyFingerprint = (k: Key | null | undefined): string =>
  k instanceof KeyList ? `${k.threshold ?? k.toArray().length}of[${k.toArray().map(keyFingerprint).join(",")}]`
  : k instanceof PublicKey ? k.toStringRaw() : String(k);

const num = (acct: string) => acct.split(".").pop();
/** The borrower's guardian, before it signs the open: the exit must be exactly what was promised and unstoppable. */
export function guardianExitProblems(s: ScheduleFacts, o: { escrow: string; borrower: string; amount: number; expirySec: number; nowSec: number }) {
  const problems: string[] = [];
  if (s.adminKey) problems.push("exit has an admin key (could be deleted)");
  if (!s.waitForExpiry) problems.push("exit does not wait for expiry");
  if (s.executed || s.deleted) problems.push("exit already executed or deleted");
  if (s.payer !== o.escrow) problems.push("exit is not paid by the escrow");
  if (s.expirySec !== o.expirySec) problems.push("exit expiry differs");
  if (o.expirySec - o.nowSec < MIN_EXIT_LEAD_SECONDS) problems.push("exit is due too soon");
  const moves = s.hbar.map((x) => `${num(x.acct)}:${x.amount}`).sort().join(" ");
  const want = [`${num(o.escrow)}:${-o.amount}`, `${num(o.borrower)}:${o.amount}`].sort().join(" ");
  if (moves !== want || s.tokenLegs) problems.push(`exit moves ${moves}, expected ${want}`);
  return problems;
}

/** An oracle, before it adds its signature to a safety exit. `pinnedExit`: the exit this escrow already has (from the lender agent's
 *  open message for it, or the one this oracle signed before); once there is one, no other exit for the escrow is signed. */
export function oracleExitProblems(s: ScheduleFacts, o: { escrow: string; borrower: string | undefined; keyInEscrow: boolean; nowSec: number;
  scheduleId: string; pinnedExit?: string | null }) {
  const why: string[] = [];
  if (!o.keyInEscrow) why.push("my key is not in this escrow's key");
  if (o.pinnedExit && o.pinnedExit !== o.scheduleId) why.push(`this escrow's exit is ${o.pinnedExit}, not ${o.scheduleId}: I sign one exit per escrow`);
  if (s.adminKey) why.push("exit has an admin key");
  if (!s.waitForExpiry) why.push("exit does not wait for expiry");
  if (s.deleted) why.push("exit deleted");
  if (s.payer !== o.escrow) why.push("exit is not paid by the escrow");
  const lead = s.expirySec - o.nowSec;
  if (lead > MAX_SCHEDULE_SECONDS) why.push("exit is too far out");
  if (lead < MIN_EXIT_LEAD_SECONDS) why.push(`exit is due in ${Math.round(lead)} s (minimum ${MIN_EXIT_LEAD_SECONDS} s): it would fire before the loan is open`);
  if (s.tokenLegs || s.hbar.length !== 2) why.push("exit moves more than escrow HBAR to one account");
  const out = s.hbar.find((l) => l.amount < 0), into = s.hbar.find((l) => l.amount > 0);
  if (!out || !into || out.acct !== o.escrow || !o.borrower || into.acct !== o.borrower || out.amount !== -into.amount)
    why.push(`exit pays ${into?.acct}, the escrow stakes to ${o.borrower}`);
  return why;
}

// ---------------------------------------------------------------- the open, and what a loan is -----------------------------------

export type Terms4 = { ltv: number; liqLtv: number; aprPct: number; termDays: number };
/** The lender agent's HCS "open" message: everything an oracle later needs about the loan, published once, right after the open.
 *  The ENS loan-N records are a copy of it (written later, by a key that can rewrite them), so the oracles check them against it. */
export function openMessage(o: { loan: string; escrow: string; exitSchedule: string; openTx: string; usdcToken: string; debtUsdc: number;
  owed: string; terms: Terms4; maturity: number; ens: Record<string, unknown> }) {
  const msg = { type: "open", loan: o.loan, escrow: o.escrow, exitSchedule: o.exitSchedule, openTx: o.openTx, usdcToken: o.usdcToken,
    debtUsdc: o.debtUsdc, owed: o.owed, terms: { ltv: o.terms.ltv, liqLtv: o.terms.liqLtv, aprPct: o.terms.aprPct, termDays: o.terms.termDays },
    maturity: o.maturity, ens: o.ens };
  const bytes = Buffer.byteLength(JSON.stringify(msg));
  if (bytes > HCS_CHUNK_BYTES) throw new Error(`open message is ${bytes} bytes; it must fit one HCS chunk untrimmed (${HCS_CHUNK_BYTES})`);
  return msg;
}

export type TokenLeg = { token: string; acct: string; amount: number };
/** The open transaction as the ledger recorded it. `hbar` includes fee legs; the checks pick the accounts they care about. */
export type OpenTx = { txId: string; result: string; memo: string; consensus: string; hbar: Owed; tokens: TokenLeg[] };
export const normTxId = (txId: string) => String(txId).split("?")[0].replace("@", "-").replace(/\.(\d+)$/, "-$1");
/** A mirror-node /api/v1/transactions/{id} row -> OpenTx. */
export function openTxFromMirror(t: any): OpenTx {
  return { txId: normTxId(t?.transaction_id ?? ""), result: String(t?.result ?? ""), consensus: String(t?.consensus_timestamp ?? ""),
    memo: t?.memo_base64 ? Buffer.from(t.memo_base64, "base64").toString("utf8") : "",
    hbar: (t?.transfers ?? []).map((x: any) => ({ acct: String(x.account), amount: Number(x.amount) })),
    tokens: (t?.token_transfers ?? []).map((x: any) => ({ token: String(x.token_id), acct: String(x.account), amount: Number(x.amount) })) };
}

export type BoundLoan = { name: string; escrow: string; exitSchedule: string; borrower: string; debtUsdc: number; owed: Owed; usdcToken: string;
  liqLtv: number; maturitySec: number; openSec: number; openConsensus: string; terms: Terms4; openSeq: number };
export type TopicMsg = { seq: number; atSec?: number | null; body: any };

const inRange = (x: number, [lo, hi]: readonly [number, number]) => Number.isFinite(x) && x >= lo && x <= hi;
const owedKey = (x: Owed) => x.map((l) => `${l.acct}:${l.amount}`).sort().join(",");
/**
 * A loan as an oracle believes it. `ens`: the loan-N text records (the lender agent can rewrite them at any time). `open`: the FIRST
 * "open" message naming this escrow on the lender agent's own topic, the topic ENS names for the lender agent (the parent's owner sets
 * that, not the lender agent). `tx`: the open transaction that message cites, read from the ledger. `borrower`: the account the escrow
 * stakes to (set at escrow creation; changing it needs two of the escrow's three keys).
 * Every ENS value must equal the open message; the message's token, lenders and amounts must be what the open moved; its terms must
 * be inside the bounds code puts on any loan. Any difference: no loan, and the oracle neither votes on it nor signs for it.
 */
export function bindLoan(o: { name: string; ens: Record<string, string | null | undefined>; network: string; lenderTopic: string;
  open: TopicMsg | null; tx: OpenTx | null; borrower: string | undefined }): { ok: true; loan: BoundLoan } | { ok: false; problems: string[] } {
  const e = o.ens, p: string[] = [];
  const fail = (...why: string[]) => ({ ok: false as const, problems: why });
  if (!e["hedera.escrow"]) return fail(`no hedera.escrow record for ${o.name}`);
  if (e["hedera.network"] !== o.network) return fail(`${o.name} is a loan on ${e["hedera.network"] ?? "no network"}, not ${o.network}`);
  const escrow = e["hedera.escrow"]!;
  if (e["hcs.topic"] !== o.lenderTopic) p.push(`ENS hcs.topic is ${e["hcs.topic"]}, but ENS names ${o.lenderTopic} as the lender agent's topic`);
  if (!o.open) return fail(...p, `no "open" message for escrow ${escrow} on the lender agent's topic ${o.lenderTopic}`);
  const m = o.open.body ?? {};
  if (m.type !== "open" || m.escrow !== escrow) return fail(...p, `message #${o.open.seq} is not the open of escrow ${escrow}`);
  if (Number(e["hcs.sequence"]) !== o.open.seq) p.push(`ENS hcs.sequence is ${e["hcs.sequence"]}, but the first open message for escrow ${escrow} is #${o.open.seq}`);

  // the open message, well-formed and inside the bounds any loan has
  const t = m.terms ?? {}, owed = parseOwed(m.owed), debt = Number(m.debtUsdc), maturity = Number(m.maturity);
  const terms: Terms4 = { ltv: Number(t.ltv), liqLtv: Number(t.liqLtv), aprPct: Number(t.aprPct), termDays: Number(t.termDays) };
  if (!owed || !(Number.isInteger(debt) && debt > 0) || !Number.isInteger(maturity) || typeof m.usdcToken !== "string" || typeof m.exitSchedule !== "string" || typeof m.openTx !== "string")
    return fail(...p, `open message #${o.open.seq} lacks debtUsdc, owed, usdcToken, maturity, exitSchedule or openTx (an older message format, or trimmed)`);
  if (!inRange(terms.ltv, BOUNDS.ltv) || !inRange(terms.liqLtv, BOUNDS.liqLtv) || !inRange(terms.aprPct, BOUNDS.aprPct)
    || !inRange(terms.termDays, BOUNDS.termDays) || !Number.isInteger(terms.termDays))
    p.push(`open message terms ${JSON.stringify(terms)} are outside the bounds code puts on every loan`);
  else if (terms.liqLtv < Math.round((terms.ltv + 0.1) * 100) / 100) p.push(`liqLtv ${terms.liqLtv} is less than 10 points above ltv ${terms.ltv}`);

  // ENS must say exactly what the open message says
  const same = (key: string, ens: string | null | undefined, msg: string | number, eq = (a: string) => a === String(msg)) => {
    if (ens == null || !eq(ens)) p.push(`ENS ${key} is ${ens ?? "missing"}, the open message says ${msg}`);
  };
  same("loan.debtUsdc", e["loan.debtUsdc"], debt, (a) => Number(a) === debt);
  same("terms.liqLtv", e["terms.liqLtv"], terms.liqLtv, (a) => Number(a) === terms.liqLtv);
  same("terms.ltv", e["terms.ltv"], terms.ltv, (a) => Number(a) === terms.ltv);
  same("terms.apr", e["terms.apr"], terms.aprPct, (a) => Number(a) === terms.aprPct);
  same("terms.termDays", e["terms.termDays"], terms.termDays, (a) => Number(a) === terms.termDays);
  same("loan.maturity", e["loan.maturity"], maturity, (a) => Number(a) === maturity);
  same("loan.usdcToken", e["loan.usdcToken"], m.usdcToken);
  same("loan.owed", e["loan.owed"], m.owed, (a) => { const x = parseOwed(a); return !!x && owedKey(x) === owedKey(owed); });
  same("hedera.exitSchedule", e["hedera.exitSchedule"], m.exitSchedule);
  if (e["loan.borrower"] != null && e["loan.borrower"] !== o.borrower) p.push(`ENS loan.borrower is ${e["loan.borrower"]}, the escrow stakes to ${o.borrower}`);

  // the open message must be what the ledger shows
  const tx = o.tx;
  if (!tx) return fail(...p, `open transaction ${m.openTx} not found on the ledger`);
  if (normTxId(tx.txId) !== normTxId(m.openTx)) p.push(`ledger answered with ${tx.txId}, not ${m.openTx}`);
  if (tx.result !== "SUCCESS") p.push(`open transaction ${m.openTx} is ${tx.result}, not SUCCESS`);
  if (tx.memo !== openMemo(terms)) p.push(`open transaction memo is "${tx.memo}", not "${openMemo(terms)}": the borrower signed other terms than the open message says`);
  const openSec = Number(tx.consensus);
  const hb = (a: string | undefined) => tx.hbar.filter((l) => l.acct === a).reduce((s, l) => s + l.amount, 0);
  const coll = hb(escrow);
  if (!o.borrower) p.push(`escrow ${escrow} stakes to no account: no borrower to check the open against`);
  else if (!(coll > 0) || hb(o.borrower) !== -coll) p.push(`the open moved ${coll} tinybar into escrow ${escrow} and ${hb(o.borrower)} from the borrower ${o.borrower}`);
  const legs = tx.tokens;
  if (!legs.length || legs.some((l) => l.token !== m.usdcToken)) p.push(`the open moved tokens [${[...new Set(legs.map((l) => l.token))].join(", ")}], the open message says ${m.usdcToken}`);
  const funders = legs.filter((l) => l.amount < 0).map((l) => ({ acct: l.acct, amount: -l.amount }));
  const credits = legs.filter((l) => l.amount > 0);
  const principal = funders.reduce((s, l) => s + l.amount, 0);
  if (credits.length !== 1 || credits[0].acct !== o.borrower || credits[0].amount !== principal)
    p.push(`the open paid ${credits.map((c) => `${c.acct}:${c.amount}`).join(",") || "nobody"}, not the borrower ${o.borrower} the ${principal} the lenders put in`);
  const fundSet = funders.map((f) => f.acct).sort().join(","), owedSet = owed.map((x) => x.acct).sort().join(",");
  if (fundSet !== owedSet || new Set(funders.map((f) => f.acct)).size !== funders.length) p.push(`owed lenders [${owedSet}] are not the lenders who funded the open [${fundSet}]`);
  else if (inRange(terms.aprPct, BOUNDS.aprPct) && inRange(terms.termDays, BOUNDS.termDays)) {
    for (const f of funders) {
      const w = owed.find((x) => x.acct === f.acct)!.amount, cap = f.amount + Math.ceil((f.amount * terms.aprPct * terms.termDays) / (100 * 365)) + 1;
      if (w < f.amount || w > cap) p.push(`${f.acct} is owed ${w}, outside its principal ${f.amount} .. principal + interest ${cap}`);
    }
    const want = principal + interestFor(principal, terms.aprPct, terms.termDays), sum = owed.reduce((s, l) => s + l.amount, 0);
    if (sum !== want) p.push(`owed legs add up to ${sum}; principal ${principal} + interest at ${terms.aprPct}% for ${terms.termDays} days is ${want}`);
  }
  if (owed.reduce((s, l) => s + l.amount, 0) !== debt) p.push(`owed legs add up to ${owed.reduce((s, l) => s + l.amount, 0)}, not debtUsdc ${debt}`);
  if (!(maturity > openSec) || (Number.isFinite(terms.termDays) && maturity > openSec + terms.termDays * 86_400 + MATURITY_SLACK_SECONDS))
    p.push(`maturity ${maturity} is not after the open (${Math.floor(openSec)}) and within its ${terms.termDays}-day term`);
  if (o.open.atSec != null && Number.isFinite(o.open.atSec) && !(o.open.atSec >= openSec && o.open.atSec - openSec <= OPEN_MESSAGE_WINDOW_SECONDS))
    p.push(`open message #${o.open.seq} was posted ${Math.round(o.open.atSec - openSec)} s after the open (window 0..${OPEN_MESSAGE_WINDOW_SECONDS} s)`);
  if (p.length) return fail(...p);
  return { ok: true, loan: { name: o.name, escrow, exitSchedule: m.exitSchedule, borrower: o.borrower!, debtUsdc: debt, owed, usdcToken: m.usdcToken,
    liqLtv: terms.liqLtv, maturitySec: maturity, openSec, openConsensus: tx.consensus, terms, openSeq: o.open.seq } };
}

/** The lender agent sets loan.maturity a few seconds after the open, so it may sit this much before open + term (clock skew). */
export const MATURITY_EARLY_SECONDS = 60;
/** bindLoan accepts any maturity inside the term (a demo loan matures in minutes). Outside demo mode an oracle also requires the
 *  full term: the lender agent picks maturity AFTER the borrower's guardian signed, so a short one would let it alone turn a
 *  healthy loan into a "default" the committee liquidates by rule. `demo`: the oracle was started with DEMO_SCENARIOS=1. */
export function earlyMaturityProblem(l: { maturitySec: number; openSec: number; terms: { termDays: number } }, demo: boolean): string | null {
  const full = l.openSec + l.terms.termDays * 86_400;
  if (demo || l.maturitySec >= full - MATURITY_EARLY_SECONDS) return null;
  return `maturity ${l.maturitySec} is ${Math.round(full - l.maturitySec)} s before the end of the ${l.terms.termDays}-day term (open ${Math.floor(l.openSec)}): ` +
    `a short maturity is accepted only in demo mode`;
}

// ---------------------------------------------------------------- repayment, default, the liquidation gate -----------------------

export const REPAY_MEMO = "keyring-credit repay";
/** The memo every repayment of a loan carries (src/protocol.ts repayLoan, and a borrower's direct payment): it names the loan's
 *  escrow, so a payment is counted for exactly one loan even when one borrower has several loans with the same lenders. */
export const repayMemo = (escrow: string) => `${REPAY_MEMO} ${escrow}`;

/** What the borrower has paid back on ONE loan, per lender. `paid`: counted toward each lender's owed leg, capped at it (paying
 *  one lender twice does not pay another). `remaining`: each lender's unpaid rest, zero legs dropped. `settled`: nothing remains. */
export type Repayment = { paid: Owed; remaining: Owed; paidUsdc: number; remainingUsdc: number; settled: boolean };
export function repaymentFrom(paidRaw: Owed, owed: Owed): Repayment {
  const paid = owed.map((l) => ({ acct: l.acct, amount: Math.min(l.amount, paidRaw.filter((p) => p.acct === l.acct).reduce((s, p) => s + p.amount, 0)) }));
  const remaining = owed.map((l, i) => ({ acct: l.acct, amount: l.amount - paid[i].amount })).filter((l) => l.amount > 0);
  const paidUsdc = paid.reduce((s, l) => s + l.amount, 0), remainingUsdc = remaining.reduce((s, l) => s + l.amount, 0);
  return { paid: paid.filter((l) => l.amount > 0), remaining, paidUsdc, remainingUsdc, settled: remainingUsdc === 0 };
}
/** Nothing repaid yet: every lender is owed its full leg. */
export const unpaid = (owed: Owed): Repayment => repaymentFrom([], owed);

/**
 * A loan's repayment from ledger rows after its open (mirror-node /api/v1/transactions rows: { result, memo_base64, transfers,
 * token_transfers }). A row counts only if it is tied to THIS loan: its memo is exactly repayMemo(escrow), or it moves HBAR out
 * of this escrow (the atomic repay returns the collateral in the same transfer). In it, the borrower must be the only account
 * paying the loan's token, and only what reaches the loan's lenders counts. The open, a liquidation (the keeper pays), a payment
 * for another loan of the same borrower, or an untagged direct payment count for nothing.
 * `escrow: null` drops the tie (every borrower payment to these lenders counts): only for a caller that knows the borrower has
 * one loan with these lenders; the agents always pass the escrow.
 */
export function repaymentOf(rows: any[], o: { borrower: string; token: string; owed: Owed; escrow: string | null }): Repayment {
  const memo = o.escrow === null ? null : repayMemo(o.escrow);
  const paid: Owed = [];
  for (const t of rows) {
    if (t?.result !== "SUCCESS") continue;
    if (o.escrow !== null) {
      const m = t.memo_base64 ? Buffer.from(String(t.memo_base64), "base64").toString("utf8") : "";
      const debitsEscrow = (t.transfers ?? []).some((x: any) => String(x.account) === o.escrow && Number(x.amount) < 0);
      if (m !== memo && !debitsEscrow) continue;
    }
    const legs = (t.token_transfers ?? []).filter((x: any) => String(x.token_id) === o.token);
    const payers = legs.filter((x: any) => Number(x.amount) < 0);
    if (payers.length !== 1 || String(payers[0].account) !== o.borrower) continue;
    for (const x of legs) if (Number(x.amount) > 0 && o.owed.some((l) => l.acct === String(x.account))) paid.push({ acct: String(x.account), amount: Number(x.amount) });
  }
  return repaymentFrom(paid, o.owed);
}
/** Micro-USDC counted toward this loan's owed legs (repaymentOf().paidUsdc). */
export const repaidToLenders = (rows: any[], o: { borrower: string; token: string; owed: Owed; escrow: string | null }) => repaymentOf(rows, o).paidUsdc;

/** A loan past maturity whose lenders are not paid in full is in default: liquidating what is still owed is a rule, not a market
 *  call. Returns null before maturity (the model judges the market then). `repayment` null: could not be read (fail closed: hold;
 *  the safety exit then returns the collateral and the lenders are not repaid). A partial or dust repayment does not block it:
 *  only each lender's unpaid rest is liquidated. */
export function maturityVote(o: { nowSec: number; maturitySec: number; repayment: Repayment | null; debtUsdc: number }):
  null | { vote: "liquidate" | "hold"; reason: string } {
  if (o.nowSec < o.maturitySec) return null;
  const at = new Date(o.maturitySec * 1000).toISOString(), r = o.repayment;
  if (r === null) return { vote: "hold", reason: `matured at ${at}, but I could not read the ledger to see whether the lenders were repaid: hold (fail closed)` };
  if (r.settled) return { vote: "hold", reason: `matured at ${at}; the borrower repaid the lenders in full (${r.paidUsdc / 1e6} of ${o.debtUsdc / 1e6} USDC, tagged to this loan): not a default to liquidate` };
  if (r.paidUsdc > 0) return { vote: "liquidate", reason: `DEFAULT: matured at ${at} and the borrower repaid only ${r.paidUsdc / 1e6} of ${o.debtUsdc / 1e6} USDC to its lenders: ` +
    `liquidate the unpaid ${r.remainingUsdc / 1e6} USDC by rule` };
  return { vote: "liquidate", reason: `DEFAULT: matured at ${at} and the ledger shows no USDC from the borrower to its lenders for this loan since the open (${o.debtUsdc / 1e6} USDC owed): liquidate by rule` };
}

/** The code gate an oracle applies before it signs a liquidation, with its OWN price: the LTV of what is still owed is at or past
 *  the loan's liquidation LTV, or the loan has matured and the lenders are not paid in full. Never once the ledger shows every
 *  lender paid in full (they would be paid twice); a partial repayment blocks nothing (only the rest is liquidated). An unreadable
 *  ledger (null) blocks the maturity rule only: a price breach is still liquidated, for the full owed legs (locally there is no
 *  mirror node at all). null = may liquidate. */
export function liquidationGateProblem(o: { debtUsdc: number; escrowTinybar: number; price: number; liqLtv: number; nowSec: number;
  maturitySec: number; repayment: Repayment | null }): string | null {
  if (o.repayment?.settled) return `the borrower already repaid the lenders in full (${o.repayment.paidUsdc / 1e6} USDC, tagged to this loan): a liquidation would pay them twice`;
  if (!(o.price > 0) || !(o.escrowTinybar > 0)) return `no price (${o.price}) or no collateral (${o.escrowTinybar}) to measure the loan at`;
  const due = o.repayment ? o.repayment.remainingUsdc : o.debtUsdc;
  const ltv = ltvOf(due, o.escrowTinybar, o.price);
  if (ltv >= o.liqLtv) return null;
  if (o.nowSec >= o.maturitySec) return o.repayment === null ? `matured, but I could not read the ledger to see whether the lenders are unpaid` : null;
  return `code gate: LTV ${ltv.toFixed(3)} at my price ${o.price} is under the liquidation line ${o.liqLtv}, and the loan matures at ${new Date(o.maturitySec * 1000).toISOString()}`;
}

/** The USDC legs of a liquidation schedule against what this oracle read as still owed. The lender agent read the ledger a little
 *  earlier, so a payment in between makes its legs larger than mine: each lender's leg may be anything from my remainder up to its
 *  full owed leg (never more), and every lender I see unpaid must be in it. Empty = the legs are acceptable. */
export function liquidationLegsProblems(legs: Owed, o: { owed: Owed; remaining: Owed }): string[] {
  const why: string[] = [];
  if (!legs.length) why.push("the liquidation pays no lender");
  if (new Set(legs.map((l) => l.acct)).size !== legs.length) why.push("a lender appears twice in the USDC legs");
  for (const l of legs) {
    const full = o.owed.find((x) => x.acct === l.acct)?.amount;
    const mine = o.remaining.find((x) => x.acct === l.acct)?.amount ?? 0;
    if (full === undefined) why.push(`USDC goes to ${l.acct}, not a lender of this loan`);
    else if (!(Number.isInteger(l.amount) && l.amount > 0 && l.amount >= mine && l.amount <= full))
      why.push(`${l.acct} gets ${l.amount}; I read it is still owed ${mine} of its ${full} (accepted: ${mine}..${full})`);
  }
  for (const r of o.remaining) if (!legs.some((l) => l.acct === r.acct)) why.push(`${r.acct} is still owed ${r.amount} but gets nothing`);
  return why;
}

// ---------------------------------------------------------------- live rounds: quorum, wording -----------------------------------

type BallotLike = { label: string; vote: string; refused?: string };
/** An oracle's explicit, published "my own market data could not be used" hold (src/market.ts OwnDataRefused). */
export const OWN_DATA_REFUSALS = ["own-data-unavailable", "own-sources-disagree"];
/** A live round must be answered: at least the committee threshold of real (non-abstain, non-refused) votes, or else every oracle
 *  that did not vote published an explicit hold refused "own-data-unavailable" or "own-sources-disagree" (its own market read
 *  failed or its two sources disagreed: fail closed, on the record). A silent abstention (no vote on its topic, or a model failure) without quorum is a failed round. null = answered. */
export function liveQuorumProblem(ballots: BallotLike[], threshold: number): string | null {
  const voted = ballots.filter((b) => b.vote !== "abstain" && !b.refused);
  if (voted.length >= threshold) return null;
  const silent = ballots.filter((b) => !voted.includes(b) && !OWN_DATA_REFUSALS.includes(b.refused ?? ""));
  if (!silent.length) return null;
  return `only ${voted.length} of the ${threshold} votes needed, and ${silent.map((b) => `${b.label} (${b.vote}${b.refused ? `/${b.refused}` : ""})`).join(", ")} gave no vote and no own-data refusal`;
}
/** "committee decision: hold" or "no decision: 2 abstained, 1 refused" (the tally's "none" never printed as a verb). */
export function committeeOutcome(decision: string, ballots: BallotLike[]): string {
  if (decision !== "none") return `committee decision: ${decision}`;
  const abstained = ballots.filter((b) => b.vote === "abstain").length, refused = ballots.filter((b) => b.refused).length;
  return `no decision: ${[abstained ? `${abstained} abstained` : "", refused ? `${refused} refused` : "", "no two votes matched"].filter(Boolean).join(", ")}`;
}

// ---------------------------------------------------------------- the oracle's own seat on the committee ------------------------

/** What an oracle does with itself when its timer re-reads ENS. `members` / `retired`: committee.members and committee.retired
 *  labels, null when the read failed or was invalid (unknown is never taken for removed). `wasMember`: it has been seated before
 *  (a grown oracle starts just before the committee record names it). `keyedOpenLoans`: open loans whose escrow key holds its key
 *  (null: unknown). A retired oracle stops. A removed one keeps answering for escrows its key is still in, and stops once none is open. */
export function seatDecision(o: { label: string; members: string[] | null; retired: string[] | null; wasMember: boolean; keyedOpenLoans: number | null }):
  { stop: boolean; why: string } {
  if (o.retired?.includes(o.label)) return { stop: true, why: `committee.retired lists ${o.label}: retired, stopping` };
  if (o.members === null) return { stop: false, why: "could not read committee.members: carrying on" };
  if (o.members.includes(o.label)) return { stop: false, why: "seated on the committee" };
  if (!o.wasMember) return { stop: false, why: "not seated yet (a grown oracle starts before the committee record names it)" };
  if (o.keyedOpenLoans === 0) return { stop: true, why: `removed from committee.members and no open loan's escrow holds my key: retired, stopping` };
  return { stop: false, why: `removed from committee.members; still answering for ${o.keyedOpenLoans ?? "an unknown number of"} open loan(s) whose escrow holds my key` };
}
