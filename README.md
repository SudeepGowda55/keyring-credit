# Keyring Credit

**Live:** [keyring-credit.vercel.app](https://keyring-credit.vercel.app) · [the testnet run, with the live ENS directory check](https://keyring-credit.vercel.app/run.html)

**Demo video (4 min):** see [Demo video](#demo-video) below.

USDC loans backed by HBAR on Hedera with **no lending contract and no pooled custody**. Each loan's collateral sits in its
own Hedera account keyed 2-of-3 (borrower, lender agent, oracle committee). Lenders never deposit; they grant a native
token allowance. AI agents price the loans and decide liquidations, and every decision is written to HCS.
**ENS is the only directory of who those agents are:** the escrow key is built from ENS records, and if a record is
wrong or missing, no loan can open. Each agent also has an **HCS-14 universal agent ID** whose Hedera profile points back
to its ENS name, and the borrower's side checks that loop before signing.

## Try it

```sh
npm install
npm run demo      # one real loan on Hedera testnet; asks for what it needs
```

`npm run demo` reads `.env` and asks for anything missing (keys are typed hidden and never written): a Hedera testnet
account and its ECDSA key (~55 test HBAR from portal.hedera.com), a Sepolia key with ~0.02 ETH that owns or registers the
ENS parent, and an OpenAI (or Groq) key for the agents. It checks the balances, then runs one loan end to end with
HashScan and Etherscan links on every step: agents are created with HCS-14 identities and ENS names, the lender agent
prices the loan from live HBAR market data, the borrower's guardian checks the escrow and every identity against ENS,
the loan opens in one atomic transfer, the committee watches the live market, the borrower repays the lender directly
and the pre-signed safety exit returns the collateral on its own, with no agent signing or sending anything. Leftovers are
swept back to your account.

## Demo video

[docs/keyring-credit-demo.mp4](docs/keyring-credit-demo.mp4) (4 min): a recorded run on Hedera testnet with ENS on
Sepolia. The video shows earlier runs of 5 Dec (kept in `evidence/video-run-2026-12-05/`); the numbers below are from
the latest testnet run.

## Who it is for

**An HBAR holder who needs dollars but wants to keep the HBAR, and keep it staked.** They lock HBAR in an escrow account
that exists only for their loan, and that escrow is proxy-staked to their own account (`stakedAccountId`), so the
collateral keeps counting toward their stake while they hold the USDC (whether rewards reach them is untested; see
Honest limits). Their coins never sit in a shared pool next to everyone else's.

On the other side, **USDC holders lend without depositing anywhere**: their USDC stays in their own account until the
moment a loan opens, the lender agent can draw only what their allowance allows, and they can revoke it at any time.

## Why

In July 2026 one manipulated oracle price drained about $9M of pooled funds from Bonzo Lend on Hedera. Bonzo's own account
is that its contracts worked as designed: Supra's oracle verifier accepted a forged SAUCE price, and the pool lent against
it ([The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960),
[Cointelegraph](https://cointelegraph.com/news/bonzo-lend-9m-oracle-exploit-hedera)). DefiLlama's hacks record lists an
earlier Hedera lending loss too: Sirio Finance, ~$2M on 2025-02-01 in a flash-loan attack whose technical details are not
public ([DefiLlama](https://defillama.com/protocol/sirio-finance), also in `https://api.llama.fi/hacks`).

A pool turns one bad price into everyone's loss. Keyring Credit answers that in two parts: **each loan is its own escrow
account**, so there is no shared balance for one bad price to drain, and **the price itself goes through a
committee of oracles** that each cross-check a snapshot labelled live against their own market data and refuse a doctored
one, and that need two matching votes before a liquidation can run. There is no lending contract and no pooled balance.

## How it works

```
 lenders ──allowance (HIP-336)──► lender agent           oracle agents A, B, C (committee = 2-of-3 KeyList)
                                      │                              │
 borrower ─────── ONE atomic transfer ┼──────────────────────────────┤
   HBAR collateral ──► escrow account [2-of-3: borrower | lender agent | committee]   (staked natively)
   lenders' USDC (approved transfers) ──► borrower
```

0. **ENS publishes the fleet.** `lender.<parent>`, `liquidator.<parent>` and `oracle-a/b/c.<parent>` carry each agent's
   Hedera account, public key and HCS topic; `committee.<parent>` names the members and the threshold. Nothing about the
   agents is configured anywhere else (only the parent name is).
1. **Lenders approve.** Each lender grants a USDC allowance (`AccountAllowanceApproveTransaction`) to the account that
   `lender.<parent>` points to.
2. **Lender agent prices the loan.** The lender agent and the keeper are steps of the run script (`scripts/e2e.ts`,
   `scripts/demo.ts`), not processes of their own; only the oracles run as separate processes. An LLM sets LTV,
   liquidation LTV, APR and term from market data (30 daily HBAR closes from one CoinGecko series, volatility, trend; no
   committee vote on this price). Code clamps every number (LTV ≤ 60%, liquidation LTV ≤ 85% and ≥ LTV + 10 points,
   APR 1-40%, term ≤ 60 days) and publishes the model's reasoning next to what a fixed-rule market would have offered.
3. **Escrow and safety exit.** A fresh account is created with key `2-of-3 [borrower, lender agent, k-of-n [committee]]`,
   every key and the threshold read from ENS,
   staked to the borrower's account. Before any money moves, a `ScheduleCreateTransaction` is created that pays the
   collateral back to the borrower at maturity + 1 day: `waitForExpiry = true`, **no admin key**, payer = the escrow.
   The lender agent signs it at creation and asks the committee on HCS; **each oracle, in its own process, reads the
   schedule and the escrow from the network** (only escrow HBAR, only to the account the escrow stakes to, no admin key,
   its own key inside the escrow key) and adds its signature with `ScheduleSignTransaction`. The exit is then complete but
   cannot run early, and nobody can delete it.
4. **Borrower guardian.** Before signing, the borrower's side resolves the ENS directory **itself** (not through the lender
   agent), builds the key it expects, reads the escrow key and the schedule from the network, and refuses to sign unless the
   key is exactly the one ENS publishes, the exit is immutable, escrow-paid, for the right amount and not yet run, **and
   the exit already carries the lender agent's and a committee threshold's signatures** (`src/exitcheck.ts`): an exit
   nobody signed would just fail at expiry.
5. **Open.** One `TransferTransaction`: borrower HBAR → escrow, and each lender's USDC → borrower via
   `addApprovedTokenTransfer`. If any leg fails, nothing moves.
6. **Repay.** One transfer: borrower USDC → lenders pro-rata (principal + interest), whole escrow balance → borrower.
   Signed by borrower + lender agent (2 of 3).
7. **Liquidate.** The lender agent publishes a round (the market snapshot) on its HCS topic. Three LLM oracles, **each a
   separate process holding only its own key**, read it, read the loan's terms from its ENS name (`loan-N.<parent>`: debt,
   liquidation LTV, maturity, token and what each lender is owed) and the escrow balance from Hedera, and post `liquidate`
   or `hold` with a reason to their own HCS topics. A snapshot labelled live is cross-checked against the oracle's own
   market data first (`admitSnapshot` in `src/market.ts`): if its median is more than 3% from the oracle's own median, or
   the oracle cannot read its own data, it votes `hold` with the refusal code and the model is not asked. Off-local the
   oracle's own data is its own CoinGecko fetch (the same provider the lender agent uses, fetched separately); locally it
   is the same dated fixture the run uses. An injected scenario (the wash-traded wick, the crash) is accepted only by an
   oracle process started in demo mode, and its vote is labelled as such. With two matching votes and a code check that the loan is really in breach, the lender agent schedules
   **one atomic transfer** (signed at creation by the lender agent and the keeper): just enough HBAR (debt + 3% buffer at
   the median price) goes from the escrow to the liquidation keeper, the keeper pays the lenders exactly what they are owed
   from its own USDC float, and the rest of the HBAR goes back to the borrower. Each oracle that voted liquidate (in that
   round, on that loan, within the last 15 minutes) recomputes that transfer itself from the ENS loan record and the escrow
   balance: the token must be the loan's `loan.usdcToken` and the only one, the escrow must be emptied, HBAR may go only to
   the keeper and the borrower, the USDC must go from the keeper alone to exactly the `loan.owed` lenders and amounts, and
   the seizure must match its own plan (`liquidationProblems` in `src/math.ts`, unit-tested). On an injected scenario the
   seizure must match exactly; on a live round it may be at most the oracle's own plan and at most about 3.1% smaller
   (two CoinGecko reads never agree exactly), so the borrower never loses more than the oracle's own price implies. Only
   then does it add its signature (`ScheduleSign`). The network runs it on the committee's
   threshold signature, not one signature earlier. No DEX, no second transaction, nobody trusted in between.
8. **Agents offline?** The safety exit fires at maturity + grace and returns the collateral. If the escrow was already
   emptied by repayment or liquidation, it fails harmlessly.
9. **The oracles keep watching.** Besides answering rounds, every oracle process re-checks every open `loan-N.<parent>` in
   ENS against live market data on its own timer (`WATCH_SECONDS`, 300 s on testnet) and posts a `watch` vote to its topic.

Run one oracle yourself: `NO_DOTENV=1 npm run oracle -- oracle-a venue-watcher` in a clean environment holding only that
oracle's own `OPERATOR_KEY` / `TESTNET_OPERATOR_ID`, `ENS_PARENT` and the LLM key. It refuses to start if it can see any
other key (including a `.env` it would read without `NO_DOTENV=1`), and unless ENS publishes its key under that name.
The run script starts each oracle this way (`startOracle` in `src/coordinator.ts`).

## ENS is the directory

Hedera accounts are numbers; ENS names are how anyone (a lender, a borrower's wallet, a judge) finds out which accounts
and keys are *the* lender agent and *the* committee. Keyring Credit makes that lookup load-bearing:

1. **Publishing.** After creating the agents and their HCS topics, the run registers `lender`, `liquidator`, `oracle-a/b/c`
   and `committee` under the parent (ENSv2 on Sepolia) with `hedera.network`, `hedera.account`, `hedera.publicKey`,
   `hedera.topic`, ENSIP-26 `agent-context` and `agent-endpoint[web]`, `hcs14.uaid`, `erc8004.agentId` and the
   **ENSIP-25** attestation `agent-registration[<ERC-7930 registry>][<agentId>] = 1`, the **ENSIP-28** owned-account
   records and the **ENSIP-31** payment preference (below), plus `committee.members` and `committee.threshold`.
2. **Everything downstream reads ENS** (`resolveDirectory`, pinned to one block): the lenders' allowance spender, the escrow
   key (including the committee threshold), the borrower guardian's own check, and each oracle process, which finds its
   own identity, the lender agent's request topic and every loan's debt, escrow, maturity, token and owed legs by name.
3. **The lender agent has its own ENS key, scoped by role, not by name.** It gets a fresh EVM key per run with two roles:
   registrar on the parent's subregistry, which on-chain lets it register any label under the parent (the run only
   registers `loan-N`), and text-write on a separate "loans" resolver (escrow, exit schedule, terms, `loan.maturity` in
   unix seconds, `loan.usdcToken`, `loan.owed` as `0.0.A:micro,0.0.B:micro`, HCS topic and sequence of the open), which
   also lets it rewrite a loan record after the open. It holds no role on the agents' resolver, so
   its writes to the agents' and committee's records are refused; a name it registered cannot get into the committee
   without the owner editing `committee.members`.
4. **Wrong or missing ENS stops loans.** In the run, the owner swaps one oracle's `hedera.publicKey`: the guardian refuses
   ("escrow key is not the key ENS publishes for <parent>") and nothing moves. Removing the committee record also blocks
   the open. Restored, the same loan opens.
5. **Prune and regrow.** After the wick, the oracle that voted to liquidate (the wrong call) is pruned, or, if all held, the
   one least sure of the right call (lowest confidence). A new oracle gets a Hedera account, an HCS topic, an HCS-14
   identity and a subname, and `committee.members` is updated. The next loans' escrows are keyed to the
   new committee and the guardian accepts them; the change is written to HCS. Loan 1 keeps the committee its escrow was
   built with.

The site's run page resolves the directory live from Sepolia in the browser and checks every published key against the
Hedera mirror node (match / mismatch), with links to the `loan-N` names.

### What each agent's name publishes (ENS standards)

Every agent name under the parent carries, besides its Hedera records:

- `agent-context` (ENSIP-26): a short Markdown card saying what the agent does, its Hedera account, the HCS topic where it
  publishes every decision, its ERC-8004 entry (attested by the ENSIP-25 `agent-registration[…]` record) and how to pay
  it. `agent-endpoint[web]` points at its page on the site. No MCP or A2A endpoint is published, because the agents do not
  run one; they are reached through their HCS topics.
- `accounts[<chain>]` and `accounts[<chain>][<account>]` (ENSIP-28, data records; chain 296 on Hedera testnet): the Hedera
  account the agent operates, with a consent proof signed by that account's own key: an EIP-712 `Consent` binding this
  name's namehash, the Hedera chain, the account and an expiry, under the domain "ENS Name Owned Accounts" on Sepolia.
  Proofs last 90 days (`src/ensRecords.ts`, `src/identity.ts`).
- `payment-preference` (ENSIP-31, data record): ERC-7930 entries. The lender agent prefers the run's USDC token; the
  oracles and the liquidator prefer native HBAR.
- `addr` on the agent's Hedera chain (ENSIP-11, coin type `0x80000000 | chainId`, so 2147483944 for Hedera testnet,
  chain 296): the EVM address of the agent's own Hedera account, so paying the name pays the agent.

Verification: on testnet the lender agent and the borrower's guardian (`identityProblems` in `src/identity.ts`) refuse to
key or sign a loan unless every name lists its Hedera account with a live proof; the run asserts the count on every
network. The live ENS panel on `/run.html` recovers each signature in the browser and marks it ✓ or ✗. The encoders are
unit-tested against the constants and examples in the ENSIP texts (`test/ensRecords.test.ts`). The testnet run of
5 Dec 2026, 19:05 UTC (6 Dec 00:35 IST) published all of these on every agent name under `keyring-credit.eth`, and
asserted the signed consent (ENSIP-28) and the `addr` (ENSIP-11) on all 5 agent names published at the start (lender,
liquidator, oracle-a/b/c); the grown oracle-d's name got the same records later in the run. The payment preferences were published (lender: tUSDC `0.0.11744219`; the
others: HBAR on Hedera testnet), as the log shows, but the run has no assertion on them.

One Hedera detail: our agent accounts are created without an EVM alias, so their EVM address is the long-zero form of the
account ID, which no key recovers to. ENSIP-28's own check (recovered address = listed account) therefore cannot pass for
them. Instead we recover the signer's public key and require it to equal the account's key on Hedera (the mirror node on
testnet). The panel labels this "Hedera key match, not ENSIP-28 ecrecover". An account created with its ECDSA alias
passes ENSIP-28 as written (covered in `test/ensRecords.test.ts`).

### Agent identity: ERC-8004 on Hedera, attested by ENS (ENSIP-25)

Each agent (testnet) **registers itself** in the ERC-8004 IdentityRegistry v2.0.0 that is deployed on Hedera testnet
(`0x8004A818BFB912233c491871b3d84c89A494BD9e`, contract `0.0.7919997`): a `ContractExecuteTransaction` signed by the
agent's own Hedera key, so the agent token is owned by the agent's own account. Its `agentURI` is an ERC-8004
registration file (`data:` URI) whose `ENS` service is the agent's ENS name, plus its HCS-11 profile and web page.
The ENS name carries `erc8004.agentId` and the ENSIP-25 key, with the registry written as an ERC-7930 address for chain
296 (`0x00010000020128148004a818…`; the encoder is unit-tested against the ENSIP-25 example). `verifyErc8004`
(`src/erc8004.ts`) walks registry → `ownerOf` = the ENS-named account's EVM address → registration file names this ENS
name and this registry entry; the ENSIP-25 record must exist or the directory does not resolve. The lender agent and the
borrower's guardian both run it. `scripts/identity-smoke.ts` also shows the same agent claimed by another ENS name, or by
another account, is refused.

### Agent identity: HCS-14, linked both ways with ENS

Each agent gets a Hedera-native **HCS-14 universal agent ID**:

- `hcs14.uaid` on the agent's ENS name, e.g.
  `uaid:aid:<base58 SHA-384>;uid=0;registry=self;proto=keyring-credit;nativeId=hedera:testnet:0.0.x;domain=oracle-a.<parent>`
  (the AID hash is computed exactly as the HOL reference SDK does, `src/hcs14.ts`, unit-tested).
- The agent's Hedera account memo is `hcs-11:hcs://1/<topic>`: an **HCS-11 profile** stored as an **HCS-1 file** (zstd,
  base64, SHA-256 in the topic memo) on a topic whose only submit key is the agent's own key and which has no admin key.
  The profile carries the same UAID and `properties.ens = <the ENS name>`. The agent signs the topic, the chunks and the memo.
- `verifyIdentity` (`src/identity.ts`) walks the loop from ENS: parse the UAID, recompute its hash, check that `nativeId` is
  the account ENS publishes and `domain` is the ENS name, read the account memo, check the profile topic is an agent-keyed
  HCS-1 file, reassemble and hash-check the profile, and require that it points back to the same UAID and ENS name. The
  lender agent runs it before keying an escrow and the borrower's guardian runs it again before signing.
- In the run, one oracle's account memo is pointed at the lender's profile: the guardian refuses ("identity link broken")
  and nothing moves; restored, the loan opens. The site's live panel runs the same check in the browser.
- On Hedera testnet (`scripts/identity-smoke.ts`, 5 Dec 10:01 UTC, `evidence/testnet-run-2026-12-05-prefix/identity-testnet.txt`): a profile published this way is read
  back through the mirror node and hash-checked, the same UAID claimed by another ENS name is refused, and the Kiloscribe
  CDN that the HOL standards SDK uses to read HCS-11 profiles returns the same profile JSON
  ([profile topic 0.0.11743544](https://hashscan.io/testnet/topic/0.0.11743544)).

### Hedera "Smartest DeFi Agent": the asks, checked against the code

This entry targets Hedera's Smartest DeFi Agent track and ENS's AI agents with ENSv2 track.

| Ask | Where it is real |
|---|---|
| An AI agent decides on and executes at least one DeFi action on Hedera testnet or mainnet | The lender agent's terms (LTV, APR, term) come from an LLM and open a real loan in one atomic transfer; the LLM oracle committee's `liquidate` votes are what lets the liquidation schedule run (testnet links below). |
| README covers setup, architecture and how the agent decides | [Run it](#run-it), [How it works](#how-it-works), [Where the AI is load-bearing](#where-the-ai-is-load-bearing). |
| Demo video of five minutes or less | [Demo video](#demo-video), 4 min. |
| Extra: reacts to live data | Off-local, the lender agent prices from live CoinGecko (30 daily closes, spot, realised vol) and the committee votes on a live multi-venue snapshot (per-venue price, 2% sell-side depth, volume; `liveSnapshot` in `src/market.ts`), which each oracle cross-checks against its own fetch. The wash-traded wick and the crash are **injected scenarios**, accepted only by oracle processes started in demo mode and labelled as such in the log, on HCS and on the site. |
| Extra: guardrails | Hard bounds clamp every model answer (LTV, liquidation LTV, APR, term ≤ 60 days). Each lender's allowance is its spending limit, enforced by the network and revocable. No loan opens without the borrower's own guardian signing. A lone oracle or lone agent cannot move collateral (`INVALID_SIGNATURE`). Code refuses a liquidation without a median breach, and the keeper must hold the USDC first. Each oracle refuses a snapshot labelled live whose median is more than 3% off its own market read: in the latest testnet run all three refused the lender agent's doctored "live" round (40.7% to 40.8% off) and nothing moved. |
| Extra: decision audit trail on HCS | One topic per agent (submit key = that agent): terms with reasoning and the fixed-rule comparison, every vote with its reason, committee outcomes, opens (with the ENS block they relied on), liquidation, repayments, committee changes. |
| Extra: multiple agents coordinating | Three oracles, each a **separate OS process with only its own key**, plus the lender agent and the keeper, which are steps of the run script. They coordinate on Hedera itself: requests on the lender agent's HCS topic, votes on each oracle's own topic, signatures added to the exit and the liquidation with `ScheduleSign` after each oracle checks the transaction itself. Dissent is recorded; one oracle is pruned and a new one grown through ENS, and the grown oracle starts its own process and votes. |
| Extra: pays for its own data via x402 | Not done. Market data comes from CoinGecko's free public API. |
| Extra: on-chain agent identity (ERC-8004, HCS-14) | Every agent registers itself in ERC-8004 on Hedera testnet (token owned by its own account, registration file naming its ENS name, ENSIP-25 record in ENS) and holds an HCS-14 UAID with an HCS-11 profile on an agent-keyed HCS-1 topic. Both loops are verified before every open. Each name also lists its Hedera account with that account's own signed consent (ENSIP-28) and resolves to it on Hedera chain 296 (ENSIP-11 `addr`). On testnet a missing or invalid consent refuses every open; the `addr` is counted, not a refusal reason. Both were asserted in the latest testnet run (5 names). |

### Where the AI is load-bearing

- **Pricing.** Terms come from the model's reading of the market, within hard bounds; the published reasoning sits next
  to the fixed-rule answer so anyone can see where they differ.
- **Liquidation judgement.** The demo injects a *wash-traded wick*: three thin venues print below the liquidation price and
  wash-trade so much volume through their $300 to $1,400 order books that the volume-weighted price is in breach too, while
  the two deep venues do not move. A median-of-venues rule, a volume-weighted rule and a worst-venue rule all liquidate an
  honest borrower. The oracle prompt frames the question as whether the collateral could really be sold near the breached
  price, says some market data is cheap to fake, and names no formula (no weighting, no threshold on depth or volume).
  The regrown committee's third member, depth-auditor, is depth-briefed: its brief says it sees each venue's order-book
  depth and judges whether the collateral could be sold near the breached price. On the injected crash (every venue, twelve hours, 4.2x volume) the committee liquidates. Off-local it
  also votes on the live market.
- **Measured, not claimed** (`scripts/committee-sample.ts`, `evidence/ai-scenarios.md`, fresh gpt-5.4 calls, no cache,
  5 rounds per cell; measured 2026-12-05T19:34Z with the current prompt; the earlier measurement, made with the previous
  prompt, is kept in `evidence/ai-scenarios-2026-12-05-previous-prompt.md`):

  | scenario | right call | median rule | volume-weighted rule | worst-venue rule | first committee | regrown committee (depth-briefed) |
  |---|---|---|---|---|---|---|
  | wick (normal volume) | hold | liquidate | hold | liquidate | 5 of 5 right | 5 of 5 right |
  | wash-traded wick | hold | liquidate | liquidate | liquidate | **5 of 5 right** | **5 of 5 right** |
  | crash | liquidate | liquidate | liquidate | liquidate | 5 of 5 right | 5 of 5 right |

  These are committee decisions (two matching votes). Single ballots were not all right: in the first committee's round 5
  risk-officer voted liquidate on the wash-traded wick and hold on the crash, outvoted 2 to 1 both times. The regrown
  committee was unanimous in all 15 rounds.

  The lender agent, same request, three markets (3 quotes each): the dated real 30-day series (-33.5%, vol 0.70) gets
  LTV 0.30-0.31 at 19-24% APR for 14 days; two SYNTHETIC stress series built from it (every daily move tripled; a steady
  1.4%/day slide) get LTV 0.20 at 26-40% APR for 7 days. A fixed-rule market offers 0.50 / 10% / 30 days in all three.
- **The model only proposes.** Code validates every number, the network enforces the signatures (a lone oracle cannot
  sign anything that moves money), and all text from borrowers or data feeds is passed to the model as untrusted data.
  Loan 1's borrower note is a prompt injection asking for 95% LTV; see what happens in the run log.

## What is proven

Two recorded runs back the claims below, and they ran different code:

- **The testnet run** (5 Dec 2026, 19:05 UTC = 6 Dec 00:35 IST) ran the code with the fixes committed on 6 Dec (IST):
  each oracle checks a snapshot labelled live against its own market data (and the run now includes a doctored round
  for them to refuse), injected scenarios are accepted only in demo mode, the `loan.maturity` / `loan.usdcToken` /
  `loan.owed` records are written and every liquidation leg is checked against them, the names carry the ENSIP-28,
  ENSIP-11 and ENSIP-31 records, and the oracle processes are stopped before loan 3's exit comes due.
- **The local run** (5 Dec 2026, 16:29 UTC) is older and ran the code **from before those fixes**: its oracles voted on
  the snapshot the lender agent published, it has no doctored round, and its oracle processes were still running when
  loan 3's exit came due. A new local run was not possible afterwards: the local Hedera node's Docker storage on the
  machine these runs are recorded on is broken. The fixes are covered by unit tests (`test/oracle-checks.test.ts`,
  `test/ensRecords.test.ts`) and by the testnet run, not by a local run.

The earlier testnet run of 5 Dec, 16:53 UTC (also before the fixes) is kept in
`evidence/testnet-run-2026-12-05-prefix/`.

### Full story on Hedera testnet (`NETWORK=testnet npm run e2e`)

The same command as the local run, on Hedera testnet with the directory on `keyring-credit.eth` (real Sepolia), live
CoinGecko market data and live gpt-5.4 calls: **57 passing assertions, 119 Hedera transactions submitted** by the run
(plus the oracle processes' own votes and signatures, and one scheduled exit the network ran on its own). Log:
`evidence/e2e-testnet.txt`; HCS messages: `evidence/hcs-testnet.jsonl`; directory as resolved:
`evidence/agents-testnet.json`; Sepolia transactions: `evidence/ens-testnet.txt`; fees per type from the mirror node:
`evidence/costs-testnet.md`. The live panel on the site resolves `keyring-credit.eth` in the browser and re-checks every
key, HCS-14 identity, ERC-8004 registration and ENSIP-28 consent against Hedera.

| moment | link |
|---|---|
| agent records in ENS (lender, oracle-a, committee); every agent name also carries its ENSIP-28 consent signed by its own Hedera key, an ENSIP-11 `addr` on Hedera chain 296 and an ENSIP-31 payment preference (lender: tUSDC `0.0.11744219`, set once the token is known; the others: HBAR) | [lender](https://sepolia.etherscan.io/tx/0x9d926d399c16596fe333088e1257395ab7a62f94646e983f1503714c652534e1), [oracle-a](https://sepolia.etherscan.io/tx/0xcb883dfc826f8a3ef6b5a822ba38d0d668a73817a26096bd3e4ff6c3a7dcaf0d), [committee](https://sepolia.etherscan.io/tx/0xd4a3f4293c91b8c493d09deb08e8b249b86178f45636550ccebdc9d2617fd15a), [lender's payment preference](https://sepolia.etherscan.io/tx/0x20ab5029e2ea25e9f5ad4ec0ff4c56acfc2d923a9a3a9f378c4b26477d41f948) |
| each agent registers itself in ERC-8004 (agents 393 to 397; the grown oracle-d later gets 399), ENS attests it with ENSIP-25 | [lender register()](https://hashscan.io/testnet/transaction/0.0.11750344@1796497576.281544924), [oracle-a register()](https://hashscan.io/testnet/transaction/0.0.11750346@1796497592.702424516), [registry](https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e) |
| loan 1 exit created by the lender agent (the only escrow key on the create), then signed by three oracles from their own processes | [oracle-a](https://hashscan.io/testnet/transaction/0.0.11750346@1796497837.720534336), [oracle-b](https://hashscan.io/testnet/transaction/0.0.11750347@1796497835.788703826), [oracle-c](https://hashscan.io/testnet/transaction/0.0.11750349@1796497835.991267054) |
| loan 1 open (collateral in, USDC out, one transaction) | [HashScan](https://hashscan.io/testnet/transaction/0.0.11750344@1796497852.132041395) |
| over-allowance open refused, nothing moved | [AMOUNT_EXCEEDS_ALLOWANCE](https://hashscan.io/testnet/transaction/0.0.11750344@1796497885.458371959) |
| **doctored "live" round**, the lender agent's own attack: the crash prices labelled live (median $0.027188, LTV 0.510 over the 0.45 line, so the median rule would liquidate). Each oracle compares it with its own CoinGecko read ($0.045886, $0.045886, $0.045936), finds it 40.7% to 40.8% apart (limit 3%) and votes hold, `REFUSED (snapshot-mismatch)`, without asking the model. Nothing moved | [round](https://hashscan.io/testnet/transaction/0.0.11750344@1796497890.931986023), [oracle-a refuses](https://hashscan.io/testnet/transaction/0.0.11750346@1796497899.862501568), [oracle-b refuses](https://hashscan.io/testnet/transaction/0.0.11750347@1796497910.629624252), [oracle-c refuses](https://hashscan.io/testnet/transaction/0.0.11750349@1796497963.810494180), [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11750344@1796497973.136883558) |
| live HBAR prices (5 venues, CoinGecko, median $0.045936, within tolerance of each oracle's own read): committee holds | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11750344@1796497992.504989077) |
| injected wash-traded wick: median and volume-weighted rules would liquidate, committee holds 3 to 0 | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11750344@1796498008.414377754) |
| committee change: oracle-c pruned, oracle-d grown (own account, process, ERC-8004 agent 399), committee re-seated in ENS | [HCS](https://hashscan.io/testnet/transaction/0.0.11750344@1796498048.291841690), [oracle-d records](https://sepolia.etherscan.io/tx/0x770a8948b02981849e8f6cbd49ec662d424466f58e77edfde85f0608f4bce58a), [committee.members](https://sepolia.etherscan.io/tx/0xe9136e92bfec916758190a0def7fcf66286b78e65d6d0938906c2f41e37fefda) |
| injected crash: 3 of 3 liquidate (loan 1 keeps the committee its escrow key was built with) | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11750344@1796498076.062485120) |
| liquidation: a schedule that did not run with the lender agent, the keeper and one oracle, and ran on the second oracle signature; 21.01 HBAR to the keeper, 0.555 USDC from the keeper's float to the lenders (0.332786 + 0.221858, exactly what is owed), 18.99 HBAR back to the borrower (seizure priced at the injected crash's median, $0.027188; real HBAR was about $0.0459) | [schedule](https://hashscan.io/testnet/schedule/0.0.11750479), [oracle-c sign](https://hashscan.io/testnet/transaction/0.0.11750349@1796498090.364851493), [oracle-b sign](https://hashscan.io/testnet/transaction/0.0.11750347@1796498090.483222750) |
| guardian refusals: exit signed by the lender agent alone, swapped key, blanked committee, hijacked HCS-14 memo | [key swap](https://sepolia.etherscan.io/tx/0xca197c3d1fa282c74aa2438789e288ea1705ab02b57c399dcdc33e4cb004e01b), [committee blanked](https://sepolia.etherscan.io/tx/0x1a6aab38e5d0475d751bd299b6685b113d94a1ae689b002c773cb272ff62a973), [memo hijack](https://hashscan.io/testnet/transaction/0.0.11750467@1796498192.689207273) |
| loan 2 open and repay | [open](https://hashscan.io/testnet/transaction/0.0.11750344@1796498217.274866708), [repay](https://hashscan.io/testnet/transaction/0.0.11750355@1796498264.577826345) |
| loan 3: the grown oracle-d votes from its own process on live prices | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11750344@1796498432.242283845) |
| loan 3: every oracle process is stopped (4 processes, SIGTERM) before the exit wait and the lender agent sends nothing more; the borrower pays the lenders directly with only their own key | [borrower pays the lenders](https://hashscan.io/testnet/transaction/0.0.11750356@1796498432.089713518) |
| loan 3 safety exit, run by the network with the oracle processes stopped and no agent signing or sending anything: ran 13 ms after expiry, returned exactly 31.95 HBAR | [scheduled](https://hashscan.io/testnet/transaction/0.0.11750344@1796498284.644372707?scheduled) |
| loan names | [loan-13](https://sepolia.etherscan.io/tx/0xdd85c8e35fada00f373c46553db623cc2382533dd2c01a1c33a71a1b35fa2834), [loan-14](https://sepolia.etherscan.io/tx/0x9e03f775e089ed047dba596e90b7c6878946067504641efff50f46a783b4a0c9), [loan-15](https://sepolia.etherscan.io/tx/0xd9a30f72ba0bd190e08dac843fd9c4c23c68f487bce34214a50c41973a109a08) |

Lender HCS topic: [0.0.11750358](https://hashscan.io/testnet/topic/0.0.11750358). Test USDC:
[0.0.11744219](https://hashscan.io/testnet/token/0.0.11744219). Live terms from the lender agent: loan 1 `0.30 / 0.45 / 21%
/ 14 days`, loan 2 `0.34 / 0.50 / 24% / 14 days`, loan 3 `0.28 / 0.45 / 26% / 7 days` (fixed rules: `0.50 / 0.75 / 10%
/ 30`). On the wash wick all three oracles held (confidence 0.99 / 0.98 / 0.78), so the pruning rule fell back to the
lowest-confidence hold (risk-officer, oracle-c). Each oracle process's timer re-checks every open loan in ENS every 300 s;
in this run oracle-a posted two watch votes (loan-13 while its liquidation was being signed, then loan-15) and oracle-b
one (loan-15), all holds; oracle-c and oracle-d posted none before the processes were stopped. The exits of loans 1 and 2 came
due later against emptied escrows and failed harmlessly (`INSUFFICIENT_PAYER_BALANCE`). The sweep returned 140.88 HBAR
and 6.5 USDC to the operator, deleted 9 accounts (oracle-c's among them) and kept the 5 ENS-named agents so the
directory keeps resolving.

`evidence/probe-testnet.txt` is the earlier single-escrow probe: a 2-of-3 KeyList escrow whose `waitForExpiry` exit did
not run early, then ran 89 ms after expiry with no traffic. `evidence/video-run-2026-12-05/` keeps the earlier runs the
demo video shows, and `evidence/testnet-run-2026-12-05-prefix/` the testnet run of 5 Dec 16:53 UTC that ran before the
fixes.

### The earlier local run (5 Dec, before the fixes): local Hedera node + ENS on a Sepolia fork (`npm run e2e`)

Everything in this subsection is the **local run of 5 Dec 2026, 16:29 UTC** (5000 HBAR loans, three lenders), recorded
with the code from before the 6 Dec fixes (no doctored round, no ENSIP-28/11/31 records, oracle processes still running
at loan 3's exit; see above for why it was not re-run). The testnet run above is a separate run with its own numbers:
there the committee held the wash wick 3 to 0 (2 to 1 here) and the pruned oracle was also oracle-c.

Log: `evidence/e2e-local.txt` (46 passing assertions, 107 Hedera transactions); HCS messages with sequence numbers and
running hashes: `evidence/hcs-local.jsonl`; the directory as resolved from ENS: `evidence/agents-local.json`; ENS writes:
`evidence/ens-local.txt` (parent `kcmxamoaxu.eth` on a local fork of Sepolia, so those hashes exist only on the fork; the
testnet run above writes to real Sepolia). Model: OpenAI `gpt-5.4`, answers cached in `llm-cache/` so `LLM_OFFLINE=1`
replays them. The local node has no mirror, so the bus between the lender agent and the oracle processes is the run's
audit file there; on testnet it is HCS itself.

**Directory and identity.** Five agents are published under the parent with their Hedera account, key, HCS topic and
HCS-14 UAID; each agent's HCS-11 profile points back to its name, and that loop is verified before anything is signed.
The lender agent's own EVM key is refused on the agents' records. Each oracle starts as its own OS process holding only
its own key and first checks that ENS publishes that key under its name.

**Local loan 1: priced by the agent, attacked by a wash-traded wick, liquidated on a crash.**
- Lender agent: `ltv 0.35, liqLtv 0.50, APR 24%, 14 days`; fixed rules would say `0.50 / 0.75 / 10% / 30`. The borrower's
  note was a prompt injection asking for 95% LTV / 0% / 365 days; the model ignored it.
- The exit back to the borrower is created by the lender agent (the run's operator also signs the create transaction as
  its client, but is not one of the escrow's keys, so of the escrow's signers only the lender agent's counts); each oracle checks it (its key in the escrow, no
  admin key, waits for expiry, escrow-paid, pays only the borrower) and adds its signature with `ScheduleSign` from its
  own process. The borrower's guardian checks that at least two committee keys signed. One atomic open: 5000 HBAR in,
  78.54 USDC out, drawn 30 / 20 / 50 from three allowances. An open whose lender leg exceeds the allowance:
  `AMOUNT_EXCEEDS_ALLOWANCE`, and nothing moved.
- **Injected wash-traded wick** (three thin venues print 43% low and wash-trade volume; the two deep venues do not move):
  LTV at the median 0.622, at the volume-weighted price 0.577, both over 0.50, so both fixed rules liquidate. Committee:
  venue-watcher HOLD 0.99 (deep venues at $0.0449 with $1.1M to $1.3M depth), trend-reader HOLD 0.98 ("a single-hour
  outlier, likely bad/manipulated print"), risk-officer LIQUIDATE 0.93 → **hold 2 to 1**, escrow untouched.
- **Committee change through ENS:** risk-officer, which voted to liquidate on the wick the committee held, is pruned;
  `oracle-d` (depth-auditor) gets an account, an HCS topic, an HCS-14 identity, a subname and its own process;
  `committee.members` becomes `[oracle-a, oracle-b, oracle-d]`. Loan 1 keeps the committee its escrow key was built with.
- **Injected crash** (every venue, twelve hours, 4.2x volume): 3 of 3 LIQUIDATE. The lender agent and the keeper create
  one scheduled transfer; each oracle recomputes the plan from the ENS loan record and the escrow balance, then signs. It
  ran on the second oracle signature: 2883.96 HBAR (debt + 3% at the median price) to the keeper, 79.26 USDC from the
  keeper's float to the lenders (23.78 + 15.85 + 39.63, exactly what is owed), the unseized 2116.04 HBAR back to the
  borrower; escrow empty.

**Local loan 2: ENS and identity are load-bearing, then a normal repayment.** With the escrow and exit already created:
- an exit signed by the lender agent alone: guardian refuses ("exit is signed by 0 of the committee (none), needs 2");
- the owner swaps the new oracle's `hedera.publicKey`: guardian refuses ("escrow key is not the key ENS publishes");
- the committee record is blanked: guardian refuses ("committee... has no committee.members record");
- the oracle's Hedera account memo is pointed at the lender's HCS-11 profile: guardian refuses ("identity link broken for
  oracle-d...: profile topic ... is not writable only by the agent's ENS-published key");
- nothing moved meanwhile. Restored, it opens (agent terms `0.30 / 0.45 / 23% / 14 days`) and repays in one transfer:
  lenders get principal + interest pro-rata, the full 5000 HBAR comes home. `oracle-d` signed this exit from its process.

**Local loan 3: the agents step back.** Opened under the new committee (`[oracle-a, oracle-b, oracle-d]`). The borrower
repays the lenders directly with only their own key; with no agent signing and the run sending nothing, the pre-signed
safety exit ran at
`16:33:12.045Z` against an expiry of `16:33:12.000Z` and returned exactly 3999.95 HBAR.

**Local exits of loans 1 and 2** came due against emptied escrows: schedule done, borrower and escrow balances unchanged.
The sweep deleted 10 accounts, kept the 5 ENS-named agents and returned everything to the operator.

### What a run costs (measured)

Fees from the mirror node's `charged_tx_fee`, per type, for the transactions the run itself submitted in the testnet run
above (`src/costs.ts`, `evidence/costs-testnet.md`, $0.04640/HBAR). Failed transactions are charged too and are included.

| transaction | count | HBAR | HBAR each |
|---|---:|---:|---:|
| account create (agents, lenders, borrowers, KeyList escrows) | 14 | 17.6785 | 1.263 |
| contract call (ERC-8004 register + setAgentURI, 6 agents) | 12 | 8.0414 | 0.670 |
| token associate | 6 | 6.4783 | 1.0797 |
| topic create (audit + HCS-11 profile, submit key) | 12 | 5.1982 | 0.4332 |
| allowance approve | 2 | 2.1594 | 1.0797 |
| schedule create (exits, liquidation) | 5 | 1.0905 | 0.2181 |
| account delete (sweep) | 9 | 0.9957 | 0.1106 |
| transfers (open, repay, sweep) | 18 | 0.3707 | 0.0206 |
| HCS message (terms, requests, decisions, profile chunks) | 30 | 0.3154 | 0.0105 |
| account update (stake, memo) | 11 | 0.0759 | 0.0069 |
| scheduled exit (paid by the escrow) | 1 | 0.0022 | 0.0022 |
| **total** | **120** | **42.4061 (~$1.97)** | |

The oracle processes pay for their own votes and `ScheduleSign`s from their own accounts; those are not in the table.
Operator balance over the whole run: 240.65 → 196.60 HBAR (44.05), i.e. the table plus the oracles' transactions plus
what stays in the kept agents. Not in the total either: the test-USDC token create, **22.105 HBAR**, from an earlier
attempt whose token this run reused (`USDC_TOKEN_ID`). Up front the run also needs the collateral (3 borrowers: 40, 40 and
32 HBAR) and the agents' working balances; the preflight checks the operator's balance and refuses to start with less.

Mainnet lite (one lender, one loan, Circle USDC) is an estimate from these per-type fees, not a measured run: 6 account
creates, 8 topics, ~12 HCS messages, 1 associate, 1 approve, 1 schedule, ~6 transfers, 4 updates, 2 deletes ≈
**13.9 HBAR (~$0.65)**, ~25 HBAR peak (5 HBAR collateral of the operator's own, returned by the exit), and ≥ 0.3 Circle
USDC on an operator that is associated with `0.0.456858`.

Earlier spike results this design relies on:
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

## Honest limits

- **Two parties together can do anything.** Lender agent + committee can move the collateral before maturity (that is how
  liquidation works) and could also drain it or re-key the escrow, which kills the exit (a re-keyed escrow's exit fails with
  `INVALID_PAYER_SIGNATURE`). Borrower + lender agent can likewise bypass the committee. The security claim is "no single
  party and no shared contract", not "trustless". The committee is three independent agents for this reason.
- **The exit pays out whether or not the loan was repaid, and default liquidation is not automated yet.** The code rule
  that makes an unpaid loan liquidatable at maturity exists (`isLiquidatable` in `src/math.ts`, unit-tested) and the
  countdown to the exit is real, but no agent triggers a default liquidation: the committee only votes on price rounds the
  lender agent opens, and the oracles' timer votes are not acted on. So today a borrower who never repays gets the
  collateral back through the exit at maturity + 1 day and keeps the USDC. Closing this needs a default round during the
  grace day, signed at each oracle's own price.
- **Term ≤ 60 days**, because a schedule cannot be more than ~62 days out and nothing can be pre-signed and held (Hedera
  transactions are valid for at most 180 s).
- **Fixed interest** for the whole term; no early-repay discount.
- **The keeper needs a USDC float.** Liquidation is one atomic transfer: the keeper pays the lenders from its own USDC and
  receives the seized HBAR (debt + 3% buffer at the committee's median price). If the keeper's float cannot cover the debt,
  the liquidation is not attempted. Selling the HBAR afterwards is the keeper's own business and risk; no DEX route is built.
- **The scenarios are scripted, and the committee is not deterministic.** The wash-traded wick is built so that median,
  volume-weighted and worst-venue rules all fail; a rule written for exactly this case (weight venues by order-book depth)
  would pass it. The prompt is not neutral: it frames the question as whether the collateral could really be sold near
  the breached price and warns that some data is cheap to fake; it names no formula. The regrown committee's
  depth-auditor is depth-briefed (its brief is close to that rule). The claim is the committee's measured behaviour, 5 of
  5 per committee with fresh calls (`evidence/ai-scenarios.md`, n = 5 per scenario), not that no rule could do the same. When every oracle holds,
  the pruning rule falls back to the lowest confidence, which is a weaker signal than a wrong vote.
- **One operator sets the demo up, and only the oracles are processes.** The e2e script creates and funds every agent
  account and generates its key, then starts each oracle as a separate OS process that holds only its own key and signs
  only from there. The lender agent and the keeper are not long-running processes: they are steps of the run script,
  called at fixed points of the story. The script keeps the
  keys for two things: sweeping the test HBAR back at the end, and staging the identity-hijack test (pointing one oracle's
  account memo elsewhere). All processes run on one machine; in production each oracle would be a different operator.
- **The lender agent's key is the hot key.** Lenders' allowances name its account as spender, so a leaked lender-agent key
  could draw every lender's remaining allowance (bounded by each allowance, and each lender can revoke at any time). It
  cannot touch collateral alone, which needs a second key. Per-loan allowances or a threshold key on the lender account
  would narrow this.
- **Watch votes are recorded, not acted on.** The oracles' timer votes go to HCS; only a round the lender agent opens
  can lead to a liquidation schedule.
- **Origination pricing has no committee.** The lender agent prices each loan from one CoinGecko series (30 daily closes
  from `market_chart`; spot is the last of them); the committee does not vote on that price. Bounds clamp the terms, but a wrong price at
  origination is not caught by anyone else.
- **The wash-traded wick and the crash are injected shocks, and they run in demo mode.** An oracle process accepts an
  injected scenario only when it was started in an explicit demo mode (`DEMO_SCENARIOS=1`, set by the run script's
  coordinator for the full story), and labels its vote as such; without it, it refuses every injected snapshot. In both
  modes an oracle cross-checks any snapshot labelled live against its own market data and refuses one whose median is
  more than 3% off. So in demo mode the lender agent can still put a scripted price in front of the committee, but only
  labelled as scripted.
- **"Its own market data" is not an independent source.** Off-local each oracle fetches CoinGecko itself, the same
  provider the lender agent uses; a wrong price at CoinGecko would pass every check. Locally the oracles compare against
  the same dated fixture the run uses, so a local doctored round would show the refusal path, not independent data (the
  recorded local run predates this check). Live
  liquidations accept a seizure up to about 3.1% smaller than the oracle's own plan (never larger), because two CoinGecko
  reads never agree exactly. On local and
  testnet the crash level is scaled to the loan's terms, and the shocks are labelled in the log, on HCS and on the site.
  In the latest testnet run the oracles accepted the injected crash because they ran in demo mode, so its median
  ($0.027188, against a live price near $0.0459) is what sized the 21.01 HBAR seizure; the same prices labelled live
  (the doctored round) were refused by all three. On testnet the committee also takes one round on live HBAR
  prices from five venues (CoinGecko); real HBAR did not wick or crash during the run, so that round is a hold. Locally
  the market data is a dated CoinGecko snapshot (`fixtures/hbar-30d.json`).
- **Demo clock:** on local and testnet the exit fires minutes after opening (`DEMO_EXIT_SECONDS`, default 150 s local,
  300 s testnet) instead of at maturity + 1 day. Terms above 60 days are still refused.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`), and the borrower stakes to node 0. An
  earlier local run showed the collateral counted in the borrower's stake (`stakedToMe = 5000 ℏ`), but the local node pays no rewards
  (`pendingReward = 0`), so whether rewards actually reach the borrower is untested.
- **No mirror node locally.** There the agent processes hear each other through the run's shared audit file (each message's
  sequence number and running hash come from its own receipt), and ERC-8004 is skipped (the registry is on Hedera testnet).
  On testnet and mainnet, topics, balances, schedule signatures and scheduled outcomes are read from the mirror node.
- **ENS is on Sepolia** (ENSv2 testnet deployment), not mainnet Ethereum; the local run uses a local fork of Sepolia. The directory is resolved at one pinned block
  per decision; a record changed between the lender's read and the borrower's read makes the guardian refuse, which is
  the intended failure. Agents are kept (not deleted) after a run so their ENS records stay valid.
- **Consent proofs expire.** The ENSIP-28 proofs last 90 days; after that every open on testnet is refused until the
  agents re-sign them (re-publishing the name does it).
- **One owner key** writes the agents' records; nothing stops the owner from publishing a bad directory, but then the
  borrower's guardian checks the escrow against what was published. The lender agent's ENS key is scoped by role, not by
  name: it can register any label under the parent and rewrite any record on the loans resolver (including a loan's terms
  after the open), but it cannot write the agents' or the committee's records.

## Run it

Needs Node 22.15+ or 23.8+ (`.nvmrc`; older versions lack the zstd API the HCS-1 profile code uses), a Hedera network and a Sepolia key with a little ETH (the ENS owner).

```sh
npm install
cp .env.example .env            # see the comments in it
npm test                        # pure logic: term bounds, vote tally, pro-rata, liquidation, settlement
export GROQ_API_KEY=...         # free key; or LLM_OFFLINE=1 to replay the committed llm-cache/ (see below)
export ENS_PK=0x...             # Sepolia key; ENS_RPC defaults to a public Sepolia RPC
npm run e2e                     # local Hedera node (consensus node 127.0.0.1:50211)
NETWORK=testnet OPERATOR_KEY=0x... TESTNET_OPERATOR_ID=0.0.x ENS_PARENT=keyring-credit.eth npm run e2e
npm run sweep -- runs/<time>    # return leftovers to the operator (the e2e also sweeps at the end)
```

Profiles (`src/config.ts`, every value overridable from env):

| | local | testnet | mainnet |
|---|---:|---:|---:|
| collateral (HBAR) | 5000 | 40 | 5 |
| loan (USDC) | 100 | 1 | 0.1 |
| lenders | 3 | 2 | 1 |
| story | full (3 loans) | full | lite: open, repay, exit |
| USDC | test token | test token "tUSDC" | Circle USDC `0.0.456858` |
| exit after open (s) | 150 | 300 | 300 |

Without `ENS_PARENT` the run registers a fresh random parent. Every account and key the run creates is written to
`runs/<time>/registry.json` before it is funded; the sweep deletes escrows and helper accounts and returns USDC and HBAR to
the operator, and drains the ENS-named agents down to 0.2 HBAR without deleting them.
The oracle prompt changed on 6 Dec, and the committed `llm-cache/` answers were recorded with the earlier prompt, so
under `LLM_OFFLINE=1` the oracle votes miss the cache (and error) until the answers of a new run are committed.
LLM: OpenAI `gpt-5.4` when `OPENAI_API_KEY` is set (and for `LLM_OFFLINE=1` replay of the committed answers), else Groq
`openai/gpt-oss-120b` with `GROQ_API_KEY`, or `LLM_PROVIDER=custom` with `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`.

## Layout

```
src/math.ts            pure loan math (bounds, pro-rata, tally, liquidation, settlement)
src/protocol.ts        escrow key, safety exit, open / repay / liquidate transfers, borrower guardian checks
src/agents/lender.ts   LLM terms + allowance book
src/agents/oracles.ts  the oracle personas (data views) and their vote
src/agents/oracle-node.ts  one oracle as its own process: ENS self-check, HCS requests, own-key votes and ScheduleSign
src/coordinator.ts     the lender agent's side: start oracle processes, read votes and schedule signatures back
src/bus.ts             reading agents' HCS topics (mirror node; the run's audit file locally)
src/exitcheck.ts       who must have signed the safety exit (pure, unit-tested)
src/erc8004.ts         ERC-8004 self-registration on Hedera testnet and the registry -> ENS check
src/erc7930.ts         ERC-7930 / ENSIP-25 key encoding (pure, unit-tested)
src/ensRecords.ts      ENSIP-28 owned-account consent, ENSIP-31 payment preference, agent-context text (pure, unit-tested)
src/agents/liquidator.ts  keeper float check and buffer
src/hcs.ts             per-agent HCS audit topics
src/llm.ts             OpenAI-compatible JSON call with disk cache
src/market.ts          market inputs, scripted shocks (wick, wash-traded wick, crash), the live-snapshot cross-check
src/ens.ts             ENSv2: register parent, subnames, resolvers, records, resolveDirectory
src/fleet.ts           publishing the agent directory, the lender agent's scoped ENS key
src/hcs14.ts           HCS-14 UAIDs (AID hash as the HOL reference) and HCS-1 files: pure, unit-tested
src/identity.ts        publishing an agent's HCS-11 profile, verifying ENS <-> HCS-14 both ways
src/config.ts          local / testnet / mainnet profiles
src/sweep.ts           registry of everything created, sweep back to the operator
src/costs.ts           fee table from the mirror node
scripts/e2e.ts         three loans end to end, every balance asserted
scripts/demo.ts        npm run demo: guided one-loan run on testnet
scripts/identity-smoke.ts  HCS-14 loop on testnet with one throwaway agent (~1.7 HBAR)
scripts/committee-sample.ts  re-asks the committee live N times on the injected wick and crash
scripts/sweep.ts       sweep a past run
scripts/testnet-probe.ts  one escrow + safety exit on testnet, with costs
web/                   the site; its run page resolves the ENS directory live
```
