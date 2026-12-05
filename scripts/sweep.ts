// Recover funds from a run that stopped early: `npm run sweep -- runs/<ts> [--teardown]`.
// --teardown also deletes the ENS-named agents (do it only when the directory is about to be republished).
import { readFileSync } from "node:fs";
import { TokenId } from "@hashgraph/sdk";
import { client, usdcFromEnv } from "../src/hedera.ts";
import { Registry, sweep } from "../src/sweep.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: npm run sweep -- runs/<ts> [--teardown]");
const reg = new Registry(`${dir}/accounts.json`);
if (process.argv.includes("--teardown")) reg.list.forEach((e) => (e.keep = false));
const tokenLine = (() => { try { return readFileSync(`${dir}/token.txt`, "utf8").trim(); } catch { return ""; } })();
await sweep(reg.list, tokenLine ? TokenId.fromString(tokenLine) : usdcFromEnv());
client.close();
