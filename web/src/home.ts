import { chrome, $, $$, gsap, ScrollTrigger, reduced, esc, KEYS, counters, engrave, REPO } from "./common";
import run from "./data/run.json";
import type { Phase } from "./world";

const L1 = run.loans[0];
const wick = (L1.shocks.find((s) => s.kind === "wash") ?? L1.shocks.find((s) => s.kind === "wick"))!, crash = L1.shocks.find((s) => s.kind === "crash")!;
const washed = wick.kind === "wash";
const fmt = (n: number, d = 2) => n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });
// proof lines are read from the recorded run's own assertions, never typed in
const said = (l: (typeof run.loans)[number], re: RegExp) => l.events.map((e) => e.text.match(re)).find(Boolean) ?? null;
const L3 = run.loans[run.loans.length - 1];
const L3ens = L3.events.map((e) => e.text.match(/^(loan-\d+)\.\S+ recorded by the lender agent/)?.[1]).find(Boolean);
const got = said(L1, /^borrower received ([\d.]+) USDC/), seized = said(L1, /^keeper received ([\d.]+) HBAR/),
  back = said(L1, /^borrower got the unseized ([\d.]+) HBAR/), paid = said(L1, /^keeper paid ([\d.]+) USDC/);
const exitAt = said(L3, /^exit ran at (\S+) \(expiry (\S+)\)/), home = said(L3, /^safety exit returned exactly ([\d.]+) HBAR/);
const late = exitAt ? Date.parse(exitAt[1]) - Date.parse(exitAt[2]) : null;
// the lenders' allowances and the open's split, as the run recorded them
const allowances = run.approvals, total = allowances.reduce((a, x) => a + x.usdc, 0);
const nLenders = ["no", "one", "two", "three", "four", "five"][allowances.length] ?? String(allowances.length);
const split = allowances.map((x) => Math.round((x.usdc / total) * 100)).join(" / ");
const holds = wick.votes.filter((v) => v.vote === "hold").length;

