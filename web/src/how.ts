import { chrome, $, $$, gsap, ScrollTrigger, KEYS, reduced, REPO } from "./common";

// Who may sign. The committee is itself 2-of-3, and the escrow needs 2 of [borrower, lender agent, committee].
const PARTIES = [
  { id: "b", name: "borrower", col: KEYS.borrower }, { id: "l", name: "lender agent", col: KEYS.lender },
  { id: "o1", name: "venue-watcher", col: KEYS.oracle }, { id: "o2", name: "trend-reader", col: KEYS.oracle }, { id: "o3", name: "depth-auditor", col: KEYS.oracle },
];
function verdict(on: Set<string>) {
  const committee = ["o1", "o2", "o3"].filter((k) => on.has(k)).length >= 2;
  const top = [on.has("b"), on.has("l"), committee].filter(Boolean).length;
  const ok = top >= 2;
  let what = "";
  if (!ok) what = on.size === 0 ? "Pick signers. Any two of the three top-level keys open the escrow." :
    `The network refuses: <b>INVALID_SIGNATURE</b>. ${on.has("l") && !committee && ["o1", "o2", "o3"].some((k) => on.has(k)) ? "Recorded in the run: lender agent + one oracle could not liquidate." : "One party alone can neither drain nor re-key the escrow (proved in the spike)."}`;
  else if (on.has("b") && on.has("l") && !committee) what = "Opens. This is <b>repay</b>: borrower + lender agent send USDC to lenders and the whole collateral home, in one transfer.";
  else if (on.has("l") && committee && !on.has("b")) what = "Opens. This is <b>liquidation</b>: lender agent + two agreeing oracles. In the run all three oracles voted liquidate on the crash.";
  else if (on.has("b") && committee && !on.has("l")) what = "Opens. Borrower + committee could also bypass the lender agent. Honest: any two parties together can do anything, including re-keying the escrow, which kills the exit.";
  else what = "Opens, with more signatures than needed.";
  return { ok, committee, top, what };
}

