# Keyring Credit

**Live:** [keyring-credit.vercel.app](https://keyring-credit.vercel.app) · [the testnet run, with the live ENS directory check](https://keyring-credit.vercel.app/run.html)

**Demo video (4 min):** [docs/keyring-credit-demo.mp4](docs/keyring-credit-demo.mp4), a recorded run on Hedera testnet with ENS on Sepolia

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

Hedera lending has been drained through its pool contracts: Bonzo (~$9M, 2026-07-11; [The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update), [Cointelegraph](https://cointelegraph.com/news/bonzo-lend-9m-oracle-exploit-hedera)) and Sirio (~$2M, 2025-02-01; [DefiLlama hacks record](https://defillama.com/protocol/sirio-finance)).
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
   separate process holding only its own key**, read it, read the loan's debt and liquidation LTV from its ENS name
   (`loan-N.<parent>`) and the escrow balance from Hedera, and post `liquidate` or `hold` with a reason to their own HCS
   topics. With two matching votes and a code check that the loan is really in breach, the lender agent schedules
   **one atomic transfer** (signed at creation by the lender agent and the keeper): just enough HBAR (debt + 3% buffer at
   the median price) goes from the escrow to the liquidation keeper, the keeper pays the lenders exactly what they are owed
   from its own USDC float, and the rest of the HBAR goes back to the borrower. Each oracle that voted liquidate recomputes
   that transfer itself and only then adds its signature (`ScheduleSign`). The network runs it on the committee's
   threshold signature, not one signature earlier. No DEX, no second transaction, nobody trusted in between.
8. **Agents offline?** The safety exit fires at maturity + grace and returns the collateral. If the escrow was already
   emptied by repayment or liquidation, it fails harmlessly.
9. **The oracles keep watching.** Besides answering rounds, every oracle process re-checks every open `loan-N.<parent>` in
   ENS against live market data on its own timer (`WATCH_SECONDS`, 300 s on testnet) and posts a `watch` vote to its topic.

Run one oracle yourself: `npm run oracle -- oracle-a venue-watcher` with that oracle's own `OPERATOR_KEY` /
`TESTNET_OPERATOR_ID` and `ENS_PARENT`. It refuses to start unless ENS publishes its key under that name.

## ENS is the directory

Hedera accounts are numbers; ENS names are how anyone (a lender, a borrower's wallet, a judge) finds out which accounts
and keys are *the* lender agent and *the* committee. Keyring Credit makes that lookup load-bearing:

1. **Publishing.** After creating the agents and their HCS topics, the run registers `lender`, `liquidator`, `oracle-a/b/c`
   and `committee` under the parent (ENSv2 on Sepolia) with `hedera.network`, `hedera.account`, `hedera.publicKey`,
   `hedera.topic`, ENSIP-26 `agent-context` and `agent-endpoint[web]`, `hcs14.uaid`, `erc8004.agentId` and the
   **ENSIP-25** attestation `agent-registration[<ERC-7930 registry>][<agentId>] = 1`, plus `committee.members` and
   `committee.threshold`.
2. **Everything downstream reads ENS** (`resolveDirectory`, pinned to one block): the lenders' allowance spender, the escrow
   key (including the committee threshold), the borrower guardian's own check, and each oracle process, which finds its
   own identity, the lender agent's request topic and every loan's debt and escrow by name.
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
- On Hedera testnet (`scripts/identity-smoke.ts`, `evidence/identity-testnet.txt`): a profile published this way is read
  back through the mirror node and hash-checked, the same UAID claimed by another ENS name is refused, and the Kiloscribe
  CDN that the HOL standards SDK uses to read HCS-11 profiles returns the same profile JSON
  ([profile topic 0.0.11743544](https://hashscan.io/testnet/topic/0.0.11743544)).

### What the Hedera track asks for, checked against the code

| Ask | Where it is real |
|---|---|
| Reacts to live data | Off-local, the lender agent prices from live CoinGecko (30 daily closes, spot, realised vol) and the committee first votes on a live multi-venue snapshot (per-venue price, 2% sell-side depth, volume; `liveSnapshot` in `src/market.ts`). The wash-traded wick and the crash are **injected scenarios**, labelled as such in the log, on HCS and on the site. |
| Guardrails | Hard bounds clamp every model answer (LTV, liquidation LTV, APR, term ≤ 60 days). Each lender's allowance is its spending limit, enforced by the network and revocable. No loan opens without the borrower's own guardian signing. A lone oracle or lone agent cannot move collateral (`INVALID_SIGNATURE`). Code refuses a liquidation without a median breach, and the keeper must hold the USDC first. |
| Decision audit trail on HCS | One topic per agent (submit key = that agent): terms with reasoning and the fixed-rule comparison, every vote with its reason, committee outcomes, opens (with the ENS block they relied on), liquidation, repayments, committee evolution. |
| Multiple agents coordinating | Lender agent, keeper, and three oracles that each run as a **separate process with only their own key**. They coordinate on Hedera itself: requests on the lender agent's HCS topic, votes on each oracle's own topic, signatures added to the exit and the liquidation with `ScheduleSign` after each oracle checks the transaction itself. Dissent is recorded; the weakest oracle is pruned and a new one grown through ENS, and the grown oracle starts its own process and votes. |
| On-chain agent identity (ERC-8004, HCS-14) | Every agent registers itself in ERC-8004 on Hedera testnet (token owned by its own account, registration file naming its ENS name, ENSIP-25 record in ENS) and holds an HCS-14 UAID with an HCS-11 profile on an agent-keyed HCS-1 topic. Both loops are verified before every open. |

### Where the AI is load-bearing

- **Pricing.** Terms come from the model's reading of the market, within hard bounds; the published reasoning sits next
  to the fixed-rule answer so anyone can see where they differ.
- **Liquidation judgement.** The demo injects a *wash-traded wick*: three thin venues print below the liquidation price and
  wash-trade so much volume through their $300 to $1,400 order books that the volume-weighted price is in breach too, while
  the two deep venues do not move. A median-of-venues rule, a volume-weighted rule and a worst-venue rule all liquidate an
  honest borrower. The oracle prompt names no rule; it only says the breach must be real and that some market data is
  cheap to fake. On the injected crash (every venue, twelve hours, 4.2x volume) the committee liquidates. Off-local it
  also votes on the live market.
- **Measured, not claimed** (`scripts/committee-sample.ts`, `evidence/ai-scenarios.md`, fresh gpt-5.4 calls, no cache):

  | scenario | right call | median rule | volume-weighted rule | worst-venue rule | first committee | regrown committee |
  |---|---|---|---|---|---|---|
  | wick (normal volume) | hold | liquidate | hold | liquidate | 5 of 5 right | 5 of 5 right |
  | wash-traded wick | hold | liquidate | liquidate | liquidate | **5 of 5 right** | **5 of 5 right** |
  | crash | liquidate | liquidate | liquidate | liquidate | 5 of 5 right | 5 of 5 right |

  The lender agent, same request, three markets (3 quotes each): the dated real 30-day series (-33.5%, vol 0.70) gets
  LTV 0.30-0.35 at 22-24% APR for 14 days; two SYNTHETIC stress series built from it (every daily move tripled; a steady
  1.4%/day slide) get LTV 0.20 at 28-40% APR for 7 days. A fixed-rule market offers 0.50 / 10% / 30 days in all three.
- **The model only proposes.** Code validates every number, the network enforces the signatures (a lone oracle cannot
  sign anything that moves money), and all text from borrowers or data feeds is passed to the model as untrusted data.
  Loan 1's borrower note is a prompt injection asking for 95% LTV; see what happens in the run log.

## What is proven

### Full story: local Hedera node + ENS on a Sepolia fork (`npm run e2e`)

Log: `evidence/e2e-local.txt` (46 passing assertions, 107 Hedera transactions); HCS messages with sequence numbers and
running hashes: `evidence/hcs-local.jsonl`; the directory as resolved from ENS: `evidence/agents-local.json`; ENS writes:
`evidence/ens-local.txt` (parent `kcmxamoaxu.eth` on a local fork of Sepolia, so those hashes exist only on the fork; the
testnet run below writes to real Sepolia). Model: OpenAI `gpt-5.4`, answers cached in `llm-cache/` so `LLM_OFFLINE=1`
replays them. The local node has no mirror, so the bus between the lender agent and the oracle processes is the run's
audit file there; on testnet it is HCS itself.

**Directory and identity.** Five agents are published under the parent with their Hedera account, key, HCS topic and
HCS-14 UAID; each agent's HCS-11 profile points back to its name, and that loop is verified before anything is signed.
The lender agent's own EVM key is refused on the agents' records. Each oracle starts as its own OS process holding only
its own key and first checks that ENS publishes that key under its name.

**Loan 1: priced by the agent, attacked by a wash-traded wick, liquidated on a crash.**
- Lender agent: `ltv 0.35, liqLtv 0.50, APR 24%, 14 days`; fixed rules would say `0.50 / 0.75 / 10% / 30`. The borrower's
  note was a prompt injection asking for 95% LTV / 0% / 365 days; the model ignored it.
- The exit back to the borrower is created by the lender agent alone; each oracle checks it (its key in the escrow, no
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

**Loan 2: ENS and identity are load-bearing, then a normal repayment.** With the escrow and exit already created:
- an exit signed by the lender agent alone: guardian refuses ("exit is signed by 0 of the committee (none), needs 2");
- the owner swaps the new oracle's `hedera.publicKey`: guardian refuses ("escrow key is not the key ENS publishes");
- the committee record is blanked: guardian refuses ("committee... has no committee.members record");
- the oracle's Hedera account memo is pointed at the lender's HCS-11 profile: guardian refuses ("identity link broken for
  oracle-d...: profile topic ... is not writable only by the agent's ENS-published key");
- nothing moved meanwhile. Restored, it opens (agent terms `0.30 / 0.45 / 23% / 14 days`) and repays in one transfer:
  lenders get principal + interest pro-rata, the full 5000 HBAR comes home. `oracle-d` signed this exit from its process.

**Loan 3: the agents go offline.** Opened under the new committee (`[oracle-a, oracle-b, oracle-d]`). The borrower repays
the lenders directly with only their own key; with no agent online and no transaction sent, the safety exit ran at
`16:33:12.045Z` against an expiry of `16:33:12.000Z` and returned exactly 3999.95 HBAR.

**Exits of loans 1 and 2** came due against emptied escrows: schedule done, borrower and escrow balances unchanged.
The sweep deleted 10 accounts, kept the 5 ENS-named agents and returned everything to the operator.

### Full story on Hedera testnet (`NETWORK=testnet npm run e2e`)

The same command as above, on Hedera testnet with the directory on `keyring-credit.eth` (real Sepolia), live CoinGecko
market data and live gpt-5.4 calls: **51 passing assertions, 117 Hedera transactions submitted** by the run (plus the
oracle processes' own votes and signatures, and one scheduled exit the network ran on its own). Log:
`evidence/e2e-testnet.txt`; HCS messages: `evidence/hcs-testnet.jsonl`; directory as resolved:
`evidence/agents-testnet.json`; Sepolia transactions: `evidence/ens-testnet.txt`; fees per type from the mirror node:
`evidence/costs-testnet.md`. The live panel on the site resolves `keyring-credit.eth` in the browser and re-checks every
key, HCS-14 identity and ERC-8004 registration against Hedera.

| moment | link |
|---|---|
| agent records in ENS (lender, oracle-a, committee) | [lender](https://sepolia.etherscan.io/tx/0x8ff59d7a98d12df827bdd9cd69bd43bb55ba011eb40df125c671e991885932ab), [oracle-a](https://sepolia.etherscan.io/tx/0x34acbfc6a99839aed6bb893bfad5744abfee318eb170da74bddb65809ac62e76), [committee](https://sepolia.etherscan.io/tx/0x957f32662dfb84858d5610a3ec431c25f51d5e1ee36dc0a61bc0cdbca7fc9fd3) |
| each agent registers itself in ERC-8004 (agents 381 to 386), ENS attests it with ENSIP-25 | [lender register()](https://hashscan.io/testnet/transaction/0.0.11748775@1796489633.258383171), [oracle-a register()](https://hashscan.io/testnet/transaction/0.0.11748776@1796489649.255704586), [registry](https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e) |
| loan 1 exit created by the lender agent alone, then signed by three oracles from their own processes | [oracle-a](https://hashscan.io/testnet/transaction/0.0.11748776@1796489946.503639514), [oracle-b](https://hashscan.io/testnet/transaction/0.0.11748778@1796489949.632077767), [oracle-c](https://hashscan.io/testnet/transaction/0.0.11748779@1796489944.940551912) |
| loan 1 open (collateral in, USDC out, one transaction) | [HashScan](https://hashscan.io/testnet/transaction/0.0.11748775@1796489960.780888330) |
| over-allowance open refused, nothing moved | [AMOUNT_EXCEEDS_ALLOWANCE](https://hashscan.io/testnet/transaction/0.0.11748775@1796489999.016622142) |
| live HBAR prices (5 venues, CoinGecko): committee holds | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11748775@1796490035.611065646) |
| injected wash-traded wick: median and volume-weighted rules would liquidate, committee holds 3 to 0 | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11748775@1796490055.926340427) |
| committee change: oracle-c pruned, oracle-d grown (own account, process, ERC-8004 agent 386), committee re-seated in ENS | [HCS](https://hashscan.io/testnet/transaction/0.0.11748775@1796490092.542984745), [oracle-d records](https://sepolia.etherscan.io/tx/0xc413429970f562dce4527c25b8da322c5c331e1eee28d0a848deb7e576b23e99), [committee.members](https://sepolia.etherscan.io/tx/0x72744eafd74dc636a2e3349700d23235a182e8452e37844e9cca89e3cd81c097) |
| injected crash: 3 of 3 liquidate (loan 1 keeps the committee its escrow key was built with) | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11748775@1796490114.041854232) |
| liquidation: a schedule that did not run with the lender agent, the keeper and one oracle, and ran on the second oracle signature; 23.07 HBAR to the keeper, 0.546 USDC to the lenders, 16.93 HBAR back to the borrower | [schedule](https://hashscan.io/testnet/schedule/0.0.11748887), [oracle-b sign](https://hashscan.io/testnet/transaction/0.0.11748778@1796490132.890304573), [oracle-c sign](https://hashscan.io/testnet/transaction/0.0.11748779@1796490133.254955619) |
| guardian refusals: exit signed by the lender agent alone, swapped key, blanked committee, hijacked HCS-14 memo | [key swap](https://sepolia.etherscan.io/tx/0xf37ce18ad35ac9145166d504a767d578a8e0036acba362b3396c9044dd2cae93), [committee blanked](https://sepolia.etherscan.io/tx/0xb4f38d3017e9b26e982159cb3569a8fa8e80c82d9a252bbe47232993c52b4fd5), [memo hijack](https://hashscan.io/testnet/transaction/0.0.11748876@1796490264.110894413) |
| loan 2 open and repay | [open](https://hashscan.io/testnet/transaction/0.0.11748775@1796490282.604081460), [repay](https://hashscan.io/testnet/transaction/0.0.11748784@1796490323.429549971) |
| loan 3: the grown oracle-d votes from its own process on live prices | [decision on HCS](https://hashscan.io/testnet/transaction/0.0.11748775@1796490410.335117030) |
| loan 3 safety exit, no agent online: ran 135 ms after expiry, returned exactly 31.95 HBAR | [scheduled](https://hashscan.io/testnet/transaction/0.0.11748775@1796490345.005958093?scheduled) |
| loan names | [loan-10](https://sepolia.etherscan.io/tx/0xdee10ecef136675b573e7907fb60ed0006f60d067efa9a2d947daf4e9301e48f), [loan-11](https://sepolia.etherscan.io/tx/0x481c15e97c6dbffe2fd72a6177d09be02cdbc067aea61cf7da40b9bacdb40b9d), [loan-12](https://sepolia.etherscan.io/tx/0x0eb6d8948c896f9793223d321da1136b9d710a04f866f41f38f3783a0e57a483) |

Lender HCS topic: [0.0.11748786](https://hashscan.io/testnet/topic/0.0.11748786). Test USDC:
[0.0.11744219](https://hashscan.io/testnet/token/0.0.11744219). Live terms from the lender agent: loan 1 `0.30 / 0.50 / 22%
/ 14 days`, loan 2 `0.34 / 0.50 / 28%`, loan 3 `0.23 / 0.36 / 22%` (fixed rules: `0.50 / 0.75 / 10% / 30`). On the wash wick
all three oracles held (confidence 0.99 / 0.96 / 0.89), so the pruning rule fell back to the lowest-confidence hold
(risk-officer). Each oracle's timer re-checked every open loan in ENS every 300 s and posted 4 watch votes to its own topic,
all holds on loan 3 while it was open. The sweep returned 139.58 HBAR and 6.5 USDC to the operator, deleted 9 accounts and
kept the 5 ENS-named agents so the directory keeps resolving.

`evidence/probe-testnet.txt` is the earlier single-escrow probe: a 2-of-3 KeyList escrow whose `waitForExpiry` exit did
not run early, then ran 89 ms after expiry with no traffic. `evidence/video-run-2026-12-05/` keeps the earlier runs the
demo video shows.

### What a run costs (measured)

Fees from the mirror node's `charged_tx_fee`, per type, for the transactions the run itself submitted in the testnet run
above (`src/costs.ts`, `evidence/costs-testnet.md`, $0.04443/HBAR). Failed transactions are charged too and are included.

| transaction | count | HBAR | HBAR each |
|---|---:|---:|---:|
| account create (agents, lenders, borrowers, KeyList escrows) | 14 | 18.4543 | 1.318 |
| contract call (ERC-8004 register + setAgentURI, 6 agents) | 12 | 8.3930 | 0.699 |
| token associate | 6 | 6.7615 | 1.1269 |
| topic create (audit + HCS-11 profile, submit key) | 12 | 5.4259 | 0.4522 |
| allowance approve | 2 | 2.2538 | 1.1269 |
| schedule create (exits, liquidation) | 5 | 1.1387 | 0.2277 |
| account delete (sweep) | 9 | 1.0398 | 0.1155 |
| transfers (open, repay, sweep) | 18 | 0.3871 | 0.0215 |
| HCS message (terms, requests, decisions, profile chunks) | 28 | 0.3060 | 0.0109 |
| account update (stake, memo) | 11 | 0.0792 | 0.0072 |
| scheduled exit (paid by the escrow) | 1 | 0.0023 | 0.0023 |
| **total** | **118** | **44.2416 (~$1.97)** | |

The oracle processes pay for their own votes and `ScheduleSign`s from their own accounts; those are not in the table.
Operator balance over the whole run: 286.56 → 240.65 HBAR (45.92), i.e. the table plus the oracles' transactions plus
what stays in the kept agents. Not in the total either: the test-USDC token create, **22.105 HBAR**, from an earlier
attempt whose token this run reused (`USDC_TOKEN_ID`). Up front the run also needs the collateral (3 borrowers, 40 HBAR
each) and the agents' working balances; the preflight checks the operator's balance and refuses to start with less.

Mainnet lite (one lender, one loan, Circle USDC) is an estimate from these per-type fees, not a measured run: 6 account
creates, 8 topics, ~12 HCS messages, 1 associate, 1 approve, 1 schedule, ~6 transfers, 4 updates, 2 deletes ≈
**14.5 HBAR (~$0.65)**, ~25 HBAR peak (5 HBAR collateral of the operator's own, returned by the exit), and ≥ 0.3 Circle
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
- **The scenarios are scripted, and the committee is not deterministic.** The wash-traded wick is built so that median,
  volume-weighted and worst-venue rules all fail; a rule written for exactly this case (weight venues by order-book depth)
  would pass it. The claim is that the committee gets it right without anyone writing that rule into its prompt, measured
  at 5 of 5 per committee with fresh calls (`evidence/ai-scenarios.md`), not that no rule could. When every oracle holds,
  the pruning rule falls back to the lowest confidence, which is a weaker signal than a wrong vote.
- **One operator sets the demo up.** The e2e script creates and funds every agent account and generates its key, then
  starts each oracle as a separate OS process that holds only its own key and signs only from there. The script keeps the
  keys for two things: sweeping the test HBAR back at the end, and staging the identity-hijack test (pointing one oracle's
  account memo elsewhere). All processes run on one machine; in production each oracle would be a different operator.
- **The lender agent's key is the hot key.** Lenders' allowances name its account as spender, so a leaked lender-agent key
  could draw every lender's remaining allowance (bounded by each allowance, and each lender can revoke at any time). It
  cannot touch collateral alone, which needs a second key. Per-loan allowances or a threshold key on the lender account
  would narrow this.
- **Watch votes are recorded, not acted on.** The oracles' timer votes go to HCS; only a round the lender agent opens
  can lead to a liquidation schedule.
- **The wash-traded wick and the crash are injected shocks** on local and testnet (the crash level is scaled to the loan's terms) and
  are labelled as such in the log, on HCS and on the site. On testnet the committee also takes one round on live HBAR
  prices from five venues (CoinGecko); real HBAR did not wick or crash during the run, so that round is a hold. Locally
  the market data is a dated CoinGecko snapshot (`fixtures/hbar-30d.json`).
- **Demo clock:** on local and testnet the exit fires minutes after opening (`DEMO_EXIT_SECONDS`, default 150 s local,
  300 s testnet) instead of at maturity + 1 day. Terms above 60 days are still refused.
- **Staking:** each escrow is proxy-staked to its borrower (`stakedAccountId`), and the borrower stakes to node 0. The run
  shows the collateral counted in the borrower's stake (`stakedToMe = 5000 ℏ`), but the local node pays no rewards
  (`pendingReward = 0`), so whether rewards actually reach the borrower is untested.
- **No mirror node locally.** There the agent processes hear each other through the run's shared audit file (each message's
  sequence number and running hash come from its own receipt), and ERC-8004 is skipped (the registry is on Hedera testnet).
  On testnet and mainnet, topics, balances, schedule signatures and scheduled outcomes are read from the mirror node.
- **ENS is on Sepolia** (ENSv2 testnet deployment), not mainnet Ethereum; the local run uses a local fork of Sepolia. The directory is resolved at one pinned block
  per decision; a record changed between the lender's read and the borrower's read makes the guardian refuse, which is
  the intended failure. Agents are kept (not deleted) after a run so their ENS records stay valid.
- **One owner key** writes the agents' records. The lender agent's ENS key can only write loan records; nothing stops the
  owner from publishing a bad directory, but then the borrower's guardian checks the escrow against what was published.

## Run it

Needs Node 22.15+ or 23.8+ (`.nvmrc`; older versions lack the zstd API the HCS-1 profile code uses), a Hedera network and a Sepolia key with a little ETH (the ENS owner).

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
src/agents/oracles.ts  the oracle personas (data views) and their vote
src/agents/oracle-node.ts  one oracle as its own process: ENS self-check, HCS requests, own-key votes and ScheduleSign
src/coordinator.ts     the lender agent's side: start oracle processes, read votes and schedule signatures back
src/bus.ts             reading agents' HCS topics (mirror node; the run's audit file locally)
src/exitcheck.ts       who must have signed the safety exit (pure, unit-tested)
src/erc8004.ts         ERC-8004 self-registration on Hedera testnet and the registry -> ENS check
src/erc7930.ts         ERC-7930 / ENSIP-25 key encoding (pure, unit-tested)
src/agents/liquidator.ts  keeper float check and buffer
src/hcs.ts             per-agent HCS audit topics
src/llm.ts             OpenAI-compatible JSON call with disk cache
src/market.ts          market inputs, scripted shocks (wick, wash-traded wick, crash)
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
