// ENS seam (later phase): each agent gets an ENS name whose text records point to its Hedera account and HCS topic,
// so anyone can find the agents and check their audit trails. Nothing is registered here; the parent name comes from env.
import { network } from "./hedera.ts";

export const ensName = (role: string) => (process.env.ENS_PARENT ? `${role}.${process.env.ENS_PARENT}` : null);

export const textRecords = (a: { role: string; account: string; topic: string; publicKey: string }) => ({
  description: `keyring-credit ${a.role} agent`,
  "hedera.network": network,
  "hedera.account": a.account,
  "hedera.topic": a.topic,
  "hedera.publicKey": a.publicKey,
});
