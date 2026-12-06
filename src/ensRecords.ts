// ENS agent records from the ENS standards, pure (viem only) so they are unit-tested without a network.
//   ENSIP-28 owned accounts: data "accounts[<chainId>]" = abi.encode(address...), and per account
//     data "accounts[<chainId>][<0xaccount>]" = abi.encode(uint256 expiresAt, bytes signature), an EIP-712 "Consent" signed by the
//     account's own key. Each agent lists its Hedera account (EVM address on Hedera, chain 296 on testnet).
//   ENSIP-31 payment preferences: data "payment-preference" = ERC-7930 entries concatenated (token, or a chain = its native asset).
//   ENSIP-26 agent-context: free-form description of the agent and how to reach it.
import { bytesToHex, concat, decodeAbiParameters, encodeAbiParameters, hashTypedData, hexToBytes, keccak256, namehash, pad, recoverPublicKey, sliceHex,
  type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { erc7930 } from "./erc7930.ts";

export const SEPOLIA = 11155111; // the chain the agents' ENS records live on: the consent domain's chainId
export const HEDERA_CHAIN: Record<string, number> = { mainnet: 295, testnet: 296, previewnet: 297, local: 298 };
/** ENSIP-11 coin type of a Hedera EVM chain (0x80000000 | chainId): an agent name's addr record on it is where to pay the agent. */
export const hederaCoinType = (network: string) => (0x80000000 | HEDERA_CHAIN[network]) >>> 0;
export const accountsKey = (chainId: number) => `accounts[${chainId}]`;
export const proofKey = (chainId: number, account: string) => `accounts[${chainId}][${account.toLowerCase()}]`;
export const PAYMENT_KEY = "payment-preference";
export const MAX_PROOF_SECONDS = 2 * 365 * 86400; // ENSIP-28: a proof is valid for at most two years

const DOMAIN = (chainId: number) => ({ name: "ENS Name Owned Accounts", version: "1", chainId });
const TYPES = { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" },
  { name: "expiresAt", type: "uint256" }] } as const;
export const consentDigest = (o: { name: string; accountChainId: number; account: Address; expiresAt: bigint; recordsChainId?: number }) =>
  hashTypedData({ domain: DOMAIN(o.recordsChainId ?? SEPOLIA), types: TYPES, primaryType: "Consent",
    message: { node: namehash(o.name), accountChainId: BigInt(o.accountChainId), account: o.account, expiresAt: o.expiresAt } });

/** accounts[<chainId>] value: one 32-byte word per address. */
export const encodeAccounts = (accounts: Address[]) => (accounts.length ? concat(accounts.map((a) => pad(a))) : "0x") as Hex;
export function decodeAccounts(v: Hex): Address[] {
  const n = (v.length - 2) / 64;
  if (!Number.isInteger(n)) return [];
  return Array.from({ length: n }, (_, i) => `0x${v.slice(2 + i * 64 + 24, 2 + (i + 1) * 64)}` as Address);
}
export const encodeProof = (expiresAt: bigint, signature: Hex) => encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, signature]);

/** The account's own key signs that it consents to be listed by `name`. `privateKey` never leaves this call. */
export async function signConsent(o: { privateKey: Hex; name: string; accountChainId: number; account: Address; expiresAt: bigint; recordsChainId?: number }) {
  const sig = await privateKeyToAccount(o.privateKey).signTypedData({ domain: DOMAIN(o.recordsChainId ?? SEPOLIA), types: TYPES, primaryType: "Consent",
    message: { node: namehash(o.name), accountChainId: BigInt(o.accountChainId), account: o.account, expiresAt: o.expiresAt } });
  return encodeProof(o.expiresAt, sig);
}

export type Consent = { ok: boolean; why: string; expiresAt?: number; signer?: Address; signerKey?: Hex };
/** ENSIP-28 checks on one proof record, then recovers who signed it. `signer === account` is the ENSIP-28 ecrecover pass;
 *  `signerKey` (compressed secp256k1) lets a Hedera account without an EVM alias be matched against its account key instead. */
