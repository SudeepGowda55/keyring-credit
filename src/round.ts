// A committee round and a keeper liquidation, as the lender agent runs them: shared by the run script (scripts/e2e.ts) and the
// long-running lender agent (src/agents/lender-node.ts), so both send the oracles exactly the same requests.
//   runRound:  publish the snapshot on the lender agent's HCS topic, read each member's vote back from the member's OWN topic,
//              tally 2-of-3, apply the code gate (median breach or maturity), publish the outcome.
//   liquidate: schedule the atomic keeper transfer (lender agent + keeper sign), ask the voters to check and co-sign it,
//              wait until the network runs it on the committee threshold's signature.
//   payViaEns: pay agents by their ENS names (ENSIP-31 payment preference + ENSIP-11 addr, resolved at payment time), and read
//              the receivers back from the ledger.
import { AccountId, Hbar, TransactionId, TransactionRecordQuery, TransferTransaction, type TokenId, type TopicId } from "@hashgraph/sdk";
import { client, exec, hbarOf, log, mirrorBase, mirrorTx, waitMirror, type Party } from "./hedera.ts";
import type { PaymentTarget } from "./ens.ts";
import { publish } from "./hcs.ts";
import { awaitSignatures, awaitVotes, cursorsOf, type Member } from "./coordinator.ts";
import { scheduleLiquidation, type Leg } from "./protocol.ts";
import { isLiquidatable, liquidationPlan, ltvOf, tally } from "./math.ts";
import { median, vwap, type Snapshot } from "./market.ts";
import { KEEPER_BUFFER_BPS } from "./agents/liquidator.ts";

export type RoundLoan = { ens: string; label: string; escrow: AccountId | string; debt: number; liqLtv: number; maturitySec: number };

