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
  holding the two keys that move the collateral. Nothing checks committee independence, recent changes to
  `committee.members`, or overlap between the lender key and committee keys. The borrower's guardian does not help here:
  it checks the escrow against what ENS publishes, and ENS is what changed. Escrows already open keep the keys they were
  built with. Not built: a timelock on committee or key changes, a lender/committee overlap check, borrower-side key
  pinning, a multisig parent owner.
- **Default liquidation has run once on testnet, on a demo clock.** A loan past maturity whose lenders the ledger shows
  unpaid is liquidated before its safety exit: the lender node opens a live round, each oracle checks maturity and
  non-payment itself and votes liquidate by rule (no model call), and the seizure is priced at the highest signer's own
  live price. In the testnet run of 5 Dec 22:56 UTC loan 4 (`loan-18.keyring-credit.eth`) matured 240 s after its open,
  unpaid; the lender node opened the round itself ([log line 320](../evidence/e2e-testnet.txt#L320)), oracle-a, -b and -d voted liquidate by rule,
  and the seizure (5.20 HBAR at $0.051971) ran before the exit ([log line 361](../evidence/e2e-testnet.txt#L361)). That is one loan, once.
- **Repayment: in the recorded run any repayment blocked a liquidation; fixed in code, not yet run on testnet.** The
  recorded run's rule counted every USDC payment from the borrower to the loan's lenders since the open (per borrower, not
  per loan), and any amount above zero made the oracles refuse to liquidate, at maturity and on a price breach; a borrower
  could block the default with a tiny payment and the exit then returned all the collateral. Now (**unit-tested; runs in
  the next testnet run**): a payment counts for a loan only if its memo is exactly `keyring-credit repay <escrow>` or it
  moves HBAR out of that escrow (the atomic repay); an untagged payment, or one tagged to another loan, counts for nothing
  (a borrower who repays in full without the memo is still in default at maturity, and the liquidation pays the lenders a
  second time out of its collateral). Credit per lender is capped at its owed leg. Only a full repayment blocks a liquidation; a partial or dust repayment
  shrinks it: the oracles measure LTV on what is still owed, vote liquidate by rule at maturity, and the lender node pays
  each lender only its unpaid rest. Two remaining gaps: the oracles accept any leg from their own reading of a lender's
  unpaid rest up to its full owed leg (so a payment landing between the lender's and an oracle's ledger reads does not
  fail the liquidation), which means if the lender agent schedules the full owed legs, the lenders are paid the repaid part
  twice, out of the borrower's collateral, and the committee signs it; and if an oracle cannot read the ledger at maturity it
  holds (fail closed), so while the agents are down or the mirror node is unreadable the exit returns the collateral and
  the lenders are not repaid. A price-breach liquidation is still signed with an unreadable ledger, for the full owed legs.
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
  loan 4). In the recorded run it took loan 4 from maturity to liquidation by itself (process 33993, lender topic
  messages #22 to #34, its decisions on the loan #23 to #31 ([log line 355](../evidence/e2e-testnet.txt#L355)), [log line 356](../evidence/e2e-testnet.txt#L356)); loans 1 to 3 were steps of the run script, and the node's triggers on
  watch votes and on nearing the line are unit-tested (they run in the next testnet run). A multi-hour unattended run has
  not been done: the e2e sweep closes every
  loan and drains the agents at the end, so there is nothing left for a later watch run to act on. All processes run on
  one machine; in production each oracle would be a different operator.
- **The lender agent's key is the hot key.** Lenders' allowances name its account as spender, so a leaked lender-agent key
  could draw every lender's remaining allowance (bounded by each allowance, and each lender can revoke at any time). It
  cannot touch collateral alone, which needs a second key.
- **Watch votes trigger rounds, they never authorise a signature.** The lender node opens a live round when the loan's
  threshold of oracles post liquidate watch votes (unit-tested; runs in the next testnet run); only votes cast in that
  round can lead to a signature. In the recorded run two liquidate watch votes on loan 4 (oracle-c, no longer a member, and
  oracle-d) came after the node had already decided to open its round on the maturity trigger (#26), so they triggered nothing.
- **Origination pricing has no committee.** The lender agent prices each loan from one CoinGecko series (30 daily closes);
  the committee does not vote on that price. Bounds clamp the terms, but a wrong price at origination is not caught.
- **Injected shocks run in demo mode.** An oracle process accepts an injected scenario only when started with
  `DEMO_SCENARIOS=1` (set by the run script for the full story), and labels its vote as such; without it, it refuses every
  injected snapshot. In the recorded testnet run the oracles accepted the injected crash in demo mode, so its median
  ($0.032446, against a live price near $0.0513) sized loan 1's 14.42 HBAR seizure; the same prices labelled live (the
  doctored round) were refused by all three.
- **"Its own market data" is two public sources, not a private feed.** Each oracle's own read is CoinGecko's venue tickers,
  used only if the SaucerSwap V1 HBAR/USDC pool, read on chain through the public Hedera **mainnet** mirror node (as a
  price reference only; no transaction), agrees within 3%. In the recorded run every own read had the pool agree
  ($0.050795 to $0.051631, e.g. [log line 121](../evidence/e2e-testnet.txt#L121)); the refusals for disagreeing or unreadable own sources
  (`own-sources-disagree`, `own-data-unavailable`) are unit-tested and run in the next testnet run. CoinGecko is the same
  provider the lender agent uses, and in one live round of the recorded run two oracles cast no vote in time after CoinGecko
  HTTP 429 errors: the error escaped the vote and nothing was published. Now (**unit-tested; runs in the next testnet
  run**) an oracle that cannot read its own data publishes a hold refused `own-data-unavailable`, each process reads the
  30-day history once an hour and serves its last copy on a 429, and the run fails a live round that has neither the
  threshold of votes nor an own-data refusal from every non-voter. A free API can still rate-limit a whole round.
  Live liquidations accept a seizure up to about 3.1% smaller than the oracle's own plan (never larger).
- **Demo clock:** on local and testnet the exit fires minutes after opening (`DEMO_EXIT_SECONDS`, default 150 s local,
  300 s testnet) instead of at maturity + 1 day, and loan 4's maturity is 240 s after the open (it still owes the full
  term's interest). Oracles accept a maturity shorter than the loan's term only in demo mode (`DEMO_SCENARIOS=1`); outside
  it they refuse the loan (`earlyMaturityProblem`, `src/checks.ts`), because the lender agent sets `loan.maturity` after the
  borrower's guardian has signed and a short one would let it alone call a healthy loan a default. A default vote on such a
  loan says so in its `data` field: in the recorded run each of loan 4's default votes reads "maturity shorter than the
  term (demo clock, accepted in demo mode)" (`evidence/hcs-testnet.jsonl`; [oracle-a's vote](https://hashscan.io/testnet/transaction/0.0.11753070@1796512761.374531443)).
- **Terms are bound to the open by its memo.** The open transaction's memo carries `ltv/liqLtv/apr/termDays` (`openMemo`,
  `src/checks.ts`; in the recorded run loan 4's open reads `keyring-credit open terms 0.4/0.55/24/14`,
  [tx](https://hashscan.io/testnet/transaction/0.0.11753068@1796512415.106643634))
  and the borrower co-signs that transaction, so the
  lender agent cannot publish a lower liquidation LTV in its open message afterwards. The borrower's guardian does not
  itself compare the memo with the terms it was offered; in the demo the run script signs for the borrower.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`); whether rewards actually reach the
  borrower is untested (the local node pays none).
- **No mirror node locally.** There the agent processes hear each other through the run's shared audit file, ERC-8004 is
  skipped, and loan 4 (it needs the mirror node and live prices) does not run.
- **ENS is on Sepolia** (ENSv2 testnet deployment), not mainnet Ethereum. The directory is resolved at one pinned block per
  decision; a record changed between the lender's read and the borrower's read makes the guardian refuse. Agents are kept
  after a run so their ENS records stay valid.
- **ENS access control is per resolver and per record key, not per name.** Each `loan-N` name gets its own resolver; the lender agent gets
  the text role there, writes once, and the role is revoked (a Sepolia fork check shows a rewrite then reverts; the
  recorded run asserts it for `loan-16` to `loan-19`, [log line 113](../evidence/e2e-testnet.txt#L113)). The loan names of the 5 Dec 19:05
  UTC run (`loan-13` to `loan-15`) predate this and share one resolver, which that run's lender agent could still rewrite. The oracles
  do not depend on that: they believe a loan record only where it matches the lender agent's first HCS "open" message and
  the open transaction on the ledger. In the recorded run all agent names shared one resolver only the owner writes. Now
  each agent name gets its own resolver, and the agent's own key holds the text role for `status` and `last-vote` only
  (a setter role covers that key on every name the resolver serves, so the name scope comes from the resolver being the
  agent's own). Fork-tested on Sepolia; **unit-tested; runs in the next testnet run** on real Sepolia.
- **ENSIP-28 consent needs an EVM alias for ecrecover.** The agent accounts of the recorded run carry their ECDSA key's
  EVM alias, and all 5 proofs pass ENSIP-28 ecrecover as written ([log line 68](../evidence/e2e-testnet.txt#L68)). For an account without an alias
  (the agent names of the 5 Dec 19:05 UTC run) the code falls back to recovering the signer's key and requiring it to
  equal the account's key on Hedera, which is not ENSIP-28's own check. Proofs last 90 days.
- **One owner key** writes the agents' records; nothing stops the owner from publishing a bad directory, but then the
  borrower's guardian checks the escrow against what was published.
- **An oracle cannot check an exit's amount when it signs it**, because the escrow is still empty then; the borrower's
  guardian checks the amount before the open. Until the open message exists, "one exit per escrow" is kept in each oracle
  process's memory.
- **No x402.** Market data comes from free public APIs. **No MCP server.** The A2A endpoint (`web/api/a2a/[agent].ts`)
  is read-only: it answers the latest decision from an agent's HCS topic and a loan's ENS record; it cannot ask an agent to
  act, and holds no key. The agents act only on HCS.
- **The lender agent's HCS "stop".** An oracle honours a `stop` message on the lender agent's topic only in demo mode
  (`DEMO_SCENARIOS=1`, which the full story sets); otherwise it logs it as ignored, so the lender agent's hot key cannot
  silence the committee outside a demo. Oracles are stopped by their operator (SIGTERM). The recorded run predates this.
- **A pruned oracle kept running in the recorded run** and posted a watch vote on a loan its key was not in (oracle-c on
  loan 4). Now an oracle's timer stops it once it is retired, or removed with no open escrow holding its key, and it posts
  watch votes only on loans keyed to it (**unit-tested; runs in the next testnet run**).
- **The run operator co-signed the recorded run's script-created schedules** (the safety exits and loan 1's liquidation):
  the Hedera SDK signs with its client's operator key, which also lands on the scheduled transaction. The operator is no
  escrow key, so the signature moves nothing (schedule 0.0.11753375, created by the lender node in its own process, has
  none). The next run creates schedules through a client with no operator (`bareClient`); typechecked, runs in the next
  testnet run.
