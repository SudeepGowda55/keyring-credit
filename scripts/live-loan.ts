// ONE live loan on testnet with demo modes off, on the agents of the e2e run ENS currently names, so the long-running agents
// (scripts/watch.ts: oracles, lender node, borrower node) have a real open loan to watch, re-price and ask top-ups on.
//   RUN_DIR=runs/<time>/live npx tsx scripts/live-loan.ts runs/<time> prepare
//     a fresh borrower account (key written to runs/<time>/live/accounts.json BEFORE it is funded; `npm run sweep -- runs/<time>/live`
//     returns what is left once the loan is closed), associated with the run's test USDC, and its own HCS topic; HBAR from the
//     operator to the lender agent, the committee's oracles and the keeper (the e2e sweep left them 0.2 HBAR each), a USDC float to
//     the keeper (a liquidation pays the lenders from it), and the lender's USDC allowance to the lender agent. The lender here is
//     the OPERATOR account (the test token's treasury): operator-run, labelled as such on HCS.
//   RUN_DIR=runs/<time>/live npx tsx scripts/live-loan.ts runs/<time> open
//     the e2e's open path, live: the borrower's request -> the lender agent's model prices it from live CoinGecko data (the borrower
//     requires a LIVE_TERM_DAYS term, 1-60) -> escrow keyed to the ENS committee -> immutable safety exit, signed by the running
//     oracle processes (start scripts/watch.ts --oracles FIRST) -> the borrower's guardian (own ENS read) -> atomic open -> HCS open
//     message -> ENS loan-N record written by the lender agent's per-run EVM key (funded and granted by the ENS owner, ENS_PK).
//     Maturity is the full term (non-demo oracles accept nothing shorter); the exit fires one day later.
// Env: NETWORK=testnet, TESTNET_OPERATOR_ID + OPERATOR_KEY (the operator), ENS_PK (ENS owner, open only), ENS_PARENT, OPENAI_API_KEY,
// PRICE_SOURCE=coingecko, RUN_DIR=<run>/live (a second loan: <run>/live2). Request: LIVE_ASK_LTV (0.6), LIVE_MIN_LTV (0.25: the least it takes). Sizes: LIVE_COLLATERAL_HBAR (default 5, at most 5), LIVE_BORROWER_SPARE_HBAR (3: what
// the borrower can top up with), LIVE_TERM_DAYS (2), LIVE_RESERVE_HBAR (10: the operator keeps at least this much).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AccountAllowanceApproveTransaction, AccountId, Hbar, PrivateKey, PublicKey, TokenAssociateTransaction, TokenId, TopicId, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import type { Hex } from "viem";
import { exec, hbarOf, linkOf, link, log, mirror, network, newAccount, operator, tokenOf, type Party } from "../src/hedera.ts";
import { createEscrow, createExit, EXIT_FEE_RESERVE, openLoan, openMessage, verifyBeforeOpen, type Leg } from "../src/protocol.ts";
import { awaitSignatures } from "../src/coordinator.ts";
import { createTopic, publish, runDir } from "../src/hcs.ts";
import { BOUNDS, exitExpirySeconds, formatOwed, interestFor, principalFor } from "../src/math.ts";
import { liveSnapshot, marketInputs, median } from "../src/market.ts";
import { model } from "../src/llm.ts";
import { quoteTerms } from "../src/agents/lender.ts";
import { resolveDirectory } from "../src/ens.ts";
import { identityProblems } from "../src/identity.ts";
import { Fleet } from "../src/fleet.ts";
import { Registry, type Kept } from "../src/sweep.ts";

