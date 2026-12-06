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

const loans = [], declined = [], approvals = [];
let loan = null, shock = null, fault = null; // fault: a "FAULT:" line the run injected, shown on the next round's card
for (const raw of lines) {
  const m = raw.match(/^(\d\d:\d\d:\d\d) (.*)$/);
  if (!m) {
    if (/^===== sweep/.test(raw)) { loan = null; continue; } // the sweep and cost table are not part of any loan
    // "===== loan-1: borrower ...", "===== loan-fault: ...", or a quote the pricing agent may decline ("===== quote-60d: ...")
    const s = raw.match(/^===== ([\w-]+): borrower (\S+) asks ([\d.]+) USDC against ([\d.]+) HBAR/);
    if (s) { loan = { id: s[1], borrower: s[2], askUsdc: +s[3], collateralHbar: +s[4], events: [], shocks: [] }; (/^quote-/.test(s[1]) ? declined : loans).push(loan); shock = null; fault = null; }
    // "--- loan-1 LIVE market data (<source>): venues {...}", "--- loan-1 INJECTED SHOCK "wick" (scripted ...): venues {...}" or
    // "--- loan-1 DOCTORED "live" snapshot (...): venues {...}" (the lender agent's crash prices labelled live; the oracles must refuse it)
    const k = raw.match(/^--- ([\w-]+) (?:LIVE market data \((.*?)\)|INJECTED SHOCK "(\w+)" \(.*?\)|shock "(\w+)"(?: \(SCRIPTED\))?|(DOCTORED) "live" snapshot \(.*?\)): venues (\{.*?\})\s+LTV@median=([\d.]+)(?: LTV@volume-weighted=([\d.]+))? liqLtv=([\d.]+)/);
    if (k) { shock = { kind: k[5] ? "doctored" : k[3] ?? k[4] ?? "live", injected: !k[2], doctored: !!k[5],
      source: k[2] ?? (k[5] ? "the lender agent's crash prices labelled live (an attack, not market data)" : "scripted scenario, not market data"), venues: JSON.parse(k[6]),
      ltvMedian: +k[7], ltvVwap: k[8] ? +k[8] : null, liqLtv: +k[9], votes: [], fault }; loan.shocks.push(shock); fault = null; }
    continue;
  }
  const [, t, text] = m;
  // the lender node's own round on a loan (loan 4's default at maturity): "[lender-node] --- loan-4-maturity-x: LIVE round on loan-N.<parent> (<source>), committee ..."
  // its venues come from the round message it published on HCS; its LTV from the run's code-gate assertion below
  const nr = text.match(/^\[lender-node\] --- ((loan-\d)-\S+): LIVE round on \S+ \((.*?)\)/);
  if (nr && loan) {
    const msg = hcs.find((h) => h.message.type === "round" && h.message.round === nr[1])?.message;
    shock = { kind: "live", injected: false, doctored: false, source: `${nr[3]}; opened by the lender node at maturity`, venues: msg?.snap?.venues ?? {},
      ltvMedian: null, ltvVwap: null, liqLtv: loan.terms?.liqLtv ?? null, votes: [], byNode: true };
    loan.shocks.push(shock); continue;
  }
  const ap = text.match(/^(L\d) approves \S+ \(\S+\) ([\d.]+) USDC: SUCCESS/);
  if (ap) approvals.push({ lender: ap[1], usdc: +ap[2] });
  if (!loan) continue;
  const tx = text.match(/^(.*?): (\w+)(?: \((?:local:|https:\/\/hashscan\.io\/\w+\/transaction\/)(\S+)\))?$/);
  // "  oracle-a venue-watcher (HCS 0.0.x #7): HOLD conf=0.9 :: reason" (votes read back from each oracle's own topic);
  // a refusal reads "HOLD conf=- :: REFUSED (snapshot-mismatch) reason"
  const vote = text.match(/^\s+(oracle-\w) ([\w-]+) \(HCS (\S+?)(?: #(\d+))?\): (HOLD|LIQUIDATE|ABSTAIN) conf=([\d.]+|-) :: (?:REFUSED \(([\w-]+)\) )?(.*)$/);
  const terms = text.match(/^lender agent \((\w+)\) terms: (\{.*?\})\s+\| fixed rules would say: (\{.*\})$/);
  // "committee: hold (signers: a, b); code gate (median breach or maturity) true [opened by price-breach]; fixed median-price rule would ..."
  const committee = text.match(/^\s+committee: (\w+) \(signers: (.*?)\); code gate \(median breach(?: or maturity)?\) (\w+)(?: \[opened by ([\w-]+)\])?; fixed median(?:-price)? rule would (\w+)(?:, volume-weighted rule would (\w+))?/);
  const note = text.match(/^\s+borrower's note to the lender agent \(passed to the model as untrusted text\): "(.*)"$/);
  if (note) loan.note = note[1];
  const dec = text.match(/^lender agent \((\w+)\) DECLINED: (.*)$/);
  if (dec) { loan.declined = dec[2]; loan.events.push({ t, kind: "declined", text: `lender agent (${dec[1]}) declined: ${dec[2]}` }); continue; }
  const fl = text.match(/^\s+FAULT: (.*)$/);
  if (fl) { fault = fault ? `${fault}; ${fl[1]}` : fl[1]; loan.events.push({ t, kind: "fault", text: fl[1] }); continue; }
  // an oracle writing status + last-vote on its own ENS name with its own key (a Sepolia transaction)
  const self = text.match(/^\[(oracle-\w)\] ENS (\S+): (status \+ lastVote written by the agent's own key \S+): (https:\/\/sepolia\.etherscan\.io\/tx\/0x[0-9a-f]+)$/);
  if (self) { loan.events.push({ t, kind: "ens", text: `${self[1]}: ${self[3]} on ${self[2]}`, url: self[4] }); continue; }
  // an oracle's own refusals and its retirement, from its process log (the votes themselves are read back from HCS below)
  if (/^\[oracle-\w\] (REFUSE |could not use my own market data|removed from committee\.members)/.test(text)) { loan.events.push({ t, kind: "note", text }); continue; }
  if (terms) { loan.terms = JSON.parse(terms[2]); loan.fixed = JSON.parse(terms[3]); continue; }
  if (vote && shock) { shock.votes.push({ label: vote[1], oracle: vote[2], topic: vote[3], seq: vote[4] ? +vote[4] : null, vote: vote[5].toLowerCase(), confidence: vote[6] === "-" ? null : +vote[6], refused: vote[7] ?? null, reason: vote[8] }); continue; }
  if (committee && shock) { Object.assign(shock, { decision: committee[1], signers: committee[2] === "none" ? [] : committee[2].split(", "), codeGate: committee[3] === "true", openedBy: committee[4] ?? null, fixedRule: committee[5], vwapRule: committee[6] ?? null }); continue; }
  if (/^\s+reasoning:/.test(text)) continue; // full reasoning comes from the HCS message
  const gate = text.match(/^\s+ok: code gate: matured \(LTV ([\d.]+) at the node's live median/);
  if (gate && shock?.byNode) shock.ltvMedian = +gate[1];
  if (/^\s+ok:/.test(text)) { loan.events.push({ t, kind: "assert", text: text.replace(/^\s+ok:\s*/, "") }); continue; }
  if (/^HCS /.test(text)) { loan.events.push({ t, kind: "hcs", text: text.replace(/: SUCCESS.*/, "") }); continue; }
  if (/^\[lender-node\] /.test(text)) { loan.events.push({ t, kind: "note", text: text.replace(/\s+/g, " ") }); continue; } // its decisions, also on HCS
  if (/^\s+/.test(text)) { loan.events.push({ t, kind: "note", text: text.trim() }); continue; }
  if (tx) { loan.events.push({ t, kind: tx[2] === "SUCCESS" ? "tx" : "rejected", text: tx[1], status: tx[2], txId: tx[3] ?? null }); continue; }
}
// ERC-8004 ids each agent registered under ("  ERC-8004 oracle-a.<parent>: agent 356 owned by 0.0.x ...")
const erc = Object.fromEntries(lines.map((l) => l.match(/ERC-8004 (\S+): agent (\d+) owned by/)).filter(Boolean).map((m) => [m[1], m[2]]));
for (const a of agents) if (erc[a.ens] && !a.records["erc8004.agentId"]) a.records["erc8004.agentId"] = erc[a.ens];
const processes = lines.filter((l) => /runs as process \d+ with only its own key/.test(l)).length;
for (const l of [...loans, ...declined]) l.reasoning = hcs.find((h) => ["terms", "decline"].includes(h.message.type) && h.message.loan === l.id)?.message.reasoning ?? "";
// the borrower's note is shown only where it is the prompt injection (the page says the model ignored it)
for (const l of [...loans, ...declined]) if (l.note !== injection) delete l.note;
if (!loans.some((l) => l.note)) throw new Error("no loan carries the prompt-injection note from scripts/e2e.ts");
const tail = lines.filter((l) => /exit came due|retired after the sweep|ALL ASSERTIONS/.test(l)).map((l) => l.replace(/^\d\d:\d\d:\d\d\s+(ok:\s*)?/, ""));

// the run's date, from the first ISO timestamp its log prints (the log's own clock is HH:MM:SS UTC)
const iso = lines.map((l) => l.match(/\b(\d{4})-(\d\d)-(\d\d)T/)).find(Boolean);
const day = iso ? `${+iso[3]} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+iso[2] - 1]} ${iso[1]}` : "date unknown";
// the lender agent's measured terms across market regimes (evidence/ai-scenarios.md, "Lender agent across market regimes"), shown on
// run.html next to the live terms; and the code's hard bounds (src/math.ts BOUNDS), to count the live loans that sat on the floor
const scen = existsSync(evUrl("ai-scenarios.md")) ? ev("ai-scenarios.md") : "";
const at = scen.indexOf("## Lender agent across market regimes");
let pricing = null;
if (at >= 0) {
  const sec = scen.slice(at).split("\n## ")[0].split("\n");
  const rows = sec.filter((l) => /^\|/.test(l) && !/^\|[-| ]+\|$/.test(l)).map((l) => l.slice(1, -1).split("|").map((c) => c.trim()));
  pricing = { title: sec[0].replace(/^## /, ""), note: sec.find((l) => /^Same request/.test(l)) ?? "", head: rows[0], rows: rows.slice(1),
    source: "evidence/ai-scenarios.md" };
}
const mathSrc = readFileSync(new URL("../../src/math.ts", import.meta.url), "utf8");
const bound = (k) => { const b = mathSrc.match(new RegExp(`\\b${k}: \\[([\\d.]+), ([\\d.]+)\\]`)); return b ? [+b[1], +b[2]] : null; };
const bounds = { ltv: bound("ltv"), liqLtv: bound("liqLtv"), aprPct: bound("aprPct"), termDays: bound("termDays") };

const out = {
  network: NET,
  label: NET === "local" ? `Recorded from a real run on a local Hedera node, ${day}` : `Recorded from a real run on Hedera ${NET}, ${day}, ${lines[0].slice(0, 5)} UTC`,
  ens,
  model: lines[0].match(/model=(\S+)/)[1],
  assertions: lines.filter((l) => /\s+ok:/.test(l)).length,
  passed: lines.some((l) => /ALL ASSERTIONS PASSED/.test(l)),
  approvals, loans, declined, tail, hcs, agents, processes, pricing, bounds,
};
// the bounds in force when this run was recorded: a rebuild of the same run keeps them, so a later change to src/math.ts (a lower
// floor for the next run) is not reported next to loans that were priced under the old one
const dataUrl = new URL("../src/data/run.json", import.meta.url);
const prev = existsSync(dataUrl) ? JSON.parse(readFileSync(dataUrl, "utf8")) : null;
if (prev?.label === out.label && prev.bounds?.ltv) out.bounds = prev.bounds;
writeFileSync(dataUrl, JSON.stringify(out, null, 1));
console.log(`loans=${loans.map((l) => l.id)} declined=${declined.map((l) => l.id)} events=${loans.map((l) => l.events.length)} shocks=${loans[0].shocks.map((s) => `${s.kind}:${s.decision}`)} hcs=${hcs.length} asserts=${out.assertions}`);
