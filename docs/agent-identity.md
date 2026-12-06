# Agent identity: ERC-8004, ENSIP-25 and HCS-14

Moved here from the README (detail). [how-it-works.md](how-it-works.md#what-each-agents-name-publishes-ens-standards) keeps a summary.

## Agent identity: ERC-8004 on Hedera, attested by ENS (ENSIP-25)

Each agent (testnet) **registers itself** in the ERC-8004 IdentityRegistry v2.0.0 that is deployed on Hedera testnet
(`0x8004A818BFB912233c491871b3d84c89A494BD9e`, contract `0.0.7919997`): a `ContractExecuteTransaction` signed by the
agent's own Hedera key, so the agent token is owned by the agent's own account. Its `agentURI` is an ERC-8004
registration file (`data:` URI) whose `ENS` service is the agent's ENS name, plus its HCS-11 profile and web page.
The ENS name carries `erc8004.agentId` and the ENSIP-25 key, with the registry written as an ERC-7930 address for chain
296 (`0x00010000020128148004a818…`; the encoder is unit-tested against the ENSIP-25 example). `verifyErc8004`
(`src/erc8004.ts`) walks registry → `ownerOf` = the ENS-named account's EVM address → registration file names this ENS
name and this registry entry; the ENSIP-25 record must exist or the directory does not resolve. The lender agent and the
borrower's guardian both run it. `scripts/identity-smoke.ts` also shows the same agent claimed by another ENS name, or by
another account, is refused.

## Agent identity: HCS-14, linked both ways with ENS

Each agent gets a Hedera-native **HCS-14 universal agent ID**:

- `hcs14.uaid` on the agent's ENS name, e.g.
  `uaid:aid:<base58 SHA-384>;uid=0;registry=self;proto=keyring-credit;nativeId=hedera:testnet:0.0.x;domain=oracle-a.<parent>`
  (the AID hash is computed exactly as the HOL reference SDK does, `src/hcs14.ts`, unit-tested).
- The agent's Hedera account memo is `hcs-11:hcs://1/<topic>`: an **HCS-11 profile** stored as an **HCS-1 file** (zstd,
  base64, SHA-256 in the topic memo) on a topic whose only submit key is the agent's own key and which has no admin key.
  The profile carries the same UAID and `properties.ens = <the ENS name>`. The agent signs the topic, the chunks and the memo.
- `verifyIdentity` (`src/identity.ts`) walks the loop from ENS: parse the UAID, recompute its hash, check that `nativeId` is
  the account ENS publishes and `domain` is the ENS name, read the account memo, check the profile topic is an agent-keyed
  HCS-1 file, reassemble and hash-check the profile, and require that it points back to the same UAID and ENS name. The
  lender agent runs it before keying an escrow and the borrower's guardian runs it again before signing.
- In the run, one oracle's account memo is pointed at the lender's profile: the guardian refuses ("identity link broken")
  and nothing moves; restored, the loan opens. The site's live panel runs the same check in the browser.
- On Hedera testnet (`scripts/identity-smoke.ts`, 5 Dec 10:01 UTC, `evidence/testnet-run-2026-12-05-prefix/identity-testnet.txt`): a profile published this way is read
  back through the mirror node and hash-checked, the same UAID claimed by another ENS name is refused, and the Kiloscribe
  CDN that the HOL standards SDK uses to read HCS-11 profiles returns the same profile JSON
  ([profile topic 0.0.11743544](https://hashscan.io/testnet/topic/0.0.11743544)).
