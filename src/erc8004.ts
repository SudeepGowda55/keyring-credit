// ERC-8004 agent identity on Hedera testnet, linked both ways with ENS (ENSIP-25).
//   Registry: the ERC-8004 IdentityRegistry v2.0.0 at 0x8004A818BFB912233c491871b3d84c89A494BD9e (same address on Sepolia
//   and Hedera testnet, contract 0.0.7919997 there). Each agent registers ITSELF with a ContractExecuteTransaction signed by its
//   own Hedera key, so the ERC-721 agent token is owned by the agent's own account.
//   agentURI: a data: URI holding the ERC-8004 registration file, whose "ENS" service names the agent's ENS name.
//   ENS side: "erc8004.agentId" plus the ENSIP-25 key agent-registration[<ERC-7930 registry>][<agentId>] = "1".
// verifyErc8004() walks registry -> owner -> registration file -> ENS name, and the guardian refuses to sign if it breaks.
import { ContractExecuteTransaction, ContractId, TransactionId, TransactionRecordQuery } from "@hashgraph/sdk";
import { decodeFunctionResult, encodeFunctionData, type Hex } from "viem";
import { client, exec, mirror, waitMirror, type Party } from "./hedera.ts";

import { AGENT_REGISTRY, REGISTRATION_TYPE, REGISTRY, REGISTRY_CONTRACT } from "./erc7930.ts";
import { a2aUrl } from "./ensRecords.ts";
export * from "./erc7930.ts";

const abi = [
  { type: "function", name: "register", stateMutability: "nonpayable", inputs: [], outputs: [{ type: "uint256", name: "agentId" }] },
  { type: "function", name: "setAgentURI", stateMutability: "nonpayable", inputs: [{ type: "uint256", name: "agentId" }, { type: "string", name: "newURI" }], outputs: [] },
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ type: "uint256", name: "tokenId" }], outputs: [{ type: "address" }] },
  { type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ type: "uint256", name: "tokenId" }], outputs: [{ type: "string" }] },
] as const;

export function registrationFile(o: { agentId: string; ensName: string; description: string; profileTopic: string; web: string; a2a?: string }) {
  // the static A2A agent card the agent's ENS name also points at (agent-endpoint[a2a]); derived from the site the web link is on
  const a2a = o.a2a ?? (/^https:\/\//.test(o.web) ? a2aUrl(new URL(o.web).origin, o.ensName.split(".")[0]) : undefined);
  return { type: REGISTRATION_TYPE, name: o.ensName, description: o.description,
    services: [{ name: "ENS", endpoint: o.ensName, version: "v1" }, { name: "HCS-11", endpoint: `hcs://1/${o.profileTopic}` }, { name: "web", endpoint: o.web },
      ...(a2a ? [{ name: "A2A", endpoint: a2a, version: "1.0" }] : [])],
    registrations: [{ agentId: Number(o.agentId), agentRegistry: AGENT_REGISTRY }], active: true, x402Support: false };
}
const dataUri = (j: unknown) => `data:application/json;base64,${Buffer.from(JSON.stringify(j)).toString("base64")}`;

// eth_call / gas estimate through the mirror node (free)
async function call(data: Hex, from?: string, estimate = false, tries = 5): Promise<Hex> {
  const r = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/call`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: REGISTRY, data, estimate, ...(from ? { from } : {}), gas: 15_000_000 }) });
  const j = (await r.json()) as any;
  // shortcut: retry a 5xx (testnet mirror answered FAIL_INVALID right after a register on 6 Dec) 5 times, 5 s apart; back off properly if it recurs
  if (r.status >= 500 && tries > 1) { await new Promise((ok) => setTimeout(ok, 5000)); return call(data, from, estimate, tries - 1); }
  if (!r.ok) throw new Error(`mirror contracts/call ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j.result as Hex;
}
const evmOf = async (account: string) => ((await mirror<any>(`/api/v1/accounts/${account}`)).body?.evm_address ?? "").toLowerCase();

async function run(agent: Party, label: string, data: Hex, gas: number) {
  const r = await exec(label, new ContractExecuteTransaction().setContractId(ContractId.fromString(REGISTRY_CONTRACT)).setGas(gas)
    .setFunctionParameters(Buffer.from(data.slice(2), "hex")).setTransactionId(TransactionId.generate(agent.id)), [agent.key]);
  if (!r.ok) throw new Error(`${label} failed: ${r.status}`);
  return r;
}

/** The agent registers itself, then points its agentURI at its registration file (which needs the agentId, hence two calls). */
export async function registerAgent(agent: Party, o: { ensName: string; description: string; profileTopic: string; web: string }) {
  const reg = await run(agent, `ERC-8004 register ${o.ensName} (signed by the agent)`, encodeFunctionData({ abi, functionName: "register", args: [] }), 160_000);
  const rec = await new TransactionRecordQuery().setTransactionId(reg.txId!).execute(client);
  const agentId = rec.contractFunctionResult!.getUint256(0).toString();
  const uri = dataUri(registrationFile({ ...o, agentId }));
  const setData = encodeFunctionData({ abi, functionName: "setAgentURI", args: [BigInt(agentId), uri] });
  await waitMirror(reg.txId!); // the estimate runs on the mirror node, which must already know the new token
  const from = await evmOf(agent.id.toString());
  const est = Number(BigInt(await call(setData, from, true)));
  const set = await run(agent, `  ERC-8004 agent ${agentId} agentURI = registration file naming ${o.ensName}`, setData, Math.ceil(est * 1.15));
  return { agentId, registerTx: reg.txId!, uriTx: set.txId! };
}

/** Registry -> owner is the ENS-named Hedera account -> registration file names this ENS name and this registry entry. */
export async function verifyErc8004(c: { name: string; account: string; erc8004?: string }) {
  const bad = (why: string) => [`ERC-8004 link broken for ${c.name}: ${why}`];
  if (!c.erc8004) return bad("no erc8004.agentId record");
  const id = BigInt(c.erc8004);
  let owner: string, uri: string;
  try {
    owner = (decodeFunctionResult({ abi, functionName: "ownerOf", data: await call(encodeFunctionData({ abi, functionName: "ownerOf", args: [id] })) }) as string).toLowerCase();
    // the mirror node's contract state can trail a just-confirmed setAgentURI by a few seconds
    for (let i = 0; ; i++) {
      uri = decodeFunctionResult({ abi, functionName: "tokenURI", data: await call(encodeFunctionData({ abi, functionName: "tokenURI", args: [id] })) }) as string;
      if (uri || i >= 5) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  } catch (e: any) { return bad(`agent ${id} cannot be read from the registry (${e.message.slice(0, 80)})`); }
  const mine = await evmOf(c.account);
  if (!mine || owner !== mine) return bad(`agent ${id} is owned by ${owner}, not by ${c.account} (${mine})`);
  let f: any;
  try { f = JSON.parse(Buffer.from(uri.replace(/^data:application\/json;base64,/, ""), "base64").toString("utf8")); } catch { return bad(`agent ${id} agentURI is not a registration file`); }
  if (f.type !== REGISTRATION_TYPE) return bad(`agent ${id} file type is ${f.type}`);
  if (!f.services?.some((s: any) => s.name === "ENS" && s.endpoint === c.name)) return bad(`agent ${id} file does not name ${c.name}`);
  if (!f.registrations?.some((r: any) => String(r.agentId) === String(id) && r.agentRegistry === AGENT_REGISTRY)) return bad(`agent ${id} file does not list this registry entry`);
  return [];
}
