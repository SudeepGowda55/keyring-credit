// The lender agent's side of the committee: start each oracle as its own OS process holding only its own key, ask over HCS,
// and read the answers back from each oracle's own HCS topic. Nothing an oracle signs or votes passes through this process.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { log, network, sleep, type Party } from "./hedera.ts";
import { runDir } from "./hcs.ts";
import { readTopic, lastSeq } from "./bus.ts";
import { scheduleSignatures } from "./protocol.ts";
import { PublicKey } from "@hashgraph/sdk";
import { oracleLlmEnv, provider, PROVIDERS } from "./llm.ts";
import { isSecretEnv } from "./agents/lender-policy.ts";
import { decodeReserves, SAUCERSWAP_V1_HBAR_USDC } from "./market.ts";

// What the oracle process must not inherit: every signing key and secret in this process's env (the ENS owner key, the operator
// keys, any *_KEY / *_PK), and the operator ids. It gets back only its own account and key, and the one LLM key its model needs.
// Each oracle runs on the provider and model src/llm.ts ORACLE_MODELS assigns it, so the one key can differ per oracle.
const STRIP = ["OPERATOR_EVM", "TESTNET_OPERATOR_ID", "MAINNET_OPERATOR_ID", "LOCAL_OPERATOR_ID", "OPERATOR_ID", "HEDERA_OPERATOR_ID"];
export { isSecretEnv }; // defined in the pure ./agents/lender-policy.ts so the test checks the real predicate
export const LLM_KEY_ENV = PROVIDERS[provider].keyEnv; // in an oracle process: the key of the provider it was started on
export const OWN_KEY_ENV = { local: "LOCAL_OPERATOR_KEY", testnet: "OPERATOR_KEY", mainnet: "MAINNET_OPERATOR_KEY" }[network];

/** `demoScenarios`: the oracle accepts injected price scenarios (the scripted wick/wash/crash), and says so on its topic.
 *  Without it, it refuses them; a snapshot labelled live is always checked against the oracle's own market data.
 *  `env`: extra non-secret settings for this one process (the run's fault step points DEX_MIRROR at a skewed pool read). */