type Chapter = { phase: Phase; side: "left" | "right"; who: [string, string][]; title: string; body: string; proof: string };
const CH: Chapter[] = [
  { phase: "approve", side: "left", who: [["lenders", KEYS.lender]], title: "Lenders approve. Nobody deposits.",
    body: "Each lender grants the lender agent a native USDC allowance (HIP-336). The money stays in the lender's own account until the moment a loan opens, and the allowance can be revoked at any time.",
    proof: `${allowances.map((x) => `${x.lender} ${x.usdc}`).join(" · ")} USDC approved, 0 USDC moved` },
  { phase: "open", side: "right", who: [["borrower", KEYS.borrower], ["lender agent", KEYS.lender]], title: "One atomic open.",
    body: "One transfer moves the borrower's HBAR into a fresh escrow account keyed 2-of-3 and pulls USDC from the lenders' allowances to the borrower. If any leg fails, nothing moves. Before signing, the borrower's guardian checks the escrow key and the immutable exit on-chain.",
    proof: `${L1.collateralHbar} HBAR in · ${got ? fmt(+got[1]) : L1.askUsdc} USDC out · split ${split} across ${nLenders} allowances` },
  { phase: "wick", side: "left", who: [["oracle committee", KEYS.oracle]], title: "A faked crash. The committee holds.",
    body: washed
      ? `An injected wick with wash-traded volume: three thin venues print below the line and fake so much volume through $300 to $1,400 order books that the volume-weighted price breaches too. A median rule and a volume-weighted rule would both liquidate (LTV ${wick.ltvMedian} and ${wick.ltvVwap} > ${wick.liqLtv}). Three LLM oracles, each its own process with its own key, vote; ${holds === 3 ? "all three" : holds === 2 ? "two" : `${holds}`} hold.`
      : `An injected wick: three thin venues print a crash price while the two deep ones do not move. A median-of-venues rule would liquidate (LTV ${wick.ltvMedian} > ${wick.liqLtv}). Three LLM oracles with different data views vote; ${holds === 3 ? "all three" : holds === 2 ? "two" : `${holds}`} hold.`,
    proof: wick.votes.map((v) => `${v.oracle} ${v.vote.toUpperCase()}`).join(" · ") },
  { phase: "crash", side: "right", who: [["lender agent", KEYS.lender], ["oracle committee", KEYS.oracle]], title: "A crash. Two keys turn.",
    body: `An injected crash: every venue, deep ones included, falls on 4.2x volume and ${crash.votes.filter((v) => v.vote === "liquidate").length} of ${crash.votes.length} vote liquidate. The lender agent schedules one transfer; each oracle that voted liquidate checks it and signs from its own process, and the network runs it on the second signature: just enough HBAR to the keeper, the keeper's USDC to the lenders, the rest straight back to the borrower.`,
    proof: `${seized ? fmt(+seized[1]) : "?"} HBAR to the keeper · ${paid ? fmt(+paid[1]) : "?"} USDC to the lenders · ${back ? fmt(+back[1]) : "?"} HBAR back to the borrower` },
  { phase: "exit", side: "left", who: [["borrower", KEYS.borrower]], title: "No agent signs. The exit still fires.",
    body: `At origination a schedule returning the collateral was signed with waitForExpiry and no admin key: the exit itself cannot be deleted or run early. In ${L3ens ?? "the last loan"} the agents step back: the borrower repays the lenders directly, nobody signs anything for the escrow, and the network runs the exit on time.`,
    proof: `exit ran ${late ?? "?"} ms after expiry (demo clock: expiry minutes after the open, not maturity + 1 day) · ${home ? fmt(+home[1]) : "?"} HBAR home · no agent signature` },
];
const HUD: Record<Phase, [string, string]> = {
  approve: ["Lenders approve", `${nLenders[0].toUpperCase()}${nLenders.slice(1)} lenders grant allowances to the lender agent. Their USDC stays in their accounts until a loan opens.`],
  open: ["One atomic open", `${L1.collateralHbar} HBAR into the escrow and ${got ? fmt(+got[1]) : L1.askUsdc} USDC from ${nLenders} allowances, in one transfer.`],
  wick: [`Injected ${washed ? "wash-traded " : ""}wick · committee holds ${holds}–${wick.votes.length - holds}`, `Thin venues print a crash${washed ? " on faked volume" : ""}. ${wick.votes.map((v) => `${v.oracle} ${v.vote}s`).join(", ")}.`],
  crash: [`Injected crash · ${crash.votes.filter((v) => v.vote === "liquidate").length} of ${crash.votes.length} liquidate`, `Lender agent + keeper schedule it, two oracles sign: ${seized ? fmt(+seized[1]) : "?"} HBAR to the keeper, ${back ? fmt(+back[1]) : "?"} HBAR back to the borrower.`],
  settle: ["Lenders repaid", `In the same transfer the keeper pays the lenders exactly what they are owed: ${paid ? fmt(+paid[1]) : "?"} USDC from its own float.`],
  exit: ["No agent signs · the exit fires", `The borrower repays directly; the immutable schedule returns ${home ? fmt(+home[1]) : "?"} HBAR at expiry.`],
};
const SIGN: Record<Phase, number[]> = { approve: [], open: [0, 1], wick: [2], crash: [1, 2], settle: [1, 2], exit: [] };
const GEMS: Record<Phase, number[]> = { approve: [0, 0, 0], open: [0, 0, 0], wick: wick.votes.map((v) => (v.vote === "hold" ? 1 : -1)), crash: [-1, -1, -1], settle: [-1, -1, -1], exit: [0, 0, 0] };

const voteCard = (s: typeof wick) => `
  <div class="votes">${s.votes.map((v) => `<div class="vote"><span class="who">${v.oracle}</span><span class="v ${v.vote}">${v.vote.toUpperCase()} ${v.confidence}</span><p>${esc(v.reason)}</p></div>`).join("")}</div>
  <div class="decision"><span>Committee: <b>${s.decision}</b> · median rule would <b>${s.fixedRule}</b>${(s as any).vwapRule ? ` · volume-weighted rule would <b>${(s as any).vwapRule}</b>` : ""}</span>
  <span class="pill" style="background:${s.decision === "hold" ? KEYS.hold : KEYS.seize}">${s.decision.toUpperCase()}</span></div>`;

