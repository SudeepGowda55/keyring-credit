// The whole "protocol": an escrow account keyed 2-of-3, and a handful of native transactions. No contract, no pool.
// Who the lender agent and the committee are (keys, accounts, threshold) comes from the ENS directory, never from code.
import { AccountCreateTransaction, AccountId, AccountInfoQuery, Hbar, Key, KeyList, PrivateKey, PublicKey, ScheduleCreateTransaction,
  ScheduleInfoQuery, Timestamp, TokenId, TransactionId, TransactionRecordQuery, TransferTransaction } from "@hashgraph/sdk";
import { bareClient, client, exec, log, mirror, mirrorBase, mirrorTx, Party } from "./hedera.ts";
import type { Directory } from "./ens.ts";
import { identityProblems } from "./identity.ts";
import { exitSignatureProblems } from "./exitcheck.ts";
import { guardianExitProblems, keyFingerprint, OPEN_MEMO, openMemo, openTxFromMirror, repaymentOf, repayMemo, scheduleFacts, type OpenTx, type Repayment } from "./checks.ts";
import type { Owed } from "./math.ts";
export { MIN_EXIT_LEAD_SECONDS, openMessage, repayMemo } from "./checks.ts";

// The escrow pays the exit's own fee at execution, so the exit cannot be for the full balance (probe: full-balance exit fails).
export const EXIT_FEE_RESERVE = Number(process.env.EXIT_FEE_RESERVE_TINYBAR ?? 5_000_000); // 0.05 HBAR

export type Leg = { lender: AccountId; amount: number };

// borrower, lender agent, and the oracle committee (itself k-of-n, both from ENS): any two of the three top-level keys can move funds.
export const escrowKey = (borrower: PublicKey, lender: PublicKey, oracles: PublicKey[], threshold: number) =>
  new KeyList([borrower, lender, new KeyList(oracles, threshold)], 2);
export const keyFromDirectory = (borrower: PublicKey, dir: Directory) =>
  escrowKey(borrower, PublicKey.fromString(dir.lender.publicKey), dir.committee.members.map((m) => PublicKey.fromString(m.publicKey)), dir.committee.threshold);

export async function createEscrow(borrower: Party, dir: Directory, payer: Party) {
  const r = await exec(`create escrow (2-of-3: borrower, ${dir.lender.name}, committee ${dir.committee.threshold}-of-${dir.committee.members.length} from ENS)`,
    new AccountCreateTransaction().setKeyWithoutAlias(keyFromDirectory(borrower.key.publicKey, dir))
      .setInitialBalance(new Hbar(0)).setStakedAccountId(borrower.id) // collateral keeps staking; rewards (if any) follow the borrower
      .setAccountMemo("keyring-credit escrow").setTransactionId(TransactionId.generate(payer.id)), [payer.key]);
  if (!r.ok) throw new Error(`escrow creation failed: ${r.status}`);
  return r.receipt!.accountId!;
}

// Borrower's safety exit: waits for expiry, no admin key (immutable), paid by the escrow itself.
// The lender agent + enough committee members sign now, so it is complete but can only run at expiry.
export async function createExit(escrow: AccountId, borrower: AccountId, amount: number, expirySec: number, lender: Party, committeeSigners: Party[]) {
  const inner = new TransferTransaction().addHbarTransfer(escrow, Hbar.fromTinybars(-amount)).addHbarTransfer(borrower, Hbar.fromTinybars(amount));
  const r = await exec(`schedule safety exit ${amount / 1e8} HBAR at ${new Date(expirySec * 1000).toISOString()}`, new ScheduleCreateTransaction()
    .setScheduledTransaction(inner).setWaitForExpiry(true).setExpirationTime(new Timestamp(expirySec, 0)).setPayerAccountId(escrow)
    .setScheduleMemo("keyring-credit safety exit").setTransactionId(TransactionId.generate(lender.id)),
    [lender.key, ...committeeSigners.map((o) => o.key)], bareClient); // no operator: the exit carries only these signatures
  if (!r.ok) throw new Error(`exit schedule failed: ${r.status}`);
  log(`  exit schedule ${r.receipt!.scheduleId} (scheduled tx ${r.receipt!.scheduledTransactionId})`);
  return { scheduleId: r.receipt!.scheduleId!, scheduledTxId: r.receipt!.scheduledTransactionId! };
}

