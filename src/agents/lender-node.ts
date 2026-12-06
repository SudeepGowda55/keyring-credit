// The lender agent and liquidation keeper as one long-running process (the oracles are src/agents/oracle-node.ts).
// scripts/watch.ts starts it with a clean env: the lender agent's own account and key as the client operator, the keeper's
// account and key (KEEPER_ID, KEEPER_KEY), NO_DOTENV=1. It refuses to start if ENS does not publish exactly those keys for
// lender.<parent> and liquidator.<parent>, or if it can see any other signing key.
// What it does, on its own, until stopped:
//   - reads its loans from ENS (loan-N.<parent> records whose hcs.topic is its own topic) and, for each, the HCS "open"
//     message they point at (which committee's keys the escrow was built from, and its threshold); it then binds the loan exactly
//     as the oracles do (src/checks.ts bindLoan: ENS = open message = the open transaction on the ledger) and acts only on the
//     numbers the oracles will believe;
//   - every LENDER_POLL_SECONDS reads the watch votes the loan's oracles post to their own topics. When the loan's threshold
//     of members' latest watch votes say liquidate, it opens a normal live round (watch votes trigger a round; only the
//     round's own votes can authorise a signature);
//   - every LENDER_EVAL_MINUTES prices every open loan from its own live market read and opens a live round when the median
//     LTV is within LENDER_MARGIN of the liquidation line, or when the loan is past maturity and the mirror node shows the
//     lenders not paid in full (the maturity-default round, src/checks.ts maturityVote; only payments tagged to the loan's escrow
//     count, plus untagged ones when it is the borrower's only open loan with these lenders; a partial repayment is no defence: each lender's unpaid rest is liquidated; a loan is evaluated within one poll of maturing,
//     and no round opens when its exit is due within LENDER_EXIT_LEAD_SECONDS, 600 by default: the exit then returns the collateral);
//   - if a round votes liquidate and the code gate agrees, schedules the keeper liquidation and asks the voters to co-sign it;
//   - logs every decision, including "nothing to do", to its own HCS topic (type "decision");
//   - collateral top-ups (./topup.ts), no breach needed: at each evaluation it computes live risk (drift of the LTV above the
//     agreed terms.ltv, the price fall left to the line, realised vol from the snapshot's hourly prices and 30 days of closes). Once
//     code's threshold is crossed (LENDER_TOPUP_DRIFT, LENDER_TOPUP_SIGMAS) its MODEL decides whether to ask the borrower for more
//     HBAR, how much (code caps it) and why, and posts a "topup-request" on its topic. The borrower's own agent
//     (./borrower-node.ts) answers on its own topic and, if it agrees, sends HBAR to the escrow. The node then finds the transfer on
//     the mirror node and records it ("topup-recorded": tx, amount, LTV before and after), or records a refusal or the expiry.
//     The new LTV goes to HCS only: the loan's ENS records are final once written (the lender agent's text role is revoked).
//     Needs the LLM key of this process's provider (scripts/watch.ts passes it); LENDER_TOPUP=0 turns it off.
// LENDER_ONCE=1: one evaluation, then exit (the smoke test). All decision logic is in ./lender-policy.ts (unit-tested).
import { AccountId, PrivateKey, PublicKey, TokenId, TopicId } from "@hashgraph/sdk";
import { hbarOf, log, mirror, mirrorBase, network, operator, sleep, tokenOf, type Party } from "../hedera.ts";
import { ensParent, ensPublic, resolveDirectory, UNIVERSAL_RESOLVER, type Directory } from "../ens.ts";
import { publish } from "../hcs.ts";
import { lastSeq, readTopic } from "../bus.ts";
import { isSecretEnv, OWN_KEY_ENV, type Member } from "../coordinator.ts";
import { EXIT_FEE_RESERVE, loanRepayment, openTxFacts, scheduleSignatures } from "../protocol.ts";
import { bindLoan, earlyMaturityProblem, soleOpenLoan, type BoundLoan } from "../checks.ts";
import { liveSnapshot, marketInputs, median, type Snapshot } from "../market.ts";
import { liquidate, runRound } from "../round.ts";
import { afterLiquidation, afterRound, consensusSec, decideLoan, DEFAULTS, foreignSecrets, labelOf, LOAN_KEYS, liquidationLegs, loanFromRecords, ltvAt, openFromMessage, seizePrice,
  watchTrigger, type Decision, type OpenRecord, type WatchMsg } from "./lender-policy.ts";
import { lenderTopupDecision, riskOf, topupMemo, topupTrigger, TOPUP_DEFAULTS, type Risk } from "./topup.ts";
import { PROVIDERS, provider } from "../llm.ts";

