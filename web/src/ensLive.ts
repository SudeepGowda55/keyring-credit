// Live ENS panel: the browser itself resolves the agent directory from Sepolia (ENSv2 Universal Resolver) and checks each
// agent's published Hedera key against the account's key on the Hedera mirror node. Nothing about the agents is baked in:
// the only build-time input is the parent name.
import { createPublicClient, http, type Address } from "viem";
import { sepolia } from "viem/chains";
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

type Row = { name: string; role: string; account: string | null; topic: string | null; publicKey: string | null; network: string | null; status: "match" | "mismatch" | "missing" | "unknown"; note: string };

async function agent(label: string, role: string): Promise<Row> {
  const name = `${label}.${PARENT}`;
  const [account, topic, publicKey, network] = await Promise.all(["hedera.account", "hedera.topic", "hedera.publicKey", "hedera.network"].map((k) => text(name, k)));
  if (!account || !publicKey || !network) return { name, role, account, topic, publicKey, network, status: "missing", note: "record missing: no loan can open" };
  const base = MIRROR[network];
  if (!base) return { name, role, account, topic, publicKey, network, status: "unknown", note: `${network} has no public mirror node to check against` };
  try {
    const r = await fetch(`${base}/api/v1/accounts/${account}`);
    if (!r.ok) return { name, role, account, topic, publicKey, network, status: "mismatch", note: `account not found on ${network}` };
    const a = await r.json();
    const onChain: string = a.key?.key ?? "";
    const ok = !!onChain && publicKey.toLowerCase().endsWith(onChain.toLowerCase().slice(-64));
    return { name, role, account, topic, publicKey, network, status: ok ? "match" : "mismatch",
      note: ok ? `key matches ${account} on ${network}${a.deleted ? " (account deleted)" : ""}` : `ENS key differs from ${account}'s key on ${network}` };
  } catch { return { name, role, account, topic, publicKey, network, status: "unknown", note: "mirror node unreachable" }; }
}

export async function mountEnsLive(root: HTMLElement) {
  root.innerHTML = `<div class="ens-state">Resolving <b>${esc(PARENT)}</b> on Sepolia…</div>`;
  try {
    const block = await pub.getBlockNumber();
    const [members, threshold] = await Promise.all([text(`committee.${PARENT}`, "committee.members"), text(`committee.${PARENT}`, "committee.threshold")]);
    const labels = (members ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const rows = await Promise.all([agent("lender", "lender agent"), agent("liquidator", "liquidator"), ...labels.map((l) => agent(l, "committee member"))]);
    const loans: string[] = [];
    for (let i = 1; i <= 12; i++) { const n = `loan-${i}.${PARENT}`; if (await text(n, "hedera.escrow")) loans.push(n); else if (i > 3) break; }
    const bad = rows.filter((r) => r.status === "mismatch" || r.status === "missing");
    const unchecked = rows.some((r) => r.status === "unknown");
    const committeeOk = labels.length > 0 && Number(threshold) >= 1 && Number(threshold) <= labels.length;
    const net = rows.find((r) => r.network)?.network ?? "testnet";
    root.innerHTML = `
      <div class="ens-head">
        <span class="badge ${bad.length || !committeeOk ? "bad" : "good"}">${bad.length || !committeeOk ? "DIRECTORY BROKEN · loans cannot open" : unchecked ? "DIRECTORY RESOLVED · some keys not checkable" : "DIRECTORY VERIFIED · every key matches Hedera"}</span>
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
