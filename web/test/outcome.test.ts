// Unit tests, no network: a loan's outcome joined from HCS messages, the exit schedule and the escrow (web/api/_lib/outcome.mjs),
// and the agent card built from ENS (web/api/a2a/[agent].ts buildCard / cardResponse).
//   cd web && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasToEns, decideOutcome, loanOutcome, type Msg } from "../api/_lib/outcome.mjs";
import { buildCard, cardResponse, parseAsk, payInOf, withEnsName, type CardInput } from "../api/a2a/[agent].ts";

const L = "0.0.100", Q = "0.0.200", ESC = "0.0.500", EXIT = "0.0.501";
let ts = 1796522000;
const m = (topic: string, seq: number, body: Record<string, unknown>): Msg => ({ topic, seq, ts: `${ts++}.000000001`, body });
const open = (seq: number, loan = "loan-1", escrow = ESC) => m(L, seq, { type: "open", loan, escrow, exitSchedule: EXIT });
const base = { ensName: "loan-20.kc.eth", escrow: ESC, openSeq: 4, network: "testnet" };
const gone = { hbar: 0, deleted: true };

test("liquidated: the schedule the lender tied to the ENS loan picks the liquidator's message", () => {
  const lender = [open(4), m(L, 5, { type: "sign-liquidation", loan: "loan-20.kc.eth", scheduleId: "0.0.9" })];
  const liquidator = [m(Q, 1, { type: "liquidation", loan: "loan-1", schedule: "0.0.8", seizedHbar: 1 }), // another loan-1 of another run
    m(Q, 2, { type: "liquidation", loan: "loan-1", schedule: "0.0.9", seizedHbar: 8.44592689, priceUsed: 0.025359, returnedHbarToBorrower: 11.55407311, paidLendersUsdc: [0.124765, 0.083177] })];
  const o = decideOutcome({ ...base, lender, liquidator, account: gone, liquidationRun: { ts: "1796522460.063051105", result: "SUCCESS" } });
  assert.equal(o.kind, "liquidated");
  assert.equal(o.alias, "loan-1");
  assert.match(o.text, /keeper took 8\.445927 HBAR at \$0\.025359, lenders paid 0\.207942 USDC, 11\.554073 HBAR back/);
  assert.equal(o.links[0].url, "https://hashscan.io/testnet/transaction/1796522460.063051105");
});

test("repaid counts only until the next open with the same alias (aliases repeat across runs)", () => {
  const lender = [open(4), m(L, 5, { type: "terms", loan: "loan-1" }), open(9, "loan-1", "0.0.777"), m(L, 10, { type: "repaid", loan: "loan-1", paidUsdc: 0.2 })];
  const o = decideOutcome({ ...base, lender, account: gone });
  assert.equal(o.kind, "closed");
  const mine = decideOutcome({ ...base, lender: [open(4), m(L, 6, { type: "repaid", loan: "loan-1", paidUsdc: 0.218173 })], account: gone });
  assert.equal(mine.kind, "repaid");
  assert.match(mine.text, /repaid 0\.218173 USDC/);
  assert.match(mine.links[0].label, /HCS record 0\.0\.100 #6/);
});

test("an exit counts only if its scheduled transfer succeeded; one that came due against an emptied escrow is not the outcome", () => {
  const ok = decideOutcome({ ...base, lender: [open(4)], account: gone, exit: { ts: "1796523824.036553685", result: "SUCCESS" } });
  assert.equal(ok.kind, "exit");
  assert.equal(ok.links[0].url, "https://hashscan.io/testnet/transaction/1796523824.036553685");
  const failed = decideOutcome({ ...base, lender: [open(4)], account: gone, exit: { ts: "1796524000.1", result: "INSUFFICIENT_PAYER_BALANCE" } });
  assert.equal(failed.kind, "closed");
  assert.match(failed.text, /failed harmlessly \(INSUFFICIENT_PAYER_BALANCE\)/);
});

test("open before maturity, matured after it; an open message naming another escrow joins nothing", () => {
  const mat = 1797731694;
  assert.equal(decideOutcome({ ...base, lender: [open(4)], account: { hbar: 20, deleted: false }, maturity: mat, now: (mat - 10) * 1000 }).kind, "open");
  const late = decideOutcome({ ...base, lender: [open(4)], account: { hbar: 20, deleted: false }, maturity: mat, now: (mat + 10) * 1000 });
  assert.equal(late.kind, "matured");
  const wrong = decideOutcome({ ...base, lender: [open(4, "loan-1", "0.0.999")], account: gone });
  assert.equal(wrong.kind, "unknown");
  assert.equal(wrong.alias, null);
  assert.equal(decideOutcome({ ...base, lender: [], account: gone }).kind, "unknown");
});

test("loanOutcome reads forward from the open message, follows mirror pages, then checks the exit", async () => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  const msg = (seq: number, body: unknown, t: string) => ({ topic_id: L, sequence_number: seq, consensus_timestamp: t, message: enc(body) });
  const urls: string[] = [];
  const getJson = async (u: string) => {
    urls.push(u);
    if (u.includes(`/topics/${L}/messages?sequencenumber=gte:4`)) return { messages: [msg(4, { type: "open", loan: "loan-3", escrow: ESC }, "1796523309.1")], links: { next: "/api/v1/topics/0.0.100/messages?page=2" } };
    if (u.endsWith("page=2")) return { messages: [msg(5, { type: "decision", act: "none" }, "1796523310.1")], links: { next: null } };
    if (u.includes(`/accounts/${ESC}`)) return { balance: { balance: 0 }, deleted: true };
    if (u.includes(`/topics/${Q}/messages`)) return { messages: [] };
    if (u.includes(`/schedules/${EXIT}`)) return { executed_timestamp: "1796523824.036553685" };
    if (u.includes("/transactions?timestamp=1796523824.036553685")) return { transactions: [{ scheduled: true, result: "SUCCESS" }] };
    return null;
  };
  const o = await loanOutcome({ ensName: "loan-24.kc.eth", escrow: ESC, exitSchedule: EXIT, hcsTopic: L, hcsSeq: "4", liquidatorTopic: Q, network: "testnet", mirror: "https://m.test" }, getJson);
  assert.equal(o.kind, "exit");
  assert.equal(o.alias, "loan-3");
  assert.ok(urls.some((u) => u.endsWith("page=2")), "second page read");
  assert.ok(urls.some((u) => u.includes(`/topics/${Q}/messages?timestamp=gte:1796523309.1`)), "liquidator topic read from the open on");
});