chrome("how", `
<header class="wrap page-head">
  <h1 class="display" data-engrave><span class="ln">Two keys</span><span class="ln"><em>of three.</em></span></h1>
  <p class="lede" style="margin-top:22px">No lending contract, no pool. A loan is one Hedera account with a threshold key, three atomic transfers, one immutable schedule, and agents that are only allowed to propose.</p>
</header>

<section class="block" style="padding-top:40px"><div class="wrap keytree">
  <div class="card" aria-label="The escrow key: a 2-of-3 key list of borrower, lender agent and an oracle committee that is itself 2-of-3">
    <svg viewBox="0 0 560 330" id="tree">
      <defs><filter id="glow"><feGaussianBlur stdDeviation="3"/></filter></defs>
      <rect x="170" y="14" width="180" height="56" rx="12" fill="${KEYS.ink}"/>
      <text x="260" y="40" text-anchor="middle" fill="#fff" font-family="Sono" font-size="13">escrow key · 2 of 3</text>
      <text x="260" y="58" text-anchor="middle" fill="#8b93aa" font-family="Sono" font-size="11" id="t-top">0 of 2</text>
      <path id="e-b" d="M220 70 C200 110 100 110 90 150" fill="none" stroke="#cfd5e1" stroke-width="3"/>
      <path id="e-l" d="M260 70 L260 150" fill="none" stroke="#cfd5e1" stroke-width="3"/>
      <path id="e-c" d="M300 70 C320 110 420 110 430 150" fill="none" stroke="#cfd5e1" stroke-width="3"/>
      <g class="k" data-k="b" data-key><rect x="30" y="150" width="120" height="46" rx="10" fill="#fff" stroke="${KEYS.borrower}" stroke-width="2"/><text x="90" y="178" text-anchor="middle" font-family="Sono" font-size="13">borrower</text></g>
      <g class="k" data-k="l" data-key><rect x="200" y="150" width="120" height="46" rx="10" fill="#fff" stroke="${KEYS.lender}" stroke-width="2"/><text x="260" y="178" text-anchor="middle" font-family="Sono" font-size="13">lender agent</text></g>
      <rect x="360" y="150" width="140" height="46" rx="10" fill="#fff" stroke="${KEYS.oracle}" stroke-width="2" id="c-box"/><text x="430" y="172" text-anchor="middle" font-family="Sono" font-size="13">committee</text>
      <text x="430" y="188" text-anchor="middle" font-family="Sono" font-size="11" fill="#586078" id="t-c">2 of 3 · 0</text>
      ${["o1", "o2", "o3"].map((o, i) => `<path id="e-${o}" d="M430 196 L${290 + i * 100} 250" fill="none" stroke="#cfd5e1" stroke-width="2"/>
        <g class="k" data-k="${o}" data-key><rect x="${242 + i * 100}" y="250" width="96" height="40" rx="9" fill="#fff" stroke="${KEYS.oracle}" stroke-width="1.5"/>
        <text x="${290 + i * 100}" y="275" text-anchor="middle" font-family="Sono" font-size="10.5">${PARTIES[2 + i].name}</text></g>`).join("")}
    </svg>
  </div>
  <div>
    <span class="label">TRY THE KEY</span>
    <h2 class="display" style="font-size:clamp(36px,4.6vw,60px)">Who can open<br><em>the escrow?</em></h2>
    <div class="toggles">${PARTIES.map((p) => `<button data-k="${p.id}" data-col="${p.col}" data-tip="sign">${p.name}</button>`).join("")}</div>
    <div class="verdict" id="verdict" aria-live="polite"></div>
    <p style="color:var(--muted);font-size:14px">The same threshold logic the network enforces: <span class="mono">KeyList([borrower, lender, KeyList(oracles, 2)], 2)</span>.</p>
  </div>
</div></section>

<section class="block"><div class="wrap">
  <span class="label rv">THE SAFETY EXIT</span>
  <h2 class="display" data-engrave><span class="ln">Signed at birth.</span><span class="ln"><em>Runs only at expiry.</em></span></h2>
  <p class="lede rv">Before any money moves, a scheduled transfer returning the collateral to the borrower is created and fully signed by the lender agent and at least two oracles (all three in the recorded run). The exit itself cannot run early or be deleted (the lender agent and the committee together could still move the escrow's HBAR before it, which is how liquidation works), and if the escrow was emptied by repayment or liquidation it fails harmlessly.</p>
  <ol class="exit-steps">${[["open", "exit schedule signed"], ["maturity", "rule: unpaid = liquidatable"], ["+1 day grace", "a default is liquidated first"], ["exit fires", "collateral home"]].map(([a, b]) => `<li class="rv"><b>${a}</b><span>${b}</span></li>`).join("")}</ol>
  <svg class="exit-svg" viewBox="0 0 1000 164" style="width:100%;margin-top:30px" aria-label="Timeline: open, maturity, one day grace, exit fires">
    <line x1="40" y1="80" x2="960" y2="80" stroke="#dfe3ec" stroke-width="10" stroke-linecap="round"/>
    <line id="tl" x1="40" y1="80" x2="960" y2="80" stroke="${KEYS.borrower}" stroke-width="10" stroke-linecap="round" pathLength="1" stroke-dasharray="1 1" stroke-dashoffset="1"/>
    ${[[40, "open", "exit schedule signed"], [560, "maturity", "rule: unpaid = liquidatable"], [760, "+1 day grace", "a default is liquidated first"], [960, "exit fires", "collateral home"]].map(([x, a, b]) =>
      `<circle cx="${x}" cy="80" r="11" fill="#fff" stroke="${KEYS.ink}" stroke-width="3"/><text x="${x}" y="42" text-anchor="${x === 960 ? "end" : x === 40 ? "start" : "middle"}" font-family="Rethink Sans" font-weight="600" font-size="17">${a}</text>
      <text x="${x}" y="${x === 760 ? 148 : 122}" text-anchor="${x === 960 ? "end" : x === 40 ? "start" : "middle"}" font-family="Sono" font-size="12" fill="#586078">${b}</text>`).join("")}
  </svg>
  <div class="props">
    <div class="rv"><b>waitForExpiry = true</b><span>Pending until expiry even though every signature is present.</span></div>
    <div class="rv"><b>no admin key</b><span>ScheduleDelete returns SCHEDULE_IS_IMMUTABLE even when every party signs (<a href="${REPO}/blob/main/evidence/spike-schedule-immutable.md" target="_blank" rel="noopener">testnet probe</a>).</span></div>
    <div class="rv"><b>payer = the escrow</b><span>Fires with nobody online. Leaves a 0.05 HBAR reserve for its own fee.</span></div>
    <div class="rv"><b>amount fixed at creation</b><span>Collateral minus the reserve; liquidation returns the remainder in the same transfer, so nothing is stranded.</span></div>
    <div class="rv"><b>≤ 62 days</b><span>A schedule cannot be further out, so a term is at most 60 days plus one day of grace.</span></div>
    <div class="rv"><b>recorded</b><span>On Hedera testnet a probe's exit ran 89 ms after its expiry with no agent online and no other traffic.</span></div>
  </div>
</div></section>

<section class="block"><div class="wrap">
  <span class="label rv">THREE ATOMIC TRANSFERS</span>
  <h2 class="display" data-engrave><span class="ln">Every leg, or</span><span class="ln"><em>nothing at all.</em></span></h2>
  <div class="legs" style="margin-top:30px">
    <div class="card rv"><span class="label">OPEN · paid by the lender agent</span><h3>One atomic transfer</h3><ul>
      <li>borrower HBAR → escrow</li><li>each lender's USDC → borrower via <span class="mono">addApprovedTokenTransfer</span></li><li>the spender must be the payer, or the network refuses</li></ul></div>
    <div class="card rv"><span class="label">REPAY · borrower + lender agent</span><h3>One atomic transfer</h3><ul>
      <li>borrower USDC → lenders pro-rata, principal + interest</li><li>whole escrow balance → borrower</li></ul></div>
    <div class="card rv"><span class="label">LIQUIDATE · lender agent + committee + keeper</span><h3>One atomic transfer</h3><ul>
      <li>debt + 3% buffer of HBAR at the highest signer's own price → keeper</li><li>keeper's own USDC → each lender, exactly what is owed</li><li>the rest of the HBAR → borrower, same transfer</li></ul></div>
  </div>
</div></section>

<section class="block" id="limits"><div class="wrap">
  <span class="label rv">HONEST LIMITS</span>
  <h2 class="display" data-engrave><span class="ln">What this does</span><span class="ln"><em>not promise.</em></span></h2>
  <div class="limits" style="margin-top:30px">
    ${[
      ["Two parties together can do anything", "Lender agent + committee could drain or re-key the escrow before maturity (re-keying kills the exit). The claim is no single agent and no shared contract, not trustless. The ENS parent's owner is trusted to seat an independent committee: escrows opened after a committee change are keyed to whatever ENS then names. A committee guard refuses a threshold below 2, a member listed twice, and a committee key equal to the lender agent's, the liquidator's or the borrower's (unit-tested; runs in the next testnet run); it cannot tell whether fresh keys belong to independent operators."],
      ["Dust sent to an escrow (found in review)", "Anyone can send HBAR to an escrow, and each oracle used to require the liquidation to take exactly the balance it read itself, so 1 tinybar sent after the schedule was created blocked it. Fixed in code, and ran on testnet on 6 Dec 2026 (e2e-testnet-2: 1 tinybar landed in loan 4's escrow after <a href=\"https://hashscan.io/testnet/schedule/0.0.11762678\" target=\"_blank\" rel=\"noopener\">schedule 0.0.11762678</a> was created, and it still ran): each oracle checks the schedule against the escrow's balance when the schedule was created, read from the mirror node, and the lender agent reschedules a stale schedule at once."],
      ["No committee model vote on live data has moved money", "Every committee answer from a model on real prices was hold; the seizure that ran on model votes was priced at an injected crash, and the live default was liquidated by rule, without a model call. The live model decisions that did move money are the pricing agent's terms at each open and the 08:09 UTC loan-25 top-up: the lender's model asked for 0.1 HBAR and the borrower's model agreed and paid it into the escrow (<a href=\"https://hashscan.io/testnet/transaction/0.0.11754874@1796544552.649658084\" target=\"_blank\" rel=\"noopener\">request</a>, <a href=\"https://hashscan.io/testnet/transaction/0.0.11757465@1796544630.057645891\" target=\"_blank\" rel=\"noopener\">reply</a>, <a href=\"https://hashscan.io/testnet/transaction/0.0.11757465@1796544627.930352611\" target=\"_blank\" rel=\"noopener\">transfer</a>)."],
      ["Default liquidation has run once", "A loan past maturity whose lenders the ledger shows not fully repaid is liquidated before its exit: the lender node opens a live round, each oracle checks maturity and non-payment itself and votes liquidate by rule (no model call), and the seizure is priced at the highest signer's own live price. In the recorded run loan 4 (loan-23.keyring-credit.eth) got only a 0.01 USDC dust repayment and this happened once, on a demo clock (maturity 240 s after the open): <a href=\"https://hashscan.io/testnet/schedule/0.0.11755195\" target=\"_blank\" rel=\"noopener\">the liquidation</a> paid the lenders only the unpaid 0.093498 USDC. A repayment counts only for the loan it names (memo <code>keyring-credit repay &lt;escrow&gt;</code>, or the atomic repay): the same run ignored 0.02 USDC tagged to another loan. Since that run, each oracle requires every lender's leg to be exactly its unpaid rest when the schedule was created, so the repaid part is never paid twice (ran on testnet on 6 Dec 2026, e2e-testnet-2: loan 4 got a 0.01 USDC dust repayment and <a href=\"https://hashscan.io/testnet/schedule/0.0.11762678\" target=\"_blank\" rel=\"noopener\">its liquidation</a> paid only the unpaid 0.14347 USDC), and an untagged payment also counts when the borrower has no other open loan with these lenders (unit-tested; the testnet run sends only tagged payments). An oracle that cannot read the borrower's ledger refuses every liquidation (fail closed): while the agents are down, or the ledger cannot be read, the exit returns the collateral and the lenders are not repaid."],
      ["The scenarios are scripted", "The wash-traded wick is built so that median, volume-weighted and worst-venue rules all fail; a rule written for exactly this case (weight venues by order-book depth) would pass it. The prompt frames the question as whether the collateral could really be sold near this price and names no formula; the regrown committee's depth-auditor is depth-briefed. Measured over seven scenarios, n = 10: no false liquidation in 20 hold-right rounds, but 24% to 34% false holds."],
      ["Injected shocks run in demo mode", "An oracle process accepts the wash-traded wick or the crash only when it was started in an explicit demo mode, and labels its vote; without it, it refuses them. In both modes each oracle checks a snapshot labelled live against its own market data and refuses one whose median is more than 3% off. Its own data is its own CoinGecko fetch (the same provider the lender agent uses), used only if the SaucerSwap V1 HBAR/USDC pool, read on chain, agrees within 3%: two public sources, not a private feed. In the recorded testnet run all three oracles refused the lender agent's doctored \"live\" round: two found it 50.5% off their own read, with SaucerSwap agreeing (<a href=\"https://hashscan.io/testnet/transaction/0.0.11754875@1796522154.134354167\" target=\"_blank\" rel=\"noopener\">oracle-a's refusal</a>), and one, whose CoinGecko read was rate-limited, refused because it could not check; the injected crash they accepted in demo mode still set loan 1's seizure price."],
      ["One operator sets the demo up", "The run creates every agent account and starts each oracle as its own process holding only its own key. The lender agent and the keeper also run as one long-running process of their own (src/agents/lender-node.ts): in the recorded run it took over the defaulted loan 4 (loan-23) by itself, <a href=\"https://hashscan.io/testnet/transaction/0.0.11754874@1796523161.797574595\" target=\"_blank\" rel=\"noopener\">opening the round</a> and asking for the liquidation; loans 1 to 3 and the fault loan were steps of the run script. The script keeps the keys to sweep the test HBAR back and to stage the identity-hijack test; in production each oracle would be a different operator."],
      ["Origination price has one source", "The lender agent prices a loan from one CoinGecko series of daily closes. The committee does not vote on that price; only bounds clamp the terms."],
      ["The lender agent's key can spend lenders' approved tUSDC", "Allowances name its account as spender, so whoever holds the lender-agent key can draw every lender's remaining allowance (each bounded, each revocable). It cannot move collateral alone."],
      ["A ledger flood can block liquidation", "A borrower who sends about 2,000 cheap transactions from its own account (roughly $0.20 in fees) stops the oracles reading its repayment history, so they refuse every liquidation. At the exit the borrower gets the collateral back and keeps the principal. Not fixed."],
      ["Term ≤ 60 days, fixed interest", "Schedules cap at ~62 days and Hedera transactions live 180 s, so nothing can be pre-signed and held. Interest is fixed for the term."],
      ["The keeper needs a USDC float", "Liquidation pays the lenders from the keeper's own USDC in the same transfer that hands it the HBAR. If its float cannot cover the debt, no liquidation is attempted. Selling the HBAR is the keeper's own risk; no DEX route is built."],
      ["Test token, Sepolia ENS", "Shocks are scaled to the loan; the USDC is tUSDC, an HTS token we issue on testnet. The directory lives on ENSv2 on Sepolia, not mainnet Ethereum. Staking rewards reaching the borrower are untested."],
    ].map(([h, p]) => `<div class="card rv"><h3>${h}</h3><p>${p}</p></div>`).join("")}
  </div>
</div></section>

<section class="block"><div class="wrap">
  <span class="label rv">RUN IT YOURSELF</span>
  <pre class="cmd rv"><span class="c"># a local Hedera node on 127.0.0.1:50211, Node 22</span>
npm install
npm test                 <span class="c"># term bounds, vote tally, pro-rata, liquidation, settlement</span>
OPENAI_API_KEY=... ENS_PK=0x... npm run e2e <span class="c"># live model calls; ~10 minutes</span>
<span class="c"># LLM_OFFLINE=1 replays committed answers, but those predate the 6 Dec prompt change: oracle votes miss the cache until a new run is committed</span></pre>
</div></section>`);

