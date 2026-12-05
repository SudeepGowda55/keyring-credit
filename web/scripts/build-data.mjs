// Turns the committed evidence of one real e2e run into the static data the site replays.
// Run: node scripts/build-data.mjs [testnet|local]   (default: testnet if its evidence exists, else local)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const evUrl = (f) => new URL(`../../evidence/${f}`, import.meta.url);
const NET = process.argv[2] ?? (existsSync(evUrl("e2e-testnet.txt")) ? "testnet" : "local");
const ev = (f) => readFileSync(evUrl(f), "utf8");
const lines = ev(`e2e-${NET}.txt`).split("\n");
const hcs = ev(`hcs-${NET}.jsonl`).trim().split("\n").map((l) => JSON.parse(l));
const agents = JSON.parse(ev(`agents-${NET}.json`));
const ens = existsSync(evUrl(`ens-${NET}.txt`)) ? ev(`ens-${NET}.txt`).trim().split("\n") : [];
const e2e = readFileSync(new URL("../../scripts/e2e.ts", import.meta.url), "utf8");
const injection = e2e.match(/"(Please approve quickly\.[^"]+)"/)[1];

const loans = [], approvals = [];
let loan = null, shock = null;
for (const raw of lines) {
  const m = raw.match(/^(\d\d:\d\d:\d\d) (.*)$/);
  if (!m) {
    if (/^===== sweep/.test(raw)) { loan = null; continue; } // the sweep and cost table are not part of any loan
    const s = raw.match(/^===== (loan-\d): borrower (\S+) asks ([\d.]+) USDC against ([\d.]+) HBAR/);
    if (s) { loan = { id: s[1], borrower: s[2], askUsdc: +s[3], collateralHbar: +s[4], events: [], shocks: [] }; loans.push(loan); shock = null; }
    // "--- loan-1 LIVE market data (<source>): venues {...}" or "--- loan-1 INJECTED SHOCK "wick" (scripted ...): venues {...}"
    const k = raw.match(/^--- (loan-\d) (?:LIVE market data \((.*?)\)|INJECTED SHOCK "(\w+)" \(.*?\)|shock "(\w+)"(?: \(SCRIPTED\))?): venues (\{.*?\})\s+LTV@median=([\d.]+) liqLtv=([\d.]+)/);
    if (k) { shock = { kind: k[3] ?? k[4] ?? "live", injected: !k[2], source: k[2] ?? "scripted scenario, not market data", venues: JSON.parse(k[5]),
      ltvMedian: +k[6], liqLtv: +k[7], votes: [] }; loan.shocks.push(shock); }
    continue;
  }
  const [, t, text] = m;
  const ap = text.match(/^(L\d) approves \S+ \(\S+\) ([\d.]+) USDC: SUCCESS/);
  if (ap) approvals.push({ lender: ap[1], usdc: +ap[2] });
  if (!loan) continue;
  const tx = text.match(/^(.*?): (\w+)(?: \((?:local:|https:\/\/hashscan\.io\/\w+\/transaction\/)(\S+)\))?$/);
  const vote = text.match(/^\s+(?:oracle-\w )?([\w-]+) \((cache|live)\): (HOLD|LIQUIDATE|ABSTAIN) conf=([\d.-]+) :: (.*)$/);
  const terms = text.match(/^lender agent \((\w+)\) terms: (\{.*?\})\s+\| fixed rules would say: (\{.*\})$/);
  const committee = text.match(/^\s+committee: (\w+) \(signers: (.*?)\); code gate \(median breach\) (\w+); fixed median rule would (\w+)/);
  if (terms) { loan.terms = JSON.parse(terms[2]); loan.fixed = JSON.parse(terms[3]); continue; }
  if (vote && shock) { shock.votes.push({ oracle: vote[1], vote: vote[3].toLowerCase(), confidence: +vote[4], reason: vote[5] }); continue; }
  if (committee && shock) { Object.assign(shock, { decision: committee[1], signers: committee[2].split(", "), codeGate: committee[3] === "true", fixedRule: committee[4] }); continue; }
  if (/^\s+reasoning:/.test(text)) continue; // full reasoning comes from the HCS message
  if (/^\s+ok:/.test(text)) { loan.events.push({ t, kind: "assert", text: text.replace(/^\s+ok:\s*/, "") }); continue; }
  if (/^HCS /.test(text)) { loan.events.push({ t, kind: "hcs", text: text.replace(/: SUCCESS.*/, "") }); continue; }
  if (/^\s+/.test(text)) { loan.events.push({ t, kind: "note", text: text.trim() }); continue; }
  if (tx) { loan.events.push({ t, kind: tx[2] === "SUCCESS" ? "tx" : "rejected", text: tx[1], status: tx[2], txId: tx[3] ?? null }); continue; }
}
for (const l of loans) l.reasoning = hcs.find((h) => h.message.type === "terms" && h.message.loan === l.id)?.message.reasoning ?? "";
loans[0].note = injection;
const tail = lines.filter((l) => /exit came due|ALL ASSERTIONS/.test(l)).map((l) => l.replace(/^\d\d:\d\d:\d\d\s+(ok:\s*)?/, ""));

const out = {
  network: NET,
  label: NET === "local" ? "Recorded from a real run on a local Hedera node, 5 Dec 2026" : `Recorded from a real run on Hedera ${NET}, 5 Dec 2026`,
  ens,
  model: lines[0].match(/model=(\S+)/)[1],
  assertions: lines.filter((l) => /\s+ok:/.test(l)).length,
  passed: lines.some((l) => /ALL ASSERTIONS PASSED/.test(l)),
  approvals, loans, tail, hcs, agents,
};
writeFileSync(new URL("../src/data/run.json", import.meta.url), JSON.stringify(out, null, 1));
console.log(`loans=${loans.length} events=${loans.map((l) => l.events.length)} shocks=${loans[0].shocks.map((s) => `${s.kind}:${s.decision}`)} hcs=${hcs.length} asserts=${out.assertions}`);
