import { test } from "node:test";
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import { concat, encodeAbiParameters, keccak256, namehash, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { erc7930 } from "../src/erc7930.ts";
import { accountsKey, agentContext, checkConsent, consentDigest, decodeAccounts, decodePayment, encodeAccounts, encodePayment, encodeProof, erc7930Chain,
  htsAddress, proofKey, signConsent } from "../src/ensRecords.ts";

const NOW = 1_800_000_000;
const name = "lender.keyring-credit.eth";

test("ENSIP-28 keys and the account list match the spec's example", () => {
  assert.equal(accountsKey(296), "accounts[296]");
  assert.equal(proofKey(1, "0xD8dA6BF26964aF9D7eEd9e03E53415D37aA96045"), "accounts[1][0xd8da6bf26964af9d7eed9e03e53415d37aa96045]");
  const list = encodeAccounts(["0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "0xb8c2c29ee19d8307cb7255e1cd9cbde883a267d5"]);
  assert.equal(list, "0x000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa96045000000000000000000000000b8c2c29ee19d8307cb7255e1cd9cbde883a267d5");
  assert.deepEqual(decodeAccounts(list), ["0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "0xb8c2c29ee19d8307cb7255e1cd9cbde883a267d5"]);
  assert.deepEqual(decodeAccounts("0x"), []);
  assert.deepEqual(decodeAccounts("0x1234"), []); // not whole words
});

test("ENSIP-28 consent digest uses the spec's Consent type hash and Sepolia domain separator", () => {
  const TYPEHASH = "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d";
  const SEPOLIA_DOMAIN = "0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6";
  assert.equal(keccak256(toHex("Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)")), TYPEHASH);
  const account: Address = "0x0000000000000000000000000000000000b345a7", expiresAt = 1798761600n;
  const struct = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
    [TYPEHASH, namehash(name), 296n, account, expiresAt]));
  assert.equal(consentDigest({ name, accountChainId: 296, account, expiresAt }), keccak256(concat(["0x1901", SEPOLIA_DOMAIN, struct])));
});

test("a consent signed by the listed account verifies by ecrecover", async () => {
  const pk = generatePrivateKey(), account = privateKeyToAccount(pk).address;
  const record = await signConsent({ privateKey: pk, name, accountChainId: 296, account, expiresAt: BigInt(NOW + 86400) });
  const r = await checkConsent({ name, accountChainId: 296, account, record, now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.why, "ENSIP-28 ecrecover");
  assert.equal(r.signer?.toLowerCase(), account.toLowerCase());
  assert.equal(r.expiresAt, NOW + 86400);
});

test("a proof copied to another name, chain, account or ENS deployment does not verify", async () => {
  const pk = generatePrivateKey(), account = privateKeyToAccount(pk).address, other = privateKeyToAccount(generatePrivateKey()).address;
  const record = await signConsent({ privateKey: pk, name, accountChainId: 296, account, expiresAt: BigInt(NOW + 86400) });
  for (const [what, o] of [["name", { name: "oracle-a.keyring-credit.eth" }], ["account chain", { accountChainId: 295 }], ["account", { account: other }],
    ["deployment", { recordsChainId: 1 }]] as const) {
    const r = await checkConsent({ name, accountChainId: 296, account, record, now: NOW, ...o });
    assert.equal(r.ok, false, what);
    assert.equal(r.why, "signer is not the listed account", what);
  }
});

test("expiry rules: zero, past, more than two years out; empty or malformed proofs fail", async () => {
  const pk = generatePrivateKey(), account = privateKeyToAccount(pk).address;
  const sign = (exp: number) => signConsent({ privateKey: pk, name, accountChainId: 296, account, expiresAt: BigInt(exp) });
  const check = async (record: Hex | null) => (await checkConsent({ name, accountChainId: 296, account, record, now: NOW })).why;
  assert.equal(await check(await sign(NOW)), "proof expired");
  assert.equal(await check(await sign(NOW + 3 * 365 * 86400)), "proof expiry is more than two years away");
  assert.equal(await check(encodeProof(0n, "0x1234")), "proof has no expiry");
  assert.equal(await check(encodeProof(BigInt(NOW + 60), "0x")), "proof has no signature");
  assert.equal(await check("0x1234"), "proof is not abi.encode(uint256,bytes)");
  assert.equal(await check(null), "no consent proof");
  assert.equal(await check("0x"), "no consent proof");
});

test("a Hedera ECDSA key signs; without an EVM alias the recovered key, not the address, matches the account", async () => {
  const k = PrivateKey.generateECDSA();
  const longZero: Address = "0x0000000000000000000000000000000000b345a7";
  const record = await signConsent({ privateKey: `0x${k.toStringRaw()}`, name, accountChainId: 296, account: longZero, expiresAt: BigInt(NOW + 86400) });
  const r = await checkConsent({ name, accountChainId: 296, account: longZero, record, now: NOW });
  assert.equal(r.ok, false); // ENSIP-28 ecrecover cannot pass: the long-zero address is not derived from the key
  assert.equal(r.signerKey?.slice(2), k.publicKey.toStringRaw()); // identity.ts compares this with the account's key on the mirror node
  assert.equal(r.signer?.slice(2), k.publicKey.toEvmAddress());
  const aliased = `0x${k.publicKey.toEvmAddress()}` as Address; // an account created with its EVM alias passes ENSIP-28 as written
  const r2 = await checkConsent({ name, accountChainId: 296, account: aliased,
    record: await signConsent({ privateKey: `0x${k.toStringRaw()}`, name, accountChainId: 296, account: aliased, expiresAt: BigInt(NOW + 86400) }), now: NOW });
  assert.equal(r2.ok, true);
});

test("ENSIP-31 payment preference matches the spec's 62-byte example and round-trips", () => {
  const rec = encodePayment([erc7930(1, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"), erc7930(8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), erc7930Chain(1)]);
  assert.equal(rec, "0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100");
  assert.equal((rec.length - 2) / 2, 62);
  assert.deepEqual(decodePayment(rec), [
    { chainType: "eip155", chainId: 1, address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
    { chainType: "eip155", chainId: 8453, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
    { chainType: "eip155", chainId: 1, address: null }]);
  assert.equal(decodePayment(rec.slice(0, -2) as Hex), null); // one truncated entry voids the whole record
  assert.equal(decodePayment("0x0002000001010100"), null); // unknown version
  assert.deepEqual(decodePayment("0x"), []);
});

test("Hedera testnet entries: native HBAR and an HTS token at its long-zero address", () => {
  assert.equal(erc7930Chain(296), "0x0001000002012800");
  assert.equal(htsAddress("0.0.5449"), "0x0000000000000000000000000000000000001549");
  const rec = encodePayment([erc7930(296, htsAddress("0.0.7123456")), erc7930Chain(296)]);
  assert.deepEqual(decodePayment(rec), [{ chainType: "eip155", chainId: 296, address: "0x00000000000000000000000000000000006cb200" }, { chainType: "eip155", chainId: 296, address: null }]);
  assert.throws(() => htsAddress("1.0.5"));
});

test("agent-context says how to reach the agent and does not claim an MCP or A2A endpoint", () => {
  const c = agentContext({ name, role: "lender", account: "0.0.11748775", network: "testnet", topic: "0.0.11748786", web: "https://x", erc8004: "381", pays: "test USDC", consent: true });
  assert.match(c, /HCS topic 0\.0\.11748786/);
  assert.match(c, /No MCP or A2A endpoint is published/);
  assert.match(c, /accounts\[296\]/);
  assert.match(c, /ERC-8004 agent 381/);
  assert.doesNotMatch(agentContext({ name, role: "oracle", account: "0.0.1", network: "testnet", topic: "0.0.2" }), /accounts\[|Payment|ERC-8004/);
});
