// ERC-8004 registry constants and the ERC-7930 / ENSIP-25 key encoding (pure, so it is unit-tested without a network).
export const REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
export const REGISTRY_CONTRACT = "0.0.7919997"; // the registry proxy on Hedera testnet (mirror node /api/v1/contracts/<REGISTRY>)
export const CHAIN_ID = 296; // Hedera testnet
export const AGENT_REGISTRY = `eip155:${CHAIN_ID}:${REGISTRY}`;
export const REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";

/** ERC-7930 interoperable address for an EVM contract: version 0x0001, chain type eip155 (0x0000), chain reference, address. */
export function erc7930(chainId: number, address: string) {
  let ref = chainId.toString(16);
  if (ref.length % 2) ref = "0" + ref;
  const len = (n: number) => n.toString(16).padStart(2, "0");
  return `0x00010000${len(ref.length / 2)}${ref}14${address.slice(2).toLowerCase()}`;
}
/** ENSIP-25 text record key on the agent's ENS name that attests this registry entry. */
export const ensip25Key = (agentId: string | number, chainId = CHAIN_ID, registry = REGISTRY) => `agent-registration[${erc7930(chainId, registry)}][${agentId}]`;