export async function checkConsent(o: { name: string; accountChainId: number; account: Address; record: Hex | null; now: number; recordsChainId?: number }): Promise<Consent> {
  if (!o.record || o.record === "0x") return { ok: false, why: "no consent proof" };
  let expiresAt: bigint, signature: Hex;
  try { [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], o.record); } catch { return { ok: false, why: "proof is not abi.encode(uint256,bytes)" }; }
  const exp = Number(expiresAt);
  if (expiresAt === 0n) return { ok: false, why: "proof has no expiry" };
  if (signature === "0x") return { ok: false, why: "proof has no signature" };
  if (o.now >= exp) return { ok: false, why: "proof expired", expiresAt: exp };
  if (exp - o.now > MAX_PROOF_SECONDS) return { ok: false, why: "proof expiry is more than two years away", expiresAt: exp };
  let pub: Hex;
  try { pub = await recoverPublicKey({ hash: consentDigest({ ...o, expiresAt }), signature }); } catch { return { ok: false, why: "signature does not recover", expiresAt: exp }; }
  const signer = `0x${keccakAddr(pub)}` as Address;
  const signerKey = compress(pub);
  return signer.toLowerCase() === o.account.toLowerCase() ? { ok: true, why: "ENSIP-28 ecrecover", expiresAt: exp, signer, signerKey }
    : { ok: false, why: "signer is not the listed account", expiresAt: exp, signer, signerKey };
}
const keccakAddr = (uncompressed: Hex) => keccak256(sliceHex(uncompressed, 1)).slice(-40);
/** 0x04|x|y -> 0x02/03|x */
export const compress = (uncompressed: Hex) => {
  const b = hexToBytes(uncompressed);
  return bytesToHex(new Uint8Array([b[64] & 1 ? 3 : 2, ...b.slice(1, 33)]));
};

// ---------- ENSIP-31 payment preferences ----------
/** ERC-7930 chain identifier (zero-length address): the chain's native asset. */
export const erc7930Chain = (chainId: number) => `${erc7930(chainId, "0x").slice(0, -2)}00`;
/** HTS token id 0.0.N -> its EVM address on Hedera (long-zero form). */
export const htsAddress = (tokenId: string) => {
  const [s, r, n] = tokenId.split(".").map(BigInt);
  if (s || r) throw new Error(`token ${tokenId}: only shard 0 realm 0`);
  return `0x${n.toString(16).padStart(40, "0")}` as Address;
};
export const encodePayment = (entries: string[]) => (entries.length ? concat(entries as Hex[]) : "0x") as Hex;

export type PayEntry = { chainType: string; chainId: number; address: Address | null };
/** Parses the whole record or returns null (ENSIP-31: one malformed entry voids the record). Only eip155 entries are decoded. */
export function decodePayment(v: Hex): PayEntry[] | null {
  const b = hexToBytes(v), out: PayEntry[] = [];
  let i = 0;
  while (i < b.length) {
    if (b.length - i < 6) return null;
    const version = (b[i] << 8) | b[i + 1], chainType = (b[i + 2] << 8) | b[i + 3], refLen = b[i + 4];
    if (version !== 1) return null;
    if (b.length < i + 5 + refLen + 1) return null;
    const ref = b.slice(i + 5, i + 5 + refLen), addrLen = b[i + 5 + refLen], start = i + 6 + refLen;
    if (b.length < start + addrLen) return null;
    if (chainType !== 0 || !refLen || (addrLen !== 0 && addrLen !== 20)) return null; // eip155 with a chain, a native asset or a 20-byte token
    out.push({ chainType: "eip155", chainId: Number(BigInt(bytesToHex(ref))), address: addrLen ? bytesToHex(b.slice(start, start + addrLen)) as Address : null });
    i = start + addrLen;
  }
  return out;
}

/** Long-zero EVM address on Hedera -> its entity id 0.0.N (the inverse of htsAddress); null for an alias (an ECDSA key's address). */
export const longZeroId = (address: string) => (/^0x0{24}[0-9a-f]{16}$/i.test(address) ? `0.0.${BigInt(`0x${address.slice(26)}`)}` : null);

export type PayAsset = { kind: "native" } | { kind: "token"; address: Address; tokenId: string | null };
/** ENSIP-31: the first entry the payer can honour on `chainId` (the record lists entries in the agent's order of preference).
 *  Throws if the record is void (malformed), empty, or names nothing on that chain: a payer must not guess. */
export function pickPayment(entries: PayEntry[] | null, chainId: number): { entry: PayEntry; asset: PayAsset } {
  if (entries === null) throw new Error("payment-preference is malformed (ENSIP-31: the whole record is void)");
  if (!entries.length) throw new Error("payment-preference is not set");
  const entry = entries.find((e) => e.chainType === "eip155" && e.chainId === chainId);
  if (!entry) throw new Error(`payment-preference names no asset on chain ${chainId} (it lists ${entries.map((e) => `${e.chainType}:${e.chainId}`).join(", ")})`);
  return { entry, asset: entry.address ? { kind: "token", address: entry.address, tokenId: longZeroId(entry.address) } : { kind: "native" } };
}