export async function runRound(o: { lender: Party; topic: TopicId; loan: RoundLoan; members: Member[]; snap: Snapshot; round: string; kind: string; timeoutMs?: number }) {
  const { loan, members, snap, round } = o;
  const escrowBal = await hbarOf(loan.escrow);
  const med = median(Object.values(snap.venues));
  const ltvMedian = ltvOf(loan.debt, escrowBal, med), ltvVwap = ltvOf(loan.debt, escrowBal, vwap(snap));
  const nowSec = Math.floor(Date.now() / 1000);
  const gate = isLiquidatable({ ltvNow: ltvMedian, liqLtv: loan.liqLtv, nowSec, maturitySec: loan.maturitySec });
  // what opened the gate: the median price past the line, the loan's maturity, or both (a matured loan is not a price breach)
  const priceBreach = ltvMedian >= loan.liqLtv, matured = nowSec >= loan.maturitySec;
  const gateOpenedBy = priceBreach && matured ? "price-breach+maturity" : priceBreach ? "price-breach" : matured ? "maturity" : null;
  const cursors = await cursorsOf(members);
  const { source: _src, ...wire } = snap; // the venue data travels on HCS; the source label stays in the caller's log
  await publish(o.topic, o.lender, { type: "round", round, loan: loan.ens, members: members.map((m) => m.label), snap: wire });
  const ballots = await awaitVotes(members, round, cursors, o.timeoutMs);
  for (const b of ballots) log(`  ${b.label} ${b.oracle} (HCS ${members.find((m) => m.label === b.label)!.topic}${b.seq ? ` #${b.seq}` : ""}): ${String(b.vote).toUpperCase()} conf=${b.confidence ?? "-"} :: ${b.refused ? `REFUSED (${b.refused}) ` : ""}${b.reason}`);
  const t = tally(ballots.map((b) => ({ ...b, oracle: b.label })));
  // the fixed price rules look at price only: at maturity with no breach they would hold (the gate is open for the default, not the price)
  const fixedRule = priceBreach ? "liquidate" : "hold", vwapRule = ltvVwap >= loan.liqLtv ? "liquidate" : "hold";
  log(`  committee: ${t.decision} (signers: ${t.signers.join(", ") || "none"}); code gate (median breach or maturity) ${gate}${gateOpenedBy ? ` [opened by ${gateOpenedBy}]` : ""}; ` +
    `fixed median-price rule would ${fixedRule}, volume-weighted rule would ${vwapRule}`);
  // codeGateMedianBreach keeps its name for readers of earlier runs: it is the whole code gate (median breach OR maturity); gateOpenedBy says which
  await publish(o.topic, o.lender, { type: "committee", round, loan: loan.label, shock: o.kind, decision: t.decision, signers: t.signers,
    codeGateMedianBreach: gate, gateOpenedBy, medianPriceBreach: priceBreach, fixedMedianRuleWouldSay: fixedRule, volumeWeightedRuleWouldSay: vwapRule,
    votes: ballots.map((b) => `${b.label}:${b.vote}`).join(",") });
  return { t, gate, gateOpenedBy, med, escrowBal, ballots, round, vwapRule, ltvMedian, ltvVwap };
}

export async function liquidate(o: { lender: Party; keeper: Party; topic: TopicId; keeperTopic?: TopicId | null; usdc: TokenId;
  loan: { ens: string; label: string; escrow: AccountId; borrower: AccountId; debt: number; owed: Leg[] };
  round: string; signers: string[]; price: number; escrowBal: number; timeoutMs?: number; trigger?: string; deferKeeperMessage?: boolean }) {
  const tag = o.trigger ? { trigger: o.trigger } : {}; // e.g. "maturity default", carried on both HCS messages
  const plan = liquidationPlan({ debtUsdc: o.loan.debt, escrowTinybar: o.escrowBal, price: o.price, bufferBps: KEEPER_BUFFER_BPS });
  const sched = await scheduleLiquidation({ escrow: o.loan.escrow, borrower: o.loan.borrower, ...plan, lender: o.lender, keeper: o.keeper, usdc: o.usdc, owed: o.loan.owed });
  await publish(o.topic, o.lender, { type: "sign-liquidation", round: o.round, loan: o.loan.ens, scheduleId: sched.scheduleId.toString(),
    seizeHbar: plan.seize / 1e8, toBorrowerHbar: plan.toBorrower / 1e8, price: o.price, signers: o.signers, ...tag });
  const sig = await awaitSignatures(sched.scheduleId, [], { untilExecuted: true, timeoutMs: o.timeoutMs ?? 240_000 });
  // the keeper's own record of the liquidation (the keeper pays its HCS fee). deferKeeperMessage: the caller publishes it later
  // with announce(), e.g. after checking the keeper's balance moved by exactly the seizure
  const announce = async () => { if (sig.executedAt && o.keeperTopic)
    await publish(o.keeperTopic, o.keeper, { type: "liquidation", loan: o.loan.label, ...tag, schedule: sched.scheduleId.toString(), seizedHbar: plan.seize / 1e8, priceUsed: o.price,
      returnedHbarToBorrower: plan.toBorrower / 1e8, paidLendersUsdc: o.loan.owed.map((l) => l.amount / 1e6), venue: "keeper float, one atomic scheduled transfer (no DEX)" }); };
  if (!o.deferKeeperMessage) await announce();
  return { plan, sched, sig, announce };
}

/** Pays each agent `tinybarEach` HBAR in ONE transfer from `payer`, to the address its ENS name resolved to at payment time
 *  (`targets`: src/ens.ts paymentTarget, ENSIP-31 preference + ENSIP-11 addr on the agent's Hedera chain). The transfer credits
 *  the addr itself (an EVM address; the network maps it to the account it belongs to), not an account id passed in. The receivers
 *  are then read back from the ledger (mirror node off-local, the transaction record locally): `credited` maps account -> tinybar. */
export async function payViaEns(o: { payer: Party; targets: PaymentTarget[]; tinybarEach: number; label: string; memo?: string }) {
  for (const t of o.targets) if (t.asset.kind !== "native") throw new Error(`${t.name} prefers a token on chain ${t.chainId}; this payment is native HBAR`);
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.payer.id)).setTransactionMemo(o.memo ?? "keyring-credit fee, paid via ENS")
    .addHbarTransfer(o.payer.id, Hbar.fromTinybars(-o.tinybarEach * o.targets.length));
  for (const t of o.targets) tx.addHbarTransfer(AccountId.fromEvmAddress(0, 0, t.addr), Hbar.fromTinybars(o.tinybarEach));
  const r = await exec(o.label, tx, [o.payer.key]);
  const credited = new Map<string, number>();
  if (r.ok && r.txId) {
    if (mirrorBase) {
      await waitMirror(r.txId);
      const row = (await mirrorTx(r.txId)).find((x: any) => !x.scheduled);
      for (const x of row?.transfers ?? []) credited.set(String(x.account), (credited.get(String(x.account)) ?? 0) + Number(x.amount));
    } else {
      const rec = await new TransactionRecordQuery().setTransactionId(TransactionId.fromString(r.txId)).execute(client);
      for (const x of rec.transfers) credited.set(x.accountId.toString(), (credited.get(x.accountId.toString()) ?? 0) + x.amount.toTinybars().toNumber());
    }
  }
  return { ...r, credited };
}
