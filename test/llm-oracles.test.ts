// Each oracle process gets its own provider and model, only that provider's key, and no LLM cache on live data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { model, ORACLE_MODELS, oracleLlm, oracleLlmEnv, parseOracleModels, provider } from "../src/llm.ts";

const keys = { OPENAI_API_KEY: "x", GROQ_API_KEY: "x" };

test("the default assignment is what the testnet run used: a, b and c on gpt-5.4, the grown d on Qwen via Groq", () => {
  const s = ["oracle-a", "oracle-b", "oracle-c", "oracle-d"].map((l) => oracleLlm(l, keys));
  assert.deepEqual(s.map((x) => `${x.provider}:${x.model}`), ["openai:gpt-5.4", "openai:gpt-5.4", "openai:gpt-5.4", "groq:qwen/qwen3.8-27b"]);
  assert.deepEqual(s.map((x) => x.keyEnv), ["OPENAI_API_KEY", "OPENAI_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY"]);
  assert.equal(new Set(Object.values(ORACLE_MODELS).map((v) => v.split(":")[0])).size, 2);
  assert.equal(new Set(Object.values(ORACLE_MODELS)).size, 2);
});

test("a missing provider key or an offline replay falls back to this process's model, and says so", () => {
  const d = oracleLlm("oracle-d", { OPENAI_API_KEY: "x" });
  assert.equal(d.provider, provider); assert.equal(d.model, model);
  assert.match(d.note!, /GROQ_API_KEY not set/);
  assert.match(oracleLlm("oracle-b", { ...keys, LLM_OFFLINE: "1" }).note!, /LLM_OFFLINE=1/);
  assert.equal(oracleLlm("lender", keys).note, undefined); // not an oracle label: this process's own
});

test("ORACLE_MODELS overrides, 'off' disables, and a malformed entry is an error", () => {
  assert.deepEqual(parseOracleModels("oracle-a=groq:openai/gpt-oss-20b"), { "oracle-a": "groq:openai/gpt-oss-20b" });
  assert.equal(oracleLlm("oracle-a", { ...keys, ORACLE_MODELS: "oracle-a=groq:openai/gpt-oss-20b" }).model, "openai/gpt-oss-20b");
  assert.deepEqual(parseOracleModels("off"), {});
  assert.throws(() => parseOracleModels("oracle-a=nope:x"), /cannot read/);
});

test("the oracle env: its provider and model, one key env, and LLM_NO_CACHE=1 only on live prices", () => {
  const live = oracleLlmEnv("oracle-d", { ...keys, PRICE_SOURCE: "coingecko" });
  assert.deepEqual(live, { vars: { LLM_PROVIDER: "groq", LLM_MODEL: "qwen/qwen3.8-27b", LLM_NO_CACHE: "1" }, keyEnv: "GROQ_API_KEY", note: undefined });
  assert.equal(oracleLlmEnv("oracle-d", keys).vars.LLM_NO_CACHE, undefined); // local fixture run: cached answers still replay
});
