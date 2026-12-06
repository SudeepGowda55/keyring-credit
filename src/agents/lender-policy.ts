// What the long-running lender agent (src/agents/lender-node.ts) decides, as pure functions: no network, no keys, no env.
// The node feeds them what it read from ENS, HCS and the mirror node, acts on the answer, and logs every answer to its
// own HCS topic. Kept separate from the node so the decisions are unit-tested (test/lender-node.test.ts) without a network.
// Shared with the oracles, so the lender agent only opens rounds the oracles can act on: src/checks.ts (maturityVote: what counts
// as a default; liquidationGateProblem: the code gate an oracle applies before it signs) and src/math.ts (seizurePrice).
import { ltvOf, parseOwed, PRICE_TOLERANCE, seizurePrice, type Owed } from "../math.ts";
import { liquidationGateProblem, maturityVote, type Repayment } from "../checks.ts";

export const labelOf = (name: string) => name.split(".")[0];
/** Mirror-node consensus timestamp ("1796497852.132041395") in seconds. */
export const consensusSec = (at: string | number) => Number(at);

// ---------- a loan, as the lender agent recorded it: ENS loan-N text records + the HCS "open" message they point at ----------

/** Every ENS text record of a loan-N name the node reads: what loanFromRecords needs plus what bindLoan compares (terms.*). */
export const LOAN_KEYS = ["hedera.network", "hedera.escrow", "hedera.exitSchedule", "terms.ltv", "terms.liqLtv", "terms.apr", "terms.termDays",
  "loan.debtUsdc", "loan.borrower", "loan.maturity", "loan.usdcToken", "loan.owed", "hcs.topic", "hcs.sequence"] as const;

export type LoanView = {
  name: string; escrow: string; exitSchedule: string | null; borrower: string; debtUsdc: number; liqLtv: number; maturitySec: number;
  usdcToken: string; owed: Owed; topic: string; sequence: number;
};
/** The ENS records of loan-N.<parent>, or why this node does not treat the name as one of its loans. */
/** `foreign`: definitely not this node's loan (another network or another lender agent's topic); otherwise the records may still
 *  be incomplete or unreadable, so the caller tries again later. */
export function loanFromRecords(name: string, r: Record<string, string | null | undefined>, o: { network: string; myTopic: string }):
  { ok: true; loan: LoanView } | { ok: false; why: string; foreign?: boolean } {
  if (!r["hedera.escrow"]) return { ok: false, why: "no hedera.escrow record" };
  if (r["hedera.network"] !== o.network) return { ok: false, foreign: !!r["hedera.network"], why: `a loan on ${r["hedera.network"] ?? "no network"}, not ${o.network}` };
  if (r["hcs.topic"] !== o.myTopic) return { ok: false, foreign: !!r["hcs.topic"], why: `recorded on topic ${r["hcs.topic"] ?? "none"}, not this lender agent's ${o.myTopic} (an earlier run's loan)` };
  const debt = Number(r["loan.debtUsdc"]), liq = Number(r["terms.liqLtv"]), mat = Number(r["loan.maturity"]), seq = Number(r["hcs.sequence"]);
  const owed = parseOwed(r["loan.owed"]);
  if (!(Number.isInteger(debt) && debt > 0)) return { ok: false, why: "loan.debtUsdc missing or not a positive integer" };
  if (!(liq > 0 && liq < 1)) return { ok: false, why: "terms.liqLtv missing or outside (0, 1)" };
  if (!(mat > 0)) return { ok: false, why: "loan.maturity missing" };
  if (!r["loan.usdcToken"] || !r["loan.borrower"]) return { ok: false, why: "loan.usdcToken or loan.borrower missing" };
  if (!owed) return { ok: false, why: "loan.owed missing or malformed" };
  if (owed.reduce((s, l) => s + l.amount, 0) !== debt) return { ok: false, why: "loan.owed legs do not add up to loan.debtUsdc" };
  if (!(Number.isInteger(seq) && seq > 0)) return { ok: false, why: "hcs.sequence missing" };
  return { ok: true, loan: { name, escrow: r["hedera.escrow"]!, exitSchedule: r["hedera.exitSchedule"] ?? null, borrower: r["loan.borrower"]!,
    debtUsdc: debt, liqLtv: liq, maturitySec: mat, usdcToken: r["loan.usdcToken"]!, owed, topic: r["hcs.topic"]!, sequence: seq } };
}