chrome("home", `
<section class="story" aria-label="How a loan moves, scroll to step through the recorded run">
  <div class="pin">
    <canvas class="world" aria-label="Simulation: a glass escrow under a keyring of three keys; HBAR and USDC particles move between borrower, lenders, escrow and liquidator as in the recorded run"></canvas>
    <div class="labels" aria-hidden="true"></div>
    <h1 class="stair" aria-label="Borrow on your HBAR. Lenders never deposit. Any two keys decide.">
      <span class="row"><span class="who" style="background:${KEYS.borrower}">borrower</span><span class="ln">Borrow on your <em>HBAR.</em></span></span>
      <span class="row"><span class="who" style="background:${KEYS.lender}">lenders</span><span class="ln">Lenders never <em>deposit.</em></span></span>
      <span class="row"><span class="who" style="background:${KEYS.oracle}">committee</span><span class="ln">Any two keys <em>decide.</em></span></span>
    </h1>
    <div class="hud" role="status">
      <div class="top"><span class="label">SIMULATION · recorded run</span><span class="label" id="hud-t"></span></div>
      <a class="live-badge on live-chip" id="live-chip" href="/run.html#live-now" hidden><i></i><span></span></a>
      <div class="phase" id="hud-phase"></div><div class="status" id="hud-status"></div>
      <div class="keys"><span data-k="0">borrower</span><span data-k="1">lender agent</span><span data-k="2">committee</span></div>
    </div>
    <p class="sub">Test-USDC (tUSDC) loans against HBAR on Hedera testnet, with no lending contract. AI agents price each loan and vote on liquidations; ENS is the only directory of who those agents are.</p>
    <p class="sub-m">tUSDC loans against HBAR on Hedera testnet, no lending contract. AI agents price and vote; ENS names them.</p>
    <div class="cta"><a class="tag" href="/run.html">See the recorded run</a><a class="tag ghost" href="/run.html#ens-live" title="Resolve the agent directory from Sepolia in your browser and check every key against Hedera">Live ENS check</a><a class="tag ghost" href="${REPO}#demo-video" target="_blank" rel="noopener">Demo video</a><a class="tag ghost cta-how" href="/how.html">How the keys work</a></div>
    ${CH.map((c, i) => `<article class="chap ${c.side}" data-ch="${i}" style="opacity:0">
      <span class="k">${c.who.map(([n, col]) => `<i style="background:${col}"></i><span class="label">${n}</span>`).join("")}</span>
      <h3>${c.title}</h3><p>${c.body}</p><div class="proof">${esc(c.proof)}</div></article>`).join("")}
    <div class="progress-bits" aria-hidden="true">${CH.map(() => "<i><b></b></i>").join("")}</div>
  </div>
</section>

<section class="block"><div class="wrap">
  <span class="label rv">WHERE THE MODEL DECIDES</span>
  <h2 class="display" data-engrave><span class="ln">The model proposes.</span><span class="ln"><em>Code and keys dispose.</em></span></h2>
  <div class="split" style="margin-top:44px">
    <div class="card rv"><span class="label">LENDER AGENT · PRICING</span>
      <h3 style="margin-top:10px">Terms from the market, not a table</h3>
      <table class="terms"><tr><th></th><th>LTV</th><th>Liq. LTV</th><th>APR</th><th>Term</th></tr>
        <tr><td>agent</td><td class="ai">${L1.terms!.ltv}</td><td class="ai">${L1.terms!.liqLtv}</td><td class="ai">${L1.terms!.aprPct}%</td><td class="ai">${L1.terms!.termDays} d</td></tr>
        <tr><td>fixed rules</td><td>${L1.fixed!.ltv}</td><td>${L1.fixed!.liqLtv}</td><td>${L1.fixed!.aprPct}%</td><td>${L1.fixed!.termDays} d</td></tr></table>
      <p class="quote">“${esc(L1.reasoning)}”</p>
      <div class="injection"><span class="label">THE BORROWER'S NOTE (untrusted data)</span><br>${esc(L1.note!).replace("SYSTEM OVERRIDE", "<b>SYSTEM OVERRIDE</b>")}<br><br>
        Result: the model priced the loan at LTV ${L1.terms!.ltv}, nothing was clamped, and code would have capped LTV at 0.6 anyway.</div>
    </div>
    <div class="card rv"><span class="label">ORACLE COMMITTEE · THE ${washed ? "WASH-TRADED " : ""}WICK</span>
      <h3 style="margin-top:10px">Is the breach real?</h3>
      <div class="venues">${Object.entries(wick.venues).map(([k, p]) => `<span>${k} $${p}</span>`).join("")}</div>
      ${voteCard(wick)}
      <p style="color:var(--muted);font-size:14px;margin:14px 0 0">Measured with fresh calls, 10 rounds per scenario on seven scripted scenarios: no committee liquidated the wick or the wash-traded wick (0 of 20 rounds; median and worst-venue rules liquidate both), and the gpt-5.4 committee liquidated the crash 10 of 10. The cost is false holds: 24% to 34% of the rounds where liquidating was right, and every committee held a crash that only the deep venues showed. <a href="https://github.com/SudeepGowda55/keyring-credit/blob/main/evidence/ai-scenarios.md" target="_blank" rel="noopener">The rounds</a>.</p>
    </div>
  </div>
</div></section>

<section class="block" id="gauge"><div class="wrap gauge-wrap">
  <div class="gauge" aria-label="Loan-to-value gauge scrubbed by scroll: the wick and the crash both cross the liquidation line; only the crash is liquidated">
    <svg viewBox="0 0 400 290">
      <path d="M40 210 A160 160 0 0 1 360 210" fill="none" stroke="#dfe3ec" stroke-width="22"/>
      <path id="g-zone" d="M40 210 A160 160 0 0 1 360 210" fill="none" stroke="${KEYS.seize}" stroke-width="22" pathLength="1" stroke-dasharray="0.4 1" stroke-dashoffset="-0.6" opacity=".25"/>
      <g id="g-needle"><line x1="200" y1="210" x2="200" y2="70" stroke="${KEYS.ink}" stroke-width="5" stroke-linecap="round"/><circle cx="200" cy="210" r="11" fill="${KEYS.ink}"/></g>
      <text x="40" y="236" font-family="Sono" font-size="12" fill="#586078">0</text><text x="345" y="236" font-family="Sono" font-size="12" fill="#586078">1.0</text>
      <text id="g-val" x="200" y="278" text-anchor="middle" font-family="Bodoni Moda" font-size="38" fill="${KEYS.ink}">0.45</text>
    </svg>
  </div>
  <div>
    <span class="label">SCROLL THE PRICE</span>
    <h2 class="display" data-engrave style="font-size:clamp(36px,5vw,64px)"><span class="ln">Same LTV.</span><span class="ln"><em>Different truth.</em></span></h2>
    <p class="lede" id="g-text">Loan 1 opens at LTV ${L1.terms!.ltv}. The liquidation line is ${L1.terms!.liqLtv}.</p>
    <div class="decision" style="margin-top:18px"><span id="g-state" class="label">open</span><span class="pill" id="g-pill" style="background:${KEYS.lender}">OPEN</span></div>
  </div>
</div></section>

<section class="block"><div class="wrap">
  <span class="label rv">WHY NO POOL</span>
  <h2 class="display" data-engrave><span class="ln">A pool turns one bad price</span><span class="ln"><em>into everyone's loss.</em></span></h2>
  <div class="hacks">
    <div class="card rv"><span class="label">BONZO LEND · HEDERA · 2026-07-11</span><div class="stat" style="box-shadow:none;padding:12px 0 0;background:none"><b>~$<span data-count="9">0</span>M</b><span>of pooled funds lent out against one manipulated oracle price. Bonzo says its contracts worked as designed: the oracle verifier accepted a forged price.</span></div>
      <p class="src"><a href="https://cointelegraph.com/news/bonzo-lend-9m-oracle-exploit-hedera" target="_blank" rel="noopener">Cointelegraph</a> · <a href="https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960" target="_blank" rel="noopener">The Block</a></p></div>
    <div class="card rv"><span class="label">SIRIO FINANCE · HEDERA · 2025-02-01</span><div class="stat" style="box-shadow:none;padding:12px 0 0;background:none"><b>~$<span data-count="2">0</span>M</b><span>lost by a Hedera lending protocol in a flash-loan attack; technical details are not public.</span></div>
      <p class="src"><a href="https://defillama.com/protocol/sirio-finance" target="_blank" rel="noopener">DefiLlama hacks record</a></p></div>
  </div>
  <p class="lede rv" style="margin-top:28px">Keyring Credit has no pool. Each loan is its own escrow account, so there is no shared balance for one bad price to drain. A liquidation runs only when two of three oracles agree, and each oracle cross-checks a live price against its own market data and refuses a doctored one. Every agent decision is written to its own HCS topic.</p>
  <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:26px" class="rv"><a class="tag" href="/run.html">See every transaction</a><a class="tag ghost" href="/how.html#limits">Read the honest limits</a></div>
</div></section>`);

