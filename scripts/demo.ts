// `npm run demo`: a guided first run. One real loan on Hedera testnet, end to end, with ENS on Sepolia as the agent directory:
// agents get HCS-14 identities and ENS names, the lender agent prices the loan from live market data, the borrower's guardian
// checks the escrow against ENS, the loan opens atomically, the committee watches the live market, the borrower repays the
// lender directly and the safety exit returns the collateral with no agent online. Everything is swept back at the end.
// Reads .env; asks for anything missing (keys are typed hidden and kept in memory only, never written).
import "dotenv/config";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { createPublicClient, formatEther, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { PrivateKey } from "@hashgraph/sdk";

const MIRROR = "https://testnet.mirrornode.hedera.com";
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`, dim = (s: string) => `\x1b[2m${s}\x1b[0m`, red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
async function ask(q: string, hidden = false) {
  if (!hidden) return (await rl.question(q)).trim();
  const out = rl as any, write = out._writeToOutput;
  out._writeToOutput = (s: string) => write.call(out, s.startsWith(q) ? q : s.replace(/[^\r\n]/g, "*"));
  const a = (await rl.question(q)).trim();
  out._writeToOutput = write;
  return a;
}
const fail = (msg: string) => { console.log(red(`\n${msg}`)); rl.close(); process.exit(1); };

console.log(bold("\nKeyring Credit: one real loan on Hedera testnet, agents named in ENS (Sepolia)\n"));

// 1. Hedera testnet operator
let id = process.env.TESTNET_OPERATOR_ID || process.env.HEDERA_OPERATOR_ID || process.env.OPERATOR_ID || "";
let key = process.env.OPERATOR_KEY || process.env.HEDERA_OPERATOR_KEY || "";
if (!id) id = await ask("Hedera testnet account id (0.0.x, from portal.hedera.com): ");
if (!key) key = await ask("Its ECDSA private key (hex, hidden): ", true);
let pub: string;
try { pub = PrivateKey.fromStringECDSA(key).publicKey.toStringRaw(); } catch { fail("That is not an ECDSA private key."); }
const acct = await fetch(`${MIRROR}/api/v1/accounts/${id}`).then((r) => (r.ok ? r.json() : null)) as any;
if (!acct) fail(`Account ${id} is not on testnet.`);
if (acct.key?.key && !pub!.endsWith(acct.key.key.slice(-64))) fail(`That key does not control ${id}.`);
const hbar = acct.balance.balance / 1e8;
console.log(`  Hedera  ${id}: ${bold(hbar.toFixed(2) + " HBAR")}  ${dim(`https://hashscan.io/testnet/account/${id}`)}`);

// 2. ENS owner on Sepolia (registers or reuses the parent name and publishes the agent directory)
let ensPk = process.env.ENS_PK || "";
if (!ensPk) ensPk = await ask("Sepolia private key that owns (or will register) the ENS parent (0x..., hidden): ", true);
if (!/^0x[0-9a-fA-F]{64}$/.test(ensPk)) fail("ENS_PK must be a 0x-prefixed 32-byte hex key.");
const ensAddr = privateKeyToAccount(ensPk as `0x${string}`).address;
const rpc = process.env.ENS_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const eth = Number(formatEther(await createPublicClient({ chain: sepolia, transport: http(rpc) }).getBalance({ address: ensAddr })));
console.log(`  Sepolia ${ensAddr}: ${bold(eth.toFixed(4) + " ETH")}  ${dim(`https://sepolia.etherscan.io/address/${ensAddr}`)}`);
// never .env's ENS_PARENT: that is the recorded full-story directory, and a demo would overwrite it with a one-loan cast
let parent = process.env.DEMO_ENS_PARENT || "";
if (!parent) parent = (await ask(`ENS parent name for this demo (enter for a fresh one): `)) || `kc${Date.now().toString(36)}.eth`;
console.log(`  ENS parent: ${bold(parent)}  ${dim(`https://sepolia.app.ens.domains/${parent}`)}`);

// 3. Model
const llm: Record<string, string> = {};
if (process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY) console.log(`  Model: ${process.env.OPENAI_API_KEY ? "OpenAI gpt-5.4" : "Groq openai/gpt-oss-120b"}`);
else {
  const k = await ask("OpenAI API key for the agents (hidden; or GROQ:<key> for Groq): ", true);
  if (k.startsWith("GROQ:")) llm.GROQ_API_KEY = k.slice(5); else llm.OPENAI_API_KEY = k;
}

// 4. Budget: the smallest real loan; the e2e preflight re-checks and refuses to start a run it cannot finish
const sizes = { COLLATERAL_HBAR: "5", LOAN_USDC: "0.1", LENDERS: "1", SEED_HBAR: "3", LENDER_AGENT_HBAR: "5", ORACLE_HBAR: "1.5", KEEPER_FLOAT: "0" };
console.log(`\n  One loan: ${sizes.COLLATERAL_HBAR} HBAR collateral (yours, returned by the safety exit), ${sizes.LOAN_USDC} test USDC, one lender.`);
console.log(`  Needs about 55 HBAR up front (the test-USDC token alone costs ~22 HBAR in fees); leftovers are swept back. ~0.01 Sepolia ETH.`);
if (hbar < 55) fail(`Top up ${id} to at least 55 HBAR at https://portal.hedera.com/faucet and run again.`);
if (eth < 0.01) fail(`Top up ${ensAddr} with ~0.02 Sepolia ETH and run again.`);
if (!/^y/i.test(await ask("\nRun it now? [y/N] "))) fail("Nothing was spent.");
rl.close();

const env = { ...process.env, ...sizes, ...llm, NETWORK: "testnet", HEDERA_NETWORK: "testnet", STORY: "lite", TESTNET_OPERATOR_ID: id, OPERATOR_KEY: key,
  ENS_PK: ensPk, ENS_PARENT: parent, ENS_RPC: rpc, PRICE_SOURCE: "coingecko" };
const child = spawn(process.execPath, ["--import", "tsx", "scripts/e2e.ts"], { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 1));