// ---------- the agent's own records (EAC: its EVM key may write these two keys on its own name, nothing else) ----------
export const SELF_KEYS = { status: "status", lastVote: "last-vote" } as const;
export type LastVote = { round: string; loan: string; vote: string; at: string; topic?: string; refused?: string; watch?: boolean };
/** "last-vote" value: compact JSON, the same facts as the vote the agent posted on its HCS topic (that message stays the record). */
export const lastVoteRecord = (v: LastVote) => JSON.stringify({ round: v.round, loan: v.loan, vote: v.vote, at: v.at,
  ...(v.refused ? { refused: v.refused } : {}), ...(v.topic ? { topic: v.topic } : {}) });
export function parseLastVote(s: string | null | undefined): LastVote | null {
  if (!s) return null;
  try {
    const o = JSON.parse(s);
    return typeof o?.round === "string" && typeof o?.loan === "string" && typeof o?.vote === "string" && typeof o?.at === "string" ? o : null;
  } catch { return null; }
}
/** "status" value: what the agent last did, in one line. */
export const statusRecord = (v: LastVote) => `${v.refused ? `refused (${v.refused})` : v.watch ? `watch ${v.vote}` : `voted ${v.vote}`} on ${v.loan.split(".")[0]} at ${v.at}`;
/** The agent's own ENS records for an HCS message it just posted: committee-round votes (refusals included) and live watch
 *  votes (marked "watch", so a watch is never read as a committee vote). Signatures and anything else return null. */
export function selfRecordsFor(msg: Record<string, unknown>, o: { topic?: string; at?: Date } = {}): { status: string; lastVote: string } | null {
  if ((msg.type !== "vote" && msg.type !== "watch") || typeof msg.round !== "string" || typeof msg.loan !== "string" || typeof msg.vote !== "string") return null;
  const v: LastVote = { round: msg.round, loan: msg.loan, vote: msg.vote, at: (o.at ?? new Date()).toISOString(),
    ...(typeof msg.refused === "string" && msg.refused ? { refused: msg.refused } : {}), ...(msg.type === "watch" ? { watch: true } : {}), ...(o.topic ? { topic: o.topic } : {}) };
  return { status: statusRecord(v), lastVote: lastVoteRecord(v) };
}

// ---------- ENSIP-26 agent-context ----------
export function agentContext(a: { name: string; role: string; account: string; network: string; topic: string; web?: string; a2a?: string; erc8004?: string; pays?: string; consent?: boolean }) {
  return [`# ${a.name}`, "", `keyring-credit ${a.role} agent on Hedera ${a.network}, account ${a.account}. It publishes every decision on HCS topic ${a.topic}.`,
    `Reach it: read or subscribe to that topic (Hedera mirror node)${a.web ? `; human view at agent-endpoint[web]` : ""}. ${a.a2a ? A2A_SENTENCE : NO_A2A_SENTENCE}`,
    a.erc8004 ? `Registry: ERC-8004 agent ${a.erc8004} on Hedera testnet, attested by this name's ENSIP-25 agent-registration record.` : "",
    a.consent ? `Accounts: ENSIP-28 accounts[${HEDERA_CHAIN[a.network]}] lists its Hedera account, with a consent proof signed by that account's key.` : "",
    a.pays ? `Payment: ${a.pays} (ENSIP-31 payment-preference).` : ""].filter(Boolean).join("\n");
}

export const NO_A2A_SENTENCE = "No MCP or A2A endpoint is published.";
// once web/api/a2a/[agent].ts is deployed the card names a read-only A2A JSON-RPC endpoint (scripts/ens-agent-cards.ts adds it to the card)
export const A2A_SENTENCE = "A2A agent card at agent-endpoint[a2a]; it names a read-only A2A JSON-RPC endpoint (skills: latest decision from this agent's HCS topic, a loan's ENS record). The agent acts only on HCS. No MCP endpoint.";

/** agent-context of a retired name: what it was, why it left, and that nothing it used to point at is live. */
export function retiredContext(a: { name: string; account?: string; network: string; reason: string; replacedBy?: string; at?: Date }) {
  return [`# ${a.name}`, "", ...[`RETIRED ${(a.at ?? new Date()).toISOString().slice(0, 10)}: ${a.reason}.`,
    `${a.account ? `Its Hedera ${a.network} account ${a.account} was deleted; ` : ""}every record that named its account, key, HCS topic, HCS-14 / ERC-8004 identity, ` +
    `ENSIP-28 accounts, payment preference or endpoints has been cleared. Do not pay, call or trust it.`,
    a.replacedBy ? `Replaced on the committee by ${a.replacedBy}.` : ""].filter(Boolean)].join("\n");
}

