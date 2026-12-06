// Network switch (local | testnet | mainnet), the operator client, mirror-node reads, and small transaction helpers.
import { config as loadDotenv } from "dotenv";
import { Client, PrivateKey, AccountId, AccountCreateTransaction, AccountBalanceQuery, ContractCallQuery, ContractFunctionParameters,
  ContractId, Hbar, PrecheckStatusError, Transaction, TransactionReceipt, TokenId } from "@hashgraph/sdk";

// An oracle process gets a clean env from the coordinator (NO_DOTENV=1): reading .env would hand it every other key back.
if (process.env.NO_DOTENV !== "1") loadDotenv();

export type Party = { id: AccountId; key: PrivateKey };
export const network = (process.env.NETWORK ?? process.env.HEDERA_NETWORK ?? "local") as "local" | "testnet" | "mainnet";
if (!["local", "testnet", "mainnet"].includes(network)) throw new Error(`NETWORK must be local|testnet|mainnet, got ${network}`);

export const MIRROR = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
export const mirrorBase = network === "local" ? null : MIRROR[network];
export async function mirror<T = any>(path: string): Promise<{ status: number; body: T | null }> {
  if (!mirrorBase) throw new Error("no mirror node on the local network");
  const r = await fetch(mirrorBase + path);
  return { status: r.status, body: r.ok ? ((await r.json()) as T) : null };
}
async function operatorFromEvm(net: "testnet" | "mainnet", evm: string) {
  const r = await fetch(`${MIRROR[net]}/api/v1/accounts/${evm}`);
  if (!r.ok) throw new Error(`no ${net} account for ${evm} yet (fund it first): HTTP ${r.status}`);
  return ((await r.json()) as { account: string }).account;
}
function need(name: string) {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

// Mainnet needs its own explicit id: never fall back to an EVM address that may belong to the testnet key.
const remoteOperatorId = async () => network === "mainnet" ? need("MAINNET_OPERATOR_ID")
  : process.env.TESTNET_OPERATOR_ID || (await operatorFromEvm("testnet", need("OPERATOR_EVM")));
const remoteKey = () => network === "mainnet" ? need("MAINNET_OPERATOR_KEY") : need("OPERATOR_KEY");
export const operatorKey = network === "local" ? PrivateKey.fromStringDer(need("LOCAL_OPERATOR_KEY")) : PrivateKey.fromStringECDSA(remoteKey());
export const client = network === "local"
  ? Client.forNetwork({ [process.env.LOCAL_NODE ?? "127.0.0.1:50211"]: "0.0.3" }).setOperator(need("LOCAL_OPERATOR_ID"), operatorKey)
  : Client.forName(network).setOperator(await remoteOperatorId(), operatorKey);
// A ceiling, not a price: at ~$0.045/HBAR an account create ($0.05) is ~1.1 HBAR, a token create ($1) ~22 HBAR.
client.setDefaultMaxTransactionFee(new Hbar(Math.min(21, Number(process.env.MAX_TX_FEE_HBAR ?? 20)))); // the SDK checks this as int32 tinybars: max ~21 HBAR
// A client with NO operator: it signs nothing by itself. Schedules are created through it (src/protocol.ts createExit,
// scheduleLiquidation), so a ScheduleCreate carries only the keys the code signs with; through `client` the operator's key would
// also land on the scheduled transaction as a signature (evidence/spike-schedule-immutable.md). Receipts are free queries.
export const bareClient = (network === "local" ? Client.forNetwork({ [process.env.LOCAL_NODE ?? "127.0.0.1:50211"]: "0.0.3" }) : Client.forName(network))
  .setDefaultMaxTransactionFee(new Hbar(Math.min(21, Number(process.env.MAX_TX_FEE_HBAR ?? 20))));
export const operatorId = client.operatorAccountId!;
export const operator: Party = { id: operatorId, key: operatorKey };

// Circle's USDC on Hedera mainnet is 0.0.456858 (developers.circle.com/stablecoins/usdc-contract-addresses, and the mainnet
// mirror node: name "USD Coin", 6 decimals, treasury 0.0.439909). Testnet and local use a self-created "test USDC" unless
// USDC_TOKEN_ID is set (for example Circle's testnet USDC 0.0.429274, or a test token from an earlier run).
export const CIRCLE_USDC_MAINNET = "0.0.456858";
export const usdcFromEnv = () => process.env.USDC_TOKEN_ID ? TokenId.fromString(process.env.USDC_TOKEN_ID)
  : network === "mainnet" ? TokenId.fromString(CIRCLE_USDC_MAINNET) : null;

const hashscan = (kind: string, id: string) => `https://hashscan.io/${network}/${kind}/${id}`;
export const link = (txId: string) => (network === "local" ? `local:${txId}` : hashscan("transaction", txId));
export const linkOf = (kind: "account" | "topic" | "token" | "schedule", id: { toString(): string }) =>
  network === "local" ? `local:${id}` : hashscan(kind, id.toString());
export const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Every transaction we submit, so the run can price itself from the mirror node afterwards.
export const ledger: { label: string; txId: string; status: string }[] = [];
let lastTxId: string | null = null;

export type Result = { ok: boolean; status: string; txId?: string; receipt?: TransactionReceipt };
// Freeze, sign with every given key, execute; return the status instead of throwing so callers can assert on failures.
// `via`: bareClient for a transaction that must carry only `signers` (it then needs its own transaction id: its payer).
export async function exec(label: string, tx: Transaction, signers: PrivateKey[] = [], via: Client = client): Promise<Result> {
  try {
    if (!tx.isFrozen()) tx.freezeWith(via);
    for (const k of signers) await tx.sign(k);
    const resp = await tx.execute(via);
    const txId = resp.transactionId.toString();
    ledger.push({ label, txId, status: "pending" }); lastTxId = txId;
    const receipt = await resp.getReceipt(via);
    ledger[ledger.length - 1].status = receipt.status.toString();
    log(`${label}: ${receipt.status} (${link(txId)})`);
    return { ok: true, status: receipt.status.toString(), txId, receipt };
  } catch (e: any) {
    const status = e.status?.toString() ?? e.message;
    const pre = e instanceof PrecheckStatusError;
    if (!pre && e.transactionId) { const txId = e.transactionId.toString(); ledger[ledger.length - 1] = { label, txId, status }; lastTxId = txId; }
    log(`${label}: ${pre ? "PRECHECK " : ""}${status}${!pre && e.transactionId ? ` (${link(e.transactionId.toString())})` : ""}`);
    return { ok: false, status, txId: e.transactionId?.toString() };
  }
}

// "0.0.5@1700000000.123456789" -> "0.0.5-1700000000-123456789" (mirror node form)
export const mirrorTxId = (txId: string) => txId.split("?")[0].replace("@", "-").replace(/\.(\d+)$/, "-$1");
export async function mirrorTx(txId: string, scheduled = false) {
  const r = await mirror<{ transactions: any[] }>(`/api/v1/transactions/${mirrorTxId(txId)}${scheduled ? "?scheduled=true" : ""}`);
  return r.body?.transactions ?? [];
}
// Wait until the mirror node has ingested a transaction (so its balance views include it). Bounded: precheck failures never appear.
// shortcut: one fixed 180 s wait (testnet mirror lagged >60 s on 6 Dec and aborted an e2e); make it an env knob if it bites again
export async function waitMirror(txId: string | null, timeoutMs = 180_000) {
  if (!mirrorBase || !txId) return;
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if ((await mirrorTx(txId)).length) return; await sleep(1500); }
  throw new Error(`mirror node did not show ${txId} within ${timeoutMs / 1000}s`);
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(what: string, cond: () => Promise<boolean>, timeoutMs: number, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await cond()) return true; await sleep(everyMs); }
  log(`  (gave up waiting for ${what} after ${timeoutMs / 1000}s)`);
  return false;
}

