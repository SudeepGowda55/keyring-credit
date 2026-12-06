// One oracle, as its own process with only its own key. The coordinator (src/coordinator.ts startOracle) starts it with a clean
// env: its own account and key, the LLM key, NO_DOTENV=1. By hand: NO_DOTENV=1 plus that env, then `npm run oracle -- <label> <persona>`.
// It learns everything from ENS and Hedera, never from the process that started it:
//   - who it is: <label>.<parent> in ENS must publish this process's own public key, or it refuses to start;
//   - where requests come from: the lender agent's HCS topic, as ENS names it;
//   - what a loan is: the loan-N.<parent> records the lender agent wrote (escrow, debt, liquidation LTV), believed only where they
//     match the lender agent's first HCS "open" message for that escrow, and that message only where it matches the open
//     transaction on the ledger (src/checks.ts bindLoan). The lender agent can rewrite ENS; it cannot rewrite HCS or the ledger.
// It answers three kinds of request from the lender agent's topic, and runs its own timer:
//   sign-exit         checks the borrower's safety exit on the network, then adds its signature (ScheduleSign)
//   round             votes on a market snapshot, and posts the vote to its own HCS topic. A snapshot labelled live is checked
//                     against this oracle's OWN market read first (more than 3% apart: it votes hold and says why); an injected
//                     scenario (wick, wash, crash) is accepted only if this process was started with DEMO_SCENARIOS=1
//                     A loan past maturity whose lenders the ledger shows not paid in full (only payments tagged to the loan's
//                     escrow count, plus untagged ones when it is the borrower's only open loan with these lenders) is a default: it votes liquidate by rule (no model call), priced at its own live median.
//                     Every vote carries the price it was cast at. If its own market history cannot be read it publishes a
//                     hold refused "own-data-unavailable" (fail closed, on the record), never silence.
//   sign-liquidation  judged as of the schedule's own consensus timestamp (read from the mirror node): if it voted liquidate on that
//                     loan in that round (and recently), the code gate holds at its OWN price on the escrow balance THEN (LTV of
//                     what was still owed past the line, or matured and not paid in full; never once every lender is paid in full),
//                     the escrow is debited exactly its balance then (HBAR sent later stays in the escrow and blocks nothing), each
//                     lender gets exactly its unpaid rest then, and the transfer matches the bound loan and its own plan, it signs
//                     (the decision is src/checks.ts liquidationCheck, pure and unit-tested; this file only gathers its inputs)
//   timer (WATCH_SECONDS) re-reads its seat in ENS (committee.retired: it stops; removed from committee.members: it stops once no
//                     open escrow holds its key), then re-checks every open loan whose escrow holds its key against live market
//                     data and posts a "watch" vote
//   stop              a "stop" message on the lender agent's topic is honoured only in demo mode (DEMO_SCENARIOS=1); otherwise
//                     the oracle is stopped by its operator (SIGTERM), never by the lender agent's key
// Started by the coordinator it gets a clean env and does not read .env (NO_DOTENV=1); it refuses to start if it can see any
// signing key other than its own.
import { AccountInfoQuery, PublicKey, ScheduleInfoQuery, ScheduleSignTransaction, TransactionId } from "@hashgraph/sdk";
import { client, exec, hbarOf, log, mirrorBase, network, operator, sleep } from "../hedera.ts";
import { agentSelfWriter, ensParent, ensPublic, KEY, resolveDirectory, UNIVERSAL_RESOLVER, type Directory } from "../ens.ts";
import { labelOf } from "./lender-policy.ts";
import { publish as publishHcs } from "../hcs.ts";
import { readTopic, lastSeq } from "../bus.ts";
import { castVote, oracleNamed, type Ballot } from "./oracles.ts";
import { admitSnapshot, marketInputs, median, ownLiveRead, type Market, type Snapshot } from "../market.ts";
import { daysToMaturity, liquidateVoteProblem, voteKey, type CastVote, type Owed } from "../math.ts";
import { ALREADY_RAN, bindLoan, earlyMaturityProblem, exitCheck, keyContains, liquidationCheck, liquidationScheduleFacts, maturityVote, scheduleFacts, seatDecision,
  soleOpenLoan, type OpenTx, type TopicMsg } from "../checks.ts";
