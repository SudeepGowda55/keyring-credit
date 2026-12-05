// One oracle, as its own process with only its own key. The coordinator (src/coordinator.ts startOracle) starts it with a clean
// env: its own account and key, the LLM key, NO_DOTENV=1. By hand: NO_DOTENV=1 plus that env, then `npm run oracle -- <label> <persona>`.
// It learns everything from ENS and Hedera, never from the process that started it:
//   - who it is: <label>.<parent> in ENS must publish this process's own public key, or it refuses to start;
//   - where requests come from: the lender agent's HCS topic, as ENS names it;
//   - what a loan is: the loan-N.<parent> records the lender agent wrote (escrow, debt, liquidation LTV).
// It answers three kinds of request from the lender agent's topic, and runs its own timer:
//   sign-exit         checks the borrower's safety exit on the network, then adds its signature (ScheduleSign)
//   round             votes on a market snapshot, and posts the vote to its own HCS topic. A snapshot labelled live is checked
//                     against this oracle's OWN market read first (more than 3% apart: it votes hold and says why); an injected
//                     scenario (wick, wash, crash) is accepted only if this process was started with DEMO_SCENARIOS=1
//   sign-liquidation  if it voted liquidate on that loan in that round (and recently), recomputes the transfer from its own
//                     price and the loan's ENS records (token, owed legs) and only then signs it
//   timer (WATCH_SECONDS) re-checks every open loan in ENS against live market data and posts a "watch" vote
// Started by the coordinator it gets a clean env and does not read .env (NO_DOTENV=1); it refuses to start if it can see any
// signing key other than its own.
import { AccountInfoQuery, KeyList, PublicKey, ScheduleInfoQuery, ScheduleSignTransaction, TransactionId } from "@hashgraph/sdk";
import { client, exec, hbarOf, log, network, operator, sleep } from "../hedera.ts";
import { ensParent, ensPublic, KEY, resolveDirectory, UNIVERSAL_RESOLVER, type Directory } from "../ens.ts";
import { publish } from "../hcs.ts";
import { readTopic, lastSeq } from "../bus.ts";
import { castVote, oracleNamed, type Ballot } from "./oracles.ts";
import { admitSnapshot, liveSnapshot, marketInputs, median, type Market, type Snapshot } from "../market.ts";
import { daysToMaturity, liquidateVoteProblem, liquidationPlan, liquidationProblems, MAX_SCHEDULE_SECONDS, parseOwed, voteKey, type CastVote } from "../math.ts";
import { isSecretEnv, LLM_KEY_ENV, OWN_KEY_ENV } from "../coordinator.ts";
import { KEEPER_BUFFER_BPS } from "./liquidator.ts";
import { EXIT_FEE_RESERVE, scheduleSignatures } from "../protocol.ts";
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
let cursor = await lastSeq(lenderTopic);
say(`up as ${myName} (${persona}, ${me.id}), ENS key matches; env holds no other key${process.env.NO_DOTENV === "1" ? ", .env not read" : ""}; ` +
  `${DEMO ? "DEMO MODE: injected scenarios accepted and labelled as such" : "injected scenarios refused"}; listening on ${dir.lender.name}'s topic ${lenderTopic} from #${cursor}; votes go to ${myTopic}`);
console.log("READY");

let market: Market | null = null, marketAt = 0;
const marketNow = async () => { if (!market || Date.now() - marketAt > 30 * 60_000) { market = await marketInputs(); marketAt = Date.now(); } return market; };
const text = (name: string, key: string) => pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
// A loan as the lender agent recorded it in ENS at open. Records from before loan.maturity / loan.usdcToken / loan.owed existed
// are not loans this oracle acts on.
async function loanFromEns(name: string) {
  const [escrow, debt, liq, mat, net, token, owed] = await Promise.all([text(name, "hedera.escrow"), text(name, "loan.debtUsdc"), text(name, "terms.liqLtv"),
    text(name, "loan.maturity"), text(name, "hedera.network"), text(name, "loan.usdcToken"), text(name, "loan.owed")]);
  if (!escrow || !debt || !liq || !(Number(mat) > 0) || !token || net !== network) return null;
  return { name, escrow, debtUsdc: Number(debt), liqLtv: Number(liq), maturitySec: Number(mat), usdcToken: token, owed: parseOwed(owed) };
}
const myVotes = new Map<string, CastVote>(); // round|loan -> my vote, the price it was cast at, whether it was an injected scenario, when

