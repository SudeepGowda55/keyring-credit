# Earlier testnet evidence (5 Dec 2026, 22:56 UTC)

`e2e-testnet.txt`, `hcs-testnet.jsonl`, `agents-testnet.json`, `ens-testnet.txt` and `costs-testnet.md` are the full
Hedera testnet run of 5 Dec 2026, 22:56 UTC (6 Dec 04:26 IST; run directory `runs/2026-12-05T22-56-52-966Z`): 82 passing
assertions, 126 transactions submitted (127 in the cost table), 44.5258 HBAR in fees ($0.04936/HBAR), operator
192.66 → 145.95 HBAR, ERC-8004 agents 432 to 436 and 437 (the grown oracle-d), lender topic 0.0.11753080, loans
`loan-16` to `loan-19.keyring-credit.eth`. It ran four loans (25, 25, 12.5 and 20 HBAR collateral): loan 1 liquidated on the injected
crash after every oracle refused the doctored "live" round, loan 2 repaid, loan 4 never repaid and liquidated at maturity
by the lender node's own round, loan 3 returned by the safety exit with every agent process stopped.
It ran the code from before the 6 Dec changes: no decline quote, no fault loan (rewritten `loan.owed`, skewed second
price source), no dust repayment (in that code any repayment blocked a liquidation), no vote fees paid via ENS, all agent
names on one shared owner-only resolver (no `status`/`last-vote` writes by the agents' own keys), no
`own-data-unavailable` refusal (two oracles cast no vote in loan 1's live round after CoinGecko HTTP 429 errors), and a
pruned oracle that kept running until it was stopped.
It is superseded by the run of 6 Dec 01:47 UTC in the folder above.
