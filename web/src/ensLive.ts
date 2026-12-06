// Live ENS panel: the browser itself resolves the agent directory from Sepolia (ENSv2 Universal Resolver) and checks each
// agent's published Hedera key, its HCS-14 identity (UAID hash, HCS-11 profile, link back to the ENS name) and its ERC-8004
// token (owner = the ENS-named account, registration file names the ENS name, ENSIP-25 record present) against the
// Hedera mirror node, its ENSIP-28 owned account (the consent signature is recovered here) and its ENSIP-31 payment
// preference. Nothing about the agents is baked in: the only build-time input is the parent name. The recorded run log
// (data/run.json) is used only to label this run's loan-N names with the loan numbers this page uses, and for the ask and amount
// lent of loans recorded before those were written to ENS.
// Reads are batched into Multicall3 calls (one eth_call carries dozens of Universal Resolver reads). A read the RPC did not
// answer is never taken for a missing record: the name shows "RPC unavailable, retry" instead of MISMATCH.
import { BaseError, ContractFunctionRevertedError, bytesToHex, createPublicClient, decodeAbiParameters, decodeFunctionResult, encodeFunctionData, hashTypedData, hexToBytes, http, keccak256, namehash,
  parseAbi, recoverPublicKey, sliceHex, toHex, type Address, type Hex } from "viem";
import { packetToBytes } from "viem/ens";
import { sepolia } from "viem/chains";
import { decompress } from "fzstd";
import { REPO, esc, tags } from "./common";
import { committeeProblems } from "./committee";
import run from "./data/run.json";
import { loanOutcome, type Outcome } from "../api/_lib/outcome.mjs";
import "./ensLive.css";

const PARENT: string = import.meta.env.VITE_ENS_PARENT ?? "keyring-credit.eth";
const RPC: string = import.meta.env.VITE_ENS_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const UR: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"; // ENSv2 Universal Resolver (Sepolia)
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const pub = createPublicClient({ chain: sepolia, transport: http(RPC, { timeout: 15000 }), batch: { multicall: { batchSize: 16384, wait: 32 } } });

// names with at least one read the RPC did not answer (a revert is an answer: the record is not set)
const unread = new Set<string>();
// a revert is an answer only when revert bytes came back; a JSON-RPC error body (-32603, -32005, ...) or no response is not
const answered = (e: unknown) => {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  return r instanceof ContractFunctionRevertedError && !!r.raw && r.raw !== "0x";
};
const miss = (name: string, e: unknown) => { if (!answered(e)) unread.add(name); };
const text = async (name: string, key: string) => {
  try { return (await pub.getEnsText({ name, key, universalResolverAddress: UR })) || null; } catch (e) { miss(name, e); return null; }
};
// the Sepolia ENS app renders ENSv2 names (app.ens.domains is mainnet, where these names do not exist)
const ensLink = (name: string) => `<a href="https://sepolia.app.ens.domains/${esc(name)}" target="_blank" rel="noopener">${esc(name)}</a>`;
// ENSIP-24 data records through the Universal Resolver; "0x" when unset
const UR_ABI = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes, address)"]);
const DATA_ABI = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);
const data = async (name: string, key: string): Promise<Hex> => {
  try {
    const [res] = await pub.readContract({ address: UR, abi: UR_ABI, functionName: "resolve",
      args: [toHex(packetToBytes(name)), encodeFunctionData({ abi: DATA_ABI, functionName: "data", args: [namehash(name), key] })] });
    return decodeFunctionResult({ abi: DATA_ABI, functionName: "data", data: res });
  } catch (e) { miss(name, e); return "0x"; }
};
const CHAIN: Record<string, number> = { mainnet: 295, testnet: 296 };
const hashscan = (net: string, kind: string, id: string) => `<a href="https://hashscan.io/${esc(net)}/${esc(kind)}/${esc(id)}" target="_blank" rel="noopener">${esc(id)}</a>`;

// ---------- ERC-8004 in the browser: ENS erc8004.agentId + ENSIP-25 record -> registry on Hedera testnet -> owner and file ----------
const REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const erc7930 = (chainId: number, a: string) => { let r = chainId.toString(16); if (r.length % 2) r = "0" + r; return `0x00010000${(r.length / 2).toString(16).padStart(2, "0")}${r}14${a.slice(2).toLowerCase()}`; };
const ensip25 = (id: string) => `agent-registration[${erc7930(296, REGISTRY)}][${id}]`;
const word = (n: bigint) => n.toString(16).padStart(64, "0");
async function ethCall(base: string, data: string) {
  const r = await fetch(`${base}/api/v1/contracts/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: REGISTRY, data, gas: 15000000 }) });
  if (!r.ok) throw new Error(`registry call ${r.status}`);
  return ((await r.json()).result as string).slice(2);
}
async function erc8004(name: string, base: string, evm: string): Promise<{ ok: boolean; id: string | null; note: string }> {
  const id = await text(name, "erc8004.agentId");
  if (!id) return { ok: false, id, note: "no erc8004.agentId record" };
  if (!(await text(name, ensip25(id)))) return { ok: false, id, note: "ENSIP-25 attestation record missing" };
  const owner = "0x" + (await ethCall(base, "0x6352211e" + word(BigInt(id)))).slice(24, 64);
  if (owner.toLowerCase() !== evm.toLowerCase()) return { ok: false, id, note: `agent ${id} is owned by ${owner}` };
  const out = await ethCall(base, "0xc87b56dd" + word(BigInt(id)));
  const len = parseInt(out.slice(64, 128), 16), hexs = out.slice(128, 128 + len * 2);
  const uri = new TextDecoder().decode(new Uint8Array(hexs.match(/../g)!.map((h) => parseInt(h, 16))));
  const file = JSON.parse(atob(uri.replace(/^data:application\/json;base64,/, "")));
  if (!file.services?.some((x: any) => x.name === "ENS" && x.endpoint === name)) return { ok: false, id, note: `agent ${id}'s registration file does not name ${name}` };
  return { ok: true, id, note: "ERC-8004 linked both ways" };
}

// ---------- ENSIP-28 owned account: accounts[<chain>] lists the agent's Hedera account; its proof is an EIP-712 Consent signed by that account ----------
type Mark = { ok: boolean | null; text: string };
const CONSENT_TYPES = { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" },
  { name: "expiresAt", type: "uint256" }] } as const;