// This oracle's own market read, to check a snapshot labelled live against: live CoinGecko off-local (cached 5 min, oracles
// staggered: the public API rate-limits), the same dated fixture the run uses locally (there is no live data in a local run).
const LIVE_PRICES = process.env.PRICE_SOURCE === "coingecko";
let ownSnap: { snap: Snapshot; at: number } | null = null;
async function ownLive() {
  if (!ownSnap || Date.now() - ownSnap.at > 300_000) {
    await sleep(Number(process.env.ORACLE_INDEX ?? 0) * 4000);
    ownSnap = { snap: await liveSnapshot(), at: Date.now() };
  }
  return ownSnap.snap;
}
async function ownMarket(): Promise<{ median: number; source: string; snap: Snapshot | null }> {
  if (!LIVE_PRICES) { const m = await marketNow(); return { median: m.spot, source: `fixture close ${m.spot}`, snap: null }; }
  const snap = await ownLive();
  return { median: median(Object.values(snap.venues)), source: `own CoinGecko read ${snap.source?.slice(-17) ?? ""}`, snap };
}

// A round from the lender agent's topic: admit the snapshot (or refuse it, voting hold), then vote.
async function round(r: any) {
  const live = r.snap?.kind === "live";
  const own = live ? await ownMarket().catch((e) => { say(`could not read my own market data: ${e.message}`); return null; }) : null;
  const a = admitSnapshot(r.snap, { demo: DEMO, ownMedian: own?.median, ownSource: own?.source });
  if (!a.ok) {
    say(`REFUSE ${r.round} ${r.loan}: ${a.reason}; voting HOLD without asking the model`);
    await publish(myTopic as any, signer, { type: "vote", round: r.round, loan: r.loan, shock: String(r.snap?.kind ?? "none"), data: `refused: ${a.refused}`,
      refused: a.refused, ens: myName, oracle: persona, vote: "hold", reason: a.reason });
    return;
  }
  if (a.demo) {
    say(`DEMO MODE: accepted injected scenario "${r.snap.kind}" for ${r.round} (DEMO_SCENARIOS=1; scripted, not market data)`);
    return vote(r.snap.kind, r.loan, r.snap, r.round, { price: a.theirs, demo: true });
  }
  // live and within tolerance of my own read: off-local I vote on my own snapshot (prices, depth, volume all mine)
  say(`${r.round}: the lender agent's live median ${a.theirs} is within tolerance of my own ${a.mine} (${own!.source})`);
  return vote("live", r.loan, own!.snap ?? r.snap, r.round, { price: a.mine!, demo: false });
}

async function vote(kind: string, loanName: string, snap: Snapshot, round: string, basis: { price: number; demo: boolean }) {
  const loan = await loanFromEns(loanName);
  if (!loan) { say(`no complete ENS record for ${loanName} on ${network} (escrow, debt, maturity, token): not voting`); return null; }
  // the timer's list can go stale while it works through it: a loan that closed meanwhile gets no watch vote
  if (kind === "watch" && !(await isOpen(loanName, loan.escrow))) { say(`${loanName} closed since the timer listed it: no watch vote`); return null; }
  const escrowBal = await hbarOf(loan.escrow);
  if (escrowBal <= 0) return null;
  const ctx = { snap, market: await marketNow(), debtUsdc: loan.debtUsdc, collateralTinybar: escrowBal, liqLtv: loan.liqLtv,
    daysToMaturity: daysToMaturity(loan.maturitySec, Date.now() / 1000) };
  const b: Ballot = await castVote(oracle!, ctx);
  myVotes.set(voteKey(round, loanName), { vote: b.vote, price: basis.price, demo: basis.demo, at: Date.now() });
  say(`${round} ${loanName} ${kind}: ${b.vote.toUpperCase()} conf=${b.confidence ?? "-"} (${b.llm ?? "-"}) :: ${b.reason}`);
  await publish(myTopic as any, signer, { type: kind === "watch" ? "watch" : "vote", round, loan: loanName, shock: snap.kind,
    data: basis.demo ? "injected scenario, accepted in demo mode" : kind === "watch" ? "live, my own read" : "live, checked against my own read", model, ens: myName, oracle: persona,
    vote: b.vote, confidence: b.confidence, reason: b.reason, llm: b.llm });
  return b;
}

