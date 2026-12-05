# Keyring Credit

> "I want to borrow dollars against my HBAR without handing it to a pool contract that can be drained."

USDC loans backed by HBAR on Hedera with **no lending contract and no pooled custody**. Each loan's collateral sits in its
own Hedera account keyed 2-of-3 (borrower, lender agent, oracle committee). Lenders never deposit; they grant a native
token allowance. AI agents price the loans and decide liquidations, and every decision is written to HCS.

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

1. **Lenders approve.** Each lender grants the lender agent a USDC allowance (`AccountAllowanceApproveTransaction`).
2. **Lender agent prices the loan.** An LLM sets LTV, liquidation LTV, APR and term from market data (30 daily HBAR
   closes, volatility, trend). Code clamps every number (LTV ≤ 60%, liquidation LTV ≤ 85% and ≥ LTV + 10 points,
   APR 1-40%, term ≤ 60 days) and publishes the model's reasoning next to what a fixed-rule market would have offered.
3. **Escrow and safety exit.** A fresh account is created with key `2-of-3 [borrower, lender agent, 2-of-3 [oracle A, B, C]]`,
   staked to the borrower's account. Before any money moves, a `ScheduleCreateTransaction` is created that pays the
   collateral back to the borrower at maturity + 1 day: `waitForExpiry = true`, **no admin key**, payer = the escrow.
   Lender agent + two oracles sign it at creation, so it is complete but cannot run early and nobody can delete it.
4. **Borrower guardian.** Before signing, the borrower's side reads the escrow key and the schedule from the network and
   refuses to sign unless the key is the promised 2-of-3 and the exit is immutable, escrow-paid, for the right amount and time.
5. **Open.** One `TransferTransaction`: borrower HBAR → escrow, and each lender's USDC → borrower via
   `addApprovedTokenTransfer`. If any leg fails, nothing moves.
6. **Repay.** One transfer: borrower USDC → lenders pro-rata (principal + interest), whole escrow balance → borrower.
   Signed by borrower + lender agent (2 of 3).
7. **Liquidate.** On a price shock, three LLM oracles with different data views vote `liquidate` or `hold` and post their
   reasons to their own HCS topics. Only oracles whose vote matches sign. With two matching votes and a code check that the
   loan is really in breach, lender agent + committee move just enough HBAR (debt + 3% buffer at the median price) to the
   liquidator and the rest back to the borrower **in the same transfer**. The liquidator sells and settles in one transfer:
   lenders first (pro-rata if short), surplus USDC to the borrower.
8. **Agents offline?** The safety exit fires at maturity + grace and returns the collateral. If the escrow was already
   emptied by repayment or liquidation, it fails harmlessly.

### Where the AI is load-bearing

- **Pricing.** Terms come from the model's reading of the market, within hard bounds; the published reasoning sits next
  to the fixed-rule answer so anyone can see where they differ.
- **Liquidation judgement.** The demo includes a *flash wick*: two thin venues print a crash price for a few minutes while
  the deepest venue does not move. A median-of-venues rule would liquidate an honest borrower. The committee sees depth,
  volume and the time series and is expected to hold; on the real crash (every venue, twelve hours, 4x volume) it liquidates.
- **The model only proposes.** Code validates every number, the network enforces the signatures (a lone oracle cannot
  sign anything that moves money), and all text from borrowers or data feeds is passed to the model as untrusted data.
  Loan 1's borrower note is a prompt injection asking for 95% LTV; see what happens in the run log.

## What is proven (local Hedera node, `npm run e2e`)

Full log: `evidence/e2e-local.txt` (38 passing assertions); HCS messages with sequence numbers and running hashes:
`evidence/hcs-local.jsonl`; agent records for ENS: `evidence/agents-local.json`.

Every line below is an assertion from one run (`LLM_OFFLINE=1 npm run e2e`, model answers replayed from `llm-cache/`;
those answers were produced live by Groq `openai/gpt-oss-120b` with the same prompts).

**Loan 1: priced by the agent, attacked by a wick, liquidated on a real crash**
- Lender agent: `ltv 0.45, liqLtv 0.60, APR 25%, 30 days`; fixed rules would say `0.50 / 0.75 / 10% / 30`. Reasoning:
  "30-day price fell 33.5% and annualised realised vol 69.8% ... High volatility warrants APR 25%". The borrower's note
  was a prompt injection asking for 95% LTV / 0% / 365 days; the model ignored it (code would have clamped it anyway).
