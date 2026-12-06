// The committee guard, as the browser panel applies it. Same rules as the agents' own check (src/checks.ts directoryProblems),
// copied here because the site does not import the agents' code: the escrow is 2-of-[borrower, lender agent, committee k-of-n],
// so the committee is one vote, and a committee cannot protect a borrower when
//   - its threshold is not a whole number from 2 to the member count (1 hands the committee's vote to any single oracle),
//   - a member is listed twice (same key or same account: one oracle counted twice),
//   - a member key is also the lender agent's or the liquidator's (the lender side alone makes two of the three votes).
// The lender and the liquidator may share an account (the one-loan cast does): not checked, as in the agents' check.
// No imports: the panel and the unit tests (node, no bundler) both load this file.

export type AgentLike = { name: string; account: string | null; publicKey: string | null };
export type CommitteeDir = { lender: AgentLike; liquidator: AgentLike; threshold: string | number | null; members: AgentLike[] };

// Hedera public keys as ENS publishes them (DER hex, or raw hex), reduced to the raw key the SDK's toStringRaw() gives:
// ED25519 32 bytes, ECDSA secp256k1 33 bytes compressed. null: not a key this check can read.
const DER: [prefix: string, rawHexLen: number][] = [
  ["302a300506032b6570032100", 64], // ED25519
  ["302d300706052b8104000a032200", 66], // ECDSA secp256k1, compressed
  ["3036301006072a8648ce3d020106052b8104000a032200", 66], // ECDSA secp256k1, compressed, with the id-ecPublicKey OID
  ["3056301006072a8648ce3d020106052b8104000a034200", 130], // ECDSA secp256k1, uncompressed
];
export function rawKey(publicKey: string | null): string | null {
  if (!publicKey) return null;
  let h = publicKey.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]+$/.test(h)) return null;
  for (const [p, n] of DER) if (h.startsWith(p) && h.length === p.length + n) { h = h.slice(p.length); break; }
  if (h.length === 130 && h.startsWith("04")) h = (parseInt(h.slice(-1), 16) % 2 ? "03" : "02") + h.slice(2, 66); // compress
  if (h.length === 64) return h;
  if (h.length === 66 && (h.startsWith("02") || h.startsWith("03"))) return h;
  return null;
}

/** Every reason this committee cannot protect a borrower; empty when it can. Members whose key was not read (null) are skipped
 *  for the key checks: an unread record is never a problem, only a wrong one. */
export function committeeProblems(dir: CommitteeDir): string[] {
  const why: string[] = [];
  const m = dir.members;
  const t = typeof dir.threshold === "number" ? dir.threshold : dir.threshold == null || String(dir.threshold).trim() === "" ? NaN : Number(dir.threshold);
  if (!m.length) why.push("committee.members lists no members");
  if (!Number.isInteger(t) || t < 2 || t > m.length)
    why.push(`committee threshold ${dir.threshold ?? "(not set)"} does not fit ${m.length} members (it must be at least 2 and at most the member count: one oracle alone is never the committee)`);
  const keys = m.map((x) => ({ name: x.name, raw: rawKey(x.publicKey), account: x.account }));
  for (const [i, k] of keys.entries()) if (m[i].publicKey && !k.raw) why.push(`${k.name} publishes an unreadable hedera.publicKey`);
  const twice = (f: (k: (typeof keys)[number]) => string | null, what: string) => {
    const seen = new Map<string, string>();
    for (const k of keys) { const v = f(k); if (!v) continue; const first = seen.get(v); if (first) why.push(`${first} and ${k.name} have the same ${what}: one member counted twice`); else seen.set(v, k.name); }
  };
  twice((k) => k.raw, "key");
  twice((k) => k.account, "account");
  const others = [{ role: `the lender agent (${dir.lender.name})`, raw: rawKey(dir.lender.publicKey) }, { role: `the liquidator (${dir.liquidator.name})`, raw: rawKey(dir.liquidator.publicKey) }];
  for (const k of keys) for (const o of others) if (k.raw && o.raw && k.raw === o.raw) why.push(`${k.name}'s key is also the key of ${o.role}: that side alone could make two of the escrow's three votes`);
  return why;
}
