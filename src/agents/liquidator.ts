// Liquidator agent: sells the seized HBAR and settles in one atomic transfer: lenders first, surplus to the borrower.
import { AccountId, TokenId, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import { exec, Party } from "../hedera.ts";
import { settle } from "../math.ts";
import type { Dex } from "../market.ts";
import type { Leg } from "../protocol.ts";

export async function sellAndSettle(o: { dex: Dex; liquidator: Party; usdc: TokenId; seize: number; owed: Leg[]; borrower: AccountId }) {
  const proceeds = await o.dex.sellHbar(o.liquidator, o.seize);
  const { toLenders, toBorrower } = settle(proceeds, o.owed.map((l) => l.amount));
  const tx = new TransferTransaction().setTransactionId(TransactionId.generate(o.liquidator.id)).setTransactionMemo("keyring-credit settle")
    .addTokenTransfer(o.usdc, o.liquidator.id, -proceeds);
  o.owed.forEach((l, i) => tx.addTokenTransfer(o.usdc, l.lender, toLenders[i]));
  if (toBorrower > 0) tx.addTokenTransfer(o.usdc, o.borrower, toBorrower);
  const r = await exec("SETTLE (USDC to lenders, surplus to borrower)", tx, [o.liquidator.key]);
  if (!r.ok) throw new Error(`settlement failed: ${r.status}`);
  return { proceeds, toLenders, toBorrower };
}
