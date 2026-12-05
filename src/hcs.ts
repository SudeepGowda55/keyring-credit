// Audit trail: every agent owns one HCS topic (submit key = its own key), so each message is attributable to one agent.
import { appendFileSync, mkdirSync } from "node:fs";
import { TopicCreateTransaction, TopicId, TopicMessageSubmitTransaction, TransactionId } from "@hashgraph/sdk";
import { exec, Party } from "./hedera.ts";

const MAX_BYTES = 1000; // stay inside one 1024-byte HCS chunk
// RUN_DIR lets the oracle processes the e2e starts write into the same run folder (and, locally, the same audit file)
export const runDir = process.env.RUN_DIR ?? `runs/${new Date().toISOString().replace(/[:.]/g, "-")}`;
mkdirSync(runDir, { recursive: true });
export const auditFile = `${runDir}/hcs.jsonl`; // local copy; there is no mirror node locally to read topics back

export async function createTopic(owner: Party, memo: string) {
  const r = await exec(`create topic "${memo}"`, new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(owner.key.publicKey)
    .setTransactionId(TransactionId.generate(owner.id)), [owner.key]); // no admin key: nobody can delete the trail
  if (!r.ok) throw new Error(`topic creation failed: ${r.status}`);
  return r.receipt!.topicId!;
}

// Shrink the longest string until the message fits one chunk.
function fit(msg: Record<string, unknown>) {
  let s = JSON.stringify(msg);
  while (Buffer.byteLength(s) > MAX_BYTES) {
    const [k, v] = Object.entries(msg).filter(([, v]) => typeof v === "string").sort((a, b) => String(b[1]).length - String(a[1]).length)[0] ?? [];
    if (!k || String(v).length < 2) throw new Error("HCS message too large even after trimming text");
    msg = { ...msg, [k]: String(v).slice(0, Math.max(0, String(v).length - (Buffer.byteLength(s) - MAX_BYTES) - 2)) + "…" };
    s = JSON.stringify(msg);
  }
  return s;
}

export async function publish(topic: TopicId, owner: Party, msg: Record<string, unknown>) {
  const body = fit(msg);
  const r = await exec(`HCS ${topic} <- ${msg.type}`, new TopicMessageSubmitTransaction().setTopicId(topic).setMessage(body)
    .setTransactionId(TransactionId.generate(owner.id)), [owner.key]);
  const seq = r.receipt?.topicSequenceNumber?.toString();
  const runningHash = r.receipt?.topicRunningHash ? Buffer.from(r.receipt.topicRunningHash).toString("hex") : undefined;
  appendFileSync(auditFile, JSON.stringify({ topic: topic.toString(), seq, runningHash, status: r.status, message: JSON.parse(body) }) + "\n");
  if (!r.ok) throw new Error(`audit message not recorded (${r.status}); refusing to continue without the trail`);
  return { seq };
}