const envNum = (k: string, d: number) => { const v = Number(process.env[k]); return process.env[k] && Number.isFinite(v) && v >= 0 ? v : d; };
const cfg = { ...DEFAULTS, evalMinutes: envNum("LENDER_EVAL_MINUTES", DEFAULTS.evalMinutes), margin: envNum("LENDER_MARGIN", DEFAULTS.margin),
  roundCooldownMinutes: envNum("LENDER_COOLDOWN_MINUTES", DEFAULTS.roundCooldownMinutes), watchWindowMinutes: envNum("LENDER_WATCH_WINDOW_MINUTES", DEFAULTS.watchWindowMinutes),
  minHbar: envNum("LENDER_MIN_HBAR", DEFAULTS.minHbar), exitLeadSeconds: envNum("LENDER_EXIT_LEAD_SECONDS", DEFAULTS.exitLeadSeconds) };
const POLL = envNum("LENDER_POLL_SECONDS", 20) * 1000, ONCE = process.env.LENDER_ONCE === "1";
const LLM_KEY = PROVIDERS[provider].keyEnv; // the lender agent's model (top-up decisions); its pricing model runs in the e2e / live-loan
const topCfg = { ...TOPUP_DEFAULTS, drift: envNum("LENDER_TOPUP_DRIFT", TOPUP_DEFAULTS.drift), sigmas: envNum("LENDER_TOPUP_SIGMAS", TOPUP_DEFAULTS.sigmas),
  askMinutes: envNum("LENDER_TOPUP_ASK_MINUTES", TOPUP_DEFAULTS.askMinutes), maxPerLoan: envNum("LENDER_TOPUP_MAX_PER_LOAN", TOPUP_DEFAULTS.maxPerLoan),
  maxHbar: envNum("LENDER_TOPUP_MAX_HBAR", TOPUP_DEFAULTS.maxHbar), answerMinutes: envNum("LENDER_TOPUP_ANSWER_MINUTES", TOPUP_DEFAULTS.answerMinutes) };
const TOPUP_ON = process.env.LENDER_TOPUP !== "0" && !!process.env[LLM_KEY];
const say = (...a: unknown[]) => log("[lender-node]", ...a);

// ---------- who am I: my own key, the keeper's, and nothing else; ENS must publish both ----------
const foreign = foreignSecrets(process.env, [OWN_KEY_ENV, "KEEPER_KEY", LLM_KEY], isSecretEnv);
if (foreign.length) throw new Error(`this process can see ${foreign.join(", ")}: the lender node holds only the lender agent's and the keeper's keys (start it with scripts/watch.ts)`);
if (!process.env.KEEPER_ID || !process.env.KEEPER_KEY) throw new Error("KEEPER_ID and KEEPER_KEY are not set (scripts/watch.ts sets them from the run's accounts.json)");
const me: Party = { id: operator.id, key: operator.key };
const keeper: Party = { id: AccountId.fromString(process.env.KEEPER_ID), key: PrivateKey.fromStringECDSA(process.env.KEEPER_KEY) };
delete process.env.KEEPER_KEY; // read once; nothing later in this process needs the string
const parent = ensParent(), pub = ensPublic();
const raw = (der: string) => PublicKey.fromString(der).toStringRaw();
let dir: Directory = await resolveDirectory({ network, pub });
{
  const why: string[] = [];
  if (dir.lender.account !== me.id.toString() || raw(dir.lender.publicKey) !== me.key.publicKey.toStringRaw()) why.push(`ENS ${dir.lender.name} does not publish this process's account and key`);
  if (dir.liquidator.account !== keeper.id.toString() || raw(dir.liquidator.publicKey) !== keeper.key.publicKey.toStringRaw()) why.push(`ENS ${dir.liquidator.name} does not publish the keeper key this process holds`);
  if (why.length) throw new Error(`refusing to act: ${why.join("; ")}`);
}
const myTopic = TopicId.fromString(dir.lender.topic), keeperTopic = TopicId.fromString(dir.liquidator.topic);
say(`up as ${dir.lender.name} (${me.id}) + keeper ${dir.liquidator.name} (${keeper.id}); ENS (block ${dir.block}) publishes both keys; env holds no other key` +
  `${process.env.NO_DOTENV === "1" ? ", .env not read" : ""}; decisions go to ${myTopic}; evaluate every ${cfg.evalMinutes} min, margin ${cfg.margin * 100}%, ` +
  `round cooldown ${cfg.roundCooldownMinutes} min, watch window ${cfg.watchWindowMinutes} min${ONCE ? "; ONCE (one evaluation, then exit)" : ""}; ` +
  (TOPUP_ON ? `top-ups: model asked once LTV drifts ${topCfg.drift * 100}% above terms.ltv or the line is under ${topCfg.sigmas} daily sigmas away (${provider}:${process.env.LLM_MODEL ?? PROVIDERS[provider].model})`
    : `top-ups off (${process.env.LENDER_TOPUP === "0" ? "LENDER_TOPUP=0" : `${LLM_KEY} not set`})`));

