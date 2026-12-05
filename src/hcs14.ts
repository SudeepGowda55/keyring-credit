// HCS-14 Universal Agent IDs and HCS-1 files: pure functions, no network.
// The AID hash follows the HOL reference implementation (@hashgraphonline/standards-sdk, hcs-14 canonicalizeAgentData):
// SHA-384 over canonical JSON with keys in the order skills, name, nativeId, protocol, registry, version; base58 (bitcoin alphabet).
import { createHash } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync, constants as zc } from "node:zlib";

export const PROTO = "keyring-credit";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  if (zeros === bytes.length) return "1".repeat(zeros);
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) { const v = (digits[j] << 8) + carry; digits[j] = v % 58; carry = (v / 58) | 0; }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => B58[d]).join("");
}

export type AidData = { registry: string; name: string; version: string; protocol: string; nativeId: string; skills: number[] };
/** HCS-14 AID: SHA-384 over the canonical JSON (key order as in the reference SDK), base58. */
export function aidOf(d: AidData) {
  const n = { skills: [...d.skills].sort((a, b) => a - b), name: d.name.trim(), nativeId: d.nativeId.trim(), protocol: d.protocol.trim().toLowerCase(),
    registry: d.registry.trim().toLowerCase(), version: d.version.trim() };
  return base58(createHash("sha384").update(JSON.stringify(n), "utf8").digest());
}
export const nativeIdOf = (account: string, network: string) => `hedera:${network}:${account}`;
export const aidDataFor = (ensName: string, account: string, network: string): AidData =>
  ({ registry: "self", name: ensName, version: "1", protocol: PROTO, nativeId: nativeIdOf(account, network), skills: [] });
export const uaidOf = (d: AidData) => `uaid:aid:${aidOf(d)};uid=0;registry=${d.registry};proto=${d.protocol};nativeId=${d.nativeId};domain=${d.name}`;

export function parseUaid(u: string) {
  const m = u.match(/^uaid:(aid|did):([^;]+);?(.*)$/);
  if (!m) return null;
  const params = Object.fromEntries(m[3].split(";").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  return { target: m[1], id: m[2], params: params as Record<string, string> };
}

// ---------- HCS-1 file (zstd, base64, data-URI prefix on chunk 0, {o, c} chunks) ----------
const PREFIX = "data:application/json;base64,";
export function hcs1Chunks(file: Buffer) {
  const body = PREFIX + zstdCompressSync(file, { params: { [zc.ZSTD_c_compressionLevel]: 10 } }).toString("base64");
  const out: string[] = [];
  for (let o = 0; o * 900 < body.length; o++) out.push(JSON.stringify({ o, c: body.slice(o * 900, (o + 1) * 900) }));
  return { memo: `${createHash("sha256").update(file).digest("hex")}:zstd:base64`, chunks: out };
}
export function hcs1Assemble(messages: string[], memo: string) {
  const parts = messages.map((m) => JSON.parse(m) as { o: number; c: string }).sort((a, b) => a.o - b.o);
  const joined = parts.map((p) => p.c).join("");
  const file = zstdDecompressSync(Buffer.from(joined.slice(joined.indexOf(",") + 1), "base64"));
  if (createHash("sha256").update(file).digest("hex") !== memo.split(":")[0]) throw new Error("profile bytes do not match the topic's SHA-256 memo");
  return file;
}