import { isSecretEnv, LLM_KEY_ENV, OWN_KEY_ENV } from "../coordinator.ts";
import { KEEPER_BUFFER_BPS } from "./liquidator.ts";
import { EXIT_FEE_RESERVE, hbarAt, loanRepayment, openTxFacts, scheduleCreatedAt, scheduleSignatures } from "../protocol.ts";
import { model } from "../llm.ts";

const label = process.argv[2], persona = process.argv[3];
const me = operator; // this process's client operator IS the oracle's own account and key (set by whoever starts it)
const myRaw = me.key.publicKey.toStringRaw();
const say = (...a: unknown[]) => log(`[${label}]`, ...a);
const parent = ensParent();
const pub = ensPublic();
const oracle = oracleNamed(persona);
if (!label || !oracle) throw new Error("usage: oracle.ts <label> <persona>  (persona: venue-watcher | trend-reader | risk-officer | depth-auditor)");
const otherKeys = Object.keys(process.env).filter((k) => isSecretEnv(k) && k !== OWN_KEY_ENV && k !== LLM_KEY_ENV);
if (otherKeys.length) throw new Error(`this process can see ${otherKeys.join(", ")}: an oracle holds only its own key (the coordinator starts it with a clean env and NO_DOTENV=1)`);
const DEMO = process.env.DEMO_SCENARIOS === "1"; // set only by the coordinator, for the scripted demo story

let dir: Directory = await resolveDirectory({ network, pub });
const myName = `${label}.${parent}`;
const meInEns = [...dir.committee.members].find((m) => m.name === myName)
  ?? await (async () => { // a grown oracle may start just before the committee record names it
    const k = await pub.getEnsText({ name: myName, key: KEY.publicKey, universalResolverAddress: UNIVERSAL_RESOLVER });
    const t = await pub.getEnsText({ name: myName, key: KEY.topic, universalResolverAddress: UNIVERSAL_RESOLVER });
    return k && t ? { name: myName, publicKey: k, topic: t } : null;
  })();
if (!meInEns || PublicKey.fromString(meInEns.publicKey).toStringRaw() !== myRaw) throw new Error(`ENS does not publish this process's key for ${myName}: refusing to act as it`);
const myTopic = meInEns.topic;
const lenderTopic = dir.lender.topic;
const signer = { id: me.id, key: me.key };
// EAC per agent: this oracle's own key (the secp256k1 key behind its account's EVM alias) holds the text role for "status" and
// "last-vote" on its own ENS name's resolver and nothing else. After each committee-round vote (refusals included; not watch
// votes) it writes them itself, one Sepolia tx, queued so a vote never waits for Sepolia. ENS_SELF_WRITES=0 turns it off.
const ensSelf = process.env.ENS_SELF_WRITES !== "0" && me.key.type === "secp256k1"
  ? agentSelfWriter(`0x${me.key.toStringRaw()}`, myName, { log: (l) => say(l), topic: String(myTopic), ensLog: process.env.RUN_DIR ? `${process.env.RUN_DIR}/ens.txt` : undefined }) : null;
const publish: typeof publishHcs = async (topic, who, msg) => { const r = await publishHcs(topic, who, msg); ensSelf?.noteHcs(msg); return r; };
let cursor = await lastSeq(lenderTopic);
say(`up as ${myName} (${persona}, ${me.id}), ENS key matches; env holds no other key${process.env.NO_DOTENV === "1" ? ", .env not read" : ""}; ` +
  `${DEMO ? "DEMO MODE: injected scenarios accepted and labelled as such" : "injected scenarios refused"}; listening on ${dir.lender.name}'s topic ${lenderTopic} from #${cursor}; votes go to ${myTopic}`);
console.log("READY");