export type OpenRecord = { label: string; escrow: string; exitSchedule: string; committee: string[]; threshold: number; ensBlock: string | null };
/** The "open" message at hcs.sequence: the committee whose keys the escrow was built from (not today's ENS committee). */
export function openFromMessage(body: any, loan: { escrow: string; exitSchedule: string | null }): { ok: true; open: OpenRecord } | { ok: false; why: string } {
  if (body?.type !== "open") return { ok: false, why: `message at hcs.sequence is "${body?.type ?? "unreadable"}", not "open"` };
  if (body.escrow !== loan.escrow) return { ok: false, why: `open message names escrow ${body.escrow}, ENS records ${loan.escrow}` };
  if (loan.exitSchedule && body.exitSchedule !== loan.exitSchedule) return { ok: false, why: `open message names exit ${body.exitSchedule}, ENS records ${loan.exitSchedule}` };
  const committee: string[] = Array.isArray(body.ens?.committee) ? body.ens.committee.map(String) : [];
  const threshold = Number(body.ens?.threshold);
  if (!committee.length || !(Number.isInteger(threshold) && threshold >= 1 && threshold <= committee.length))
    return { ok: false, why: "open message has no committee or no usable threshold" };
  return { ok: true, open: { label: String(body.loan ?? ""), escrow: body.escrow, exitSchedule: body.exitSchedule, committee, threshold,
    ensBlock: body.ens?.block ? String(body.ens.block) : null } };
}

// ---------- the oracles' watch votes: a trigger to open a round, never an authority to sign ----------

export type WatchMsg = { member: string; at: number; body: any }; // member = the label whose own topic carried it
/** Members of the loan's committee whose LATEST watch vote on this loan, newer than `sinceSec` and inside the window, is
 *  "liquidate". A later hold from the same member cancels its earlier liquidate. Each oracle numbers its watch rounds itself
 *  (watch-1, watch-2, ...), so votes are matched by loan and time, not by round name. Two such members (the loan's threshold)
 *  make the lender agent open a normal live round; only that round's votes can authorise a signature. */
export function watchTrigger(msgs: WatchMsg[], o: { loan: string; members: string[]; threshold: number; nowSec: number; windowSec: number; sinceSec: number }) {
  const latest = new Map<string, WatchMsg>();
  for (const m of msgs) {
    if (m.body?.type !== "watch" || m.body.loan !== o.loan || !o.members.includes(m.member)) continue;
    if (m.at <= o.sinceSec || m.at < o.nowSec - o.windowSec || m.at > o.nowSec + 60) continue;
    const prev = latest.get(m.member);
    if (!prev || m.at > prev.at) latest.set(m.member, m);
  }
  const liquidate = [...latest.values()].filter((m) => m.body.vote === "liquidate").map((m) => m.member).sort();
  return { fire: liquidate.length >= o.threshold, liquidate, seen: [...latest.keys()].sort() };
}

// ---------- the per-loan decision, every evaluation ----------

export const DEFAULTS = {
  evalMinutes: 15, // how often the node prices every open loan itself
  margin: 0.1, // open a round once the median LTV is within 10% of the liquidation line (ltv >= liqLtv x 0.9)
  roundCooldownMinutes: 30, // at most one self-opened round per loan per this long (a watch trigger or maturity waits for it too)
  watchWindowMinutes: 20, // watch votes older than this do not count
  exitLeadSeconds: 600, // no liquidation when the exit is due within 10 min: the exit wins, and a schedule may not gather signatures in time
  minHbar: 0.1, // the node stops (and says so) below this balance
};
export const nearLine = (ltv: number, liqLtv: number, margin: number) => ltv >= liqLtv * (1 - margin);

export type LoanInput = {
  open: boolean; ltv: number | null; liqLtv: number; nowSec: number; maturitySec: number; debtUsdc: number;
  repayment: Repayment | null; // what the borrower paid back on THIS loan, per lender (src/protocol.ts loanRepayment); null: unreadable or not read
  watch: { fire: boolean; liquidate: string[] };
  lastRoundSec: number; pendingSchedule: boolean; exitExpirySec: number | null; keeperShortBy: number;
};
export type Decision = { act: "none" | "round"; trigger?: "maturity" | "watch" | "near-line"; why: string };
export function decideLoan(x: LoanInput, cfg = DEFAULTS): Decision {
  if (!x.open) return { act: "none", why: "closed (escrow emptied or exit ran)" };
  if (x.pendingSchedule) return { act: "none", why: "a liquidation schedule is already waiting for oracle signatures" };
  if (x.exitExpirySec !== null && x.exitExpirySec - x.nowSec < cfg.exitLeadSeconds)
    return { act: "none", why: `the safety exit is due in ${Math.max(0, Math.round(x.exitExpirySec - x.nowSec))} s: the exit returns the collateral, no new round` };
  const cooling = x.nowSec - x.lastRoundSec < cfg.roundCooldownMinutes * 60;
  const ltvTxt = x.ltv === null ? "LTV unknown (no price)" : `LTV ${x.ltv.toFixed(3)} vs line ${x.liqLtv}`;
  // the oracles' own rule for a default (src/checks.ts maturityVote): matured, and the ledger shows the lenders not paid in full
  const mv = maturityVote({ nowSec: x.nowSec, maturitySec: x.maturitySec, repayment: x.repayment, debtUsdc: x.debtUsdc });
  let trigger: Decision["trigger"], why = "";
  if (mv?.vote === "liquidate") { trigger = "maturity"; why = mv.reason; }
  else if (x.watch.fire) { trigger = "watch"; why = `watch votes to liquidate from ${x.watch.liquidate.join(" + ")}; ${ltvTxt}`; }
  else if (x.ltv !== null && nearLine(x.ltv, x.liqLtv, cfg.margin)) { trigger = "near-line"; why = `${ltvTxt}: within ${cfg.margin * 100}% of the line`; }
  if (!trigger) return { act: "none", why: mv ? `${mv.reason} (${ltvTxt})` : `${ltvTxt}, not within ${cfg.margin * 100}% of it: healthy` };
  if (cooling) return { act: "none", trigger, why: `${why}; but a round on this loan ran ${Math.round((x.nowSec - x.lastRoundSec) / 60)} min ago (cooldown ${cfg.roundCooldownMinutes} min)` };
  if (x.keeperShortBy > 0) return { act: "none", trigger, why: `${why}; but the keeper's USDC float is ${x.keeperShortBy} micro-USDC short of the debt, so a liquidation could not pay the lenders` };
  return { act: "round", trigger, why };
}

