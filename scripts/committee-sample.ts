// How stable is the committee? Re-ask all three oracles live (no cache) N times on the scripted wick and crash for one
// loan size: `LLM_NO_CACHE=1 npx tsx scripts/committee-sample.ts` (env: ROUNDS, COLLATERAL_HBAR, DEBT_USDC, LIQ_LTV).
import { marketInputs, scriptedShock } from "../src/market.ts";
import { tally } from "../src/math.ts";
import { castVote, ORACLES } from "../src/agents/oracles.ts";

const rounds = Number(process.env.ROUNDS ?? 7), collateral = Number(process.env.COLLATERAL_HBAR ?? 40) * 1e8;
const debt = Math.round(Number(process.env.DEBT_USDC ?? 0.83) * 1e6), liqLtv = Number(process.env.LIQ_LTV ?? 0.6);
const market = await marketInputs();
const crashPrice = (debt * 100) / (collateral * (liqLtv + 0.06));
for (const kind of ["wick", "crash"] as const) {
  const snap = scriptedShock(kind, market.spot, crashPrice);
  const ctx = { snap, market, debtUsdc: debt, collateralTinybar: collateral, liqLtv, daysToMaturity: 30 };
  const out: string[] = [];
  for (let r = 0; r < rounds; r++) {
    const ballots = await Promise.all(ORACLES.map((o) => castVote(o, ctx)));
    out.push(`${tally(ballots).decision} [${ballots.map((b) => `${b.oracle}:${b.vote}`).join(" ")}]`);
    console.log(`${kind} round ${r + 1}: ${out.at(-1)}`);
  }
  const held = out.filter((x) => !x.startsWith("liquidate")).length;
  console.log(`${kind}: ${kind === "wick" ? `held ${held}` : `liquidated ${rounds - held}`} of ${rounds} (collateral ${collateral / 1e8} HBAR, debt ${debt / 1e6} USDC, liqLtv ${liqLtv})`);
}