const U = 1e6, H = 1e8;
const args = process.argv.slice(2);
const [run, mode] = args;
if (!run || !["prepare", "open"].includes(mode) || !existsSync(`${run}/accounts.json`)) throw new Error("usage: RUN_DIR=runs/<time>/live tsx scripts/live-loan.ts runs/<time> prepare|open");
if (network !== "testnet") throw new Error("live-loan.ts runs on testnet only");
if (!new RegExp(`^${run}/live\\d*$`).test(runDir)) throw new Error(`set RUN_DIR=${run}/live (or ${run}/live2, ...: one loan per folder; it is ${runDir}): the borrower's key and the loan go there, not into a fresh runs/ folder`);
const num = (k: string, d: number) => { const v = Number(process.env[k] ?? d); if (!Number.isFinite(v) || v < 0) throw new Error(`${k} must be a non-negative number`); return v; };
const COLLATERAL = num("LIVE_COLLATERAL_HBAR", 5), SPARE = num("LIVE_BORROWER_SPARE_HBAR", 3), TERM = num("LIVE_TERM_DAYS", 2), RESERVE = num("LIVE_RESERVE_HBAR", 10);
if (COLLATERAL > 5 || COLLATERAL < 1) throw new Error("LIVE_COLLATERAL_HBAR must be 1..5");
if (!Number.isInteger(TERM) || TERM < BOUNDS.termDays[0] || TERM > BOUNDS.termDays[1]) throw new Error(`LIVE_TERM_DAYS must be a whole number ${BOUNDS.termDays.join("-")}`);
const ASK_LTV = num("LIVE_ASK_LTV", 0.6), MIN_LTV = num("LIVE_MIN_LTV", 0.25); // the borrower's ask and the least it takes, as LTVs of its collateral
if (ASK_LTV > 0.6 || MIN_LTV > ASK_LTV) throw new Error("need LIVE_MIN_LTV <= LIVE_ASK_LTV <= 0.6");
const LENDER_HBAR = 4, ORACLE_HBAR = 2, KEEPER_HBAR = 0.7, KEEPER_USDC = 1 * U, ALLOWANCE = 1 * U; // targets, topped up only to these

