// Probe (Hedera TESTNET only): the two claims the design rests on, run against the shipped code path, plus two checks for the run.
//   1. The safety exit (src/protocol.ts createExit: waitForExpiry, no admin key, paid by the escrow) cannot be deleted by anyone,
//      the lender agent who created it included: ScheduleDelete -> SCHEDULE_IS_IMMUTABLE. It still runs at expiry.
//   2. One party alone cannot drain the escrow (src/protocol.ts createEscrow: 2 of [borrower, lender agent, committee k-of-n]):
//      a transfer signed by the lender agent alone -> INVALID_SIGNATURE.
//   3. A schedule created through a client with NO operator carries only the keys the code signs with; created through the usual
//      client, the operator's key is on it too (it signs every transaction it executes).
//   4. A transfer to an agent's EVM address (what its ENS addr record holds) credits the agent's Hedera account.
// Costs about 4 test HBAR in fees (two account creates, the escrow's nested key costing ~2, two schedule creates, small transfers);
// every account it makes is deleted at the end (also after a failure) and its HBAR returned to the operator.
// Run: NETWORK=testnet PROBE_KEYS_FILE=<a git-ignored path> npx tsx scripts/probe-schedule-immutable.ts
import { AccountDeleteTransaction, AccountId, Client, Hbar, PrivateKey, ScheduleCreateTransaction, ScheduleDeleteTransaction, Timestamp,
  TransactionId, TransferTransaction, type Transaction } from "@hashgraph/sdk";
import { exec, hbarOf, link, linkOf, log, mirrorTx, network, newAccount, operator, sleep, waitMirror } from "../src/hedera.ts";
import { createEscrow, createExit, scheduleSignatures } from "../src/protocol.ts";
import type { Directory } from "../src/ens.ts";
import { writeFileSync } from "node:fs";

if (network !== "testnet") throw new Error("this probe runs on Hedera testnet only");
const H = 1e8;
const lines: string[] = [];
const say = (s: string) => { log(s); lines.push(s); };

// A client with no operator: it signs nothing by itself. Freeze, sign with exactly the given keys, execute.
const bare = Client.forTestnet().setDefaultMaxTransactionFee(new Hbar(20));
async function execBare(label: string, tx: Transaction, signers: PrivateKey[]) {
  try {
    tx.freezeWith(bare);
    for (const k of signers) await tx.sign(k);
    const resp = await tx.execute(bare);
    const txId = resp.transactionId.toString();
    const rc = await resp.getReceipt(bare);
    log(`${label}: ${rc.status} (${link(txId)})`);
    return { ok: true, status: rc.status.toString(), txId, receipt: rc };
  } catch (e: any) {
    const txId = e.transactionId?.toString();
    log(`${label}: ${e.status?.toString() ?? e.message}${txId ? ` (${link(txId)})` : ""}`);
    return { ok: false, status: e.status?.toString() ?? e.message, txId, precheck: e.constructor?.name === "PrecheckStatusError", receipt: null };
  }
}
const short = (raw: string) => `${raw.slice(0, 10)}...`;