// Borrower guardian: resolves the ENS directory itself and, before signing the open, checks on-chain that the escrow key
// is exactly the one ENS publishes and that the exit is exactly what was promised and already signed by enough agents to run.
export async function verifyBeforeOpen(o: { escrow: AccountId; borrower: Party; dir: Directory;
  scheduleId: Parameters<ScheduleInfoQuery["setScheduleId"]>[0]; amount: number; expirySec: number }) {
  const problems: string[] = [];
  const acct = await new AccountInfoQuery().setAccountId(o.escrow).execute(client);
  if (keyFingerprint(acct.key) !== keyFingerprint(keyFromDirectory(o.borrower.key.publicKey, o.dir))) problems.push(`escrow key is not the key ENS publishes for ${o.dir.parent}`);
  const s = await new ScheduleInfoQuery().setScheduleId(o.scheduleId).execute(client);
  problems.push(...guardianExitProblems(scheduleFacts(s), { escrow: o.escrow.toString(), borrower: o.borrower.id.toString(), amount: o.amount,
    expirySec: o.expirySec, nowSec: Date.now() / 1000 })); // pure: src/checks.ts, unit-tested in test/guards.test.ts
  // the exit must already carry the lender agent's and a committee threshold's signatures, or it fails at expiry
  const signed = (s.signers?.toArray() ?? []).filter((k): k is PublicKey => k instanceof PublicKey).map((k) => k.toStringRaw());
  problems.push(...exitSignatureProblems(signed, o.dir));
  problems.push(...(await identityProblems(o.dir)).problems); // every agent's HCS-14 identity points back to its ENS name
  return problems;
}

// Open: ONE atomic transfer. Borrower HBAR -> escrow, and each lender's USDC -> borrower through its allowance.
// The lender agent is the spender, so it must be the payer (a third-party payer gets SPENDER_DOES_NOT_HAVE_ALLOWANCE).
// `terms`: written into the memo (src/checks.ts openMemo), so the borrower's signature covers them and the oracles compare them.
export function openLoan(o: { usdc: TokenId; escrow: AccountId; borrower: Party; collateral: number; legs: Leg[]; lender: Party;
  terms?: { ltv: number; liqLtv: number; aprPct: number; termDays: number } }) {
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.lender.id)).setTransactionMemo(o.terms ? openMemo(o.terms) : OPEN_MEMO)
    .addHbarTransfer(o.borrower.id, Hbar.fromTinybars(-o.collateral)).addHbarTransfer(o.escrow, Hbar.fromTinybars(o.collateral));
  for (const l of o.legs) tx.addApprovedTokenTransfer(o.usdc, l.lender, -l.amount);
  tx.addTokenTransfer(o.usdc, o.borrower.id, o.legs.reduce((s, l) => s + l.amount, 0));
  return exec("OPEN (atomic: collateral in + approved USDC out)", tx, [o.lender.key, o.borrower.key]);
}

// Repay: ONE atomic transfer. Borrower USDC -> lenders, whole escrow balance -> borrower. Borrower + lender agent = 2 of 3.
// The memo names the escrow (src/checks.ts repayMemo), so the agents count this payment for this loan only.
export function repayLoan(o: { usdc: TokenId; escrow: AccountId; escrowBalance: number; borrower: Party; owed: Leg[]; lender: Party }) {
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.borrower.id)).setTransactionMemo(repayMemo(o.escrow.toString()))
    .addHbarTransfer(o.escrow, Hbar.fromTinybars(-o.escrowBalance)).addHbarTransfer(o.borrower.id, Hbar.fromTinybars(o.escrowBalance))
    .addTokenTransfer(o.usdc, o.borrower.id, -o.owed.reduce((s, l) => s + l.amount, 0));
  for (const l of o.owed) tx.addTokenTransfer(o.usdc, l.lender, l.amount);
  return exec("REPAY (atomic: USDC to lenders + collateral home)", tx, [o.borrower.key, o.lender.key]);
}