// ---------- the run's agents (keys read here, never printed) and the run ENS names today ----------
const list: Kept[] = JSON.parse(readFileSync(`${run}/accounts.json`, "utf8"));
const party = (e: Kept): Party => ({ id: AccountId.fromString(e.id), key: PrivateKey.fromStringDer(e.key) });
const lenderE = list.find((e) => e.role === "lender agent" && e.id), keeperE = list.find((e) => e.role === "liquidator keeper" && e.id);
if (!lenderE || !keeperE) throw new Error(`${run}/accounts.json has no lender agent or keeper`);
const lenderAgent = party(lenderE), keeper = party(keeperE);
const dir = await resolveDirectory({ network });
if (dir.lender.account !== lenderAgent.id.toString()) throw new Error(`ENS names ${dir.lender.account} as ${dir.lender.name}, not this run's lender agent ${lenderAgent.id}: pick the run ENS names`);
const labelOf = (name: string) => name.split(".")[0];
const committee = dir.committee.members.map((m) => ({ m, e: list.find((e) => e.id === m.account) }));
const usdTok = process.env.USDC_TOKEN_ID ?? readFileSync(`${run}/hcs.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).message)
  .find((m) => m?.type === "open" && m.usdcToken)?.usdcToken;
if (!usdTok) throw new Error("no USDC token: set USDC_TOKEN_ID or use a run whose hcs.jsonl has an open message");
const usd = TokenId.fromString(usdTok);
writeFileSync(`${runDir}/token.txt`, usd.toString()); // so `npm run sweep -- <run>/live` returns the borrower's USDC too
const reg = new Registry(`${runDir}/accounts.json`); // git-ignored (runs/)
const borrowerFile = `${runDir}/borrower.json`;
log(`network=${network} run=${run} lender agent ${dir.lender.name} (${lenderAgent.id}); committee ${dir.committee.threshold}-of-[${dir.committee.members.map((m) => labelOf(m.name)).join(", ")}]; ` +
  `token ${usd}; collateral ${COLLATERAL} HBAR, term ${TERM} d; the lender is the operator ${operator.id} (operator-run)`);

const existing = reg.list.find((e) => e.role === "borrower live" && e.id);
if (mode === "prepare") {
  // ---------- budget: never spend below the reserve the other lanes need ----------
  const top = async (id: string, target: number) => Math.max(0, Math.round(target * H) - (await hbarOf(id)));
  const legs: [string, string, number][] = [["lender agent", lenderAgent.id.toString(), await top(lenderAgent.id.toString(), LENDER_HBAR)],
    ["keeper", keeper.id.toString(), await top(keeper.id.toString(), KEEPER_HBAR)]];
  for (const c of committee) {
    if (!c.e) throw new Error(`${c.m.name} (${c.m.account}) is not one of ${run}'s accounts: its process cannot be started from this run`);
    legs.push([labelOf(c.m.name), c.m.account, await top(c.m.account, ORACLE_HBAR)]);
  }
  const borrowerHbar = COLLATERAL + SPARE + 2; // + association (~1), its topic (~0.4), its replies and top-up transfers
  // a borrower already recorded in this folder (e.g. the first live loan's, copied here for a second loan) is topped up to the same target
  if (existing) legs.push(["borrower", existing.id, await top(existing.id, borrowerHbar)]);
  const spend = legs.reduce((s, l) => s + l[2], 0) + (existing ? 0 : Math.round((borrowerHbar + 1.3) * H)) + 1.5 * H; // + create fee, allowance, transfers
  const opH = await hbarOf(operator.id);
  log(`operator ${operator.id}: ${opH / H} HBAR; this step moves up to ~${(spend / H).toFixed(2)} HBAR; reserve ${RESERVE} HBAR`);
  if (opH - spend < RESERVE * H) { log(`BUDGET: ${opH / H} - ${(spend / H).toFixed(2)} would leave under the ${RESERVE} HBAR reserve: nothing sent`); process.exit(1); }

  // ---------- the borrower: key recorded before it is funded; its USDC association; its own topic ----------
  const borrower = existing ? party(existing) : await newAccount("borrower live", borrowerHbar, PrivateKey.generateECDSA(), (k) => reg.key("borrower live", k), false)
    .then((p) => { reg.id("borrower live", p.id); return p; });
  const assoc = (await mirror<any>(`/api/v1/accounts/${borrower.id}/tokens?token.id=${usd}`)).body?.tokens?.length;
  if (!assoc) await exec(`associate borrower ${borrower.id} with ${usd}`, new TokenAssociateTransaction().setAccountId(borrower.id).setTokenIds([usd])
    .setTransactionId(TransactionId.generate(borrower.id)), [borrower.key]);
  if (!existsSync(borrowerFile)) {
    const topic = await createTopic(borrower, "keyring-credit borrower agent (live loan): answers top-up requests");
    writeFileSync(borrowerFile, JSON.stringify({ id: borrower.id.toString(), topic: topic.toString() }, null, 1));
    log(`  borrower topic ${topic} (${linkOf("topic", topic)})`);
  }

  // ---------- the agents' HBAR, the keeper's USDC float, the lender's allowance ----------
  const tx = new TransferTransaction();
  let total = 0;
  for (const [, id, t] of legs) if (t > 0) { tx.addHbarTransfer(id, Hbar.fromTinybars(t)); total += t; }
  const kUsdc = await tokenOf(usd, keeper.id);
  if (kUsdc < KEEPER_USDC) tx.addTokenTransfer(usd, operator.id, -(KEEPER_USDC - kUsdc)).addTokenTransfer(usd, keeper.id, KEEPER_USDC - kUsdc);
  if (total > 0 || kUsdc < KEEPER_USDC) {
    if (total > 0) tx.addHbarTransfer(operator.id, Hbar.fromTinybars(-total));
    await exec(`fund the agents: ${legs.filter((l) => l[2] > 0).map((l) => `${l[0]} +${l[2] / H}`).join(", ") || "no HBAR"}${kUsdc < KEEPER_USDC ? `; keeper float +${(KEEPER_USDC - kUsdc) / U} USDC` : ""}`, tx);
  } else log("  agents already funded");
  const allow = (await mirror<any>(`/api/v1/accounts/${operator.id}/allowances/tokens?spender.id=${lenderAgent.id}&token.id=${usd}`)).body?.allowances?.[0]?.amount ?? 0;
  if (Number(allow) < ALLOWANCE) await exec(`lender (operator ${operator.id}) approves ${dir.lender.name} (${lenderAgent.id}) ${ALLOWANCE / U} USDC`,
    new AccountAllowanceApproveTransaction().approveTokenAllowance(usd, operator.id, lenderAgent.id, ALLOWANCE));
  log(`prepared: borrower ${borrower.id} (${(await hbarOf(borrower.id)) / H} HBAR), lender agent ${(await hbarOf(lenderAgent.id)) / H} HBAR; now start scripts/watch.ts --oracles --borrower ${runDir}, then run "open"`);
  process.exit(0);
}