test("run alias -> ENS name from round + committee pairs; A2A replies say both", () => {
  const msgs = [m(L, 1, { type: "round", round: "loan-3-live-7", loan: "loan-24.kc.eth" }), m(L, 2, { type: "committee", round: "loan-3-live-7", loan: "loan-3" })];
  const map = aliasToEns(msgs);
  assert.equal(map.get("loan-3"), "loan-24.kc.eth");
  assert.equal(withEnsName({ type: "terms", loan: "loan-3" }, map).loan, "loan-3 (ENS loan-24)");
  assert.equal(withEnsName({ type: "vote", loan: "loan-24.kc.eth" }, map).loan, "loan-24.kc.eth");
});

test("\"latest decision\" means any decision; the lender node's ticks are asked for as \"node decision\"", () => {
  assert.deepEqual(parseAsk({ parts: [{ text: "latest decision" }] }), { skill: "latest-decision" });
  assert.deepEqual(parseAsk({ parts: [{ text: "latest node decision" }] }), { skill: "latest-decision", type: "decision" });
});

const input: CardInput = { name: "oracle-a.kc.eth", label: "oracle-a", role: "oracle venue-watcher", account: "0.0.11754875", network: "testnet", topic: "0.0.11754889",
  publicKey: "302d", uaid: "uaid:aid:x", erc8004: "469", erc8004Registry: "eip155:296:0x8004", payment: "0x0001000002012800", payIn: ["eip155:296 native"],
  ensBlock: "12279641", site: "https://s.example", mirror: "https://testnet.mirrornode.hedera.com" };

