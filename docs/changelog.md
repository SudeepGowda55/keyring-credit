# Changelog

## Since the 6 Dec 01:47 UTC testnet run (not yet run on testnet)

In the repo and covered by `npm test` and the site's tests; **unit-tested; runs in the next testnet run** (the site items
go live with the next deploy).

- **Dust sent to an escrow no longer blocks a liquidation** (found in review). Each oracle judges a liquidation schedule as
  of its own creation time: the escrow's balance then (the live balance minus every escrow transaction since, from the
  mirror node) and each lender's unpaid rest then (`liquidationCheck`, `src/checks.ts`). HBAR sent later stays in the
  escrow. The lender agent runs the same check on its own schedule before announcing it, reschedules a stale one up to 4
  times, and otherwise retries at its next poll instead of after 1800 s.
- **Liquidation legs must equal the unpaid rest exactly.** The oracles no longer accept anything up to the full owed leg
  after a partial repayment, which could have paid the lenders the repaid part twice. They refuse if the lenders were
  repaid in full after the schedule was created. Off-local, an oracle that cannot read the borrower's ledger now refuses
  a price-breach liquidation too.
- **Untagged repayments count for a borrower's only open loan** with these lenders (`soleOpenLoan`); a payment tagged to
  another escrow still never counts.
- **Committee guard.** `resolveDirectory` and the borrower's guardian refuse a committee threshold below 2, a member listed
  twice (same key or account), and a committee key equal to the lender agent's, the liquidator's or the borrower's.
- **The oracle's sign/refuse decisions are pure functions with tests** (`exitCheck`, `liquidationCheck`, `openProblems`,
  `test/sign-checks.test.ts`).
- **Default model table matches what ran:** oracle-a, -b and -c on gpt-5.4, oracle-d on Qwen qwen3.8-27b via Groq.
- **Site:** A2A agent cards built from ENS on request (static snapshot as fallback), loan outcomes in the ENS loan cards
  and the A2A `loan` skill, a "Live now" strip on run.html, live-data decisions first on run.html with the injected tests
  labelled, the measured pricing table, the phone hero buttons fixed, and the how.html timeline labels no longer overlap.

## In the 6 Dec 01:47 UTC testnet run