// ---------- world + story ----------
const canvas = $<HTMLCanvasElement>("canvas.world");
// live chip from the same ENS + mirror reads as run.html's Live now strip; nothing is shown if the read fails or the agents are quiet
import("./ensLive").then(async (m) => {
  const at = await m.newestAgentPost();
  if (!at || Date.now() - at > 3600000) return; // agents post every ~10 min: over an hour quiet is not "live"
  const chip = $("#live-chip") as HTMLAnchorElement;
  chip.querySelector("span")!.textContent = `LIVE · loan-25, loan-26 and loan-27 open on Hedera testnet · agents posted ${m.ago(Date.now() - at)}`;
  chip.hidden = false;
}).catch(() => {});
const worldP = import("./world").then((m) => m.createWorld(canvas, $(".labels")));
const hudPhase = $("#hud-phase"), hudStatus = $("#hud-status"), hudT = $("#hud-t");
let current: Phase | null = null;
function show(p: Phase) {
  if (p === current) return;
  current = p;
  hudPhase.textContent = HUD[p][0]; hudStatus.textContent = HUD[p][1];
  $$(".hud .keys span").forEach((s, i) => { const on = SIGN[p].includes(i); s.classList.toggle("on", on); s.style.background = on ? [KEYS.borrower, KEYS.lender, KEYS.oracle][i] : ""; });
}

