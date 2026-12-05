// Run profile per network. Every size can be overridden from env so a full testnet run fits ~300 HBAR and the
// cut-down mainnet run fits ~10 HBAR + 0.5 USDC, with everything left over swept back to the operator at the end.
import { network } from "./hedera.ts";

type PerNet<T> = { local: T; testnet: T; mainnet: T };
const num = (name: string, d: PerNet<number>) => {
  const v = process.env[name];
  const n = v === undefined || v === "" ? d[network] : Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got ${v}`);
  return n;
};

export const profile = {
  /** HBAR locked as collateral by each loan (loan 3 locks 80% of it) */
  collateralHbar: num("COLLATERAL_HBAR", { local: 5000, testnet: 40, mainnet: 5 }),
  /** USDC asked for by loan 1 (loan 2 asks 80%, loan 3 60%) */
  loanUsdc: num("LOAN_USDC", { local: 100, testnet: 1, mainnet: 0.1 }),
  /** lender accounts granting allowances */
  lenders: num("LENDERS", { local: 3, testnet: 2, mainnet: 1 }),
  /** HBAR each lender/borrower account starts with to pay its own fees (association, allowance, transfers) */
  seedHbar: num("SEED_HBAR", { local: 20, testnet: 3, mainnet: 2.5 }),
  /** HBAR the lender agent starts with (it pays for escrows, exit schedules, opens and its HCS messages) */
  lenderAgentHbar: num("LENDER_AGENT_HBAR", { local: 60, testnet: 15, mainnet: 4 }), // a topic with a submit key costs ~0.44 HBAR, an escrow ~2
  /** HBAR each oracle and the keeper start with (topic creation and votes) */
  oracleHbar: num("ORACLE_HBAR", { local: 20, testnet: 4, mainnet: 1.5 }), // audit topic + HCS-11 profile ~0.9 HBAR, ERC-8004 register ~1.3 (testnet), votes; rest swept back
  /** extra USDC float the liquidation keeper starts with, as a multiple of loan 1 */
  keeperFloat: num("KEEPER_FLOAT", { local: 2, testnet: 2, mainnet: 0 }),
  /** demo maturity: the safety exit fires this many seconds after opening instead of at term + 1 day (0 = real term) */
  demoExitSeconds: num("DEMO_EXIT_SECONDS", { local: 150, testnet: 300, mainnet: 300 }),
  /** full story (3 loans: wick, prune/regrow, crash, keeper liquidation, ENS tamper, repay, safety exit) or the mainnet cut:
   *  ONE loan on real prices, the operator as borrower, one lender: open, the borrower repays the lender directly, the exit returns the collateral */
  fullStory: (process.env.STORY ?? (network === "mainnet" ? "lite" : "full")) === "full",
};
if (network === "mainnet" && profile.fullStory) throw new Error("STORY=full uses scripted price shocks and a liquidation; mainnet runs only the lite story");
if (profile.lenders < 1 || !Number.isInteger(profile.lenders)) throw new Error("LENDERS must be a positive integer");

/** Allowance caps: local keeps the original 300/200/500 split of 1000; elsewhere 3x loan 1, weighted 3:2:5 across lenders. */
export function lenderCaps(U: number) {
  if (network === "local" && profile.lenders === 3 && profile.loanUsdc === 100) return [300, 200, 500].map((x) => x * U);
  const w = [3, 2, 5, 4, 1].slice(0, profile.lenders), s = w.reduce((a, b) => a + b, 0);
  return w.map((x) => Math.floor((3 * profile.loanUsdc * U * x) / s));
}