Added after the 5 Dec 22:56 UTC run, and run on Hedera testnet (ENS on Sepolia) in the run of 6 Dec 2026, 01:47 UTC
(07:17 IST; 107 passing assertions), unless a line is marked **unit-tested; next run**. Everything is covered by
`npm test` (123 tests; the site's A2A endpoint has 7 more in `web/`). Log line links point into
[`evidence/e2e-testnet.txt`](../evidence/e2e-testnet.txt).

- **Repayment is counted per loan, and dust no longer blocks a default.** A payment counts for a loan only if its memo is
  exactly `keyring-credit repay <escrow>` (the atomic repay and a borrower's direct payment both carry it) or it moves HBAR
  out of that loan's escrow (the atomic repay). Credit per lender is capped at that lender's owed leg. A partial or dust
  repayment no longer blocks the default rule or a price-breach liquidation: each oracle measures LTV on what is still
  owed, votes liquidate by rule at maturity ("repaid only X of Y"), and accepts schedule legs anywhere from its own
  reading of each lender's unpaid rest up to that lender's full owed leg. The lender node liquidates only each lender's
  unpaid rest. Only a full repayment, or an unreadable ledger at maturity, holds (`repaymentOf`, `maturityVote`,
  `liquidationGateProblem`, `liquidationLegsProblems` in `src/checks.ts`). In the run the borrower of
  `loan-23.keyring-credit.eth` (loan 4) paid 0.01 USDC tagged to it and 0.02 USDC to the same lender tagged to its closed
  loan-21 (loan 2); loan-23 counted only the 0.01 ([log line 410](../evidence/e2e-testnet.txt#L410)), each oracle voted the default "repaid only 0.01 of
  0.103498 USDC" ([log line 463](../evidence/e2e-testnet.txt#L463)), and the liquidation paid the lenders only the unpaid 0.093498
  ([log lines 470-471](../evidence/e2e-testnet.txt#L470), [schedule 0.0.11755195](https://hashscan.io/testnet/schedule/0.0.11755195)). An
  untagged direct payment counts for nothing (**unit-tested; next run**).
- **No silent abstention.** An oracle whose own market read fails publishes a hold refused `own-data-unavailable`
  instead of throwing. In the run oracle-c's CoinGecko read got HTTP 429 during the doctored round and it published that
  refusal ([log lines 138-143](../evidence/e2e-testnet.txt#L138), [vote](https://hashscan.io/testnet/transaction/0.0.11754878@1796522219.129908431)). Each process reads CoinGecko's
  30-day history once an hour, shares it between its live read and its market inputs, and serves the last copy on a 429
  (`monthCache`, `src/market.ts`; serving the copy is **unit-tested; next run**: the 429 in the run was on the tickers
  read). The run fails a live round unless the committee threshold voted or every non-voter published an own-data
  refusal (`liveQuorumProblem`).
- **Fault steps (the guardrails that had only unit tests).** A fault loan (`loan-22`) whose ENS `loan.owed` the lender
  agent doctored in its one write before its role was revoked ([log line 331](../evidence/e2e-testnet.txt#L331)): on an injected crash every
  oracle voted hold, refused `loan-record-mismatch`, naming `loan.owed` ([log line 356](../evidence/e2e-testnet.txt#L356),
  [committee](https://hashscan.io/testnet/transaction/0.0.11754874@1796522836.987315735)). Then oracle-a was restarted with its SaucerSwap read pointed at a
  local stand-in that returns the pool's real reserves with the USDC side scaled by 0.9; on a live round it refused
  `own-sources-disagree`, CoinGecko $0.051595 against the pool's $0.045723, 12.8% apart ([log line 371](../evidence/e2e-testnet.txt#L371),
  [vote](https://hashscan.io/testnet/transaction/0.0.11754875@1796522859.956526069)). `FAULT_STEPS=0` skips both and the decline below.
- **The pricing agent can decline.** It may answer `{"decision":"decline","reasoning":...}` when a borrower's hard
  requirements (`requires.minUsdc`, `termDays`) cannot be met prudently; the decline is posted on HCS as type `decline`
  (a lend on that request as `quote`). The run asked for 58% LTV over 60 days and gpt-5.4 declined (14.7% to the
  liquidation line at 100.3% annualised volatility; [log line 98](../evidence/e2e-testnet.txt#L98),
  [HCS](https://hashscan.io/testnet/transaction/0.0.11754874@1796522051.175328143)). A local sample with fresh calls (gpt-5.4) declined 4 of 4 such requests and
  lent on 16 of 16 ordinary ones, at that day's ~100% 30-day volatility.
- **Paid via ENS.** After the live round on loan-24 (loan 3) the lender agent paid each voter 0.01 HBAR (`ORACLE_FEE_TINYBAR`, 0 turns it
  off) at the address its ENS name resolves to at payment time: the ENSIP-31 `payment-preference` picks the asset, the
  ENSIP-11 `addr` (coin type 2147483944) the receiver. The run asserted the ledger credited the account each name's
  `hedera.account` names (oracle-a, -b, -d; [log lines 538-540](../evidence/e2e-testnet.txt#L538),
  [payment](https://hashscan.io/testnet/transaction/0.0.11754874@1796523378.497088089)) and posted HCS type `fee`.
- **Enhanced Access Control per agent.** Each agent name gets a resolver of its own; the agent's own EVM key holds the
  text role for `status` and `last-vote` only (the resource is `keccak256(key)`), granted in the owner's records
  multicall. After each committee-round vote an oracle writes its own `last-vote` (round, loan, vote, topic) and `status`
  from its own key, queued so a vote never waits for Sepolia (`ENS_SELF_WRITES=0` turns it off). On an anvil fork of
  Sepolia (`npm run ens:fork-check`, `scripts/ens-fork-fleet.ts`) the agent's key is refused on `hedera.publicKey`,
  `hedera.account`, `addr`, data records, granting itself roles, another agent's resolver and re-pointing a name. On real
  Sepolia the run asserted the roles by eth_call on all 5 agent names ([log line 69](../evidence/e2e-testnet.txt#L69)) and the oracles' own
  `last-vote` records naming this run's round ([log line 542](../evidence/e2e-testnet.txt#L542); the first write:
  [tx](https://sepolia.etherscan.io/tx/0xa799241d546b7c246d1c9013e8a8aa21e589bf26a777d0ec8caf0f6caaaf8e7c); all of them in
  `evidence/ens-testnet.txt`). `scripts/ens-migrate-agents.ts` moves existing names onto their own resolvers unchanged
  (run on the fork only).
- **A pruned oracle stops itself.** Each oracle's timer re-reads `committee.members` and `committee.retired`: a retired
  oracle stops; a removed one keeps answering for escrows that hold its key and stops ("retired, stopping") once none is
  open. In the run oracle-c, pruned after the wick, stopped by itself with exit code 0 after loan-21 (loan 2) was repaid
  ([log lines 304-305](../evidence/e2e-testnet.txt#L304), [481](../evidence/e2e-testnet.txt#L481)). The `committee.retired` case, and watch votes going only to loans
  whose escrow holds the oracle's key, are **unit-tested; next run**.
- **The lender agent cannot stop the committee.** An HCS `stop` message on the lender agent's topic is honoured only in
  demo mode (`DEMO_SCENARIOS=1`); otherwise the oracle logs it as ignored (**unit-tested; next run**). The run stopped
  oracles with SIGTERM ([log line 543](../evidence/e2e-testnet.txt#L543)).
- **Schedules carry only the code's signatures.** Exits and liquidations are created through a Hedera client with no
  operator (`bareClient`, `src/hedera.ts`), so the run operator's key no longer co-signs them (it was never an escrow key).
  On the mirror node the run's schedules carry only agent keys: the exit of loan-20 (loan 1)
  ([0.0.11754985](https://hashscan.io/testnet/schedule/0.0.11754985)) the lender agent's and oracle-a, -b and -c's, the two
  liquidations ([0.0.11755056](https://hashscan.io/testnet/schedule/0.0.11755056),
  [0.0.11755195](https://hashscan.io/testnet/schedule/0.0.11755195)) the lender agent's, the keeper's and two oracles'.
- **Committee message labels.** The HCS `committee` message gains `gateOpenedBy` (`price-breach`, `maturity` or both) and
  `medianPriceBreach`; `fixedMedianRuleWouldSay` is `hold` when only maturity opened the gate, as on loan-23 (loan 4)
  ([log line 445](../evidence/e2e-testnet.txt#L445)).
- **A read-only A2A endpoint** (`web/api/a2a/[agent].ts`, A2A 1.0 `SendMessage`/`GetTask` and 0.3 `message/send`/
  `tasks/get`): skills `latest-decision` (the agent's newest decision from its HCS topic, found through ENS) and `loan`
  (a `loan-N` record through the ENSv2 Universal Resolver at one block, plus the escrow's balance). It holds no key and
  calls no model. The agent cards list it as a JSONRPC interface next to HEDERA-HCS, and the run page has a "call this
  agent" box that follows ENS `agent-endpoint[a2a]` to the card to the endpoint. Not part of the testnet run; ran locally
  against live data.
- **Site:** the live ENS panel batches its reads (17 to 19 RPC requests instead of 165) and shows "RPC unavailable, retry"
  instead of MISMATCH when a read fails; loans are labelled by ENS name in the order they opened; the run page shows the
  declined quote, the injected faults of loan-22 (the fault loan) and the oracles' own ENS writes; phone layout fixes.
- **Probe evidence:** `ScheduleDelete` on an exit with no admin key returns `SCHEDULE_IS_IMMUTABLE`, and a one-party drain
  returns `INVALID_SIGNATURE`, on testnet with HashScan links: [evidence/spike-schedule-immutable.md](../evidence/spike-schedule-immutable.md).

## In the 5 Dec 22:56 UTC testnet run

A review of the earlier 5 Dec run found real gaps. These fixes ran in the testnet run of 5 Dec 2026, 22:56 UTC, unless
marked **unit-tested; next run** (a note says where those later ran). Log line links in this section point into that
run's log, [`evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt`](../evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt).

- **Loan records are bound, not trusted.** Each oracle believes a `loan-N` ENS record only where it equals the lender
  agent's first HCS "open" message for that escrow, and that message only where it matches the open transaction on the
  ledger: token, lenders, amounts, interest cap, terms (carried in the memo of the open the borrower signs, e.g. loan 4's
  open has memo `keyring-credit open terms 0.4/0.55/24/14`, [tx](https://hashscan.io/testnet/transaction/0.0.11753068@1796512415.106643634)), maturity
  (`bindLoan`, `src/checks.ts`; a maturity shorter than the term, as loan 4's demo clock uses, is accepted only by an
  oracle in demo mode, and each default vote says so in its `data` field). A lender agent that rewrites debt, token,
  owed or liquidation LTV after the open gets a hold with `refused: loan-record-mismatch` (no record was rewritten in this
  run; it ran in the 6 Dec 01:47 UTC run, above).
- **The liquidation gate is checked at signing.** Each oracle signs only if the median LTV at its **own** price is past
  the line, or the loan matured unpaid (`liquidationGateProblem`); both liquidations in the run passed it
  ([loan 1](https://hashscan.io/testnet/schedule/0.0.11753260), [loan 4](https://hashscan.io/testnet/schedule/0.0.11753375)). A refusal by
  the gate is **unit-tested; next run**.
- **Defaults are liquidated.** Loan 4 (`loan-18.keyring-credit.eth`, 0.4 USDC asked against 12.5 HBAR) is never repaid.
  At maturity the lender node opened a live round ([HCS](https://hashscan.io/testnet/transaction/0.0.11753068@1796512754.560298076)); oracle-a, -b and -d
  each saw maturity and no repayment on the ledger and voted liquidate by rule, no model call
  ([log lines 336-339](../evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt#L336)); the seizure was priced at the highest signer's own live price, $0.051971
  (`seizurePrice`, `src/math.ts`): 5.20 HBAR to the keeper, 0.262323 USDC to the lenders, 7.30 HBAR back to the borrower,
  run by the network at 1796512853.53, before the exit's expiry at 1796513541
  ([schedule 0.0.11753375](https://hashscan.io/testnet/schedule/0.0.11753375)).
- **The lender agent and keeper run on their own.** `src/agents/lender-node.ts` is one long-running process holding only
  the lender agent's and the keeper's keys (it refuses to start if ENS does not publish exactly those keys or if it can see
  any other key). It finds its loans in ENS, binds them like the oracles do, opens a live round when two oracles' watch
  votes say liquidate, when its own median LTV comes within 10% of the line, or at maturity, and logs every decision to
  its HCS topic. In the run it took over loan 4 by itself (process 33993, decisions #23 to #31 on the lender topic,
  [log line 355](../evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt#L355)), paying its own fees. The maturity trigger ran; the watch-vote and near-the-line triggers are
  **unit-tested; next run** (they did not fire in the 6 Dec 01:47 UTC run either). `npm run watch -- runs/<time> --oracles` runs it against a run's agents.
- **Second price source.** An oracle's own read needs CoinGecko's venues and the SaucerSwap V1 HBAR/USDC pool (read on
  chain through the mirror node) to agree within 3%; otherwise it refuses. In the run they agreed on every read (pool
  $0.050795 to $0.051631), so every refusal of the doctored round was `snapshot-mismatch`
  ([log lines 121-129](../evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt#L121)). The `own-sources-disagree` and `own-data-unavailable` refusals ran in the 6 Dec 01:47 UTC
  run (above).
- **Per-oracle model assignment** (`ORACLE_MODELS`; this run: oracle-a, -b and -c on OpenAI gpt-5.4, the grown oracle-d
  on Qwen qwen3.8-27b via Groq), and no cached answers on live data. The run set them so ([log lines 71-75](../evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt#L71),
  [189](../evidence/testnet-run-2026-12-05-r6/e2e-testnet.txt#L189)). That choice was made after the measurement below: gpt-5.4-mini never voted liquidate, the injected
  crash needs two liquidate votes from a, b and c, and Groq's daily token limit for gpt-oss-120b was used up. Every role
  and model pairing in it was measured.
- **Exit checks** are pure functions with tests: wrong payer, admin key, no wait-for-expiry, extra legs, wrong receiver,
  key not in escrow, an exit due in under 60 s, a second exit for one escrow.
- **ENS:** the run retires the pruned oracle after the sweep (oracle-c,
  [tx](https://sepolia.etherscan.io/tx/0x989d90316fdf4b2efd844ea12ceb85590dd634c3ec72e24f929a69d0da6fed4c); the live panel shows
  it as RETIRED). Each agent name has `agent-endpoint[a2a]` and an A2A card generated from ENS
  (`scripts/ens-agent-cards.ts`). Each loan got its own resolver with the lender agent's role revoked after one write.
  Agent accounts have their ECDSA key's EVM alias, so ENSIP-28 consent passes ecrecover and `addr(60)` is set. On the
  site, the run page anchors (`run.html#agent-oracle-a`) land on the agent's card, and the
  loan directory labels runs ("loan 1 = loan-16.keyring-credit.eth · asked 1 · lent 0.451298 USDC").

