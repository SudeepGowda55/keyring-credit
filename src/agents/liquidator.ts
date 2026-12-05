// Liquidation keeper: no DEX. It holds a USDC float, pays the lenders exactly what they are owed in the same atomic
// transfer that hands it the seized HBAR (debt + a 3% buffer at the committee's price), and sells or holds that HBAR on its
// own time. Lenders are made whole at liquidation, the borrower gets the unseized HBAR back in the same transfer, and
// nobody is trusted between two transactions.
import { TokenId } from "@hashgraph/sdk";
import { tokenOf, Party } from "../hedera.ts";
import type { Leg } from "../protocol.ts";

export const KEEPER_BUFFER_BPS = 300;
export async function keeperCanCover(keeper: Party, usdc: TokenId, owed: Leg[]) {
  const need = owed.reduce((s, l) => s + l.amount, 0);
  return { need, have: await tokenOf(usdc, keeper.id) };
}
