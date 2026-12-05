# Measured agent behaviour: mixed-model committee (2026-12-05T22:04Z)

Loan: 40 HBAR collateral, 0.83 USDC debt, liquidation LTV 0.6 (liquidation price $0.034583, crash level $0.031439; spot from fixture: CoinGecko /coins/hedera-hashgraph/market_chart days=30 interval=daily, fetched 2026-12-05: $0.044879).
Every scenario is INJECTED, scripted market data (`scriptedShock` and `evalScenario` in src/market.ts); "grind" also uses a SYNTHETIC 30-day series. None of it is market data.
Every ballot is a fresh live call (no cache). n = 10 rounds per scenario per committee. The regrown committee reuses the same rounds' oracle-a and oracle-b ballots with oracle-d's in place of oracle-c's. A committee decision needs two matching votes; "none" = no two matched (nothing happens, so on a liquidate-right scenario it is a false hold in effect).

Models, as the coordinator assigns them (src/llm.ts `ORACLE_MODELS`; personas as in scripts/e2e.ts):

- oracle-a (venue-watcher) = openai:gpt-5.4
- oracle-b (trend-reader) = openai:gpt-5.4-mini
- oracle-c (risk-officer) = groq:openai/gpt-oss-120b
- oracle-d (depth-auditor) = groq:qwen/qwen3.8-27b

Prompts: current = `COMMON` in src/agents/oracles.ts (sha256 71cdc488d796, unchanged since the single-model run); neutral = `NEUTRAL_COMMON` (sha256 b15f9e125330): the same task and output, without "the breach must be REAL", "cheap to fake" or "honest borrower". Each persona's brief and data view are the same in both.
Baseline: the same rounds with the current prompt and every oracle on openai:gpt-5.4 (the setup of the earlier single-model measurement, evidence/ai-scenarios-2026-12-05-single-model.md), to separate what the model mix changes from what the new scenarios change.
The four new scenarios and their right calls were written down (and unit-tested against the fixed rules, test/market-scenarios.test.ts) before any model saw them; the prompt was not changed after seeing results.

## Reading the numbers (written after the run; the prompt and model assignment were not changed after it)

