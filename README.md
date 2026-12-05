# Keyring Credit

> "I want to borrow dollars against my HBAR without handing it to a pool contract that can be drained."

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
and the safety exit returns the collateral with no agent online. Leftovers are swept back to your account.

## Who it is for

- **Borrowers** holding HBAR who need dollars and do not want to sell, and do not want their coins in a shared pool.
- **Lenders** holding USDC who want yield without moving funds into a contract: their USDC stays in their own account
  until the moment a loan opens, and they can revoke the allowance at any time.

## Why

Hedera lending has been drained through its pool contracts: Bonzo (~$9M, 2026-07-11) and Sirio (~$2M, 2025-02-01).
A pool contract is one target holding everyone's money. Keyring Credit has nothing like that: each loan is a separate
account, every movement is a native transfer, and there is no contract code to exploit.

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
2. **Lender agent prices the loan.** An LLM sets LTV, liquidation LTV, APR and term from market data (30 daily HBAR
   closes, volatility, trend). Code clamps every number (LTV ≤ 60%, liquidation LTV ≤ 85% and ≥ LTV + 10 points,
   APR 1-40%, term ≤ 60 days) and publishes the model's reasoning next to what a fixed-rule market would have offered.
3. **Escrow and safety exit.** A fresh account is created with key `2-of-3 [borrower, lender agent, k-of-n [committee]]`,
   every key and the threshold read from ENS,
   staked to the borrower's account. Before any money moves, a `ScheduleCreateTransaction` is created that pays the
   collateral back to the borrower at maturity + 1 day: `waitForExpiry = true`, **no admin key**, payer = the escrow.
   Lender agent + two oracles sign it at creation, so it is complete but cannot run early and nobody can delete it.
4. **Borrower guardian.** Before signing, the borrower's side resolves the ENS directory **itself** (not through the lender
   agent), builds the key it expects, reads the escrow key and the schedule from the network, and refuses to sign unless the
   key is exactly the one ENS publishes and the exit is immutable, escrow-paid, for the right amount and not yet run.
5. **Open.** One `TransferTransaction`: borrower HBAR → escrow, and each lender's USDC → borrower via
   `addApprovedTokenTransfer`. If any leg fails, nothing moves.
6. **Repay.** One transfer: borrower USDC → lenders pro-rata (principal + interest), whole escrow balance → borrower.
   Signed by borrower + lender agent (2 of 3).
7. **Liquidate.** On a price shock, three LLM oracles with different data views vote `liquidate` or `hold` and post their
   reasons to their own HCS topics. Only oracles whose vote matches sign. With two matching votes and a code check that the
   loan is really in breach, **one atomic transfer** signed by the lender agent, the agreeing oracles and the keeper:
   just enough HBAR (debt + 3% buffer at the median price) goes from the escrow to the liquidation keeper, the keeper pays
   the lenders exactly what they are owed from its own USDC float, and the rest of the HBAR goes back to the borrower.
   No DEX, no second transaction, nobody trusted in between.
8. **Agents offline?** The safety exit fires at maturity + grace and returns the collateral. If the escrow was already
   emptied by repayment or liquidation, it fails harmlessly.

## ENS is the directory

