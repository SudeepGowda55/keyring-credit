import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { aidDataFor, aidOf, base58, hcs1Assemble, hcs1Chunks, parseUaid, uaidOf } from "../src/hcs14.ts";

// An independent base58 (BigInt) to check the byte-loop encoder against.
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58big(b: Uint8Array) {
  let n = BigInt("0x" + (Buffer.from(b).toString("hex") || "0")), s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  let z = 0; while (z < b.length && b[z] === 0) z++;
  return "1".repeat(z) + s;
}

test("base58 agrees with a BigInt encoder, leading zeros included", () => {
  for (let i = 1; i < 500; i++) { const b = randomBytes(i % 64 || 1); if (i % 5 === 0) b[0] = 0; assert.equal(base58(b), b58big(b)); }
  assert.equal(base58(Buffer.from("hello world")), "StV1DL6CwTryKyV");
});

test("AID = base58(SHA-384(canonical JSON)), fields normalised and in the reference key order", () => {
  const d = { registry: "Self ", name: " oracle-a.keyring-credit.eth", version: "1", protocol: "Keyring-Credit", nativeId: "hedera:testnet:0.0.1", skills: [3, 1] };
  const canonical = '{"skills":[1,3],"name":"oracle-a.keyring-credit.eth","nativeId":"hedera:testnet:0.0.1","protocol":"keyring-credit","registry":"self","version":"1"}';
  assert.equal(aidOf(d), b58big(createHash("sha384").update(canonical).digest()));
});

test("UAID string carries nativeId and the ENS name as domain, and parses back", () => {
  const u = uaidOf(aidDataFor("oracle-a.keyring-credit.eth", "0.0.123", "testnet"));
  assert.match(u, /^uaid:aid:[1-9A-HJ-NP-Za-km-z]+;uid=0;registry=self;proto=keyring-credit;nativeId=hedera:testnet:0\.0\.123;domain=oracle-a\.keyring-credit\.eth$/);
  const p = parseUaid(u)!;
  assert.equal(p.target, "aid");
  assert.equal(p.params.domain, "oracle-a.keyring-credit.eth");
  assert.equal(p.id, aidOf(aidDataFor("oracle-a.keyring-credit.eth", "0.0.123", "testnet")));
});

test("HCS-1: chunks fit one HCS message, reassemble in any order, and a changed byte is caught", () => {
  const f = Buffer.from(JSON.stringify({ x: randomBytes(1500).toString("base64") }));
  const { memo, chunks } = hcs1Chunks(f);
  assert.match(memo, /^[0-9a-f]{64}:zstd:base64$/);
  assert.ok(chunks.length > 1 && chunks.every((c) => Buffer.byteLength(c) <= 1024));
  assert.ok(JSON.parse(chunks[0]).c.startsWith("data:application/json;base64,"));
  assert.deepEqual(hcs1Assemble([...chunks].reverse(), memo), f);
  assert.throws(() => hcs1Assemble(chunks, "0".repeat(64) + ":zstd:base64"), /SHA-256/);
});
