// What happened to a loan after it opened, read from Hedera only (mirror node). Shared by the run page's live ENS panel
// (web/src/ensLive.ts) and the A2A loan skill (web/api/a2a/[agent].ts). Plain ESM so the browser bundle, the Vercel function and
// node --test all import the same file.
//
// A loan-N.<parent> ENS record is final at open (escrow, exit schedule, debt and owed as of opening). Its outcome is joined here from:
//   - the lender topic, read forward from the loan's own open message (hcs.topic + hcs.sequence in ENS): the open message gives the
//     run's alias for the loan ("loan-3") and must name the same escrow; sign-liquidation / decision messages name the ENS loan;
//     repaid messages name the alias, so they count only until the next open message with the same alias (aliases repeat across runs)
//   - the liquidator topic: the liquidation message whose schedule the lender topic tied to this ENS loan
//   - the exit schedule: it counts as the outcome only if its scheduled transfer SUCCEEDED (an exit that comes due against an emptied
//     escrow also executes, and fails harmlessly with INSUFFICIENT_PAYER_BALANCE)
//   - the escrow account now (balance, deleted), which alone cannot tell outcomes apart: closed escrows are swept and deleted.

export const EXIT_RESERVE_HBAR = 0.05; // the exit leaves this much in the escrow for its own fee

const utf8 = (b64) => { try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))); } catch { return null; } };
/** mirror-node topic message -> { topic, seq, ts, body } (body null when it is not JSON) */
export const fromMirror = (m) => ({ topic: m.topic_id, seq: Number(m.sequence_number), ts: String(m.consensus_timestamp), body: utf8(m.message) });
export const tsIso = (ts) => new Date(Number(String(ts).split(".")[0]) * 1000).toISOString();
export const txUrl = (network, ts) => `https://hashscan.io/${network}/transaction/${ts}`;
const short = (iso) => iso.replace(/\.\d+Z$/, "Z").replace("T", " ").replace("Z", " UTC");
const n6 = (x) => Math.round(Number(x) * 1e6) / 1e6;

/** run alias -> ENS loan name, from round messages (round id + ENS loan) paired with committee messages (same round id + alias) */
export function aliasToEns(msgs) {
  const ensOfRound = new Map(), out = new Map();
  for (const m of msgs) if (m.body?.type === "round" && m.body.round && /\./.test(m.body.loan ?? "")) ensOfRound.set(m.body.round, m.body.loan);
  for (const m of msgs) if (m.body?.type === "committee" && m.body.round && ensOfRound.has(m.body.round) && m.body.loan && !/\./.test(m.body.loan)) out.set(m.body.loan, ensOfRound.get(m.body.round));
  return out;
}

/**
 * The decision, with no I/O. lender: lender-topic messages from the loan's open message on (ascending); liquidator: liquidator-topic
 * messages from the open on; exit / liquidationRun: { ts, result } of the scheduled transfer when it executed; account: escrow now.
 */
export function decideOutcome({ ensName, escrow, openSeq, network = "testnet", maturity = null, now = Date.now(), lender = [], liquidator = [], account = null, exit = null, liquidationRun = null }) {
  const open = lender.find((m) => m.seq === openSeq && m.body?.type === "open");
  const alias = open && open.body.escrow === escrow ? String(open.body.loan) : null;
  const escrowNow = account ? { hbar: account.hbar, deleted: !!account.deleted } : null;
  const base = { ensName, alias, escrow, escrowNow, openOk: !!alias };
  if (!open) return { ...base, kind: "unknown", text: `the open message (HCS #${openSeq}) was not found on the lender topic`, at: null, links: [] };
  if (!alias) return { ...base, kind: "unknown", text: `the open message (HCS #${openSeq}) names escrow ${open.body.escrow}, not ${escrow}: no outcome joined`, at: null, links: [] };
  // messages of this loan: until the next open with the same alias (a later run reusing the alias)
  const nextOpen = lender.find((m) => m.seq > openSeq && m.body?.type === "open" && m.body.loan === alias);
  const mine = lender.filter((m) => m.seq >= openSeq && (!nextOpen || m.seq < nextOpen.seq));
  const until = nextOpen ? nextOpen.ts : null;
  const before = (m) => !until || Number(m.ts) < Number(until);
  // liquidation: the schedule the lender tied to this ENS loan, then the liquidator's message for that schedule
  const sched = [...mine].reverse().map((m) => (m.body?.type === "sign-liquidation" && m.body.loan === ensName ? m.body.scheduleId : m.body?.type === "decision" && m.body.loan === ensName && m.body.act === "liquidated" ? m.body.schedule : null)).find(Boolean) ?? null;
  const liq = liquidator.find((m) => m.body?.type === "liquidation" && before(m) && Number(m.ts) >= Number(open.ts) && (sched ? m.body.schedule === sched : m.body.loan === alias));
  if (liq && (!liquidationRun || liquidationRun.result === "SUCCESS")) {
    const b = liq.body, paid = (b.paidLendersUsdc ?? b.toLendersUsdc ?? []).reduce((s, x) => s + Number(x), 0);
    const links = [];
    if (liquidationRun?.ts) links.push({ label: "liquidation tx", url: txUrl(network, liquidationRun.ts) });
    if (b.schedule) links.push({ label: `schedule ${b.schedule}`, url: `https://hashscan.io/${network}/schedule/${b.schedule}` });
    links.push({ label: `HCS ${liq.topic} #${liq.seq}`, url: txUrl(network, liq.ts) });
    return { ...base, kind: "liquidated", at: tsIso(liquidationRun?.ts ?? liq.ts), schedule: b.schedule ?? null, links,
      text: `liquidated${b.trigger ? ` (${b.trigger})` : ""}: keeper took ${n6(b.seizedHbar)} HBAR at $${b.priceUsed}, lenders paid ${n6(paid)} USDC, ${n6(b.returnedHbarToBorrower)} HBAR back to the borrower` };
  }
  const rep = mine.find((m) => m.body?.type === "repaid" && m.body.loan === alias);
  if (rep) return { ...base, kind: "repaid", at: tsIso(rep.ts), links: [{ label: `HCS record ${rep.topic} #${rep.seq}`, url: txUrl(network, rep.ts) }],
    text: `repaid ${n6(rep.body.paidUsdc)} USDC to the lenders` };
  if (exit?.result === "SUCCESS") return { ...base, kind: "exit", at: tsIso(exit.ts), links: [{ label: "exit tx", url: txUrl(network, exit.ts) }],
    text: `safety exit ran at ${short(tsIso(exit.ts))}: the collateral went back to the borrower with no agent signing` };
  const exitNote = exit?.result ? `; the exit came due and failed harmlessly (${exit.result})` : "";
  const exitLinks = exit?.ts ? [{ label: "exit attempt", url: txUrl(network, exit.ts) }] : [];
  const hbar = account && !account.deleted ? account.hbar : 0;
  if (account && hbar > EXIT_RESERVE_HBAR + 1e-8) {
    const due = maturity ? new Date(maturity * 1000).toISOString() : null;
    if (!due || now < maturity * 1000) return { ...base, kind: "open", at: null, links: [], text: `open: escrow holds ${n6(hbar)} HBAR${due ? `, matures ${due.slice(0, 10)}` : ""}` };
    return { ...base, kind: "matured", at: null, links: exitLinks, text: `matured ${short(due)}; escrow still holds ${n6(hbar)} HBAR (no repayment or liquidation message yet)${exitNote}` };
  }
  if (!account) return { ...base, kind: "unknown", at: null, links: exitLinks, text: `escrow not readable on the mirror node; no repayment or liquidation message found${exitNote}` };
  return { ...base, kind: "closed", at: null, links: exitLinks, text: `closed: escrow ${account.deleted ? "deleted" : "empty"}; no repayment or liquidation message found${exitNote}` };
}