// The 30-day history the model reads (src/market.ts marketInputs: one shared read per process, cached 1 h, the old copy served
// on a failed refresh). If even that fails, the last history this process used; if there is none, it throws (vote() then
// publishes a hold refused own-data-unavailable).
let market: Market | null = null;
const marketNow = async () => {
  try { market = await marketInputs(); }
  catch (e: any) { if (!market) throw e; say(`market history read failed (${String(e.message).split("\n")[0]}): using the copy I read at ${market.source}`); }
  return market;
};
const text = (name: string, key: string) => pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
// A loan's ENS records, as the lender agent wrote them (and may have rewritten them since): read fresh every time.
const LOAN_KEYS = ["hedera.network", "hedera.escrow", "hedera.exitSchedule", "terms.ltv", "terms.liqLtv", "terms.apr", "terms.termDays", "loan.debtUsdc",
  "loan.borrower", "loan.maturity", "loan.usdcToken", "loan.owed", "hcs.topic", "hcs.sequence"];
// A missing record reads as null; a failed read is retried, then thrown (an unreadable record is not a mismatch).
async function textOrThrow(name: string, key: string) {
  for (let i = 0; ; i++) {
    try { return await pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }); }
    catch (e) { if (i >= 2) throw e; await sleep(1500); }
  }
}
async function loanRecords(name: string) {
  const vals = await Promise.all(LOAN_KEYS.map((k) => textOrThrow(name, k)));
  return Object.fromEntries(LOAN_KEYS.map((k, i) => [k, vals[i]])) as Record<string, string | null>;
}
// The lender agent's FIRST "open" message for an escrow, on the topic ENS names for the lender agent. Immutable once found.
const firstOpenOf = new Map<string, TopicMsg>();
async function firstOpen(escrow: string): Promise<TopicMsg | null> {
  const hit = firstOpenOf.get(escrow);
  if (hit) return hit;
  for (let after = 0, page = 0; page < 100; page++) {
    const ms = await readTopic(lenderTopic, after);
    if (!ms.length) return null;
    const m = ms.find((x) => x.body?.type === "open" && x.body?.escrow === escrow);
    if (m) { const v = { seq: m.seq, atSec: m.at ? Number(m.at) : null, body: m.body }; firstOpenOf.set(escrow, v); return v; }
    after = ms.at(-1)!.seq;
  }
  return null;
}
// The open transaction from the ledger (immutable; cached, also because locally the node keeps a record only ~3 minutes).
const openTxOf = new Map<string, OpenTx>();
async function openTx(txId: string) {
  if (!openTxOf.has(txId)) { const t = await openTxFacts(txId); if (t) openTxOf.set(txId, t); } // a failed read throws: unreadable, not a mismatch
  return openTxOf.get(txId) ?? null;
}
// The escrow's account on the network: its key (must include mine) and the account it stakes to (the borrower).
async function escrowInfo(escrow: string) {
  const esc = await new AccountInfoQuery().setAccountId(escrow).execute(client);
  return { keyHasMe: keyContains(esc.key, myRaw), borrower: esc.stakingInfo?.stakedAccountId?.toString() };
}
/** A loan this oracle acts on: ENS records bound to the HCS open message and the open transaction (src/checks.ts bindLoan). */
async function boundLoan(name: string) {
  const ens = await loanRecords(name);
  if (!ens["hedera.escrow"]) return { ok: false as const, problems: [`no hedera.escrow record for ${name}`], ens };
  const [open, esc] = await Promise.all([firstOpen(ens["hedera.escrow"]), escrowInfo(ens["hedera.escrow"])]);
  const tx = open?.body?.openTx ? await openTx(String(open.body.openTx)) : null;
  const b = bindLoan({ name, ens, network, lenderTopic, open, tx, borrower: esc.borrower });
  const early = b.ok ? earlyMaturityProblem(b.loan, DEMO) : null; // outside demo mode a loan matures at the end of its full term
  if (early) return { ok: false as const, problems: [early], ens, keyHasMe: esc.keyHasMe };
  return { ...b, ens, keyHasMe: esc.keyHasMe };
}
/** The lender agent's open, bound loans (borrower = the account each escrow stakes to, lenders from its open message), to decide
 *  whether a borrower's untagged payments count for one of them (src/checks.ts soleOpenLoan): only loans whose loan.borrower
 *  record names `borrower` are bound and checked. null if any read failed (then only tagged payments count). Cached 60 s. */
