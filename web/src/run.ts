import { chrome, $, $$, esc, KEYS, counters, reveals, engrave, reduced, tags, REPO as REPO_URL } from "./common";
import run from "./data/run.json";
import liveQuotes from "./data/quotes-live.json";

type Loan = (typeof run.loans)[number];
const OUTCOME: Record<string, [string, string]> = { "loan-1": ["liquidated on an injected crash", KEYS.seize], "loan-2": ["repaid", KEYS.hold], "loan-3": ["safety exit", KEYS.borrower],
  "loan-4": ["default liquidated by rule", KEYS.seize], // loan 4: repaid only with dust, liquidated at maturity by the lender node's own round
  "loan-fault": ["repaid (fault refused)", KEYS.hold] }; // its ENS loan.owed was rewritten on purpose; every oracle refused it, then it was repaid
// quotes the pricing agent declined: nothing opened, shown after the loans
const declined = ((run as any).declined ?? []) as Loan[];
const isDeclined = (l: object) => !!(l as { declined?: unknown }).declined;
// a loan id this page has no outcome for (a later run's extra loan) still renders
const outcomeOf = (l: { id: string; events: { text: string }[]; declined?: unknown }): [string, string] => isDeclined(l) ? ["declined", KEYS.hold] : OUTCOME[l.id]
  ?? (l.events.some((e) => /declined/i.test(e.text)) ? ["declined", KEYS.hold] : ["recorded", KEYS.lender]);
const NUM = ["no", "one", "two", "three", "four", "five", "six"];
const outcomes = run.loans.map((l) => outcomeOf(l)[0]).join(", ");
const tabs = [...run.loans, ...declined];
const declinedNote = declined.length ? `, and ${NUM[declined.length] ?? declined.length} quote${declined.length > 1 ? "s" : ""} the pricing agent declined` : "";
// every model the run's HCS messages name (the lender agent's and each oracle's), not only the run's default
const models = [...new Set([run.model, ...run.hcs.map((h) => (h.message as Record<string, any>).model).filter(Boolean)])].join(", ");
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const label = (n: unknown) => String(n ?? "").replace(/\..*$/, ""); // "oracle-d.keyring-credit.eth" -> "oracle-d"
// one readable line per HCS message type; anything unknown shows only the fields it has, never "undefined"
function summary(m: Record<string, any>) {
  switch (m.type) {
    case "vote": return `${m.oracle} · ${m.shock} · <b>${m.vote}</b>${m.refused ? ` · refused: ${m.refused}` : ""}`;
    case "watch": return `${m.oracle} · timer check of ${label(m.loan)} · <b>${m.vote}</b>`;
    case "terms": return `${m.loan} · LTV ${m.terms.ltv}, APR ${m.terms.aprPct}%, ${m.terms.termDays} d`;
    case "committee": return `${m.loan} · ${m.shock} · <b>${m.decision}</b> (${m.votes})`;
    case "liquidation": return `seized ${m.seizedHbar} HBAR, lenders ${(m.paidLendersUsdc ?? m.toLendersUsdc ?? []).join(" + ")} USDC`;
    case "evolution": return `committee rotation · <b>${label(m.pruned)} pruned</b>, <b>${label(m.added)} grown</b> · now ${m.threshold} of [${(m.members ?? []).map(label).join(", ")}]`;
    case "directory": return `ENS changed at Sepolia block ${m.ensBlock}: oracle processes re-read the directory`;
    case "round": return `${m.loan} · ${m.round} · ${/-doctored-/.test(m.round ?? "") ? "doctored: crash prices labelled live" : m.snap?.kind === "live" ? "live market" : `injected ${m.snap?.kind}`}`;
    case "sign-exit": return `${m.loan} · exit ${m.scheduleId} · asks ${(m.signers ?? []).join(", ")}`;
    case "sign-liquidation": return `${m.loan} · liquidation ${m.scheduleId} · seize ${m.seizeHbar?.toFixed?.(2) ?? m.seizeHbar} HBAR`;
    case "signed": return `${label(m.ens)} signed ${m.what} ${m.schedule} · ${m.status}`;
    case "open": return `${m.loan} · escrow ${m.escrow} · ENS block ${m.ens?.block}`;
    case "repaid": return `${m.loan} · ${m.paidUsdc} USDC to the lenders`;
    case "decline": return `${m.loan} · <b>declined</b> · asked ${m.askUsdc} USDC against ${m.collateralHbar} HBAR${m.requires ? `, min LTV ${m.requires.minLtv}, ${m.requires.termDays} d` : ""}`;
    case "fee": return `vote fees via ENS · ${m.round} · ${(m.paid ?? []).map((p: Record<string, any>) => `${label(p.ens)} → ${p.account}`).join(", ")} · ${m.tinybarEach} tinybar each`;
    case "decision": return `lender node · ${m.loan ? `${label(m.loan)} · ` : ""}<b>${m.act ?? m.action}</b> · ${esc(String(m.why ?? ""))}`;
    default: return [m.loan, m.round, m.type].filter((x) => x != null).map(String).join(" · ");
  }
}
const evo = run.hcs.map((h) => h.message as Record<string, any>).find((m) => m.type === "evolution");
// what the borrower actually received, and the loan-N name the lender agent recorded it under, from the run's own assertions
const lentOf = (l: (typeof run.loans)[number]) => l.events.map((e: { text: string }) => e.text.match(/^borrower received ([\d.]+) USDC/)?.[1]).find(Boolean);
const ensOf = (l: (typeof run.loans)[number]) => l.events.map((e: { text: string }) => e.text.match(/^(loan-\d+)\.\S+ recorded by the lender agent/)?.[1]).find(Boolean);
// loans lead with the ENS name they were recorded under (loan-20 ...), in the order they opened; the run log's own id ("loan 4") follows
const openedAt = (l: (typeof run.loans)[number]) => (l.events as { t: string; text: string }[]).find((e) => /^open succeeded/.test(e.text))?.t;
const logId = (l: (typeof run.loans)[number]) => `“${/^loan-\d+$/.test(l.id) ? l.id.replace("-", " ") : l.id}” in the run log`;
const headline = (l: (typeof run.loans)[number]) => isDeclined(l) ? `asked ${l.askUsdc} USDC, lent 0` : `asked ${l.askUsdc} USDC, lent ${lentOf(l) ?? "?"}`;
const agentCard = (a: (typeof run.agents)[number]) => `<div class="card rv agent-card"><span class="label">${esc(a.records.description)}</span>
    <table class="terms">${Object.entries(a.records).filter(([k]) => k !== "description").map(([k, v]) => `<tr><td>${k}</td><td style="word-break:break-all">${esc(String(v).length > 40 ? short(String(v)) : String(v))}</td></tr>`).join("")}</table></div>`;

