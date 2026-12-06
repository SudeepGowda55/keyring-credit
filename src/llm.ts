// One JSON-returning chat call over any OpenAI-compatible API, cached on disk by hash(model, prompts).
// Cached answers are committed (LLM_OFFLINE=1 forbids network calls; the committed answers predate the current oracle prompt, so a full run does not replay offline). Live oracle runs
// (PRICE_SOURCE=coingecko) never read the cache: the coordinator starts those oracle processes with LLM_NO_CACHE=1.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

type Provider = { base: string; model: string; keyEnv: string; temperature?: number };
export const PROVIDERS: Record<string, Provider> = {
  openai: { base: "https://api.openai.com/v1", model: "gpt-5.4", keyEnv: "OPENAI_API_KEY" }, // the committed answers come from this one
  groq: { base: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", keyEnv: "GROQ_API_KEY", temperature: 0.2 },
  custom: { base: process.env.LLM_BASE_URL ?? "", model: process.env.LLM_MODEL ?? "", keyEnv: "LLM_API_KEY", temperature: 0.2 },
};
// Default: OpenAI if its key is set (or nothing is set, so LLM_OFFLINE=1 replays the committed gpt-5.4 answers), else Groq.
export const provider = process.env.LLM_PROVIDER ?? (process.env.OPENAI_API_KEY || !process.env.GROQ_API_KEY ? "openai" : "groq");
const p = PROVIDERS[provider];
if (!p) throw new Error(`unknown LLM_PROVIDER ${provider}`);
export const model = process.env.LLM_MODEL ?? p.model;
const CACHE = "llm-cache";

// Which model each oracle runs on. The defaults are what the 6 Dec 2026 testnet run used: the founding committee (oracle-a, -b, -c)
// all on OpenAI gpt-5.4, and the oracle grown after a prune (oracle-d) on Alibaba's Qwen qwen3.8-27b served by Groq. So the
// committee is one model until the first regrowth, then two models from two providers; it is not four different models.
// (Measured before the run, scripts/committee-sample.ts: gpt-5.4-mini as trend-reader never voted liquidate, and Groq's daily
// token limit for gpt-oss-120b ran out, so neither was seated.) Override per oracle with
// ORACLE_MODELS="oracle-b=openai:gpt-5.4-mini,oracle-c=groq:openai/gpt-oss-120b,..." or ORACLE_MODELS=off (every oracle on this
// process's provider and model).
export const ORACLE_MODELS: Record<string, string> = {
  "oracle-a": "openai:gpt-5.4",
  "oracle-b": "openai:gpt-5.4",
  "oracle-c": "openai:gpt-5.4",
  "oracle-d": "groq:qwen/qwen3.8-27b", // the oracle grown when one is pruned
};
export type LlmSpec = { provider: string; model: string };
export function parseOracleModels(s: string | undefined): Record<string, string> {
  if (!s) return { ...ORACLE_MODELS };
  if (s === "off") return {};
  const out: Record<string, string> = {};
  for (const part of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = /^([\w-]+)=(\w+):(.+)$/.exec(part);
    if (!m || !PROVIDERS[m[2]]) throw new Error(`ORACLE_MODELS: cannot read "${part}" (want label=provider:model)`);
    out[m[1]] = `${m[2]}:${m[3]}`;
  }
  return out;
}

/** Which provider and model the oracle `label` runs on, and the one key env its process gets. Falls back to this process's
 *  provider and model (and says why) when the assigned provider's key is not set, or when replaying offline (LLM_OFFLINE=1:
 *  the committed answers are keyed by model). */
export function oracleLlm(label: string, env: NodeJS.ProcessEnv = process.env): LlmSpec & { keyEnv: string; note?: string } {
  const own = { provider, model, keyEnv: p.keyEnv };
  const want = parseOracleModels(env.ORACLE_MODELS)[label];
  if (!want) return own;
  const i = want.indexOf(":"), spec = { provider: want.slice(0, i), model: want.slice(i + 1) }, keyEnv = PROVIDERS[spec.provider].keyEnv;
  if (env.LLM_OFFLINE === "1") return { ...own, note: `LLM_OFFLINE=1: replaying ${model}, not the assigned ${want}` };
  if (!env[keyEnv]) return { ...own, note: `${keyEnv} not set: on ${provider}:${model}, not the assigned ${want}` };
  return { ...spec, keyEnv };
}

/** The LLM part of an oracle process's env: its provider and model, and LLM_NO_CACHE=1 for live-data runs (a cached answer
 *  to an identical prompt is not a fresh decision). The caller passes on only the one key named by `keyEnv`. */
export function oracleLlmEnv(label: string, env: NodeJS.ProcessEnv = process.env) {
  const s = oracleLlm(label, env);
  const vars: Record<string, string> = { LLM_PROVIDER: s.provider, LLM_MODEL: s.model };
  if (env.PRICE_SOURCE === "coingecko") vars.LLM_NO_CACHE = "1";
  return { vars, keyEnv: s.keyEnv, note: s.note };
}

export type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
/** `o.provider` / `o.model` pick another model for this call (the committee sampler runs every oracle's model from one
 *  process); `o.noCache` forces a fresh call and leaves the cache alone. */
export async function askJson(system: string, user: string, o: Partial<LlmSpec> & { noCache?: boolean } = {})
  : Promise<{ json: Record<string, unknown>; source: "cache" | "live"; model: string; usage?: Usage }> {
  const prov = PROVIDERS[o.provider ?? provider];
  if (!prov) throw new Error(`unknown provider ${o.provider}`);
  const m = o.model ?? (o.provider && o.provider !== provider ? prov.model : model);
  const noCache = o.noCache || process.env.LLM_NO_CACHE === "1";
  const hash = createHash("sha256").update(JSON.stringify([m, system, user])).digest("hex").slice(0, 24);
  const file = `${CACHE}/${hash}.json`;
  if (existsSync(file) && !noCache) return { json: JSON.parse(readFileSync(file, "utf8")).json, source: "cache", model: m };
  if (process.env.LLM_OFFLINE === "1") throw new Error(`LLM_OFFLINE=1 and no cached answer (${hash})`);
  const key = process.env[prov.keyEnv];
  if (!key) throw new Error(`missing ${prov.keyEnv}`);
  for (let attempt = 0; ; attempt++) {
    // A hung connection must not stall a loan past its safety exit: give up after 90 s and retry.
    const r = await fetch(`${prov.base}/chat/completions`, {
      signal: AbortSignal.timeout(90_000),
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: m, ...(prov.temperature !== undefined ? { temperature: prov.temperature } : {}), response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    }).catch((e) => { if (attempt < 3) return null; throw e; });
    if (!r) continue;
    if ((r.status === 429 || r.status >= 500) && attempt < 5) {
      const wait = Number(r.headers.get("retry-after") ?? 2 ** attempt * 2);
      await new Promise((res) => setTimeout(res, Math.min(Number.isFinite(wait) ? wait : 10, 60) * 1000));
      continue;
    }
    if (!r.ok) throw new Error(`LLM HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const body = (await r.json()) as any;
    const json = JSON.parse(body.choices?.[0]?.message?.content ?? ""); // a non-JSON answer throws; callers treat that as "no proposal" / abstain
    if (!noCache) { mkdirSync(CACHE, { recursive: true }); writeFileSync(file, JSON.stringify({ model: m, system, user, json }, null, 1)); } // sampling runs leave the cache alone
    return { json, source: "live", model: m, usage: body.usage };
  }
}
