// The 30-day market history (src/market.ts monthCache): one shared read per process, kept an hour, the old copy served at once
// when a refresh fails (a CoinGecko 429), a failure never cached. No network: the reader and the clock are injected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MONTH_PATH, MONTH_RETRY_MS, MONTH_TTL_MS, monthCache } from "../src/market.ts";

function fake() {
  const calls: { path: string; tries: number }[] = [];
  let t = 1_000_000, next: () => Promise<any> = async () => ({ prices: [[0, 1]] });
  const read = (path: string, tries: number) => { calls.push({ path, tries }); return next(); };
  return { calls, read, now: () => t, advance: (ms: number) => { t += ms; }, answer: (f: () => Promise<any>) => { next = f; } };
}

test("one read serves every caller for an hour; concurrent callers share one request", async () => {
  const f = fake(), month = monthCache(f.read, f.now);
  const [a, b] = await Promise.all([month(), month()]);
  assert.equal(f.calls.length, 1, "two concurrent callers, one request");
  assert.deepEqual(f.calls[0], { path: MONTH_PATH, tries: 4 }, "a cold read gets the full retry budget");
  assert.equal(a.data, b.data);
  f.advance(MONTH_TTL_MS);
  await month();
  assert.equal(f.calls.length, 1, "still fresh at exactly one hour");
  f.advance(1);
  f.answer(async () => ({ prices: [[0, 2]] }));
  const c = await month();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(c, { data: { prices: [[0, 2]] }, stale: false });
});

test("a failed refresh (429) serves the old copy at once, after ONE attempt; the next try waits 5 min", async () => {
  const f = fake(), month = monthCache(f.read, f.now);
  const first = await month();
  f.advance(MONTH_TTL_MS + 1);
  f.answer(async () => { throw new Error("coingecko: HTTP 429"); });
  const r = await month();
  assert.deepEqual(r, { data: first.data, stale: true });
  assert.equal(f.calls.at(-1)!.tries, 1, "no minute of backoff when there is a copy to serve");
  const n = f.calls.length;
  f.advance(MONTH_RETRY_MS - 1);
  assert.deepEqual(await month(), { data: first.data, stale: true });
  assert.equal(f.calls.length, n, "no new request for 5 min while the API is rate-limiting");
  f.advance(1);
  f.answer(async () => ({ prices: [[0, 3]] }));
  assert.deepEqual(await month(), { data: { prices: [[0, 3]] }, stale: false }, "the stale copy was not cached as fresh");
  assert.equal(f.calls.length, n + 1);
});

test("with no copy yet, a failure is thrown and not cached", async () => {
  const f = fake(), month = monthCache(f.read, f.now);
  f.answer(async () => { throw new Error("coingecko: HTTP 429"); });
  await assert.rejects(month(), /429/);
  f.answer(async () => ({ prices: [[0, 4]] }));
  assert.deepEqual(await month(), { data: { prices: [[0, 4]] }, stale: false });
  assert.equal(f.calls.length, 2);
});