// the same fields src/ensRecords.ts a2aCard() publishes (pinned here by value: the web build must not reach outside web/)
test("the live card and the snapshot: A2A v1.0 required fields, ENS identity, the endpoint, and which skills are HCS-only", () => {
  const live = buildCard({ ...input, status: "voted hold on loan-24", lastVote: "{}" }, "live"), snap = buildCard(input, "snapshot");
  assert.match(live.description, /built from ENS oracle-a\.kc\.eth at Sepolia block 12279641 when it was requested/);
  assert.match(snap.description, /Static snapshot .* served only when the live ENS read fails/);
  for (const c of [live, snap]) for (const k of ["name", "description", "supportedInterfaces", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) assert.ok(k in c, k);
  assert.deepEqual(snap.supportedInterfaces, [{ url: "https://s.example/api/a2a/oracle-a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    { url: "https://s.example/api/a2a/oracle-a", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    { url: "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754889/messages", protocolBinding: "HEDERA-HCS", protocolVersion: "1.0" }]);
  assert.deepEqual(snap.capabilities.extensions[0].params, { ens: "oracle-a.kc.eth", hederaNetwork: "testnet", hederaAccount: "0.0.11754875", hederaTopic: "0.0.11754889",
    hederaPublicKey: "302d", hcs14Uaid: "uaid:aid:x", erc8004AgentId: "469", erc8004Registry: "eip155:296:0x8004", paymentPreference: "0x0001000002012800", payIn: ["eip155:296 native"] });
  assert.equal((live.capabilities.extensions[0].params as { status?: string }).status, "voted hold on loan-24");
  assert.deepEqual(snap.skills.map((s) => s.id), ["latest-decision", "loan", "vote-liquidation", "co-sign"]);
  assert.ok(snap.skills.slice(2).every((s) => s.tags.includes("hcs-only") && /not callable over A2A/.test(s.description)));
  assert.deepEqual(buildCard({ ...input, label: "lender" }, "live").skills.slice(2).map((s) => s.id), ["quote", "price-loan", "open-loan", "record-loan"]);
  assert.deepEqual([snap.provider, snap.version], [{ organization: "keyring-credit", url: "https://s.example" }, "ens-block-12279641"]);
});

test("ENSIP-31 payment preference decodes; a malformed record is void", () => {
  assert.deepEqual(payInOf("0x0001000002012800"), ["eip155:296 native"]);
  assert.deepEqual(payInOf("0x000100000201281400000000000000000000000000000000002b9f3b"), ["eip155:296:0x00000000000000000000000000000000002b9f3b"]);
  assert.equal(payInOf("0x0001000002"), null);
});

test("card: ENS unreadable -> the static snapshot, marked as one; nothing served for a bad label", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (u: unknown) => {
    if (String(u).endsWith("/agents/oracle-a/agent-card.snapshot.json")) return new Response(JSON.stringify({ name: "oracle-a.keyring-credit.eth", description: "Static snapshot" }), { status: 200 });
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  try {
    const r = await cardResponse("oracle-a", "https://snap.test");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-card-source"), "static-snapshot");
    assert.match(r.headers.get("x-ens-error") ?? "", /Sepolia RPC did not answer/);
    assert.equal(((await r.json()) as { description: string }).description, "Static snapshot");
    const none = await cardResponse("oracle-z", "https://snap.test");
    assert.equal(none.status, 503);
    assert.equal((await cardResponse("Bad..x", "https://snap.test")).status, 404);
  } finally { globalThis.fetch = saved; }
});

test("card: a hanging RPC still falls back to the snapshot within the time budget", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = ((u: unknown, init?: RequestInit) => {
    if (String(u).endsWith("/agents/oracle-b/agent-card.snapshot.json")) return Promise.resolve(new Response("{\"name\":\"snap\"}", { status: 200 }));
    return new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
  }) as typeof fetch;
  try {
    const t0 = Date.now();
    const r = await cardResponse("oracle-b", "https://hang.test");
    assert.equal(r.headers.get("x-card-source"), "static-snapshot");
    assert.match(r.headers.get("x-ens-error") ?? "", /longer than 5 s|did not answer/);
    assert.ok(Date.now() - t0 < 7000, `fell back after ${Date.now() - t0} ms`);
  } finally { globalThis.fetch = saved; }
});

test("loanOutcome stops reading the lender topic once the outcome is in hand", async () => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  const msg = (seq: number, body: unknown) => ({ topic_id: L, sequence_number: seq, consensus_timestamp: `17965230${seq}.1`, message: enc(body) });
  const urls: string[] = [];
  const getJson = async (u: string) => {
    urls.push(u);
    if (u.includes("sequencenumber=gte:18")) return { messages: [msg(18, { type: "open", loan: "loan-2", escrow: ESC }), msg(19, { type: "repaid", loan: "loan-2", paidUsdc: 0.218173 })], links: { next: "/api/v1/topics/0.0.100/messages?page=2" } };
    if (u.includes(`/accounts/${ESC}`)) return { balance: { balance: 0 }, deleted: true };
    return { messages: [] };
  };
  const o = await loanOutcome({ ensName: "loan-21.kc.eth", escrow: ESC, exitSchedule: EXIT, hcsTopic: L, hcsSeq: 18, liquidatorTopic: Q, mirror: "https://m.test" }, getJson);
  assert.equal(o.kind, "repaid");
  assert.ok(!urls.some((u) => u.endsWith("page=2")), "no second page");
  assert.ok(!urls.some((u) => u.includes("/schedules/")), "no exit read for a repaid loan");
});