const op0 = await hbarOf(operator.id);
say(`operator ${operator.id}: ${op0 / H} HBAR before the probe`);
// roles: the lender agent gets an account (it pays for the schedules); the operator plays the borrower; the committee is three keys
const lenderKey = PrivateKey.generateECDSA(), committee = [0, 1, 2].map(() => PrivateKey.generateECDSA());
// the throwaway key is written to KEYS_FILE (git-ignored location of your choice) before any HBAR is sent, so a crash strands nothing
const keysFile = process.env.PROBE_KEYS_FILE;
const lender = await newAccount("probe lender agent", 4, lenderKey, (k) => { if (keysFile) writeFileSync(keysFile, JSON.stringify({ lender: k.toStringDer() })); }, true); // an escrow create (nested KeyList) costs ~2 HBAR
let escrowId: AccountId | null = null;
try {
say(`lender agent ${lender.id} (EVM alias 0x${lenderKey.publicKey.toEvmAddress()}) ${linkOf("account", lender.id)}`);
const dir = { parent: "probe", lender: { name: "lender (probe key)", publicKey: lenderKey.publicKey.toStringDer() },
  committee: { threshold: 2, members: committee.map((k) => ({ publicKey: k.publicKey.toStringDer() })) } } as unknown as Directory;
const escrow = escrowId = await createEscrow(operator, dir, lender);
await exec("fund the escrow with 1 HBAR (the collateral)", new TransferTransaction().addHbarTransfer(operator.id, Hbar.fromTinybars(-H)).addHbarTransfer(escrow, Hbar.fromTinybars(H)));
say(`escrow ${escrow}: key 2 of [borrower = ${operator.id}'s key, lender agent, committee 2-of-3] ${linkOf("account", escrow)}`);

// 1. the exit, created by the shipped createExit (through the usual client, so the operator, here the borrower, signs it too)
const expirySec = Math.floor(Date.now() / 1000) + 150;
const exit = await createExit(escrow, operator.id, H / 2, expirySec, lender, []);
say(`safety exit ${exit.scheduleId}: 0.5 HBAR escrow -> borrower at ${new Date(expirySec * 1000).toISOString()}, no admin key ${linkOf("schedule", exit.scheduleId)}`);
const del = await execBare(`lender agent deletes the exit ${exit.scheduleId}`, new ScheduleDeleteTransaction().setScheduleId(exit.scheduleId)
  .setTransactionId(TransactionId.generate(lender.id)), [lenderKey]);
say(`ScheduleDelete ${exit.scheduleId}, signed by the lender agent that created it: ${del.status}${del.txId && !del.precheck ? ` ${link(del.txId)}` : " (refused at precheck: no record on the ledger)"}`);

// 2. one party alone tries to move the collateral
const drain = await execBare("lender agent alone moves 0.9 HBAR escrow -> itself", new TransferTransaction().addHbarTransfer(escrow, Hbar.fromTinybars(-0.9 * H))
  .addHbarTransfer(lender.id, Hbar.fromTinybars(0.9 * H)).setTransactionId(TransactionId.generate(lender.id)), [lenderKey]);
say(`one-party drain (escrow -> lender agent, signed by the lender agent only): ${drain.status}${drain.txId && !drain.precheck ? ` ${link(drain.txId)}` : " (refused at precheck: no record on the ledger)"}`);
const left = await hbarOf(escrow);
say(`escrow still holds ${left / H} HBAR`);

// 3. who signed: the shipped path (usual client) vs a client with no operator
const viaBare = await execBare("the same exit, created through a client with no operator", new ScheduleCreateTransaction()
  .setScheduledTransaction(new TransferTransaction().addHbarTransfer(escrow, Hbar.fromTinybars(-H / 2)).addHbarTransfer(operator.id, Hbar.fromTinybars(H / 2)))
  .setWaitForExpiry(true).setExpirationTime(new Timestamp(expirySec + 5, 0)).setPayerAccountId(escrow).setScheduleMemo("keyring-credit safety exit (probe, no operator)")
  .setTransactionId(TransactionId.generate(lender.id)), [lenderKey]);
const bareId = viaBare.receipt?.scheduleId ?? null;
await sleep(6000);
const who = (s: { signers: { raw: string }[] }) => s.signers.map((x) => x.raw === lenderKey.publicKey.toStringRaw() ? "lender agent"
  : x.raw === operator.key.publicKey.toStringRaw() ? `operator ${operator.id}` : short(x.raw)).join(" + ") || "none";
const s1 = await scheduleSignatures(exit.scheduleId);
say(`signatures on ${exit.scheduleId} (usual client): ${who(s1)}`);
if (bareId) { const s2 = await scheduleSignatures(bareId); say(`signatures on ${bareId} (client with no operator): ${who(s2)} ${linkOf("schedule", bareId)}`); }

// 4. pay the lender agent at its EVM address, as an ENS addr record would give it
const fee = await exec("operator pays 0.01 HBAR to the lender agent's EVM address", new TransferTransaction().addHbarTransfer(operator.id, Hbar.fromTinybars(-1_000_000))
  .addHbarTransfer(AccountId.fromEvmAddress(0, 0, `0x${lenderKey.publicKey.toEvmAddress()}`), Hbar.fromTinybars(1_000_000)));
if (fee.txId) {
  await waitMirror(fee.txId);
  const credited = ((await mirrorTx(fee.txId))[0]?.transfers ?? []).filter((t: any) => t.amount === 1_000_000).map((t: any) => t.account);
  say(`transfer to 0x${lenderKey.publicKey.toEvmAddress()} credited ${credited.join(", ") || "nobody"} (the lender agent is ${lender.id}) ${link(fee.txId)}`);
}

// the immutable exit still runs at expiry (the borrower's key is on it with the lender agent's: 2 of 3)
say(`waiting for the exit's expiry ...`);
while (Date.now() < (expirySec + 10) * 1000) await sleep(3000);
let ran: string | null = null;
for (let i = 0; i < 20 && !ran; i++) { ran = (await scheduleSignatures(exit.scheduleId)).executedAt; if (!ran) await sleep(3000); }
say(`exit ${exit.scheduleId} ${ran ? `ran at ${ran}` : "has not run"} (the delete attempt changed nothing)`);

} finally {
  // clean up: the borrower + lender agent close the escrow (2 of 3), the lender agent's account is deleted; everything to the operator
  if (escrowId) await exec("close the escrow (borrower + lender agent: 2 of 3)", new AccountDeleteTransaction().setAccountId(escrowId).setTransferAccountId(operator.id)
    .setTransactionId(TransactionId.generate(operator.id)), [lenderKey]);
  await exec("delete the probe lender agent", new AccountDeleteTransaction().setAccountId(lender.id).setTransferAccountId(operator.id)
    .setTransactionId(TransactionId.generate(lender.id)), [lenderKey]);
}
const op1 = await hbarOf(operator.id);
say(`operator ${operator.id}: ${op1 / H} HBAR after the probe: it cost ${((op0 - op1) / H).toFixed(4)} HBAR`);
console.log("\n" + lines.join("\n"));
bare.close();
process.exit(0);
