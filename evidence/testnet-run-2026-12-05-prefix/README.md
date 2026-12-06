# Earlier testnet evidence (5 Dec 2026, before the 6 Dec fixes)

`e2e-testnet.txt`, `hcs-testnet.jsonl`, `agents-testnet.json`, `ens-testnet.txt` and `costs-testnet.md` are the full
Hedera testnet run of 5 Dec 2026, 16:53 UTC (51 passing assertions, 117 transactions submitted, 44.2416 HBAR in fees,
ERC-8004 agents 381 to 386, lender topic 0.0.11748786, loans `loan-10` to `loan-12.keyring-credit.eth`). It ran the
code from before the fixes committed on 6 Dec (IST): the oracles voted on whatever snapshot the lender agent published
(no cross-check against their own market data, no doctored round), the names carried no ENSIP-28 consent, ENSIP-11
Hedera `addr` or ENSIP-31 payment preference, and the oracle processes were still running when loan 3's exit came due.
It is superseded by the run of 5 Dec 19:05 UTC (6 Dec 00:35 IST), which ran the fixed code and is kept in
`../testnet-run-2026-12-05-r5/`, that one by the run of 5 Dec 22:56 UTC (`../testnet-run-2026-12-05-r6/`), and that
one by the run of 6 Dec 01:47 UTC in the folder above.
`identity-testnet.txt` is not part of that run: it is the standalone HCS-14 identity smoke test of 5 Dec, 10:01 UTC
(`scripts/identity-smoke.ts`), kept here with the other earlier testnet evidence; it is still valid for what it shows.
