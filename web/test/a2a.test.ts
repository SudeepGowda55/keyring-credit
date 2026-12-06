// Unit tests of the A2A endpoint (web/api/a2a/[agent].ts) that need no network: request parsing, JSON-RPC errors, stateless task ids,
// and that an unreachable RPC is reported as an upstream failure, never as "not an agent".
//   cd web && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { GET, OPTIONS, POST, parseAsk, runTaskId } from "../api/a2a/[agent].ts";

const url = (label: string) => `https://example.test/api/a2a/${label}`;
const call = async (label: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await POST(new Request(url(label), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  return r.json() as Promise<any>;
};
const send = (text: string, method = "SendMessage") => ({ jsonrpc: "2.0", id: 7, method, params: { message: { role: "ROLE_USER", messageId: "m", parts: [{ text }] } } });

test("text and data parts pick the skill", () => {
  assert.deepEqual(parseAsk({ parts: [{ text: "loan 16" }] }), { skill: "loan", loan: 16 });
  assert.deepEqual(parseAsk({ parts: [{ kind: "text", text: "what does loan-18.keyring-credit.eth say" }] }), { skill: "loan", loan: 18 });
  assert.deepEqual(parseAsk({ parts: [{ text: "latest decision" }] }), { skill: "latest-decision" });
  assert.deepEqual(parseAsk({ parts: [{ text: "show me the latest terms" }] }), { skill: "latest-decision", type: "terms" });
  assert.deepEqual(parseAsk({ parts: [{ data: { skill: "latest-decision", type: "vote" } }] }), { skill: "latest-decision", type: "vote" });
  assert.deepEqual(parseAsk({ parts: [{ kind: "data", data: { skill: "loan", loan: "loan-17" } }] }), { skill: "loan", loan: 17 });
  assert.deepEqual(parseAsk({ parts: [{ text: "hello" }] }), { skill: "help" });
  assert.deepEqual(parseAsk({}), { skill: "help" });
});

test("JSON-RPC errors: bad JSON, bad request, unknown method, unsupported version, missing parts", async () => {
  assert.equal((await call("lender", "{nope")).error.code, -32700);
  assert.equal((await call("lender", { id: 1, method: "SendMessage" })).error.code, -32600);
  const nf = await call("lender", { jsonrpc: "2.0", id: 2, method: "tasks/cancel", params: {} });
  assert.equal(nf.error.code, -32601);
  assert.equal(nf.id, 2);
  assert.equal((await call("lender", send("hi"), { "A2A-Version": "2.0" })).error.code, -32009);
  assert.equal((await call("lender", { jsonrpc: "2.0", id: 3, method: "SendMessage", params: {} })).error.code, -32602);
});

test("a label that cannot be an ENS agent label is refused before any read", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("no network in this test"); }) as typeof fetch;
  try {
    for (const bad of ["Lender", "a..b", "-x", "x".repeat(40), "loan%2F1"]) assert.equal((await call(bad, send("latest decision"))).error.code, -32602, bad);
  } finally { globalThis.fetch = saved; }
});

test("an unreachable Sepolia RPC is an upstream failure, not a missing agent", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  try {
    const r = await call("lender", send("latest decision"));
    assert.equal(r.error.code, -32603);
    assert.match(r.error.data.reason, /Sepolia RPC did not answer/);
    assert.doesNotMatch(JSON.stringify(r), /not an agent|retired/);
  } finally { globalThis.fetch = saved; }
});

test("an RPC that answers 200 with a JSON-RPC error body (-32603, -32005, bare code 3) is an upstream failure, not a missing record", async () => {
  const saved = globalThis.fetch;
  try {
    for (const code of [-32603, -32005, 3]) {
      globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)); const one = (b: any) => ({ jsonrpc: "2.0", id: b.id, error: { code, message: "internal error" } });
        return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
      const r = await call("lender", send("latest decision"));
      assert.equal(r.error.code, -32603, String(code));
      assert.match(r.error.data.reason, /Sepolia RPC did not answer/);
    }
  } finally { globalThis.fetch = saved; }
});

test("task ids are self-describing; a foreign or malformed id is TaskNotFound (-32001) without any read", async () => {
  const a = { label: "lender", name: "lender.keyring-credit.eth", topic: "0.0.11753080", network: "testnet", mirror: "https://testnet.mirrornode.hedera.com" };
  for (const id of ["", "x", "kr1:oracle-a:decision:0.0.11753080:3", "kr1:lender:decision:0.0.999:3", "kr1:lender:loan:abc:1", "kr1:lender:other"])
    await assert.rejects(runTaskId(a, id), (e: any) => e.code === -32001, id);
  assert.match((await runTaskId(a, "kr1:lender:help")).summary, /two read-only skills/);
});

test("GET describes the endpoint and its card; OPTIONS allows cross-origin calls", async () => {
  const g = await (await GET(new Request(url("oracle-a")))).json() as any;
  assert.equal(g.endpoint, "https://example.test/api/a2a/oracle-a");
  assert.equal(g.agentCard, "https://example.test/agents/oracle-a/.well-known/agent-card.json");
  assert.deepEqual(g.skills, ["latest-decision", "loan"]);
  const o = OPTIONS();
  assert.equal(o.status, 204);
  assert.equal(o.headers.get("access-control-allow-origin"), "*");
});
