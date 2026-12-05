// Claims the parent names on Sepolia (idempotent): ENS_PK from the environment, names as arguments.
import { EnsAdmin, ensRpc } from "../src/ens.ts";
for (const parent of process.argv.slice(2)) {
  const admin = new EnsAdmin(process.env.ENS_PK as `0x${string}`, parent, ensRpc());
  if (await admin.ownsParent()) { console.log(`${parent}: already ours`); continue; }
  const resolver = await admin.resolver("agents");
  await admin.registerParent(resolver);
  const sub = await admin.subregistry();
  console.log(`${parent}: registered to ${admin.me.address}, agents resolver ${resolver}, subregistry ${sub}`);
}
