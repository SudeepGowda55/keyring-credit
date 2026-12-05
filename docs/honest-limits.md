# Honest limits (full text)

The README lists these in one line each. Items marked **unit-tested; runs in the next testnet run** describe code that
is in the repo and covered by `npm test`, but has not yet run on Hedera testnet.

- **Two parties together can do anything.** Lender agent + committee can move the collateral before maturity (that is how
  liquidation works) and could also drain it or re-key the escrow, which kills the exit (a re-keyed escrow's exit fails with
  `INVALID_PAYER_SIGNATURE`). Borrower + lender agent can likewise bypass the committee. The security claim is "no single
  party and no shared contract", not "trustless". The committee is three independent agents for this reason.
- **Default liquidation is new and has not run on testnet yet** (unit-tested; runs in the next testnet run). A loan past
  maturity whose lenders the ledger shows unpaid is liquidated before its safety exit: the lender node opens a live round,
  each oracle checks maturity and non-payment itself and votes liquidate by rule (no model call), and the seizure is priced
  at the highest signer's own live price. In the recorded testnet run of 5 Dec this did not exist, so a borrower who never
  repaid would have got the collateral back through the exit and kept the USDC.
- **Any repayment blocks a default liquidation.** The rule counts USDC the borrower sent to the loan's own lenders since the
  open; if it is above zero, the oracles refuse to liquidate at maturity (and also on a price breach). Partial repayments
  are not accounted for, so a borrower could block the default rule by paying a lender a tiny amount; the exit then returns
  the collateral. Fixing this needs a repaid-versus-owed rule, not built. If the mirror node cannot be read, the maturity
  rule holds (fail closed) but a price-breach liquidation is still signed: the repayment check does not block it then.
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
  loan 4). Its start-up and "nothing to do" path ran on testnet (4 smoke runs, lender topic seq 24-31); the round and liquidation path is
  unit-tested and runs in the next testnet run. A multi-hour unattended run has not been done: the e2e sweep closes every
  loan and drains the agents at the end, so there is nothing left for a later watch run to act on. All processes run on
  one machine; in production each oracle would be a different operator.
- **The lender agent's key is the hot key.** Lenders' allowances name its account as spender, so a leaked lender-agent key
  could draw every lender's remaining allowance (bounded by each allowance, and each lender can revoke at any time). It
  cannot touch collateral alone, which needs a second key.
- **Watch votes trigger rounds, they never authorise a signature.** The lender node opens a live round when the loan's
  threshold of oracles post liquidate watch votes (unit-tested; runs in the next testnet run); only votes cast in that
  round can lead to a signature. In the recorded run, watch votes were only recorded.
- **Origination pricing has no committee.** The lender agent prices each loan from one CoinGecko series (30 daily closes);
  the committee does not vote on that price. Bounds clamp the terms, but a wrong price at origination is not caught.
- **Injected shocks run in demo mode.** An oracle process accepts an injected scenario only when started with
  `DEMO_SCENARIOS=1` (set by the run script for the full story), and labels its vote as such; without it, it refuses every
  injected snapshot. In the recorded testnet run the oracles accepted the injected crash in demo mode, so its median
  ($0.027188, against a live price near $0.0459) sized the 21.01 HBAR seizure; the same prices labelled live (the
  doctored round) were refused by all three.
- **"Its own market data" is two public sources, not a private feed.** Each oracle's own read is CoinGecko's venue tickers,
  used only if the SaucerSwap V1 HBAR/USDC pool, read on chain through the public Hedera **mainnet** mirror node (as a
  price reference only; no transaction), agrees within 3% (unit-tested; runs in the next testnet run; one read-only live
  check: 0.6% apart). In the recorded run the own read was CoinGecko only, the same provider the lender agent uses. Live
  liquidations accept a seizure up to about 3.1% smaller than the oracle's own plan (never larger).
- **Demo clock:** on local and testnet the exit fires minutes after opening (`DEMO_EXIT_SECONDS`, default 150 s local,
  300 s testnet) instead of at maturity + 1 day, and loan 4's maturity is 240 s after the open (it still owes the full
  term's interest). Oracles accept a maturity shorter than the loan's term only in demo mode (`DEMO_SCENARIOS=1`); outside
  it they refuse the loan (`earlyMaturityProblem`, `src/checks.ts`), because the lender agent sets `loan.maturity` after the
  borrower's guardian has signed and a short one would let it alone call a healthy loan a default. A default vote on such a
  loan says so in its `data` field (unit-tested; runs in the next testnet run).
- **Terms are bound to the open by its memo** (unit-tested; runs in the next testnet run). The open transaction's memo
  carries `ltv/liqLtv/apr/termDays` (`openMemo`, `src/checks.ts`) and the borrower co-signs that transaction, so the
  lender agent cannot publish a lower liquidation LTV in its open message afterwards. The borrower's guardian does not
  itself compare the memo with the terms it was offered; in the demo the run script signs for the borrower.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`); whether rewards actually reach the
  borrower is untested (the local node pays none).
- **No mirror node locally.** There the agent processes hear each other through the run's shared audit file, ERC-8004 is
  skipped, and loan 4 (it needs the mirror node and live prices) does not run.
- **ENS is on Sepolia** (ENSv2 testnet deployment), not mainnet Ethereum. The directory is resolved at one pinned block per
  decision; a record changed between the lender's read and the borrower's read makes the guardian refuse. Agents are kept
  after a run so their ENS records stay valid.
- **ENS access control is per resolver, not per record.** From the next run each `loan-N` name gets its own resolver; the
  lender agent gets the text role there, writes once, and the role is revoked (a Sepolia fork check shows a rewrite then
  reverts). Loans 13-15 predate this and share one resolver, which the lender agent could still rewrite. The oracles no
  longer depend on that: they believe a loan record only where it matches the lender agent's first HCS "open" message and
  the open transaction on the ledger. Per-agent setter roles were not done: a resolver role applies to every name that
  resolver serves.
- **ENSIP-28 consent on today's names uses a Hedera key match.** The agent accounts of the recorded run have no EVM alias,
  so ENSIP-28's own ecrecover check cannot pass for them; the code recovers the signer's key and requires it to equal the
  account's key on Hedera. From the next run agent accounts carry their ECDSA key's EVM alias and pass ecrecover as written
  (smoke-tested on testnet with throwaway aliased accounts). Proofs last 90 days.
- **One owner key** writes the agents' records; nothing stops the owner from publishing a bad directory, but then the
  borrower's guardian checks the escrow against what was published.
- **An oracle cannot check an exit's amount when it signs it**, because the escrow is still empty then; the borrower's
  guardian checks the amount before the open. Until the open message exists, "one exit per escrow" is kept in each oracle
  process's memory.
- **No x402.** Market data comes from free public APIs. **No MCP server and no A2A server**: the A2A agent cards are
  static discovery documents pointing at each agent's HCS topic.
