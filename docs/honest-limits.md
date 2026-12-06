# Honest limits (full text)

The README lists these in one line each. Items marked **unit-tested; runs in the next testnet run** describe code that
is in the repo and covered by `npm test`, but has not yet run on Hedera testnet.

- **Two parties together can do anything.** Lender agent + committee can move the collateral before maturity (that is how
  liquidation works) and could also drain it or re-key the escrow, which kills the exit (a re-keyed escrow's exit fails with
  `INVALID_PAYER_SIGNATURE`). Borrower + lender agent can likewise bypass the committee. The security claim is "no single
  agent and no shared contract", not "trustless". The committee is three independent agents for this reason.
- **The ENS parent's owner is trusted to seat an independent committee.** Every escrow key is built from ENS alone
  (`keyFromDirectory`), and `verifyBeforeOpen` checks only that the escrow matches ENS. So the owner of the parent name (in
  this demo the same person who runs the Hedera operator) could seat a committee of its own keys, or put the lender
  agent's key in it, and every escrow opened afterwards would be keyed to it: with the lender agent, that is one party
  holding the two keys that move the collateral. A committee guard now refuses the obvious cases when the directory is
  read and before an open: a threshold below 2, the same key or account listed twice, and a committee key equal to the
  lender agent's, the liquidator's or the borrower's key (**unit-tested; runs in the next testnet run**). It cannot tell
  whether fresh keys the owner seats belong to independent operators, and nothing checks recent changes to
  `committee.members`. The borrower's guardian does not help here: it checks the escrow against what ENS publishes, and
  ENS is what changed. Escrows already open keep the keys they were built with. Not built: a timelock on committee or key
  changes, borrower-side key pinning, a multisig parent owner.
