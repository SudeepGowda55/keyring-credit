import { test } from "node:test";
import assert from "node:assert/strict";
import { erc7930 } from "../src/erc7930.ts";

test("ERC-7930 encoding matches the ENSIP-25 mainnet example", () => {
  assert.equal(erc7930(1, "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"), "0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432");
});
test("ERC-7930 encodes Hedera testnet (296) and Sepolia with multi-byte chain references", () => {
  assert.equal(erc7930(296, "0x8004A818BFB912233c491871b3d84c89A494BD9e"), "0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e");
  assert.equal(erc7930(11155111, "0x8004A818BFB912233c491871b3d84c89A494BD9e"), "0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e");
});
