import { test } from "node:test";
import assert from "node:assert/strict";
import { PrivateKey } from "@hashgraph/sdk";
import { exitSignatureProblems } from "../src/exitcheck.ts";

const k = () => PrivateKey.generateECDSA().publicKey;
const lender = k(), a = k(), b = k(), c = k();
const dir = { lender: { name: "lender.kc.eth", publicKey: lender.toStringDer() },
  committee: { threshold: 2, members: [a, b, c].map((p, i) => ({ name: `oracle-${"abc"[i]}.kc.eth`, publicKey: p.toStringDer() })) } };
const raw = (...ps: typeof lender[]) => ps.map((p) => p.toStringRaw());

test("an exit signed by the lender agent and a committee threshold passes", () => {
  assert.deepEqual(exitSignatureProblems(raw(lender, a, c), dir), []);
  assert.deepEqual(exitSignatureProblems(raw(lender, a, b, c), dir), []);
});

test("an exit missing the lender agent or short of the committee threshold is refused", () => {
  assert.match(exitSignatureProblems(raw(a, b), dir).join(), /not signed by lender\.kc\.eth/);
  assert.match(exitSignatureProblems(raw(lender, b), dir).join(), /signed by 1 of the committee \(oracle-b\), needs 2/);
  assert.match(exitSignatureProblems([], dir).join(), /needs 2/);
});

test("signatures from keys outside the ENS directory do not count", () => {
  assert.match(exitSignatureProblems(raw(lender, a, k()), dir).join(), /signed by 1 of the committee/);
});