// Every decision goes to my own topic. A failed publish is logged here and never stops the node.
async function decide(msg: Record<string, unknown>) {
  say(`DECISION ${msg.loan ?? ""} ${msg.act ?? msg.action}${msg.trigger ? ` (${msg.trigger})` : ""}: ${msg.why}`);
  try { await publish(myTopic, me, { type: "decision", agent: dir.lender.name, ...msg }); }
  catch (e: any) { say(`could not log the decision to HCS: ${e.message.split("\n")[0]}`); }
}

// ---------- my loans: ENS loan-N records + the HCS open message ----------
type Tracked = { loan: BoundLoan; open: OpenRecord; members: Member[]; label: string; borrowerTopic: string | null };
const tracked = new Map<string, Tracked>(); // loan name -> what this node knows about it
const closed = new Set<string>(); // closed loans never reopen: not read again
const seenOpen = new Set<string>();
const foreignLoans = new Set<string>(); // other runs' loans, not mine
const maturityChecked = new Set<string>(); // loans evaluated at least once after their maturity
const unbound = new Set<string>(); // mine, but the oracles would not believe them (src/checks.ts bindLoan): never acted on
const retrySoon = new Set<string>(); // a liquidation whose schedules all went stale: evaluated again at the next poll
const lastRound = new Map<string, number>(), lastWatchAct = new Map<string, number>(), pending = new Map<string, { id: string; until: number }>();
const text = (name: string, key: string, blockNumber?: bigint) => pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER, ...(blockNumber ? { blockNumber } : {}) }).catch(() => null);

async function memberTopics(names: string[], block: string | null): Promise<Member[]> {
  return Promise.all(names.map(async (name) => {
    // the loan's committee as of the open (pinned block); a pruned member may have lost its records since
    const t = (block ? await text(name, "hedera.topic", BigInt(block)) : null) ?? await text(name, "hedera.topic");
    return { label: labelOf(name), topic: t ?? "" };
  }));
}

