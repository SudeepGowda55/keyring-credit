// ENS is where the agents ARE. The only configured value is the parent name (ENS_PARENT, e.g. keyringcredit.eth).
// Who the lender agent is, which oracles sit on the committee, how many of them must sign, and the Hedera key and
// account behind each one are read from ENSv2 on Sepolia at a pinned block. The escrow key a borrower signs into is
// built from those records, lenders approve the account the lender agent's name points to, and the committee can be
// re-seated by editing one record: the next loan's escrow key changes with no code change.
import { concat, createPublicClient, createWalletClient, decodeFunctionResult, encodeAbiParameters, getContractAddress, encodeFunctionData, http, keccak256,
  labelhash, namehash, parseAbi, stringToBytes, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { appendFileSync, readFileSync } from "node:fs";
import { AGENT_REGISTRY, ensip25Key } from "./erc7930.ts";
import { accountsKey, decodeAccounts, decodePayment, HEDERA_CHAIN, hederaCoinType, longZeroId, PAYMENT_KEY, pickPayment, proofKey, retiredContext, SELF_KEYS, selfRecordsFor,
  type PayAsset, type PayEntry } from "./ensRecords.ts";
import { directoryProblems } from "./checks.ts";

const load = (n: string) => JSON.parse(readFileSync(new URL(`./ens-abi/${n}.json`, import.meta.url), "utf8")) as { address: Address; abi: any[] };
const REG = load("ETHRegistrar"), ETHREG = load("ETHRegistry"), RES = load("PermissionedResolverImpl"), USER = load("UserRegistryImpl"),
  FAC = load("VerifiableFactory"), USDC = load("MockUSDC");
// ENSv2 Universal Resolver proxy on Sepolia (docs.ens.domains/learn/deployments); viem's sepolia chain uses the same one
export const UNIVERSAL_RESOLVER: Address = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";

const ALL_ROLES = BigInt("0x1111111111111111111111111111111111111111111111111111111111111111");
export const ROLE_REGISTRAR = 1n << 0n; // UserRegistry: may register labels under the parent
export const ROLE_SET_TEXT = 1n << 4n; // PermissionedResolver: may write text records

export const KEY = {
  network: "hedera.network",
  account: "hedera.account",
  publicKey: "hedera.publicKey", // DER hex of the agent's Hedera public key
  topic: "hedera.topic", // HCS topic where the agent publishes every decision
  uaid: "hcs14.uaid", // HCS-14 universal agent ID; its HCS-11 profile on Hedera points back to this ENS name
  erc8004: "erc8004.agentId", // the agent's ERC-8004 token on Hedera testnet; ENSIP-25's agent-registration[...] key attests it
  erc8004Registry: "erc8004.registry",
  members: "committee.members", // comma-separated labels of the oracles on the committee
  threshold: "committee.threshold", // how many of them must sign
  context: "agent-context", // ENSIP-26
  web: "agent-endpoint[web]", // ENSIP-26
  a2a: "agent-endpoint[a2a]", // ENSIP-26: the agent's A2A agent card
  retired: "committee.retired", // on committee.<parent>: comma-separated labels of agents retired from the directory
  status: SELF_KEYS.status, // written by the agent's own EVM key (EAC: it holds the text role for this key on its own name only)
  lastVote: SELF_KEYS.lastVote, // likewise: the agent's latest vote, JSON (src/ensRecords.ts lastVoteRecord)
} as const;
const MIRRORS: Record<string, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };

export const ensRpc = () => process.env.ENS_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
export const ensParent = () => {
  const p = process.env.ENS_PARENT;
  if (!p) throw new Error("ENS_PARENT is not set: the agents are found by name, there is no other directory");
  return p;
};
export const ensPublic = (rpc = ensRpc()) => createPublicClient({ chain: sepolia, transport: http(rpc) }) as PublicClient;
const dns = (name: string) => toHex(packetToBytes(name));

// ENSIP-24 data records (ENSIP-28 accounts, ENSIP-31 payment preference) through the Universal Resolver; "0x" when unset
const UR_ABI = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes, address)"]);
const DATA_ABI = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);
export async function ensData(pub: PublicClient, name: string, key: string, blockNumber?: bigint): Promise<Hex> {
  const call = encodeFunctionData({ abi: DATA_ABI, functionName: "data", args: [namehash(name), key] });
  const [res] = (await pub.readContract({ address: UNIVERSAL_RESOLVER, abi: UR_ABI, functionName: "resolve", args: [dns(name), call], blockNumber })) as [Hex, Address];
  return decodeFunctionResult({ abi: DATA_ABI, functionName: "data", data: res }) as Hex;
}

/** ENSIP-28 listing on the agent's Hedera chain: each listed account with its raw proof record ("0x" if none). */
export type Owned = { chainId: number; accounts: { address: Address; proof: Hex }[] };
export type AgentCard = { name: string; account: string; publicKey: string; topic: string; network: string; uaid: string; erc8004?: string;
  owned?: Owned; payment?: PayEntry[] | null; payTo?: Address | null };
export type Directory = { parent: string; block: string; lender: AgentCard; liquidator: AgentCard; committee: { threshold: number; members: AgentCard[] } };

