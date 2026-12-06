// x402 client (protocol v2, HTTP transport, Hedera "exact" scheme, cryptoTransfer method): an agent pays for an HTTP resource
// from its OWN Hedera account. Flow: GET -> 402 with a base64 PAYMENT-REQUIRED header -> pick the Hedera testnet HBAR offer ->
// build a TransferTransaction (payer -amount, payTo +amount) whose transaction id belongs to the facilitator's fee payer ->
// sign it with the payer's key ONLY (partially signed; never executed here) -> retry with a base64 PAYMENT-SIGNATURE header ->
// the server has the facilitator verify, then settle (the facilitator co-signs as fee payer and submits) -> 200 with a base64
// PAYMENT-RESPONSE header carrying the settled transaction id.
// Spec: github.com/x402-foundation/x402 specs/schemes/exact/scheme_exact_hedera.md and specs/transports-v2/http.md.
// Built by hand on @hashgraph/sdk (no @x402/* packages); the wire format is the spec's.
import { AccountId, Client, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hashgraph/sdk";

export type PaymentRequirements = { scheme: string; network: string; amount: string; asset: string; payTo: string;
  maxTimeoutSeconds: number; extra?: Record<string, unknown> };
export type PaymentRequired = { x402Version: number; error?: string; resource: { url: string; description?: string; mimeType?: string };
  accepts: PaymentRequirements[] };
export type SettlementResponse = { success: boolean; transaction?: string; transactionId?: string; network?: string; payer?: string; errorReason?: string };
export type Paid = { txId: string; amountTinybar: number; payTo: string; payer: string; feePayer: string; network: string };

export const X402_NETWORK = "hedera:testnet";
export const HBAR_ASSET = "0.0.0";
/** Spending guardrail: the most this client signs for ONE read, whatever the server asks (0.01 HBAR). MARKET_X402_MAX_TINYBAR overrides. */
export const DEFAULT_MAX_TINYBAR = 1_000_000;

const b64json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64json = <T>(s: string): T => JSON.parse(Buffer.from(s, "base64").toString("utf8")) as T;

/** The offer this client will sign: Hedera testnet, native HBAR, the exact scheme's default method, at most `maxTinybar`. */
export function pickOffer(req: PaymentRequired, maxTinybar = DEFAULT_MAX_TINYBAR): PaymentRequirements {
  if (req.x402Version !== 2) throw new Error(`x402: server speaks version ${req.x402Version}, this client speaks 2`);
  const ok = req.accepts.filter((a) => a.scheme === "exact" && a.network === X402_NETWORK && a.asset === HBAR_ASSET
    && typeof a.extra?.feePayer === "string" && (a.extra?.assetTransferMethod ?? "cryptoTransfer") === "cryptoTransfer");
  if (!ok.length) throw new Error(`x402: no exact/${X402_NETWORK}/HBAR offer among ${req.accepts.map((a) => `${a.scheme}/${a.network}/${a.asset}`).join(", ") || "none"}`);
  const offer = ok.reduce((a, b) => (BigInt(a.amount) <= BigInt(b.amount) ? a : b));
  const amt = BigInt(offer.amount);
  if (amt <= 0n || amt > BigInt(maxTinybar)) throw new Error(`x402: price ${offer.amount} tinybars is outside this agent's cap of ${maxTinybar}`);
  return offer;
}

/** The partially signed transfer, base64: the payer signs, the fee payer (facilitator) signs and submits later. */
export async function signPayment(offer: PaymentRequirements, payerId: string | AccountId, key: PrivateKey): Promise<string> {
  const payer = AccountId.fromString(String(payerId)), payTo = AccountId.fromString(offer.payTo), feePayer = AccountId.fromString(String(offer.extra!.feePayer));
  if (payTo.toString() === payer.toString()) throw new Error("x402: payer is the payTo account");
  if (feePayer.toString() === payer.toString()) throw new Error("x402: payer is the facilitator's fee payer");
  const amount = Number(offer.amount);
  const tx = new TransferTransaction()
    .addHbarTransfer(payer, Hbar.fromTinybars(-amount))
    .addHbarTransfer(payTo, Hbar.fromTinybars(amount))
    .setTransactionId(TransactionId.generate(feePayer));
  const client = Client.forTestnet(); // no operator: used only to pick node account ids for freezing
  try {
    tx.freezeWith(client);
    const signed = await tx.sign(key);
    return Buffer.from(signed.toBytes()).toString("base64");
  } finally { client.close(); }
}

/** GET `url`, paying with x402 from `payer` if the server answers 402. Returns the paid response and the settled payment
 *  (null if the resource was free). Throws on any x402 problem; the caller decides whether to fall back. */
export async function paidFetch(url: string, payerAccountId: string | AccountId, payerKey: PrivateKey,
  o: { maxTinybar?: number; timeoutMs?: number } = {}): Promise<{ res: Response; paid: Paid | null }> {
  const payer = AccountId.fromString(String(payerAccountId));
  const timeoutMs = o.timeoutMs ?? 45_000, deadline = Date.now() + timeoutMs;
  const left = () => AbortSignal.timeout(Math.max(1000, deadline - Date.now()));
  const first = await fetch(url, { signal: left() });
  if (first.status !== 402) return { res: first, paid: null };
  const hdr = first.headers.get("payment-required");
  const required: PaymentRequired = hdr ? unb64json(hdr) : await first.json();
  const offer = pickOffer(required, o.maxTinybar ?? DEFAULT_MAX_TINYBAR);
  const transaction = await signPayment(offer, payer, payerKey);
  const payload = { x402Version: 2, resource: required.resource, accepted: offer, payload: { transaction } };
  const res = await fetch(url, { headers: { "PAYMENT-SIGNATURE": b64json(payload) }, signal: left() });
  const rh = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  const settled: SettlementResponse | null = rh ? unb64json(rh) : null;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`x402: paid request answered HTTP ${res.status}${settled?.errorReason ? ` (${settled.errorReason})` : ""}: ${body.slice(0, 300)}`);
  }
  const txId = settled?.transaction ?? settled?.transactionId;
  if (!settled?.success || !txId) throw new Error("x402: 200 without a successful PAYMENT-RESPONSE settlement");
  return { res, paid: { txId, amountTinybar: Number(offer.amount), payTo: offer.payTo, payer: payer.toString(),
    feePayer: String(offer.extra!.feePayer), network: offer.network } };
}

/** HashScan link for a Hedera transaction id like 0.0.9185802@1796524135.863783982. */
export const hashscanTx = (txId: string) => `https://hashscan.io/testnet/transaction/${txId}`;