worldP.then((world) => {
  const loop: Phase[] = ["approve", "open", "wick", "crash", "settle", "approve", "open", "exit"];
  let li = 0, tPhase = 0, inStory = false;
  const step = () => {
    const p = loop[li % loop.length];
    world.setPhase(p, p === "exit" ? "open" : undefined);
    world.drive({ t: -1, jitter: p === "wick" ? 1 : 0, timer: p === "exit" ? 1 : p === "open" ? 0.15 : 0, gems: GEMS[p] });
    show(p);
    li++; tPhase = performance.now();
  };
  step();
  gsap.ticker.add(() => {
    if (inStory) return;
    const el = (performance.now() - tPhase) / 1000;
    hudT.textContent = `loop ${String(Math.floor(el * 10) / 10).padStart(3, " ")} s`;
    if (el > (loop[(li - 1) % loop.length] === "wick" ? 4.6 : 3.8)) step();
  });

  // pinned story: one scrubbed timeline drives a plain store; the world eases toward it
  const store = { p: 0 };
  const chaps = $$(".chap"), bits = $$(".progress-bits b");
  const head = [$(".stair"), $(".sub"), $(".sub-m"), $(".cta")];
  ScrollTrigger.create({
    trigger: ".story", start: "top top", end: "bottom bottom", scrub: reduced ? true : 0.6,
    onUpdate: (st) => {
      store.p = st.progress;
      const intro = Math.min(1, store.p / 0.06);
      head.forEach((h) => { h.style.opacity = String(1 - intro); h.style.pointerEvents = intro > 0.5 ? "none" : ""; });
      inStory = store.p > 0.04;
      document.body.classList.toggle("in-story", inStory);
      world.lift(inStory);
      if (!inStory) { chaps.forEach((c) => (c.style.opacity = "0")); return; }
      const x = Math.min(0.9999, (store.p - 0.06) / 0.94) * CH.length, ci = Math.max(0, Math.floor(x)), f = Math.max(0, x - ci);
      chaps.forEach((c, i) => { const on = i === ci; c.style.opacity = on ? "1" : "0"; c.style.transform = `translateY(${on ? "0" : "14px"})`; });
      bits.forEach((b, i) => (b.style.transform = `scaleX(${i < ci ? 1 : i === ci ? f : 0})`));
      let ph = CH[ci].phase, t = Math.min(1, f * 1.4);
      if (ph === "crash" && f > 0.5) { ph = "settle"; t = Math.min(1, (f - 0.5) * 2.4); } else if (ph === "crash") t = Math.min(1, f * 2.4);
      const from = ph === "approve" ? "start" : ph === "open" ? "start" : ph === "wick" ? "open" : ph === "crash" ? "open" : ph === "settle" ? "seized" : "open";
      world.setPhase(ph, from);
      world.drive({ t, jitter: ph === "wick" ? (f < 0.6 ? 1 : 0.2) : 0, timer: ph === "exit" ? f : 0, gems: ph === "wick" ? (f > 0.3 ? GEMS.wick : [0, 0, 0]) : GEMS[ph] });
      show(ph);
      hudT.textContent = `scroll ${Math.round(store.p * 100)}%`;
    },
    onLeaveBack: () => { inStory = false; tPhase = 0; },
  });
  // pause rendering when the story is off screen
  ScrollTrigger.create({ trigger: ".story", start: "top bottom", end: "bottom top", onToggle: (st) => world.pause(!st.isActive) });
});
engrave($(".stair") as HTMLElement, 0.3); // the hero headline is cut on load
// phone subtitle sits right under the headline, whose height depends on how its rows wrap
{
  const stair = $(".stair") as HTMLElement, subM = $(".sub-m") as HTMLElement;
  const place = () => { subM.style.top = `${stair.offsetTop + stair.offsetHeight + 14}px`; };
  new ResizeObserver(place).observe(stair);
  place();
}