// ---------- decisions on live data first; the injected rounds are labelled as the plumbing and safety tests they are ----------
type Vote = { label: string; oracle: string; vote: string; confidence: number | null; refused: string | null; reason: string };
type Shock = { kind: string; injected: boolean; doctored: boolean; byNode?: boolean; source: string; venues: Record<string, number>; ltvMedian: number | null; liqLtv: number | null;
  votes: Vote[]; decision?: string; openedBy?: string | null; fault?: string | null };
const R = run as unknown as { bounds?: { ltv?: [number, number] | null }; pricing?: { title: string; note: string; head: string[]; rows: string[][]; source: string } | null };
const shocksOf = (l: Loan) => ((l.shocks ?? []) as unknown as Shock[]);
const allShocks = run.loans.flatMap((l) => shocksOf(l).map((s, i) => ({ l, s, i })));
// messages on chain per topic = its highest sequence number (sequence numbers start at 1); the export can miss one
const hcsOnChain = [...new Set(run.hcs.map((h) => h.topic))].reduce((n, t) => n + Math.max(...run.hcs.filter((h) => h.topic === t).map((h) => Number(h.seq) || 0)), 0);
const median = (v: Record<string, number>) => { const a = Object.values(v).sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };
const doctored = allShocks.find((x) => x.s.doctored);
const disagree = allShocks.find((x) => x.s.votes.some((v) => v.refused === "own-sources-disagree"));
// live rounds the models voted on (a round every oracle refused, or one decided by rule at maturity, has no model vote)
const liveRounds = allShocks.filter((x) => x.s.kind === "live" && !x.s.injected && !x.s.byNode && x.s.openedBy !== "maturity" && x.s.votes.some((v) => !v.refused));
const liveVotes = liveRounds.flatMap((x) => x.s.votes.filter((v) => !v.refused));
const injectedRounds = allShocks.filter((x) => x.s.injected && !x.s.doctored);
const ruleRounds = allShocks.filter((x) => x.s.byNode || x.s.openedBy === "maturity");
const dec = declined[0];
const decHcs = run.hcs.find((h) => (h.message as Record<string, any>).type === "decline");
const MIRROR_BASE: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const hcsRef = (topic: string, seq: number | string) => MIRROR_BASE[run.network]
  ? `<a class="txid" href="${MIRROR_BASE[run.network]}/api/v1/topics/${topic}/messages/${seq}" target="_blank" rel="noopener">HCS ${topic} #${seq}</a>` : `<span class="txid">HCS ${topic} #${seq}</span>`;
