// The borrower's own agent as a long-running process: it answers the lender agent's collateral top-up requests (./topup.ts).
// scripts/watch.ts --borrower starts it with a clean env: the borrower's account and key as the client operator, its HCS topic
// (BORROWER_TOPIC, submit key = the borrower), the LLM key of its provider, NO_DOTENV=1. It refuses to start if it can see any
// other signing key or if its topic is not keyed to it.
// What it does, on its own, until stopped:
//   - finds its loans in ENS: loan-N.<parent> records whose loan.borrower is this account and whose hcs.topic is the lender agent's
//     topic ENS publishes today, with the escrow still open and, on the ledger, keyed to it (its key holds mine) and staking to it;
//   - reads the lender agent's topic for "topup-request" messages naming one of its loans, this account and that loan's escrow;
//   - checks the request with its OWN live read (CoinGecko venue median, the escrow balance from the mirror node) and its spare
//     HBAR, then asks its own MODEL whether to agree (all or part) or refuse. Code caps the amount: the request, BORROWER_MAX_REQUEST_HBAR
//     per request, BORROWER_MAX_TOPUP_HBAR per loan, and the balance above BORROWER_RESERVE_HBAR;
//   - if it agrees, sends the HBAR to the escrow in one transfer whose memo names the escrow and the request (topic#seq), so a
//     request is paid at most once (it checks the mirror node for that memo first, also after a restart);
//   - posts every answer ("topup-reply": agree or refuse, amount, transaction, reason, model) on its own topic.
import { AccountInfoQuery, Hbar, TopicId, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import { client, exec, hbarOf, log, mirror, mirrorBase, network, operator, sleep } from "../hedera.ts";
import { bindLoan, keyFingerprint, keyFromDirectory, type TopicMsg } from "../checks.ts";
import { ensParent, ensPublic, resolveDirectory, UNIVERSAL_RESOLVER } from "../ens.ts";
import { publish } from "../hcs.ts";
import { lastSeq, readTopic, type Msg } from "../bus.ts";
import { isSecretEnv, OWN_KEY_ENV } from "../coordinator.ts";
import { EXIT_FEE_RESERVE, openTxFacts } from "../protocol.ts";
import { liveSnapshot, marketInputs, median } from "../market.ts";
import { PROVIDERS, provider } from "../llm.ts";
import { consensusSec, foreignSecrets } from "./lender-policy.ts";
import { borrowerTopupDecision, riskOf, topupMemo, type Risk } from "./topup.ts";

const envNum = (k: string, d: number) => { const v = Number(process.env[k]); return process.env[k] && Number.isFinite(v) && v >= 0 ? v : d; };
const MAX_LOAN = envNum("BORROWER_MAX_TOPUP_HBAR", 3), MAX_REQ = envNum("BORROWER_MAX_REQUEST_HBAR", 2), RESERVE = envNum("BORROWER_RESERVE_HBAR", 1);
const POLL = envNum("BORROWER_POLL_SECONDS", 15) * 1000, RESCAN = 5 * 60_000;
const say = (...a: unknown[]) => log("[borrower-node]", ...a);
const LLM_KEY = PROVIDERS[provider].keyEnv;

// ---------- who am I: my own key, my LLM key, nothing else ----------
const foreign = foreignSecrets(process.env, [OWN_KEY_ENV, LLM_KEY], isSecretEnv);
if (foreign.length) throw new Error(`this process can see ${foreign.join(", ")}: the borrower node holds only the borrower's key and its LLM key (start it with scripts/watch.ts --borrower)`);
if (!mirrorBase) throw new Error("the borrower node reads the mirror node: testnet only");
if (!process.env[LLM_KEY]) throw new Error(`${LLM_KEY} is not set: the borrower's agent decides with its own model`);
if (!process.env.BORROWER_TOPIC) throw new Error("BORROWER_TOPIC is not set (scripts/live-loan.ts writes it to <run>/live/borrower.json)");
const me = operator;
const myTopic = TopicId.fromString(process.env.BORROWER_TOPIC);
{
  const t = (await mirror<any>(`/api/v1/topics/${myTopic}`)).body;
  const mk = String(t?.submit_key?.key ?? "").toLowerCase(); // compressed hex, possibly DER-prefixed: compare the last 32 bytes (as scripts/e2e.ts does)
  if (mk.length < 64 || !me.key.publicKey.toStringRaw().toLowerCase().endsWith(mk.slice(-64)))
    throw new Error(`topic ${myTopic} is not keyed to this borrower's key: refusing to post as it`);
}
const parent = ensParent(), pub = ensPublic();
let dir = await resolveDirectory({ network, pub });
const text = (name: string, key: string) => pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => undefined);