// ---------- reads (getJson: url -> parsed JSON, or null on 404; it throws when the mirror node does not answer) ----------
async function pages(getJson, mirror, first, max, done = () => false) {
  const out = [];
  let url = first;
  for (let i = 0; url && i < max && !done(out); i++) {
    const page = await getJson(url);
    out.push(...(page?.messages ?? []).map(fromMirror));
    url = page?.links?.next ? `${mirror}${page.links.next}` : null;
  }
  return out;
}
// the lender topic can be read no further once the loan's outcome or a later open with the same alias is in hand
const settled = (ensName, openSeq) => (msgs) => {
  const open = msgs.find((m) => m.seq === openSeq && m.body?.type === "open");
  if (!open) return msgs.length > 0; // not this loan's open message: nothing to join, stop
  const alias = open.body.loan;
  return msgs.some((m) => m.seq > openSeq && ((m.body?.type === "open" && m.body.loan === alias) || (m.body?.type === "repaid" && m.body.loan === alias)
    || (m.body?.loan === ensName && ((m.body.type === "decision" && (m.body.act === "liquidated" || /^closed/.test(m.body.why ?? ""))) || m.body.type === "sign-liquidation"))));
};
async function scheduledRun(getJson, mirror, id) {
  const s = await getJson(`${mirror}/api/v1/schedules/${id}`);
  if (!s?.executed_timestamp) return null;
  const t = await getJson(`${mirror}/api/v1/transactions?timestamp=${s.executed_timestamp}`);
  const tx = (t?.transactions ?? []).find((x) => x.scheduled) ?? t?.transactions?.[0];
  return { ts: String(s.executed_timestamp), result: tx?.result ?? null };
}

/** Reads what decideOutcome needs and returns its answer. maxPages bounds the lender-topic read (100 messages a page): it stops early
 *  once the outcome is in hand, and an outcome more than maxPages x 100 messages after the open is not found (the card then says
 *  what the escrow and the exit show). */
export async function loanOutcome({ ensName, escrow, exitSchedule = null, hcsTopic, hcsSeq, liquidatorTopic = null, maturity = null, network = "testnet", mirror, now = Date.now(), maxPages = 5 }, getJson) {
  const openSeq = Number(hcsSeq);
  const [lender, acct] = await Promise.all([
    pages(getJson, mirror, `${mirror}/api/v1/topics/${hcsTopic}/messages?sequencenumber=gte:${openSeq}&order=asc&limit=100`, maxPages, settled(ensName, openSeq)),
    getJson(`${mirror}/api/v1/accounts/${escrow}`)]);
  const account = acct ? { hbar: Number(acct.balance?.balance ?? 0) / 1e8, deleted: !!acct.deleted } : null;
  const open = lender.find((m) => m.seq === openSeq);
  const liquidator = liquidatorTopic && open ? await pages(getJson, mirror, `${mirror}/api/v1/topics/${liquidatorTopic}/messages?timestamp=gte:${open.ts}&order=asc&limit=100`, 3) : [];
  const input = { ensName, escrow, openSeq, network, maturity, now, lender, liquidator, account };
  let out = decideOutcome(input);
  if (out.kind === "liquidated" && out.schedule) {
    const run = await scheduledRun(getJson, mirror, out.schedule).catch(() => null);
    if (run) out = decideOutcome({ ...input, liquidationRun: run });
  } else if (out.kind !== "repaid" && out.openOk && exitSchedule) {
    const exit = await scheduledRun(getJson, mirror, exitSchedule).catch(() => null);
    if (exit) out = decideOutcome({ ...input, exit });
  }
  return out;
}
