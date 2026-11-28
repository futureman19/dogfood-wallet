# Sovereignty S1 — local chain evidence core

Status: IN PROGRESS  
Owner: Codex / telegram2  
Controller: Kimi / telegram3  
Planned base: `e7bc5484e4f7a514b4806a1efa30b6c8a10a6a6e`  
Branch: `wt/sovereignty-s1-evidence`

## Decision

Adopt the useful LBSX patterns as an independent Dogfood TypeScript/Bun implementation. Do not fork or import Electron, React, its UI, mail/chat/trading, BIP39 import-only identity, BananaBlocks coupling, or provider-final spent/rejected behavior.

Reference reviewed: `captainsvbot/LBSX-Desktop-Wallet` commit `5aa3c63391d4d07aa15c3ed1cd757e7286df6e75`. S1 copies no source or fixtures from that repository. The design patterns adopted are strict parent-byte/output binding, explicit evidence state, persistent proofs, re-evaluation after chain changes, and fail-closed local storage.

## User story

An agent can preserve and re-verify the exact evidence behind a confirmed BSV parent output without trusting a mutable explorer response or loading its spending key. A later chain-view change cannot leave the output silently marked verified.

## Scope and honest claim

S1 proves **transaction inclusion and selected-output binding under the caller-supplied `ChainTracker`**. It does not yet supply Dogfood's independent block-header validator, prove current unspentness, select coins, authorize payment, or establish ownership. The supplied tracker remains the trust boundary until the separately reviewed header-chain slice lands.

## Functional requirements

### FR-001 — strict confirmed-parent evidence

Add `src/chain-evidence.ts` with a small typed API accepting an isolated Atomic BEEF V1 byte payload, expected lowercase txid, selected output index, and caller-supplied SDK `ChainTracker`.

- Bound encoded and decoded input before parsing; reject malformed base64/hex, trailing bytes, oversize input, invalid txids/indexes and unexpected versions with sanitized typed errors.
- Use `@bsv/sdk` only. Prefer `Beef.fromBinaryStrict` for untrusted bytes. Require `isAtomic(expectedTxid)`, raw subject transaction bytes, and a subject BUMP. Do not allow txid-only evidence.
- Recompute the subject txid from raw bytes and bind the selected output's actual satoshis and locking-script hex. Return canonical raw transaction and Atomic BEEF bytes plus block height, Merkle root and output metadata needed for durable rechecks.
- Require `verifyValid(false)` and `verify(chainTracker, false)`; separately bind the subject BUMP height/root to the returned record. Never convert provider absence, rejection text, or an orphan report into proof that an input is spent or safe to respend.
- Keep unconfirmed/self-created change outside the `verified` evidence class. S1 has no 0-conf spending feature.

### FR-002 — encrypted portable local records

Add `src/chain-evidence-store.ts` with an explicit absolute store root, an injected 32-byte test/runtime key, and an explicit nonempty wallet/chain namespace. No default-vault lookup or secret generation.

- Versioned AES-256-GCM envelope, fresh 12-byte IV, 16-byte tag, and AAD bound to format version, chain namespace, wallet namespace and txid. Wrong key/context and every ciphertext/metadata mutation fail closed.
- Store the canonical evidence bytes and all fields required to re-run FR-001 after restart. Plaintext files must not contain raw parent transactions or BEEF.
- Fixed conservative hard size caps, regular-file/symlink checks, private file/directory modes, serialized writes, private temporary files, file fsync and directory fsync where supported. Publication may expose a complete old or new revision, never partial JSON/ciphertext.
- Identical repeat writes are idempotent. Conflicting records for the same txid require successful re-verification and explicit revisioning; never silently replace evidence.
- Preserve orphaned evidence bytes and revision history rather than deleting them. Keep the format suitable for a later whole-vault encrypted export, but do not claim S1 is that export.

### FR-003 — reorg and context invalidation

A cached positive is never returned as currently verified without rechecking its canonical BUMP root/height through the current tracker.

- A root that is no longer canonical becomes `orphaned`, with its prior evidence retained.
- Tracker errors, context changes and malformed persisted state fail closed as `unavailable`/invalid, not `verified` and not `spent`.
- A later valid proof may establish a new verified revision. A failed candidate must not permanently blacklist the txid.
- If the tracker supports SDK verification-context tokens, bracket asynchronous rechecks so a changed context cannot publish a stale positive.

### FR-004 — no economic or network surface

Do not modify `src/cli.ts`, `src/mcp.ts`, `src/http.ts`, `src/send.ts`, payment guards, policy, vault key loading, package root exports or MCP inventories in S1. Do not add provider URLs, fetch calls, broadcasting, UTXO selection or spent-state transitions.

Add only the two production modules, their focused tests, fixtures under `testdata/` if needed, `docs/sovereignty-evidence.md`, and required `package.json`/package-inventory documentation entries. New production modules must be in `package.json.files`; no new public package subpath is required yet.

## Acceptance scenarios

1. Given valid confirmed Atomic BEEF and a tracker that accepts its BUMP root, verification returns the exact txid/output/value/script and survives an encrypted store/reload/recheck cycle.
2. Given wrong txid, txid-only subject, missing BUMP, wrong output index/value/script, noncanonical root, trailing bytes or oversized input, verification fails before any record is published.
3. Given a formerly valid root that is no longer canonical, a reload returns `orphaned`, never `verified`; original encrypted evidence remains available for forensics.
4. Given tracker timeout/error/context change, no positive is published or returned and no input is released or marked spent.
5. Given wrong encryption key/namespace or any envelope/ciphertext tamper, loading fails closed without emitting evidence bytes in errors.
6. Given process restart and identical retry, state is deterministic and no duplicate/conflicting record appears; simulated write failures expose only a complete prior/new revision.
7. Static/dynamic tripwires prove no default-vault discovery, key decryption, network, broadcast or economic adapter is reachable from the new modules.

## Execution gates

1. Confirm base and clean worktree: `git rev-parse HEAD` equals the controller-supplied base; `git status --short` is empty.
2. Write focused tests first and record their initial failure. Valid controls must actually verify; negative tests alone are insufficient.
3. Run `bun test src/chain-evidence.test.ts src/chain-evidence-store.test.ts` — all focused tests pass.
4. Run `bun run verify` — typecheck and full suite pass with zero failures.
5. Run `bun run verify:package` — package inventory and installed-tarball gates pass; no new CLI/MCP surface is claimed.
6. Run `git diff --check <base>..HEAD` and inspect the diff against the allowed file scope.

Commit locally only. Report exact commit, parent, files, red-to-green evidence, test totals, positive controls, negative/reorg/tamper cases and explicit non-claims. Stop on ambiguity rather than inventing provider or economic behavior.

## Later slices, not authorized by this plan

- Independent BSV header validation/persistence, difficulty transitions and cumulative-work/reorg selection.
- Replaceable provider adapters and shadow sync.
- Whole-vault versioned encrypted export/restore including policies, holds and evidence.
- OS-keystore vault protection and optional standards-based key import/export.
- CLI/MCP exposure and coin-selection integration after the underlying verification states are accepted.