const openLoansOf = new Map<string, { at: number; loans: { name: string; borrower: string; owed: Owed }[] | null }>();
async function openLoansWith(borrower: string) {
  const hit = openLoansOf.get(borrower);
  if (hit && Date.now() - hit.at < 60_000) return hit.loans;
  const loans = await (async () => {
    // loan-N names in batches of 6 (the same "three misses in a row end the list" rule as the timer), then only the names whose
    // loan.borrower record is this borrower are bound and checked for being open
    const mine: string[] = [];
    for (let n = 1, miss = 0; miss < 3 && n < 500; n += 6) {
      const names = Array.from({ length: 6 }, (_, i) => `loan-${n + i}.${parent}`);
      const recs = await Promise.all(names.map((name) => Promise.all([textOrThrow(name, "hedera.escrow"), textOrThrow(name, "loan.borrower")])));
      for (let i = 0; i < names.length && miss < 3; i++) {
        if (!recs[i][0]) { miss++; continue; }
        miss = 0;
        if (recs[i][1] === borrower) mine.push(`${names[i]}|${recs[i][0]}`);
      }
    }
    const out: { name: string; borrower: string; owed: Owed }[] = [];
    for (const hit of mine) {
      const [name, escrow] = hit.split("|");
      if (!(await isOpen(name, escrow))) continue; // closed (a swept escrow may be deleted: never queried for its key)
      const b = await boundLoan(name);
      if (b.ok && b.loan.borrower === borrower && b.loan.escrow === escrow) out.push({ name, borrower, owed: b.loan.owed }); // else not a loan the oracles would believe
    }
    return out;
  })().catch((e) => { say(`could not list ${borrower}'s open loans (${String(e.message).split("\n")[0]}): only payments tagged to a loan count`); return null; });
  openLoansOf.set(borrower, { at: Date.now(), loans });
  return loans;
}
/** What the borrower paid back on this loan, per lender: payments tagged to its escrow, and untagged ones when it is the borrower's
 *  only open loan with these lenders. `until`: up to a liquidation schedule's creation. null if the ledger cannot be read. */
async function repaid(l: { name: string; borrower: string; usdcToken: string; owed: Owed; openConsensus: string; escrow: string }, until?: string | null) {
  if (!mirrorBase) return null; // locally there is no ledger history to read
  const untagged = soleOpenLoan(l, await openLoansWith(l.borrower));
  return loanRepayment({ borrower: l.borrower, token: l.usdcToken, owed: l.owed, escrow: l.escrow, sinceConsensus: l.openConsensus, untilConsensus: until, untagged })
    .catch(() => null);
}
const myVotes = new Map<string, CastVote>(); // round|loan -> my vote, the price it was cast at, whether it was an injected scenario, when

// This oracle's own market read, to check a snapshot labelled live against: off-local, live CoinGecko venues, used only if the
// SaucerSwap HBAR/USDC pool (a second, independent source read on chain through the mirror node) agrees with their median within
// 3%; otherwise it refuses (own-sources-disagree / own-data-unavailable) and votes hold. Cached 5 min, oracles staggered: the
// public API rate-limits. Locally, the same dated fixture the run uses (there is no live data in a local run).
const LIVE_PRICES = process.env.PRICE_SOURCE === "coingecko";
let ownSnap: { snap: Snapshot; at: number } | null = null;
async function ownLive() {
  if (!ownSnap || Date.now() - ownSnap.at > 300_000) {
    await sleep(Number(process.env.ORACLE_INDEX ?? 0) * 4000);
    ownSnap = { snap: (await ownLiveRead()).snap, at: Date.now() }; // throws OwnDataRefused when its two sources disagree
  }
  return ownSnap.snap;
}
async function ownMarket(): Promise<{ median: number; source: string; snap: Snapshot | null }> {
  if (!LIVE_PRICES) { const m = await marketNow(); return { median: m.spot, source: `fixture close ${m.spot}`, snap: null }; }
  const snap = await ownLive();
  return { median: median(Object.values(snap.venues)), source: `own read (CoinGecko, SaucerSwap pool ${snap.crossCheck?.dexPrice} agrees) ${snap.source?.slice(-17) ?? ""}`, snap };
}

