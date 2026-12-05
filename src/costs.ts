// Measured cost of a run: every transaction we submitted (plus the scheduled exits) priced from the mirror node's
// charged_tx_fee, grouped by transaction type, with USD at the network's own exchange rate.
import { ledger, mirror, mirrorBase, mirrorTx, sleep } from "./hedera.ts";

export type CostRow = { type: string; count: number; tinybar: number };
export async function measureCosts(extraScheduled: string[] = []) {
  if (!mirrorBase) return null;
  await sleep(6000); // let the mirror catch up with the last transactions
  const rows = new Map<string, CostRow>();
  const missing: string[] = [];
  const add = (t: any) => {
    const r = rows.get(t.name) ?? { type: t.name, count: 0, tinybar: 0 };
    r.count++; r.tinybar += Number(t.charged_tx_fee); rows.set(t.name, r);
  };
  for (const e of ledger) {
    let txs: any[] = [];
    for (let i = 0; i < 5 && !txs.length; i++) { txs = (await mirrorTx(e.txId)).filter((t) => !t.scheduled); if (!txs.length) await sleep(2000); }
    if (txs.length) add(txs[0]); else missing.push(`${e.label} ${e.txId}`);
  }
  for (const id of extraScheduled) { const t = (await mirrorTx(id, true))[0]; if (t) add({ ...t, name: `${t.name} (scheduled exit)` }); }
  const rate = (await mirror<any>("/api/v1/network/exchangerate")).body?.current_rate;
  const usdPerHbar = rate ? rate.cent_equivalent / rate.hbar_equivalent / 100 : NaN;
  const list = [...rows.values()].sort((a, b) => b.tinybar - a.tinybar);
  const total = list.reduce((s, r) => s + r.tinybar, 0);
  return { list, total, usdPerHbar, missing };
}

export function costTable(c: NonNullable<Awaited<ReturnType<typeof measureCosts>>>) {
  const usd = (t: number) => ((t / 1e8) * c.usdPerHbar).toFixed(4);
  const lines = ["| type | count | HBAR | USD | HBAR each |", "|---|---:|---:|---:|---:|",
    ...c.list.map((r) => `| ${r.type} | ${r.count} | ${(r.tinybar / 1e8).toFixed(4)} | ${usd(r.tinybar)} | ${(r.tinybar / r.count / 1e8).toFixed(5)} |`),
    `| **total** | ${c.list.reduce((s, r) => s + r.count, 0)} | ${(c.total / 1e8).toFixed(4)} | ${usd(c.total)} | |`,
    `(USD at the network exchange rate, $${c.usdPerHbar.toFixed(5)}/HBAR)`];
  if (c.missing.length) lines.push(`not on mirror: ${c.missing.join("; ")}`);
  return lines.join("\n");
}