// ================================ open ================================
if (!existing || !existsSync(borrowerFile)) throw new Error(`no borrower in ${runDir}: run "prepare" first`);
if (existsSync(`${runDir}/loan.json`) || existsSync(`${runDir}/loan.partial.json`)) throw new Error(`${runDir} already holds a live loan (loan.json / loan.partial.json): one per run folder`);
const borrower = party(existing);
const { topic: borrowerTopic } = JSON.parse(readFileSync(borrowerFile, "utf8")) as { topic: string };
const lenderTopic = dir.lender.topic;
const topic = TopicId.fromString(lenderTopic);
const ensPk = process.env.ENS_PK as Hex | undefined;
if (!ensPk) throw new Error("ENS_PK is not set (the ENS owner funds and grants the lender agent's per-run EVM key that records the loan)");
if ((await hbarOf(borrower.id)) < (COLLATERAL + 0.5) * H) throw new Error(`borrower ${borrower.id} holds less than ${COLLATERAL + 0.5} HBAR`);

// the request: the borrower takes what the agent's LTV allows on its collateral, needs at least a quarter of its value, for TERM days
// spot = the live venue median (CoinGecko tickers), the same price the lender node and the oracles watch the loan with; the 30-day
// daily closes and changes come from marketInputs as in the e2e
const [month, snap] = await Promise.all([marketInputs(), liveSnapshot()]);
const market = { ...month, spot: median(Object.values(snap.venues)), source: `${month.source}; spot = live venue median (${snap.source})` };
const collateral = Math.round(COLLATERAL * H);
const valueU = Math.floor(COLLATERAL * market.spot * U);
const ask = Math.floor(valueU * ASK_LTV), minUsdc = Math.floor(valueU * MIN_LTV); // default: ask the most code allows (LTV 0.6), the model's LTV sizes the loan
const note = `Live loan on testnet, run by the project's operator: ${COLLATERAL} HBAR collateral, ${TERM}-day term.`;
log(`\n===== live loan: borrower ${borrower.id} offers ${COLLATERAL} HBAR (~$${(valueU / U).toFixed(4)} at ${market.spot}), needs >= ${minUsdc / U} USDC for ${TERM} days (${market.source}) =====`);
const q = await quoteTerms(market, { usdc: ask, collateralTinybar: collateral, note, requires: { minUsdc, termDays: TERM } });
const me = lenderAgent;
if (q.decision === "decline") {
  log(`lender agent (${q.llm}) DECLINED: ${q.reasoning}`);
  const dec = await publish(topic, me, { type: "decline", loan: "live-loan", model, llm: q.llm, collateralHbar: COLLATERAL, spot: market.spot, vol30d: market.vol30d, reasoning: q.reasoning,
    requires: { minUsdc: minUsdc / U, minLtv: MIN_LTV, termDays: TERM }, askUsdc: ask / U });
  writeFileSync(`${runDir}/decline.json`, JSON.stringify({ topic: lenderTopic, seq: Number(dec.seq), llm: q.llm, reasoning: q.reasoning, spot: market.spot }, null, 1));
  process.exit(0);
}
log(`lender agent (${q.llm}) terms: ${JSON.stringify(q.terms)} | fixed rules would say ${JSON.stringify(q.fixed)}\n  reasoning: ${q.reasoning}${q.clamped.length ? `\n  clamped by code: ${q.clamped.join("; ")}` : ""}`);
const principal = principalFor(ask, collateral, market.spot, q.terms.ltv);
const interest = interestFor(principal, q.terms.aprPct, q.terms.termDays);
const legs: Leg[] = [{ lender: operator.id, amount: principal }];
const owed: Leg[] = [{ lender: operator.id, amount: principal + interest }];
await publish(topic, me, { type: "terms", loan: "live-loan", model, llm: q.llm, terms: q.terms, clamped: q.clamped, fixedRulesWouldSay: q.fixed, principalUsdc: principal / U,
  interestUsdc: interest / U, spot: market.spot, vol30d: market.vol30d, lender: `operator ${operator.id} (operator-run live loan)`, reasoning: q.reasoning,
  requires: { minUsdc: minUsdc / U, minLtv: MIN_LTV, termDays: TERM }, askUsdc: ask / U });