// A round from the lender agent's topic: admit the snapshot (or refuse it, voting hold), then vote.
async function round(r: any) {
  const live = r.snap?.kind === "live";
  let ownError: unknown;
  const own = live ? await ownMarket().catch((e) => { ownError = e; say(`could not use my own market data: ${e.message}`); return null; }) : null;
  const a = admitSnapshot(r.snap, { demo: DEMO, ownMedian: own?.median, ownSource: own?.source, ownError });
  if (!a.ok) {
    say(`REFUSE ${r.round} ${r.loan}: ${a.reason}; voting HOLD without asking the model`);
    await publish(myTopic as any, signer, { type: "vote", round: r.round, loan: r.loan, shock: String(r.snap?.kind ?? "none"), data: `refused: ${a.refused}`,
      refused: a.refused, ens: myName, oracle: persona, vote: "hold", reason: a.reason });
    return;
  }
  // a read that fails inside vote() (mirror node, RPC) is published as a refused hold: a round is never left without my answer
  const unavailable = async (e: any, price: number) => {
    const reason = `could not finish my vote: ${String(e?.message ?? e).split("\n")[0]}`;
    say(`REFUSE ${r.round} ${r.loan}: ${reason}; voting HOLD (own-data-unavailable)`);
    myVotes.delete(voteKey(r.round, r.loan)); // what is published is a hold: nothing from this round may authorise a signature
    await publish(myTopic as any, signer, { type: "vote", round: r.round, loan: r.loan, shock: String(r.snap?.kind ?? "none"), data: "refused: own-data-unavailable",
      refused: "own-data-unavailable", ens: myName, oracle: persona, vote: "hold", price, reason });
  };
  if (a.demo) {
    say(`DEMO MODE: accepted injected scenario "${r.snap.kind}" for ${r.round} (DEMO_SCENARIOS=1; scripted, not market data)`);
    return vote(r.snap.kind, r.loan, r.snap, r.round, { price: a.theirs, demo: true }).catch((e) => unavailable(e, a.theirs));
  }
  // live and within tolerance of my own read: off-local I vote on my own snapshot (prices, depth, volume all mine)
  say(`${r.round}: the lender agent's live median ${a.theirs} is within tolerance of my own ${a.mine} (${own!.source})`);
  return vote("live", r.loan, own!.snap ?? r.snap, r.round, { price: a.mine!, demo: false }).catch((e) => unavailable(e, a.mine!));
}