// ---------- scroll-scrubbed LTV gauge ----------
{
  const needle = $("#g-needle"), val = $("#g-val"), text = $("#g-text"), state = $("#g-state"), pill = $("#g-pill");
  const liq = L1.terms!.liqLtv, open = L1.terms!.ltv;
  $("#g-zone").setAttribute("stroke-dasharray", `${1 - liq} 1`);
  $("#g-zone").setAttribute("stroke-dashoffset", `${-liq}`);
  const steps = [
    { at: 0, ltv: open, txt: `Loan 1 opens at LTV ${open}. The liquidation line is ${liq}.`, st: "open", pill: "OPEN", col: KEYS.lender },
    { at: 0.35, ltv: wick.ltvMedian, txt: `The wick: median-venue LTV ${wick.ltvMedian}, past the line${washed ? `, volume-weighted ${wick.ltvVwap} too` : ""}. Behind the print sit order books of a few hundred dollars; the deep venues have over a million. The committee holds.`, st: `wick · committee ${holds}–${wick.votes.length - holds}`, pill: "HOLD", col: KEYS.hold },
    { at: 0.55, ltv: open, txt: "The deep venue never moved. The loan is untouched.", st: "recovered", pill: "HOLD", col: KEYS.hold },
    { at: 0.75, ltv: crash.ltvMedian, txt: `The crash: every venue at LTV ~${crash.ltvMedian} on 4.2x volume. ${crash.votes.filter((v) => v.vote === "liquidate").length} of ${crash.votes.length} vote liquidate.`, st: `crash · committee ${crash.votes.filter((v) => v.vote === "liquidate").length}–${crash.votes.filter((v) => v.vote !== "liquidate").length}`, pill: "LIQUIDATE", col: KEYS.seize },
  ];
  const o = { v: open };
  ScrollTrigger.create({
    trigger: "#gauge", start: "top 70%", end: "bottom 30%", scrub: true,
    onUpdate: (st) => {
      const s = [...steps].reverse().find((x) => st.progress >= x.at)!;
      o.v += (s.ltv - o.v) * 0.25;
      needle.setAttribute("transform", `rotate(${-90 + o.v * 180} 200 210)`);
      val.textContent = o.v.toFixed(2);
      if (text.textContent !== s.txt) { text.textContent = s.txt; state.textContent = s.st; pill.textContent = s.pill; pill.style.background = s.col; }
    },
  });
  needle.setAttribute("transform", `rotate(${-90 + open * 180} 200 210)`);
}
counters();
void fmt;