// the escrow's key must include this oracle (inside the committee KeyList), and the exit may only pay the borrower the escrow stakes to
function hasKey(k: unknown): boolean {
  if (k instanceof PublicKey) return k.toStringRaw() === myRaw;
  if (k instanceof KeyList) return k.toArray().some(hasKey);
  return false;
}
const acctNum = (x: any) => `0.0.${x?.accountNum?.toString()}`;
async function checkExit(r: any) {
  const s = await new ScheduleInfoQuery().setScheduleId(r.scheduleId).execute(client);
  const esc = await new AccountInfoQuery().setAccountId(r.escrow).execute(client);
  const body = s.schedulableTransactionBody?.cryptoTransfer;
  const legs = (body?.transfers?.accountAmounts ?? []).map((x) => ({ acct: acctNum(x.accountID), amount: Number(x.amount) }));
  const borrower = esc.stakingInfo?.stakedAccountId?.toString();
  const why: string[] = [];
  if (!hasKey(esc.key)) why.push("my key is not in this escrow's key");
  if (s.adminKey) why.push("exit has an admin key");
  if (!s.waitForExpiry) why.push("exit does not wait for expiry");
  if (s.executed) return [RAN];
  if (s.deleted) why.push("exit deleted");
  if (s.payerAccountId?.toString() !== r.escrow) why.push("exit is not paid by the escrow");
  if ((s.expirationTime?.seconds.toNumber() ?? 0) - Date.now() / 1000 > MAX_SCHEDULE_SECONDS) why.push("exit is too far out");
  if (body?.tokenTransfers?.length || legs.length !== 2) why.push("exit moves more than escrow HBAR to one account");
  const out = legs.find((l) => l.amount < 0), into = legs.find((l) => l.amount > 0);
  if (!out || !into || out.acct !== r.escrow || into.acct !== borrower || out.amount !== -into.amount) why.push(`exit pays ${into?.acct}, the escrow stakes to ${borrower}`);
  return why;
}
async function checkLiquidation(r: any) {
  const vp = liquidateVoteProblem(myVotes, r.round, r.loan, Date.now());
  if (vp) return [vp];
  const mine = myVotes.get(voteKey(r.round, r.loan))!;
  const loan = await loanFromEns(r.loan);
  if (!loan) return [`no complete ENS record for ${r.loan}`];
  if (!loan.owed) return [`ENS loan.owed for ${r.loan} is missing or malformed`];
  const s = await new ScheduleInfoQuery().setScheduleId(r.scheduleId).execute(client);
  const esc = await new AccountInfoQuery().setAccountId(loan.escrow).execute(client);
  const body = s.schedulableTransactionBody?.cryptoTransfer;
  const legs = (xs: any[] | null | undefined) => (xs ?? []).map((x) => ({ acct: acctNum(x.accountID), amount: Number(x.amount) }));
  const tokens = (body?.tokenTransfers ?? []).map((t) => ({ token: `0.0.${t.token?.tokenNum?.toString()}`, transfers: legs(t.transfers), nfts: t.nftTransfers?.length ?? 0 }));
  const borrower = esc.stakingInfo?.stakedAccountId?.toString() ?? "", keeper = dir.liquidator.account;
  const bal = await hbarOf(loan.escrow);
  // the seizure is priced from what this oracle voted on: the injected scenario in demo mode, its own median for a live round
  const plan = liquidationPlan({ debtUsdc: loan.debtUsdc, escrowTinybar: bal, price: mine.price, bufferBps: KEEPER_BUFFER_BPS });
  if (!hasKey(esc.key)) return ["my key is not in this escrow's key"];
  if (s.executed) return [RAN];
  const why = s.deleted ? ["deleted"] : [];
  why.push(...liquidationProblems({ hbar: legs(body?.transfers?.accountAmounts), tokens, escrow: loan.escrow, escrowBal: bal, keeper, borrower,
    seize: plan.seize, exact: mine.demo, usdcToken: loan.usdcToken, owed: loan.owed, debtUsdc: loan.debtUsdc }));
  return why;
}
const RAN = "already-ran"; // a late signer: the threshold was met before this oracle got to it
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
async function watch() {
  const open: string[] = [];
  for (let n = 1, miss = 0; miss < 3 && n < 200; n++) {
    const name = `loan-${n}.${parent}`;
    const l = await loanFromEns(name);
    if (!l) { if (!(await text(name, "hedera.escrow"))) miss++; else miss = 0; continue; }
    miss = 0;
    if (await isOpen(name, l.escrow)) open.push(name);
  }
  if (!open.length) { say("timer: no open loans in ENS"); return; }
  const snap = await ownLive();
  watchNo++;
  for (const name of open) await vote("watch", name, snap, `watch-${watchNo}`, { price: median(Object.values(snap.venues)), demo: false });
}

for (;;) {
  try {
    for (const m of await readTopic(lenderTopic, cursor)) {
      cursor = Math.max(cursor, m.seq);
      const r = m.body;
      if (r.type === "directory") dir = await resolveDirectory({ network, pub }); // the lender agent says ENS changed
      else if (r.type === "sign-exit" && r.signers?.includes(label)) await sign("exit", r, checkExit);
      else if (r.type === "round" && r.members?.includes(label)) await round(r);
      else if (r.type === "sign-liquidation" && r.signers?.includes(label)) await sign("liquidation", r, checkLiquidation);
      else if (r.type === "stop" && (!r.who || r.who.includes(label))) { say("stopped by the lender agent's topic"); process.exit(0); }
    }
    if (Date.now() >= nextWatch) { nextWatch = Date.now() + WATCH * 1000; await watch(); }
  } catch (e: any) { say(`error (continuing): ${e.message.split("\n")[0]}`); }
  await sleep(network === "local" ? 1000 : 3000);
}
