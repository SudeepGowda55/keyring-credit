// The oracle's second, independent price source (SaucerSwap V1 HBAR/USDC pool reserves via a mirror-node eth_call) and the
// rule that its own two sources must agree before it checks anyone else's snapshot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { admitSnapshot, decodeReserves, DEX_MIN_USDC_RESERVE, OwnDataRefused, sourcesAgree } from "../src/market.ts";
import { PRICE_TOLERANCE } from "../src/math.ts";

// getReserves() as the Hedera mainnet mirror node returned it for pair 0.0.1462797 on 2026-12-05 (reserve0 USDC, reserve1 WHBAR, last-trade time)
const CAPTURED = "0x0000000000000000000000000000000000000000000000000000002b4580a2380000000000000000000000000000000000000000000000000001702c8a9e6297000000000000000000000000000000000000000000000000000000006b1473c2";

test("getReserves decodes to USD per HBAR with the pool's 2% sell-side depth", () => {
  const d = decodeReserves(CAPTURED);
  assert.equal(d.price, 0.04591);
  assert.equal(d.usdcReserve, 185850);
  assert.equal(d.hbarReserve, 4048116);
  assert.equal(d.depthUsd2pct, Math.round(185849.651768 * (1 / Math.sqrt(0.98) - 1))); // ~$1.9k: a thin venue
  assert.equal(d.lastTradeSec, 0x6b1473c2);
});

test("malformed or empty reserves are rejected, not read as a price", () => {
  assert.throws(() => decodeReserves("0x"), /unexpected return data/);
  assert.throws(() => decodeReserves(CAPTURED.slice(0, -2)), /unexpected return data/);
  assert.throws(() => decodeReserves("0x" + "0".repeat(192)), /empty pool/);
});

test("the two own sources must agree within the price tolerance (a hard edge)", () => {
  const dex = (price: number) => ({ price, usdcReserve: 180_000 });
  assert.deepEqual(sourcesAgree(0.0459, dex(0.0459)), { ok: true, diff: 0 });
  assert.equal(sourcesAgree(0.0459 * (1 + PRICE_TOLERANCE) - 1e-9, dex(0.0459)).ok, true);
  const off = sourcesAgree(0.0459 * (1 + PRICE_TOLERANCE) + 1e-6, dex(0.0459));
  assert.equal(off.ok, false);
  if (!off.ok) { assert.equal(off.refused, "own-sources-disagree"); assert.match(off.reason, /CoinGecko venue median .* SaucerSwap pool 0.0459: 3\.0% apart, limit 3%/); }
  assert.equal(sourcesAgree(0.024, dex(0.0459)).ok, false); // a CoinGecko read showing a crash the chain does not see
});

test("a missing, empty or thin second source fails closed", () => {
  for (const d of [null, { price: 0, usdcReserve: 180_000 }, { price: NaN, usdcReserve: 180_000 }, { price: 0.0459, usdcReserve: DEX_MIN_USDC_RESERVE - 1 }]) {
    const r = sourcesAgree(0.0459, d);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.refused, "own-data-unavailable");
  }
  assert.equal(sourcesAgree(NaN, { price: 0.0459, usdcReserve: 180_000 }).ok, false);
});

test("a live snapshot is refused with the own-read's reason when the oracle's own sources disagree", () => {
  const live = { kind: "live", venues: { binance: 0.0459, coinbase: 0.046, kraken: 0.0458 } };
  const err = new OwnDataRefused("own-sources-disagree", "my own sources disagree: CoinGecko venue median 0.0459, SaucerSwap pool 0.04: 14.8% apart, limit 3%");
  const a = admitSnapshot(live, { demo: false, ownMedian: 0.0459, ownError: err }); // even with a median at hand: not checked against a source the other disagrees with
  assert.equal(a.ok, false);
  if (!a.ok) { assert.equal(a.refused, "own-sources-disagree"); assert.match(a.reason, /not checked: my own sources disagree/); }
  const b = admitSnapshot(live, { demo: false, ownMedian: null, ownError: new Error("network down") }); // any other failure: unavailable, as before
  assert.equal(b.ok, false);
  if (!b.ok) assert.equal(b.refused, "own-data-unavailable");
  assert.equal(admitSnapshot(live, { demo: false, ownMedian: 0.0459 }).ok, true); // no error: unchanged
});
