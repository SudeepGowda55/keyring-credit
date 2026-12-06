import { chrome, $, $$, esc, KEYS, counters, reveals, engrave, reduced, tags } from "./common";
import run from "./data/run.json";

type Loan = (typeof run.loans)[number];
const OUTCOME: Record<string, [string, string]> = { "loan-1": ["liquidated", KEYS.seize], "loan-2": ["repaid", KEYS.hold], "loan-3": ["safety exit", KEYS.borrower],
  "loan-4": ["default liquidated", KEYS.seize], // loan 4: repaid only with dust, liquidated at maturity by the lender node's own round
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

chrome("run", `
<header class="wrap page-head">
  <h1 class="display" data-engrave><span class="ln">The recorded</span><span class="ln"><em>run.</em></span></h1>
  <span class="recorded"><i></i>${esc(run.label)}</span>
  <p class="lede" style="margin-top:22px">Everything on this page comes from one end-to-end run (<span class="mono">npm run e2e</span>) on ${run.network === "local" ? "a local Hedera node" : `Hedera ${esc(run.network)}`}:
  ${NUM[run.loans.length] ?? run.loans.length} loans (${esc(outcomes)})${declinedNote}, every balance asserted, every agent decision written to HCS${(run as any).processes ? `, each oracle a separate process with only its own key` : ""}. Models: <span class="mono">${esc(models)}</span>.</p>
  <div class="stats">
    <div class="stat rv"><b data-count="${run.assertions}">0</b><span>balance and status assertions, all passed</span></div>
    <div class="stat rv"><b data-count="${run.loans.length}">0</b><span>loans: ${esc(outcomes)}${declinedNote}</span></div>
    <div class="stat rv"><b data-count="${run.hcs.length}">0</b><span>HCS messages from ${new Set(run.hcs.map((h) => h.topic)).size} agent topics</span></div>
    <div class="stat rv"><b data-count="0">0</b><span>lending contracts or pooled accounts</span></div>
  </div>
</header>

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
    <div class="card shock rv">${(s as any).fault ? `<div class="injection" style="margin:0 0 12px"><span class="label">FAULT INJECTED BY THE RUN</span><br>${esc(String((s as any).fault))}</div>` : ""}<span class="label">${(s as any).doctored ? `DOCTORED "LIVE" SNAPSHOT · ${esc(String((s as any).source))}` : (s as any).injected === false ? `LIVE MARKET · ${esc(String((s as any).source))}` : `INJECTED SHOCK · ${s.kind.toUpperCase()} · scripted scenario`} · LTV at median ${s.ltvMedian} vs line ${s.liqLtv}</span>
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
import("./ensLive").then((m) => m.mountEnsLive($("#ens-live") as HTMLElement)); // viem loads only on the run page
