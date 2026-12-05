// Smoke test for a real network, ~2 HBAR: does an escrow-paid, admin-key-free schedule with waitForExpiry stay pending
// after it is fully signed, run at expiry with nobody online, and show up on the mirror node? Then sweep the escrow back.
//   HEDERA_NETWORK=testnet OPERATOR_KEY=... TESTNET_OPERATOR_ID=... npx tsx scripts/testnet-probe.ts
import { AccountDeleteTransaction, AccountCreateTransaction, Hbar, KeyList, PrivateKey, ScheduleCreateTransaction, ScheduleInfoQuery,
  Timestamp, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import { client, exec, hbarOf, link, linkOf, log, mirror, mirrorTx, network, operator, waitFor } from "../src/hedera.ts";
import { EXIT_FEE_RESERVE } from "../src/protocol.ts";
import { costTable, measureCosts } from "../src/costs.ts";

const H = 1e8, LEAD = Number(process.env.PROBE_EXIT_SECONDS ?? 90), COLLATERAL = Math.round(Number(process.env.PROBE_HBAR ?? 0.3) * H);
const lender = PrivateKey.generateECDSA(), oracles = [0, 1, 2].map(() => PrivateKey.generateECDSA());
const start = await hbarOf(operator.id);
log(`probe on ${network}: operator ${operator.id} has ${start / H} HBAR (${linkOf("account", operator.id)})`);

const key = new KeyList([operator.key.publicKey, lender.publicKey, new KeyList(oracles.map((k) => k.publicKey), 2)], 2);
const c = await exec(`create escrow (2-of-3) with ${COLLATERAL / H} HBAR`, new AccountCreateTransaction().setKeyWithoutAlias(key).setInitialBalance(Hbar.fromTinybars(COLLATERAL)).setAccountMemo("keyring-credit probe escrow"));
if (!c.ok) process.exit(1);
const escrow = c.receipt!.accountId!;
const amount = COLLATERAL - EXIT_FEE_RESERVE, expiry = Math.floor(Date.now() / 1000) + LEAD;
const inner = new TransferTransaction().addHbarTransfer(escrow, Hbar.fromTinybars(-amount)).addHbarTransfer(operator.id, Hbar.fromTinybars(amount));
const s = await exec(`schedule exit ${amount / H} HBAR at ${new Date(expiry * 1000).toISOString()} (waitForExpiry, no admin key, escrow pays)`,
  new ScheduleCreateTransaction().setScheduledTransaction(inner).setWaitForExpiry(true).setExpirationTime(new Timestamp(expiry, 0))
    .setPayerAccountId(escrow).setScheduleMemo("keyring-credit probe exit"), [lender, oracles[0], oracles[1]]);
if (!s.ok) process.exit(1);
const sid = s.receipt!.scheduleId!, stx = s.receipt!.scheduledTransactionId!.toString();
const info = await new ScheduleInfoQuery().setScheduleId(sid).execute(client);
log(`  schedule ${sid}: waitForExpiry=${info.waitForExpiry} executed=${info.executed ?? "no"} adminKey=${info.adminKey ? "yes" : "none"}`);
const b0 = await hbarOf(operator.id);
const early = await hbarOf(escrow);
log(`  fully signed, escrow still holds ${early / H} HBAR (not run early: ${early === COLLATERAL})`);
log(`  waiting ${LEAD}s with no transactions...`);
while (Date.now() < expiry * 1000) await new Promise((r) => setTimeout(r, 2000));
const t0 = Date.now();
// the operator pays small query fees too, so judge the payout by the escrow draining to its fee reserve
const paid = await waitFor("the exit to pay out", async () => (await hbarOf(escrow)) < COLLATERAL - amount + 1, 180_000);
log(`  escrow drained to its fee reserve ${((Date.now() - t0) / 1000).toFixed(1)}s after expiry; borrower (operator) +${((await hbarOf(operator.id)) - b0) / H} HBAR net of its own query fees`);
let rec: any = null;
const t1 = Date.now();
await waitFor("the mirror node to show the scheduled transfer", async () => !!(rec = (await mirrorTx(stx, true))[0]), 120_000);
if (rec) log(`  mirror: ${rec.result} at ${new Date(Number(rec.consensus_timestamp) * 1000).toISOString()}, fee ${rec.charged_tx_fee / H} HBAR paid by the escrow; seen ${((Date.now() - t1) / 1000).toFixed(1)}s after payout ${link(stx)}`);
const sched = (await mirror<any>(`/api/v1/schedules/${sid}`)).body;
log(`  mirror schedule: executed_timestamp=${sched?.executed_timestamp} wait_for_expiry=${sched?.wait_for_expiry}`);
const d = await exec("delete escrow (operator + lender agent sign), remainder to operator", new AccountDeleteTransaction().setAccountId(escrow)
  .setTransferAccountId(operator.id).setTransactionId(TransactionId.generate(operator.id)), [lender]);
const end = await hbarOf(operator.id);
log(`operator ${start / H} -> ${end / H} HBAR (probe cost ${(start - end) / H} HBAR)`);
const costs = await measureCosts([stx]);
if (costs) log(`\n${costTable(costs)}`);
log(paid && rec?.result === "SUCCESS" && d.ok ? "PROBE PASSED" : "PROBE FAILED");
client.close();
