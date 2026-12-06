# What a run costs (measured)

Moved here from the README. Numbers are from the testnet run of 6 Dec 2026, 01:47 UTC (run directory
`runs/2026-12-06T01-47-33-926Z`).

Fees from the mirror node's `charged_tx_fee`, per type, for the transactions the run itself submitted in the testnet run
above (`src/costs.ts`, `evidence/costs-testnet.md`, $0.05324/HBAR). Failed transactions are charged too and are included.

| transaction | count | HBAR | HBAR each |
|---|---:|---:|---:|
| account create (agents, lenders, borrowers, KeyList escrows) | 16 | 18.7523 | 1.172 |
| contract call (ERC-8004 register + setAgentURI, 6 agents) | 12 | 8.0827 | 0.674 |
| token associate | 6 | 5.6271 | 0.9379 |
| topic create (audit + HCS-11 profile, submit key) | 12 | 4.5152 | 0.3763 |
| allowance approve | 2 | 1.8757 | 0.9379 |
| schedule create (5 exits, the lender-only exit for loan-21 (loan 2) in the guardian test, the liquidation of loan-20 (loan 1)) | 7 | 1.3161 | 0.1880 |
| account delete (sweep) | 11 | 1.0632 | 0.0967 |
| transfers (open, repay, dust, vote fees, sweep) | 24 | 0.4506 | 0.0188 |
| HCS message (terms, decline, requests, decisions, profile chunks) | 43 | 0.4048 | 0.0094 |
| account update (stake, memo) | 11 | 0.0659 | 0.0060 |
| scheduled exit (paid by the escrow) | 1 | 0.0019 | 0.0019 |
| **total** | **145** | **42.1555 (~$2.24)** | |

The oracle processes pay for their own votes and `ScheduleSign`s from their own accounts, and their own `last-vote`
writes on Sepolia from their own EVM keys; those are not in the table. The same holds for the lender node (loan-23, run alias loan 4,
its own process): its HCS decisions, the round, loan-23's liquidation schedule ([log line 451](../evidence/e2e-testnet.txt#L451))
and the keeper's message are paid by the lender agent and the keeper there and are not in the table.
Operator balance over the whole run: 140.13 → 95.69 HBAR (44.44), i.e. the table plus the oracles' and the lender
node's transactions plus what stays in the kept agents. Not in the total either: the test-USDC token create, **22.105
HBAR**, from an earlier attempt whose token this run reused (`USDC_TOKEN_ID`). Up front the run also needs the
collateral (3 borrowers funded with 23 HBAR each; the loans lock 20, 20, 5, 10 and 16 HBAR) and the agents' working
balances; the preflight checks the operator's balance and refuses to start with less.

Mainnet lite (one lender, one loan, Circle USDC) is an estimate from these per-type fees, not a measured run: 6 account
creates, 8 topics, ~12 HCS messages, 1 associate, 1 approve, 1 schedule, ~6 transfers, 4 updates, 2 deletes ≈
**12.5 HBAR (~$0.67)**, ~25 HBAR peak (5 HBAR collateral of the operator's own, returned by the exit), and ≥ 0.3 Circle
USDC on an operator that is associated with `0.0.456858`.

Earlier spike results this design relies on (the schedule-immutability and one-party-drain results were re-run on testnet on 6 Dec
2026 with HashScan links: [evidence/spike-schedule-immutable.md](../evidence/spike-schedule-immutable.md)):
- The spender of an allowance must be the transaction payer; with a third-party payer the transfer fails with
  `SPENDER_DOES_NOT_HAVE_ALLOWANCE`. Failed transactions do not consume allowance.
- A scheduled transfer with `waitForExpiry` stays pending until expiry, then executes with no further traffic. Without an
  admin key, `ScheduleDelete` returns `SCHEDULE_IS_IMMUTABLE` even when every party signs.
- Schedules can be at most ~62 days out (5,356,800 s); further gives `SCHEDULE_EXPIRATION_TIME_TOO_FAR_IN_FUTURE`.
- One party alone cannot drain or re-key the escrow (`INVALID_SIGNATURE`). Lender agent + one oracle is also rejected.
- An exit for the escrow's full balance fails (`INSUFFICIENT_ACCOUNT_BALANCE`) because the escrow pays the exit fee, so the
  exit leaves a 0.05 HBAR reserve. In a probe, an exit against an empty escrow failed with `INSUFFICIENT_PAYER_BALANCE`
  (the local e2e has no mirror node to read that record from, so there it checks that the schedule is gone and no balance
  moved; the testnet run reads `INSUFFICIENT_PAYER_BALANCE` from the mirror node).