- **Default liquidation has run once on testnet, on a demo clock.** A loan past maturity whose lenders the ledger shows
  not fully repaid is liquidated before its safety exit: the lender node opens a live round, each oracle checks maturity
  and what was repaid itself and votes liquidate by rule (no model call), and the seizure is priced at the highest
  signer's own live price. In the testnet run of 6 Dec 01:47 UTC `loan-23.keyring-credit.eth` (run alias loan 4) matured 240 s
  after its open with only a 0.01 USDC dust repayment; the lender node opened the round itself
  ([log line 426](../evidence/e2e-testnet.txt#L426)), oracle-a, -b and -d voted liquidate by rule, and the seizure (1.91 HBAR at $0.050523) ran
  before the exit and paid the lenders only the unpaid 0.093498 USDC ([log lines 461-471](../evidence/e2e-testnet.txt#L461)). That is one loan,
  once.
- **Repayment is counted per loan.** Before the 6 Dec code the rule counted every USDC payment from the borrower to the
  loan's lenders since the open (per borrower, not per loan), and any amount above zero made the oracles refuse to
  liquidate; a borrower could block the default with a tiny payment and the exit then returned all the collateral. Now a
  payment counts for a loan if its memo is exactly `keyring-credit repay <escrow>` or it moves HBAR out of that escrow (the
  atomic repay); one tagged to another loan never counts there (run: loan-23 ignored 0.02 USDC tagged to the closed loan-21
  (loan 2), [log line 410](../evidence/e2e-testnet.txt#L410)). Credit per lender is capped at its owed leg. Only a full
  repayment blocks a liquidation; a partial or dust repayment shrinks it: the oracles measure LTV on what is still owed,
  vote liquidate by rule at maturity, and the lender node pays each lender only its unpaid rest (run on loan-23,
  [log line 470](../evidence/e2e-testnet.txt#L470)). Since the recorded run (**unit-tested; runs in the next testnet
  run**): an untagged payment (no repay memo) also counts when the borrower has no other open loan with these lenders, so
  a full repayment without the memo is no longer a default; with more than one such loan, or when the oracle cannot list
  them, only tagged payments count. The lender agent decides "only open loan" from the loans it tracks and each oracle from
  the ENS loan names, so right after another loan of the same borrower closes they can disagree for one evaluation and the
  oracles refuse that schedule. And each oracle now requires every lender's leg to equal exactly its unpaid rest as of the
  schedule's creation (repayments counted up to that consensus timestamp); before, it accepted anything from the unpaid rest
  up to the full owed leg, so a lender agent that scheduled the full legs after a partial repayment would have had the
  lenders paid the repaid part twice, with the committee's signatures. If the lenders are repaid in full after the schedule
  was created, the oracles refuse it. Fail-closed, and wider than before: off-local an oracle that cannot read the
  borrower's ledger (mirror node down, or more than 2,000 borrower transactions since the open) refuses every liquidation,
  a price breach included (it used to sign a price breach for the full owed legs, which is what could pay twice). So a
  borrower who sends thousands of cheap transactions can block liquidation, and while the agents are down or the ledger is
  unreadable the exit returns the collateral and the lenders are not repaid. Locally there is no mirror node: the oracles
  check the full owed legs against the live balance, as before.
- **Dust sent to an escrow could block every liquidation (found in review; fixed in code, unit-tested; runs in the next
  testnet run).** The lender agent writes the escrow's whole balance into the liquidation schedule, and each oracle used
  to require that debit to equal the balance it read itself a few seconds later. An escrow account accepts HBAR from
  anyone, so 1 tinybar sent after the schedule was created made every oracle refuse; the lender node then waited 1800 s
  before trying again, and about 50 such sends would have covered the 1-day grace period, after which the exit returns
  all the collateral to a borrower who never repaid. Nobody sent dust in the recorded run, so it did not happen there. Now
  each oracle checks the schedule against the escrow's balance at the moment the schedule was created (the live balance
  minus every escrow transaction since, from the mirror node), so HBAR sent afterwards stays in the escrow and does not
  fail the check; it still refuses if HBAR has left the escrow since. The lender agent runs the same check on its own
  schedule before announcing it, and if a credit or repayment landed between its read and the schedule's consensus it
  schedules again (up to 4 times), then tries again at its next poll instead of after 1800 s. An attacker who hits that
  window every time delays a liquidation by one poll per attempt, not 30 minutes. With more than 5,000 escrow transactions
  after the schedule the oracle cannot rebuild the balance and refuses.
- **A matured loan with no trusted price is not liquidated.** The maturity vote still needs a price to size the seizure;
  if an oracle's own two price sources disagree or cannot be read, it votes hold (fail-closed), and the exit wins.
- **Term ≤ 60 days**, because a schedule cannot be more than ~62 days out and nothing can be pre-signed and held (Hedera
  transactions are valid for at most 180 s). **Fixed interest** for the whole term; no early-repay discount.
- **The keeper needs a USDC float.** Liquidation is one atomic transfer: the keeper pays the lenders from its own USDC and
  receives the seized HBAR (debt + 3% buffer at the highest signer's price). If the keeper's float cannot cover the debt,
  the liquidation is not attempted. Selling the HBAR afterwards is the keeper's own business and risk; no DEX route is built.
- **The scenarios are scripted, the prompt is not neutral, and the committee holds too often.** Measured over seven
  scripted scenarios with fresh calls, n = 10 (`evidence/ai-scenarios.md`): no committee liquidated a hold-right scenario
  (0 of 20 rounds), but committees held 24% to 34% of the rounds where liquidating was right. Every committee, and the
  median-venue code gate itself, gets "lagging-thin" wrong (deep venues down 35%, thin venues stale at the old price): 0 of
  10. The prompt frames the question as whether the collateral could really be sold near the breached price and warns
  that some data is cheap to fake; a neutral-prompt ablation falsely liquidated 11 of 20 hold-right rounds, so that framing
  is what keeps false liquidations at zero, and part of why it holds too often. gpt-5.4-mini as trend-reader voted hold on
  50 of 50 liquidate-right rounds. A depth-weighted rule passes the wick and wash scenarios too, and fails spoofed-depth.
  The same author wrote the scenarios and the prompt; three of the four models are OpenAI-built.
- **One operator sets the demo up.** The e2e script creates and funds every agent account and generates its key, then starts
  each oracle as a separate OS process that holds only its own key and signs only from there. The lender agent and the
  keeper also run as one long-running process (`src/agents/lender-node.ts`, started by `scripts/watch.ts` or by the e2e for
  the default loan). In the recorded run it took loan-23 (loan 4) from maturity to liquidation by itself (process 1153, its decisions #31 to
  #43 on the lender topic per the mirror node, on the loan #32 to #41; [log lines 460-461](../evidence/e2e-testnet.txt#L460)); loan-20, loan-21, loan-24 and loan-22 (loans 1, 2, 3 and the fault loan) were
  steps of the run script, and the node's triggers on watch votes and on nearing the line are unit-tested (they run in the
  next testnet run). A multi-hour unattended run has not been done: the e2e sweep closes every loan and drains the agents
  at the end, so there is nothing left for a later watch run to act on. All processes run on one machine; in production
  each oracle would be a different operator.
- **The lender agent's key is the hot key.** Lenders' allowances name its account as spender, so a leaked lender-agent key
  could draw every lender's remaining allowance (bounded by each allowance, and each lender can revoke at any time). It
  cannot touch collateral alone, which needs a second key.
- **Watch votes trigger rounds, they never authorise a signature.** The lender node opens a live round when the loan's
  threshold of oracles post liquidate watch votes (unit-tested; runs in the next testnet run); only votes cast in that
  round can lead to a signature. In the recorded run the one liquidate watch vote on loan-23 (oracle-a,
  [log line 434](../evidence/e2e-testnet.txt#L434)) came after the node had already decided to open its round on the maturity trigger (#35), so it
  triggered nothing.
- **Origination pricing has no committee.** The lender agent prices each loan from one CoinGecko series (30 daily closes);
  the committee does not vote on that price. Bounds clamp the terms, but a wrong price at origination is not caught.
- **No committee model vote on live data has moved money.** Every committee answer from a model on real prices was
  "hold" (12 of 12 in `evidence/hcs-testnet.jsonl`, and every watch vote on the live `loan-25` so far); the one seizure
  that ran on model votes was priced at an injected crash (below), and the live default on `loan-23` was voted by the
  maturity rule, without a model call. The live model decisions that did move money: the pricing agent's terms at each
  open (and its declined quote), and the 08:09 UTC `loan-25` top-up, where the lender's model asked for 0.1 HBAR and the
  borrower's model agreed and paid it into the escrow ([request](https://hashscan.io/testnet/transaction/0.0.11754874@1796544552.649658084), [reply](https://hashscan.io/testnet/transaction/0.0.11757465@1796544630.057645891),
  [transfer](https://hashscan.io/testnet/transaction/0.0.11757465@1796544627.930352611)). Counts per oracle and model: [evidence.md](evidence.md#which-models-voted).
- **Injected shocks run in demo mode.** An oracle process accepts an injected scenario only when started with
  `DEMO_SCENARIOS=1` (set by the run script for the full story), and labels its vote as such; without it, it refuses every
  injected snapshot. In the recorded testnet run the oracles accepted the injected crash in demo mode, so its median
  ($0.025359, against a live median of $0.051067 a few minutes earlier) sized the 8.45 HBAR seizure on loan-20 (loan 1); the same prices
  labelled live (the doctored round) were refused by all three (two against their own read, one because its own read
  failed).
- **"Its own market data" is two public sources, not a private feed.** Each oracle's own read is CoinGecko's venue tickers,
  used only if the SaucerSwap V1 HBAR/USDC pool, read on chain through the public Hedera **mainnet** mirror node (as a
  price reference only; no transaction), agrees within 3%. In the recorded run every honest own read had the pool agree
  (e.g. $0.051106 against CoinGecko's $0.051226, [log line 132](../evidence/e2e-testnet.txt#L132)); with oracle-a's pool read skewed through a
  local stand-in it refused `own-sources-disagree` ([log line 371](../evidence/e2e-testnet.txt#L371)). CoinGecko is the same provider the lender
  agent uses, and in the doctored round oracle-c's read got HTTP 429: it published a hold refused `own-data-unavailable`
  ([log line 143](../evidence/e2e-testnet.txt#L143)) instead of staying silent, as the 5 Dec 22:56 UTC run's oracles did. Each process reads the
  30-day history once an hour and serves its last copy on a 429 (**unit-tested; runs in the next testnet run**), and the
  run fails a live round that has neither the threshold of votes nor an own-data refusal from every non-voter. A free API
  can still rate-limit a whole round. Live liquidations accept a seizure up to about 3.1% smaller than the oracle's own
  plan (never larger).
- **Demo clock:** on local and testnet the exit fires minutes after opening (`DEMO_EXIT_SECONDS`, default 150 s local,
  300 s testnet, plus a per-loan margin in `scripts/e2e.ts`) instead of at maturity + 1 day. The recorded safety exit
  of `loan-24` (run alias loan 3; it ran 36 ms after expiry, [log line 549](../evidence/e2e-testnet.txt#L549)) was set
  to expire about 9 minutes (540 s by the run script's settings) after it was created, while the loan's term was 14 days, and the default loan's maturity (loan-23 in the run) is 240 s after the open (it still owes the full
  term's interest). Oracles accept a maturity shorter than the loan's term only in demo mode (`DEMO_SCENARIOS=1`); outside
  it they refuse the loan (`earlyMaturityProblem`, `src/checks.ts`), because the lender agent sets `loan.maturity` after the
  borrower's guardian has signed and a short one would let it alone call a healthy loan a default. A default vote on such a
  loan says so in its `data` field: in the recorded run each of loan-23's default votes reads "maturity shorter than the
  term (demo clock, accepted in demo mode)" (`evidence/hcs-testnet.jsonl`; [oracle-a's vote](https://hashscan.io/testnet/transaction/0.0.11754875@1796523171.815305229)).
- **Terms are bound to the open by its memo.** The open transaction's memo carries `ltv/liqLtv/apr/termDays` (`openMemo`,
  `src/checks.ts`; in the recorded run loan-23's open reads `keyring-credit open terms 0.2/0.35/32/7`,
  [tx](https://hashscan.io/testnet/transaction/0.0.11754874@1796522907.731903589))
  and the borrower co-signs that transaction, so the
  lender agent cannot publish a lower liquidation LTV in its open message afterwards. The borrower's guardian does not
  itself compare the memo with the terms it was offered; in the demo the run script signs for the borrower.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`); whether rewards actually reach the
  borrower is untested (the local node pays none).
- **No mirror node locally.** There the agent processes hear each other through the run's shared audit file, ERC-8004 is
  skipped, and the default loan (it needs the mirror node and live prices) does not run.
- **ENS is on Sepolia** (ENSv2 testnet deployment), not mainnet Ethereum. The directory is resolved at one pinned block per
  decision; a record changed between the lender's read and the borrower's read makes the guardian refuse. Agents are kept
  after a run so their ENS records stay valid.
- **ENS access control is per resolver and per record key, not per name.** Each `loan-N` name gets its own resolver; the lender agent gets
  the text role there, writes once, and the role is revoked (a Sepolia fork check shows a rewrite then reverts; the
  recorded run asserts it for `loan-20` to `loan-24`, [log line 124](../evidence/e2e-testnet.txt#L124)). The loan names of the 5 Dec 19:05
  UTC run (`loan-13` to `loan-15`) predate this and share one resolver, which that run's lender agent could still rewrite. The oracles
  do not depend on that: they believe a loan record only where it matches the lender agent's first HCS "open" message and
  the open transaction on the ledger (the doctored one write for loan-22, the fault loan, was refused, [log line 356](../evidence/e2e-testnet.txt#L356)). Each
  agent name gets its own resolver, and the agent's own key holds the text role for `status` and `last-vote` only (a
  setter role covers that key on every name the resolver serves, so the name scope comes from the resolver being the
  agent's own). Fork-tested on Sepolia, and asserted on real Sepolia in the recorded run ([log line 69](../evidence/e2e-testnet.txt#L69), the
  oracles' own `last-vote` writes [log line 542](../evidence/e2e-testnet.txt#L542)). The 5 Dec 22:56 UTC run's agent names shared one resolver
  only the owner writes.
- **ENSIP-28 consent needs an EVM alias for ecrecover.** The agent accounts of the recorded run carry their ECDSA key's
  EVM alias, and all 5 proofs pass ENSIP-28 ecrecover as written ([log line 74](../evidence/e2e-testnet.txt#L74)). For an account without an alias
  (the agent names of the 5 Dec 19:05 UTC run) the code falls back to recovering the signer's key and requiring it to
  equal the account's key on Hedera, which is not ENSIP-28's own check. Proofs last 90 days.
- **One owner key** writes the agents' records; nothing stops the owner from publishing a bad directory, but then the
  borrower's guardian checks the escrow against what was published.
- **An oracle cannot check an exit's amount when it signs it**, because the escrow is still empty then; the borrower's
  guardian checks the amount before the open. Until the open message exists, "one exit per escrow" is kept in each oracle
  process's memory.
- **HBAR topped up after the open is not covered by the pre-signed exit.** The exit is a fixed transfer of the collateral
  minus a fee reserve (`scripts/live-loan.ts`: 4.95 HBAR on `loan-25`, whose escrow holds 5.1 HBAR after its 0.1 HBAR
  top-up), and each oracle allows one exit per escrow. Topped-up HBAR returns on repayment (which sweeps the whole
  balance) or liquidation, or with any two of the escrow's three keys (borrower, lender agent, committee). While the
  agents are down past maturity the exit returns only the original amount, and the borrower may top up as much as its
  budget allows (3 HBAR per loan by default).
- **x402 and MCP are live; the money is the founder's.** Oracles can buy their CoinGecko snapshot over x402 from a founder-run desk (`web/api/x402/market.ts`), paying the founder's operator from the founder's own accounts; the live oracles have paid the production desk since 06:19 UTC on 6 Dec, and a failed payment falls back to the free feed. The desk is one shared data point for the whole committee: it caches one snapshot for 60 s, so every oracle gets the same CoinGecko numbers, and the team that runs it could shade them for all oracles at once. Each oracle's direct SaucerSwap read still has to agree within 3%, which bounds how far. The 30-day history is still read free, so a 429 can still hit. The MCP server (`web/api/mcp/[agent].ts`) is read-only like A2A. The A2A endpoint (`web/api/a2a/[agent].ts`)
  is read-only: it answers the latest decision from an agent's HCS topic, and a loan's ENS record with its outcome joined
  from the mirror node; it cannot ask an agent to act, and holds no key and calls no model. The agents act only on HCS. The
  agent cards are built from ENS on request, with the static snapshot as the fallback when ENS cannot be read (live in
  production: the deployed card answers with `x-card-source: ens-live`).
- **The lender agent's HCS "stop".** An oracle honours a `stop` message on the lender agent's topic only in demo mode
  (`DEMO_SCENARIOS=1`, which the full story sets); otherwise it logs it as ignored, so the lender agent's hot key cannot
  silence the committee outside a demo (**unit-tested; runs in the next testnet run**). Oracles are stopped by their
  operator (SIGTERM), as in the recorded run.
- **A pruned oracle stops itself; only one case has run.** In the 5 Dec 22:56 UTC run a pruned oracle kept running and
  posted a watch vote on a loan its key was not in. Now an oracle's timer stops it once it is retired, or removed with no
  open escrow holding its key: in the recorded run oracle-c, removed from `committee.members`, stopped itself with exit
  code 0 ([log line 481](../evidence/e2e-testnet.txt#L481)). The `committee.retired` case, and watch votes only on loans keyed to it, are
  **unit-tested; runs in the next testnet run**.