const floor = R.bounds?.ltv?.[0] ?? null;
const priced = run.loans.filter((l) => l.terms);
const atFloor = floor == null ? [] : priced.filter((l) => l.terms!.ltv === floor), nearFloor = floor == null ? [] : priced.filter((l) => l.terms!.ltv > floor && l.terms!.ltv <= floor + 0.011);
const ensShort = (l: Loan) => ensOf(l) ?? l.id;
// the model's own words about the floor, quoted from its reasoning (not typed here)
const floorQuote = priced.map((l) => ({ l, q: (l.reasoning ?? "").split(/(?<=[.;])\s+/).find((x) => /\b(min(imum)? LTV|floor)\b/i.test(x)) })).find((x) => x.q) as { l: Loan; q: string } | undefined;
const vol30 = (run.hcs.map((h) => h.message as Record<string, any>).find((m) => m.type === "terms" && typeof m.vol30d === "number")?.vol30d ?? null) as number | null;
const voteRow = (v: Vote) => `<li><span class="mono">${esc(v.label)}</span> <b class="mono">${v.vote.toUpperCase()}${v.refused ? ` · refused: ${esc(v.refused)}` : ""}</b><br><span class="muted">${esc(v.reason)}</span></li>`;
const kindTag = (t: string, cls: string) => `<span class="dtag ${cls}">${t}</span>`;
const MODEL = kindTag("MODEL CALL · LIVE DATA", "model"), GUARD = kindTag("CODE GUARDRAIL · NO MODEL CALL", "guard");
const liveFirst = () => {
  const cards: string[] = [];
  if (dec) cards.push(`<div class="card rv dcard">${MODEL}<span class="label">THE PRICING AGENT DECLINED A LOAN ON RISK</span>
    <h3>Asked ${dec.askUsdc} USDC against ${dec.collateralHbar} HBAR. Declined.</h3>
    ${dec.reasoning ? `<p class="quote">“${esc(dec.reasoning)}”</p>` : ""}
    <p class="note">Nothing opened, nothing moved.${decHcs ? ` Posted as ${hcsRef(decHcs.topic, decHcs.seq)}.` : ""}</p></div>`);
  if (liveVotes.length) cards.push(`<div class="card rv dcard">${MODEL}<span class="label">THE COMMITTEE ON THE LIVE MARKET</span>
    <h3>${liveVotes.length} model votes on ${liveRounds.length} live round${liveRounds.length === 1 ? "" : "s"}: ${[...new Set(liveVotes.map((v) => v.vote))].join(" / ")}</h3>
    <ul class="dlist">${liveRounds.map((x) => `<li><span class="mono">${esc(ensShort(x.l))}</span> · LTV ${x.s.ltvMedian} at the live median against a line of ${x.s.liqLtv} · ${x.s.votes.filter((v) => !v.refused).map((v) => `${esc(v.label)} ${v.vote}`).join(", ")}</li>`).join("")}</ul>
    <p class="note">Every model vote on real prices was hold: no live loan came near its liquidation line, so no money moved on a model's liquidation vote on live data in this run.</p></div>`);
  if (priced.length) cards.push(`<div class="card rv dcard wide">${MODEL}<span class="label">TERMS SET BY THE MODEL, NEXT TO THE FIXED RULE</span>
    <h3>${priced.length} live quotes. ${atFloor.length ? `${atFloor.length} sat on the code's LTV floor${nearFloor.length ? `, ${nearFloor.length} next to it` : ""}.` : ""}</h3>
    <div class="dsplit"><div class="scroller"><table class="terms"><tr><th>loan</th><th>LTV</th><th>Liq.</th><th>APR</th><th>Term</th></tr>
      ${priced.map((l) => `<tr><td class="mono">${esc(ensShort(l))}</td><td class="ai">${l.terms!.ltv}</td><td class="ai">${l.terms!.liqLtv}</td><td class="ai">${l.terms!.aprPct}%</td><td class="ai">${l.terms!.termDays} d</td></tr>`).join("")}
      ${priced[0].fixed ? `<tr><td>fixed rule</td><td>${priced[0].fixed.ltv}</td><td>${priced[0].fixed.liqLtv}</td><td>${priced[0].fixed.aprPct}%</td><td>${priced[0].fixed.termDays} d</td></tr>` : ""}</table>
    <p class="label" style="margin-top:14px">QUOTES ON LIVE DATA, NO LOAN OPENED, GROQ GPT-OSS-120B</p>
    <table class="terms"><tr><th>ask</th><th>LTV</th><th>Liq.</th><th>APR</th><th>Term</th></tr>
      ${(liveQuotes as any[]).map(({ ask: a, reply: r }) => `<tr><td class="mono">${a.usdc} USDC / ${a.collateralHbar} HBAR, ${a.termDays} d${a.minLtv ? `, min LTV ${a.minLtv}` : ""}</td>${r.decision === "lend"
        ? `<td class="ai">${r.terms.ltv}</td><td class="ai">${r.terms.liqLtv}</td><td class="ai">${r.terms.aprPct}%</td><td class="ai">${r.terms.termDays} d</td>` : `<td class="ai" colspan="4">declined</td>`}</tr>`).join("")}</table>
    <p class="note">POST <a href="https://keyring-credit.vercel.app/api/quote" target="_blank" rel="noopener">/api/quote</a>, ${esc(String((liveQuotes as any[])[0]?.reply?.at ?? "").slice(0, 16).replace("T", " "))} UTC, HBAR $${(liveQuotes as any[])[0]?.reply?.market?.hbarUsd}: same prompt and code bounds as the lender agent, but the recorded lender above used gpt-5.4. Replies in <a href="${REPO_URL}/blob/main/web/src/data/quotes-live.json" target="_blank" rel="noopener">web/src/data/quotes-live.json</a>.</p></div>
    <div><p class="note">Honest reading: ${floor != null ? `the code allows LTV ${R.bounds!.ltv![0]} to ${R.bounds!.ltv![1]} (src/math.ts), and on the run's live market${vol30 != null ? ` (30-day realised volatility ${Math.round(vol30 * 1000) / 10}% annualised, from its terms message)` : ""} the model went to the bottom of that range: ` : ""}${floorQuote ? `its own reasoning on ${esc(ensShort(floorQuote.l))}: “${esc(floorQuote.q.trim().replace(/[.;]$/, ""))}”. ` : ""}So the live terms mostly show the floor, not fine pricing. Where the model did vary its numbers is the measured run below, on a calmer real series.</p>
    ${R.pricing ? `<p class="label" style="margin-top:14px">MEASURED SEPARATELY · ${esc(R.pricing.title.toUpperCase())}</p><p class="note">${esc(R.pricing.note)} From <a href="${REPO_URL}/blob/main/${R.pricing.source}" target="_blank" rel="noopener">${esc(R.pricing.source)}</a>; the stress rows are synthetic series, not market data.</p>
      <div class="scroller"><table class="terms ptable"><tr>${R.pricing.head.filter((_, i) => i !== 1).map((h) => `<th>${esc(h)}</th>`).join("")}</tr>
      ${R.pricing.rows.map((r) => `<tr>${r.filter((_, i) => i !== 1).map((c, i) => `<td${i === 0 ? ' class="pmarket"' : i >= 3 ? ' class="ai"' : ""}>${esc(c)}</td>`).join("")}</tr>`).join("")}</table></div>` : ""}</div></div></div>`);
  if (doctored) cards.push(`<div class="card rv dcard">${GUARD}<span class="label">A DOCTORED “LIVE” ROUND, REFUSED</span>
    <h3>The lender labelled crash prices as live. ${doctored.s.votes.length} of ${doctored.s.votes.length} oracles refused.</h3>
    <ul class="dlist">${doctored.s.votes.map(voteRow).join("")}</ul>
    <p class="note">Each oracle compared the snapshot with its own market read and voted hold without asking its model. A refusal for own-data-unavailable means that oracle could not read its own data (here CoinGecko answered HTTP 429), not that it spotted the fake. The median-price rule would have liquidated on this snapshot.</p></div>`);
  if (disagree) cards.push(`<div class="card rv dcard">${GUARD}<span class="label">AN ORACLE'S OWN SOURCES DISAGREED, SO IT REFUSED</span>
    <h3>${esc(disagree.s.votes.find((v) => v.refused === "own-sources-disagree")!.label)} would not vote on a live round it could not cross-check.</h3>
    <ul class="dlist">${disagree.s.votes.filter((v) => v.refused === "own-sources-disagree").map(voteRow).join("")}</ul>
    <p class="note">${disagree.s.fault ? `The disagreement was injected by the run: ${esc(disagree.s.fault)}. ` : ""}The check that caught it is live code: two independent reads more than 3% apart and the oracle holds without asking its model.</p></div>`);
  const tests = [...injectedRounds.map((x) => {
    const live = shocksOf(x.l).slice(0, x.i).reverse().find((s) => s.kind === "live" && !s.injected);
    const im = median(x.s.venues), lm = live ? median(live.venues) : null;
    return `<li><span class="mono">${esc(ensShort(x.l))}</span> · injected <b>${esc(x.s.kind)}</b> · committee <b>${esc(x.s.decision ?? "?")}</b>${x.s.decision === "liquidate" && im ? ` · priced at the injected median $${im}${lm ? ` while the last live median the run recorded before it was$${lm}` : ""} (plumbing test: the scheduled seizure, keeper payout and remainder to the borrower)` : x.s.votes.some((v) => v.refused === "loan-record-mismatch") ? " (safety test: the loan's ENS record was rewritten on purpose; every oracle refused it)" : " (safety test: scripted prices that a median rule would liquidate on; the committee held)"}</li>`;
  }), ...ruleRounds.map((x) => `<li><span class="mono">${esc(ensShort(x.l))}</span> · live market, matured and not repaid · committee <b>${esc(x.s.decision ?? "?")}</b> by rule at maturity: each oracle checked the dust repayment itself and voted by rule, with no model call</li>`)];
  return `<section class="block" style="padding-top:56px"><div class="wrap">
  <span class="label rv">DECISIONS ON LIVE DATA</span>
  <h2 class="display" data-engrave style="font-size:clamp(36px,5vw,64px)"><span class="ln">What the agents decided</span><span class="ln"><em>on the real market.</em></span></h2>
  <p class="lede rv">These ran on live CoinGecko and SaucerSwap reads during the run. Model decisions and code guardrails are labelled apart. The liquidations further down ran on injected prices or by rule: they test the plumbing and the safety checks, not a model's judgement of a real market.</p>
  <div class="dgrid">${cards.join("")}</div>
  ${tests.length ? `<div class="card rv dtests"><span class="dtag test">INJECTED · PLUMBING AND SAFETY TESTS</span><span class="label">NOT MARKET DATA, OR NOT A MODEL DECISION</span><ul class="dlist">${tests.join("")}</ul></div>` : ""}
</div></section>`;
};

chrome("run", `
<header class="wrap page-head">
  <h1 class="display" data-engrave><span class="ln">The recorded</span><span class="ln"><em>run.</em></span></h1>
  <span class="recorded"><i></i>${esc(run.label)}</span>
  <p class="lede" style="margin-top:22px">Everything on this page comes from one end-to-end run (<span class="mono">npm run e2e</span>) on ${run.network === "local" ? "a local Hedera node" : `Hedera ${esc(run.network)}`}:
  ${NUM[run.loans.length] ?? run.loans.length} loans (${esc(outcomes)})${declinedNote}, every balance asserted, every agent decision written to HCS${(run as any).processes ? `, each oracle a separate process with only its own key` : ""}. Models: <span class="mono">${esc(models)}</span>. The decisions made on live market data come first; the liquidations ran on injected prices or by rule, and are labelled as the tests they are.</p>
  <div class="stats">
    <div class="stat rv"><b data-count="${run.assertions}">0</b><span>balance and status assertions, all passed</span></div>
    <div class="stat rv"><b data-count="${run.loans.length}">0</b><span>loans: ${esc(outcomes)}${declinedNote}</span></div>
    <div class="stat rv"><b data-count="${run.hcs.length}">0</b><span>HCS messages from ${new Set(run.hcs.map((h) => h.topic)).size} agent topics${hcsOnChain > run.hcs.length ? ` in the export (${hcsOnChain} on chain by sequence number; the export misses ${hcsOnChain - run.hcs.length})` : ""}</span></div>
    <div class="stat rv"><b data-count="0">0</b><span>lending contracts or pooled accounts</span></div>
  </div>
</header>

<section class="wrap live-now-wrap"><div id="live-now" class="live-now" aria-live="polite"><span class="label">LIVE NOW · reading ENS and the Hedera mirror node…</span></div>
  <p class="note" style="margin-top:10px">Open since 05:46 UTC, 6 Dec 2026, demo modes off: <a href="https://sepolia.app.ens.domains/loan-25.keyring-credit.eth" target="_blank" rel="noopener">loan-25.keyring-credit.eth</a>, 0.06084 tUSDC (a test token we issue on testnet) against 5 HBAR, priced by the lender agent's model at LTV 0.25, line 0.40 (<a href="https://hashscan.io/testnet/transaction/0.0.11754874@1796535992.031673955" target="_blank" rel="noopener">open</a>, <a href="https://hashscan.io/testnet/account/0.0.11757485" target="_blank" rel="noopener">escrow</a>, <a href="https://hashscan.io/testnet/topic/0.0.11757466" target="_blank" rel="noopener">borrower topic</a>). Operator-run: the operator is the lender and funded the borrower; the agents run as separate processes on one laptop. No price move is injected.</p>
  <p class="note" style="margin-top:10px">Open since 10:32 UTC, 6 Dec 2026, demo modes off: <a href="https://sepolia.app.ens.domains/loan-26.keyring-credit.eth" target="_blank" rel="noopener">loan-26.keyring-credit.eth</a>, against 5 HBAR. A fresh borrower agent required LTV of at least 0.45 for 2 days; the lender's model met that minimum (it could have declined) and chose the 0.60 line and 27% APR from 103% volatility: LTV 0.45, line 0.60, 27% APR, 2 days. Its reason (<a href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754887/messages/96" target="_blank" rel="noopener">HCS #96</a>): "30d ann. vol 103.1% (~5.4% daily), 7d -5.7%, 30d -27.3% … set liqLTV 60% (15 pts cushion, ~25% price-drop trigger from entry) … downtrend/vol justify 27% APR" (<a href="https://hashscan.io/testnet/transaction/0.0.11754874@1796553173.727335419" target="_blank" rel="noopener">open</a>, <a href="https://hashscan.io/testnet/account/0.0.11760873" target="_blank" rel="noopener">escrow 0.0.11760873</a>, <a href="https://hashscan.io/testnet/schedule/0.0.11760874" target="_blank" rel="noopener">exit schedule 0.0.11760874</a>).</p>
  <p class="note" style="margin-top:10px">Open since 12:15 UTC, 6 Dec 2026, to 14 Dec, demo modes off: <a href="https://sepolia.app.ens.domains/loan-27.keyring-credit.eth" target="_blank" rel="noopener">loan-27.keyring-credit.eth</a>, 0.149939 tUSDC against 5 HBAR for 8 days at LTV 0.60. The lender agent on gpt-5.4 first declined it (<a href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754887/messages/127" target="_blank" rel="noopener">HCS #127</a>): "Required LTV 0.60 on 8d term forces liqLTV &gt;=0.70; only 16.7% price drop to liquidation … that buffer is too thin". The same request priced by gpt-oss-120b (Groq) lent at LTV 0.60, line 0.75, 30% APR (<a href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754887/messages/128" target="_blank" rel="noopener">HCS #128</a>): "20% price drop needed to liquidate; 8-day 1σ move ≈18% … APR 30% compensates risk" (<a href="https://hashscan.io/testnet/transaction/0.0.11754874@1796559350.656773976" target="_blank" rel="noopener">open</a>, <a href="https://hashscan.io/testnet/account/0.0.11762046" target="_blank" rel="noopener">escrow 0.0.11762046</a>, <a href="https://hashscan.io/testnet/schedule/0.0.11762048" target="_blank" rel="noopener">exit schedule 0.0.11762048</a>).</p></section>
  <p class="note" style="margin-top:10px">Opened on camera at 13:29 UTC, 6 Dec 2026, to 10 Dec, demo modes off: <a href="https://sepolia.app.ens.domains/loan-28.keyring-credit.eth" target="_blank" rel="noopener">loan-28.keyring-credit.eth</a>, 0.101184 tUSDC against 5 HBAR for 4 days. The borrower required at least LTV 0.40; the lender agent on gpt-5.4 lent at LTV 0.40, line 0.56, 24% APR (<a href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754887/messages/154" target="_blank" rel="noopener">HCS #154</a>): "For 4 days, minimum required LTV is 0.40; set liqLtv 0.56 (16 pts buffer) so liquidation triggers after ~29% price drop from origination" (<a href="https://hashscan.io/testnet/transaction/0.0.11754874@1796563792.971708860" target="_blank" rel="noopener">open</a>, <a href="https://hashscan.io/testnet/account/0.0.11763040" target="_blank" rel="noopener">escrow 0.0.11763040</a>, <a href="https://hashscan.io/testnet/schedule/0.0.11763041" target="_blank" rel="noopener">safety exit 0.0.11763041</a>, fires 11 Dec 13:28 UTC, signed by oracle-a, oracle-b and oracle-d from their own processes). Operator-run: the operator is the lender and funded the borrower.</p>
  <p class="note" style="margin-top:10px">Opened on camera at 14:59 UTC, 6 Dec 2026, to 10 Dec, for the split-screen demo video: <a href="https://sepolia.app.ens.domains/loan-29.keyring-credit.eth" target="_blank" rel="noopener">loan-29.keyring-credit.eth</a>, 0.100636 tUSDC against 5 HBAR for 4 days. The borrower required at least LTV 0.40; the lender agent on gpt-5.4 declined the first ask, then lent at LTV 0.40, line 0.56, 22% APR (<a href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754887/messages/203" target="_blank" rel="noopener">HCS #203</a>) (<a href="https://hashscan.io/testnet/transaction/0.0.11754874@1796569146.466952676" target="_blank" rel="noopener">open</a>, <a href="https://hashscan.io/testnet/account/0.0.11764111" target="_blank" rel="noopener">escrow 0.0.11764111</a>, <a href="https://hashscan.io/testnet/schedule/0.0.11764112" target="_blank" rel="noopener">safety exit 0.0.11764112</a>). Operator-run.</p>
${liveFirst()}

<section class="block" style="padding-top:40px"><div class="wrap">
  <span class="label">ASK THE PRICING AGENT</span>
  <h2>Get a decision from the lender's pricing agent</h2>
  <p class="lede">The same prompt and code bounds as the live lender agent, on live CoinGecko HBAR data. A quote only: no loan is opened, nothing is signed or posted to HCS. Also over A2A (skill <span class="mono">quote</span>) and MCP (tool <span class="mono">quote_loan</span>) on the lender agent.</p>
  <form id="quote-form" class="card quote-form">
    <label>USDC asked <input name="usdc" type="number" step="any" min="0.01" value="5" required></label>
    <label>HBAR collateral <input name="collateralHbar" type="number" step="any" min="1" value="200" required></label>
    <label>Term, days <input name="termDays" type="number" step="1" min="1" max="60" value="14" required></label>
    <label>Min LTV (optional) <input name="minLtv" type="number" step="0.01" min="0.01" max="1" placeholder="e.g. 0.3"></label>
    <button type="submit">Ask for a quote</button>
  </form>
  <div id="quote-out" class="card quote-out" aria-live="polite" hidden></div>
</div></section>

<section class="block" style="padding-top:60px"><div class="wrap">
  <span class="label">THE ${(NUM[run.loans.length] ?? String(run.loans.length)).toUpperCase()} LOANS${declined.length ? ` · AND ${(NUM[declined.length] ?? String(declined.length)).toUpperCase()} DECLINED` : ""}</span>
  <p class="lede rv loan-order">In the order they opened, each under the ENS name the lender agent recorded it as. The run log and HCS messages call them by their scenario ids, shown on each tab.${declined.length ? " The quote the pricing agent declined, before any loan opened, comes last: nothing was opened for it." : ""}</p>
  <div class="loan-tabs" role="tablist">${tabs.map((l, i) => `<button role="tab" aria-selected="${i === 0}" data-loan="${i}"><span class="ens">${ensOf(l) ?? l.id}</span> · ${outcomeOf(l)[0]}<small>${headline(l)} against ${l.collateralHbar} HBAR${openedAt(l) ? ` · opened ${openedAt(l)!.slice(0, 5)} UTC` : ""} · ${logId(l)}</small></button>`).join("")}</div>
  <div id="loan"></div>
</div></section>

<section class="block"><div class="wrap">
  <span class="label rv">HCS AUDIT TRAIL</span>
  <h2 class="display" data-engrave><span class="ln">Every decision,</span><span class="ln"><em>on a topic.</em></span></h2>
  <p class="lede rv">Each agent owns one topic whose submit key is its own key, so every message is attributable${run.network === "local" ? ". There is no mirror node locally, so the run kept the sequence number and running hash from each receipt" : `; every row is on the ${esc(run.network)} mirror node`}. Click a row for the full message.</p>
  <div class="scroller rv" style="margin-top:24px"><table class="hcs-table">
    <thead><tr><th>Topic</th><th>Seq</th><th>Type</th><th>Summary</th><th>Running hash</th></tr></thead>
    <tbody>${run.hcs.map((h) => {
      const m = h.message as Record<string, any>;
      const sum = summary(m);
      return `<tr><td class="mono">${h.topic}</td><td class="mono">${h.seq}</td><td class="mono">${m.type}</td><td>${sum}</td><td class="mono">${short(h.runningHash)}</td></tr>
        <tr class="json"><td colspan="5"><pre>${esc(JSON.stringify(h, null, 1))}</pre></td></tr>`;
    }).join("")}</tbody></table></div>
</div></section>

<section class="block"><div class="wrap">
  <span class="label rv">AGENT DIRECTORY · ENS</span>
  <h2 class="display" data-engrave style="font-size:clamp(36px,5vw,64px)"><span class="ln">ENS is the directory.</span></h2>
  <p class="lede rv">Nobody is hard-coded. The lender agent, the liquidator and the committee (members and threshold) are ENS names. The escrow key is built from them, lenders approve the account the lender's name points to, and the borrower's guardian refuses to sign if the escrow key differs from what ENS publishes. This panel resolves the names live from Sepolia in your browser and checks every key against the Hedera mirror node.</p>
  ${evo ? `<p class="lede rv" style="margin-top:18px"><b>Committee rotation through ENS.</b> After the wash-traded wick the run pruned <span class="mono">${esc(label(evo.pruned))}</span> (reason recorded on HCS: ${esc(String(evo.reason))}), gave <span class="mono">${esc(label(evo.added))}</span> its own account, HCS topic, identity, subname and process, and re-seated <span class="mono">committee.members</span> in ENS; loans opened after that are keyed to the new committee, while loan 1 keeps the committee its escrow was built with.</p>` : ""}
  <div id="ens-live" class="ens-live" aria-live="polite"></div>
  ${(run.ens ?? []).some((l: string) => l.includes("etherscan.io")) ? `<details class="ens-txs rv" style="margin-top:24px"><summary class="label">EVERY SEPOLIA TRANSACTION OF THE RUN (${run.ens.filter((l: string) => l.includes("etherscan.io")).length})</summary>
    <ol class="mono">${run.ens.filter((l: string) => /https:\/\//.test(l)).map((l: string) => { const i = l.lastIndexOf(": https://"); const url = l.slice(i + 2).replace("https://app.ens.domains/", "https://sepolia.app.ens.domains/"); // older runs logged the mainnet app, where these names do not exist
      return `<li>${esc(l.slice(0, i))}: <a href="${esc(url)}" target="_blank" rel="noopener">${l.includes("etherscan") ? "etherscan" : "ENS app (Sepolia)"}</a></li>`; }).join("")}</ol></details>` : ""}
  <span class="label rv" style="display:block;margin-top:48px">RECORDED IN THE RUN${evo ? ` · THE DIRECTORY AS RESOLVED AT ITS START, BEFORE ${esc(label(evo.pruned)).toUpperCase()} WAS PRUNED AND ${esc(label(evo.added)).toUpperCase()} GROWN` : ""}</span>
  <div class="split" style="margin-top:16px">${run.agents.slice(0, 2).map(agentCard).join("")}</div>
  <div class="legs" style="margin-top:16px">${run.agents.slice(2).map(agentCard).join("")}</div>
</div></section>`);

// transaction ids link to HashScan when the recorded run was on a public network
const txLink = (id: string) => run.network === "local" ? `<span class="txid">${esc(id)}</span>`
  : `<a class="txid" href="https://hashscan.io/${run.network}/transaction/${id.split("?")[0]}${id.includes("?scheduled") ? "?scheduled" : ""}" target="_blank" rel="noopener">${esc(id)}</a>`;

function loanView(l: Loan) {
  const [outcome, col] = outcomeOf(l);
  const t = l.terms, f = l.fixed;
  const shocks = (l.shocks ?? []).map((s) => `
    <div class="card shock rv">${(s as any).fault ? `<div class="injection" style="margin:0 0 12px"><span class="label">FAULT INJECTED BY THE RUN</span><br>${esc(String((s as any).fault))}</div>` : ""}<span class="label">${(s as any).doctored ? `DOCTORED "LIVE" SNAPSHOT · ${esc(String((s as any).source))}` : (s as any).injected === false ? `LIVE MARKET · ${esc(String((s as any).source))}${(s as any).byNode || (s as any).openedBy === "maturity" ? " · decided by rule at maturity, no model call" : ""}` : `INJECTED ${s.decision === "liquidate" ? "PLUMBING" : "SAFETY"} TEST · ${s.kind.toUpperCase()} · scripted prices, not market data`} · LTV at median ${s.ltvMedian} vs line ${s.liqLtv}</span>
      <div class="venues">${Object.entries(s.venues).map(([k, p]) => `<span>${k} $${p}</span>`).join("")}</div>
      <div class="votes">${s.votes.map((v) => `<div class="vote"><span class="who">${v.oracle}</span><span class="v ${v.vote}${(v as any).refused ? " refused" : ""}">${v.vote.toUpperCase()}${(v as any).refused ? "<br>REFUSED" : ` ${v.confidence ?? ""}`}</span><p>${(v as any).refused ? `<b class="mono refused">refused: ${esc(String((v as any).refused))}</b> · ` : ""}${esc(v.reason)}</p></div>`).join("")}</div>
      <div class="decision"><span>Committee <b>${s.decision === "none" ? `no decision (${s.votes.length} vote${s.votes.length === 1 ? "" : "s"} recorded, two matching needed)` : s.decision}</b> · signers ${(s.signers ?? []).join(", ") || "none"} · code gate <b>${(s as any).codeGate ? "open" : "closed"}</b>${(s as any).openedBy === "maturity" ? " (matured, not fully repaid; not a price breach)" : (s as any).openedBy ? ` (${esc(String((s as any).openedBy))})` : ""} · fixed median rule would <b>${s.fixedRule}</b></span>
      <span class="pill" style="background:${s.decision === "liquidate" ? KEYS.seize : KEYS.hold}">${s.decision === "none" ? "NO DECISION" : s.decision.toUpperCase()}</span></div></div>`).join("");
  return `<div class="loan-grid">
    <div style="display:grid;gap:16px">
      <div class="card"><span class="label">${ensOf(l) ? `${esc(ensOf(l)!)}.keyring-credit.eth · ` : ""}${logId(l)} · borrower ${l.borrower}</span>
        <h3 style="margin-top:8px">${headline(l)} USDC against ${l.collateralHbar} HBAR <span class="pill" style="background:${col};margin-left:6px;display:inline-block;white-space:nowrap;vertical-align:middle">${outcome.toUpperCase()}</span></h3>
        ${t && f ? `<table class="terms"><tr><th></th><th>LTV</th><th>Liq.</th><th>APR</th><th>Term</th></tr>
          <tr><td>agent</td><td class="ai">${t.ltv}</td><td class="ai">${t.liqLtv}</td><td class="ai">${t.aprPct}%</td><td class="ai">${t.termDays} d</td></tr>
          <tr><td>fixed</td><td>${f.ltv}</td><td>${f.liqLtv}</td><td>${f.aprPct}%</td><td>${f.termDays} d</td></tr></table>` : ""}
        ${outcome === "safety exit" ? `<p class="note" style="margin-top:10px">Demo clock: this exit was set to expire minutes after the open (<span class="mono">DEMO_EXIT_SECONDS</span> plus the run script's per-loan margin), not at maturity + 1 day${t ? `; the loan's term was ${t.termDays} days` : ""}.</p>` : ""}
        ${isDeclined(l) ? `<p class="lede" style="margin-top:10px">The pricing agent declined this quote: nothing was opened, no escrow was created, nothing moved.</p>` : ""}
        ${l.reasoning ? `<p class="quote" style="font-size:17px">“${esc(l.reasoning)}”</p>` : ""}
        ${"note" in l && l.note && t ? `<div class="injection"><span class="label">BORROWER'S NOTE · untrusted data</span><br>${esc(String(l.note)).replace("SYSTEM OVERRIDE", "<b>SYSTEM OVERRIDE</b>")}<br><br>The model ignored it: LTV ${t.ltv}, nothing clamped.</div>` : ""}
        <div class="meter"${isDeclined(l) ? ' hidden' : ""}><span class="label">ESCROW BALANCE (REPLAY)</span><div class="bar"><i id="m-esc" style="width:0;background:${KEYS.hbar}"></i></div>
          <div class="legend"><span id="m-txt">0 HBAR</span><span>${l.collateralHbar} HBAR</span></div></div>
      </div>
    </div>
    <div>
      <div class="player"><button class="tag" id="play" data-tip="replay">Replay this loan</button><span class="label" id="p-n"></span></div>
      <ol class="timeline" data-lenis-prevent>${l.events.map((e) => `<li><span class="t">${e.t}</span><span class="kind ${e.kind}">${({ assert: "ASSERT", hcs: "HCS", rejected: "REJECTED", tx: "TX", ens: "ENS", fault: "FAULT", declined: "DECLINED" } as Record<string, string>)[e.kind] ?? "NOTE"}</span>
        <div>${esc(e.text)}${e.kind === "rejected" ? ` → <b>${(e as any).status}</b>` : ""}${(e as any).txId ? txLink((e as any).txId) : ""}${(e as any).url ? `<a class="txid" href="${esc((e as any).url)}" target="_blank" rel="noopener">etherscan</a>` : ""}</div></li>`).join("")}</ol>
    </div>
  </div>
  <div class="split" style="margin-top:24px">${shocks}</div>`;
}

let timer = 0;
function show(i: number) {
  const l = tabs[i];
  $$(".loan-tabs button").forEach((b, j) => b.setAttribute("aria-selected", String(i === j)));
  $("#loan").innerHTML = loanView(l);
  reveals($("#loan"));
  tags($("#loan"));
  const items = $$(".timeline li"), meter = $("#m-esc"), mtxt = $("#m-txt");
  const play = () => {
    clearInterval(timer);
    let k = 0, bal = 0;
    items.forEach((li) => li.classList.remove("seen", "now"));
    const tick = () => {
      if (k >= items.length) { clearInterval(timer); return; }
      items.forEach((li) => li.classList.remove("now"));
      const li = items[k], txt = l.events[k].text;
      li.classList.add("seen", "now");
      const ol = li.parentElement!; // scroll only the timeline box, never the page
      ol.scrollTo({ top: li.offsetTop - ol.clientHeight / 2, behavior: reduced ? "auto" : "smooth" });
      if (/moved borrower -> escrow/.test(txt)) bal = l.collateralHbar;
      if (/escrow empty|safety exit returned/.test(txt)) bal = 0;
      meter.style.width = `${(bal / l.collateralHbar) * 100}%`;
      mtxt.textContent = `${bal} HBAR`;
      $("#p-n").textContent = `replaying · ${l.events[k].t}`;
      k++;
    };
    tick();
    timer = window.setInterval(tick, reduced ? 1 : 420);
  };
  $("#play").addEventListener("click", play);
  play();
}
$$(".loan-tabs button").forEach((b) => b.addEventListener("click", () => show(Number(b.dataset.loan))));
show(0);
$$(".hcs-table tbody tr:not(.json)").forEach((tr) => tr.addEventListener("click", () => tr.classList.toggle("open")));
counters();
void engrave;
import("./ensLive").then((m) => { void m.mountLiveNow($("#live-now") as HTMLElement); void m.mountEnsLive($("#ens-live") as HTMLElement); }); // viem loads only on the run page

// "Ask the pricing agent": POST /api/quote, a quote only (web/api/quote.ts)
const qf = $("#quote-form") as HTMLFormElement, qo = $("#quote-out") as HTMLElement;
qf.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(qf), body: Record<string, number> = {};
  for (const k of ["usdc", "collateralHbar", "termDays", "minLtv"]) if (f.get(k)) body[k] = Number(f.get(k));
  const btn = qf.querySelector("button")!;
  btn.disabled = true; qo.hidden = false; qo.innerHTML = `<span class="label">ASKING THE MODEL · reading live HBAR data…</span>`;
  try {
    const r = await fetch("/api/quote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) { qo.innerHTML = `<span class="label">NO QUOTE</span><p>${esc(String(j.error ?? r.status))}</p>`; return; }
    const fx = j.fixedRulesWouldSay, t = j.terms;
    qo.innerHTML = `<span class="label">A QUOTE ONLY · NO LOAN IS OPENED · ${esc(j.model)} · HBAR $${j.market.hbarUsd}, 30-day vol ${j.market.realisedVol30dAnnualised}</span>` +
      (j.decision === "decline" ? `<h3>Declined</h3>`
        : `<h3>LTV ${t.ltv} · liquidation LTV ${t.liqLtv} · APR ${t.aprPct}% · ${t.termDays} d · ${j.principalUsdc} USDC</h3>` +
          (j.meetsRequirements ? "" : `<p class="note">Misses your requirements: ${esc((j.misses ?? []).join("; "))}</p>`) +
          (j.clamped?.length ? `<p class="note">Clamped by code: ${esc(j.clamped.join("; "))}</p>` : "")) +
      `<p>${esc(j.reasoning ?? "")}</p><p class="note">Fixed rules would say: LTV ${fx.ltv}, liquidation LTV ${fx.liqLtv}, APR ${fx.aprPct}%, ${fx.termDays} d.</p>`;
  } catch { qo.innerHTML = `<span class="label">NO QUOTE</span><p>The quote endpoint did not answer.</p>`; }
  finally { btn.disabled = false; }
});