// Liquidation, ONE atomic transfer with no DEX: the keeper pays the lenders what they are owed from its own USDC float and
// takes just enough HBAR (debt + buffer at the committee's price); the rest goes straight back to the borrower.
// It is created as a SCHEDULE signed by the lender agent and the keeper; each oracle that voted liquidate adds its own signature
// from its own process (ScheduleSign) after checking the transfer itself. The network runs it the moment the committee
// threshold is reached (lender agent + committee k-of-n = 2 of the escrow's 3 keys), and not one signature earlier.
export type LiquidationArgs = { escrow: AccountId; borrower: AccountId; seize: number; toBorrower: number; lender: Party; keeper: Party; usdc: TokenId; owed: Leg[] };
export function liquidationBody(o: LiquidationArgs) {
  const tx = new TransferTransaction().setTransactionMemo("keyring-credit liquidate")
    .addHbarTransfer(o.escrow, Hbar.fromTinybars(-(o.seize + o.toBorrower))).addHbarTransfer(o.keeper.id, Hbar.fromTinybars(o.seize));
  if (o.toBorrower > 0) tx.addHbarTransfer(o.borrower, Hbar.fromTinybars(o.toBorrower));
  tx.addTokenTransfer(o.usdc, o.keeper.id, -o.owed.reduce((s, l) => s + l.amount, 0));
  for (const l of o.owed) tx.addTokenTransfer(o.usdc, l.lender, l.amount);
  return tx;
}
export async function scheduleLiquidation(o: LiquidationArgs) {
  const r = await exec("schedule LIQUIDATION (escrow HBAR -> keeper, keeper USDC -> lenders, remainder -> borrower), signed by lender agent + keeper",
    new ScheduleCreateTransaction().setScheduledTransaction(liquidationBody(o)).setPayerAccountId(o.lender.id).setScheduleMemo("keyring-credit liquidation")
      .setTransactionId(TransactionId.generate(o.lender.id)), [o.lender.key, o.keeper.key], bareClient); // no operator: only the lender agent + keeper sign
  if (!r.ok) throw new Error(`liquidation schedule failed: ${r.status}`);
  return { scheduleId: r.receipt!.scheduleId!, scheduledTxId: r.receipt!.scheduledTransactionId! };
}

/** The open transaction as the ledger recorded it (src/checks.ts bindLoan checks the lender agent's open message against it).
 *  Off-local: the mirror node. Local (no mirror): the node's transaction record, which it keeps only ~3 minutes. */
export async function openTxFacts(txId: string): Promise<OpenTx | null> {
  if (mirrorBase) {
    const t = (await mirrorTx(txId)).find((x: any) => !x.scheduled);
    return t ? openTxFromMirror(t) : null;
  }
  const rec = await new TransactionRecordQuery().setTransactionId(TransactionId.fromString(txId)).setValidateReceiptStatus(false).execute(client);
  const tokens: OpenTx["tokens"] = [];
  for (const [token, m] of rec.tokenTransfers) for (const [acct, amt] of m) tokens.push({ token: token.toString(), acct: acct.toString(), amount: Number(amt) });
  return { txId, result: rec.receipt.status.toString(), memo: rec.transactionMemo, consensus: `${rec.consensusTimestamp.seconds}.${String(rec.consensusTimestamp.nanos).padStart(9, "0")}`,
    hbar: rec.transfers.map((t) => ({ acct: t.accountId.toString(), amount: t.amount.toTinybars().toNumber() })), tokens };
}

/** What the borrower has paid back on ONE loan since its open (consensus timestamp "sec.nanos"), per lender (src/checks.ts
 *  repaymentOf: only payments tagged to `escrow` count), from the mirror node's record of every transaction the borrower took
 *  part in. null where there is no mirror node (local) or it cannot be read. */
export async function loanRepayment(o: { borrower: string; token: string; owed: Owed; escrow: string; sinceConsensus: string }): Promise<Repayment | null> {
  const rows = await borrowerRows(o.borrower, o.sinceConsensus);
  return rows && repaymentOf(rows, o);
}
/** Micro-USDC counted toward the loan's owed legs (loanRepayment().paidUsdc). Without `escrow`, every payment from the borrower
 *  to these lenders since the open counts: right only when the borrower has no other loan with them. */