/** `alias`: give an ECDSA account its key's EVM address as alias (agents do: their ENSIP-28 consent then passes ecrecover as written,
 *  and the same address is the key's address on every EVM chain). Otherwise the account has only its long-zero address. */
export async function newAccount(label: string, hbar: number, key: PrivateKey = PrivateKey.generateECDSA(), onKey?: (k: PrivateKey) => void, alias = false): Promise<Party> {
  onKey?.(key); // persist the key before any HBAR is sent, so a crash never strands funds
  const tx = new AccountCreateTransaction().setInitialBalance(new Hbar(hbar));
  if (alias && key.type !== "secp256k1") throw new Error(`${label}: an EVM alias needs an ECDSA (secp256k1) key`);
  if (alias) tx.setECDSAKeyWithAlias(key.publicKey); else tx.setKeyWithoutAlias(key.publicKey);
  const r = await exec(`create ${label} (${hbar} HBAR${alias ? `, EVM alias 0x${key.publicKey.toEvmAddress()}` : ""})`, tx);
  if (!r.ok) throw new Error(`could not create ${label}: ${r.status}`);
  return { id: r.receipt!.accountId!, key };
}

// HBAR balance. Local: the free balance query. Testnet/mainnet: the mirror node, after it has ingested our latest
// transaction (public testnet nodes answer balance queries with BUSY under load; the mirror node tracks balances live).
export async function hbarOf(id: AccountId | string) {
  if (mirrorBase) {
    await waitMirror(lastTxId);
    const r = await mirror<{ balance: { balance: number }; deleted: boolean }>(`/api/v1/accounts/${id}`);
    if (!r.body) throw new Error(`mirror: no account ${id} (HTTP ${r.status})`);
    return r.body.balance.balance;
  }
  return (await new AccountBalanceQuery().setAccountId(id).execute(client)).hbars.toTinybars().toNumber();
}

// Token balance. Local: the HTS ERC-20 facade (no mirror node there). Testnet/mainnet: the mirror node (free),
// after waiting for it to ingest our latest transaction so the number is current.
export async function tokenOf(token: TokenId, id: AccountId) {
  if (mirrorBase) {
    await waitMirror(lastTxId);
    const r = await mirror<{ tokens: { token_id: string; balance: number }[] }>(`/api/v1/accounts/${id}/tokens?token.id=${token}`);
    return r.body?.tokens?.[0]?.balance ?? 0;
  }
  const r = await new ContractCallQuery().setContractId(ContractId.fromString(token.toString())).setGas(100_000)
    .setFunction("balanceOf", new ContractFunctionParameters().addAddress(id.toSolidityAddress()))
    .setQueryPayment(new Hbar(1)).execute(client);
  return r.getUint256(0).toNumber();
}