/** Reads the whole agent directory from ENS at one block. Throws if any record is missing or names another network. */
export async function resolveDirectory(o: { parent?: string; network: string; pub?: PublicClient; block?: bigint }): Promise<Directory> {
  const parent = o.parent ?? ensParent();
  const pub = o.pub ?? ensPublic();
  const blockNumber = o.block ?? (await pub.getBlockNumber({ cacheTime: 0 }));
  const text = async (name: string, key: string) => {
    for (let tries = 1; ; tries++) {
      try {
        const v = await pub.getEnsText({ name, key, blockNumber, universalResolverAddress: UNIVERSAL_RESOLVER });
        if (!v) throw new Error(`ENS: ${name} has no "${key}" record`);
        return v;
      } catch (e) {
        const msg = (e as Error).message;
        if (msg.startsWith("ENS:") || tries >= 3) throw new Error(msg.startsWith("ENS:") ? msg : `ENS: cannot read "${key}" on ${name}: ${msg.split("\n")[0]}`);
        await new Promise((r) => setTimeout(r, 1000 * tries)); // a flaky RPC, not a missing record
      }
    }
  };
  const data = async (name: string, key: string) => {
    for (let tries = 1; ; tries++) {
      try { return await ensData(pub, name, key, blockNumber); } catch (e) {
        if (tries >= 3) throw new Error(`ENS: cannot read data "${key}" on ${name}: ${(e as Error).message.split("\n")[0]}`);
        await new Promise((r) => setTimeout(r, 1000 * tries));
      }
    }
  };
  // absent ENSIP-28 / ENSIP-31 records are not a resolution error: identityProblems() decides whether consent is required
  const extras = async (name: string, network: string) => {
    const chainId = HEDERA_CHAIN[network];
    const [list, pay, payTo] = await Promise.all([data(name, accountsKey(chainId)), data(name, PAYMENT_KEY),
      pub.getEnsAddress({ name, coinType: BigInt(hederaCoinType(network)), blockNumber, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)]);
    const listed = decodeAccounts(list);
    const accounts = await Promise.all(listed.map(async (address) => ({ address, proof: await data(name, proofKey(chainId, address)) })));
    return { owned: { chainId, accounts }, payment: pay === "0x" ? [] : decodePayment(pay), payTo: (payTo?.toLowerCase() ?? null) as Address | null };
  };
  const card = async (label: string): Promise<AgentCard> => {
    const name = `${label}.${parent}`;
    const [account, publicKey, topic, network, uaid] = await Promise.all([text(name, KEY.account), text(name, KEY.publicKey), text(name, KEY.topic),
      text(name, KEY.network), text(name, KEY.uaid)]);
    if (network !== o.network) throw new Error(`ENS: ${name} is an agent on ${network}, not ${o.network}`);
    const ex = await extras(name, network);
    if (o.network !== "testnet") return { name, account, publicKey, topic, network, uaid, ...ex };
    // testnet agents also hold an ERC-8004 identity, and the ENS owner attests it with the ENSIP-25 record
    const erc8004 = await text(name, KEY.erc8004);
    await text(name, ensip25Key(erc8004));
    return { name, account, publicKey, topic, network, uaid, erc8004, ...ex };
  };
  const members = (await text(`committee.${parent}`, KEY.members)).split(",").map((s) => s.trim()).filter(Boolean);
  const threshold = Number(await text(`committee.${parent}`, KEY.threshold));
  // a threshold of 1 would hand the committee's vote in every escrow to any single oracle
  if (!Number.isInteger(threshold) || threshold < 2 || threshold > members.length)
    throw new Error(`ENS: committee threshold ${threshold} does not fit ${members.length} members (at least 2, at most the member count)`);
  const [lender, liquidator, ...committee] = await Promise.all([card("lender"), card("liquidator"), ...members.map(card)]);
  const dir = { parent, block: blockNumber.toString(), lender, liquidator, committee: { threshold, members: committee } };
  // no member twice (key or account), no member key that is the lender agent's or the liquidator's (src/checks.ts directoryProblems)
  const bad = directoryProblems(dir);
  if (bad.length) throw new Error(`ENS: the committee under ${parent} cannot protect a borrower: ${bad.join("; ")}`);
  return dir;
}

/** The PermissionedResolver resource that gates setText(<any name>, key, ...) for a setter role: keccak256(key) (what the resolver's
 *  decodeSetter returns; scripts/ens-fork-check.ts asserts it on the deployed implementation). */
export const selfResource = (key: string) => BigInt(keccak256(stringToBytes(key)));

/** Owner-side setup and edits. Idempotent: anything already in place is left alone. */
export class EnsAdmin {
  readonly me;
  readonly pub: PublicClient;
  readonly wal;
  readonly local: boolean;
  /** whether the last proxy()/resolver() call deployed it (its init grants are then in place; no read of a just-made proxy needed) */
  freshProxy = false;
  constructor(pk: Hex, readonly parent: string, rpc = ensRpc()) {
    this.me = privateKeyToAccount(pk);
    this.pub = ensPublic(rpc);
    this.wal = createWalletClient({ chain: sepolia, transport: http(rpc), account: this.me });
    this.local = /127\.0\.0\.1|localhost/.test(rpc);
  }
  get label() { return this.parent.replace(/\.eth$/, ""); }

  async send(address: Address, abi: any[], functionName: string, args: unknown[], what = functionName) {
    const { request, result } = await this.pub.simulateContract({ address, abi, functionName, args, account: this.me } as any);
    const hash = await this.wal.writeContract(request as any);
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`ENS ${what} reverted (${hash})`);
    return { result, hash };
  }

  /** Where our CREATE2 proxy with `salt` lives (deployed or not): same address rule as ENS's VerifiableFactory (and ens-cli),
   *  a minimal proxy keyed by (deployer, salt). */
  private async proxyAddress(salt: bigint) {
    const logic = (await this.pub.readContract({ address: FAC.address, abi: FAC.abi, functionName: "proxyLogic" })) as Address;
    const outer = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [this.me.address, salt]));
    const bytecode = concat(["0x3d604d80600a3d3981f3363d3d373d3d3d363d73", logic, "0x5af43d82803e903d91602b57fd5bf3", outer]);
    return getContractAddress({ bytecode, from: FAC.address, opcode: "CREATE2", salt: outer });
  }

  /** CREATE2 proxy through ENS's VerifiableFactory; returns the existing one if it is already deployed. */
  private async proxy(impl: Address, salt: bigint, init: Hex, what = "deployProxy") {
    const addr = await this.proxyAddress(salt);
    this.freshProxy = false;
    if (((await this.pub.getCode({ address: addr }))?.length ?? 0) > 2) return addr;
    this.freshProxy = true;
    const { result } = await this.send(FAC.address, FAC.abi, "deployProxy", [impl, salt, init], what);
    if ((result as string).toLowerCase() !== addr.toLowerCase()) throw new Error(`ENS: proxy landed at ${result}, expected ${addr}`);
    return addr;
  }

  /** A PermissionedResolver owned by us. `purpose` separates instances: rights granted on one never reach the other.
   *  `grants` are extra root roles given at deployment (the proxy address depends only on us and `purpose`). */
  resolver(purpose: string, grants: { account: Address; roleBitmap: bigint }[] = []) {
    return this.proxy(RES.address, this.resolverSalt(purpose), encodeFunctionData({ abi: RES.abi, functionName: "initialize", args: [[{ account: this.me.address, roleBitmap: ALL_ROLES }, ...grants], []] }),
      `deploy resolver "${purpose}"${grants.length ? ` (text role for ${grants.map((g) => g.account).join(", ")})` : ""}`);
  }
  private resolverSalt(purpose: string) {
    return BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "string" }], [keccak256(stringToBytes("OwnedResolver")), this.me.address, purpose])));
  }
  /** The address resolver(purpose) has or would have, without deploying it. */
  resolverAddress(purpose: string) { return this.proxyAddress(this.resolverSalt(purpose)); }

  /** The resolver `name` resolves through right now (ENSv2 Universal Resolver). */
  resolverOf(name: string) { return this.pub.getEnsResolver({ name, universalResolverAddress: UNIVERSAL_RESOLVER }); }

  /** EAC per agent: a resolver instance that serves only `label.parent` (same reason as loanResolver: resolver roles are per
   *  record key, never per name, so a resolver of its own is what keeps the agent's key off every other name). */
  agentResolver(label: string) { return this.resolver(`agent:${label}`); }

  /** Resolver calls that give `grant` the text role for "status" and "last-vote" only (ENSv2 setter roles: one resource per
   *  record key), and take it back from each of `revoke`. Run them inside the owner's multicall on that agent's own resolver. */
  selfRoleCalls(name: string, grant: Address | null, revoke: Address[] = []): Hex[] {
    const keys = Object.values(SELF_KEYS);
    const setter = (k: string) => encodeFunctionData({ abi: RES.abi, functionName: "setText", args: [dns(name), k, ""] });
    return [...(grant ? keys.map((k) => encodeFunctionData({ abi: RES.abi, functionName: "grantSetterRoles", args: [setter(k), grant] })) : []),
      ...revoke.flatMap((a) => keys.map((k) => encodeFunctionData({ abi: RES.abi, functionName: "revokeRoles", args: [selfResource(k), ROLE_SET_TEXT, a] })))];
  }

  /** Which of the agent keys may `account` write on `resolver` (empty: none). */
  async selfRoles(resolver: Address, account: Address) {
    const held = await Promise.all(Object.values(SELF_KEYS).map(async (k) =>
      ((await this.pub.readContract({ address: resolver, abi: RES.abi, functionName: "roles", args: [selfResource(k), account] })) as bigint) & ROLE_SET_TEXT ? k : null));
    return held.filter(Boolean) as string[];
  }

  /**
   * Publishes an agent name on its own resolver: records (text, ENSIP-24 data, addr) plus, when `writer` is given, that key's
   * text role for "status" and "last-vote" (both blanked for a newly granted key unless `records` sets them), all in one multicall;
   * the previous agent key on this name (its addr(60) before this write) loses those roles in the same call. Then the name is registered on, or re-pointed at, that resolver: records first,
   * so the name never resolves through an empty resolver. Returns the resolver and every tx hash.
   */
  async publishAgentRecords(label: string, records: Record<string, string>, data: Record<string, Hex> = {}, addrs: Record<number, Hex> = {}, writer: Address | null = null) {
    const name = `${label}.${this.parent}`;
    const r = await this.agentResolver(label);
    const prev = (await this.pub.getEnsAddress({ name, coinType: 60n, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)) as Address | null;
    const revoke = prev && prev.toLowerCase() !== writer?.toLowerCase() && (await this.selfRoles(r, prev)).length ? [prev] : [];
    const already = writer ? (await this.selfRoles(r, writer)).length === Object.keys(SELF_KEYS).length : true;
    // a new agent key starts with blank status / last-vote: the resolver is reused across runs, the previous agent's vote is not this one's
    const own = writer && !already ? Object.fromEntries(Object.values(SELF_KEYS).filter((k) => !(k in records)).map((k) => [k, ""])) : {};
    const calls = [...recordCalls(name, { ...records, ...own }, data, addrs), ...this.selfRoleCalls(name, already ? null : writer, revoke)];
    const hashes: Hex[] = [];
    if (calls.length) hashes.push((await this.send(r, RES.abi, "multicall", [calls], `records for ${name}${writer && !already ? ` + status/last-vote role for ${writer}` : ""}${revoke.length ? ` (revoked from ${revoke[0]})` : ""}`)).hash);
    const h = await this.pointName(label, r);
    if (h) hashes.push(h);
    return { resolver: r, hashes, revoked: revoke };
  }

  /**
   * Moves an already published agent name onto its own resolver unchanged: every record the directory, the identity checks and the
   * live panel read (text, ENSIP-28 accounts + proofs, ENSIP-31 preference, ENSIP-11 addr and addr(60), ENSIP-25 attestation) is
   * read through the Universal Resolver at one block, written to the agent resolver, and the name is re-pointed. `writer` defaults
   * to the name's addr(60) (the agent's own EVM key). A name already on its own resolver is left alone.
   */
  async migrateAgent(label: string, writer?: Address | null) {
    const name = `${label}.${this.parent}`;
    const [own, cur] = await Promise.all([this.resolverAddress(`agent:${label}`), this.resolverOf(name)]);
    if (cur.toLowerCase() === own.toLowerCase()) return { name, resolver: own, hashes: [] as Hex[], moved: false, revoked: [] as Address[] };
    const blockNumber = await this.pub.getBlockNumber({ cacheTime: 0 });
    const text = (key: string) => this.pub.getEnsText({ name, key, blockNumber, universalResolverAddress: UNIVERSAL_RESOLVER }).then((v) => v || "").catch(() => "");
    const keys = [KEY.network, KEY.account, KEY.publicKey, KEY.topic, KEY.uaid, KEY.web, KEY.a2a, KEY.erc8004, KEY.erc8004Registry, KEY.context, "description", KEY.status, KEY.lastVote];
    const texts: Record<string, string> = {};
    for (const [k, v] of await Promise.all(keys.map(async (k) => [k, await text(k)] as const))) if (v) texts[k] = v;
    if (!texts[KEY.account]) throw new Error(`${name} has no ${KEY.account} record: nothing to migrate`);
    if (texts[KEY.erc8004]) { const k = ensip25Key(texts[KEY.erc8004]), v = await text(k); if (v) texts[k] = v; }
    const network = texts[KEY.network] || "testnet", chainId = HEDERA_CHAIN[network];
    const data: Record<string, Hex> = {};
    const read = (key: string) => ensData(this.pub, name, key, blockNumber).catch(() => "0x" as Hex);
    const list = await read(accountsKey(chainId));
    if (list !== "0x") data[accountsKey(chainId)] = list;
    for (const a of decodeAccounts(list)) { const v = await read(proofKey(chainId, a)); if (v !== "0x") data[proofKey(chainId, a)] = v; }
    const pay = await read(PAYMENT_KEY);
    if (pay !== "0x") data[PAYMENT_KEY] = pay;
    const addrs: Record<number, Hex> = {};
    for (const c of [hederaCoinType(network), 60]) {
      const a = await this.pub.getEnsAddress({ name, coinType: BigInt(c), blockNumber, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
      if (a) addrs[c] = a.toLowerCase() as Hex;
    }
    const out = await this.publishAgentRecords(label, texts, data, addrs, writer === undefined ? ((addrs[60] as Address | undefined) ?? null) : writer);
    return { name, ...out, moved: true, copied: [...Object.keys(texts), ...Object.keys(data), ...Object.keys(addrs).map((c) => `addr(${c})`)] };
  }

  /** Registers `label.parent` on `resolver`, or re-points it there if it already exists on another one (the parent's owner holds
   *  root roles on the subregistry). Returns the tx hash, or null when the name already uses `resolver`. */
  async pointName(label: string, resolver: Address): Promise<Hex | null> {
    const sub = await this.subregistry();
    const owner = (await this.pub.readContract({ address: sub, abi: USER.abi, functionName: "findOwner", args: [label] }).catch(() => zeroAddress)) as Address;
    if (owner === zeroAddress) {
      const expiry = BigInt(Math.floor(Date.now() / 1000) + 365 * 86400);
      return (await this.send(sub, USER.abi, "register", [label, this.me.address, zeroAddress, resolver, 0n, expiry], `register ${label}`)).hash;
    }
    const cur = (await this.pub.readContract({ address: sub, abi: USER.abi, functionName: "getResolver", args: [label] })) as Address;
    if (cur.toLowerCase() === resolver.toLowerCase()) return null;
    return (await this.send(sub, USER.abi, "setResolver", [BigInt(labelhash(label)), resolver], `point ${label}.${this.parent} at its own resolver ${resolver}`)).hash;
  }

  /** EAC per loan: a resolver instance that serves only `loan-N` (ENSv2 resolver roles are per key, never per name, so a name of
   *  its own is the only way to scope a writer to one name). `writer` may set its text records until revokeText(). */
  async loanResolver(label: string, writer: Address) {
    const r = await this.resolver(`loan:${label}`, [{ account: writer, roleBitmap: ROLE_SET_TEXT }]);
    if (this.freshProxy) return r; // initialize() granted the writer's role
    const has = await this.pub.readContract({ address: r, abi: RES.abi, functionName: "hasRootRoles", args: [ROLE_SET_TEXT, writer] });
    if (!has) await this.send(r, RES.abi, "grantRootRoles", [ROLE_SET_TEXT, writer], `grant text on ${label}'s resolver`); // proxy already existed
    return r;
  }

  /** EAC: take back `account`'s text role on `resolver` (the loan record is final). */
  revokeText(resolver: Address, account: Address, what = "revoke text") {
    return this.send(resolver, RES.abi, "revokeRootRoles", [ROLE_SET_TEXT, account], what);
  }

  async ownsParent() {
    const owner = (await this.pub.readContract({ address: ETHREG.address, abi: ETHREG.abi, functionName: "findOwner", args: [this.label] }).catch(() => zeroAddress)) as Address;
    return owner.toLowerCase() === this.me.address.toLowerCase();
  }

  /** Registers the parent .eth name (commit, wait, reveal; ENSv2 bills in an ERC-20, mock USDC on Sepolia). */
  async registerParent(resolver: Address, years = 1) {
    if (await this.ownsParent()) return;
    const ok = await this.pub.readContract({ address: REG.address, abi: REG.abi, functionName: "isAvailable", args: [this.label] });
    if (!ok) throw new Error(`ENS: ${this.parent} is taken`);
    const duration = BigInt(31536000 * years);
    const [base, premium] = (await this.pub.readContract({ address: REG.address, abi: REG.abi, functionName: "getRegisterPrice", args: [this.label, duration, USDC.address] })) as [bigint, bigint];
    const cost = base + premium;
    const bal = (await this.pub.readContract({ address: USDC.address, abi: USDC.abi, functionName: "balanceOf", args: [this.me.address] })) as bigint;
    if (bal < cost) await this.send(USDC.address, USDC.abi, "mint", [this.me.address, cost - bal], "mint mock USDC");
    await this.send(USDC.address, USDC.abi, "approve", [REG.address, cost]);
    const secret = keccak256(toHex(`${this.parent}:${this.me.address}:${Date.now()}`));
    const ref = `0x${"00".repeat(32)}` as Hex;
    const commitment = await this.pub.readContract({ address: REG.address, abi: REG.abi, functionName: "makeCommitment", args: [this.label, this.me.address, secret, zeroAddress, resolver, duration, ref] });
    await this.send(REG.address, REG.abi, "commit", [commitment]);
    const wait = Number(await this.pub.readContract({ address: REG.address, abi: REG.abi, functionName: "MIN_COMMITMENT_AGE" })) + 5;
    if (this.local) {
      await this.pub.request({ method: "evm_increaseTime" as any, params: [wait] as any });
      await this.pub.request({ method: "evm_mine" as any, params: [] as any });
    } else await new Promise((r) => setTimeout(r, (wait + 12) * 1000)); // one more block on a live chain
    await this.send(REG.address, REG.abi, "register", [this.label, this.me.address, secret, zeroAddress, resolver, duration, USDC.address, ref]);
  }

  /** The parent's own subname registry (the agent fleet is a subtree we own). */
  async subregistry() {
    const cur = (await this.pub.readContract({ address: ETHREG.address, abi: ETHREG.abi, functionName: "getSubregistry", args: [this.label] })) as Address;
    if (cur !== zeroAddress) return cur;
    const salt = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }], [keccak256(stringToBytes("UserRegistry")), namehash(this.parent), 0n])));
    const sub = await this.proxy(USER.address, salt, encodeFunctionData({ abi: USER.abi, functionName: "initialize", args: [[{ account: this.me.address, roleBitmap: ALL_ROLES }]] }));
    const st = (await this.pub.readContract({ address: ETHREG.address, abi: ETHREG.abi, functionName: "getState", args: [BigInt(labelhash(this.label))] })) as { tokenId: bigint };
    await this.send(ETHREG.address, ETHREG.abi, "setSubregistry", [st.tokenId, sub]);
    return sub;
  }

  /** Registers `label.parent` in our subregistry pointing at `resolver` (skipped if it exists). */
  async subname(sub: Address, label: string, resolver: Address) {
    const owner = (await this.pub.readContract({ address: sub, abi: USER.abi, functionName: "findOwner", args: [label] }).catch(() => zeroAddress)) as Address;
    if (owner !== zeroAddress) return;
    const expiry = BigInt(Math.floor(Date.now() / 1000) + 365 * 86400);
    await this.send(sub, USER.abi, "register", [label, this.me.address, zeroAddress, resolver, 0n, expiry], `register ${label}`);
  }

  /** Writes several text records (and ENSIP-24 data records) on one name in a single transaction. */
  setTexts(resolver: Address, name: string, records: Record<string, string>, data: Record<string, Hex> = {}, addrs: Record<number, Hex> = {}) {
    return this.send(resolver, RES.abi, "multicall", [recordCalls(name, records, data, addrs)], `records for ${name}`);
  }

  /**
   * Retires an agent that left the directory (a pruned oracle whose Hedera account was deleted): every record that still
   * points at its account, key, topic, HCS-14 / ERC-8004 identity (and the ENSIP-25 attestation), ENSIP-28 accounts and
   * proofs, ENSIP-31 payment preference, endpoints, addr, status and last-vote records is cleared, its key's status / last-vote
   * role is revoked, agent-context becomes a retired note, and the label is added to committee.retired: one multicall on the
   * name's own resolver plus one on the committee's (a name still on the shared agents resolver: one multicall for both). Refuses a name still in the directory, and (unless `force`)
   * one whose Hedera account is not deleted on the mirror node.
   */
  async retire(label: string, o: { reason: string; replacedBy?: string; force?: boolean }) {
    const parent = this.parent, name = `${label}.${parent}`, committee = `committee.${parent}`;
    const text = (n: string, key: string) => this.pub.getEnsText({ name: n, key, universalResolverAddress: UNIVERSAL_RESOLVER }).then((v) => v || "").catch(() => "");
    const members = (await text(committee, KEY.members)).split(",").map((s) => s.trim()).filter(Boolean);
    if (["lender", "liquidator", "committee", ...members].includes(label)) throw new Error(`${label} is still in the directory (committee: ${members.join(", ")})`);
    // the name sits on its own agent resolver (EAC per agent) or, if published before that, on the shared agents resolver
    const [shared, own, onName] = await Promise.all([this.resolverAddress("agents"), this.resolverAddress(`agent:${label}`), this.resolverOf(name)]);
    const resolver = [shared, own].find((r) => r.toLowerCase() === onName.toLowerCase());
    if (!resolver) throw new Error(`${name} uses resolver ${onName}, neither its own agent resolver ${own} nor the agents resolver ${shared}`);

    const keys = [KEY.network, KEY.account, KEY.publicKey, KEY.topic, KEY.uaid, KEY.web, KEY.a2a, KEY.erc8004, KEY.erc8004Registry, "description", KEY.status, KEY.lastVote];
    const before: Record<string, string> = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await text(name, k)])));
    const network = before[KEY.network] || "testnet", account = before[KEY.account], chainId = HEDERA_CHAIN[network];
    if (account && !o.force) {
      const base = MIRRORS[network];
      const a = base ? await fetch(`${base}/api/v1/accounts/${account}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { deleted?: boolean } | null : null;
      if (!a?.deleted) throw new Error(`${name}: Hedera account ${account} is not deleted on ${network} (retire after the sweep, or pass force)`);
    }
    const texts: Record<string, string> = {};
    for (const k of keys) if (before[k]) texts[k] = "";
    if (before[KEY.erc8004]) texts[ensip25Key(before[KEY.erc8004])] = "";
    const data: Record<string, Hex> = {};
    const listed = decodeAccounts(await ensData(this.pub, name, accountsKey(chainId)).catch(() => "0x" as Hex));
    if (listed.length) data[accountsKey(chainId)] = "0x";
    for (const a of listed) data[proofKey(chainId, a)] = "0x";
    if ((await ensData(this.pub, name, PAYMENT_KEY).catch(() => "0x")) !== "0x") data[PAYMENT_KEY] = "0x";
    const addrs: Record<number, Hex> = {};
    let writer: Address | null = null; // the retired agent's own EVM key (its addr(60)): it loses its status / last-vote role here
    for (const coinType of [hederaCoinType(network), 60]) {
      const a = await this.pub.getEnsAddress({ name, coinType: BigInt(coinType), universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
      if (a) { addrs[coinType] = "0x"; if (coinType === 60) writer = a; }
    }
    const revoke = writer && resolver === own && (await this.selfRoles(own, writer)).length ? [writer] : [];
    const note = retiredContext({ name, account, network, reason: o.reason, replacedBy: o.replacedBy ? `${o.replacedBy}.${parent}` : undefined });
    const context = await text(name, KEY.context);
    const retired = (await text(committee, KEY.retired)).split(",").map((s) => s.trim()).filter(Boolean);
    const cleared = [...Object.keys(texts), ...Object.keys(data), ...Object.keys(addrs).map((c) => `addr(${c})`)];
    if (!cleared.length && !revoke.length && context.includes("RETIRED") && retired.includes(label)) return { hash: null, cleared, name, revoked: [] as Address[] };
    const nameCalls = [...recordCalls(name, { ...texts, [KEY.context]: note }, data, addrs), ...this.selfRoleCalls(name, null, revoke)];
    const committeeCalls = retired.includes(label) ? [] : recordCalls(committee, { [KEY.retired]: [...retired, label].join(",") });
    // one multicall when the name still shares the committee's resolver; otherwise one on each resolver
    const committeeResolver = committeeCalls.length ? await this.resolverOf(committee) : resolver;
    const together = committeeResolver.toLowerCase() === resolver.toLowerCase();
    const { hash } = await this.send(resolver, RES.abi, "multicall", [together ? [...nameCalls, ...committeeCalls] : nameCalls], `retire ${name}${revoke.length ? ` (status/last-vote role of ${revoke[0]} revoked)` : ""}`);
    if (!together) await this.send(committeeResolver, RES.abi, "multicall", [committeeCalls], `list ${label} in committee.retired`);
    // read back: nothing that names the old account, key or identity may resolve any more
    const left = (await Promise.all(keys.map(async (k) => (await text(name, k)) ? k : null))).filter(Boolean) as string[];
    if (before[KEY.erc8004] && (await text(name, ensip25Key(before[KEY.erc8004])))) left.push("ENSIP-25");
    for (const k of Object.keys(data)) if ((await ensData(this.pub, name, k).catch(() => "0x")) !== "0x") left.push(k);
    for (const c of Object.keys(addrs)) if (await this.pub.getEnsAddress({ name, coinType: BigInt(c), universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)) left.push(`addr(${c})`);
    if (revoke.length && (await this.selfRoles(own, revoke[0])).length) left.push(`the status/last-vote role of ${revoke[0]}`);
    if (left.length) throw new Error(`${name} still resolves ${left.join(", ")} after the retire (${hash})`);
    return { hash, cleared, name, revoked: revoke };
  }

  /** EAC: let `account` register names under the parent (the lender agent records each loan as a subname). */
  grantRegistrar(sub: Address, account: Address) {
    return this.send(sub, USER.abi, "grantRootRoles", [ROLE_REGISTRAR, account], "grant registrar");
  }

  /** EAC: let `account` write text records on every name served by `resolver` (use a resolver that holds only its names). */
  grantText(resolver: Address, account: Address) {
    return this.send(resolver, RES.abi, "grantRootRoles", [ROLE_SET_TEXT, account], "grant text");
  }
}

// ---------- EAC per agent: the agent's own key writes "status" and "last-vote" on its own name, nothing else ----------
export type SelfRecords = { status?: string; lastVote?: string };
const txLinkFor = (rpc: string, hash: string) => (/127\.0\.0\.1|localhost/.test(rpc) ? `fork:${hash}` : `https://sepolia.etherscan.io/tx/${hash}`);

/** The agent (its own secp256k1 key, the one behind its Hedera account's EVM alias) writes its "status" / "last-vote" records in
 *  one multicall on the resolver its name uses. The resolver refuses any other record and any other name's resolver. */
export async function writeAgentSelf(pk: Hex, name: string, rec: SelfRecords, rpc = ensRpc()) {
  const account = privateKeyToAccount(pk);
  const pub = ensPublic(rpc);
  const resolver = await pub.getEnsResolver({ name, universalResolverAddress: UNIVERSAL_RESOLVER });
  const records: Record<string, string> = { ...(rec.status !== undefined ? { [KEY.status]: rec.status } : {}), ...(rec.lastVote !== undefined ? { [KEY.lastVote]: rec.lastVote } : {}) };
  if (!Object.keys(records).length) throw new Error("writeAgentSelf: nothing to write");
  const { request } = await pub.simulateContract({ address: resolver, abi: RES.abi, functionName: "multicall", args: [recordCalls(name, records)], account } as any);
  const hash = await createWalletClient({ chain: sepolia, transport: http(rpc), account }).writeContract(request as any);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`ENS self-write on ${name} reverted (${hash})`);
  return { hash, link: txLinkFor(rpc, hash), resolver, from: account.address };
}

/** For a long-running agent: post() never blocks and never throws. One write is in flight at a time (no nonce clashes); values
 *  posted meanwhile are merged and only the newest are sent next, so a burst of votes costs at most one more transaction.
 *  The HCS message stays the record of the vote; a failed ENS write is logged and dropped. */
export function agentSelfWriter(pk: Hex, name: string, o: { rpc?: string; log?: (line: string) => void; topic?: string; ensLog?: string } = {}) {
  const rpc = o.rpc ?? ensRpc(), log = o.log ?? ((l: string) => console.log(l));
  let pending: SelfRecords | null = null, running: Promise<void> | null = null, sent = 0, failed = 0, lastWatch = { key: "", at: 0 };
  const WATCH_EVERY_MS = Number(process.env.ENS_WATCH_EVERY_MIN ?? 30) * 60_000;
  const drain = async () => {
    while (pending) {
      const rec = pending; pending = null;
      try {
        const r = await writeAgentSelf(pk, name, rec, rpc);
        sent++;
        log(`ENS ${name}: ${Object.keys(rec).join(" + ")} written by the agent's own key ${r.from}: ${r.link}`);
        // the run's Sepolia log (the run page lists every line of it): "<what>: <link>"
        if (o.ensLog) try { appendFileSync(o.ensLog, `${KEY.status} + ${KEY.lastVote} on ${name} (agent's own key ${r.from}): ${r.link}\n`); } catch { /* the log line is optional */ }
      } catch (e) {
        failed++;
        log(`ENS ${name}: self-write failed, the vote stands on HCS (${String((e as Error).message).split("\n")[0].slice(0, 160)})`);
      }
    }
    running = null;
  };
  const post = (rec: SelfRecords) => { pending = { ...(pending ?? {}), ...rec }; if (!running) running = drain(); };
  return {
    address: privateKeyToAccount(pk).address,
    post,
    /** Call after an HCS message is posted: a committee-round vote (or refusal) becomes status + last-vote; anything else is ignored. */
    noteHcs: (msg: Record<string, unknown>) => {
      const rec = selfRecordsFor(msg, { topic: o.topic }); if (!rec) return;
      if (msg.type === "watch") { // live watch votes every 10 min: write when the loan or the vote changes, else at most every 30 min
        const key = `${msg.loan}|${msg.vote}`, now = Date.now();
        if (key === lastWatch.key && now - lastWatch.at < WATCH_EVERY_MS) return;
        lastWatch = { key, at: now };
      }
      post(rec);
    },
    idle: () => running ?? Promise.resolve(),
    stats: () => ({ sent, failed }),
  };
}

// ---------- pay an agent by its name: ENSIP-31 preference + ENSIP-11 addr on the agent's Hedera chain ----------
export type PaymentTarget = { name: string; network: string; chainId: number; coinType: number; block: string; preference: PayEntry[];
  entry: PayEntry; asset: PayAsset; addr: Address; account: string | null };
/**
 * What paying `name` means right now, read only from ENS (Universal Resolver, one pinned block): the first ENSIP-31
 * payment-preference entry on the agent's Hedera chain (native HBAR, or an HTS token with its 0.0.N id) and the ENSIP-11
 * addr on that chain, with the Hedera account behind it (long-zero form directly; an EVM alias through the mirror node; null on
 * a local network). Throws if the preference is void, empty or names nothing on that chain, or the addr is unset: never guess.
 */
export async function paymentTarget(name: string, o: { network?: string; pub?: PublicClient; block?: bigint } = {}): Promise<PaymentTarget> {
  const network = o.network ?? process.env.NETWORK ?? process.env.HEDERA_NETWORK ?? "testnet";
  const chainId = HEDERA_CHAIN[network];
  if (!chainId) throw new Error(`paymentTarget: unknown Hedera network ${network}`);
  const pub = o.pub ?? ensPublic();
  const blockNumber = o.block ?? (await pub.getBlockNumber({ cacheTime: 0 }));
  const coinType = hederaCoinType(network);
  const [raw, addr] = await Promise.all([ensData(pub, name, PAYMENT_KEY, blockNumber),
    pub.getEnsAddress({ name, coinType: BigInt(coinType), blockNumber, universalResolverAddress: UNIVERSAL_RESOLVER })]);
  const preference = raw === "0x" ? [] : decodePayment(raw);
  let picked;
  try { picked = pickPayment(preference, chainId); } catch (e) { throw new Error(`ENS: ${name}: ${(e as Error).message}`); }
  if (!addr) throw new Error(`ENS: ${name} has no addr on Hedera ${network} (ENSIP-11 coin type ${coinType})`);
  const evm = addr.toLowerCase() as Address;
  let account = longZeroId(evm);
  if (!account && MIRRORS[network]) {
    const a = await fetch(`${MIRRORS[network]}/api/v1/accounts/${evm}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { account?: string; deleted?: boolean } | null;
    if (!a?.account) throw new Error(`ENS: ${name} pays to ${evm}, which is no account on Hedera ${network}`);
    if (a.deleted) throw new Error(`ENS: ${name} pays to ${a.account}, a deleted account`);
    account = a.account;
  }
  return { name, network, chainId, coinType, block: blockNumber.toString(), preference: preference ?? [], entry: picked.entry, asset: picked.asset, addr: evm, account };
}

/** Encoded resolver calls writing text, ENSIP-24 data and addr records on one name (an empty value clears the record). */
export const recordCalls = (name: string, records: Record<string, string>, data: Record<string, Hex> = {}, addrs: Record<number, Hex> = {}): Hex[] => [
  ...Object.entries(records).map(([k, v]) => encodeFunctionData({ abi: RES.abi, functionName: "setText", args: [dns(name), k, v] })),
  ...Object.entries(data).map(([k, v]) => encodeFunctionData({ abi: RES.abi, functionName: "setData", args: [dns(name), k, v] })),
  ...Object.entries(addrs).map(([k, v]) => encodeFunctionData({ abi: RES.abi, functionName: "setAddress", args: [dns(name), BigInt(k), v] }))];

export const agentRecords = (a: { role: string; account: string; topic: string; publicKey: string; network: string; context: string; web?: string; a2a?: string; uaid?: string; erc8004?: string }) => ({
  [KEY.network]: a.network,
  [KEY.account]: a.account,
  [KEY.publicKey]: a.publicKey,
  [KEY.topic]: a.topic,
  ...(a.uaid ? { [KEY.uaid]: a.uaid } : {}),
  [KEY.context]: a.context,
  ...(a.web ? { [KEY.web]: a.web } : {}),
  ...(a.a2a ? { [KEY.a2a]: a.a2a } : {}),
  ...(a.erc8004 ? { [KEY.erc8004]: a.erc8004, [KEY.erc8004Registry]: AGENT_REGISTRY, [ensip25Key(a.erc8004)]: "1" } : {}),
});

// kept for scripts/e2e.ts until it reads the directory from ENS
export const ensName = (role: string) => (process.env.ENS_PARENT ? `${role}.${process.env.ENS_PARENT}` : null);
export const textRecords = (a: { role: string; account: string; topic: string; publicKey: string }) =>
  agentRecords({ ...a, network: process.env.HEDERA_NETWORK ?? "local", context: `keyring-credit ${a.role} agent` });

export { dns as dnsEncode, RES as resolverAbi, USER as userRegistryAbi };