// The lender agent's FIRST "open" message for an escrow (as oracle-node firstOpen); immutable once found, a failed read throws.
const LOAN_KEYS = ["hedera.network", "hedera.escrow", "hedera.exitSchedule", "terms.ltv", "terms.liqLtv", "terms.apr", "terms.termDays", "loan.debtUsdc",
  "loan.borrower", "loan.maturity", "loan.usdcToken", "loan.owed", "hcs.topic", "hcs.sequence"];
const firstOpenOf = new Map<string, TopicMsg>();
async function firstOpen(escrow: string): Promise<TopicMsg | null> {
  const hit = firstOpenOf.get(escrow);
  if (hit) return hit;
  for (let after = 0, page = 0; page < 100; page++) {
    const ms = await readTopic(dir.lender.topic, after);
    if (!ms.length) return null;
    const m = ms.find((x) => x.body?.type === "open" && x.body?.escrow === escrow);
    if (m) { const v = { seq: m.seq, atSec: m.at ? Number(m.at) : null, body: m.body }; firstOpenOf.set(escrow, v); return v; }
    after = ms.at(-1)!.seq;
  }
  return null;
}

// ---------- my loans: ENS loan-N whose loan.borrower is me, on the lender agent's topic, escrow still open ----------
type MyLoan = { name: string; escrow: string; termsLtv: number; liqLtv: number; debtUsdc: number; maturitySec: number };
const loans = new Map<string, MyLoan>();
const notMine = new Set<string>(), closed = new Set<string>();
async function scan() {
  for (let n = 1, miss = 0; miss < 3 && n < 500; n++) {
    const name = `loan-${n}.${parent}`;
    if (notMine.has(name) || closed.has(name)) { miss = 0; continue; }
    const escrow = await text(name, "hedera.escrow");
    if (escrow === undefined) { miss = 0; continue; } // unreadable: try again next scan
    if (!escrow) { miss++; continue; }
    miss = 0;
    const [b, topic, net] = await Promise.all([text(name, "loan.borrower"), text(name, "hcs.topic"), text(name, "hedera.network")]);
    if (b === undefined || topic === undefined || net === undefined) continue;
    if (b !== me.id.toString() || topic !== dir.lender.topic || net !== network) { notMine.add(name); loans.delete(name); continue; }
    const bal = await hbarOf(escrow).catch(() => null);
    if (bal === null) continue;
    if (bal <= EXIT_FEE_RESERVE) { closed.add(name); loans.delete(name); continue; }
    if (loans.has(name)) continue;
    // ENS names the escrow; HCS and the ledger must agree it is mine before I ever pay into it (as the oracles bind, src/checks.ts
    // bindLoan): the lender agent's first open for it, the open transaction, and exactly the 2-of-3 key ENS publishes for me
    const info = await new AccountInfoQuery().setAccountId(escrow).execute(client).catch(() => null);
    if (!info) continue; // unreadable: try again next scan
    const staked = info.stakingInfo?.stakedAccountId?.toString();
    const vals = await Promise.all(LOAN_KEYS.map((k) => text(name, k)));
    if (vals.includes(undefined)) continue;
    const open = await firstOpen(escrow).catch(() => undefined);
    if (open === undefined) continue;
    const tx = open?.body?.openTx ? await openTxFacts(String(open.body.openTx)).catch(() => undefined) : null;
    if (tx === undefined) continue;
    const bound = bindLoan({ name, ens: Object.fromEntries(LOAN_KEYS.map((k, i) => [k, vals[i]])), network, lenderTopic: dir.lender.topic, open, tx, borrower: staked });
    let keyOk = false;
    try { keyOk = keyFingerprint(info.key) === keyFingerprint(keyFromDirectory(me.key.publicKey, dir)); } catch { /* unreadable directory key: not mine */ }
    if (!bound.ok || !keyOk || staked !== me.id.toString()) {
      say(`${name}: escrow ${escrow} ${keyOk ? "" : "key is not the key ENS publishes for me; "}stakes to ${staked ?? "nobody"}${bound.ok ? "" : `; ${bound.problems.join("; ")}`}: never paying it`);
      notMine.add(name); continue;
    }
    const [ltv, liq, debt, mat] = await Promise.all(["terms.ltv", "terms.liqLtv", "loan.debtUsdc", "loan.maturity"].map((k) => text(name, k)));
    const l = { name, escrow, termsLtv: Number(ltv), liqLtv: Number(liq), debtUsdc: Number(debt), maturitySec: Number(mat) };
    if (!(l.termsLtv > 0 && l.liqLtv > 0 && l.debtUsdc > 0 && l.maturitySec > 0)) continue;
    loans.set(name, l);
    say(`my loan ${name}: escrow ${escrow} (${bal / 1e8} HBAR), terms.ltv ${l.termsLtv}, line ${l.liqLtv}`);
  }
}