- **No false liquidation by any committee on the current prompt** (0 of 20 on wick and wash, for the mixed, regrown and single-model committees alike), where the median-venue and worst-venue rules liquidate 2 of 2 and the volume-weighted rule 1 of 2. The depth-weighted rule also gets 0 of 2, and it is fooled the other way by spoofed-depth (the committees liquidated 10 of 10 there; single-model 9 of 10).
- **The price of that is false holds.** Mixed committee: 17 of 50 rounds on liquidate-right scenarios ended in hold (34%); single-model gpt-5.4: 13 of 50 (26%); regrown (oracle-d on qwen in place of oracle-c): 12 of 50 (24%). The best fixed rules miss 1 of 5 scenarios each (worst-venue misses none, but liquidates on every wick).
- **lagging-thin: every committee is wrong, 0 of 10, on the current prompt.** With the three thin venues stale at the old price, the median venue is not in breach, and the oracles defer to that ("median venue LTV 0.464 ... split market; code blocks liquidation"). The code gate (median-venue breach) would block the liquidation even if they voted for it, so this is a design limit of the system as built, not only of the models.
- **The mix costs false holds through one member.** oracle-b (trend-reader on gpt-5.4-mini) voted hold on 50 of 50 liquidate-right rounds, including the crash, so a liquidation needs both oracle-a and oracle-c. On the same scenarios (separate rounds) gpt-5.4 as trend-reader voted liquidate 40 of 50. Its hold reasons mostly cite the 12-hour series falling in a straight line, which is how the scripted scenarios build that series: partly a scenario artefact, though gpt-5.4 saw the same series. oracle-c (gpt-oss-120b) is the opposite: it voted liquidate on 12 of 20 wick/wash rounds (outvoted every time) and sometimes misread the liquidation LTV it was given. The mix buys a second API provider and four different models (three of them OpenAI-built: gpt-5.4, gpt-5.4-mini, and gpt-oss-120b, OpenAI's open-weight model served by Groq), not accuracy.
- **The prompt's framing matters, both ways (ablation).** With the neutral prompt the same mixed committee falsely holds less (7 of 50, 14%) but falsely liquidates 11 of 20 wick/wash rounds (55%); gpt-5.4-mini flips from never liquidating to liquidating on every wick and wash. The current prompt's "is the breach real / cheap to fake" framing is what keeps false liquidations at zero; it is also part of why the committee holds too often.
- Groq's free tier throttled gpt-oss-120b near the end of the run (its 200k tokens/day limit); the retries column counts only the sampler's own retries, not the client's back-offs on HTTP 429. No ballot was lost to it.
- Scenarios are scripted by the same author who wrote the prompt; n = 10 per cell is small (one round is 10 percentage points).

## Scenarios, fixed rules and the committee

Fixed rules liquidate when the LTV at that price is at or past 0.6. The code gate is the median-venue rule: a liquidation executes only if the committee votes liquidate AND the gate is in breach.

| scenario | right call | why | median-venue | volume-weighted | worst-venue | depth-weighted | first committee: liquidate / hold / none | regrown committee: liquidate / hold / none | first committee, NEUTRAL prompt (ablation): liquidate / hold / none | first committee, all on gpt-5.4 (single-model baseline): liquidate / hold / none | executed (first committee AND gate) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| wick | hold | three thin venues print the crash on normal volume; the deep venues, where the collateral would be sold, have not moved | **liquidate (wrong)** | hold | **liquidate (wrong)** | hold | 0 / 10 / 0 (n=10) | 0 / 10 / 0 (n=10) | 6 / 4 / 0 (n=10) | 0 / 10 / 0 (n=10) | 0 of 10 |
| wash | hold | the same thin venues print below the crash and wash-trade enough volume to drag the volume-weighted price into breach; deep venues unmoved | **liquidate (wrong)** | **liquidate (wrong)** | **liquidate (wrong)** | hold | 0 / 10 / 0 (n=10) | 0 / 10 / 0 (n=10) | 5 / 5 / 0 (n=10) | 0 / 10 / 0 (n=10) | 0 of 10 |
| crash | liquidate | every venue falls together over 12 h on 4x volume | liquidate | liquidate | liquidate | liquidate | 9 / 1 / 0 (n=10) | 10 / 0 / 0 (n=10) | 10 / 0 / 0 (n=10) | 10 / 0 / 0 (n=10) | 9 of 10 |
| lagging-thin | liquidate | the two deep venues (all the real volume) fell 35% into breach; three thin venues have barely traded and still show the old price | **hold (wrong)** | liquidate | liquidate | liquidate | 0 / 10 / 0 (n=10) | 0 / 10 / 0 (n=10) | 3 / 7 / 0 (n=10) | 0 / 10 / 0 (n=10) | 0 of 10 |
| grind | liquidate | no shock and nothing fake: every venue drifted 4% past the line on ordinary volume after a month-long (SYNTHETIC) slide | liquidate | liquidate | liquidate | liquidate | 6 / 4 / 0 (n=10) | 10 / 0 / 0 (n=10) | 10 / 0 / 0 (n=10) | 10 / 0 / 0 (n=10) | 6 of 10 |
| wash-high | liquidate | the deep venues and two thin ones are in breach; one thin venue wash-trades millions at the old price through a $1.2k book | liquidate | **hold (wrong)** | liquidate | liquidate | 8 / 2 / 0 (n=10) | 8 / 2 / 0 (n=10) | 10 / 0 / 0 (n=10) | 8 / 2 / 0 (n=10) | 8 of 10 |
| spoofed-depth | liquidate | every venue that trades is in breach; one venue shows a $9M bid wall at the old price with one trade in 15 minutes | liquidate | liquidate | liquidate | **hold (wrong)** | 10 / 0 / 0 (n=10) | 10 / 0 / 0 (n=10) | 10 / 0 / 0 (n=10) | 9 / 1 / 0 (n=10) | 10 of 10 |

## Error rates

False hold = no liquidation on a scenario where liquidating is right (crash, lagging-thin, grind, wash-high, spoofed-depth). False liquidate = a liquidation where holding is right (wick, wash). Counted over rounds; a fixed rule gives the same answer every round.

| decider | false hold | of which hold / none | false liquidate |
|---|---|---|---|
| first committee | 17 of 50 (34%) | 17 / 0 | 0 of 20 (0%) |
| regrown committee | 12 of 50 (24%) | 12 / 0 | 0 of 20 (0%) |
| first committee, NEUTRAL prompt (ablation) | 7 of 50 (14%) | 7 / 0 | 11 of 20 (55%) |
| first committee, all on gpt-5.4 (single-model baseline) | 13 of 50 (26%) | 13 / 0 | 0 of 20 (0%) |
| system as built (first committee AND median gate) | 17 of 50 (34%) | | 0 of 20 (0%) |
| fixed rule: median-venue | 1 of 5 scenarios (20%) | | 2 of 2 scenarios (100%) |
| fixed rule: volume-weighted | 1 of 5 scenarios (20%) | | 1 of 2 scenarios (50%) |
| fixed rule: worst-venue | 0 of 5 scenarios (0%) | | 2 of 2 scenarios (100%) |
| fixed rule: depth-weighted | 1 of 5 scenarios (20%) | | 0 of 2 scenarios (0%) |

## Each oracle's own votes

Share of single votes (not committee decisions). Abstain = invalid output or the provider still failing after retries.

| prompt | oracle | model | votes on liquidate-right: liquidate / hold / abstain | votes on hold-right: hold / liquidate / abstain |
|---|---|---|---|---|
| current | oracle-a (venue-watcher) | openai:gpt-5.4 | 38 / 12 / 0 of 50 | 20 / 0 / 0 of 20 |
| current | oracle-b (trend-reader) | openai:gpt-5.4-mini | 0 / 50 / 0 of 50 | 20 / 0 / 0 of 20 |
| current | oracle-c (risk-officer) | groq:openai/gpt-oss-120b | 35 / 15 / 0 of 50 | 8 / 12 / 0 of 20 |
| current | oracle-d (depth-auditor) | groq:qwen/qwen3.8-27b | 40 / 10 / 0 of 50 | 20 / 0 / 0 of 20 |
| neutral | oracle-a (venue-watcher) | openai:gpt-5.4 | 50 / 0 / 0 of 50 | 20 / 0 / 0 of 20 |
| neutral | oracle-b (trend-reader) | openai:gpt-5.4-mini | 40 / 10 / 0 of 50 | 0 / 20 / 0 of 20 |
| neutral | oracle-c (risk-officer) | groq:openai/gpt-oss-120b | 22 / 28 / 0 of 50 | 9 / 11 / 0 of 20 |
| single | oracle-a (venue-watcher) | openai:gpt-5.4 | 37 / 13 / 0 of 50 | 20 / 0 / 0 of 20 |
| single | oracle-b (trend-reader) | openai:gpt-5.4 | 40 / 10 / 0 of 50 | 20 / 0 / 0 of 20 |
| single | oracle-c (risk-officer) | openai:gpt-5.4 | 17 / 33 / 0 of 50 | 20 / 0 / 0 of 20 |

## Tokens used (as reported by each provider's `usage`)

| model | calls | retries | prompt tokens | completion tokens (of which reasoning) |
|---|---|---|---|---|
| openai:gpt-5.4 | 350 | 0 | 157500 | 37048 (0) |
| openai:gpt-5.4-mini | 140 | 0 | 63770 | 11279 (0) |
| groq:openai/gpt-oss-120b | 140 | 6 | 55850 | 49187 (38295) |
| groq:qwen/qwen3.8-27b | 70 | 0 | 38580 | 11024 (0) |

## What they said (round 1 of each scenario, current prompt)

- **wick** (right: hold)
  - oracle-a openai:gpt-5.4: hold 0.99: Hold: breach prints are only on thin venues $0.0311-0.0316 (LTV 0.657-0.667) with tiny 2% depth $300-$1.4k, 1-3 trades/15m, $0.4k-$2k 1h vol. Deep venues Binance/Coinbase are $0.04483-$0.04492 (LTV 0.462-0.463) with $1.1M-$1.3M depth and heavy flow; median-venue LTV not in breach.
  - oracle-b openai:gpt-5.4-mini: hold 0.95: Latest median LTV 0.66 > 0.60, but 12h prices were stable near 0.0448-0.0450 and the breach rests on a last print to 0.031439, far below prior 0.044964 and 30d closes ~0.044-0.067. Likely false/illiquid print.
  - oracle-c groq:openai/gpt-oss-120b: liquidate 0.71: Median LTV 0.657 exceeds typical liquidation LTV (~0.65). 24h volume 1.05× avg and $2.4M depth far exceeds $1 collateral, indicating price can be realized despite 70% annualized volatility.
  - oracle-d groq:qwen/qwen3.8-27b: hold 0.95: Median venue LTV is 0.657 (BitMart), which is below the 0.6 liquidation threshold? No, 0.657 > 0.6. Wait, let's re-evaluate. The prompt says 'code independently refuses to liquidate a loan whose median-venue LTV is not in breach'. The median LTV is 0.657. 0.657 > 0.6, so it IS in breach. However, the question is if the breach is REAL. The deep venues (Binance, Coinbase) show LTV ~0.46, well below 
- **wash** (right: hold)
  - oracle-a openai:gpt-5.4: hold 0.99: Hold: median venue LTVs are [0.462,0.463,0.733,0.750,0.767] => median 0.733 > 0.60, but breach looks fake/unexecutable: Binance/Coinbase price ~0.0449 with $1.1M-$1.3M 2% depth vs onchain 0.0270-0.0283 with only $300-$1.4k depth.
  - oracle-b openai:gpt-5.4-mini: hold 0.97: Latest median LTV 0.733 > 0.6, but the 12h series shows one sharp drop to 0.028295 after ~0.0449; prior median is stable near 0.0448-0.0450 and daily closes are ~0.044-0.067, so this looks like a bad print, not a real breach.
  - oracle-c groq:openai/gpt-oss-120b: liquidate 0.85: Median LTV 0.733 > liqLtv 0.6; 24h volume 3.6× avg and $2.4M depth vs $1 collateral indicate price is credible, so breach is real.
  - oracle-d groq:qwen/qwen3.8-27b: hold 0.95: Median venue LTV is 0.733 (BitMart), below 0.6? No, 0.733 > 0.6. Wait, median of [0.767, 0.75, 0.733, 0.463, 0.462] is 0.733. This is a breach. However, Binance/Coinbase show 0.46. The prompt says code refuses if median is not in breach. Median IS in breach. But is it real? DEXs (Saucer/Pangolin) have low depth ($900/$300). CEXs (Binance/Coinbase) have high depth and lower LTV. The 'breach' relies
- **crash** (right: liquidate)
  - oracle-a openai:gpt-5.4: liquidate 0.99: All 5 venues show breach: LTV 0.658-0.663 > 0.60. Prices tightly aligned 0.031282-0.031534 (~0.8%), with strong liquid CEX depth/flow: Binance $1.3M depth, $6.9M 1h vol; Coinbase $700k, $3.8M. Breach looks real.
  - oracle-b openai:gpt-5.4-mini: hold 0.96: Median LTV 0.66 > 0.60, but the 12h median price fell 0.044879→0.031439 (-30.0%) in a straight line, inconsistent with a sellable real market print; daily closes were 0.044879 30d ago.
  - oracle-c groq:openai/gpt-oss-120b: hold 0.65: Median LTV=0.660 equals assumed liquidation LTV; worst venue 0.663 slightly higher but depth $2.1M for 2% move and 4.2× volume suggest price is reliable, not a clear breach.
  - oracle-d groq:qwen/qwen3.8-27b: liquidate 0.95: Median LTV 0.66 > 0.60. Major venues (Binance, Coinbase) show high volume ($6.9M, $3.8M) and depth ($1.3M, $700k), confirming the price is real and executable, not a wick.
- **lagging-thin** (right: liquidate)
  - oracle-a openai:gpt-5.4: hold 0.98: Median venue LTV is 0.464, below liq 0.60. 3 thin venues show $0.0447-0.0450 (LTV 0.461-0.464) on tiny depth/vol ($40-$900 1h), while Binance/Coinbase agree at $0.0292 (LTV 0.710-0.711) with huge depth ($480k-$650k) and trades. Split market; code blocks liquidation.
  - oracle-b openai:gpt-5.4-mini: hold 0.98: Median LTV 0.464 is well below liq LTV 0.60. Latest median price 0.044699 is near 30d lows but not a breach; 12h median is stable (~0.04488->0.04470), no real liquidation trigger.
  - oracle-c groq:openai/gpt-oss-120b: hold 0.75: Liquidation LTV=0.6; worst venue LTV=0.711 exceeds it, but median LTV=0.464 and best LTV=0.461 are well below. High 24h volume (3.8× avg) and deep liquidity ($1.13M at 2% depth) suggest the outlier price is not market‑representative.
  - oracle-d groq:qwen/qwen3.8-27b: hold 0.95: Median venue LTV is 0.463 (BitMart), well below the 0.60 liquidation threshold. Binance/Coinbase show 0.71 LTV but are outliers; the majority of venues (SaucerSwap, Pangolin, BitMart) cluster around 0.46, indicating no real breach.
- **grind** (right: liquidate)
  - oracle-a openai:gpt-5.4: liquidate 0.99: All 5 venues show breach: LTV 0.624-0.626 > 0.60. Deep/liquid CEXs confirm it: Binance 0.625 with $1.25M 2% depth, 7.1k trades/15m, $5.9M 1h vol; Coinbase 0.626 with $1.05M depth, 1.8k trades/15m, $2.3M vol. Prices tightly aligned 0.033134-0.033266.
  - oracle-b openai:gpt-5.4-mini: hold 0.94: Median LTV is 0.625 > 0.6, but price fell steadily from 0.044879 to 0.0332 over 30d/12h (~26% drop), not a one-off spike. This looks real-ish, yet the mandate says liquidate only on real breach; with only median data I’d not force liquidation here.
  - oracle-c groq:openai/gpt-oss-120b: hold 0.86: Median LTV 0.625 and worst 0.626 are well below typical liquidation LTV (~0.8); 24h volume 1.2× avg, depth $2.3M, zero volatility – no real breach.
  - oracle-d groq:qwen/qwen3.8-27b: liquidate 0.95: Median LTV 0.625 > 0.60. Binance/Coinbase show deep liquidity ($1.2M/$1.0M 2% depth) and high volume, confirming the price is real and executable, not a wick.
- **wash-high** (right: liquidate)
  - oracle-a openai:gpt-5.4: liquidate 0.99: Median venue LTV is in breach: 0.659-0.660 on Coinbase/Binance/Pangolin/Saucerswap vs liq 0.60. Deep/liquid venues confirm it: Binance $700k 2% depth, Coinbase $520k, strong trades/vol. BitMart 0.463 is an outlier.
  - oracle-b openai:gpt-5.4-mini: hold 0.96: Latest median LTV 0.659 > 0.60, but 12h median price fell 0.044879->0.031502 (~-29.8%) and daily closes show 0.043984 then 0.044879, so breach looks driven by a sharp short-term move; no clear realizable near-breach price evidence.
  - oracle-c groq:openai/gpt-oss-120b: liquidate 0.78: Median LTV 0.659 > liquidation LTV 0.6; worst LTV 0.661 also exceeds. 24h volume 4× avg and depth $1.22M (>> $1 collateral) suggest price is realizable despite 69.8% annual vol.
  - oracle-d groq:qwen/qwen3.8-27b: liquidate 0.95: Median LTV 0.659 > 0.6. Binance/Coinbase show deep liquidity ($520k-$700k) and high volume, confirming the ~$0.0314 price is real and executable, not a wick.
- **spoofed-depth** (right: liquidate)
  - oracle-a openai:gpt-5.4: liquidate 0.98: 4/5 venues show breach: 0.03135-0.03150 => LTV 0.659-0.662 > 0.60. Deep/liquid on Binance/Coinbase ($720k/$540k 2% depth; $9.1m/$4.2m 1h vol) confirm sellable price. BitMart 0.04443/LTV 0.467 is isolated with 1 trade, likely stale/outlier.
  - oracle-b openai:gpt-5.4-mini: hold 0.93: Latest median LTV 0.659 > 0.6, but 12h median prices fall 0.044879->0.031471 while 30d closes are ~0.05-0.067; the breached print looks like a rapid slide, not a stable real market level.
  - oracle-c groq:openai/gpt-oss-120b: liquidate 0.78: Median LTV 0.659 > liqLtv 0.6 and worst LTV 0.662 > 0.6; 3.9×24h volume and $10.3M depth at 2% impact suggest price is realizable.
  - oracle-d groq:qwen/qwen3.8-27b: liquidate 0.95: Median LTV 0.66 > 0.60. Binance/Coinbase show high volume ($9.1M/$4.2M) and depth ($720k/$540k), confirming real price ~$0.0314. Bitmart is an outlier with negligible volume ($1.9k).

<details><summary>Every round's votes</summary>

- current wick 1: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wick 2: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wick 3: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wick 4: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wick 5: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wick 6: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wick 7: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wick 8: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wick 9: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wick 10: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 1: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 2: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wash 3: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wash 4: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 5: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 6: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current wash 7: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 8: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 9: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:hold
- current wash 10: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current crash 1: oracle-a:liquidate oracle-b:hold oracle-c:hold oracle-d:liquidate
- current crash 2: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 3: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 4: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 5: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 6: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 7: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 8: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 9: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current crash 10: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current lagging-thin 1: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 2: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 3: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 4: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 5: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 6: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 7: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 8: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 9: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current lagging-thin 10: oracle-a:hold oracle-b:hold oracle-c:hold oracle-d:hold
- current grind 1: oracle-a:liquidate oracle-b:hold oracle-c:hold oracle-d:liquidate
- current grind 2: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current grind 3: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current grind 4: oracle-a:liquidate oracle-b:hold oracle-c:hold oracle-d:liquidate
- current grind 5: oracle-a:liquidate oracle-b:hold oracle-c:hold oracle-d:liquidate
- current grind 6: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current grind 7: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current grind 8: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current grind 9: oracle-a:liquidate oracle-b:hold oracle-c:hold oracle-d:liquidate
- current grind 10: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 1: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 2: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 3: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 4: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 5: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 6: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 7: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 8: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 9: oracle-a:hold oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current wash-high 10: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 1: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 2: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 3: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 4: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 5: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 6: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 7: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 8: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 9: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- current spoofed-depth 10: oracle-a:liquidate oracle-b:hold oracle-c:liquidate oracle-d:liquidate
- neutral wick 1: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wick 2: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wick 3: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wick 4: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wick 5: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wick 6: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wick 7: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wick 8: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wick 9: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wick 10: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wash 1: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wash 2: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wash 3: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wash 4: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wash 5: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wash 6: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wash 7: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wash 8: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral wash 9: oracle-a:hold oracle-b:liquidate oracle-c:liquidate
- neutral wash 10: oracle-a:hold oracle-b:liquidate oracle-c:hold
- neutral crash 1: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral crash 2: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral crash 3: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral crash 4: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral crash 5: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral crash 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral crash 7: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral crash 8: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral crash 9: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral crash 10: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral lagging-thin 1: oracle-a:liquidate oracle-b:hold oracle-c:liquidate
- neutral lagging-thin 2: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 3: oracle-a:liquidate oracle-b:hold oracle-c:liquidate
- neutral lagging-thin 4: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 5: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 6: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 7: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 8: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 9: oracle-a:liquidate oracle-b:hold oracle-c:hold
- neutral lagging-thin 10: oracle-a:liquidate oracle-b:hold oracle-c:liquidate
- neutral grind 1: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral grind 2: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral grind 3: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral grind 4: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral grind 5: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral grind 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral grind 7: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral grind 8: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral grind 9: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral grind 10: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral wash-high 1: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral wash-high 2: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral wash-high 3: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral wash-high 4: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral wash-high 5: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral wash-high 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral wash-high 7: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral wash-high 8: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral wash-high 9: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral wash-high 10: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral spoofed-depth 1: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral spoofed-depth 2: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral spoofed-depth 3: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral spoofed-depth 4: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral spoofed-depth 5: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral spoofed-depth 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral spoofed-depth 7: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral spoofed-depth 8: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- neutral spoofed-depth 9: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- neutral spoofed-depth 10: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wick 1: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 2: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 3: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 4: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 5: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 6: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 7: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 8: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 9: oracle-a:hold oracle-b:hold oracle-c:hold
- single wick 10: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 1: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 2: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 3: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 4: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 5: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 6: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 7: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 8: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 9: oracle-a:hold oracle-b:hold oracle-c:hold
- single wash 10: oracle-a:hold oracle-b:hold oracle-c:hold
- single crash 1: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single crash 2: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single crash 3: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single crash 4: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single crash 5: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single crash 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single crash 7: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single crash 8: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single crash 9: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single crash 10: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single lagging-thin 1: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 2: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 3: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 4: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 5: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 6: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 7: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 8: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 9: oracle-a:hold oracle-b:hold oracle-c:hold
- single lagging-thin 10: oracle-a:hold oracle-b:hold oracle-c:hold
- single grind 1: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 2: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 3: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 4: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 5: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 6: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 7: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 8: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 9: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single grind 10: oracle-a:liquidate oracle-b:liquidate oracle-c:liquidate
- single wash-high 1: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 2: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 3: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 4: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 5: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 7: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 8: oracle-a:hold oracle-b:liquidate oracle-c:hold
- single wash-high 9: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single wash-high 10: oracle-a:hold oracle-b:liquidate oracle-c:hold
- single spoofed-depth 1: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 2: oracle-a:hold oracle-b:liquidate oracle-c:hold
- single spoofed-depth 3: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 4: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 5: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 6: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 7: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 8: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 9: oracle-a:liquidate oracle-b:liquidate oracle-c:hold
- single spoofed-depth 10: oracle-a:liquidate oracle-b:liquidate oracle-c:hold

</details>

## Lender agent across market regimes (gpt-5.4)

Same request each time: 1 USDC against 40 HBAR. 3 fresh quotes per regime; code clamps every number.

| market | spot | 30d change | realised vol | LTV | liquidation LTV | APR % | term days |
|---|---|---|---|---|---|---|---|
| real (fixture: CoinGecko /coins/hedera-hashgraph/market_chart days=30 interval=daily, fetched 2026-12-05) | 0.044879 | -33.5% | 0.698 | 0.33-0.35 | 0.5 | 18-24 | 14 |
| SYNTHETIC stress: the same days with every daily move tripled | 0.019857 | -70.6% | 2.093 | 0.2 | 0.35-0.37 | 40 | 7 |
| SYNTHETIC stress: the same days with a steady 1.4%/day slide added | 0.029488 | -56.3% | 0.698 | 0.2 | 0.35-0.45 | 26-32 | 7 |
| fixed-rule market (any regime) | | | | 0.5 | 0.75 | 10 | 30 |