async function vote(kind: string, loanName: string, snap: Snapshot, round: string, basis: { price: number; demo: boolean }) {
  // a read that fails (RPC, mirror lag) is retried before anything is published; a real mismatch is refused as one
  let bound: Awaited<ReturnType<typeof boundLoan>> | { ok: false; problems: string[]; unreadable: true } = { ok: false, problems: [], unreadable: true };
  for (let i = 0; i < 3; i++) {
    bound = await boundLoan(loanName).catch((e) => ({ ok: false as const, problems: [`could not read the loan: ${String(e.message).split("\n")[0]}`], unreadable: true as const }));
    if (bound.ok) break;
    await sleep(3000);
  }
  if (!bound.ok) {
    const unreadable = "unreadable" in bound;
    const refused = unreadable ? "loan-unreadable" : "loan-record-mismatch";
    const reason = unreadable ? `${loanName}: ${bound.problems.join("; ")}` :
      `${loanName} ENS records do not match the lender agent's open message and the open transaction: ${bound.problems.join("; ")}`;
    say(`REFUSE ${round} ${loanName}: ${reason}; voting HOLD without asking the model`);
    if (kind !== "watch") await publish(myTopic as any, signer, { type: "vote", round, loan: loanName, shock: snap.kind, data: `refused: ${refused}`,
      refused, ens: myName, oracle: persona, vote: "hold", price: basis.price, reason });
    return null;
  }
  const loan = bound.loan;
  // a watch vote only on a loan whose escrow holds my key (a removed oracle watched loans keyed to the new committee)
  if (kind === "watch" && !bound.keyHasMe) { say(`${loanName}: its escrow does not hold my key: no watch vote`); return null; }
  // the timer's list can go stale while it works through it: a loan that closed meanwhile gets no watch vote
  if (kind === "watch" && !(await isOpen(loanName, loan.escrow))) { say(`${loanName} closed since the timer listed it: no watch vote`); return null; }
  const escrowBal = await hbarOf(loan.escrow);
  if (escrowBal <= 0) return null;
  const nowSec = Date.now() / 1000;
  // past maturity the question is not the market but whether the lenders were paid: the ledger answers it, so code decides
  const due = nowSec >= loan.maturitySec ? maturityVote({ nowSec, maturitySec: loan.maturitySec, repayment: await repaid(loan), debtUsdc: loan.debtUsdc }) : null;
  // the rule vote needs no market history: a failed history read must not cost a default its vote
  let history: Market | null = null;
  if (!due) {
    history = await marketNow().catch(async (e) => {
      const reason = `my 30-day market history could not be read (${String(e.message).split("\n")[0]}) and I have no earlier copy: hold (fail closed)`;
      say(`REFUSE ${round} ${loanName}: ${reason}`);
      if (kind !== "watch") await publish(myTopic as any, signer, { type: "vote", round, loan: loanName, shock: snap.kind, data: "refused: own-data-unavailable",
        refused: "own-data-unavailable", ens: myName, oracle: persona, vote: "hold", price: basis.price, reason });
      return null;
    });
    if (!history) return null;
  }
  const b: Ballot = due ? { oracle: persona, vote: due.vote, confidence: 1, reason: due.reason, llm: "rule (maturity)" }
    : await castVote(oracle!, { snap, market: history!, debtUsdc: loan.debtUsdc, collateralTinybar: escrowBal, liqLtv: loan.liqLtv,
      daysToMaturity: daysToMaturity(loan.maturitySec, nowSec) });
  myVotes.set(voteKey(round, loanName), { vote: b.vote, price: basis.price, demo: basis.demo, at: Date.now() });
  say(`${round} ${loanName} ${kind}: ${b.vote.toUpperCase()} conf=${b.confidence ?? "-"} (${b.llm ?? "-"}) at price ${basis.price} :: ${b.reason}`);
  const demoClock = due && earlyMaturityProblem(loan, false) ? "; maturity shorter than the term (demo clock, accepted in demo mode)" : "";
  await publish(myTopic as any, signer, { type: kind === "watch" ? "watch" : "vote", round, loan: loanName, shock: snap.kind,
    data: (basis.demo ? "injected scenario, accepted in demo mode" : kind === "watch" ? "live, my own read" : "live, checked against my own read") + demoClock, model, ens: myName, oracle: persona,
    vote: b.vote, price: basis.price, ...(due ? { rule: "maturity-default" } : {}), confidence: b.confidence, reason: b.reason, llm: b.llm });
  return b;
}

