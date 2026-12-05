// A committee round and a keeper liquidation, as the lender agent runs them: shared by the run script (scripts/e2e.ts) and the
// long-running lender agent (src/agents/lender-node.ts), so both send the oracles exactly the same requests.
//   runRound:  publish the snapshot on the lender agent's HCS topic, read each member's vote back from the member's OWN topic,
//              tally 2-of-3, apply the code gate (median breach or maturity), publish the outcome.
//   liquidate: schedule the atomic keeper transfer (lender agent + keeper sign), ask the voters to check and co-sign it,
//              wait until the network runs it on the committee threshold's signature.
import type { AccountId, TokenId, TopicId } from "@hashgraph/sdk";
import { hbarOf, log, type Party } from "./hedera.ts";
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
  const gate = isLiquidatable({ ltvNow: ltvMedian, liqLtv: loan.liqLtv, nowSec: Math.floor(Date.now() / 1000), maturitySec: loan.maturitySec });
  const cursors = await cursorsOf(members);
  const { source: _src, ...wire } = snap; // the venue data travels on HCS; the source label stays in the caller's log
  await publish(o.topic, o.lender, { type: "round", round, loan: loan.ens, members: members.map((m) => m.label), snap: wire });
  const ballots = await awaitVotes(members, round, cursors, o.timeoutMs);
  for (const b of ballots) log(`  ${b.label} ${b.oracle} (HCS ${members.find((m) => m.label === b.label)!.topic}${b.seq ? ` #${b.seq}` : ""}): ${String(b.vote).toUpperCase()} conf=${b.confidence ?? "-"} :: ${b.refused ? `REFUSED (${b.refused}) ` : ""}${b.reason}`);
  const t = tally(ballots.map((b) => ({ ...b, oracle: b.label })));
  const fixedRule = gate ? "liquidate" : "hold", vwapRule = ltvVwap >= loan.liqLtv ? "liquidate" : "hold";
  log(`  committee: ${t.decision} (signers: ${t.signers.join(", ") || "none"}); code gate (median breach or maturity) ${gate}; fixed median rule would ${fixedRule}, volume-weighted rule would ${vwapRule}`);
  await publish(o.topic, o.lender, { type: "committee", round, loan: loan.label, shock: o.kind, decision: t.decision, signers: t.signers,
    codeGateMedianBreach: gate, fixedMedianRuleWouldSay: fixedRule, volumeWeightedRuleWouldSay: vwapRule, votes: ballots.map((b) => `${b.label}:${b.vote}`).join(",") });
  return { t, gate, med, escrowBal, ballots, round, vwapRule, ltvMedian, ltvVwap };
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