async function discover() {
  for (let n = 1, miss = 0; miss < 3 && n < 500; n++) {
    const name = `loan-${n}.${parent}`;
    if (closed.has(name) || foreignLoans.has(name) || unbound.has(name) || tracked.has(name)) { miss = 0; continue; }
    // a failed read is retried next evaluation; only a definite answer is cached (closed, another run's loan, or unbound)
    let readFailed = false;
    const recs: Record<string, string | null> = Object.fromEntries(await Promise.all(LOAN_KEYS.map(async (k) =>
      [k, await pub.getEnsText({ name, key: k, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => { readFailed = true; return null; })] as const)));
    if (readFailed) { say(`${name}: ENS read failed; trying again next evaluation`); miss = 0; continue; }
    if (!recs["hedera.escrow"]) { miss++; continue; }
    miss = 0;
    const l = loanFromRecords(name, recs, { network, myTopic: myTopic.toString() });
    if (!l.ok) { if (l.foreign) foreignLoans.add(name); else say(`${name}: ${l.why}; trying again next evaluation`); continue; }
    const st = await isOpen(l.loan.escrow, l.loan.exitSchedule).catch(() => null);
    if (!st) { say(`${name}: mirror node unreadable; trying again next evaluation`); continue; }
    if (!st.open) { closed.add(name); continue; } // closed: nothing more to read
    const msg = (await readTopic(l.loan.topic, l.loan.sequence - 1)).find((m) => m.seq === l.loan.sequence);
    const o = openFromMessage(msg?.body, l.loan);
    const acct = (await mirror<any>(`/api/v1/accounts/${l.loan.escrow}`)).body;
    const tx = msg?.body?.openTx ? await openTxFacts(String(msg.body.openTx)).catch(() => null) : null;
    if (!msg || !acct || (msg.body?.openTx && !tx)) { say(`${name}: open message, escrow or open transaction not readable yet; trying again next evaluation`); continue; }
    const b = o.ok ? bindLoan({ name, ens: recs, network, lenderTopic: myTopic.toString(), open: { seq: msg.seq, atSec: consensusSec(msg.at), body: msg.body },
      tx, borrower: acct.staked_account_id ?? undefined }) : null;
    // the oracles' own extra rule: outside demo mode a loan matures at the end of its full term (DEMO_SCENARIOS=1: demo oracles)
    const early = b?.ok ? earlyMaturityProblem(b.loan, process.env.DEMO_SCENARIOS === "1") : null;
    if (!o.ok || !b?.ok || early) {
      unbound.add(name);
      await decide({ loan: name, act: "none", why: `not acting on this loan: ${!o.ok ? o.why : early ?? (b as { problems: string[] }).problems.join("; ")} (the oracles would not believe it either)` });
      continue;
    }
    const bt = await text(name, "loan.borrowerTopic"); // optional: where the borrower's own agent answers top-up requests
    const tr: Tracked = { loan: b.loan, open: o.open, members: await memberTopics(o.open.committee, o.open.ensBlock), label: o.open.label || labelOf(name),
      borrowerTopic: bt && /^0\.0\.\d+$/.test(bt) ? bt : null };
    tracked.set(name, tr);
    await loadTopups(tr).catch((e) => say(`${name}: could not read earlier top-up requests (${String(e.message).split("\n")[0]}); starting from none`));
  }
}

/** Closed once the escrow is emptied (repay, liquidation) or the exit ran; same rule as the oracles' timer. Throws if the mirror
 *  node cannot be read (a read error is never taken for a closed loan). */
async function isOpen(escrow: string, exitSchedule: string | null) {
  const bal = await hbarOf(escrow);
  if (bal <= EXIT_FEE_RESERVE) return { open: false, bal };
  if (exitSchedule && (await scheduleSignatures(exitSchedule).then((s) => !!s.executedAt || s.deleted))) return { open: false, bal };
  return { open: true, bal };
}
async function scheduleExpiry(id: string | null) {
  if (!id) return null;
  const s = (await mirror<any>(`/api/v1/schedules/${id}`)).body;
  return s?.expiration_time ? Number(s.expiration_time) : null;
}
// ---------- watch votes: read the loan committees' own topics ----------
const cursors = new Map<string, number>(); // topic -> last seq read
const watchMsgs: WatchMsg[] = [];
async function readWatch() {
  const topics = new Map<string, string>(); // topic -> member label
  for (const t of tracked.values()) for (const m of t.members) if (m.topic) topics.set(m.topic, m.label);
  for (const [topic, label] of topics) {
    if (!cursors.has(topic)) cursors.set(topic, await lastSeq(topic)); // from now on: older votes were someone else's business
    for (const m of await readTopic(topic, cursors.get(topic)!)) {
      cursors.set(topic, Math.max(cursors.get(topic)!, m.seq));
      if (m.body?.type === "watch") watchMsgs.push({ member: label, at: consensusSec(m.at), body: m.body });
    }
  }
  const horizon = Date.now() / 1000 - cfg.watchWindowMinutes * 60;
  while (watchMsgs.length && watchMsgs[0].at < horizon) watchMsgs.shift();
}
const triggerFor = (t: Tracked, nowSec: number) => watchTrigger(watchMsgs, { loan: t.loan.name, members: t.members.map((m) => m.label), threshold: t.open.threshold,
  nowSec, windowSec: cfg.watchWindowMinutes * 60, sinceSec: lastWatchAct.get(t.loan.name) ?? 0 });

// ---------- one loan: gather, decide, act ----------
/** What the borrower paid back on this loan: payments tagged to its escrow, and untagged ones when it is the borrower's only open
 *  loan with these lenders (src/checks.ts soleOpenLoan over the loans this node tracks: open, bound, on its topic; the oracles
 *  count the same way). `until`: only up to a liquidation schedule's creation. null if the mirror node cannot be read. */
const repaymentOf = (t: Tracked, until?: string | null) => loanRepayment({ borrower: t.loan.borrower, token: t.loan.usdcToken, owed: t.loan.owed, escrow: t.loan.escrow,
  sinceConsensus: t.loan.openConsensus, untilConsensus: until, untagged: soleOpenLoan(t.loan, [...tracked.values()].map((x) => x.loan)) }).catch(() => null);
let snapCache: { snap: Snapshot; at: number } | null = null;
async function ownSnap(maxAgeMs: number) {
  if (!snapCache || Date.now() - snapCache.at > maxAgeMs) snapCache = { snap: await liveSnapshot(), at: Date.now() };
  return snapCache.snap;
}

async function evaluate(t: Tracked, why: "timer" | "watch"): Promise<Decision & { loan: string }> {
  const nowSec = Date.now() / 1000;
  const { open, bal } = await isOpen(t.loan.escrow, t.loan.exitSchedule);
  if (!open) {
    closed.add(t.loan.name); tracked.delete(t.loan.name);
    const d = decideLoan({ open: false } as any, cfg);
    if (seenOpen.has(t.loan.name)) await decide({ loan: t.loan.name, act: d.act, why: d.why, escrowHbar: bal / 1e8 }); // it closed while I watched it
    return { loan: t.loan.name, ...d };
  }
  seenOpen.add(t.loan.name);
  const p = pending.get(t.loan.name);
  if (p && (nowSec > p.until || (await scheduleSignatures(p.id).then((s) => !!s.executedAt || s.deleted).catch(() => false)))) pending.delete(t.loan.name);
  const snap = await ownSnap(why === "watch" ? 60_000 : 5 * 60_000).catch((e) => { say(`no live market read: ${e.message}`); return null; });
  const med = snap ? median(Object.values(snap.venues)) : null;
  // read only once it matters: before maturity only the price decides (decideLoan uses the repayment for the default rule alone)
  const repayment = nowSec >= t.loan.maturitySec ? await repaymentOf(t) : null;
  const watch = triggerFor(t, nowSec);
  if (nowSec >= t.loan.maturitySec) maturityChecked.add(t.loan.name);
  const keeperUsdc = await tokenOf(TokenId.fromString(t.loan.usdcToken), keeper.id).catch(() => 0);
  const d = decideLoan({ open, ltv: med ? ltvAt(t.loan.debtUsdc, bal, med) : null, liqLtv: t.loan.liqLtv, nowSec, maturitySec: t.loan.maturitySec,
    debtUsdc: t.loan.debtUsdc, repayment,
    watch, lastRoundSec: lastRound.get(t.loan.name) ?? 0, pendingSchedule: pending.has(t.loan.name),
    exitExpirySec: await scheduleExpiry(t.loan.exitSchedule).catch(() => null), keeperShortBy: Math.max(0, t.loan.debtUsdc - keeperUsdc) }, cfg);
  const month = med && TOPUP_ON ? await marketInputs().catch(() => null) : null; // the 30-day closes: cached in this process, shared with liveSnapshot
  const risk = med && snap ? riskOf({ debtUsdc: t.loan.debtUsdc, escrowTinybar: bal, price: med, termsLtv: t.loan.terms.ltv, liqLtv: t.loan.liqLtv,
    hourly: snap.hourlyMedian, dailyCloses: month?.dailyCloses, nowSec, maturitySec: t.loan.maturitySec }) : null;
  await decide({ loan: t.loan.name, act: d.act, trigger: d.trigger, why: d.why, median: med, escrowHbar: bal / 1e8,
    ...(risk ? { driftPct: risk.driftPct, fallToLinePct: risk.fallToLinePct, sigmasToLine: risk.sigmasToLine } : {}) });
  if (why === "timer" && d.act === "none" && risk && snap) await topupStep(t, risk, snap.hourlyMedian, nowSec)
    .catch((e) => decide({ loan: t.loan.name, act: "none", trigger: "topup", why: `top-up check failed: ${String(e.message).split("\n")[0]}` }));
  if (watch.fire) lastWatchAct.set(t.loan.name, nowSec); // these watch votes have been answered (acted on, deferred or outranked): they never fire again
  if (d.act === "round") await act(t, d, why === "watch" ? snap : await ownSnap(60_000).catch(() => snap));
  return { loan: t.loan.name, ...d };
}

async function act(t: Tracked, d: Decision, snap: Snapshot | null) {
  if (!snap) { await decide({ loan: t.loan.name, act: "none", trigger: d.trigger, why: "no live market read for the round: not opening one" }); return; }
  lastRound.set(t.loan.name, Date.now() / 1000);
  const members = t.members.filter((m) => m.topic);
  const round = `${t.label}-${d.trigger}-${Date.now().toString(36)}`;
  say(`--- ${round}: LIVE round on ${t.loan.name} (${snap.source}), committee ${t.open.threshold}-of-[${t.members.map((m) => m.label).join(", ")}]`);
  const r = await runRound({ lender: me, topic: myTopic, loan: { ens: t.loan.name, label: t.label, escrow: t.loan.escrow, debt: t.loan.debtUsdc, liqLtv: t.loan.liqLtv,
    maturitySec: t.loan.maturitySec }, members, snap, round, kind: "live" });
  const nowSec = Date.now() / 1000;
  const repayment = await repaymentOf(t);
  const a = afterRound({ decision: r.t.decision, signers: r.t.signers, threshold: t.open.threshold, debtUsdc: t.loan.debtUsdc, escrowTinybar: r.escrowBal,
    price: r.med, liqLtv: t.loan.liqLtv, nowSec, maturitySec: t.loan.maturitySec, repayment });
  if (!a.liquidate) { await decide({ loan: t.loan.name, round, act: "no-liquidation", trigger: d.trigger, why: a.why }); return; }
  const sp = seizePrice(r.med, r.ballots, r.t.signers);
  // each lender gets its unpaid rest (the full owed legs if the ledger could not be read); the oracles check the legs themselves
  const due = liquidationLegs(t.loan.owed, repayment);
  const part = repayment && repayment.paidUsdc > 0 ? `; the borrower repaid ${repayment.paidUsdc / 1e6} USDC, so the lenders get the unpaid ${due.debtUsdc / 1e6}` : "";
  await decide({ loan: t.loan.name, round, act: "liquidate", trigger: d.trigger, why: `${a.why}; seizure priced at ${sp.price.toFixed(6)} (${sp.basis})${part}` });
  const asLegs = (legs: { acct: string; amount: number }[]) => legs.map((l) => ({ lender: AccountId.fromString(l.acct), amount: l.amount }));
  // the oracles judge the schedule as of its own consensus time; liquidate() checks it the same way first (restAt: the unpaid rest
  // up to then) and replaces a stale one
  const L = await liquidate({ lender: me, keeper, topic: myTopic, keeperTopic, usdc: TokenId.fromString(t.loan.usdcToken), round, signers: r.t.signers, price: sp.price,
    trigger: d.trigger === "maturity" ? "maturity default" : `lender node: ${d.trigger}`,
    escrowBal: await hbarOf(t.loan.escrow), loan: { ens: t.loan.name, label: t.label, escrow: AccountId.fromString(t.loan.escrow), borrower: AccountId.fromString(t.loan.borrower),
      debt: due.debtUsdc, owed: asLegs(due.legs) },
    restAt: async (until) => { const rep = await repaymentOf(t, until); return rep ? asLegs(liquidationLegs(t.loan.owed, rep).legs) : null; } });
  const next = afterLiquidation({ executedAt: L.sig.executedAt, stale: L.stale, scheduleId: L.sched.scheduleId.toString(), nowSec: Date.now() / 1000 });
  if (next.pending) pending.set(t.loan.name, next.pending);
  if (next.retryNow) {
    lastRound.delete(t.loan.name); retrySoon.add(t.loan.name);
    await decide({ loan: t.loan.name, round, act: "liquidation-stale", schedule: L.sched.scheduleId.toString(),
      why: `every schedule drifted before the oracles could check it (${L.stale!.join("; ")}): none announced; trying again at the next poll` });
    return;
  }
  await decide({ loan: t.loan.name, round, act: L.sig.executedAt ? "liquidated" : "liquidation-unsigned", schedule: L.sched.scheduleId.toString(),
    why: L.sig.executedAt ? `schedule ${L.sched.scheduleId} ran at ${L.sig.executedAt}: keeper took ${L.plan.seize / 1e8} HBAR, lenders paid ${L.debt / 1e6} USDC, borrower got ${L.plan.toBorrower / 1e8} HBAR back`
      : `schedule ${L.sched.scheduleId} did not gather the committee's signatures in time; it stays open until it expires, then this loan can be tried again` });
}

// ---------- collateral top-ups: the model asks, the borrower's agent answers, the ledger shows whether HBAR arrived ----------
type TopupReq = { seq: number; atSec: number; hbar: number; ltv: number; until: number; outcome: string | null };
const topups = new Map<string, { asked: number; reqs: TopupReq[] }>(); // loan name -> its requests (rebuilt from my topic on restart)
const stateOf = (name: string) => { let s = topups.get(name); if (!s) topups.set(name, s = { asked: 0, reqs: [] }); return s; };
const openRequest = (t: Tracked) => stateOf(t.loan.name).reqs.find((r) => !r.outcome) ?? null;
async function readAll(topic: string, after: number) {
  const out: Awaited<ReturnType<typeof readTopic>> = [];
  for (let cur = after; ;) { const page = await readTopic(topic, cur); out.push(...page); if (page.length < 100) return out; cur = page.at(-1)!.seq; }
}
/** My earlier requests on this loan and their outcomes, from my own topic (so a restart neither forgets nor repeats one). */
async function loadTopups(t: Tracked) {
  if (!mirrorBase) return;
  const s = stateOf(t.loan.name);
  for (const m of await readAll(myTopic.toString(), t.loan.openSeq)) {
    const b = m.body;
    if (b?.loan !== t.loan.name) continue;
    if (b.type === "topup-request") s.reqs.push({ seq: m.seq, atSec: consensusSec(m.at), hbar: Number(b.hbar), ltv: Number(b.ltv), until: Number(b.until), outcome: null });
    else if (["topup-recorded", "topup-refused", "topup-expired"].includes(b.type)) { const r = s.reqs.find((x) => x.seq === Number(b.requestSeq)); if (r) r.outcome = b.type; }
    if (b.type === "topup-request" || (b.type === "decision" && b.act === "topup-hold")) s.asked = Math.max(s.asked, consensusSec(m.at));
  }
  if (s.reqs.length) say(`${t.loan.name}: ${s.reqs.length} earlier top-up request(s) on my topic, ${s.reqs.filter((r) => !r.outcome).length} still open`);
}

async function topupStep(t: Tracked, risk: Risk, hourly: number[], nowSec: number) {
  if (!TOPUP_ON || openRequest(t)) return;
  const s = stateOf(t.loan.name);
  // the cap counts top-ups that arrived; refused or expired requests count only toward a looser bound (twice the cap)
  const recorded = s.reqs.filter((r) => r.outcome === "topup-recorded").length;
  if (recorded >= topCfg.maxPerLoan || s.reqs.length >= 2 * topCfg.maxPerLoan || nowSec - s.asked < topCfg.askMinutes * 60) return;
  const trigger = topupTrigger(risk, topCfg);
  if (!trigger) return; // healthy by code's threshold: the model is not asked (the decision message above carries the numbers)
  s.asked = nowSec;
  const ask = await lenderTopupDecision({ loan: t.loan.name, trigger, risk, hourly,
    earlier: s.reqs.map((r) => ({ hbar: r.hbar, outcome: r.outcome ?? "open" })) }, topCfg);
  const nums = { ltv: risk.ltv, termsLtv: risk.termsLtv, liqLtv: risk.liqLtv, driftPct: risk.driftPct, fallToLinePct: risk.fallToLinePct,
    vol12h: risk.vol12hAnnualised, vol30d: risk.vol30dAnnualised, sigmasToLine: risk.sigmasToLine, price: risk.price, escrowHbar: risk.escrowHbar };
  if (!ask.request) {
    await decide({ loan: t.loan.name, act: "topup-hold", trigger: "topup", why: `${trigger}; the model (${ask.model}) does not ask for a top-up: ${ask.reason}`, ...nums });
    return;
  }
  const until = Math.floor(nowSec + topCfg.answerMinutes * 60);
  const msg = { type: "topup-request", agent: dir.lender.name, loan: t.loan.name, escrow: t.loan.escrow, borrower: t.loan.borrower, borrowerTopic: t.borrowerTopic,
    hbar: ask.hbar, until, model: ask.model, trigger, thresholds: `drift ${topCfg.drift}, sigmas ${topCfg.sigmas} (operator-set)`, ...nums,
    restoreHbar: risk.restoreHbar, ...(ask.clamped ? { clamped: ask.clamped } : {}),
    note: "pay with memo 'keyring-credit topup <escrow> req <topic>#<seq>'; returned on repayment, not by the safety exit",
    reason: ask.reason };
  say(`TOP-UP REQUEST ${t.loan.name}: ${ask.hbar} HBAR (${trigger}): ${ask.reason}`);
  const r = await publish(myTopic, me, msg);
  stateOf(t.loan.name).reqs.push({ seq: Number(r.seq), atSec: nowSec, hbar: ask.hbar, ltv: risk.ltv, until, outcome: null });
}

/** One open request: did the borrower's HBAR arrive (mirror node), did its agent refuse (its own topic), or did time run out? */
async function checkTopup(t: Tracked) {
  const r = openRequest(t);
  if (!r || !mirrorBase) return;
  const memo = topupMemo(t.loan.escrow, myTopic.toString(), r.seq);
  const txs = (await mirror<any>(`/api/v1/transactions?account.id=${t.loan.escrow}&transactiontype=CRYPTOTRANSFER&result=success&order=asc&limit=50&timestamp=gt:${Math.floor(r.atSec) - 5}`)).body?.transactions ?? [];
  const paid = txs.find((x: any) => Buffer.from(x.memo_base64 ?? "", "base64").toString("utf8") === memo
    && (x.transfers ?? []).some((l: any) => l.account === t.loan.borrower && Number(l.amount) < 0)
    && (x.transfers ?? []).some((l: any) => l.account === t.loan.escrow && Number(l.amount) > 0));
  const reply = t.borrowerTopic ? (await readTopic(t.borrowerTopic, 0).catch(() => [])).find((m) => m.body?.type === "topup-reply" && Number(m.body.requestSeq) === r.seq) : undefined;
  if (paid) {
    const amount = (paid.transfers as any[]).filter((l) => l.account === t.loan.escrow).reduce((a, l) => a + Number(l.amount), 0);
    const bal = await hbarOf(t.loan.escrow);
    const snap = await ownSnap(5 * 60_000).catch(() => null);
    const med = snap ? median(Object.values(snap.venues)) : null;
    const after = med ? ltvAt(t.loan.debtUsdc, bal, med) : null;
    r.outcome = "topup-recorded";
    await publish(myTopic, me, { type: "topup-recorded", agent: dir.lender.name, loan: t.loan.name, requestSeq: r.seq, tx: paid.transaction_id, txAt: paid.consensus_timestamp,
      from: t.loan.borrower, amountHbar: amount / 1e8, askedHbar: r.hbar, escrowHbar: bal / 1e8, ltvBefore: r.ltv, ltvAfter: after === null ? null : Math.round(after * 1e4) / 1e4,
      price: med, borrowerReplySeq: reply?.seq ?? null, why: `the borrower's agent sent ${amount / 1e8} HBAR to the escrow; LTV ${r.ltv} -> ${after === null ? "?" : after.toFixed(4)} at the live median` +
        ` (recorded on HCS only: the loan's ENS records are final)` });
    say(`TOP-UP RECORDED ${t.loan.name}: +${amount / 1e8} HBAR (${paid.transaction_id}), LTV ${r.ltv} -> ${after?.toFixed(4) ?? "?"}`);
    return;
  }
  if (reply && reply.body.agree === false) {
    r.outcome = "topup-refused";
    await publish(myTopic, me, { type: "topup-refused", agent: dir.lender.name, loan: t.loan.name, requestSeq: r.seq, borrowerReplySeq: reply.seq,
      why: `the borrower's agent refused: ${String(reply.body.reason ?? "").slice(0, 300)}` });
    return;
  }
  if (Date.now() / 1000 > r.until) {
    r.outcome = "topup-expired";
    await publish(myTopic, me, { type: "topup-expired", agent: dir.lender.name, loan: t.loan.name, requestSeq: r.seq,
      why: `no top-up with memo "${memo}" reached the escrow within ${topCfg.answerMinutes} min${reply ? ` (the borrower's agent agreed in its #${reply.seq} but no transfer is on the mirror node yet)` : ""}` });
  }
}

// ---------- the loop ----------
let tick = 0;
async function evaluateAll() {
  tick++;
  const myHbar = await hbarOf(me.id);
  if (myHbar < cfg.minHbar * 1e8) { await decide({ action: "stop", act: "stop", why: `lender agent balance ${myHbar / 1e8} HBAR is under the ${cfg.minHbar} HBAR floor: stopping` }); process.exit(2); }
  const before = closed.size;
  await discover();
  const ds = [];
  for (const t of [...tracked.values()]) ds.push(await evaluate(t, "timer").catch(async (e) => {
    await decide({ loan: t.loan.name, act: "none", why: `could not evaluate: ${e.message.split("\n")[0]}` }); return null; }));
  if (!tracked.size)
    await decide({ act: "none", tick, why: `nothing to do: no open loan of mine in ENS (${closed.size} of my loans closed${closed.size > before ? ` (${[...closed].map(labelOf).join(", ")})` : ""}` +
      `${unbound.size ? `, ${unbound.size} not bound to their open transaction` : ""}, ${foreignLoans.size} loan names from other runs ignored)`,
      lenderHbar: myHbar / 1e8 });
  return ds;
}

let stopping = false;
const stop = async (why: string) => { if (stopping) return; stopping = true; await decide({ action: "stop", act: "stop", why }); process.exit(0); };
process.on("SIGTERM", () => void stop("stopped by its operator (SIGTERM)"));
process.on("SIGINT", () => void stop("stopped by its operator (SIGINT)"));

await decide({ action: "start", act: "start", why: `lender node up: ${dir.lender.name} + ${dir.liquidator.name}, ENS block ${dir.block}; evaluate every ${cfg.evalMinutes} min, margin ${cfg.margin * 100}%`,
  config: `${cfg.evalMinutes}/${cfg.margin}/${cfg.roundCooldownMinutes}/${cfg.watchWindowMinutes}` });
console.log("READY");
await evaluateAll().catch((e) => say(`error (continuing): ${String(e.message).split("\n")[0]}`)); // a mirror blip must not kill the node at start
if (ONCE) { say("LENDER_ONCE=1: one evaluation done"); process.exit(0); }
let nextEval = Date.now() + cfg.evalMinutes * 60_000;
for (;;) {
  try {
    if (tracked.size) {
      await readWatch();
      const nowSec = Date.now() / 1000;
      for (const t of [...tracked.values()]) if (triggerFor(t, nowSec).fire) await evaluate(t, "watch");
      // a loan that just matured is evaluated at once, not at the next timer tick: its exit (maturity + grace) must not win by waiting
      for (const t of [...tracked.values()]) if (nowSec >= t.loan.maturitySec && !maturityChecked.has(t.loan.name)) await evaluate(t, "timer");
      for (const t of [...tracked.values()]) if (retrySoon.delete(t.loan.name)) await evaluate(t, "timer");
      for (const t of [...tracked.values()]) if (openRequest(t)) await checkTopup(t).catch((e) => say(`${t.loan.name}: top-up check failed (${String(e.message).split("\n")[0]})`));
    }
    if (Date.now() >= nextEval) {
      nextEval = Date.now() + cfg.evalMinutes * 60_000;
      dir = await resolveDirectory({ network, pub }).catch(() => dir); // ENS can change while it runs (a regrown committee)
      if (raw(dir.lender.publicKey) !== me.key.publicKey.toStringRaw()) { await stop(`ENS ${dir.lender.name} no longer publishes this process's key: stopping`); }
      await evaluateAll();
    }
  } catch (e: any) { say(`error (continuing): ${e.message.split("\n")[0]}`); }
  await sleep(POLL);
}