// A safety exit: checked on the network against this escrow (src/checks.ts oracleExitProblems). One exit per escrow: the one the
// lender agent's open message names once the loan is open, or the first one this oracle signed before that.
const signedExit = new Map<string, string>(); // escrow -> exit schedule this process signed
async function checkExit(r: any) {
  const s = scheduleFacts(await new ScheduleInfoQuery().setScheduleId(r.scheduleId).execute(client));
  if (s.executed) return [ALREADY_RAN];
  const esc = await escrowInfo(r.escrow);
  const open = await firstOpen(r.escrow);
  return exitCheck(s, { escrow: r.escrow, borrower: esc.borrower, keyInEscrow: esc.keyHasMe, nowSec: Date.now() / 1000,
    scheduleId: String(r.scheduleId), pinnedExit: open?.body?.exitSchedule ?? signedExit.get(r.escrow) ?? null });
}
// The inputs of src/checks.ts liquidationCheck, read from the network. Off-local the schedule is judged as of its consensus
// timestamp (mirror node): the escrow balance then, and the repayments up to then; an unreadable ledger throws (not signed).
// Locally there is no mirror node: the live balance, and the full owed legs.
async function checkLiquidation(r: any) {
  const vp = liquidateVoteProblem(myVotes, r.round, r.loan, Date.now());
  if (vp) return [vp];
  const schedule = liquidationScheduleFacts(await new ScheduleInfoQuery().setScheduleId(r.scheduleId).execute(client));
  if (schedule.executed) return [ALREADY_RAN]; // a late signer: nothing to check or sign
  let bound = await boundLoan(r.loan).catch(() => null);
  if (!bound?.ok) { await sleep(3000); bound = await boundLoan(r.loan); } // one retry for a transient read failure; a second failure throws (not signed)
  const facts = { round: r.round, loan: r.loan, votes: myVotes, schedule, keeper: dir.liquidator.account, bufferBps: KEEPER_BUFFER_BPS };
  if (!bound.ok) return liquidationCheck({ ...facts, nowMs: Date.now(), bound, balAtSchedule: 0, balNow: 0, repaidAtSchedule: null, repaidNow: null });
  const loan = bound.loan;
  const balNow = await hbarOf(loan.escrow);
  let balAtSchedule = balNow, repaidAtSchedule = null, repaidNow = null;
  if (mirrorBase) {
    const at = await scheduleCreatedAt(r.scheduleId);
    balAtSchedule = await hbarAt(loan.escrow, at);
    const must = <T,>(x: T | null, what: string) => { if (x === null) throw new Error(`the mirror node could not show the borrower's ${what}`); return x; };
    repaidAtSchedule = must(await repaid(loan, at), `repayments up to the schedule (${at})`);
    repaidNow = must(await repaid(loan), "repayments");
    say(`${r.scheduleId} created at ${at}: escrow then ${balAtSchedule} tinybar (now ${balNow}), still owed then ${repaidAtSchedule.remainingUsdc / 1e6} USDC`);
  }
  return liquidationCheck({ ...facts, nowMs: Date.now(), bound: { ok: true, loan, keyHasMe: bound.keyHasMe }, balAtSchedule, balNow, repaidAtSchedule, repaidNow });
}
const RAN = ALREADY_RAN; // a late signer: the threshold was met before this oracle got to it
async function sign(what: string, r: any, check: (r: any) => Promise<string[]>) {
  const why = await check(r).catch((e) => [`could not check: ${e.message}`]);
  if (why[0] === RAN) { say(`${what} ${r.scheduleId} already ran on the other signatures: nothing left to sign`); return; }
  if (why.length) {
    say(`REFUSE to sign ${what} ${r.scheduleId}: ${why.join("; ")}`);
    await publish(myTopic as any, signer, { type: "refused", what, loan: r.loan, schedule: String(r.scheduleId), ens: myName, why: why.join("; ") });
    return;
  }
  const res = await exec(`[${label}] ScheduleSign ${what} ${r.scheduleId} (own key, own process)`, new ScheduleSignTransaction().setScheduleId(r.scheduleId)
    .setTransactionId(TransactionId.generate(me.id)), [me.key]);
  if (what === "exit" && res.ok && !signedExit.has(r.escrow)) signedExit.set(r.escrow, String(r.scheduleId));
  await publish(myTopic as any, signer, { type: "signed", what, loan: r.loan, round: r.round, schedule: String(r.scheduleId), ens: myName, status: res.status });
}

// ---- timer: every open loan in ENS, live data ----
const WATCH = Number(process.env.WATCH_SECONDS ?? (network === "local" ? 0 : 300));
const stagger = Number(process.env.ORACLE_INDEX ?? 0) * 20_000; // the public price API rate-limits; oracles take turns
let nextWatch = Date.now() + (WATCH ? WATCH * 1000 + stagger : Infinity), watchNo = 0;
/** Closed once the exit ran or the loan was liquidated. The escrow then holds at most the exit's fee reserve, which is
 *  checked first because the mirror node can index the exit's execution some seconds after the balance moved. */
