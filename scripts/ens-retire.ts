// Clears the ENS records of an agent that has left the directory (a pruned oracle whose Hedera account the sweep
// deleted), so its name no longer points at a dead account, key or HCS-14 identity.
// Refuses the lender, the liquidator and every current committee member. ENS_PK (the parent's owner) from the environment.
//   npx tsx scripts/ens-retire.ts oracle-b [keyring-credit.eth]
import { EnsAdmin, KEY, UNIVERSAL_RESOLVER } from "../src/ens.ts";

const [label, parent = process.env.ENS_PARENT ?? "keyring-credit.eth"] = process.argv.slice(2);
if (!label) throw new Error("usage: ens-retire.ts <label> [parent]");
const pk = process.env.ENS_PK as `0x${string}` | undefined;
if (!pk) throw new Error("ENS_PK is not set");
const admin = new EnsAdmin(pk, parent);
if (!(await admin.ownsParent())) throw new Error(`${admin.me.address} does not own ${parent}`);

const text = (name: string, key: string) => admin.pub.getEnsText({ name, key, universalResolverAddress: UNIVERSAL_RESOLVER });
const members = ((await text(`committee.${parent}`, KEY.members)) ?? "").split(",").map((s) => s.trim());
if (["lender", "liquidator", ...members].includes(label)) throw new Error(`${label} is still in the directory (committee: ${members.join(", ")})`);

const name = `${label}.${parent}`;
const resolver = await admin.resolver("agents");
const onName = await admin.pub.getEnsResolver({ name, universalResolverAddress: UNIVERSAL_RESOLVER });
if (onName.toLowerCase() !== resolver.toLowerCase()) throw new Error(`${name} uses resolver ${onName}, not the agents resolver ${resolver}`);

const keys = [KEY.network, KEY.account, KEY.publicKey, KEY.topic, KEY.uaid, KEY.context, KEY.web];
const before = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await text(name, k)])));
if (Object.values(before).every((v) => !v)) { console.log(`${name}: no records left, nothing to do`); process.exit(0); }
console.log(`${name} before: ${JSON.stringify(before)}`);
const { hash } = await admin.setTexts(resolver, name, Object.fromEntries(keys.map((k) => [k, ""])));
console.log(`records cleared for ${name}: https://sepolia.etherscan.io/tx/${hash}`);
const after = await Promise.all(keys.map((k) => text(name, k)));
if (after.some(Boolean)) throw new Error(`${name} still has records: ${JSON.stringify(after)}`);
console.log(`${name}: every agent record now reads empty`);
