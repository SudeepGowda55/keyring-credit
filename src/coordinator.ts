// The lender agent's side of the committee: start each oracle as its own OS process holding only its own key, ask over HCS,
// and read the answers back from each oracle's own HCS topic. Nothing an oracle signs or votes passes through this process.
import { spawn, type ChildProcess } from "node:child_process";
import { log, network, sleep, type Party } from "./hedera.ts";
import { runDir } from "./hcs.ts";
import { readTopic, lastSeq } from "./bus.ts";
import { scheduleSignatures } from "./protocol.ts";
import { PublicKey } from "@hashgraph/sdk";
import { provider } from "./llm.ts";

// What the oracle process must not inherit: every signing key and secret in this process's env (the ENS owner key, the operator
// keys, any *_KEY / *_PK), and the operator ids. It gets back only its own account and key, and the one LLM key its model needs.
const STRIP = ["OPERATOR_EVM", "TESTNET_OPERATOR_ID", "MAINNET_OPERATOR_ID", "LOCAL_OPERATOR_ID", "OPERATOR_ID", "HEDERA_OPERATOR_ID"];
export const isSecretEnv = (k: string) => /(_PK|_KEY|PRIVATE_KEY|SECRET|MNEMONIC|PASSWORD|TOKEN)$/i.test(k) && k !== "USDC_TOKEN_ID";
export const LLM_KEY_ENV = ({ openai: "OPENAI_API_KEY", groq: "GROQ_API_KEY", custom: "LLM_API_KEY" } as Record<string, string>)[provider];
export const OWN_KEY_ENV = { local: "LOCAL_OPERATOR_KEY", testnet: "OPERATOR_KEY", mainnet: "MAINNET_OPERATOR_KEY" }[network];

/** `demoScenarios`: the oracle accepts injected price scenarios (the scripted wick/wash/crash), and says so on its topic.
 *  Without it, it refuses them; a snapshot labelled live is always checked against the oracle's own market data. */
export async function startOracle(label: string, persona: string, p: Party, index: number, o: { demoScenarios: boolean }): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.includes(k) && (!isSecretEnv(k) || k === LLM_KEY_ENV)) env[k] = v;
  Object.assign(env, { RUN_DIR: runDir, ORACLE_INDEX: String(index), NETWORK: network, LLM_PROVIDER: provider, NO_DOTENV: "1" });
  delete env.DEMO_SCENARIOS;
  if (o.demoScenarios) env.DEMO_SCENARIOS = "1";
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
  try { await up; isUp = true; } finally { clearTimeout(timer); }
  log(`  ${label} (${persona}) runs as process ${child.pid} with only its own key (${p.id})`);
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