export async function startOracle(label: string, persona: string, p: Party, index: number, o: { demoScenarios: boolean; env?: Record<string, string> }): Promise<ChildProcess> {
  const llm = oracleLlmEnv(label); // its provider and model; LLM_NO_CACHE=1 on live data (no replayed answers)
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.includes(k) && (!isSecretEnv(k) || k === llm.keyEnv)) env[k] = v;
  Object.assign(env, { RUN_DIR: runDir, ORACLE_INDEX: String(index), NETWORK: network, NO_DOTENV: "1" }, llm.vars);
  delete env.DEMO_SCENARIOS;
  if (o.demoScenarios) env.DEMO_SCENARIOS = "1";
  for (const [k, v] of Object.entries(o.env ?? {})) { if (isSecretEnv(k)) throw new Error(`startOracle: ${k} is a secret, not a setting`); env[k] = v; }
  if (network === "local") { env.LOCAL_OPERATOR_ID = p.id.toString(); env.LOCAL_OPERATOR_KEY = p.key.toStringDer(); }
  else if (network === "mainnet") { env.MAINNET_OPERATOR_ID = p.id.toString(); env.MAINNET_OPERATOR_KEY = p.key.toStringRaw(); }
  else { env.TESTNET_OPERATOR_ID = p.id.toString(); env.OPERATOR_KEY = p.key.toStringRaw(); }
  const child = spawn(process.execPath, ["--import", "tsx", "src/agents/oracle-node.ts", label, persona], { env, stdio: ["ignore", "pipe", "pipe"] });
  let ready: () => void, failed: (e: Error) => void;
  const up = new Promise<void>((res, rej) => { ready = res; failed = rej; });
  let buf = "";
  const onData = (d: Buffer) => {
    buf += d.toString();
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const line = buf.slice(0, i);
      if (line === "READY") ready();
      else if (line.trim()) console.log(line);
    }
  };
  child.stdout!.on("data", onData); child.stderr!.on("data", onData);
  let isUp = false;
  child.on("exit", (code) => { if (isUp) { if (!child.killed) log(`  ORACLE PROCESS ${label} EXITED (${code})`); } else failed(new Error(`oracle ${label} exited (${code}) before it was ready`)); });
  const timer = setTimeout(() => failed(new Error(`oracle ${label} not ready after 120 s`)), 120_000);
  try { await up; isUp = true; } catch (e) { child.kill(); throw e; } finally { clearTimeout(timer); } // a node that never got ready is not left running
  log(`  ${label} (${persona}) runs as process ${child.pid} with only its own key (${p.id}), on ${llm.vars.LLM_PROVIDER}:${llm.vars.LLM_MODEL}` +
    `${llm.vars.LLM_NO_CACHE ? " (no LLM cache)" : ""}${llm.note ? ` [${llm.note}]` : ""}${o.env && Object.keys(o.env).length ? ` with ${Object.entries(o.env).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}`);
  return child;
}

/** The lender agent + liquidation keeper as one long-running process (src/agents/lender-node.ts), with a clean env: the lender
 *  agent's account and key as its client operator, the keeper's id and key, NO_DOTENV=1, and no other secret. Resolves once the
 *  node has checked ENS names both keys and logged its start decision ("READY"). `env`: LENDER_* tunables, RUN_DIR, LENDER_ONCE. */
export async function startLenderNode(lender: Party, keeper: Party, env: Record<string, string> = {}): Promise<ChildProcess> {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.includes(k) && !isSecretEnv(k)) e[k] = v;
  Object.assign(e, { NETWORK: network, NO_DOTENV: "1", RUN_DIR: runDir, PRICE_SOURCE: process.env.PRICE_SOURCE ?? (network === "local" ? "fixture" : "coingecko"),
    KEEPER_ID: keeper.id.toString(), KEEPER_KEY: keeper.key.toStringRaw() }, env);
  if (network === "local") Object.assign(e, { LOCAL_OPERATOR_ID: lender.id.toString(), LOCAL_OPERATOR_KEY: lender.key.toStringDer() });
  else if (network === "mainnet") throw new Error("the lender node runs on testnet or local only");
  else Object.assign(e, { TESTNET_OPERATOR_ID: lender.id.toString(), OPERATOR_KEY: lender.key.toStringRaw() });
  const child = spawn(process.execPath, ["--import", "tsx", "src/agents/lender-node.ts"], { env: e, stdio: ["ignore", "pipe", "pipe"] });
  let ready: () => void, failed: (err: Error) => void;
  const up = new Promise<void>((res, rej) => { ready = res; failed = rej; });
  let buf = "";
  const onData = (d: Buffer) => {
    buf += d.toString();
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const line = buf.slice(0, i);
      if (line === "READY") ready();
      else if (line.trim()) console.log(line);
    }
  };
  child.stdout!.on("data", onData); child.stderr!.on("data", onData);
  let isUp = false;
  child.on("exit", (code) => { if (isUp) log(`  LENDER NODE EXITED (${code ?? child.signalCode})`); else failed(new Error(`lender node exited (${code}) before it was ready`)); });
  const timer = setTimeout(() => failed(new Error("lender node not ready after 180 s")), 180_000);
  try { await up; isUp = true; } catch (e) { child.kill(); throw e; } finally { clearTimeout(timer); } // not left running with the lender agent's key
  log(`  lender node runs as process ${child.pid} with only the lender agent's (${lender.id}) and the keeper's (${keeper.id}) keys`);
  return child;
}

/** Stops every oracle process and waits until each has exited; returns the ones still running after the wait (none, normally). */
export async function stopOracles(procs: ChildProcess[], timeoutMs = 15_000) {
  const gone = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
  await Promise.all(procs.map((c) => gone(c) ? null : new Promise<void>((res) => {
    const t = setTimeout(res, timeoutMs);
    c.once("exit", () => { clearTimeout(t); res(); });
    c.kill();
  })));
  return procs.filter((c) => !gone(c));
}

export type Member = { label: string; topic: string };
/** Each member's topic position before a request goes out, so only answers to that request are read. */
export const cursorsOf = async (members: Member[]) => new Map(await Promise.all(members.map(async (m) => [m.label, await lastSeq(m.topic)] as const)));

/** Reads each member's own topic until it has answered `round` (or the time is up). */
export async function awaitVotes(members: Member[], round: string, cursors: Map<string, number>, timeoutMs = 240_000) {
  const got = new Map<string, any>();
  const end = Date.now() + timeoutMs;
  while (got.size < members.length && Date.now() < end) {
    for (const m of members) {
      if (got.has(m.label)) continue;
      const v = (await readTopic(m.topic, cursors.get(m.label) ?? 0)).find((x) => x.body.type === "vote" && x.body.round === round);
      if (v) got.set(m.label, { ...v.body, seq: v.seq });
    }
    if (got.size < members.length) await sleep(network === "local" ? 1000 : 3000);
  }
  return members.map((m) => got.get(m.label) ? { label: m.label, ...got.get(m.label) }
    : { label: m.label, oracle: m.label, vote: "abstain", reason: `no vote on its HCS topic within ${timeoutMs / 1000} s` });
}

/** Waits until every named key has signed the schedule (or it ran, or the time is up); returns who signed and when it ran. */
export async function awaitSignatures(scheduleId: { toString(): string }, keysDer: string[], o: { untilExecuted?: boolean; timeoutMs?: number } = {}) {
  const want = keysDer.map((k) => PublicKey.fromString(k).toStringRaw());
  const end = Date.now() + (o.timeoutMs ?? 180_000);
  let s = await scheduleSignatures(scheduleId);
  const done = () => o.untilExecuted ? !!s.executedAt : want.every((w) => s.signers.some((x) => x.raw === w));
  while (!done() && Date.now() < end) { await sleep(network === "local" ? 1000 : 3000); s = await scheduleSignatures(scheduleId); }
  return s;
}

/** FAULT INJECTION for the run (scripts/e2e.ts): a local stand-in for the mirror node's /api/v1/contracts/call that answers the
 *  SaucerSwap pool's getReserves() with the REAL reserves read from the mainnet mirror node, the USDC reserve scaled by `factor`
 *  (0.9: the pool price 10% under the market). An oracle started with DEX_MIRROR pointing here sees its two own sources disagree.
 *  Only the one oracle process given its URL reads it; it is closed after the fault step. */
export async function skewedDexMirror(factor: number) {
  let lastPrice: number | null = null, calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", async () => {
      try {
        if (req.method !== "POST" || req.url !== "/api/v1/contracts/call") { res.writeHead(404).end(); return; }
        const r = await fetch(`${SAUCERSWAP_V1_HBAR_USDC.mirror}/api/v1/contracts/call`, { method: "POST", headers: { "content-type": "application/json" }, body,
          signal: AbortSignal.timeout(15_000) });
        if (!r.ok) { res.writeHead(r.status).end(); return; }
        const hex = ((await r.json()) as { result: string }).result.replace(/^0x/, "");
        if (!/^[0-9a-f]{192}$/i.test(hex)) { res.writeHead(502).end(); return; }
        const usdc = (BigInt(`0x${hex.slice(0, 64)}`) * BigInt(Math.round(factor * 1e6))) / 1_000_000n;
        const out = `0x${usdc.toString(16).padStart(64, "0")}${hex.slice(64)}`;
        lastPrice = decodeReserves(out).price; calls++;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: out }));
      } catch { res.writeHead(502).end(); }
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, factor, lastPrice: () => lastPrice, calls: () => calls,
    close: () => new Promise<void>((ok) => server.close(() => ok())) };
}
