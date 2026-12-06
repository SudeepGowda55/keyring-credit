// The agent fleet in ENS: publish the directory, re-seat the committee, let the lender agent record loans, and keep a
// log of every Sepolia transaction for the evidence file. Reads go through resolveDirectory (src/ens.ts) only.
import { appendFileSync } from "node:fs";
import type { PrivateKey } from "@hashgraph/sdk";
import { createWalletClient, encodeFunctionData, formatEther, http, labelhash, parseEther, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { agentRecords, dnsEncode, EnsAdmin, KEY, resolverAbi, UNIVERSAL_RESOLVER, userRegistryAbi } from "./ens.ts";
import { SELF_KEYS } from "./ensRecords.ts";
import { ensip25Key } from "./erc7930.ts";
import { a2aUrl, agentContext, encodePayment, hederaCoinType, PAYMENT_KEY } from "./ensRecords.ts";
import { log } from "./hedera.ts";
import { accountEvm, consentRecords } from "./identity.ts";

export const SITE = process.env.SITE_URL ?? "https://keyring-credit.vercel.app";
// the Sepolia ENS app renders ENSv2 names and their records (app.ens.domains is mainnet, where these names do not exist)
export const appLink = (name: string) => `https://sepolia.app.ens.domains/${name}`;
/** Sepolia ETH each writing agent (the oracles) gets for its own status / last-vote writes; topped up only below this. */
export const AGENT_GAS_ETH = process.env.ENS_AGENT_GAS_ETH ?? "0.002";

export class Fleet extends EnsAdmin {
  file: string;
  onFork: boolean;
  agents!: Address;
  loans!: Address;
  sub!: Address;
  rpcUrl: string;
  constructor(pk: Hex, parent: string, rpc: string, file: string) {
    super(pk, parent, rpc);
    this.rpcUrl = rpc; this.file = file; this.onFork = this.local;
    this.note(`# ENS ${this.onFork ? "on a local Sepolia fork (" + rpc + "): tx hashes are fork-only" : "on Sepolia"}; parent ${parent}; owner ${this.me.address}`);
  }
  note(line: string) { appendFileSync(this.file, line + "\n"); }
  txLink(hash: string) { return this.onFork ? `fork:${hash}` : `https://sepolia.etherscan.io/tx/${hash}`; }
  override async send(address: Address, abi: any[], functionName: string, args: unknown[], what = functionName) {
    const r = await super.send(address, abi, functionName, args, what);
    this.note(`${what}: ${this.txLink(r.hash)}`);
    return r;
  }
  nameLine(name: string) { this.note(`name ${name}: ${this.onFork ? `fork:${name}` : appLink(name)}`); }

  /** parent + subregistry + the two shared resolvers (agents: committee.<parent> and names published before EAC per agent;
   *  loans: earlier runs' loans): idempotent. Each agent name gets a resolver of its own in publishAgent. */
  async setup() {
    this.agents = await this.resolver("agents");
    this.loans = await this.resolver("loans");
    await this.registerParent(this.agents);
    this.sub = await this.subregistry();
    log(`ENS: ${this.parent} owned by ${this.me.address}; agents resolver ${this.agents}, loans resolver ${this.loans}`);
    this.nameLine(this.parent);
  }

  /** `key` (the agent's own Hedera key) signs its ENSIP-28 consent here and is not kept; `pay` is its ENSIP-31 entries (ERC-7930). */
  async publishAgent(label: string, a: { role: string; account: string; topic: string; publicKey: string; network: string; uaid: string; erc8004?: string;
    key?: PrivateKey; pay?: { entries: string[]; label: string }; description?: string; selfWrites?: boolean }) {
    const name = `${label}.${this.parent}`;
    const web = `${SITE}/run.html#agent-${label}`;
    const a2a = a2aUrl(SITE, label); // static A2A agent card, generated from ENS by scripts/ens-agent-cards.ts
    const text: Record<string, string> = agentRecords({ ...a, web, a2a, context: agentContext({ ...a, name, web, a2a, pays: a.pay?.label, consent: !!a.key }) });
    if (a.description) text.description = a.description; // ENSIP-5
    // a re-published name drops the ENSIP-25 attestation of the agent id it used to point at
    const prev = await this.pub.getEnsText({ name, key: KEY.erc8004, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
    if (prev && prev !== a.erc8004) text[ensip25Key(prev)] = "";
    const data: Record<string, Hex> = { ...(a.key ? await consentRecords(name, { account: a.account, key: a.key }) : {}),
      ...(a.pay ? { [PAYMENT_KEY]: encodePayment(a.pay.entries) } : {}) };
    // ENSIP-11: the name resolves, on the agent's Hedera chain, to the agent's own account, so paying the name pays the agent
    const { evm } = await accountEvm(a.account);
    // an account created with its ECDSA key's EVM alias has the address that key controls on every EVM chain, so it is also the
    // name's Ethereum addr (coin type 60); a long-zero address (no alias) exists only on Hedera and is not written there
    const aliased = !/^0x0{24}/.test(evm);
    const addrs: Record<number, Hex> = { [hederaCoinType(a.network)]: evm };
    if (aliased) addrs[60] = evm;
    // EAC per agent: the name moves to a resolver of its own, and the agent's own EVM key (its ECDSA key, whose address is the
    // account's alias) may write "status" and "last-vote" there and nothing else. A long-zero account has no key that signs on Sepolia.
    const own = a.key && a.key.type === "secp256k1" ? privateKeyToAccount(`0x${a.key.toStringRaw()}`).address : null;
    const writer = aliased && own && own.toLowerCase() === evm.toLowerCase() ? own : null;
    const out = await this.publishAgentRecords(label, text, data, addrs, writer);
    this.resolverOfLabel.set(label, out.resolver);
    if (writer) this.writerOfLabel.set(label, writer); else this.writerOfLabel.delete(label);
    if (writer && (a.selfWrites ?? a.role.startsWith("oracle"))) await this.fundAgent(writer, name);
    this.nameLine(name);
    log(`ENS: ${name} on its own resolver ${out.resolver}${writer ? ` (agent key ${writer} may write ${Object.values(SELF_KEYS).join(" + ")} only` +
      `${out.revoked.length ? `; previous key ${out.revoked[0]} revoked` : ""})` : " (no agent write role: no ECDSA key that controls the account's EVM alias)"}`);
    log(`ENS: ${name} -> ${a.account} (topic ${a.topic}${a.erc8004 ? `, ERC-8004 agent ${a.erc8004} attested by ENSIP-25` : ""}` +
      `${a.key ? `, account consent signed by its own key (ENSIP-28${aliased ? ", EVM alias: ecrecover" : ""})` : ""}${a.pay ? `, paid in ${a.pay.label} (ENSIP-31)` : ""}; addr(${hederaCoinType(a.network)})${aliased ? " = addr(60)" : ""} = ${evm}; A2A card ${a2a})`);
  }

  /** label -> its agent resolver, as published in this process */
  private resolverOfLabel = new Map<string, Address>();
  /** label -> the agent EVM key given its status / last-vote role, as published in this process */
  readonly writerOfLabel = new Map<string, Address>();
  /** The resolver an agent name uses now (its own one once published; an older name may still be on the shared agents resolver). */
  async agentNameResolver(label: string) { return this.resolverOfLabel.get(label) ?? this.resolverOf(`${label}.${this.parent}`); }

  /** Gas for the agent's own ENS writes (Sepolia ETH from the parent's owner), only if it has less than AGENT_GAS_ETH. */
  async fundAgent(address: Address, name: string, eth = AGENT_GAS_ETH) {
    const want = parseEther(eth), have = await this.pub.getBalance({ address });
    if (have >= want) return null;
    const hash = await this.wal.sendTransaction({ to: address, value: want - have } as any);
    await this.pub.waitForTransactionReceipt({ hash });
    this.note(`fund ${name}'s own key ${address} with ${formatEther(want - have)} ETH (gas for its status / last-vote writes): ${this.txLink(hash)}`);
    return hash;
  }

  /** ENSIP-31 payment preference on its own (the lender's token exists only after the directory is published). */
  async setPayment(label: string, entries: string[]) {
    return this.setTexts(await this.agentNameResolver(label), `${label}.${this.parent}`, {}, { [PAYMENT_KEY]: encodePayment(entries) });
  }

  async publishCommittee(members: string[], threshold: number) {
    await this.subname(this.sub, "committee", this.agents);
    // a label seated again (a new run re-publishes oracle-c) is no longer retired
    const retired = ((await this.pub.getEnsText({ name: `committee.${this.parent}`, key: KEY.retired, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null)) ?? "")
      .split(",").map((s) => s.trim()).filter(Boolean);
    const still = retired.filter((l) => !members.includes(l) && !["lender", "liquidator"].includes(l));
    await this.setTexts(this.agents, `committee.${this.parent}`, { [KEY.members]: members.join(","), [KEY.threshold]: String(threshold),
      [KEY.context]: "keyring-credit oracle committee: any threshold of these members can co-sign a liquidation with the lender agent",
      ...(still.length !== retired.length ? { [KEY.retired]: still.join(",") } : {}) });
    this.nameLine(`committee.${this.parent}`);
    log(`ENS: committee.${this.parent} = ${threshold} of [${members.join(", ")}]`);
  }

  /** Owner write of one text record on an agent name (or committee), on whichever resolver that name uses. */
  async setRecord(label: string, key: string, value: string) {
    return this.setTexts(label === "committee" ? this.agents : await this.agentNameResolver(label), `${label}.${this.parent}`, { [key]: value });
  }

  /**
   * EAC per agent, checked with eth_call from the agent's EVM address (no key needed): it may write status and last-vote on its own
   * name; it is refused on hedera.publicKey (and every other record) there, refused on `other`'s resolver, cannot re-point either name,
   * and a write for `other`'s name on its own resolver changes nothing `other` resolves to (that resolver does not serve it).
   */
  /** agentEac for every agent this process published with a writer, each against a published agent not held by the same key. */
  async agentEacAll() {
    const labels = [...this.resolverOfLabel.keys()];
    return Promise.all([...this.writerOfLabel].map(async ([label, writer]) => {
      const other = labels.find((l) => l !== label && this.writerOfLabel.get(l)?.toLowerCase() !== writer.toLowerCase());
      if (!other) return { label, writer, ok: false, why: "no other agent to test against" };
      return { label, writer, other, ...(await this.agentEac(label, writer, other)) };
    }));
  }

  async agentEac(label: string, writer: Address, other: string) {
    const name = `${label}.${this.parent}`, otherName = `${other}.${this.parent}`;
    const [mine, theirs] = await Promise.all([this.agentNameResolver(label), this.agentNameResolver(other)]);
    const can = (address: Address, abi: any[], functionName: string, args: unknown[]) =>
      this.pub.simulateContract({ address, abi, functionName, args, account: writer } as any).then(() => true, () => false);
    const set = (r: Address, n: string, k: string) => can(r, resolverAbi.abi, "setText", [dnsEncode(n), k, "x"]);
    const [status, lastVote, publicKey, context, otherStatus, otherKey, repointOwn, repointOther] = await Promise.all([
      set(mine, name, KEY.status), set(mine, name, KEY.lastVote), set(mine, name, KEY.publicKey), set(mine, name, KEY.context),
      set(theirs, otherName, KEY.status), set(theirs, otherName, KEY.publicKey),
      can(this.sub, userRegistryAbi.abi, "setResolver", [BigInt(labelhash(label)), writer]),
      can(this.sub, userRegistryAbi.abi, "setResolver", [BigInt(labelhash(other)), mine])]);
    const ownResolver = mine.toLowerCase() !== theirs.toLowerCase() && mine.toLowerCase() !== this.agents.toLowerCase();
    return { resolver: mine, ownResolver, writesOwn: status && lastVote, refusedPublicKey: !publicKey && !context,
      refusedOther: !otherStatus && !otherKey, cannotRepoint: !repointOwn && !repointOther,
      ok: ownResolver && status && lastVote && !publicKey && !context && !otherStatus && !otherKey && !repointOwn && !repointOther };
  }

  /** The lender agent's own EVM identity: may register loan-N names (with no roles on them, so it cannot repoint their resolver),
   *  and write the records of each loan only on that loan's own resolver, only until they are written (EAC per loan). */
  async lenderWallet(fundEth = "0.002") {
    const acct = privateKeyToAccount(generatePrivateKey()); // per run, never logged
    const wal = createWalletClient({ chain: sepolia, transport: http(this.rpcUrl), account: acct });
    const hash = await this.wal.sendTransaction({ to: acct.address, value: parseEther(fundEth) } as any);
    await this.pub.waitForTransactionReceipt({ hash });
    this.note(`fund lender agent ${acct.address} with ${fundEth} ETH: ${this.txLink(hash)}`);
    await this.grantRegistrar(this.sub, acct.address);
    log(`ENS: lender agent EVM ${acct.address} may register loan names; it gets text rights on one loan's own resolver at a time`);
    const fleet = this;
    const resolverOf = new Map<string, Address>();
    return {
      address: acct.address,
      /** Registers the first free loan-N at or after `from` (earlier runs on the same parent keep their names) and writes its records. */
      async recordLoan(from: number, records: Record<string, string>) {
        const expiry = BigInt(Math.floor(Date.now() / 1000) + 90 * 86400);
        const regArgs = (l: string) => [l, acct.address, "0x0000000000000000000000000000000000000000", fleet.loans, 0n, expiry];
        let label = "";
        for (let n = from; n < from + 50 && !label; n++) {
          try { await fleet.pub.simulateContract({ address: fleet.sub, abi: userRegistryAbi.abi, functionName: "register", args: regArgs(`loan-${n}`), account: acct } as any); label = `loan-${n}`; }
          catch { /* taken by an earlier run */ }
        }
        if (!label) throw new Error("no free loan-N name");
        const name = `${label}.${fleet.parent}`;
        const resolver = await fleet.loanResolver(label, acct.address); // serves only this loan; the lender may write it once
        const regArgsOn = (l: string) => [l, acct.address, "0x0000000000000000000000000000000000000000", resolver, 0n, expiry];
        const send = async (address: Address, abi: any[], functionName: string, args: unknown[], what: string) => {
          const { request } = await fleet.pub.simulateContract({ address, abi, functionName, args, account: acct } as any);
          const h = await wal.writeContract(request as any);
          const r = await fleet.pub.waitForTransactionReceipt({ hash: h });
          if (r.status !== "success") throw new Error(`${what} reverted`);
          fleet.note(`${what} (lender agent): ${fleet.txLink(h)}`);
        };
        await send(fleet.sub, userRegistryAbi.abi, "register", regArgsOn(label), `register ${name}`);
        const calls = Object.entries(records).map(([k, v]) => encodeFunctionData({ abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(name), k, v] }));
        await send(resolver, resolverAbi.abi, "multicall", [calls], `records for ${name}`);
        await fleet.revokeText(resolver, acct.address, `revoke the lender agent's text role on ${name}'s resolver (record final)`);
        resolverOf.set(name, resolver);
        fleet.nameLine(name);
        return name;
      },
      /** true if the lender agent is refused when it tries to rewrite a recorded loan (its role was revoked) or repoint its resolver */
      async refusedOnLoan(name: string) {
        const resolver = resolverOf.get(name) ?? await fleet.pub.getEnsResolver({ name, universalResolverAddress: UNIVERSAL_RESOLVER });
        const tries = [
          fleet.pub.simulateContract({ address: resolver, abi: resolverAbi.abi, functionName: "setText", args: [dnsEncode(name), "loan.debtUsdc", "1"], account: acct } as any),
          fleet.pub.simulateContract({ address: fleet.sub, abi: userRegistryAbi.abi, functionName: "setResolver",
            args: [BigInt(labelhash(name.split(".")[0])), acct.address], account: acct } as any),
        ];
        return (await Promise.allSettled(tries)).every((r) => r.status === "rejected");
      },
      /** true if the lender agent is refused when it tries to write an agent's record (on the resolver that name uses) */
      async refusedOnAgents(label: string) {
        const r = await fleet.agentNameResolver(label);
        const tries = [KEY.publicKey, KEY.status].map((k) => fleet.pub.simulateContract({ address: r, abi: resolverAbi.abi, functionName: "setText",
          args: [dnsEncode(`${label}.${fleet.parent}`), k, "0x00"], account: acct } as any));
        return (await Promise.allSettled(tries)).every((x) => x.status === "rejected");
      },
    };
  }
}