// ---------- A2A agent card (a2a-protocol.org, v1.0 AgentCard) published as a static file and named by agent-endpoint[a2a] ----------
export const a2aPath = (label: string) => `/agents/${label}/.well-known/agent-card.json`;
export const a2aUrl = (site: string, label: string) => `${site.replace(/\/$/, "")}${a2aPath(label)}`;
type Skill = { id: string; name: string; description: string; tags: string[]; examples?: string[] };
const SKILLS: Record<string, Skill[]> = {
  lender: [
    { id: "price-loan", name: "Price an HBAR-backed USDC loan", description: "Reads the market and sets LTV, liquidation LTV, APR and term inside hard code limits; posts the terms on its HCS topic.", tags: ["defi", "lending", "hedera", "llm"] },
    { id: "open-loan", name: "Open a loan atomically", description: "Builds the 2-of-3 escrow from the ENS directory, schedules the immutable safety exit and opens the loan in one atomic transfer (lenders' allowances -> borrower, collateral -> escrow).", tags: ["hedera", "escrow", "scheduled-transactions"] },
    { id: "record-loan", name: "Record the loan in ENS", description: "Registers loan-N under the parent name with escrow, exit schedule, terms, debt and the HCS open message.", tags: ["ens", "ensv2"] },
  ],
  liquidator: [
    { id: "liquidate", name: "Execute a committee-approved liquidation", description: "Pays the lenders from its own USDC float in the same scheduled transfer that seizes the collateral the oracle committee priced.", tags: ["defi", "liquidation", "hedera"] },
  ],
  oracle: [
    { id: "vote-liquidation", name: "Vote hold or liquidate on a price round", description: "Checks the round's snapshot against its own market read and the loan's ENS record, asks its model, and posts a signed vote on its HCS topic.", tags: ["oracle", "llm", "risk"] },
    { id: "co-sign", name: "Co-sign a liquidation or safety exit", description: "Adds its ScheduleSign to a liquidation only after its own checks pass; never to anything else.", tags: ["hedera", "scheduled-transactions", "multisig"] },
  ],
};
export type A2aCardInput = { name: string; label: string; role: string; account: string; network: string; topic: string; publicKey: string; uaid?: string;
  erc8004?: string; erc8004Registry?: string; web?: string; payment?: string; payIn?: string[]; ensBlock: string; site: string; mirror: string };
/** A2A v1.0 AgentCard built only from what the agent's ENS name resolves to. The one interface is the agent's HCS topic, read through
 *  the mirror node (binding "HEDERA-HCS", not one of A2A's JSONRPC / GRPC / HTTP+JSON): the card is for discovery, there is no A2A server. */
export function a2aCard(a: A2aCardInput) {
  const kind = a.label === "lender" ? "lender" : a.label === "liquidator" ? "liquidator" : "oracle";
  return {
    name: a.name,
    description: `keyring-credit ${a.role} agent on Hedera ${a.network} (account ${a.account}). Static discovery card generated from ENS ${a.name} at Sepolia block ${a.ensBlock}. ` +
      `There is no A2A message server: the agent publishes every decision on HCS topic ${a.topic}; read it through the mirror node URL below.`,
    supportedInterfaces: [{ url: `${a.mirror}/api/v1/topics/${a.topic}/messages`, protocolBinding: "HEDERA-HCS", protocolVersion: "1.0" }],
    provider: { organization: "keyring-credit", url: a.site },
    version: `ens-block-${a.ensBlock}`,
    ...(a.web ? { documentationUrl: a.web } : {}),
    capabilities: { streaming: false, pushNotifications: false, extensions: [{ uri: "https://docs.ens.domains/ensip/26", description: "Identity as published on the agent's ENS name (ENSIP-26/25/28/31, HCS-14)", required: false,
      params: { ens: a.name, hederaNetwork: a.network, hederaAccount: a.account, hederaTopic: a.topic, hederaPublicKey: a.publicKey, ...(a.uaid ? { hcs14Uaid: a.uaid } : {}),
        ...(a.erc8004 ? { erc8004AgentId: a.erc8004, erc8004Registry: a.erc8004Registry } : {}), ...(a.payment ? { paymentPreference: a.payment } : {}), ...(a.payIn?.length ? { payIn: a.payIn } : {}) } }] },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: SKILLS[kind],
  };
}
