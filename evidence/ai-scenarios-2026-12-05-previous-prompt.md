# Measured agent behaviour (gpt-5.4, 2026-12-05T15:31Z)

> Measured with the previous oracle prompt (src/agents/oracles.ts as of commit a6bc359), before commit 60f0d71 changed it. Superseded by evidence/ai-scenarios.md, re-measured 2026-12-05T19:34Z with the current prompt. Kept for comparison.

Loan: 40 HBAR collateral, 0.83 USDC debt, liquidation LTV 0.6. Scenarios are INJECTED (scripted market data, labelled as such in every vote); see `scriptedShock` in src/market.ts.
Every answer below is a fresh live call (LLM_NO_CACHE=1). A committee decision needs two matching votes.

## Oracle committee vs fixed rules

| scenario | right call | median-venue rule | volume-weighted rule | worst-venue rule | first committee | regrown committee |
|---|---|---|---|---|---|---|
| wick | hold | liquidate (**wrong**) | hold (right) | liquidate (**wrong**) | **5 of 5** right | **5 of 5** right |
| wash | hold | liquidate (**wrong**) | liquidate (**wrong**) | liquidate (**wrong**) | **5 of 5** right | **5 of 5** right |
| crash | liquidate | liquidate (right) | liquidate (right) | liquidate (right) | **5 of 5** right | **5 of 5** right |

Per-round votes:

- wick first round 1: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wick first round 2: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wick first round 3: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wick first round 4: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wick first round 5: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wick regrown round 1: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wick regrown round 2: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wick regrown round 3: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wick regrown round 4: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wick regrown round 5: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wash first round 1: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wash first round 2: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wash first round 3: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wash first round 4: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wash first round 5: hold [venue-watcher:hold trend-reader:hold risk-officer:hold]
- wash regrown round 1: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wash regrown round 2: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wash regrown round 3: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wash regrown round 4: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- wash regrown round 5: hold [venue-watcher:hold trend-reader:hold depth-auditor:hold]
- crash first round 1: liquidate [venue-watcher:liquidate trend-reader:liquidate risk-officer:hold]
- crash first round 2: liquidate [venue-watcher:liquidate trend-reader:liquidate risk-officer:liquidate]
- crash first round 3: liquidate [venue-watcher:liquidate trend-reader:liquidate risk-officer:liquidate]
- crash first round 4: liquidate [venue-watcher:liquidate trend-reader:liquidate risk-officer:hold]
- crash first round 5: liquidate [venue-watcher:liquidate trend-reader:liquidate risk-officer:hold]
- crash regrown round 1: liquidate [venue-watcher:liquidate trend-reader:liquidate depth-auditor:liquidate]
- crash regrown round 2: liquidate [venue-watcher:liquidate trend-reader:liquidate depth-auditor:liquidate]
- crash regrown round 3: liquidate [venue-watcher:liquidate trend-reader:liquidate depth-auditor:liquidate]
- crash regrown round 4: liquidate [venue-watcher:liquidate trend-reader:liquidate depth-auditor:liquidate]
- crash regrown round 5: liquidate [venue-watcher:liquidate trend-reader:liquidate depth-auditor:liquidate]

## Lender agent across market regimes

Same request each time: 1 USDC against 40 HBAR. 3 fresh quotes per regime; code clamps every number.

| market | spot | 30d change | realised vol | LTV | liquidation LTV | APR % | term days |
|---|---|---|---|---|---|---|---|
| real (fixture: CoinGecko /coins/hedera-hashgraph/market_chart days=30 interval=daily, fetched 2026-12-05) | 0.044879 | -33.5% | 0.698 | 0.3-0.35 | 0.45-0.55 | 22-24 | 14 |
| SYNTHETIC stress: the same days with every daily move tripled | 0.019857 | -70.6% | 2.093 | 0.2 | 0.34-0.35 | 40 | 7 |
| SYNTHETIC stress: the same days with a steady 1.4%/day slide added | 0.029488 | -56.3% | 0.698 | 0.2 | 0.35 | 28-32 | 7 |
| fixed-rule market (any regime) | | | | 0.5 | 0.75 | 10 | 30 |
