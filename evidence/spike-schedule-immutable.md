# Spike: the safety exit cannot be deleted, and one party cannot drain the escrow (Hedera testnet)

`scripts/probe-schedule-immutable.ts`, run once on Hedera **testnet** on 6 Dec 2026 at 00:55 UTC. It calls the code the run
uses: `createEscrow` (escrow key: 2 of [borrower, lender agent, committee 2-of-3]) and `createExit` (wait for expiry, no admin key,
paid by the escrow), both from `src/protocol.ts`.

Roles in this probe: the operator 0.0.11742468 plays the **borrower**. The lender agent is a new account, and the committee is
three fresh keys that sign nothing.

| Check | Result | Ledger record |
|---|---|---|
| The lender agent that created the exit tries to delete it (`ScheduleDelete`) | **SCHEDULE_IS_IMMUTABLE** (recorded at handle time; fee 0.0195 HBAR charged to the lender agent) | [tx 0.0.11754304@1796518536.310017581](https://hashscan.io/testnet/transaction/0.0.11754304@1796518536.310017581) |
| The lender agent alone moves 0.9 HBAR from the escrow to itself | **INVALID_SIGNATURE** (recorded at handle time; fee 0.0019 HBAR); the escrow still held 1 HBAR afterwards | [tx 0.0.11754304@1796518537.715676747](https://hashscan.io/testnet/transaction/0.0.11754304@1796518537.715676747) |
| The exit the delete was aimed at still ran at its expiry | executed at 1796518688.001542208; admin key none, wait for expiry true, payer the escrow 0.0.11754305 | [schedule 0.0.11754306](https://hashscan.io/testnet/schedule/0.0.11754306) |

This exit carried the lender agent's signature and the operator's. Here the operator is the borrower, so that is 2 of the
escrow's 3 keys, and the exit ran without any committee signature. In the e2e run, the operator is not an escrow key, so the exit
needs a committee threshold.

## Who signs a schedule: the usual client compared with a client that has no operator

The Hedera SDK signs every transaction it executes with the client's operator key, and a key that signs a `ScheduleCreate` also
counts as a signature on the scheduled transaction. In the e2e run, the operator is not an escrow key, so its signature cannot move
funds. It still shows in the schedule's signature list.

| Schedule | Created through | Signatures on it (mirror node) |
|---|---|---|
| [0.0.11754306](https://hashscan.io/testnet/schedule/0.0.11754306) | the usual client (`src/protocol.ts createExit`, operator set) | lender agent + operator 0.0.11742468 |
| [0.0.11754308](https://hashscan.io/testnet/schedule/0.0.11754308) | a client with no operator, the same exit signed by the lender agent only | lender agent |

A client with no operator ran on testnet in this probe only. The run's own exits and liquidations are now created through such a
client (`bareClient` in `src/hedera.ts`, used by `createExit` and `scheduleLiquidation` in `src/protocol.ts`). It ran in the
testnet run of 6 Dec 2026, 01:47 UTC (`evidence/e2e-testnet.txt`): the 4 signatures the mirror node lists on that run's
schedules (loan 1's exit [0.0.11754985](https://hashscan.io/testnet/schedule/0.0.11754985), loan 3's exit
[0.0.11755202](https://hashscan.io/testnet/schedule/0.0.11755202), the liquidations
[0.0.11755056](https://hashscan.io/testnet/schedule/0.0.11755056) and [0.0.11755195](https://hashscan.io/testnet/schedule/0.0.11755195))
are agent keys only; none is the run operator 0.0.11742468's key.

## Paying an EVM address credits the Hedera account behind it

The operator sent 0.01 HBAR to the lender agent's EVM address 0x0900871e7a3b33b5a7e00d05ed0d41bddc062326 (what an ENS addr record
holds). The mirror node shows account 0.0.11754304, the lender agent, credited:
[tx 0.0.11742468@1796518546.845116663](https://hashscan.io/testnet/transaction/0.0.11742468@1796518546.845116663).

## Cost

The successful run cost **3.3432 test HBAR**: the operator went from 143.47269695 to 140.12948247 HBAR, with the escrow and the
probe lender agent deleted and their HBAR returned. An earlier attempt failed: the lender agent's 1.5 HBAR did not cover the
escrow create. Its throwaway key was not saved, so that attempt cost 2.4730 test HBAR, of which 1.496 HBAR stays in account
0.0.11754301. The probe now funds the lender agent with 4 HBAR, writes the key to `PROBE_KEYS_FILE` before funding it, and deletes
its accounts in a `finally` block.
