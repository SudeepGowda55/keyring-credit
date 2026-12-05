// Live ENS panel: the browser itself resolves the agent directory from Sepolia (ENSv2 Universal Resolver) and checks each
// agent's published Hedera key, its HCS-14 identity (UAID hash, HCS-11 profile, link back to the ENS name) and its ERC-8004
// token (owner = the ENS-named account, registration file names the ENS name, ENSIP-25 record present) against the
// Hedera mirror node. Nothing about the agents is baked in:
// the only build-time input is the parent name.
import { createPublicClient, http, type Address } from "viem";
import { sepolia } from "viem/chains";
import { decompress } from "fzstd";
import { esc } from "./common";

const PARENT: string = import.meta.env.VITE_ENS_PARENT ?? "keyring-credit.eth";
const RPC: string = import.meta.env.VITE_ENS_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const UR: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"; // ENSv2 Universal Resolver (Sepolia)
const MIRROR: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });

const text = async (name: string, key: string) => {
  try { return (await pub.getEnsText({ name, key, universalResolverAddress: UR })) || null; } catch { return null; }
};
const ensLink = (name: string) => `<a href="https://app.ens.domains/${name}" target="_blank" rel="noopener">${esc(name)}</a>`;
const hashscan = (net: string, kind: string, id: string) => `<a href="https://hashscan.io/${net}/${kind}/${id}" target="_blank" rel="noopener">${esc(id)}</a>`;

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

type Row = { name: string; role: string; account: string | null; topic: string | null; publicKey: string | null; network: string | null; status: "match" | "mismatch" | "missing" | "unknown"; note: string;
  id?: { ok: boolean; uaid: string | null; profile?: string; note: string }; erc?: { ok: boolean; id: string | null; note: string } };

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

async function agent(label: string, role: string): Promise<Row> {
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
    return { name, role, account, topic, publicKey, network, status: ok && id.ok && (!erc || erc.ok) ? "match" : "mismatch", id, erc,
      note: !ok ? `ENS key differs from ${account}'s key on ${network}` : !id.ok ? `HCS-14 identity: ${id.note}` : erc && !erc.ok ? erc.note
        : `key matches ${account} on ${network}${a.deleted ? " (account deleted)" : ""}; HCS-14 profile${erc ? " and ERC-8004 token" : ""} point back to this name` };
  } catch { return { name, role, account, topic, publicKey, network, status: "unknown", note: "mirror node unreachable" }; }
}

export async function mountEnsLive(root: HTMLElement) {
  root.innerHTML = `<div class="ens-state">Resolving <b>${esc(PARENT)}</b> on Sepolia…</div>`;
  try {
    const block = await pub.getBlockNumber();
    const [members, threshold] = await Promise.all([text(`committee.${PARENT}`, "committee.members"), text(`committee.${PARENT}`, "committee.threshold")]);
    const labels = (members ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const rows = await Promise.all([agent("lender", "lender agent"), agent("liquidator", "liquidator"), ...labels.map((l) => agent(l, "committee member"))]);
    // one Hedera account has one profile: a second name on the lender's account (the one-loan cast) carries the lender's UAID
    const [lend, liq] = rows;
    if (liq.status === "mismatch" && lend.status === "match" && liq.account === lend.account && liq.id?.uaid && liq.id.uaid === lend.id?.uaid)
      Object.assign(liq, { status: "match", note: `same account and HCS-14 identity as ${lend.name} (the lender agent also answers as liquidator)` });
    const loans: string[] = [];
    for (let i = 1; i <= 12; i++) { const n = `loan-${i}.${PARENT}`; if (await text(n, "hedera.escrow")) loans.push(n); else if (i > 3) break; }
    const bad = rows.filter((r) => r.status === "mismatch" || r.status === "missing");
    const unchecked = rows.some((r) => r.status === "unknown");
    const committeeOk = labels.length > 0 && Number(threshold) >= 1 && Number(threshold) <= labels.length;
    const net = rows.find((r) => r.network)?.network ?? "testnet";
    root.innerHTML = `
      <div class="ens-head">
        <span class="badge ${bad.length || !committeeOk ? "bad" : "good"}">${bad.length || !committeeOk ? "DIRECTORY BROKEN · loans cannot open" : unchecked ? "DIRECTORY RESOLVED · some keys not checkable" : "DIRECTORY VERIFIED · every key, HCS-14 and ERC-8004 identity matches Hedera"}</span>
        <span class="mono">${ensLink(PARENT)} · Sepolia block ${block}</span>
      </div>
      <div class="ens-committee card">
        <span class="label">committee.${esc(PARENT)}</span>
        <p>${committeeOk ? `Any <b>${threshold}</b> of <b>${labels.length}</b> sign: ${labels.map((l) => ensLink(`${l}.${PARENT}`)).join(", ")}` : "committee record missing or invalid: no escrow key can be built, so no loan can open"}</p>
      </div>
      <div class="ens-grid">${rows.map((r) => `
        <div class="card ens-agent ${r.status}">
          <div class="top"><span class="label">${esc(r.role)}</span><span class="pill ${r.status}">${r.status.toUpperCase()}</span></div>
          <b>${ensLink(r.name)}</b>
          <table class="terms">
            <tr><td>account</td><td>${r.account && r.network ? hashscan(r.network, "account", r.account) : "—"}</td></tr>
            <tr><td>topic</td><td>${r.topic && r.network ? hashscan(r.network, "topic", r.topic) : "—"}</td></tr>
            <tr><td>key</td><td class="mono">${r.publicKey ? esc(r.publicKey.slice(-16)) : "—"}</td></tr>
            <tr><td>ERC-8004</td><td class="mono">${r.erc?.id ? `<a href="https://hashscan.io/testnet/contract/${REGISTRY}" target="_blank" rel="noopener">agent ${esc(r.erc.id)}</a> · ENSIP-25 ✓` : "—"}</td></tr>
            <tr><td>HCS-14</td><td class="mono">${r.id?.uaid ? `<span title="${esc(r.id.uaid)}">${esc(r.id.uaid.split(";")[0].slice(0, 18))}…</span>${r.id.profile && r.network ? ` · profile ${hashscan(r.network, "topic", r.id.profile)}` : ""}` : "—"}</td></tr>
          </table>
          <p class="note">${esc(r.note)}</p>
        </div>`).join("")}</div>
      <div class="ens-loans"><span class="label">LOANS RECORDED BY THE LENDER AGENT</span>
        ${loans.length ? loans.map((n) => `<span class="chip">${ensLink(n)}</span>`).join("") : `<span class="muted">none yet</span>`}
        <span class="muted"> · Hedera ${esc(net)}</span></div>`;
  } catch (e) {
    root.innerHTML = `<div class="ens-state bad">Could not reach Sepolia to resolve ${esc(PARENT)} (${esc(String((e as Error).message).slice(0, 120))}). The recorded directory below is from the run.</div>`;
  }
}
