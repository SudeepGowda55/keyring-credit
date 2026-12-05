// The whole "protocol": an escrow account keyed 2-of-3, and four native transactions. No contract, no pool.
import { AccountCreateTransaction, AccountId, AccountInfoQuery, Hbar, Key, KeyList, PrivateKey, PublicKey, ScheduleCreateTransaction,
  ScheduleInfoQuery, Timestamp, TokenId, TransactionId, TransactionRecordQuery, TransferTransaction } from "@hashgraph/sdk";
import { client, exec, log, Party } from "./hedera.ts";

// The escrow pays the exit's own fee at execution, so the exit cannot be for the full balance (probe: full-balance exit fails).
export const EXIT_FEE_RESERVE = Number(process.env.EXIT_FEE_RESERVE_TINYBAR ?? 5_000_000); // 0.05 HBAR

export type Agents = { lender: Party; oracles: Party[] };
export type Leg = { lender: AccountId; amount: number };

// borrower, lender agent, and the oracle committee (itself 2-of-3): any two of the three top-level keys can move funds.
export const escrowKey = (borrower: PublicKey, lender: PublicKey, oracles: PublicKey[]) =>
  new KeyList([borrower, lender, new KeyList(oracles, 2)], 2);

export async function createEscrow(borrower: Party, a: Agents) {
  const r = await exec("create escrow (2-of-3: borrower, lender agent, oracle committee 2-of-3)", new AccountCreateTransaction()
    .setKeyWithoutAlias(escrowKey(borrower.key.publicKey, a.lender.key.publicKey, a.oracles.map((o) => o.key.publicKey)))
    .setInitialBalance(new Hbar(0)).setStakedAccountId(borrower.id) // collateral keeps staking; rewards (if any) follow the borrower
    .setAccountMemo("keyring-credit escrow").setTransactionId(TransactionId.generate(a.lender.id)), [a.lender.key]);
  if (!r.ok) throw new Error(`escrow creation failed: ${r.status}`);
  return r.receipt!.accountId!;
}

// Borrower's safety exit: waits for expiry, no admin key (immutable), paid by the escrow itself.
// Lender agent + two oracles sign now, so it is complete but can only run at expiry.
export async function createExit(escrow: AccountId, borrower: AccountId, amount: number, expirySec: number, a: Agents) {
  const inner = new TransferTransaction().addHbarTransfer(escrow, Hbar.fromTinybars(-amount)).addHbarTransfer(borrower, Hbar.fromTinybars(amount));
  const r = await exec(`schedule safety exit ${amount / 1e8} HBAR at ${new Date(expirySec * 1000).toISOString()}`, new ScheduleCreateTransaction()
    .setScheduledTransaction(inner).setWaitForExpiry(true).setExpirationTime(new Timestamp(expirySec, 0)).setPayerAccountId(escrow)
    .setScheduleMemo("keyring-credit safety exit").setTransactionId(TransactionId.generate(a.lender.id)),
    [a.lender.key, a.oracles[0].key, a.oracles[1].key]);
  if (!r.ok) throw new Error(`exit schedule failed: ${r.status}`);
  log(`  exit schedule ${r.receipt!.scheduleId} (scheduled tx ${r.receipt!.scheduledTransactionId})`);
  return { scheduleId: r.receipt!.scheduleId!, scheduledTxId: r.receipt!.scheduledTransactionId! };
}

const fingerprint = (k: Key | null): string =>
  k instanceof KeyList ? `${k.threshold ?? k.toArray().length}of[${k.toArray().map(fingerprint).join(",")}]`
  : k instanceof PublicKey ? k.toStringRaw() : String(k);

// Borrower guardian: before signing the open, check on-chain that the escrow key and the exit are exactly what was promised.
export async function verifyBeforeOpen(o: { escrow: AccountId; borrower: Party; lender: PublicKey; oracles: PublicKey[];
  scheduleId: Parameters<ScheduleInfoQuery["setScheduleId"]>[0]; amount: number; expirySec: number }) {
  const problems: string[] = [];
  const acct = await new AccountInfoQuery().setAccountId(o.escrow).execute(client);
  if (fingerprint(acct.key) !== fingerprint(escrowKey(o.borrower.key.publicKey, o.lender, o.oracles))) problems.push("escrow key is not the promised 2-of-3");
  const s = await new ScheduleInfoQuery().setScheduleId(o.scheduleId).execute(client);
  if (s.adminKey) problems.push("exit has an admin key (could be deleted)");
  if (!s.waitForExpiry) problems.push("exit does not wait for expiry");
  if (s.payerAccountId?.toString() !== o.escrow.toString()) problems.push("exit is not paid by the escrow");
  if (s.expirationTime?.seconds.toNumber() !== o.expirySec) problems.push("exit expiry differs");
  const body = s.schedulableTransactionBody?.cryptoTransfer;
  const moves = (body?.transfers?.accountAmounts ?? []).map((x) => `${x.accountID?.accountNum}:${x.amount}`).sort().join(" ");
  const want = [`${o.escrow.num}:${-o.amount}`, `${o.borrower.id.num}:${o.amount}`].sort().join(" ");
  if (moves !== want || body?.tokenTransfers?.length) problems.push(`exit moves ${moves}, expected ${want}`);
  return problems;
}

