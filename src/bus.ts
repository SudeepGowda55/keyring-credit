// Reading agents' HCS topics: how the separate agent processes hear each other. Testnet/mainnet read the mirror node;
// locally (no mirror node) every process appends its messages to the shared run's audit file, which is read instead.
import { existsSync, readFileSync } from "node:fs";
import { mirror, mirrorBase } from "./hedera.ts";
import { auditFile } from "./hcs.ts";

export type Msg = { seq: number; at: string; body: any };

export async function readTopic(topic: string, afterSeq: number): Promise<Msg[]> {
  if (mirrorBase) {
    // the mirror node refuses "gt:0" (sequence numbers start at 1), so ask for gte:after+1; a refused query is an error, not silence
    const r = await mirror<any>(`/api/v1/topics/${topic}/messages?sequencenumber=gte:${afterSeq + 1}&order=asc&limit=100`);
    if (r.status !== 200 && r.status !== 404) throw new Error(`mirror topic ${topic} messages: HTTP ${r.status}`);
    return (r.body?.messages ?? []).map((m: any) => {
      let body: any = null;
      try { body = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { /* not ours */ }
      return { seq: Number(m.sequence_number), at: m.consensus_timestamp, body };
    }).filter((m: Msg) => m.body);
  }
  if (!existsSync(auditFile)) return [];
  return readFileSync(auditFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((x) => x.topic === topic && x.seq && Number(x.seq) > afterSeq && x.status === "SUCCESS")
    .map((x) => ({ seq: Number(x.seq), at: "", body: x.message }));
}

export async function lastSeq(topic: string) {
  if (mirrorBase) {
    const r = await mirror<any>(`/api/v1/topics/${topic}/messages?order=desc&limit=1`);
    return Number(r.body?.messages?.[0]?.sequence_number ?? 0);
  }
  const all = await readTopic(topic, 0);
  return all.at(-1)?.seq ?? 0;
}
