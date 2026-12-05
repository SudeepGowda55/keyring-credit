// Sweep: return every leftover HBAR and USDC from the accounts a run created to the operator, and delete what can be
// deleted. Keys are written to runs/<ts>/accounts.json (git-ignored) BEFORE each account is funded, so `npm run sweep`
// can recover funds even after a crash. Agents named in ENS are kept (their records must keep pointing at a live
// account) and only drained down to a small float; escrows are deleted with borrower + lender agent (2 of 3).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { AccountDeleteTransaction, AccountId, Hbar, PrivateKey, TokenId, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import { exec, hbarOf, log, operatorId, tokenOf } from "./hedera.ts";

export type Kept = { role: string; id: string; key: string; keep?: boolean; extraSigners?: string[] };
const FEE_ALLOWANCE = 2_000_000; // 0.02 HBAR left behind to pay the sweep transfer itself
export const AGENT_FLOOR = Number(process.env.AGENT_FLOOR_TINYBAR ?? 20_000_000); // 0.2 HBAR kept on ENS-named agents

export class Registry {
  list: Kept[] = [];
  constructor(readonly file: string) { if (existsSync(file)) this.list = JSON.parse(readFileSync(file, "utf8")); }
  key(role: string, key: PrivateKey, keep = false) { this.list.push({ role, id: "", key: key.toStringDer(), keep }); this.save(); }
  id(role: string, id: AccountId) {
    const e = [...this.list].reverse().find((x) => x.role === role && !x.id);
    if (!e) throw new Error(`no key recorded for ${role}`);
    e.id = id.toString(); this.save();
  }
  /** an escrow has no single key: record the two signatures (borrower + lender agent) that can delete it */
  escrow(role: string, id: AccountId, signers: PrivateKey[]) {
    this.list.push({ role, id: id.toString(), key: "", extraSigners: signers.map((k) => k.toStringDer()) }); this.save();
  }
  save() { writeFileSync(this.file, JSON.stringify(this.list, null, 1)); }
}

const signersOf = (e: Kept) => [e.key, ...(e.extraSigners ?? [])].filter(Boolean).map((k) => PrivateKey.fromStringDer(k));

export async function sweep(entries: Kept[], usdc: TokenId | null) {
  const out = { hbarBack: 0, usdcBack: 0, deleted: 0, kept: 0, failed: [] as string[] };
  // escrows first (they stake to borrowers), then everything else
  const order = [...entries.filter((e) => e.id && e.role.startsWith("escrow")), ...entries.filter((e) => e.id && !e.role.startsWith("escrow"))];
  for (const e of order) {
    const id = AccountId.fromString(e.id), keys = signersOf(e);
    if (!keys.length) { out.failed.push(`${e.role} ${e.id}: no key`); continue; }
    let bal: number;
    try { bal = await hbarOf(id); } catch { continue; } // already deleted
    if (usdc && !e.role.startsWith("escrow")) {
      const u = await tokenOf(usdc, id).catch(() => 0);
      if (u > 0) {
        const r = await exec(`sweep ${u / 1e6} USDC from ${e.role} ${id}`, new TransferTransaction().setTransactionId(TransactionId.generate(id))
          .addTokenTransfer(usdc, id, -u).addTokenTransfer(usdc, operatorId, u), keys);
        if (r.ok) out.usdcBack += u; else out.failed.push(`${e.role} USDC: ${r.status}`);
      }
    }
    if (e.keep) {
      bal = await hbarOf(id);
      const amt = bal - AGENT_FLOOR - FEE_ALLOWANCE;
      if (amt > 0) {
        const r = await exec(`sweep ${amt / 1e8} HBAR from ${e.role} ${id} (kept, ENS-named)`, new TransferTransaction().setTransactionId(TransactionId.generate(id))
          .addHbarTransfer(id, Hbar.fromTinybars(-amt)).addHbarTransfer(operatorId, Hbar.fromTinybars(amt)), keys);
        if (r.ok) out.hbarBack += amt; else out.failed.push(`${e.role} HBAR: ${r.status}`);
      }
      out.kept++;
      continue;
    }
    bal = await hbarOf(id);
    const r = await exec(`delete ${e.role} ${id} (${bal / 1e8} HBAR to operator)`, new AccountDeleteTransaction().setAccountId(id)
      .setTransferAccountId(operatorId).setTransactionId(TransactionId.generate(operatorId)), keys);
    if (r.ok) { out.hbarBack += bal; out.deleted++; } else out.failed.push(`${e.role} delete: ${r.status}`);
  }
  log(`sweep: ${out.hbarBack / 1e8} HBAR and ${out.usdcBack / 1e6} USDC back to ${operatorId}; ${out.deleted} accounts deleted, ${out.kept} agents kept${out.failed.length ? `; FAILED: ${out.failed.join("; ")}` : ""}`);
  return out;
}

export const note = (file: string, line: string) => appendFileSync(file, line + "\n");