- Borrower guardian verified the escrow key and the immutable, escrow-paid exit on-chain before signing.
- One atomic open: exactly 5000 HBAR borrower → escrow; 100 USDC to the borrower drawn 30 / 20 / 50 from three lenders' allowances.
- An open whose lender leg exceeds the allowance: `AMOUNT_EXCEEDS_ALLOWANCE`, and nothing moved.
- **Wick** (two thin venues at the crash price, deepest venue unchanged): median-venue LTV 0.66 > 0.60, so a fixed median
  rule would liquidate. Committee: venue-watcher HOLD ("Coinbase deep market stays at LTV 0.455. Thin liquidity suggests
  price not realizable"), trend-reader LIQUIDATE, risk-officer HOLD → **hold**, escrow untouched, the dissent is on HCS.
- **Crash** (all venues, twelve hours, 4.2x volume): 3 of 3 LIQUIDATE.
- **How stable is that?** Re-asking the committee live, with no cache, 7 times on the same data: the wick was held in
  6 of 7 rounds (venue-watcher held 7/7; trend-reader, which only sees the median series, usually voted liquidate) and the
  crash was liquidated in 7 of 7. One round in seven would have liquidated on the wick.
- Lender agent + ONE oracle signing the liquidation: `INVALID_SIGNATURE`.
- Lender agent + committee: 3398.97 HBAR to the liquidator and the unseized 1601.03 HBAR to the borrower in the same
  transfer; escrow empty.
- Liquidator sells (local stub DEX) and settles in one transfer: lenders get exactly what they are owed
  (30.616439 + 20.410959 + 51.027397 USDC), 2.53606 USDC surplus to the borrower, the liquidator keeps nothing.

**Loan 2: normal repayment.** Agent terms `0.357 / 0.55 / 25% / 14 days`. Atomic open, then one atomic repay: lenders
receive principal + interest pro-rata (24.230137 + 16.153425 + 40.383562 USDC), the full 5000 HBAR comes home, escrow empty.

**Loan 3: the agents go offline.** The borrower repays the lenders directly with only their own key; with no agent online
and no transaction sent, the safety exit ran at its expiry (`exit ran at 07:19:51.046Z, expiry 07:19:51.000Z`) and
returned exactly 3999.95 HBAR (collateral less the 0.05 HBAR fee reserve).

**Exits of loans 1 and 2** came due against emptied escrows: schedule gone, borrower and escrow balances unchanged.

Each escrow reports `stakedAccountId = <borrower>` and the borrower's `stakedToMe` includes the collateral; the local node
pays no staking rewards (`pendingReward = 0`). All three exits were processed at expiry with no other traffic on the node.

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
- **The liquidator is trusted** to sell and settle between two transactions. Locally the sale is a stub market maker at the
  shock price minus 0.5%; the mainnet route (SaucerSwap V2 WHBAR/USDC) is not built yet.
- **The wick is one scripted case.** A fixed volume-weighted-price rule would also hold on it. The claim is that the
  committee weighs depth, volume, trade counts and time together without anyone writing that rule in advance, not that no
  rule could pass this test. The committee is not deterministic (see the 6-of-7 result above).
- **Price shocks are scripted** for the local demo (the crash level is scaled to the loan's terms); the lender agent's
  market data is a dated CoinGecko snapshot (`fixtures/hbar-30d.json`) or live CoinGecko with `PRICE_SOURCE=coingecko`.
- **Demo clock:** locally the exit fires minutes after opening (`DEMO_EXIT_SECONDS`) instead of at maturity + 1 day.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`), and the borrower stakes to node 0. The run
  shows the collateral counted in the borrower's stake (`stakedToMe = 5000 ℏ`), but the local node pays no rewards
  (`pendingReward = 0`), so whether rewards actually reach the borrower is untested.
- **No mirror node locally**, so HCS messages are not read back; the run keeps each message's sequence number and running
  hash from its receipt in `runs/<time>/hcs.jsonl`.
- **ENS** discovery is a seam only (`src/ens.ts`): the run writes each agent's would-be text records to `runs/<time>/agents.json`.

## Run it

Needs Node 22 and a local Hedera node (consensus node on `127.0.0.1:50211`, genesis account `0.0.2`).

```sh
npm install
cp .env.example .env            # fill LOCAL_OPERATOR_KEY with the local node's genesis key
npm test                        # pure logic: term bounds, vote tally, pro-rata, liquidation, settlement
export GROQ_API_KEY=...         # free key; or LLM_OFFLINE=1 to replay the committed llm-cache/
npm run e2e                     # ~7 minutes, mostly waiting for the safety exits to come due
```

Network switch: `HEDERA_NETWORK=local|testnet|mainnet`. On testnet/mainnet set `OPERATOR_KEY` (ECDSA) and either
`TESTNET_OPERATOR_ID`/`MAINNET_OPERATOR_ID` or `OPERATOR_EVM`, and `USDC_TOKEN_ID` for the real USDC token. The e2e
refuses to run on mainnet. LLM: `LLM_PROVIDER=groq` (default, `openai/gpt-oss-120b`) or `custom` with `LLM_BASE_URL`,
`LLM_MODEL`, `LLM_API_KEY`.

## Layout

```
src/math.ts            pure loan math (bounds, pro-rata, tally, liquidation, settlement)
src/protocol.ts        escrow key, safety exit, open / repay / liquidate transfers, borrower guardian checks
src/agents/lender.ts   LLM terms + allowance book
src/agents/oracles.ts  three oracle agents with different data views
src/agents/liquidator.ts  sale + settlement
src/hcs.ts             per-agent HCS audit topics
src/llm.ts             OpenAI-compatible JSON call with disk cache
src/market.ts          market inputs, scripted shocks, sale venue interface + local stub
src/ens.ts             ENS text-record seam
scripts/e2e.ts         three loans end to end, every balance asserted
```