// the model's quote is on HCS above either way; the borrower walks away from terms outside its hard requirements
if (q.terms.termDays !== TERM) { log(`the model quoted ${q.terms.termDays} days; the borrower requires ${TERM}: not opening (nothing sent)`); process.exit(1); }
if (principal < minUsdc) { log(`principal ${principal / U} USDC is under the borrower's ${minUsdc / U}: not opening (nothing sent)`); process.exit(1); }

const lid = await identityProblems(dir);
if (lid.problems.length) throw new Error(`lender agent refuses: ${lid.problems.join("; ")}`);
// Sepolia first (as the e2e does): if ENS cannot take the record, nothing is locked on Hedera
const fleet = new Fleet(ensPk, dir.parent, process.env.ENS_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com", `${runDir}/ens.txt`);
await fleet.setup();
const lenderEns = await fleet.lenderWallet();
const escrow = await createEscrow(borrower, dir, lenderAgent);
reg.escrow("escrow live-loan", escrow, [borrower.key, lenderAgent.key]); // sweep only AFTER the loan closed
const nowSec = Math.floor(Date.now() / 1000);
const expirySec = exitExpirySeconds(nowSec, q.terms.termDays);
const exitAmount = collateral - EXIT_FEE_RESERVE;
const exit = await createExit(escrow, borrower.id, exitAmount, expirySec, lenderAgent, []);
await publish(topic, me, { type: "sign-exit", loan: "live-loan", escrow: escrow.toString(), scheduleId: exit.scheduleId.toString(), amountHbar: exitAmount / H,
  signers: dir.committee.members.map((m) => labelOf(m.name)) });
const sig = await awaitSignatures(exit.scheduleId, dir.committee.members.map((m) => m.publicKey), { timeoutMs: 180_000 });
const sigBy = dir.committee.members.filter((m) => sig.signers.some((x) => x.raw === PublicKey.fromString(m.publicKey).toStringRaw())).map((m) => labelOf(m.name));
log(`  exit ${exit.scheduleId} signed by the lender agent and, from their own processes, ${sigBy.join(", ") || "no oracle (are the oracle processes running?)"}`);

const gdir = await resolveDirectory({ network }); // the borrower's guardian: its own ENS read
const problems = await verifyBeforeOpen({ escrow, borrower, dir: gdir, scheduleId: exit.scheduleId, amount: exitAmount, expirySec });
if (problems.length) { log(`borrower guardian REFUSED the open: ${problems.join("; ")} (nothing locked; the empty escrow is swept with npm run sweep -- ${runDir})`); process.exit(1); }
log(`  borrower guardian (own ENS read @ ${gdir.block}): escrow key is the one ENS publishes, the exit is immutable, escrow-paid and signed by the committee`);

const r = await openLoan({ usdc: usd, escrow, borrower, collateral, legs, lender: lenderAgent, terms: q.terms });
if (!r.ok) throw new Error(`open failed (${r.status}); nothing is recorded in ENS`);
const maturitySec = Math.floor(Date.now() / 1000) + q.terms.termDays * 86_400; // the full term: non-demo oracles accept nothing shorter
// on disk at once: if a later step fails, the open loan is not lost (escrow, exit, open tx, terms, maturity)
writeFileSync(`${runDir}/loan.partial.json`, JSON.stringify({ escrow: escrow.toString(), exitSchedule: exit.scheduleId.toString(), openTx: r.txId, terms: q.terms,
  principal, interest, maturitySec, borrower: borrower.id.toString(), borrowerTopic }, null, 1));
const open = await publish(topic, me, openMessage({ loan: "live-loan", escrow: escrow.toString(), exitSchedule: exit.scheduleId.toString(), openTx: r.txId!, usdcToken: usd.toString(),
  debtUsdc: principal + interest, owed: formatOwed(owed), terms: q.terms, maturity: maturitySec,
  ens: { parent: dir.parent, block: dir.block, lender: dir.lender.name, committee: dir.committee.members.map((m) => m.name), threshold: dir.committee.threshold } }));

const name = await lenderEns.recordLoan(1, { "hedera.network": network, "hedera.escrow": escrow.toString(), "hedera.exitSchedule": exit.scheduleId.toString(),
  "terms.ltv": String(q.terms.ltv), "terms.liqLtv": String(q.terms.liqLtv), "terms.apr": String(q.terms.aprPct), "terms.termDays": String(q.terms.termDays),
  "loan.debtUsdc": String(principal + interest), "loan.borrower": borrower.id.toString(), "loan.maturity": String(maturitySec), "loan.usdcToken": usd.toString(),
  "loan.owed": formatOwed(owed), "loan.askUsdc": String(ask), "loan.principalUsdc": String(principal), "loan.borrowerTopic": borrowerTopic,
  "hcs.topic": lenderTopic, "hcs.sequence": String(open.seq) });
const final = await lenderEns.refusedOnLoan(name);
const out = { name, escrow: escrow.toString(), exitSchedule: exit.scheduleId.toString(), openTx: r.txId, openSeq: Number(open.seq), lenderTopic, borrower: borrower.id.toString(),
  borrowerTopic, terms: q.terms, principalUsdc: principal / U, debtUsdc: (principal + interest) / U, collateralHbar: COLLATERAL, spotAtOpen: market.spot,
  maturity: new Date(maturitySec * 1000).toISOString(), exitAt: new Date(expirySec * 1000).toISOString(), ensFinal: final, lender: `operator ${operator.id}`,
  links: { open: link(r.txId!), escrow: linkOf("account", escrow), exit: linkOf("schedule", exit.scheduleId), lenderTopic: linkOf("topic", topic),
    borrowerTopic: linkOf("topic", { toString: () => borrowerTopic }), ens: `https://sepolia.app.ens.domains/${name}` } };
writeFileSync(`${runDir}/loan.json`, JSON.stringify(out, null, 1));
log(`LIVE LOAN OPEN: ${name} | escrow ${escrow} | ${principal / U} USDC against ${COLLATERAL} HBAR at LTV ${q.terms.ltv} (line ${q.terms.liqLtv}), ${q.terms.aprPct}% APR, ${q.terms.termDays} d` +
  ` | ENS record final for the lender agent: ${final}\n${Object.entries(out.links).map(([k, v]) => `  ${k}: ${v}`).join("\n")}`);
process.exit(0);
