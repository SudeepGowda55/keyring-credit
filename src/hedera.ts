// Network switch (local | testnet | mainnet), the operator client, and small transaction helpers.
import "dotenv/config";
import { Client, PrivateKey, AccountId, AccountCreateTransaction, AccountBalanceQuery, ContractCallQuery, ContractFunctionParameters,
  ContractId, Hbar, PrecheckStatusError, Transaction, TransactionReceipt, TokenId } from "@hashgraph/sdk";

export type Party = { id: AccountId; key: PrivateKey };
export const network = (process.env.HEDERA_NETWORK ?? "local") as "local" | "testnet" | "mainnet";
if (!["local", "testnet", "mainnet"].includes(network)) throw new Error(`HEDERA_NETWORK must be local|testnet|mainnet, got ${network}`);

const mirror = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet.mirrornode.hedera.com" };
async function operatorFromEvm(net: "testnet" | "mainnet", evm: string) {
  const r = await fetch(`${mirror[net]}/api/v1/accounts/${evm}`);
  if (!r.ok) throw new Error(`no ${net} account for ${evm} yet (fund it first): HTTP ${r.status}`);
  return ((await r.json()) as { account: string }).account;
}
function need(name: string) {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

export const client = network === "local"
  ? Client.forNetwork({ [process.env.LOCAL_NODE ?? "127.0.0.1:50211"]: "0.0.3" })
      .setOperator(need("LOCAL_OPERATOR_ID"), PrivateKey.fromStringDer(need("LOCAL_OPERATOR_KEY")))
  : Client.forName(network).setOperator(
      process.env[`${network.toUpperCase()}_OPERATOR_ID`] || (await operatorFromEvm(network, need("OPERATOR_EVM"))),
      PrivateKey.fromStringECDSA(need("OPERATOR_KEY")));
export const operatorId = client.operatorAccountId!;

// USDC: the real token on testnet/mainnet comes from env (no guessed ids); on local the e2e creates a test token.
export const usdcFromEnv = () => (process.env.USDC_TOKEN_ID ? TokenId.fromString(process.env.USDC_TOKEN_ID) : null);

export const link = (txId: string) => (network === "local" ? `local:${txId}` : `https://hashscan.io/${network}/transaction/${txId}`);
export const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

export type Result = { ok: boolean; status: string; txId?: string; receipt?: TransactionReceipt };
// Freeze, sign with every given key, execute; return the status instead of throwing so callers can assert on failures.
export async function exec(label: string, tx: Transaction, signers: PrivateKey[] = []): Promise<Result> {
  try {
    if (!tx.isFrozen()) tx.freezeWith(client);
    for (const k of signers) await tx.sign(k);
    const resp = await tx.execute(client);
    const receipt = await resp.getReceipt(client);
    log(`${label}: ${receipt.status} (${link(resp.transactionId.toString())})`);
    return { ok: true, status: receipt.status.toString(), txId: resp.transactionId.toString(), receipt };
  } catch (e: any) {
    const status = e.status?.toString() ?? e.message;
    log(`${label}: ${e instanceof PrecheckStatusError ? "PRECHECK " : ""}${status}`);
    return { ok: false, status, txId: e.transactionId?.toString() };
  }
}

export async function newAccount(label: string, hbar: number, key: PrivateKey = PrivateKey.generateECDSA()): Promise<Party> {
  const r = await exec(`create ${label}`, new AccountCreateTransaction().setKeyWithoutAlias(key.publicKey).setInitialBalance(new Hbar(hbar)));
  if (!r.ok) throw new Error(`could not create ${label}: ${r.status}`);
  return { id: r.receipt!.accountId!, key };
}

export async function hbarOf(id: AccountId) {
  return (await new AccountBalanceQuery().setAccountId(id).execute(client)).hbars.toTinybars().toNumber();
}

// Token balance through the HTS ERC-20 facade, so no mirror node is needed.
export async function tokenOf(token: TokenId, id: AccountId) {
  const r = await new ContractCallQuery().setContractId(ContractId.fromString(token.toString())).setGas(100_000)
    .setFunction("balanceOf", new ContractFunctionParameters().addAddress(id.toSolidityAddress()))
    .setQueryPayment(new Hbar(1)).execute(client);
  return r.getUint256(0).toNumber();
}