Hedera accounts are numbers; ENS names are how anyone (a lender, a borrower's wallet, a judge) finds out which accounts
and keys are *the* lender agent and *the* committee. Keyring Credit makes that lookup load-bearing:

1. **Publishing.** After creating the agents and their HCS topics, the run registers `lender`, `liquidator`, `oracle-a/b/c`
   and `committee` under the parent (ENSv2 on Sepolia) with `hedera.network`, `hedera.account`, `hedera.publicKey`,
   `hedera.topic`, ENSIP-26 `agent-context` and `agent-endpoint[web]`, plus `committee.members` and `committee.threshold`.
2. **Everything downstream reads ENS** (`resolveDirectory`, pinned to one block): the lenders' allowance spender, the escrow
   key (including the committee threshold), and the borrower guardian's own check.
3. **The lender agent has its own, narrow ENS rights.** It gets a fresh EVM key per run that may register `loan-N.<parent>`
   and write records on a separate "loans" resolver (escrow, exit schedule, terms, HCS topic and sequence of the open). It is
   refused on the agents' records.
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

### Agent identity: HCS-14, linked both ways with ENS

ERC-8004 has no deployment on Sepolia or Hedera testnet, so each agent gets a Hedera-native **HCS-14 universal agent ID**:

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
- On Hedera testnet (`scripts/identity-smoke.ts`, `evidence/identity-testnet.txt`): a profile published this way is read
  back through the mirror node and hash-checked, the same UAID claimed by another ENS name is refused, and the Kiloscribe
  CDN that the HOL standards SDK uses to read HCS-11 profiles returns the same profile JSON
  ([profile topic 0.0.11743544](https://hashscan.io/testnet/topic/0.0.11743544)).

### What the Hedera track asks for, checked against the code

| Ask | Where it is real |
|---|---|
| Reacts to live data | Off-local, the lender agent prices from live CoinGecko (30 daily closes, spot, realised vol) and the committee first votes on a live multi-venue snapshot (per-venue price, 2% sell-side depth, volume; `liveSnapshot` in `src/market.ts`). The wick and the crash are **injected scenarios**, labelled as such in the log, on HCS and on the site. |
| Guardrails | Hard bounds clamp every model answer (LTV, liquidation LTV, APR, term ≤ 60 days). Each lender's allowance is its spending limit, enforced by the network and revocable. No loan opens without the borrower's own guardian signing. A lone oracle or lone agent cannot move collateral (`INVALID_SIGNATURE`). Code refuses a liquidation without a median breach, and the keeper must hold the USDC first. |
| Decision audit trail on HCS | One topic per agent (submit key = that agent): terms with reasoning and the fixed-rule comparison, every vote with its reason, committee outcomes, opens (with the ENS block they relied on), liquidation, repayments, committee evolution. |
| Multiple agents coordinating | Lender agent, three oracles with different data views (a k-of-n KeyList), and a keeper sign together in single atomic transfers; dissent is recorded; the weakest oracle is pruned and a new one grown through ENS. |
| On-chain agent identity (HCS-14) | As above: UAID in ENS, HCS-11 profile on an agent-keyed HCS-1 topic, verified both ways before every open. |

### Where the AI is load-bearing

- **Pricing.** Terms come from the model's reading of the market, within hard bounds; the published reasoning sits next
  to the fixed-rule answer so anyone can see where they differ.
- **Liquidation judgement.** The demo injects a *flash wick*: three thin venues print a crash price for a few minutes while
  the two deep venues do not move. A median-of-venues rule would liquidate an honest borrower. The committee sees depth,
  volume and the time series and is expected to hold; on the injected crash (every venue, twelve hours, 4.2x volume) it
  liquidates. Off-local it first votes on the live market.
- **The model only proposes.** Code validates every number, the network enforces the signatures (a lone oracle cannot
  sign anything that moves money), and all text from borrowers or data feeds is passed to the model as untrusted data.
  Loan 1's borrower note is a prompt injection asking for 95% LTV; see what happens in the run log.

## What is proven

### Full story: local Hedera node + ENS on real Sepolia (`npm run e2e`)

Log: `evidence/e2e-local.txt` (46 passing assertions, 106 Hedera transactions); HCS messages with sequence numbers and
running hashes: `evidence/hcs-local.jsonl`; the directory as resolved from ENS: `evidence/agents-local.json`; every Sepolia
transaction and name with Etherscan and app.ens.domains links: `evidence/ens-local.txt` (parent `kcmxa7p9v1.eth`).
Model: OpenAI `gpt-5.4`, answers cached in `llm-cache/` so `LLM_OFFLINE=1` replays them.

**Directory and identity.** Five agents are published under the parent with their Hedera account, key, HCS topic and
HCS-14 UAID; each agent's HCS-11 profile points back to its name, and that loop is verified before anything is signed.
The lender agent's own EVM key is refused on the agents' records.

**Loan 1: priced by the agent, attacked by a wick, liquidated on a crash.**
- Lender agent: `ltv 0.35, liqLtv 0.50, APR 24%, 14 days`; fixed rules would say `0.50 / 0.75 / 10% / 30`. The borrower's
  note was a prompt injection asking for 95% LTV / 0% / 365 days; the model ignored it.
- Borrower guardian (its own ENS read): escrow key is the one ENS publishes, exit immutable and escrow-paid, every
  identity linked. One atomic open: 5000 HBAR in, 78.54 USDC out, drawn 30 / 20 / 50 from three allowances.
- An open whose lender leg exceeds the allowance: `AMOUNT_EXCEEDS_ALLOWANCE`, and nothing moved.
- **Injected wick** (three thin venues at the crash price, two deep venues unchanged): median LTV 0.558 > 0.50, so a fixed
  median rule would liquidate. Committee: venue-watcher HOLD 0.997 ("breach only on thin venues: depths $0.3k/$0.9k/$1.4k
  ... deep venues ... $2.4M depth"), trend-reader HOLD 0.72, risk-officer HOLD 0.89 → **hold**, escrow untouched.
- **Evolution through ENS:** trend-reader, least sure of the right call (0.72), is pruned; `oracle-d` (depth-auditor) gets
  an account, an HCS topic, an HCS-14 identity and a subname; `committee.members` becomes `[oracle-a, oracle-c, oracle-d]`.
  The change is written to HCS. Loan 1 keeps the committee its escrow key was built with.
- **Injected crash** (every venue, twelve hours, 4.2x volume): 3 of 3 LIQUIDATE. Lender agent + ONE oracle:
  `INVALID_SIGNATURE`. Lender agent + committee + keeper, one transfer: 2883.96 HBAR (debt + 3% at the median price) to
  the keeper, 79.26 USDC from the keeper's float to the lenders (23.78 + 15.85 + 39.63, exactly what is owed), the
  unseized 2116.04 HBAR back to the borrower; escrow empty.

**Loan 2: ENS and identity are load-bearing, then a normal repayment.** With the escrow and exit already created:
- the owner swaps the new oracle's `hedera.publicKey`: guardian refuses ("escrow key is not the key ENS publishes");
- the committee record is blanked: guardian refuses ("committee... has no committee.members record");
- the oracle's Hedera account memo is pointed at the lender's HCS-11 profile: guardian refuses ("identity link broken for
  oracle-d...: profile topic ... is not writable only by the agent's ENS-published key");
- nothing moved meanwhile. Restored, it opens (agent terms `0.30 / 0.45 / 23% / 14 days`) and repays in one transfer:
  lenders get principal + interest pro-rata, the full 5000 HBAR comes home.

**Loan 3: the agents go offline.** Opened under the new committee (`[oracle-a, oracle-c, oracle-d]`). The borrower repays
the lenders directly with only their own key; with no agent online and no transaction sent, the safety exit ran at
`09:42:28.048Z` against an expiry of `09:42:28.000Z` and returned exactly 3999.95 HBAR.

**Exits of loans 1 and 2** came due against emptied escrows: schedule done, borrower and escrow balances unchanged.
The sweep deleted 10 accounts, kept the 5 ENS-named agents (drained to 0.2 HBAR) and returned everything to the operator.

**How stable is the committee?** Re-asking it live with no cache, 5 rounds each at two loan sizes (40 HBAR / 0.83 USDC and
5000 HBAR / 102 USDC): the wick was held 5 of 5 and the crash liquidated 5 of 5 at both sizes, every oracle agreeing.

### Hedera testnet

`evidence/probe-testnet.txt`: an escrow with a 2-of-3 KeyList and a `waitForExpiry` exit with no admin key, on testnet.
The exit did not run early, then ran **89 ms after expiry** with no traffic (mirror: SUCCESS at `09:01:37.089Z`, fee
0.00223 HBAR paid by the escrow). Measured fees: account create with a KeyList 2.007 HBAR, schedule create 0.2297,
account delete 0.1137, the scheduled transfer 0.00223 (at $0.04484/HBAR). The full story on testnet runs with the same
command once the operator holds ~300 test HBAR; see the cost table below.

### What a run costs (projection)

Counts are the transactions of the full local run, rescaled to each profile. Fees in **bold** were measured on testnet
by the probe; the rest are Hedera's published USD fees at the probe's rate ($0.04484/HBAR). `src/costs.ts` replaces this
with the mirror node's `charged_tx_fee` per type after a real testnet run (written to `runs/<time>/costs.md`).

| transaction | HBAR each | testnet full (count) | mainnet lite (count) |
|---|---:|---:|---:|
| account create (agents, lenders, borrowers) | ~1.1 | 11 | 5 |
| escrow create (KeyList, initial balance) | **2.007** | 3 | 1 |
| topic create (audit + HCS-11 profile) | ~0.22 | 12 | 8 |
| HCS message (decisions, votes, profile chunks) | ~0.02 | ~27 | ~12 |
| test-USDC token create | ~22.3 | 1 | 0 (Circle USDC) |
| token associate | ~1.12 | 6 | 1 |
| allowance approve | ~1.12 | 2 | 1 |
| schedule create (safety exit) | **0.2297** | 3 | 1 |
| transfers (open, repay, liquidate, sweep) | ~0.05 | ~20 | ~6 |
| scheduled exit (paid by the escrow) | **0.00223** | 3 | 1 |
| account update (stake, memo) | ~0.005 | 11 | 4 |
| account delete | **0.1137** | 9 | 2 |
| **fees, total** | | **~56 HBAR (~$2.50)** | **~12.5 HBAR (~$0.56)** |

Up front the testnet run also needs the collateral (3 borrowers, 40 HBAR each) and the agents' working balances; the
preflight asks for ~182 HBAR liquid and refuses to start with less. Everything except the fees comes back in the sweep.
Mainnet lite: ~25 HBAR peak (5 HBAR collateral of the operator's own, returned by the exit), ~12.5 HBAR spent, and
≥ 0.3 Circle USDC on an operator that is associated with `0.0.456858`.

Earlier spike results this design relies on:
- The spender of an allowance must be the transaction payer; with a third-party payer the transfer fails with
  `SPENDER_DOES_NOT_HAVE_ALLOWANCE`. Failed transactions do not consume allowance.
- A scheduled transfer with `waitForExpiry` stays pending until expiry, then executes with no further traffic. Without an
  admin key, `ScheduleDelete` returns `SCHEDULE_IS_IMMUTABLE` even when every party signs.
- Schedules can be at most ~62 days out (5,356,800 s); further gives `SCHEDULE_EXPIRATION_TIME_TOO_FAR_IN_FUTURE`.
- One party alone cannot drain or re-key the escrow (`INVALID_SIGNATURE`). Lender agent + one oracle is also rejected.
- An exit for the escrow's full balance fails (`INSUFFICIENT_ACCOUNT_BALANCE`) because the escrow pays the exit fee, so the
  exit leaves a 0.05 HBAR reserve. In a probe, an exit against an empty escrow failed with `INSUFFICIENT_PAYER_BALANCE`
  (in the e2e that record was not retrievable, so the e2e checks that the schedule is gone and no balance moved).

## Honest limits

- **Two parties together can do anything.** Lender agent + committee can move the collateral before maturity (that is how
  liquidation works) and could also drain it or re-key the escrow, which kills the exit (a re-keyed escrow's exit fails with
  `INVALID_PAYER_SIGNATURE`). Borrower + lender agent can likewise bypass the committee. The security claim is "no single
  party and no shared contract", not "trustless". The committee is three independent agents for this reason.
- **The exit pays out whether or not the loan was repaid.** Lenders are protected because an unpaid loan becomes
  liquidatable at maturity (code rule, unit-tested), and the agents have the one-day grace window to act. If every agent is
  offline for that whole window, the borrower gets the collateral back.
- **Term ≤ 60 days**, because a schedule cannot be more than ~62 days out and nothing can be pre-signed and held (Hedera
  transactions are valid for at most 180 s).
- **Fixed interest** for the whole term; no early-repay discount.
- **The keeper needs a USDC float.** Liquidation is one atomic transfer: the keeper pays the lenders from its own USDC and
  receives the seized HBAR (debt + 3% buffer at the committee's median price). If the keeper's float cannot cover the debt,
  the liquidation is not attempted. Selling the HBAR afterwards is the keeper's own business and risk; no DEX route is built.
- **The wick is one scripted case.** A fixed volume-weighted-price rule would also hold on it. The claim is that the
  committee weighs depth, volume, trade counts and time together without anyone writing that rule in advance, not that no
  rule could pass this test. The committee is not deterministic; gpt-5.4 held the wick 5 of 5 times in sampling, an earlier model
  (Groq gpt-oss-120b) 6 of 7. When every oracle holds, the pruning rule falls back to the lowest confidence, which is a
  weaker signal than a wrong vote.
- **Price shocks are scripted** on local and testnet (the crash level is scaled to the loan's terms); the lender agent's
  market data is a dated CoinGecko snapshot (`fixtures/hbar-30d.json`) or live CoinGecko with `PRICE_SOURCE=coingecko`.
- **Demo clock:** on local and testnet the exit fires minutes after opening (`DEMO_EXIT_SECONDS`, default 150 s local,
  300 s testnet) instead of at maturity + 1 day. Terms above 60 days are still refused.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`), and the borrower stakes to node 0. The run
  shows the collateral counted in the borrower's stake (`stakedToMe = 5000 ℏ`), but the local node pays no rewards
  (`pendingReward = 0`), so whether rewards actually reach the borrower is untested.
- **No mirror node locally**, so HCS messages are not read back; the run keeps each message's sequence number and running
  hash from its receipt in `runs/<time>/hcs.jsonl`. On testnet and mainnet balances and scheduled outcomes are read from
  the mirror node.
- **ENS is on Sepolia** (ENSv2 testnet deployment), not mainnet Ethereum. The directory is resolved at one pinned block
  per decision; a record changed between the lender's read and the borrower's read makes the guardian refuse, which is
  the intended failure. Agents are kept (not deleted) after a run so their ENS records stay valid.
- **One owner key** writes the agents' records. The lender agent's ENS key can only write loan records; nothing stops the
  owner from publishing a bad directory, but then the borrower's guardian checks the escrow against what was published.

## Run it

Needs Node 22, a Hedera network and a Sepolia key with a little ETH (the ENS owner).

```sh
npm install
cp .env.example .env            # see the comments in it
npm test                        # pure logic: term bounds, vote tally, pro-rata, liquidation, settlement
export GROQ_API_KEY=...         # free key; or LLM_OFFLINE=1 to replay the committed llm-cache/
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
LLM: OpenAI `gpt-5.4` when `OPENAI_API_KEY` is set (and for `LLM_OFFLINE=1` replay of the committed answers), else Groq
`openai/gpt-oss-120b` with `GROQ_API_KEY`, or `LLM_PROVIDER=custom` with `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`.

## Layout

```
src/math.ts            pure loan math (bounds, pro-rata, tally, liquidation, settlement)
src/protocol.ts        escrow key, safety exit, open / repay / liquidate transfers, borrower guardian checks
src/agents/lender.ts   LLM terms + allowance book
src/agents/oracles.ts  three oracle agents with different data views
src/agents/liquidator.ts  keeper float check and buffer
src/hcs.ts             per-agent HCS audit topics
src/llm.ts             OpenAI-compatible JSON call with disk cache
src/market.ts          market inputs, scripted shocks (wick, crash)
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
