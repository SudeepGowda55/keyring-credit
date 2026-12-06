// Runs the lender agent + keeper as a long-running process (src/agents/lender-node.ts) against a finished or running e2e
// run's agents, and optionally that run's oracles as their own processes. Unattended: start it, leave it, read the HCS trail.
//   npx tsx scripts/watch.ts runs/<time> [--oracles] [--once] [--topup-hbar N] [--topup-usdc N] [--topup-oracles N] [--borrower DIR]
//     runs/<time>     the run folder whose accounts.json holds the agents' keys (git-ignored; written by scripts/e2e.ts)
//     --oracles       also start every ENS-named oracle of that run (src/coordinator.ts startOracle: clean env, own key only,
//                     live data only: injected scenarios refused); they post watch votes every WATCH_SECONDS (default 300)
//     --once          one evaluation, then exit (LENDER_ONCE=1): the smoke test
//     --topup-hbar N  first send N HBAR from the operator to the lender agent and to the keeper (the e2e sweep leaves 0.2 each)
//     --topup-usdc N  first send N of the run's USDC token from the operator to the keeper's float (the sweep empties it)
//     --topup-oracles N  first send N HBAR from the operator to each oracle it starts (a watch vote costs ~0.01 HBAR)
//     --borrower DIR  also start the borrower's own agent (src/agents/borrower-node.ts) from DIR/accounts.json ("borrower live")
//                     and DIR/borrower.json (its topic), both written by scripts/live-loan.ts: it answers top-up requests;
//                     DIR,DIR2 starts one borrower node per folder (each live loan folder has its own borrower)
// The lender node also gets this process's LLM key (its model decides collateral top-up requests, src/agents/topup.ts).
// Env: NETWORK, ENS_PARENT, the operator's TESTNET_OPERATOR_ID + OPERATOR_KEY (this launcher's own client: it sends only the
// top-ups and no other transaction), OPENAI_API_KEY for --oracles, LENDER_* tunables (see src/agents/lender-node.ts).
// The lender node gets a clean env: the lender agent's account and key as its operator, the keeper's id and key, NO_DOTENV=1.
// Ctrl-C (or SIGTERM) stops the lender node (it logs "stop" to its topic) and the oracles.
import { existsSync, readFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { AccountId, Hbar, PrivateKey, TokenId, TransactionId, TransferTransaction } from "@hashgraph/sdk";
import { spawn } from "node:child_process";
import { exec, hbarOf, log, mirror, network, operator, type Party } from "../src/hedera.ts";
import { isSecretEnv, startLenderNode, startOracle, stopOracles } from "../src/coordinator.ts";
import { PROVIDERS, provider } from "../src/llm.ts";
import { resolveDirectory } from "../src/ens.ts";
import type { Kept } from "../src/sweep.ts";

const args = process.argv.slice(2);
const VALUED = ["--topup-hbar", "--topup-usdc", "--topup-oracles", "--borrower"];
const run = args.find((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1]));
const flag = (f: string) => args.includes(f);
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? Number(args[i + 1]) : 0; };
const str = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
if (!run || !existsSync(`${run}/accounts.json`)) throw new Error("usage: tsx scripts/watch.ts runs/<time> [--oracles] [--once] [--topup-hbar N] [--topup-usdc N] [--topup-oracles N] [--borrower DIR]");
if (network === "mainnet") throw new Error("watch.ts runs on testnet or local only");
const list: Kept[] = JSON.parse(readFileSync(`${run}/accounts.json`, "utf8"));
const party = (e: Kept): Party => ({ id: AccountId.fromString(e.id), key: PrivateKey.fromStringDer(e.key) });
const lenderE = list.find((e) => e.role === "lender agent" && e.id), keeperE = list.find((e) => e.role === "liquidator keeper" && e.id);
if (!lenderE || !keeperE) throw new Error(`${run}/accounts.json has no lender agent or liquidation keeper`);
const lender = party(lenderE), keeper = party(keeperE);

const dir = await resolveDirectory({ network });
if (dir.lender.account !== lender.id.toString()) throw new Error(`ENS names ${dir.lender.account} as ${dir.lender.name}, not this run's lender agent ${lender.id}: pick the run ENS currently names`);

// ---------- optional top-ups from the operator (the only transactions this launcher sends) ----------
const H = 1e8;
if (val("--topup-hbar") > 0) {
  const t = Math.round(val("--topup-hbar") * H);
  await exec(`top up lender agent ${lender.id} and keeper ${keeper.id} with ${t / H} HBAR each`, new TransferTransaction().addHbarTransfer(operator.id, Hbar.fromTinybars(-2 * t))
    .addHbarTransfer(lender.id, Hbar.fromTinybars(t)).addHbarTransfer(keeper.id, Hbar.fromTinybars(t)));
}
if (val("--topup-usdc") > 0) {
  const tok = process.env.USDC_TOKEN_ID ?? (existsSync(`${run}/token.txt`) ? readFileSync(`${run}/token.txt`, "utf8").trim() : "");
  if (!tok) throw new Error(`--topup-usdc: no ${run}/token.txt and no USDC_TOKEN_ID`);
  const u = Math.round(val("--topup-usdc") * 1e6);
  await exec(`top up keeper ${keeper.id} float with ${u / 1e6} of ${tok}`, new TransferTransaction().addTokenTransfer(TokenId.fromString(tok), operator.id, -u)
    .addTokenTransfer(TokenId.fromString(tok), keeper.id, u).setTransactionId(TransactionId.generate(operator.id)));
}
log(`lender agent ${lender.id}: ${(await hbarOf(lender.id)) / H} HBAR; keeper ${keeper.id}: ${(await hbarOf(keeper.id)) / H} HBAR`);