async function owned(name: string, network: string, account: string, evm: string, key: string): Promise<Mark> {
  const chainId = CHAIN[network], list = await data(name, `accounts[${chainId}]`);
  if (list === "0x") return { ok: null, text: "not published" };
  const words = (list.length - 2) / 64, listed = Number.isInteger(words) ? Array.from({ length: words }, (_, i) => `0x${list.slice(26 + i * 64, 2 + (i + 1) * 64)}`) : [];
  const mine = listed.find((a) => a.toLowerCase() === evm.toLowerCase());
  if (!mine) return { ok: false, text: `accounts[${chainId}] does not list ${account}` };
  const rec = await data(name, `accounts[${chainId}][${mine.toLowerCase()}]`);
  if (rec === "0x") return { ok: false, text: "no consent proof" };
  let exp: bigint, sig: Hex;
  try { [exp, sig] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], rec); } catch { return { ok: false, text: "proof is malformed" }; }
  const now = Date.now() / 1000;
  if (!exp || sig === "0x" || now >= Number(exp) || Number(exp) - now > 2 * 365 * 86400) return { ok: false, text: "proof expired or out of range" };
  const hash = hashTypedData({ domain: { name: "ENS Name Owned Accounts", version: "1", chainId: sepolia.id }, types: CONSENT_TYPES, primaryType: "Consent",
    message: { node: namehash(name), accountChainId: BigInt(chainId), account: mine as Address, expiresAt: exp } });
  let pubKey: Hex;
  try { pubKey = await recoverPublicKey({ hash, signature: sig }); } catch { return { ok: false, text: "signature does not recover" }; }
  const b = hexToBytes(pubKey), compressed = bytesToHex(new Uint8Array([b[64] & 1 ? 3 : 2, ...b.slice(1, 33)])).slice(2);
  const signer = keccak256(sliceHex(pubKey, 1)).slice(-40);
  const until = new Date(Number(exp) * 1000).toISOString().slice(0, 10);
  // ENSIP-28 as written: the recovered address is the listed account. A Hedera account without an EVM alias has a long-zero
  // address that no key recovers to, so the recovered key is matched against the account's key on the mirror node instead.
  if (signer === mine.slice(2).toLowerCase()) return { ok: true, text: `${account} signed · ENSIP-28 ecrecover · until ${until}` };
  if (key && compressed === key.toLowerCase())
    return { ok: true, text: `${account} signed · Hedera key match, not ENSIP-28 ecrecover (account has no EVM alias) · until ${until}` };
  return { ok: false, text: "signed by another key" };
}

// ---------- ENSIP-31 payment preference: ERC-7930 entries, a 20-byte token or an empty address (the chain's native asset) ----------
const NATIVE: Record<number, string> = { 295: "HBAR · Hedera mainnet", 296: "HBAR · Hedera testnet" };
async function payment(name: string): Promise<Mark> {
  const v = await data(name, "payment-preference");
  if (v === "0x") return { ok: null, text: "not published" };
  const b = hexToBytes(v), out: string[] = [];
  for (let i = 0; i < b.length;) {
    const ok = b.length - i >= 6 && b[i] === 0 && b[i + 1] === 1 && b[i + 2] === 0 && b[i + 3] === 0 && b[i + 4] > 0;
    const refLen = ok ? b[i + 4] : 0, alen = ok ? b[i + 5 + refLen] : -1, start = i + 6 + refLen;
    if (!ok || (alen !== 0 && alen !== 20) || b.length < start + alen) return { ok: false, text: "malformed: whole record ignored (ENSIP-31)" };
    const chainId = Number(BigInt(bytesToHex(b.slice(i + 5, i + 5 + refLen)))), addr = bytesToHex(b.slice(start, start + alen));
    if (!alen) out.push(esc(NATIVE[chainId] ?? `native · chain ${chainId}`));
    else if (NATIVE[chainId] && /^0x0{24}/.test(addr)) { // an HTS token at its long-zero address
      const id = `0.0.${BigInt(addr)}`, net = chainId === 295 ? "mainnet" : "testnet";
      const sym = await fetch(`${MIRROR[net]}/api/v1/tokens/${id}`).then((r) => (r.ok ? r.json() : null)).then((t) => t?.symbol as string | undefined).catch(() => undefined);
      out.push(`${sym ? esc(sym) + " " : ""}${hashscan(net, "token", id)} · Hedera ${net}`);
    } else out.push(`${esc(addr)} · chain ${chainId}`);
    i = start + alen;
  }
  return { ok: true, text: out.join(", ") || "empty" };
}
// ---------- ENSIP-11 addr on the agent's Hedera chain: paying the name pays the agent's own account ----------
async function payTo(name: string, network: string, evm: string): Promise<Mark> {
  const chain = CHAIN[network];
  if (!chain) return { ok: null, text: "no public Hedera chain" };
  const coinType = BigInt((0x80000000 | chain) >>> 0);
  const got = await pub.getEnsAddress({ name, coinType, universalResolverAddress: UR }).catch((e) => { miss(name, e); return null; });
  if (!got) return { ok: null, text: "not published" };
  return got.toLowerCase() === evm.toLowerCase()
    ? { ok: true, text: `${esc(got.slice(0, 10))}… = the agent's account · coin type ${coinType} (chain ${chain})` }
    : { ok: false, text: `${esc(got.slice(0, 10))}… is not the agent's account` };
}
// ---------- ENSIP-11 addr(60): set only for an agent whose Hedera account carries its ECDSA key's EVM alias (same key, same address on Ethereum) ----------
async function ethAddr(name: string, evm: string): Promise<Mark | undefined> {
  const got = await pub.getEnsAddress({ name, universalResolverAddress: UR }).catch((e) => { miss(name, e); return null; });
  if (!got) return undefined;
  return got.toLowerCase() === evm.toLowerCase() ? { ok: true, text: `${esc(got.slice(0, 10))}… = the agent key's EVM alias` } : { ok: false, text: `${esc(got.slice(0, 10))}… is not the agent's alias` };
}
// on a row with unanswered reads an empty value means "not read", never "not published"
const NOT_READ = `<span class="muted">not read (RPC unavailable)</span>`;
const markRow = (r: { status: string }, m?: Mark) => (r.status === "unavailable" && (!m || m.ok === null) ? NOT_READ : mark(m));
const mark = (m?: Mark) => !m ? "—" : `${m.ok === true ? `<span class="ens-ok">✓</span> ` : m.ok === false ? `<span class="ens-no">✗</span> ` : ""}${m.ok === null ? `<span class="muted">${esc(m.text)}</span>` : m.text}`;

type Row = { name: string; role: string; account: string | null; topic: string | null; publicKey: string | null; network: string | null; status: "match" | "mismatch" | "missing" | "unknown" | "unavailable"; note: string;
  id?: { ok: boolean; uaid: string | null; profile?: string; note: string }; erc?: { ok: boolean; id: string | null; note: string };
  owned?: Mark; pay?: Mark; to?: Mark; eth?: Mark; a2a?: string | null; context?: string | null };