// ---------- what I answered before (my own topic), and what I paid (the mirror node) ----------
const answered = new Map<number, { loan: string; hbar: number }>(); // request seq -> my answer (hbar sent, 0 if refused)
async function loadAnswers() {
  for (let cur = 0; ;) {
    const page = await readTopic(myTopic.toString(), cur);
    for (const m of page) if (m.body?.type === "topup-reply") answered.set(Number(m.body.requestSeq), { loan: String(m.body.loan), hbar: m.body.agree && m.body.tx ? Number(m.body.amountHbar) : 0 });
    if (page.length < 100) return;
    cur = page.at(-1)!.seq;
  }
}
const sentOn = (loan: string) => [...answered.values()].filter((a) => a.loan === loan).reduce((s, a) => s + a.hbar, 0);
async function paidOnLedger(memo: string, sinceSec: number) {
  const txs = (await mirror<any>(`/api/v1/transactions?account.id=${me.id}&transactiontype=CRYPTOTRANSFER&result=success&order=asc&limit=50&timestamp=gt:${Math.floor(sinceSec) - 5}`)).body?.transactions;
  if (!txs) throw new Error("mirror node unreadable");
  return txs.find((x: any) => Buffer.from(x.memo_base64 ?? "", "base64").toString("utf8") === memo) ?? null;
}

async function reply(msg: Record<string, unknown>) {
  say(`ANSWER ${msg.loan} #${msg.requestSeq}: ${msg.agree ? `agree, ${msg.amountHbar} HBAR` : "refuse"}: ${msg.reason}`);
  await publish(myTopic, me, { type: "topup-reply", borrower: me.id.toString(), ...msg });
  answered.set(Number(msg.requestSeq), { loan: String(msg.loan), hbar: msg.agree && msg.tx ? Number(msg.amountHbar) : 0 });
}

async function handle(m: Msg) {
  const b = m.body;
  if (answered.has(m.seq)) return;
  if (b.borrower !== me.id.toString()) return;
  if (!loans.has(b.loan)) await scan();
  const loan = loans.get(b.loan);
  if (!loan) { say(`request #${m.seq} names ${b.loan}, not an open loan of mine in ENS: ignored`); return; }
  const nowSec = Date.now() / 1000;
  if (b.escrow !== loan.escrow) { await reply({ loan: loan.name, requestSeq: m.seq, agree: false, reason: `the request names escrow ${b.escrow}; ENS records ${loan.escrow}: not paying` }); return; }
  if (!(Number(b.until) > nowSec)) { say(`request #${m.seq} on ${loan.name} expired at ${b.until}: not answered`); answered.set(m.seq, { loan: loan.name, hbar: 0 }); return; }
  const memo = topupMemo(loan.escrow, dir.lender.topic, m.seq);
  const already = await paidOnLedger(memo, consensusSec(m.at));
  if (already) { say(`request #${m.seq} already paid (${already.transaction_id}): not paying twice`); answered.set(m.seq, { loan: loan.name, hbar: Number(b.hbar) }); return; }
  const mine = await hbarOf(me.id);
  const spare = Math.max(0, mine / 1e8 - RESERVE);
  const cap = Math.floor(Math.min(Number(b.hbar) || 0, MAX_REQ, MAX_LOAN - sentOn(loan.name), spare) * 100) / 100;
  let myRead: Risk | null = null;
  try {
    const [snap, month, esc] = await Promise.all([liveSnapshot(), marketInputs().catch(() => null), hbarOf(loan.escrow)]);
    myRead = riskOf({ debtUsdc: loan.debtUsdc, escrowTinybar: esc, price: median(Object.values(snap.venues)), termsLtv: loan.termsLtv, liqLtv: loan.liqLtv,
      hourly: snap.hourlyMedian, dailyCloses: month?.dailyCloses, nowSec, maturitySec: loan.maturitySec });
  } catch (e: any) { say(`no own live read (${String(e.message).split("\n")[0]}): the model decides on the request and balances alone`); }
  if (cap < 0.01) {
    await reply({ loan: loan.name, requestSeq: m.seq, agree: false, myLtv: myRead?.ltv ?? null,
      reason: `code cap is 0: asked ${b.hbar}, spare ${spare.toFixed(2)} HBAR above my ${RESERVE} HBAR reserve, ${sentOn(loan.name)} of my ${MAX_LOAN} HBAR budget for this loan already sent` });
    return;
  }
  const ans = await borrowerTopupDecision({ loan: loan.name, request: { hbar: Number(b.hbar), reason: String(b.reason ?? "").slice(0, 400), lenderLtv: b.ltv, trigger: b.trigger },
    myRead, spareHbar: Math.round(spare * 100) / 100, maxHbar: cap });
  if (!ans.agree) { await reply({ loan: loan.name, requestSeq: m.seq, agree: false, model: ans.model, myLtv: myRead?.ltv ?? null, reason: ans.reason }); return; }
  const t = Math.round(ans.hbar * 1e8);
  const r = await exec(`top-up ${ans.hbar} HBAR to escrow ${loan.escrow} (${loan.name}, request #${m.seq})`, new TransferTransaction()
    .setTransactionId(TransactionId.generate(me.id)).setTransactionMemo(memo)
    .addHbarTransfer(me.id, Hbar.fromTinybars(-t)).addHbarTransfer(loan.escrow, Hbar.fromTinybars(t)), [me.key]);
  if (r.ok) answered.set(m.seq, { loan: loan.name, hbar: ans.hbar }); // paid: never again, even if the reply below fails to post
  await reply({ loan: loan.name, requestSeq: m.seq, agree: true, amountHbar: ans.hbar, askedHbar: Number(b.hbar), tx: r.ok ? r.txId : null, status: r.status,
    model: ans.model, myLtv: myRead?.ltv ?? null, ...(ans.clamped ? { clamped: ans.clamped } : {}), reason: ans.reason });
}

