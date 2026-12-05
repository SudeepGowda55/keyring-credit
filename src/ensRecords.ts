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

// ---------- ENSIP-26 agent-context ----------
export function agentContext(a: { name: string; role: string; account: string; network: string; topic: string; web?: string; erc8004?: string; pays?: string; consent?: boolean }) {
  return [`# ${a.name}`, "", `keyring-credit ${a.role} agent on Hedera ${a.network}, account ${a.account}. It publishes every decision on HCS topic ${a.topic}.`,
    `Reach it: read or subscribe to that topic (Hedera mirror node)${a.web ? `; human view at agent-endpoint[web]` : ""}. No MCP or A2A endpoint is published.`,
    a.erc8004 ? `Registry: ERC-8004 agent ${a.erc8004} on Hedera testnet, attested by this name's ENSIP-25 agent-registration record.` : "",
    a.consent ? `Accounts: ENSIP-28 accounts[${HEDERA_CHAIN[a.network]}] lists its Hedera account, with a consent proof signed by that account's key.` : "",
    a.pays ? `Payment: ${a.pays} (ENSIP-31 payment-preference).` : ""].filter(Boolean).join("\n");
}