// ---------- optional: this run's oracles, each its own process with only its own key ----------
const procs: ChildProcess[] = [];
if (flag("--oracles")) {
  process.env.LLM_NO_CACHE ??= "1"; // live data: never replay a cached vote
  const named = new Set(dir.committee.members.map((m) => m.name.split(".")[0]));
  const oracles = list.filter((e) => e.id && e.role.startsWith("oracle ")).map((e) => ({ e, label: e.role.split(" ")[1], persona: e.role.split(" ")[2] }));
  let i = 0;
  for (const o of oracles) {
    const acct = (await mirror<any>(`/api/v1/accounts/${o.e.id}`)).body;
    if (!acct || acct.deleted) { log(`  ${o.label}: account ${o.e.id} deleted (pruned): not started`); continue; }
    if (!named.has(o.label)) { log(`  ${o.label}: not on today's ENS committee; started anyway, its key may still be in an open loan's escrow`); }
    if (val("--topup-oracles") > 0) {
      const t = Math.round(val("--topup-oracles") * H);
      await exec(`top up ${o.label} ${o.e.id} with ${t / H} HBAR`, new TransferTransaction().addHbarTransfer(operator.id, Hbar.fromTinybars(-t)).addHbarTransfer(o.e.id, Hbar.fromTinybars(t)));
    }
    procs.push(await startOracle(o.label, o.persona, party(o.e), i++, { demoScenarios: false }));
  }
}

// ---------- the lender node: a clean env with only the lender agent's and the keeper's keys (src/coordinator.ts startLenderNode) ----------
// its model decides top-up requests: the one LLM key of this process's provider goes along (startLenderNode strips every other secret)
const LLM_KEY = PROVIDERS[provider].keyEnv;
const llmEnv: Record<string, string> = process.env[LLM_KEY] ? { [LLM_KEY]: process.env[LLM_KEY]!, LLM_NO_CACHE: "1" } : {};
const child = await startLenderNode(lender, keeper, { RUN_DIR: `${run}/watch`, DEMO_SCENARIOS: "0", ...llmEnv, ...(flag("--once") ? { LENDER_ONCE: "1" } : {}) }); // like its oracles: no demo shortcuts
if (procs.length) log(`  and ${procs.length} oracle processes`);

// ---------- optional: the borrower's own agent, its own process with only its own key and its LLM key ----------
for (const bdir of (str("--borrower") ?? "").split(",").filter(Boolean)) { // one borrower node per live loan folder
  if (!llmEnv[LLM_KEY]) throw new Error(`--borrower: ${LLM_KEY} is not set (the borrower's agent decides with its own model)`);
  const bl: Kept[] = JSON.parse(readFileSync(`${bdir}/accounts.json`, "utf8"));
  const be = bl.find((e) => e.role === "borrower live" && e.id);
  const { topic } = JSON.parse(readFileSync(`${bdir}/borrower.json`, "utf8")) as { topic: string };
  if (!be || !topic) throw new Error(`${bdir}: no "borrower live" account or no borrower topic (run scripts/live-loan.ts prepare first)`);
  const b = party(be);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!isSecretEnv(k) && !/OPERATOR_(ID|EVM)$/.test(k)) env[k] = v;
  Object.assign(env, { NETWORK: network, NO_DOTENV: "1", RUN_DIR: bdir, PRICE_SOURCE: process.env.PRICE_SOURCE ?? "coingecko", BORROWER_TOPIC: topic,
    TESTNET_OPERATOR_ID: b.id.toString(), OPERATOR_KEY: b.key.toStringRaw(), ...llmEnv });
  const bc = spawn(process.execPath, ["--import", "tsx", "src/agents/borrower-node.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let ready: () => void, failed: (e: Error) => void, buf = "";
  const up = new Promise<void>((res, rej) => { ready = res; failed = rej; });
  const onData = (d: Buffer) => { buf += d.toString(); for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) { const line = buf.slice(0, i); if (line === "READY") ready(); else if (line.trim()) console.log(line); } };
  bc.stdout!.on("data", onData); bc.stderr!.on("data", onData);
  bc.on("exit", (code) => { failed(new Error(`borrower node exited (${code}) before it was ready`)); log(`  BORROWER NODE EXITED (${code ?? bc.signalCode})`); });
  const timer = setTimeout(() => failed(new Error("borrower node not ready after 180 s")), 180_000);
  try { await up; } catch (e) { bc.kill(); child.kill("SIGTERM"); await stopOracles(procs); throw e; } finally { clearTimeout(timer); }
  procs.push(bc); // stopped with the oracles
  log(`  borrower node runs as process ${bc.pid} with only the borrower's key (${b.id}); answers on ${topic}`);
}
console.log("WATCH READY"); // scripts/live-up.sh waits for this line before it opens the loan

let done = false;
const shutdown = async (code: number) => {
  if (done) return; done = true;
  if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await new Promise((r) => { child.once("exit", r); setTimeout(r, 20_000); }); }
  const left = await stopOracles(procs);
  log(`watch: stopped (lender node ${child.exitCode ?? child.signalCode}${procs.length ? `, ${procs.length - left.length} oracle/borrower processes stopped` : ""})`);
  process.exit(code);
};
child.on("exit", (code) => void shutdown(code ?? 1));
if (child.exitCode !== null) void shutdown(child.exitCode); // --once can finish before the handler is attached
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