// ---------- the loop ----------
await loadAnswers();
await scan();
let cursor = Math.max(0, (await lastSeq(dir.lender.topic)) - 100); // a restart re-reads recent requests; answered/paid ones are skipped
const stop = async (why: string) => { await publish(myTopic, me, { type: "borrower-stop", borrower: me.id.toString(), why }).catch(() => null); process.exit(0); };
process.on("SIGTERM", () => void stop("stopped by its operator (SIGTERM)"));
process.on("SIGINT", () => void stop("stopped by its operator (SIGINT)"));
await publish(myTopic, me, { type: "borrower-start", borrower: me.id.toString(), lenderTopic: dir.lender.topic, loans: [...loans.keys()],
  note: "operator-run: this borrower account is funded by the project's operator and its policy prompt is operator-written (src/agents/topup.ts)",
  caps: { perRequestHbar: MAX_REQ, perLoanHbar: MAX_LOAN, reserveHbar: RESERVE }, model: `${provider}:${process.env.LLM_MODEL ?? PROVIDERS[provider].model}` });
say(`up as borrower ${me.id}; answers go to ${myTopic}; listening on ${dir.lender.name}'s topic ${dir.lender.topic} from #${cursor}; ${loans.size} open loan(s) of mine; ` +
  `caps ${MAX_REQ} HBAR per request, ${MAX_LOAN} per loan, reserve ${RESERVE}; env holds no other key${process.env.NO_DOTENV === "1" ? ", .env not read" : ""}`);
console.log("READY");
let nextScan = Date.now() + RESCAN;
const retry = new Map<number, Msg>(); // requests read but not yet answered
for (;;) {
  try {
    const fresh = await readTopic(dir.lender.topic, cursor);
    for (const m of fresh) { cursor = Math.max(cursor, m.seq); if (m.body?.type === "topup-request") retry.set(m.seq, m); }
    // a failed answer (a mirror or LLM blip) is tried again next poll until the request expires; the memo check stops a double payment
    for (const [seq, m] of [...retry]) await handle(m).then(() => retry.delete(seq), (e) => {
      say(`request #${seq}: ${String(e.message).split("\n")[0]} (trying again next poll)`);
      if (!(Number(m.body?.until) > Date.now() / 1000)) retry.delete(seq);
    });
    if (Date.now() >= nextScan) {
      nextScan = Date.now() + RESCAN;
      dir = await resolveDirectory({ network, pub }).catch(() => dir);
      await scan();
      if ((await hbarOf(me.id)) < 0.1e8) await stop("borrower balance under 0.1 HBAR: stopping");
    }
  } catch (e: any) { say(`error (continuing): ${String(e.message).split("\n")[0]}`); }
  await sleep(POLL);
}
