// One JSON-returning chat call over any OpenAI-compatible API, cached on disk by hash(model, prompts).
// Cached answers are committed so the demo replays without a key (LLM_OFFLINE=1 forbids network calls).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const providers: Record<string, { base: string; model: string; keyEnv: string; temperature?: number }> = {
  openai: { base: "https://api.openai.com/v1", model: "gpt-5.4", keyEnv: "OPENAI_API_KEY" }, // the committed answers come from this one
  groq: { base: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", keyEnv: "GROQ_API_KEY", temperature: 0.2 },
  custom: { base: process.env.LLM_BASE_URL ?? "", model: process.env.LLM_MODEL ?? "", keyEnv: "LLM_API_KEY", temperature: 0.2 },
};
// Default: OpenAI if its key is set (or nothing is set, so LLM_OFFLINE=1 replays the committed gpt-5.4 answers), else Groq.
export const provider = process.env.LLM_PROVIDER ?? (process.env.OPENAI_API_KEY || !process.env.GROQ_API_KEY ? "openai" : "groq");
const p = providers[provider];
if (!p) throw new Error(`unknown LLM_PROVIDER ${provider}`);
export const model = process.env.LLM_MODEL ?? p.model;
const CACHE = "llm-cache";

export async function askJson(system: string, user: string): Promise<{ json: Record<string, unknown>; source: "cache" | "live" }> {
  const hash = createHash("sha256").update(JSON.stringify([model, system, user])).digest("hex").slice(0, 24);
  const file = `${CACHE}/${hash}.json`;
  if (existsSync(file) && process.env.LLM_NO_CACHE !== "1") return { json: JSON.parse(readFileSync(file, "utf8")).json, source: "cache" };
  if (process.env.LLM_OFFLINE === "1") throw new Error(`LLM_OFFLINE=1 and no cached answer (${hash})`);
  const key = process.env[p.keyEnv];
  if (!key) throw new Error(`missing ${p.keyEnv}`);
  for (let attempt = 0; ; attempt++) {
    // A hung connection must not stall a loan past its safety exit: give up after 90 s and retry.
    const r = await fetch(`${p.base}/chat/completions`, {
      signal: AbortSignal.timeout(90_000),
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, ...(p.temperature !== undefined ? { temperature: p.temperature } : {}), response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    }).catch((e) => { if (attempt < 3) return null; throw e; });
    if (!r) continue;
    if ((r.status === 429 || r.status >= 500) && attempt < 5) {
      const wait = Number(r.headers.get("retry-after") ?? 2 ** attempt * 2);
      await new Promise((res) => setTimeout(res, Math.min(wait, 60) * 1000));
      continue;
    }
    if (!r.ok) throw new Error(`LLM HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const content = ((await r.json()) as any).choices?.[0]?.message?.content ?? "";
    const json = JSON.parse(content); // a non-JSON answer throws; callers treat that as "no proposal" / abstain
    mkdirSync(CACHE, { recursive: true });
    if (process.env.LLM_NO_CACHE !== "1") writeFileSync(file, JSON.stringify({ model, system, user, json }, null, 1)); // sampling runs leave the cache alone
    return { json, source: "live" };
  }
}
