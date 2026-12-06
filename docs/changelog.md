# Changelog

## Since the 5 Dec 22:56 UTC testnet run

Everything in this section is in the repo and covered by `npm test` (123 tests; the site's A2A endpoint has 7 more in
`web/`), but has **not** run on Hedera testnet yet: **unit-tested; runs in the next testnet run**, unless a line says
otherwise. The next run's script (`scripts/e2e.ts`) asserts each of them.

- **Repayment is counted per loan, and dust no longer blocks a default.** A payment counts for a loan only if its memo is
  exactly `keyring-credit repay <escrow>` (the atomic repay and a borrower's direct payment both carry it) or it moves HBAR
  out of that loan's escrow (the atomic repay). Credit per lender is capped at that lender's owed leg. An untagged direct
  payment counts for nothing. A partial or dust repayment no longer blocks the default rule or a price-breach liquidation:
  each oracle measures LTV on what is still owed, votes liquidate by rule at maturity ("repaid only X of Y"), and accepts
  schedule legs anywhere from its own reading of each lender's unpaid rest up to that lender's full owed leg. The lender
  node liquidates only each lender's unpaid rest. Only a full repayment, or an unreadable ledger at maturity, holds
  (`repaymentOf`, `maturityVote`, `liquidationGateProblem`, `liquidationLegsProblems` in `src/checks.ts`). Checked on real
  testnet rows (read-only): loan 4's own repayment reads 0, while the old per-borrower count over loan 2's window read
  0.262323 USDC. The next run pays a 0.01 USDC dust amount tagged to loan 4, and 0.02 USDC to the same lender tagged to the
  same borrower's closed loan 2, and asserts loan 4 counts only the first, is still liquidated, and its lenders get only
  the rest.
- **No silent abstention.** An oracle whose own market read fails publishes a hold refused `own-data-unavailable`
  instead of throwing (the recorded run's live round on loan 1 got no decision after CoinGecko HTTP 429s). Each process
  reads CoinGecko's 30-day history once an hour, shares it between its live read and its market inputs, and serves the
  last copy on a 429 (`monthCache`, `src/market.ts`). The run now fails a live round unless the committee threshold
  voted or every non-voter published an own-data refusal (`liveQuorumProblem`), and prints "committee decision: hold" or
  "no decision: N abstained" instead of "committee nones".
- **Fault steps (the guardrails that had only unit tests).** A fault loan whose ENS `loan.owed` the lender agent doctors
  in its one write before its role is revoked: on an injected crash every oracle must vote hold, refused
  `loan-record-mismatch`, naming `loan.owed`. Then one oracle is restarted with its SaucerSwap read pointed at a local
  stand-in that returns the pool's real reserves with the USDC side scaled by 0.9; on a live round it must refuse
  `own-sources-disagree`. `FAULT_STEPS=0` skips both and the decline below.
- **The pricing agent can decline.** It may answer `{"decision":"decline","reasoning":...}` when a borrower's hard
  requirements (`requires.minUsdc`, `termDays`) cannot be met prudently; the decline is posted on HCS as type `decline`
  (a lend on that request as `quote`). The run asks for 58% LTV over 60 days and asserts a decline. A local sample with
  fresh calls (gpt-5.4) declined 4 of 4 such requests and lent on 16 of 16 ordinary ones, at that day's ~100% 30-day
  volatility.
- **Paid via ENS.** After loan 3's live round the lender agent pays each voter 0.01 HBAR (`ORACLE_FEE_TINYBAR`, 0 turns it
  off) at the address its ENS name resolves to at payment time: the ENSIP-31 `payment-preference` picks the asset, the
  ENSIP-11 `addr` (coin type 2147483944) the receiver. The run asserts the ledger credited the account the name's
  `hedera.account` names, and posts HCS type `fee`. That an EVM-address transfer credits the right account was checked on
  testnet ([evidence/spike-schedule-immutable.md](../evidence/spike-schedule-immutable.md)).
- **Enhanced Access Control per agent.** Each agent name gets a resolver of its own; the agent's own EVM key holds the
  text role for `status` and `last-vote` only (the resource is `keccak256(key)`), granted in the owner's records
  multicall. After each committee-round vote an oracle writes its own `last-vote` (round, loan, vote, topic) and `status`
  from its own key, queued so a vote never waits for Sepolia (`ENS_SELF_WRITES=0` turns it off). On an anvil fork of
  Sepolia (`npm run ens:fork-check`, `scripts/ens-fork-fleet.ts`) the agent's key is refused on `hedera.publicKey`,
  `hedera.account`, `addr`, data records, granting itself roles, another agent's resolver and re-pointing a name. The run
  asserts both: `agentEacAll()` by eth_call, and a threshold of oracles' own `last-vote` records naming this run's topics.
  `scripts/ens-migrate-agents.ts` moves existing names onto their own resolvers unchanged (run on the fork only).
- **A pruned oracle stops itself.** Each oracle's timer re-reads `committee.members` and `committee.retired`: a retired
  oracle stops; a removed one keeps answering for escrows that hold its key and stops ("retired, stopping") once none is
  open. Watch votes go only to loans whose escrow holds its key (the recorded run's oracle-c posted a watch vote on loan 4
  after it was pruned). The run asserts the pruned oracle's process exits by itself with code 0.
- **The lender agent cannot stop the committee.** An HCS `stop` message on the lender agent's topic is honoured only in
  demo mode (`DEMO_SCENARIOS=1`); otherwise the oracle logs it as ignored. The run stops oracles with SIGTERM.
- **Schedules carry only the code's signatures.** Exits and liquidations are created through a Hedera client with no
  operator (`bareClient`, `src/hedera.ts`), so the run operator's key no longer co-signs them (it was never an escrow key).
  Proven on a standalone schedule on testnet ([evidence/spike-schedule-immutable.md](../evidence/spike-schedule-immutable.md));
  typechecked in the run.
- **Committee message labels.** The HCS `committee` message gains `gateOpenedBy` (`price-breach`, `maturity` or both) and
  `medianPriceBreach`; `fixedMedianRuleWouldSay` is now `hold` when only maturity opened the gate.
- **A read-only A2A endpoint** (`web/api/a2a/[agent].ts`, A2A 1.0 `SendMessage`/`GetTask` and 0.3 `message/send`/
  `tasks/get`): skills `latest-decision` (the agent's newest decision from its HCS topic, found through ENS) and `loan`
  (a `loan-N` record through the ENSv2 Universal Resolver at one block, plus the escrow's balance). It holds no key and
  calls no model. The agent cards list it as a JSONRPC interface next to HEDERA-HCS, and the run page has a "call this
  agent" box that follows ENS `agent-endpoint[a2a]` to the card to the endpoint. Ran locally against live data.
- **Site:** the live ENS panel batches its reads (17 to 19 RPC requests instead of 165) and shows "RPC unavailable, retry"
  instead of MISMATCH when a read fails; loans are labelled by ENS name in the order they opened; phone layout fixes.
- **Probe evidence:** `ScheduleDelete` on an exit with no admin key returns `SCHEDULE_IS_IMMUTABLE`, and a one-party drain
  returns `INVALID_SIGNATURE`, on testnet with HashScan links: [evidence/spike-schedule-immutable.md](../evidence/spike-schedule-immutable.md).

## In the 5 Dec 22:56 UTC testnet run

A review of the earlier 5 Dec run found real gaps. These fixes ran in the testnet run of 5 Dec 2026, 22:56 UTC, unless
marked **unit-tested; next run**. Log line links point into [`evidence/e2e-testnet.txt`](../evidence/e2e-testnet.txt).

- **Loan records are bound, not trusted.** Each oracle believes a `loan-N` ENS record only where it equals the lender
  agent's first HCS "open" message for that escrow, and that message only where it matches the open transaction on the
  ledger: token, lenders, amounts, interest cap, terms (carried in the memo of the open the borrower signs, e.g. loan 4's
  open has memo `keyring-credit open terms 0.4/0.55/24/14`, [tx](https://hashscan.io/testnet/transaction/0.0.11753068@1796512415.106643634)), maturity
  (`bindLoan`, `src/checks.ts`; a maturity shorter than the term, as loan 4's demo clock uses, is accepted only by an
  oracle in demo mode, and each default vote says so in its `data` field). A lender agent that rewrites debt, token,
  owed or liquidation LTV after the open gets a hold with `refused: loan-record-mismatch` (**unit-tested; next run**: no
  record was rewritten in this run).
- **The liquidation gate is checked at signing.** Each oracle signs only if the median LTV at its **own** price is past
  the line, or the loan matured unpaid (`liquidationGateProblem`); both liquidations in the run passed it
  ([loan 1](https://hashscan.io/testnet/schedule/0.0.11753260), [loan 4](https://hashscan.io/testnet/schedule/0.0.11753375)). A refusal by
  the gate is **unit-tested; next run**.
- **Defaults are liquidated.** Loan 4 (`loan-18.keyring-credit.eth`, 0.4 USDC asked against 12.5 HBAR) is never repaid.
  At maturity the lender node opened a live round ([HCS](https://hashscan.io/testnet/transaction/0.0.11753068@1796512754.560298076)); oracle-a, -b and -d
  each saw maturity and no repayment on the ledger and voted liquidate by rule, no model call
  ([log lines 336-339](../evidence/e2e-testnet.txt#L336)); the seizure was priced at the highest signer's own live price, $0.051971
  (`seizurePrice`, `src/math.ts`): 5.20 HBAR to the keeper, 0.262323 USDC to the lenders, 7.30 HBAR back to the borrower,
  run by the network at 1796512853.53, before the exit's expiry at 1796513541
  ([schedule 0.0.11753375](https://hashscan.io/testnet/schedule/0.0.11753375)).
- **The lender agent and keeper run on their own.** `src/agents/lender-node.ts` is one long-running process holding only
  the lender agent's and the keeper's keys (it refuses to start if ENS does not publish exactly those keys or if it can see
  any other key). It finds its loans in ENS, binds them like the oracles do, opens a live round when two oracles' watch
  votes say liquidate, when its own median LTV comes within 10% of the line, or at maturity, and logs every decision to
  its HCS topic. In the run it took over loan 4 by itself (process 33993, decisions #23 to #31 on the lender topic,
  [log line 355](../evidence/e2e-testnet.txt#L355)), paying its own fees. The maturity trigger ran; the watch-vote and near-the-line triggers are
  **unit-tested; next run**. `npm run watch -- runs/<time> --oracles` runs it against a run's agents.
- **Second price source.** An oracle's own read needs CoinGecko's venues and the SaucerSwap V1 HBAR/USDC pool (read on
  chain through the mirror node) to agree within 3%; otherwise it refuses. In the run they agreed on every read (pool
  $0.050795 to $0.051631), so every refusal of the doctored round was `snapshot-mismatch`
  ([log lines 121-129](../evidence/e2e-testnet.txt#L121)). The `own-sources-disagree` and `own-data-unavailable` refusals are **unit-tested; next
  run**.
- **Per-oracle model assignment** (`ORACLE_MODELS`; this run: oracle-a, -b and -c on OpenAI gpt-5.4, the grown oracle-d
  on Qwen qwen3.8-27b via Groq), and no cached answers on live data. The run set them so ([log lines 71-75](../evidence/e2e-testnet.txt#L71),
  [189](../evidence/e2e-testnet.txt#L189)). That choice was made after the measurement below: gpt-5.4-mini never voted liquidate, the injected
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