// ---------- HCS-14 in the browser: ENS hcs14.uaid -> AID hash -> account memo -> HCS-1 profile (zstd, SHA-256) -> back to the ENS name ----------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array) {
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
const digest = async (alg: string, data: Uint8Array | string) =>
  new Uint8Array(await crypto.subtle.digest(alg, (typeof data === "string" ? new TextEncoder().encode(data) : data) as BufferSource));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hcs14(name: string, account: string, network: string, publicKey: string, uaid: string | null): Promise<NonNullable<Row["id"]>> {
  const no = (note: string) => ({ ok: false, uaid, note });
  if (!uaid) return no("no hcs14.uaid record");
  const m = uaid.match(/^uaid:aid:([^;]+);(.*)$/);
  if (!m) return no("not an HCS-14 AID");
  const p = Object.fromEntries(m[2].split(";").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  if (p.nativeId !== `hedera:${network}:${account}`) return no(`UAID names ${p.nativeId}`);
  if (p.domain !== name) return no(`UAID belongs to ${p.domain}`);
  const canonical = JSON.stringify({ skills: [], name, nativeId: p.nativeId, protocol: p.proto, registry: p.registry, version: "1" });
  if (base58(await digest("SHA-384", canonical)) !== m[1]) return no("UAID hash does not match its fields");
  const base = MIRROR[network];
  const acct = await (await fetch(`${base}/api/v1/accounts/${account}`)).json();
  const topic = String(acct.memo ?? "").match(/^hcs-11:hcs:\/\/1\/(0\.0\.\d+)$/)?.[1];
  if (!topic) return no(`account memo is not an HCS-11 profile pointer`);
  const t = await (await fetch(`${base}/api/v1/topics/${topic}`)).json();
  if (!/^[0-9a-f]{64}:zstd:base64$/.test(t.memo ?? "") || t.admin_key || !publicKey.toLowerCase().endsWith(String(t.submit_key?.key ?? "x").toLowerCase().slice(-64)))
    return { ok: false, uaid, profile: topic, note: "profile topic is not an agent-keyed HCS-1 file" };
  const msgs = (await (await fetch(`${base}/api/v1/topics/${topic}/messages?limit=100&order=asc`)).json()).messages ?? [];
  const joined = msgs.map((x: any) => JSON.parse(atob(x.message))).sort((a: any, b: any) => a.o - b.o).map((x: any) => x.c).join("");
  const file = decompress(b64(joined.slice(joined.indexOf(",") + 1)));
  if (hex(await digest("SHA-256", file)) !== t.memo.split(":")[0]) return { ok: false, uaid, profile: topic, note: "profile bytes do not match the topic hash" };
  const prof = JSON.parse(new TextDecoder().decode(file));
  if (prof.uaid !== uaid || prof.properties?.ens !== name) return { ok: false, uaid, profile: topic, note: `profile points back to ${prof.properties?.ens}` };
  return { ok: true, uaid, profile: topic, note: "linked both ways" };
}

const UNAVAILABLE = "RPC unavailable: some of this name's records could not be read, so nothing is concluded. Retry.";
async function agent(label: string, role: string): Promise<Row> {
  const r = await agentRow(label, role);
  return unread.has(r.name) ? { ...r, status: "unavailable", note: UNAVAILABLE } : r;
}
async function agentRow(label: string, role: string): Promise<Row> {
  const name = `${label}.${PARENT}`;
  const [account, topic, publicKey, network, uaid] = await Promise.all(["hedera.account", "hedera.topic", "hedera.publicKey", "hedera.network", "hcs14.uaid"].map((k) => text(name, k)));
  if (!account || !publicKey || !network) return { name, role, account, topic, publicKey, network, status: "missing", note: "record missing: no loan can open" };
  const base = MIRROR[network];
  if (!base) return { name, role, account, topic, publicKey, network, status: "unknown", note: `${network} has no public mirror node to check against` };
  try {
    const r = await fetch(`${base}/api/v1/accounts/${account}`);
    if (!r.ok) return { name, role, account, topic, publicKey, network, status: "mismatch", note: `account not found on ${network}` };
    const a = await r.json();
    const onChain: string = a.key?.key ?? "";
    const ok = !!onChain && publicKey.toLowerCase().endsWith(onChain.toLowerCase().slice(-64));
    const id = await hcs14(name, account, network, publicKey, uaid).catch((e) => ({ ok: false, uaid, note: `identity check failed: ${String(e.message ?? e).slice(0, 60)}` }));
    const erc = network === "testnet" ? await erc8004(name, base, a.evm_address ?? "").catch((e) => ({ ok: false, id: null, note: `ERC-8004 check failed: ${String(e.message ?? e).slice(0, 60)}` })) : undefined;
    const ecdsa = a.key?._type === "ECDSA_SECP256K1" ? onChain : "";
    const [own, pay, context, to, eth, a2a] = await Promise.all([owned(name, network, account, a.evm_address ?? "", ecdsa).catch(() => ({ ok: false, text: "consent check failed" })),
      payment(name), text(name, "agent-context"), payTo(name, network, a.evm_address ?? "").catch(() => ({ ok: false, text: "addr check failed" })),
      ethAddr(name, a.evm_address ?? ""), text(name, "agent-endpoint[a2a]")]);
    // a missing ENSIP-28 / ENSIP-31 record is shown as not published; a published consent that does not verify breaks the row
    return { name, role, account, topic, publicKey, network, status: ok && id.ok && (!erc || erc.ok) && own.ok !== false && to.ok !== false && eth?.ok !== false ? "match" : "mismatch", id, erc, owned: own, pay, to, eth, a2a, context,
      note: !ok ? `ENS key differs from ${account}'s key on ${network}` : !id.ok ? `HCS-14 identity: ${id.note}` : erc && !erc.ok ? erc.note
        : own.ok === false ? `ENSIP-28 owned account: ${own.text}`
        : to.ok === false ? `ENSIP-11 addr: ${to.text}`
        : eth?.ok === false ? `ENSIP-11 addr(60): ${eth.text}`
        : `key matches ${account} on ${network}${a.deleted ? " (account deleted)" : ""}; HCS-14 profile${erc ? " and ERC-8004 token" : ""}${own.ok ? " and the account's signed consent" : ""} point back to this name` };
  } catch { return { name, role, account, topic, publicKey, network, status: "unknown", note: "mirror node unreachable" }; }
}

// ---------- retired agents: committee.retired lists names that left the directory; each must point at nothing live any more ----------
type Retired = { name: string; label: string; ok: boolean; context: string | null; left: string[]; unavailable?: boolean };
async function retired(label: string): Promise<Retired> {
  const name = `${label}.${PARENT}`;
  const keys = ["hedera.account", "hedera.publicKey", "hedera.topic", "hcs14.uaid", "erc8004.agentId", "agent-endpoint[a2a]"];
  const [context, ...vals] = await Promise.all([text(name, "agent-context"), ...keys.map((k) => text(name, k))]);
  const [accounts, pay, hedAddr] = await Promise.all([data(name, "accounts[296]"), data(name, "payment-preference"),
    pub.getEnsAddress({ name, coinType: BigInt((0x80000000 | 296) >>> 0), universalResolverAddress: UR }).catch((e) => { miss(name, e); return null; })]);
  const left = [...keys.filter((_, i) => vals[i]), ...(accounts !== "0x" ? ["accounts[296]"] : []), ...(pay !== "0x" ? ["payment-preference"] : []), ...(hedAddr ? ["addr(Hedera)"] : [])];
  return { name, label, context, left, ok: !left.length && !!context?.includes("RETIRED"), unavailable: unread.has(name) };
}

// ---------- loan directory: loan-N names grouped by run (a run = the lender agent's HCS topic its open message is on) ----------
type LoanRow = { name: string; topic: string | null; seq: string | null; escrow: string; debt?: string | null; ask?: string | null; lent?: string | null; maturity?: string | null; net?: string | null;
  exit?: string | null; outcome?: Outcome | null; outcomeError?: string };
// the recorded run (web/src/data/run.json): which loan-N name each of its loans got, the ask and what the borrower received
const RUN_LOANS = (run.loans as { id: string; askUsdc: number; events: { text: string }[]; shocks?: { injected?: boolean; decision?: string; kind?: string }[] }[]).map((l) => ({
  id: l.id, ask: l.askUsdc,
  // a liquidation the run triggered with injected prices (a plumbing test), named on the card so its price is not read as market data
  injectedLiq: (l.shocks ?? []).find((x) => x.injected && x.decision === "liquidate")?.kind ?? null,
  ens: l.events.map((e) => e.text.match(/^(loan-\d+\.\S+) recorded by the lender agent/)?.[1]).find(Boolean) ?? null,
  lent: l.events.map((e) => e.text.match(/^borrower received ([\d.]+) USDC/)?.[1]).find(Boolean) ?? null,
  opened: (l.events as { t: string; text: string }[]).find((e) => /^open succeeded/.test(e.text))?.t ?? null }));
const usdc = (micro?: string | null) => (micro && /^\d+$/.test(micro) ? String(Number(micro) / 1e6) : null);
async function loanRow(name: string, escrow: string, full: boolean): Promise<LoanRow> {
  const topic = await text(name, "hcs.topic");
  if (!full) return { name, topic, seq: null, escrow };
  const [seq, debt, ask, lent, maturity, net, exit] = await Promise.all(["hcs.sequence", "loan.debtUsdc", "loan.askUsdc", "loan.principalUsdc", "loan.maturity", "hedera.network", "hedera.exitSchedule"].map((k) => text(name, k)));
  return { name, topic, seq, escrow, debt: usdc(debt), ask: usdc(ask), lent: usdc(lent), maturity, net, exit };
}
// what happened after the open, joined from Hedera (web/api/_lib/outcome.mjs, the same join the A2A loan skill answers with);
// mirror reads are shared between the cards (same topic pages, same schedules)
const mirrorCache = new Map<string, Promise<any>>();
const getJson = (url: string) => {
  if (!mirrorCache.has(url)) mirrorCache.set(url, fetch(url).then((r) => { if (r.status === 404) return null; if (!r.ok) throw new Error(`mirror node answered ${r.status}`); return r.json(); }));
  return mirrorCache.get(url)!.catch((e) => { mirrorCache.delete(url); throw e; });
};
async function withOutcome(l: LoanRow, liquidatorTopic: string | null): Promise<LoanRow> {
  const net = l.net ?? "testnet";
  if (!l.topic || !l.seq || !/^\d+$/.test(l.seq) || !MIRROR[net]) return { ...l, outcome: null, outcomeError: "no open message recorded in ENS (hcs.topic / hcs.sequence)" };
  try {
    return { ...l, outcome: await loanOutcome({ ensName: l.name, escrow: l.escrow, exitSchedule: l.exit ?? null, hcsTopic: l.topic, hcsSeq: l.seq, liquidatorTopic,
      maturity: l.maturity && /^\d+$/.test(l.maturity) ? Number(l.maturity) : null, network: net, mirror: MIRROR[net] }, getJson) };
  } catch (e) { return { ...l, outcome: null, outcomeError: `mirror node unreachable (${String((e as Error).message).slice(0, 60)})` }; }
}
const OUTCOME_CLASS: Record<string, string> = { liquidated: "seize", repaid: "hold", exit: "borrower", open: "lender", matured: "warn", closed: "muted", unknown: "muted" };
function loanCard(l: LoanRow) {
  const r = RUN_LOANS.find((x) => x.ens === l.name);
  // ask and lent come from ENS (loan.askUsdc / loan.principalUsdc) when the run recorded them; earlier runs only from the run log
  const ask = l.ask ?? (r ? String(r.ask) : null), lent = l.lent ?? r?.lent ?? null;
  const fromLog = (!l.ask && r) || (!l.lent && r?.lent);
  const net = l.net ?? "testnet", o = l.outcome;
  const short = l.name.split(".")[0], alias = o?.alias ?? r?.id ?? null;
  const links = (o?.links ?? []).map((k) => `<a href="${esc(k.url)}" target="_blank" rel="noopener">${esc(k.label)}</a>`).join(" · ");
  return `<div class="card ens-loan" data-loan="${esc(l.name)}">
    <span class="label ens-loan-label">${esc(short)}${alias ? ` · run alias “${esc(alias)}”` : ""}${r?.opened ? ` · opened ${esc(r.opened.slice(0, 5))} UTC` : ""}</span>
    <b>${ensLink(l.name)}</b>
    <p class="ens-loan-head">asked <b>${ask ? esc(ask) : "?"}</b> USDC, lent <b>${lent ? esc(lent) : "?"}</b>${l.debt ? ` · debt at open ${esc(l.debt)}` : ""}</p>
    <p class="ens-outcome ${o ? OUTCOME_CLASS[o.kind] ?? "" : "muted"}"><span class="pill">${o ? esc(o.kind.toUpperCase()) : l.outcomeError ? "NOT READ" : "READING"}</span> ${o ? esc(o.text) : esc(l.outcomeError ?? "reading the outcome from the Hedera mirror node…")}${o?.kind === "liquidated" && r?.injectedLiq ? ` <span class="muted">(priced on the run's injected ${esc(r.injectedLiq)}: a plumbing test, not market data)</span>` : ""}${links ? `<br><span class="mono ens-outcome-links">${links}</span>` : ""}</p>
    <p class="mono note">escrow ${hashscan(net, "account", l.escrow)}${o?.escrowNow ? ` (${o.escrowNow.deleted ? "deleted" : `${o.escrowNow.hbar} HBAR`} now)` : ""}${l.topic && l.seq ? ` · open = HCS ${hashscan(net, "topic", l.topic)} #${esc(l.seq)}` : ""}${l.maturity ? ` · matures ${new Date(Number(l.maturity) * 1000).toISOString().slice(0, 10)}` : ""}${fromLog ? ` · ask/lent from the run log` : ""}</p>
  </div>`;
}

const cardId = (name: string) => `agent-${name.slice(0, -(PARENT.length + 1))}`;
// agent-endpoint[web] records point at run.html#agent-<label>: scroll there once the cards exist (and on later hash changes)
// run.html#ens-live (README, the home page's "Live ENS check") lands on this panel; #call-agent on the A2A call box
function goToHash() {
  const id = decodeURIComponent(location.hash.slice(1));
  if (id.startsWith("agent-") || id === "ens-live" || id === "call-agent") document.getElementById(id)?.scrollIntoView({ block: "start" });
}

export async function mountEnsLive(root: HTMLElement) {
  root.innerHTML = `<div class="ens-state">Resolving <b>${esc(PARENT)}</b> on Sepolia…</div>`;
  unread.clear();
  goToHash();
  const retry = () => { root.querySelector<HTMLButtonElement>(".ens-retry")?.addEventListener("click", () => mountEnsLive(root)); tags(root); };
  try {
    const block = await pub.getBlockNumber();
    const [members, threshold] = await Promise.all([text(`committee.${PARENT}`, "committee.members"), text(`committee.${PARENT}`, "committee.threshold")]);
    const labels = (members ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const rows = await Promise.all([agent("lender", "lender agent"), agent("liquidator", "liquidator"), ...labels.map((l) => agent(l, "committee member"))]);
    // one Hedera account has one profile: a second name on the lender's account (the one-loan cast) carries the lender's UAID
    const [lend, liq] = rows;
    if (liq.status === "mismatch" && lend.status === "match" && liq.account === lend.account && liq.id?.uaid && liq.id.uaid === lend.id?.uaid)
      Object.assign(liq, { status: "match", note: `same account and HCS-14 identity as ${lend.name} (the lender agent also answers as liquidator)` });
    // loan-N names: read in batches until 10 numbers in a row are free (runs skip numbers an earlier run took), at most 400
    const loans: { name: string; escrow: string }[] = [];
    for (let from = 1, misses = 0; misses < 10 && from <= 400; from += 10) {
      const batch = Array.from({ length: 10 }, (_, i) => `loan-${from + i}.${PARENT}`);
      const found = await Promise.all(batch.map((n) => text(n, "hedera.escrow")));
      found.forEach((v, i) => { if (v) { loans.push({ name: batch[i], escrow: v }); misses = 0; } else misses++; });
    }
    // this run's loans: opened on the HCS topic the lender agent's name publishes now; every other loan-N belongs to an earlier run
    const lenderTopic = lend.topic;
    const topics = await Promise.all(loans.map((l) => text(l.name, "hcs.topic")));
    const mine = loans.filter((_, i) => lenderTopic && topics[i] === lenderTopic);
    const thisRun = await Promise.all(mine.map((l) => loanRow(l.name, l.escrow, true)));
    // per-loan EAC: a loan-N with a resolver of its own (the lender agent's role on it revoked once written), or the older shared one
    const loanResolvers = await Promise.all(mine.map((l) => pub.getEnsResolver({ name: l.name, universalResolverAddress: UR }).catch((e) => { miss(l.name, e); return null; })));
    const ownResolvers = loanResolvers.length > 0 && loanResolvers.every(Boolean) && new Set(loanResolvers.map((x) => x!.toLowerCase())).size === loanResolvers.length;
    const earlier = new Map<string, string[]>();
    loans.forEach((l, i) => { if (!mine.includes(l)) earlier.set(topics[i] ?? "", [...(earlier.get(topics[i] ?? "") ?? []), l.name]); });
    const retiredLabels = ((await text(`committee.${PARENT}`, "committee.retired")) ?? "").split(",").map((x) => x.trim()).filter((x) => x && !labels.includes(x));
    const gone = await Promise.all(retiredLabels.map(retired));
    const bad = rows.filter((r) => r.status === "mismatch" || r.status === "missing");
    const unchecked = rows.some((r) => r.status === "unknown");
    const committeeUnread = unread.has(`committee.${PARENT}`);
    // the agents' committee guard (src/checks.ts directoryProblems, copied in ./committee): threshold 2..members, no member
    // twice, no member key that is the lender's or the liquidator's. Rows not read (RPC unavailable) are left out of the key checks.
    const readable = (r: Row) => (r.status === "unavailable" ? { name: r.name, account: null, publicKey: null } : r);
    const problems = committeeUnread ? [] : committeeProblems({ lender: readable(lend), liquidator: readable(liq), threshold, members: rows.slice(2).map(readable) });
    const committeeOk = !committeeUnread && problems.length === 0;
    // BROKEN only on what was read and is wrong; an unanswered read makes the verdict "unavailable", never broken
    const broken = bad.length > 0 || problems.length > 0;
    const loansUnread = [...unread].some((n) => n.startsWith("loan-"));
    const net = rows.find((r) => r.network)?.network ?? "testnet";
    root.innerHTML = `
      <div class="ens-head">
        <span class="badge ${broken ? "bad" : unread.size ? "warn" : "good"}">${broken ? "DIRECTORY BROKEN · loans cannot open" : unread.size ? "RPC UNAVAILABLE · some records could not be read, retry" : unchecked ? "DIRECTORY RESOLVED · some keys not checkable" : "DIRECTORY VERIFIED · every key, HCS-14 and ERC-8004 identity matches Hedera"}</span>
        <span class="mono">${ensLink(PARENT)} · Sepolia block ${block}</span>
        ${unread.size ? `<button class="tag ghost ens-retry" type="button">Retry</button>` : ""}
      </div>
      <div class="ens-committee card">
        <span class="label">committee.${esc(PARENT)}</span>
        <p>${committeeUnread ? "RPC unavailable: the committee record could not be read. Retry." : committeeOk ? `Any <b>${esc(String(threshold))}</b> of <b>${labels.length}</b> sign: ${labels.map((l) => ensLink(`${l}.${PARENT}`)).join(", ")}` : "COMMITTEE REFUSED: this committee cannot protect a borrower, so the agents' guard opens no loan on it:"}</p>
        ${problems.length ? `<ul class="ens-problems">${problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
      </div>
      <div class="ens-grid">${rows.map((r) => `
        <div class="card ens-agent ${r.status}" id="${esc(cardId(r.name))}">
          <div class="top"><span class="label">${esc(r.role)}</span><span class="pill ${r.status}">${r.status === "unavailable" ? "RPC UNAVAILABLE" : r.status.toUpperCase()}</span></div>
          <b>${ensLink(r.name)}</b>
          <table class="terms">
            <tr><td>account</td><td>${r.account && r.network ? hashscan(r.network, "account", r.account) : "—"}</td></tr>
            <tr><td>topic</td><td>${r.topic && r.network ? hashscan(r.network, "topic", r.topic) : "—"}</td></tr>
            <tr><td>key</td><td class="mono">${r.publicKey ? esc(r.publicKey.slice(-16)) : "—"}</td></tr>
            <tr><td>ERC-8004</td><td class="mono">${r.erc?.id ? `<a href="https://hashscan.io/testnet/contract/${REGISTRY}" target="_blank" rel="noopener">agent ${esc(r.erc.id)}</a> · ENSIP-25 ✓` : "—"}</td></tr>
            <tr><td>HCS-14</td><td class="mono">${r.id?.uaid ? `<span title="${esc(r.id.uaid)}">${esc(r.id.uaid.split(";")[0].slice(0, 18))}…</span>${r.id.profile && r.network ? ` · profile ${hashscan(r.network, "topic", r.id.profile)}` : ""}` : "—"}</td></tr>
            <tr><td title="ENSIP-28 owned account, consent signed by the account">account consent</td><td class="mono">${markRow(r, r.owned)}</td></tr>
            <tr><td title="ENSIP-31 payment-preference">paid in</td><td class="mono">${markRow(r, r.pay)}</td></tr>
            <tr><td title="ENSIP-11 addr record on the agent's Hedera chain">pay to</td><td class="mono">${markRow(r, r.to)}</td></tr>
            ${r.eth ? `<tr><td title="ENSIP-11 addr(60): the agent key's address on Ethereum">ETH addr</td><td class="mono">${mark(r.eth)}</td></tr>` : ""}
            <tr><td title="ENSIP-26 agent-endpoint[a2a]: the agent's A2A card, which names a read-only JSON-RPC endpoint (the agent acts on HCS)">A2A</td><td class="mono">${r.a2a && /^https:\/\//.test(r.a2a) ? `<a href="${esc(r.a2a)}" target="_blank" rel="noopener">agent-card.json</a> · <a href="#call-agent" data-call="${esc(r.name)}">call it</a>` : r.status === "unavailable" ? NOT_READ : `<span class="muted">not published</span>`}</td></tr>
          </table>
          ${r.context ? `<details class="ens-context"><summary>agent-context (ENSIP-26)</summary><pre>${esc(r.context)}</pre></details>` : ""}
          <p class="note">${esc(r.note)}</p>
        </div>`).join("")}</div>
      ${gone.length ? `<div class="ens-retired"><span class="label">RETIRED FROM THE DIRECTORY (committee.retired)</span><div class="ens-grid">${gone.map((g) => `
        <div class="card ens-agent retired" id="${esc(cardId(g.name))}">
          <div class="top"><span class="label">former committee member</span><span class="pill ${g.unavailable ? "unavailable" : g.ok ? "retired" : "mismatch"}">${g.unavailable ? "RPC UNAVAILABLE" : g.ok ? "RETIRED" : "STALE RECORDS"}</span></div>
          <b>${ensLink(g.name)}</b>
          ${g.context ? `<pre class="ens-retired-note">${esc(g.context.replace(/^# .*\n+/, ""))}</pre>` : ""}
          <p class="note">${g.unavailable ? esc(UNAVAILABLE) : g.ok ? "account, key, topic, HCS-14, ERC-8004, ENSIP-28, payment and addr records all read empty: the name points at nothing live" : `still resolves: ${esc(g.left.join(", "))}`}</p>
        </div>`).join("")}</div></div>` : ""}
      <div class="ens-loans-wrap"><span class="label">LOANS RECORDED BY THE LENDER AGENT · this run (opened on ${lenderTopic ? `HCS ${hashscan(net, "topic", lenderTopic)}` : "the lender's topic"})</span>
        ${thisRun.length ? `<div class="ens-grid">${thisRun.map(loanCard).join("")}</div>` : `<p class="muted">none on the lender agent's current topic</p>`}
        ${earlier.size ? `<details class="ens-earlier"><summary>earlier runs · ${[...earlier.values()].flat().length} loan names</summary>${[...earlier.entries()].map(([t, names]) => `
          <div class="ens-loans"><span class="muted">${t ? `lender topic ${hashscan(net, "topic", t)}:` : "older record format (no HCS topic):"}</span>${names.map((n) => `<span class="chip">${ensLink(n)}</span>`).join("")}</div>`).join("")}</details>` : ""}
        ${loansUnread ? `<p class="ens-state">RPC unavailable: some loan names could not be read, so this list may be incomplete. Retry.</p>` : ""}
        <p class="muted ens-loan-foot">Each loan-N record is final at open (escrow, exit schedule, debt and owed as of opening). The outcome on each card is read now from Hedera: the loan's own open message on the lender topic gives its run alias, then the repaid or liquidation message (liquidator topic) and the exit schedule's result; an exit that came due against an emptied escrow fails harmlessly and is not counted.</p>
        <p class="muted ens-loan-foot">Hedera ${esc(net)} · ${ownResolvers ? "each of this run's loan names is served by its own resolver; the lender agent's write role on it was revoked once the record was final" : "this run's loan names share one loans resolver the lender agent can write (later runs give each loan its own resolver and revoke the role once written)"}</p></div>
      ${callBox(rows, thisRun.map((l) => l.name))}
      <p class="muted ens-loan-foot">Tamper test: in your browser's DevTools, override the mirror node's answer for one agent's account (change its <span class="mono">key</span>) and reload this panel: that agent turns MISMATCH and the badge DIRECTORY BROKEN, because nothing here is cached or baked in.</p>`;
    retry();
    wireCall(root);
    // outcomes come from the mirror node after the directory is on screen; each card fills in when its reads finish
    for (const l of thisRun) void withOutcome(l, liq.topic).then((full) => {
      const card = [...root.querySelectorAll<HTMLElement>(".ens-loan[data-loan]")].find((c) => c.dataset.loan === l.name);
      if (card) card.outerHTML = loanCard(full);
    });
    goToHash();
    window.addEventListener("hashchange", goToHash);
  } catch (e) {
    root.innerHTML = `<div class="ens-state bad">RPC unavailable: could not reach Sepolia to resolve ${esc(PARENT)} (${esc(String((e as Error).message).slice(0, 120))}). Nothing is concluded from a failed read. <button class="tag ghost ens-retry" type="button">Retry</button> The recorded directory below is from the run.</div>`;
    retry();
  }
}

// ---------- call an agent over A2A: ENS agent-endpoint[a2a] -> the agent card -> its JSONRPC interface -> SendMessage ----------
function callBox(rows: Row[], loans: string[]) {
  const callable = rows.filter((r) => r.a2a && /^https:\/\//.test(r.a2a));
  if (!callable.length) return "";
  const asks = [["latest decision", "latest decision"], ...(callable.some((r) => r.name.startsWith("lender.")) ? [["latest terms", "latest terms (lender)"]] : []),
    ...loans.map((n) => [n.split(".")[0].replace("-", " "), `${n.split(".")[0]} record`])];
  return `<div class="card ens-call" id="call-agent">
    <span class="label">CALL AN AGENT OVER A2A · read-only</span>
    <p class="note">Your browser follows the chain itself: the name's <span class="mono">agent-endpoint[a2a]</span> record, the agent card it points to, the card's <span class="mono">JSONRPC</span> interface, then an A2A <span class="mono">SendMessage</span>. The endpoint holds no key and calls no model: it answers from the agent's HCS topic (mirror node) and from ENS.</p>
    <div class="ens-call-form">
      <label><span class="label">agent</span><select id="call-name">${callable.map((r) => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join("")}</select></label>
      <label><span class="label">message</span><select id="call-ask">${asks.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join("")}</select></label>
      <button class="tag" id="call-send" type="button">Send</button>
    </div>
    <p class="ens-call-chain mono" aria-live="polite"></p>
    <p class="ens-call-answer"></p>
    <details class="ens-context ens-call-json" hidden><summary>full JSON-RPC response</summary><pre></pre></details>
    <pre class="cmd ens-call-curl" hidden></pre>
  </div>`;
}
function wireCall(root: HTMLElement) {
  const box = root.querySelector<HTMLElement>("#call-agent");
  if (!box) return;
  const name = box.querySelector<HTMLSelectElement>("#call-name")!, ask = box.querySelector<HTMLSelectElement>("#call-ask")!;
  const chain = box.querySelector<HTMLElement>(".ens-call-chain")!, answer = box.querySelector<HTMLElement>(".ens-call-answer")!;
  const json = box.querySelector<HTMLDetailsElement>(".ens-call-json")!, curl = box.querySelector<HTMLElement>(".ens-call-curl")!;
  root.querySelectorAll<HTMLAnchorElement>("a[data-call]").forEach((a) => a.addEventListener("click", () => { name.value = a.dataset.call!; }));
  const step = (html: string) => { chain.innerHTML += `${chain.innerHTML ? " → " : ""}${html}`; };
  box.querySelector("#call-send")!.addEventListener("click", async () => {
    chain.innerHTML = ""; answer.textContent = "…"; json.hidden = true; curl.hidden = true;
    try {
      const cardUrl = await text(name.value, "agent-endpoint[a2a]");
      if (!cardUrl || !/^https:\/\//.test(cardUrl)) throw new Error(unread.has(name.value) ? "RPC unavailable, retry" : "no agent-endpoint[a2a] record");
      step(`ENS agent-endpoint[a2a] = <a href="${esc(cardUrl)}" target="_blank" rel="noopener">agent card</a>`);
      const card = await fetch(cardUrl).then((r) => { if (!r.ok) throw new Error(`agent card answered ${r.status}`); return r.json(); });
      const rpc = (card.supportedInterfaces ?? []).find((i: any) => i.protocolBinding === "JSONRPC" && String(i.protocolVersion).startsWith("1."));
      if (!rpc?.url || !/^https:\/\//.test(rpc.url)) throw new Error("this card names no JSONRPC interface");
      step(`card JSONRPC = <span>${esc(rpc.url)}</span>`);
      const body = { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", messageId: crypto.randomUUID(), parts: [{ text: ask.value }] } } };
      curl.textContent = `curl -s ${rpc.url} -H 'content-type: application/json' -H 'A2A-Version: 1.0' \\\n  -d '${JSON.stringify({ ...body, params: { message: { ...body.params.message, messageId: "m1" } } })}'`;
      curl.hidden = false;
      const res = await fetch(rpc.url, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`endpoint answered HTTP ${res.status}`);
      const out = await res.json();
      json.querySelector("pre")!.textContent = JSON.stringify(out, null, 1); json.hidden = false;
      if (out.error) throw new Error(`JSON-RPC error ${out.error.code}: ${out.error.message}`);
      const t = out.result?.task;
      step(`SendMessage · ${esc(String(t?.status?.state ?? "?").replace("TASK_STATE_", "").toLowerCase())}`);
      answer.innerHTML = `<b>${esc(t?.status?.message?.parts?.[0]?.text ?? "(no text part)")}</b><br><span class="muted mono ens-call-task">task ${esc(t?.id ?? "?")}</span>`;
    } catch (e) { answer.innerHTML = `<span class="ens-no">✗</span> ${esc((e as Error).message)}`; }
  });
}

// ---------- live now: each directory agent's newest HCS message and the status / last-vote it writes on its own ENS name ----------
// Read in the browser on load and every 60 s: ENS (Sepolia) for who the agents are and their topics, the mirror node for the newest
// message on each topic. Nothing here comes from the recorded run.
const STALE_MIN = 15;
// undefined = the RPC did not answer (never shown as "not published")
const liveText = (name: string, key: string) => pub.getEnsText({ name, key, universalResolverAddress: UR }).then((v) => v || null).catch((e) => (answered(e) ? null : undefined));
export const ago = (ms: number) => { const m = Math.round(ms / 60000); return m < 1 ? "just now" : m < 90 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
type LiveRow = { name: string; network: string | null | undefined; topic: string | null | undefined; status: string | null | undefined; lastVote: string | null | undefined;
  newest: { seq: number; at: Date; type: string } | null; err?: string };
async function liveRow(label: string): Promise<LiveRow> {
  const name = `${label}.${PARENT}`;
  const [topic, network, status, lastVote] = await Promise.all(["hedera.topic", "hedera.network", "status", "last-vote"].map((k) => liveText(name, k)));
  const base = MIRROR[network ?? "testnet"];
  if (!topic || !base) return { name, network: network ?? null, topic, status, lastVote, newest: null, err: topic === undefined ? "RPC unavailable" : "no hedera.topic" };
  try {
    const r = await fetch(`${base}/api/v1/topics/${topic}/messages?order=desc&limit=1`);
    if (!r.ok) throw new Error(`mirror node answered ${r.status}`);
    const m = (await r.json()).messages?.[0];
    if (!m) return { name, network, topic, status, lastVote, newest: null, err: "no message yet" };
    let type = "?";
    try { type = String(JSON.parse(new TextDecoder().decode(b64(m.message))).type ?? "?"); } catch { /* not JSON */ }
    return { name, network, topic, status, lastVote, newest: { seq: Number(m.sequence_number), at: new Date(Number(String(m.consensus_timestamp).split(".")[0]) * 1000), type } };
  } catch (e) { return { name, network, topic, status, lastVote, newest: null, err: String((e as Error).message).slice(0, 60) }; }
}
const recordCell = (v: string | null | undefined) => (v === undefined ? `<span class="muted">not read (RPC unavailable)</span>` : v === null ? `<span class="muted">not published</span>` : esc(v));
const voteCell = (v: string | null | undefined) => {
  if (!v) return recordCell(v);
  try { const o = JSON.parse(v); return esc(`${o.watch ? "watch " : ""}${o.vote}${o.refused ? ` (refused: ${o.refused})` : ""} · ${o.round} · ${String(o.loan).split(".")[0]}`); } catch { return esc(v.slice(0, 80)); }
};
// Collateral top-ups (src/agents/topup.ts): the lender agent's model asks on its own topic, the borrower's agent answers on its own
// topic (named in each request) and pays the escrow; the lender node records the transfer it found on the mirror node.
type TopupEvent = { at: Date; seq: number; topic: string; body: any };
const TOPUP_TYPES = ["topup-request", "topup-recorded", "topup-refused", "topup-expired"];
async function topicTail(base: string, topic: string, limit: number): Promise<TopupEvent[]> {
  const r = await fetch(`${base}/api/v1/topics/${topic}/messages?order=desc&limit=${limit}`);
  if (!r.ok) throw new Error(`mirror node answered ${r.status}`);
  return ((await r.json()).messages ?? []).map((m: any) => {
    let body: any = null;
    try { body = JSON.parse(new TextDecoder().decode(b64(m.message))); } catch { /* not JSON */ }
    return { at: new Date(Number(String(m.consensus_timestamp).split(".")[0]) * 1000), seq: Number(m.sequence_number), topic, body };
  }).filter((e: TopupEvent) => e.body);
}
// loan-26's first top-up (lender #103/#104, borrower's answer #2) came from the model misreading a percentage (README, loan-26 bullet)
const MISREAD = new Set(["0.0.11754887#103", "0.0.11754887#104", "0.0.11760844#2"]);
const MISREAD_TAG = `<a href="${REPO}#:~:text=early%20top-up%20request" target="_blank" rel="noopener"><b>known misread: drift was 0.0056%, not 0.56%; trigger rule tightened 11:25 UTC (f0c871d)</b></a> · `;
async function topups(lender: LiveRow): Promise<string> {
  if (!lender.topic || !lender.network || !MIRROR[lender.network]) return "";
  const base = MIRROR[lender.network], net = lender.network;
  const msgLink = (e: TopupEvent) => `<a href="https://hashscan.io/${esc(net)}/topic/${esc(e.topic)}" target="_blank" rel="noopener">HCS ${esc(e.topic)} #${e.seq}</a>`;
  const txLink = (id: string, label = "transfer") => `<a href="https://hashscan.io/${esc(net)}/transaction/${esc(id)}" target="_blank" rel="noopener">${esc(label)}</a>`;
  try {
    const mine = (await topicTail(base, lender.topic, 100)).filter((e) => TOPUP_TYPES.includes(e.body.type) || (e.body.type === "decision" && e.body.act === "topup-hold"));
    const btopics = [...new Set(mine.map((e) => e.body.borrowerTopic).filter((t): t is string => typeof t === "string" && /^0\.0\.\d+$/.test(t)))];
    const replies = (await Promise.all(btopics.map((t) => topicTail(base, t, 50).catch(() => [])))).flat().filter((e) => e.body.type === "topup-reply");
    const all = [...mine, ...replies].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 8);
    const now = Date.now();
    const n = (x: unknown) => esc(String(x ?? "?"));
    // four cells, like the agent rows above: where and when · what happened · the numbers and links · the model's reason
    const line = (e: TopupEvent) => {
      const b = e.body, loan = n(String(b.loan ?? "").split(".")[0]);
      const [what, facts] = b.type === "topup-request" ? [`<b>lender agent asks ${n(b.hbar)} HBAR</b> · ${loan}`, `LTV ${n(b.ltv)} vs agreed ${n(b.termsLtv)} · line ${n(b.liqLtv)} · ${n(b.model)}`]
        : b.type === "topup-reply" ? [b.agree ? `<b>borrower's agent sends ${n(b.amountHbar)} HBAR</b> · ${loan}` : `<b>borrower's agent refuses</b> · ${loan}`,
          `${b.agree ? (b.tx ? txLink(String(b.tx)) : `transfer ${n(b.status ?? "failed")}`) + " · " : ""}own LTV ${n(b.myLtv)} · ${n(b.model)}`]
        : b.type === "topup-recorded" ? [`<b>top-up recorded: +${n(b.amountHbar)} HBAR</b> · ${loan}`, `LTV ${n(b.ltvBefore)} → ${n(b.ltvAfter)} · ${txLink(String(b.txAt ?? b.tx))}`]
        : b.type === "topup-refused" ? [`<b>request #${n(b.requestSeq)} refused</b> · ${loan}`, `borrower's answer #${n(b.borrowerReplySeq)}`]
        : b.type === "topup-expired" ? [`<b>request #${n(b.requestSeq)} expired</b> · ${loan}`, "no transfer reached the escrow in time"]
        : [`<b>lender agent's model: no top-up</b> · ${loan}`, `LTV ${n(b.ltv)} vs agreed ${n(b.termsLtv)} · ${n(b.sigmasToLine)} daily sigmas to the line`];
      return `<div class="live-row"><span class="mono">${msgLink(e)} · <span title="${esc(utc(e.at))}">${ago(now - e.at.getTime())}</span></span><span>${what}</span>` +
        `<span class="mono">${facts}</span><span class="muted">${MISREAD.has(`${e.topic}#${e.seq}`) ? MISREAD_TAG : ""}${esc(String(b.reason ?? b.why ?? "").slice(0, 220))}</span></div>`;
    };
    return `<div class="live-head"><span class="label">COLLATERAL TOP-UPS · the lender agent's model asks from live risk, the borrower's agent answers and pays the escrow (operator-run live loan: the operator funds the borrower and sets both agents' policies)</span></div>
      ${all.length ? `<div class="live-rows">${all.map(line).join("")}</div>` : `<p class="muted live-foot">No top-up request on ${esc(lender.name)}'s topic yet: the lender node asks its model only once live risk crosses its threshold on an open loan.</p>`}`;
  } catch (e) { return `<p class="muted live-foot">top-ups: could not read (${esc(String((e as Error).message).slice(0, 60))})</p>`; }
}

export async function mountLiveNow(root: HTMLElement) {
  let timer = 0;
  const draw = async () => {
    try {
      const members = await liveText(`committee.${PARENT}`, "committee.members");
      if (members === undefined) throw new Error("RPC unavailable");
      const labels = ["lender", "liquidator", ...(members ?? "").split(",").map((x) => x.trim()).filter(Boolean)];
      const rows = await Promise.all(labels.map(liveRow));
      const topupHtml = await topups(rows[0]);
      const now = Date.now(), newest = rows.map((r) => r.newest?.at.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
      const live = newest && now - newest < STALE_MIN * 60000;
      root.innerHTML = `<div class="live-head"><span class="label">LIVE NOW · read from ENS and the Hedera mirror node in your browser</span>
        <span class="live-badge ${live ? "on" : "idle"}"><i></i>${live ? `agents posting · newest message ${ago(now - newest)}` : newest ? `idle · newest agent message ${ago(now - newest)} (${utc(new Date(newest))})` : "no agent message found"}</span>
        <span class="muted mono live-read">read ${new Date(now).toISOString().slice(11, 19)} UTC · refreshes every 60 s</span></div>
        <div class="live-rows">${rows.map((r) => `<div class="live-row">
          <b>${ensLink(r.name)}</b>
          <span class="mono">${r.newest && r.topic && r.network ? `HCS ${hashscan(r.network, "topic", r.topic)} #${r.newest.seq} · ${esc(r.newest.type)} · <span title="${esc(utc(r.newest.at))}">${ago(now - r.newest.at.getTime())}</span>` : `<span class="muted">${esc(r.err ?? "")}</span>`}</span>
          <span class="live-rec"><span class="label">status</span> ${recordCell(r.status)}</span>
          <span class="live-rec"><span class="label">last-vote</span> ${voteCell(r.lastVote)}</span></div>`).join("")}</div>
        ${topupHtml}
        <p class="muted live-foot">status and last-vote are written by each agent's own key on its own name (the lender and liquidator do not write them). "Idle" means no agent process is posting right now; the recorded run below is what they did.</p>`;
    } catch (e) {
      root.innerHTML = `<div class="live-head"><span class="label">LIVE NOW</span><span class="live-badge idle"><i></i>could not read (${esc(String((e as Error).message).slice(0, 80))}); retrying in 60 s</span></div>`;
    }
  };
  await draw();
  clearInterval(timer);
  timer = window.setInterval(() => { if (!document.hidden) void draw(); }, 60000);
}

// Home hero chip: when the lender's or a committee agent's newest HCS message landed (ms), or null if it could not be read
export async function newestAgentPost(): Promise<number | null> {
  const members = await liveText(`committee.${PARENT}`, "committee.members");
  if (!members) return null;
  const rows = await Promise.all(["lender", ...members.split(",").map((x) => x.trim()).filter(Boolean)].map(liveRow));
  return Math.max(0, ...rows.map((r) => r.newest?.at.getTime() ?? 0)) || null;
}