const on = new Set<string>();
function paint() {
  const v = verdict(on);
  $$(".toggles button").forEach((b) => { const sel = on.has(b.dataset.k!); b.classList.toggle("on", sel); b.style.background = sel ? b.dataset.col! : ""; });
  $$("#tree .k").forEach((g) => { const sel = on.has(g.dataset.k!); (g.querySelector("rect") as SVGRectElement).setAttribute("fill", sel ? PARTIES.find((p) => p.id === g.dataset.k)!.col : "#fff");
    (g.querySelector("text") as SVGTextElement).setAttribute("fill", sel ? "#fff" : KEYS.ink); });
  const edge = (id: string, lit: boolean, col: string) => { const e = $(`#e-${id}`); e.setAttribute("stroke", lit ? col : "#cfd5e1"); };
  edge("b", on.has("b"), KEYS.borrower); edge("l", on.has("l"), KEYS.lender); edge("c", v.committee, KEYS.oracle);
  ["o1", "o2", "o3"].forEach((o) => edge(o, on.has(o), KEYS.oracle));
  $("#c-box").setAttribute("fill", v.committee ? "#efe6ff" : "#fff");
  $("#t-c").textContent = `2 of 3 · ${["o1", "o2", "o3"].filter((k) => on.has(k)).length}`;
  $("#t-top").textContent = `${v.top} of 2`;
  const el = $("#verdict");
  el.className = `verdict ${on.size ? (v.ok ? "open" : "shut") : ""}`;
  el.innerHTML = v.what;
  if (!reduced && on.size) gsap.fromTo(el, { scale: 0.98 }, { scale: 1, duration: 0.4, ease: "back.out(3)" });
}
const toggle = (k: string) => { on.has(k) ? on.delete(k) : on.add(k); paint(); };
$$(".toggles button").forEach((b) => b.addEventListener("click", () => toggle(b.dataset.k!)));
$$("#tree .k").forEach((g) => g.addEventListener("click", () => toggle(g.dataset.k!)));
paint();
gsap.to("#tl", { strokeDashoffset: 0, ease: "none", scrollTrigger: { trigger: "#tl", start: "top 85%", end: "top 35%", scrub: true } });
void ScrollTrigger;
