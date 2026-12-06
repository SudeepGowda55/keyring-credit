# Earlier testnet evidence (5 Dec 2026, 19:05 UTC)

`e2e-testnet.txt`, `hcs-testnet.jsonl`, `agents-testnet.json`, `ens-testnet.txt` and `costs-testnet.md` are the full
Hedera testnet run of 5 Dec 2026, 19:05 UTC (6 Dec 00:35 IST; run directory `runs/2026-12-05T19-05-53-011Z`): 57 passing
assertions, 119 transactions submitted, 42.4061 HBAR in fees ($0.04640/HBAR), operator 240.65 → 196.60 HBAR, ERC-8004
agents 393 to 397 and 399, lender topic 0.0.11750358, loans `loan-13` to `loan-15.keyring-credit.eth`. It ran three loans
(liquidated, repaid, safety exit) and the doctored live round, which all three oracles refused against their own
CoinGecko read. It ran the code from before the 6 Dec changes: no loan 4 (default liquidated at maturity), no lender node
process, no SaucerSwap second price source, no open memo binding the terms, every oracle on gpt-5.4, agent accounts
without an EVM alias (ENSIP-28 consent by Hedera key match), and one shared resolver for the loan names.
It is superseded by the run of 5 Dec 22:56 UTC (`../testnet-run-2026-12-05-r6/`), itself superseded by the run of
6 Dec 01:47 UTC in the folder above.