async function isOpen(name: string, escrow: string) {
  if ((await hbarOf(escrow).catch(() => 0)) <= EXIT_FEE_RESERVE) return false;
  const exitId = await text(name, "hedera.exitSchedule");
  return !(exitId && (await scheduleSignatures(exitId).then((s) => !!s.executedAt || s.deleted).catch(() => false)));
}
let wasMember = dir.committee.members.some((m) => m.name === myName);
/** committee.members (null: unreadable or invalid, e.g. blanked mid-run: unknown, never "removed") and committee.retired. */
async function mySeat(keyedOpenLoans: number | null) {
  const members = await resolveDirectory({ network, pub }).then((d) => { dir = d; return d.committee.members.map((m) => labelOf(m.name)); }).catch(() => null);
  const retired = await pub.getEnsText({ name: `committee.${parent}`, key: KEY.retired, universalResolverAddress: UNIVERSAL_RESOLVER })
    .then((v) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)).catch(() => null);
  if (members?.includes(label)) wasMember = true;
  return seatDecision({ label, members, retired, wasMember, keyedOpenLoans });
}
async function watch() {
  const open: { name: string; escrow: string }[] = [];
  // a failed read (ENS, mirror node) makes the list uncertain: then a removed oracle does not stop on it (see mySeat)
  let unsure = false;
  const read = (name: string, key: string) => pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => { unsure = true; return null; });
  for (let n = 1, miss = 0; miss < 3 && n < 200; n++) {
    const name = `loan-${n}.${parent}`;
    const [escrow, net] = await Promise.all([read(name, "hedera.escrow"), read(name, "hedera.network")]);
    if (!escrow) { miss++; continue; }
    miss = 0;
    if (net !== network) continue;
    const bal = await hbarOf(escrow).catch(() => { unsure = true; return 0; });
    if (bal <= EXIT_FEE_RESERVE) continue;
    if (await isOpen(name, escrow)) open.push({ name, escrow }); // vote() binds the records before it votes
  }
  // which open loans' escrows hold my key (a failed read: unknown, so the count is unknown too)
  let keyed: string[] | null = unsure ? null : [];
  for (const o of open) {
    if (!keyed) break;
    const has = await escrowInfo(o.escrow).then((e) => e.keyHasMe).catch(() => null);
    if (has === null) { keyed = null; break; }
    if (has) keyed.push(o.name);
  }
  const seat = await mySeat(keyed ? keyed.length : null);
  if (seat.stop) { say(seat.why); process.exit(0); }
  if (!seat.why.startsWith("seated")) say(`timer: ${seat.why}`);
  if (!open.length) { say("timer: no open loans in ENS"); return; }
  const snap = await ownLive().catch((e) => { say(`timer: no watch votes: ${e.message}`); return null; });
  if (!snap) return;
  watchNo++;
  for (const { name } of open) await vote("watch", name, snap, `watch-${watchNo}`, { price: median(Object.values(snap.venues)), demo: false }); // skips loans not keyed to me
}

for (;;) {
  try {
    for (const m of await readTopic(lenderTopic, cursor)) {
      cursor = Math.max(cursor, m.seq);
      const r = m.body;
      if (r.type === "directory") dir = await resolveDirectory({ network, pub }); // the lender agent says ENS changed
      else if (r.type === "sign-exit" && r.signers?.includes(label)) await sign("exit", r, checkExit);
      else if (r.type === "open" && typeof r.openTx === "string") await openTx(r.openTx).catch(() => null); // locally the record is gone after ~3 min: read it now
      else if (r.type === "round" && r.members?.includes(label)) await round(r);
      else if (r.type === "sign-liquidation" && r.signers?.includes(label)) await sign("liquidation", r, checkLiquidation);
      else if (r.type === "stop" && (!r.who || r.who.includes(label))) {
        // the lender agent's hot key must not be able to silence the committee: outside demo mode only the operator stops an oracle
        if (DEMO) { say("stopped by the lender agent's topic (demo mode)"); process.exit(0); }
        say(`ignored a "stop" message on the lender agent's topic (#${m.seq}): honoured only in demo mode (DEMO_SCENARIOS=1)`);
      }
    }
    if (Date.now() >= nextWatch) { nextWatch = Date.now() + WATCH * 1000; await watch(); }
  } catch (e: any) { say(`error (continuing): ${e.message.split("\n")[0]}`); }
  await sleep(network === "local" ? 1000 : 3000);
}