// Open: ONE atomic transfer. Borrower HBAR -> escrow, and each lender's USDC -> borrower through its allowance.
// The lender agent is the spender, so it must be the payer (a third-party payer gets SPENDER_DOES_NOT_HAVE_ALLOWANCE).
export function openLoan(o: { usdc: TokenId; escrow: AccountId; borrower: Party; collateral: number; legs: Leg[]; a: Agents }) {
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.a.lender.id)).setTransactionMemo("keyring-credit open")
    .addHbarTransfer(o.borrower.id, Hbar.fromTinybars(-o.collateral)).addHbarTransfer(o.escrow, Hbar.fromTinybars(o.collateral));
  for (const l of o.legs) tx.addApprovedTokenTransfer(o.usdc, l.lender, -l.amount);
  tx.addTokenTransfer(o.usdc, o.borrower.id, o.legs.reduce((s, l) => s + l.amount, 0));
  return exec("OPEN (atomic: collateral in + approved USDC out)", tx, [o.a.lender.key, o.borrower.key]);
}

// Repay: ONE atomic transfer. Borrower USDC -> lenders, whole escrow balance -> borrower. Borrower + lender agent = 2 of 3.
export function repayLoan(o: { usdc: TokenId; escrow: AccountId; escrowBalance: number; borrower: Party; owed: Leg[]; lender: Party }) {
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.borrower.id)).setTransactionMemo("keyring-credit repay")
    .addHbarTransfer(o.escrow, Hbar.fromTinybars(-o.escrowBalance)).addHbarTransfer(o.borrower.id, Hbar.fromTinybars(o.escrowBalance))
    .addTokenTransfer(o.usdc, o.borrower.id, -o.owed.reduce((s, l) => s + l.amount, 0));
  for (const l of o.owed) tx.addTokenTransfer(o.usdc, l.lender, l.amount);
  return exec("REPAY (atomic: USDC to lenders + collateral home)", tx, [o.borrower.key, o.lender.key]);
}

// Liquidation: lender agent + the oracles that voted to liquidate (committee 2-of-3) = 2 of 3.
// The unseized remainder goes back to the borrower in the same transfer, so nothing is left stranded.
export function liquidateTransfer(o: { escrow: AccountId; liquidator: AccountId; borrower: AccountId; seize: number; toBorrower: number;
  lender: Party; oracleKeys: PrivateKey[] }) {
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.lender.id)).setTransactionMemo("keyring-credit liquidate")
    .addHbarTransfer(o.escrow, Hbar.fromTinybars(-(o.seize + o.toBorrower))).addHbarTransfer(o.liquidator, Hbar.fromTinybars(o.seize));
  if (o.toBorrower > 0) tx.addHbarTransfer(o.borrower, Hbar.fromTinybars(o.toBorrower));
  return exec("LIQUIDATE (escrow -> liquidator, remainder -> borrower)", tx, [o.lender.key, ...o.oracleKeys]);
}

// After expiry a schedule is gone (INVALID_SCHEDULE_ID), whether it succeeded or failed.
export async function scheduleGone(id: Parameters<ScheduleInfoQuery["setScheduleId"]>[0]) {
  try { await new ScheduleInfoQuery().setScheduleId(id).execute(client); return false; }
  catch (e: any) { if (e.status?.toString() === "INVALID_SCHEDULE_ID") return true; throw e; }
}

// For a schedule that ran, the record (kept ~3 min on a node) is the evidence. A failed exit against an empty escrow
// left no queryable record in our local runs, so for those the evidence is: schedule gone + borrower balance unchanged.
export async function scheduledOutcome(scheduledTxId: TransactionId) {
  const rec = await new TransactionRecordQuery().setTransactionId(scheduledTxId).setValidateReceiptStatus(false).setMaxAttempts(8).execute(client);
  return { status: rec.receipt.status.toString(), consensus: rec.consensusTimestamp.toDate().toISOString() };
}
