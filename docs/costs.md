# What a run costs (measured)

Moved here from the README. Numbers are from the testnet run of 5 Dec 2026, 22:56 UTC (run directory
`runs/2026-12-05T22-56-52-966Z`).

Fees from the mirror node's `charged_tx_fee`, per type, for the transactions the run itself submitted in the testnet run
above (`src/costs.ts`, `evidence/costs-testnet.md`, $0.04936/HBAR). Failed transactions are charged too and are included.

| transaction | count | HBAR | HBAR each |
|---|---:|---:|---:|
| account create (agents, lenders, borrowers, KeyList escrows) | 15 | 19.0478 | 1.270 |
| contract call (ERC-8004 register + setAgentURI, 6 agents) | 12 | 9.1668 | 0.764 |
| token associate | 6 | 6.0904 | 1.0151 |
| topic create (audit + HCS-11 profile, submit key) | 12 | 5.1290 | 0.4274 |
| allowance approve | 2 | 2.0301 | 1.0151 |
| schedule create (exits, loan 1's liquidation) | 6 | 1.2298 | 0.2050 |
| account delete (sweep) | 10 | 1.0414 | 0.1041 |
| transfers (open, repay, sweep) | 19 | 0.3769 | 0.0198 |
| HCS message (terms, requests, decisions, profile chunks) | 33 | 0.3371 | 0.0102 |
| account update (stake, memo) | 11 | 0.0744 | 0.0068 |
| scheduled exit (paid by the escrow) | 1 | 0.0020 | 0.0020 |
| **total** | **127** | **44.5258 (~$2.20)** | |

The oracle processes pay for their own votes and `ScheduleSign`s from their own accounts; those are not in the table.
The same holds for the lender node (loan 4, its own process): its HCS decisions, the round, loan 4's liquidation
schedule ([log line 343](../evidence/e2e-testnet.txt#L343)) and the keeper's message are paid by the lender agent and the
keeper there and are not in the table.
Operator balance over the whole run: 192.66 → 145.95 HBAR (46.71), i.e. the table plus the oracles' and the lender
node's transactions plus what stays in the kept agents. Not in the total either: the test-USDC token create, **22.105
HBAR**, from an earlier attempt whose token this run reused (`USDC_TOKEN_ID`). Up front the run also needs the
collateral (3 borrowers funded with 28 HBAR each; the loans lock 25, 25, 12.5 and 20 HBAR) and the agents' working
balances; the preflight checks the operator's balance and refuses to start with less.

Mainnet lite (one lender, one loan, Circle USDC) is an estimate from these per-type fees, not a measured run: 6 account
creates, 8 topics, ~12 HCS messages, 1 associate, 1 approve, 1 schedule, ~6 transfers, 4 updates, 2 deletes ≈
**13.8 HBAR (~$0.68)**, ~25 HBAR peak (5 HBAR collateral of the operator's own, returned by the exit), and ≥ 0.3 Circle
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