export async function borrowerRepaidUsdc(o: { borrower: string; token: string; owed: Owed; sinceConsensus: string; escrow?: string }): Promise<number | null> {
  const rows = await borrowerRows(o.borrower, o.sinceConsensus);
  return rows && repaymentOf(rows, { ...o, escrow: o.escrow ?? null }).paidUsdc;
}
async function borrowerRows(borrower: string, sinceConsensus: string): Promise<any[] | null> {
  if (!mirrorBase) return null;
  const rows: any[] = [];
  let path: string | null = `/api/v1/transactions?account.id=${borrower}&timestamp=gt:${sinceConsensus}&order=asc&limit=100`;
  for (let page = 0; path && page < 20; page++) {
    const r: { status: number; body: any } = await mirror<any>(path);
    if (r.status !== 200 || !r.body) return null;
    rows.push(...(r.body.transactions ?? []));
    path = r.body.links?.next ?? null;
  }
  if (path) return null; // more than 2000 transactions: do not guess
  return rows;
}

/** Who has signed a schedule and when it ran: the mirror node off-local (free, with timestamps), the network locally. */
export async function scheduleSignatures(id: { toString(): string }) {
  if (mirrorBase) {
    const s = (await mirror<any>(`/api/v1/schedules/${id}`)).body;
    return { signers: (s?.signatures ?? []).map((x: any) => ({ raw: Buffer.from(x.public_key_prefix, "base64").toString("hex"), at: String(x.consensus_timestamp) })) as { raw: string; at: string }[],
      executedAt: (s?.executed_timestamp as string | null) ?? null, deleted: !!s?.deleted };
  }
  try {
    const s = await new ScheduleInfoQuery().setScheduleId(id.toString()).execute(client);
    return { signers: (s.signers?.toArray() ?? []).filter((k): k is PublicKey => k instanceof PublicKey).map((k) => ({ raw: k.toStringRaw(), at: "" })),
      executedAt: s.executed ? s.executed.toDate().toISOString() : null, deleted: !!s.deleted };
  } catch (e: any) { if (e.status?.toString() === "INVALID_SCHEDULE_ID") return { signers: [], executedAt: "gone", deleted: false }; throw e; }
}

// A schedule is done once it ran or expired: locally it disappears (INVALID_SCHEDULE_ID); elsewhere it may stay queryable as executed.
export async function scheduleDone(id: Parameters<ScheduleInfoQuery["setScheduleId"]>[0]) {
  try { const s = await new ScheduleInfoQuery().setScheduleId(id).execute(client); return !!(s.executed || s.deleted); }
  catch (e: any) { if (e.status?.toString() === "INVALID_SCHEDULE_ID") return true; throw e; }
}

// How the exit ended. Testnet/mainnet: the mirror node's record of the scheduled transaction. Local (no mirror):
// the node's record, kept ~3 min. A failed exit against an empty escrow left no queryable local record.
export async function scheduledOutcome(scheduledTxId: TransactionId, scheduleId?: { toString(): string }) {
  if (mirrorBase) {
    for (let i = 0; i < 40; i++) {
      const t = (await mirrorTx(scheduledTxId.toString(), true))[0];
      if (t) return { status: String(t.result), consensus: new Date(Number(t.consensus_timestamp) * 1000).toISOString(), fee: Number(t.charged_tx_fee) };
      if (scheduleId) { const s = await mirror<any>(`/api/v1/schedules/${scheduleId}`); if (s.body?.deleted) return { status: "DELETED", consensus: "", fee: 0 }; }
      await new Promise((r) => setTimeout(r, 3000));
    }
    return { status: "NOT_ON_MIRROR", consensus: "", fee: 0 };
  }
  const rec = await new TransactionRecordQuery().setTransactionId(scheduledTxId).setValidateReceiptStatus(false).setMaxAttempts(8).execute(client);
  return { status: rec.receipt.status.toString(), consensus: rec.consensusTimestamp.toDate().toISOString(), fee: rec.transactionFee.toTinybars().toNumber() };
}
