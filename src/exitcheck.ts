// Who must have signed the safety exit before a borrower lets money move. Pure, so it is unit-tested without a network.
// The exit only runs at expiry if, by then, it carries enough signatures to satisfy the escrow's 2-of-3 key. The borrower's own
// key is not on it (the borrower never signs the exit), so the lender agent AND a committee threshold must already have signed:
// otherwise the "safety exit" would sit there unsigned and fail at expiry, and the collateral would stay locked.
import { PublicKey } from "@hashgraph/sdk";

type Dir = { lender: { name: string; publicKey: string }; committee: { threshold: number; members: { name: string; publicKey: string }[] } };
const raw = (der: string) => PublicKey.fromString(der).toStringRaw();

/** `signers` = raw public keys that have signed the schedule (ScheduleInfo.signers, or the mirror node's signatures). */
export function exitSignatureProblems(signers: string[], dir: Dir) {
  const have = new Set(signers.map((k) => k.toLowerCase()));
  const problems: string[] = [];
  if (!have.has(raw(dir.lender.publicKey))) problems.push(`exit is not signed by ${dir.lender.name}`);
  const oracles = dir.committee.members.filter((m) => have.has(raw(m.publicKey)));
  if (oracles.length < dir.committee.threshold)
    problems.push(`exit is signed by ${oracles.length} of the committee (${oracles.map((m) => m.name.split(".")[0]).join(", ") || "none"}), needs ${dir.committee.threshold}`);
  return problems;
}