/** After a round: schedule the liquidation only if the committee voted it with enough signers AND the oracles' own code gate
 *  (src/checks.ts liquidationGateProblem: breach at this price, or matured with the lenders not paid in full) passes at the round's
 *  median. The schedule then pays each lender only its unpaid rest (liquidationLegs). */
export function afterRound(o: { decision: string; signers: string[]; threshold: number; debtUsdc: number; escrowTinybar: number; price: number;
  liqLtv: number; nowSec: number; maturitySec: number; repayment: Repayment | null }) {
  const gate = liquidationGateProblem(o);
  if (o.decision !== "liquidate") return { liquidate: false, gate: gate === null, why: `committee decision ${o.decision}` };
  if (o.signers.length < o.threshold) return { liquidate: false, gate: gate === null, why: `only ${o.signers.length} of ${o.threshold} needed liquidate votes` };
  if (gate) return { liquidate: false, gate: false, why: `committee voted liquidate but the code gate refuses: ${gate}` };
  return { liquidate: true, gate: true, why: `committee ${o.signers.join(" + ")} voted liquidate and the code gate agrees` };
}

/** The price the seizure is sized at. Each oracle refuses a seizure LARGER than its own plan (priced at its own median) and
 *  accepts one somewhat smaller (math.ts liquidationProblems). If every signer published its price in its vote, size at the
 *  highest of them (math.ts seizurePrice: no signer is asked to seize more than its own price implies). Oracles that publish no
 *  price: size at the lender's own median x (1 + PRICE_TOLERANCE / 2), which every signer whose own median is within about
 *  -1.6% / +1.5% of the lender's accepts. */
export function seizePrice(lenderMedian: number, ballots: { label: string; vote: string; price?: unknown }[], signers: string[]) {
  const p = seizurePrice(ballots, signers);
  return p !== null ? { price: p, basis: "highest signer price" } : { price: lenderMedian * (1 + PRICE_TOLERANCE / 2), basis: `own median x ${1 + PRICE_TOLERANCE / 2} (signers published no price)` };
}

/** The USDC legs a liquidation pays: each lender's unpaid rest when the ledger was read, the full owed legs when it could not be.
 *  The oracles require exactly the rest as of the schedule's creation (src/checks.ts liquidationCheck); the full legs only
 *  locally, where there is no mirror node: off-local an oracle that cannot read the ledger does not sign. */
export function liquidationLegs(owed: Owed, repayment: Repayment | null): { legs: Owed; debtUsdc: number } {
  const legs = repayment ? repayment.remaining : owed;
  return { legs, debtUsdc: legs.reduce((s, l) => s + l.amount, 0) };
}

/** After liquidate() returns: ran (nothing pending); announced but not yet signed (pending until the schedule expires, no new
 *  round on this loan meanwhile); or `stale`: never announced because HBAR or a repayment kept landing between the lender
 *  agent's read and the schedule's consensus. A stale schedule can never be signed, so nothing is pending and the round
 *  cooldown is cleared: the loan is tried again at the next poll, not 30 minutes later. */
export function afterLiquidation(o: { executedAt: string | null; stale: string[] | null; scheduleId: string; nowSec: number }):
  { pending: { id: string; until: number } | null; retryNow: boolean } {
  if (o.executedAt) return { pending: null, retryNow: false };
  if (o.stale) return { pending: null, retryNow: true };
  return { pending: { id: o.scheduleId, until: o.nowSec + 1800 }, retryNow: false }; // an unsigned schedule expires in 30 min
}

export const ltvAt = (debtUsdc: number, escrowTinybar: number, price: number) => escrowTinybar > 0 && price > 0 ? ltvOf(debtUsdc, escrowTinybar, price) : null;

/** An env name that holds a signing key or other secret: stripped from every agent process's env (src/coordinator.ts). */
export const isSecretEnv = (k: string) => /(_PK|_KEY|PRIVATE_KEY|SECRET|MNEMONIC|PASSWORD|TOKEN)$/i.test(k) && k !== "USDC_TOKEN_ID";
/** Which env names an agent process may hold: its own operator key and, for the lender node, the keeper's key. */
export function foreignSecrets(env: Record<string, string | undefined>, allowed: string[], isSecret: (k: string) => boolean) {
  return Object.keys(env).filter((k) => env[k] && isSecret(k) && !allowed.includes(k)).sort();
}
