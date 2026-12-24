# BoxSV wallet core (`src/boxsv/core`)

G2 slice 3 of bsv-vault-box#42, built in the Dogfood Wallet repo. A pure TypeScript library: no CLI
command, no MCP tool, no UI. Nothing here broadcasts, funds, deploys or touches the network. The
runtime modules import `node:crypto`, `node:fs` and `@bsv/sdk` only; `scryptlib` is a devDependency
used by the tests alone.

The chain layer keeps that promise: `chain.ts` decides only from answers a caller-supplied reader
gives it, and the one module that talks to a node (`src/boxsv/woc.ts`, outside the core) is called by
nothing unless the desktop owner asks for it (see "Chain layer" below).

This is a build of G2, plus the first two modules of the derived-key scheme (owner decision D20,
one backup for everything): `derive.ts` and `wallet-container.ts`, below. Nothing here authorises a
build beyond that, funding, deployment or sale.

## What is built

| Module | What it does |
| --- | --- |
| `bytes.ts` | hex/utf8/sha256/hash160 helpers, minimal pushes, compact size, canonical JSON (sorted keys, no whitespace) |
| `lamport.ts` | Lamport-256 one-time keys: 256 ordered pairs of 32-byte secrets, 512 public elements, key ID, sign (MSB first), verify |
| `derive.ts` | the derived-key scheme: every Box key recomputed from one 32-byte wallet seed (`deriveBoxKey`, the one audited entry point), the compare-only `deriveKeyId`, and the pure core of matching a Box to its line |
| `message.ts` | the QPS2 message of G2 section 3 and the legacy ALL\|FORKID sighash preimage, derived from the fields |
| `state.ts` | continuation-form state tail, pinned template, identity literals at the template offsets, official-Box recogniser, genesis and successor script builders |
| `plan.ts` | pure planning for every launch action, with the wallet policy; a plan re-derives byte for byte or is refused |
| `build.ts` | the transaction with `@bsv/sdk`: nVersion 02000000, Box output rebuilt byte for byte, exact payout/exit outputs, fee input and change |
| `ledger.ts` | durable one-time-key ledger: reserve before the secret is opened, archive before release, retrieve never re-sign |
| `kdf.ts`, `shares.ts`, `backup.ts`, `backup-worker.ts` | encrypted backup of a Box's Lamport key, optional 2-of-3 Shamir shares, restore, clean-context restore proof |
| `wallet-container.ts` | the wallet backup container (`.boxw`): one encrypted file for the whole wallet, sealed under a scrypt password key; strict header, tag and payload checks; atomic file write. A production seal may be told the wallet's 16-byte file identifier (the same in the device copy and in every backup); everything else stays random. A session opener hands the data key and the wrap header to the caller, and the next file of the wallet is written under them with no password and no derivation |
| `coa.ts` | Certificate of Authenticity: canonical JSON, issuer signature pinned to the compiled identity, 1Sat ordinal inscription scripts (build and verify) |
| `chain.ts` | the pure watch state machine over an injected `ChainReader`: `pending` -> `seen` -> `confirmed` -> `applied`, with the terminal failures `raced`, `evicted`, `malformed`, `wrong-successor`; chain bytes count only if they hash to the id they claim |
| `../woc.ts` (outside the core) | the WhatsOnChain adapter that implements `ChainReader`: pure URL/request builders and response parsers, one hardened request path |
| `test-support/` | test-only: the pinned fixture, the Script VM runner, the scripted chain reader, the string-seed constructor of the committed vectors (`fromTestSeed`), the derivation vectors. Never imported by a runtime module |

Entry points: `planMove` / `verifyPlan` (plan.ts), `executeGenesis`, `executeOwnerMove`, `executeClaim`
(build.ts), `KeyLedger.open` (ledger.ts), `createBackup`, `createSharedBackup`, `restoreFromText`,
`proveBackup`, `proveBackupInFreshContext` (backup.ts), `sealWalletContainer`, `openWalletContainer`,
`openWalletContainerSession`, `sealWalletPayloadUnderKey`, `openWalletPayloadUnderKey`,
`readWalletContainerInfo` (wallet-container.ts), `issueCoa`, `verifyCoa`, `coaOutputs`,
`verifyCoaInscription` (coa.ts), `startWatch`, `watchSpend`, `parseChainTransaction` (chain.ts),
`deriveBoxKey`, `deriveKeyId`, `matchBoxLine` (derive.ts).

The core is not re-exported from `src/index.ts` and is not in the package `files` allowlist: the
published package inventory and the MCP/CLI surface are unchanged in this slice.

## Running the tests

From the repository root:

```
bun test src/boxsv
bun run typecheck
bun run verify:package
```

What ran for this commit, on Windows x64 with Bun 1.3.9, Node 24.13.0, `@bsv/sdk` 3.1.0 and
`scryptlib` 2.2.6:

- `bun test` at the repository root: 2,571 tests across 161 files, 2,566 pass, 5 skip, 0 fail,
  33,406 expect() calls (at `bd0d469`, 2026-12-24). The root count includes the desktop app's test files
  under `desktop/test/`; in `desktop/` alone: 288 tests across 30 files, 283 pass, 5 skip, 0 fail. The
  core's own files are under `src/boxsv/`; the derived-key work added `derive.test.ts`,
  `derive-gate.test.ts` and `wallet-container.test.ts`, all offline.
- The cross-language gate runs inside `message.test.ts`: the 5 Python vectors of
  `testdata/boxsv/xlang-vectors.json` are reproduced through `fromTestSeed` (test-support, the expansion
  of `lamport.ts`) + `message.ts`. `derive.test.ts` proves that this string-seed expansion and the strict
  `lamport.ts` constructor agree byte for byte on a 32-byte seed, and reproduces the derivation vectors
  D1-D5 through the strict constructor itself.
- The interop gate runs inside `interop.test.ts`, under `bun` directly. scryptlib 2.2.6 loads and
  executes under Bun 1.3.9, so no Node fallback script was needed and no script was added to
  `package.json`.

Test files: `lamport.test.ts`, `message.test.ts`, `state.test.ts`, `plan.test.ts`, `ledger.test.ts`,
`backup.test.ts`, `coa.test.ts`, `wallet-container.test.ts`, `interop.test.ts`, `chain.test.ts`, `chain-failures.test.ts`, and
`src/boxsv/woc.test.ts` next to the adapter; the derived-key scheme added `derive.test.ts` (the
derivation vectors, the refusals, the zeroing, line matching) and `derive-gate.test.ts` (the source
gate). The tests use temporary directories only and never
touch a vault directory; every key in them is a disposable fixture key. No test opens a socket: the
chain tests run against `test-support/scripted-reader.ts` and the adapter tests against a scripted
`fetch`, so no blockchain API is called by any test.

## Pins

| What | Value |
| --- | --- |
| Compiled contract `testdata/boxsv/qps2box.json` | md5 `db24a72ba5f80c5209fef6f5fddbb1bd` |
| Masked template hash of the fixture collection (network 0) | `217be4836f5d40fc21d5771c13cfaacf0aefbe019dd3f1d02352713a3a31e831` |
| Python vectors `testdata/boxsv/xlang-vectors.json` | sha256 `f549d5c917ef34d4a4eae22ae51c11042ce1526c4e37f65ba027472b262f7aa2` |
| Derivation vectors `src/boxsv/core/test-support/derive-vectors.json` | sha256 `fbc811f956426046c37ed3932c0207408ea1915184dd6cfcc0241d9a27fb8169` |
| Published evidence `testdata/boxsv/qps2-evidence.json` | sha256 `ad7c1bb261838c5f1257fef6644c982d929c1a13a729f9afd319abb42f483356` |

`loadTemplate(artifactText, pin)` refuses an artifact whose md5 or masked template hash differs from
the pin. A collection needs its own pin (artifact, masked template hash, identity); the fixture here is
compiled for network 0.

## Encoding rules

**Lamport-256 (G1 byte contract).** A private key is 256 ordered pairs of 32-byte secrets, 16,384
bytes. The public key is the 512 SHA-256s of those secrets in the order (pair 0 secret 0, pair 0
secret 1, pair 1 secret 0, ...). Key ID = SHA256(public ‖ public). To sign a 32-byte digest, bit i of
the digest is bit `7 - i % 8` of byte `i // 8` (MSB first) and selects secret 0 or 1 of pair i; the
signature is the 256 selected secrets in pair order, 8,192 bytes. A signature is one-time: it reveals
half the key. The private key has no serialiser, its inspect output is redacted and `JSON.stringify`
drops it. The LSB-first order of the research harness is not used; the gate proves the contract
rejects it.

**QPS2 message (G2 section 3).** With D(x) = SHA256(SHA256(x)):

```
M  = SHA256( "BoxSV/QPS2" ‖ 0x00 ‖ network ‖ boxId32 ‖ genLE8 ‖ action ‖ 0x00 ‖ target32 ‖ D(preimage) )
```

The domain is the 9 raw ASCII bytes of `BoxSV/QPS2` with no length prefix. `network` is one byte,
`genLE8` the spent generation as uint64 little-endian, `action` the action byte, `0x00` the role,
`target32` the next owner's key ID.

**Transaction and preimage.** nVersion is `02000000`. The Box input is signed over the legacy
ALL|FORKID preimage, which ends `41000000`. `build.ts` computes the preimage twice, once with the SDK
and once from the fields in `message.ts`, and refuses to sign when the two disagree.

**Unlocking script.** ABI order is the unlock order, so the script is the reverse of the parameter
list, and it ends with the public-method selector (`OP_0` for `move`, `OP_1` for `claim`):

```
move:  action ‖ pqSig (256 pushes) ‖ pqPk (512 pushes) ‖ target ‖ manifest ‖ newValue ‖ amount ‖ payHash160
       ‖ changeAmount ‖ changeHash160 ‖ preimage ‖ OP_0          778 chunks
claim: action (0x09) ‖ target ‖ changeAmount ‖ changeHash160 ‖ preimage ‖ OP_1          6 chunks
```

Witness numbers use the compiler's `serializer.int2hex`: `OP_0` for zero, `OP_1`..`OP_16` for 1..16,
otherwise a push of the minimal little-endian sign-magnitude, padded with a zero byte when bit 7 of the
top byte is set.

**State tail.** A lock script is `code region ‖ state tail`. The tail is the compiler's own
serialisation (scryptlib `Stateful.buildState`):

```
00 (not genesis) ‖ push owner(32) ‖ phase ‖ sealNo ‖ gen ‖ push contentRef(32) ‖ price ‖ push sellerHash(20)
‖ state length (4 B LE) ‖ state version (00)
```

A tail number is `<push> <minimal little-endian sign-magnitude>`; zero is a push of ONE zero byte
(`01 00`). The tail is 101 bytes (102 while listed, when the price needs two bytes), so a Box lock
script is 37,093 bytes (37,094 listed).

**Actions and successor state.** Action bytes: deposit 00, seal 01, transfer 02, open 03, withdraw 04,
reseal 05, addValue 06, list 07, delist 08, claim 09, importGenesis 0A. Every Box transaction sets
`owner := target32` and `gen := gen + 1`.

| Action | Requires | Writes |
| --- | --- | --- |
| seal | PACKED, non-zero manifest | phase SEALED, sealNo 1, contentRef manifest; listing ends |
| transfer | SEALED or OPENED | owner; listing ends |
| open | SEALED | phase OPENED; listing ends |
| reseal | OPENED, non-zero manifest | phase SEALED, sealNo + 1, contentRef manifest; listing ends |
| addValue | any phase, delta >= 1 | Box value V + delta; listing ends |
| withdraw | OPENED, 1 <= R <= V - 1, exit hash160 | Box value V - R, plus an exit output of exactly R sats; listing ends |
| list | SEALED or OPENED, price >= 1, payout hash160 | price, sellerHash |
| delist | SEALED or OPENED | price 0, sellerHash 0 |
| claim | price > 0, target32 not the seller key | price 0, sellerHash 0, plus a payment output of exactly `price` sats to `sellerHash` |
| deposit | owner key ID non-zero | owner, phase PACKED, gen 0 |
| importGenesis | Classic Box SEALED or OPENED, sealNo >= 1 | owner, the Classic phase, sealNo and contentRef, gen 0 |

**Transaction shape.** Inputs are `[spent Box, one P2PKH fee input]`; outputs are `[successor Box,
payout?, change?]`. Output 0 is the successor Box, rebuilt from the spent script's own code region so
it is byte for byte what the contract rebuilds. A withdraw exit or a claim payment is output 1 with
exactly the agreed sats. The miner fee is never taken from the Box value.

**Official-Box recogniser (G2 section 7).** A lock script is official when all three hold: it is the
continuation form; its code region with the boxId slot zeroed hashes to the published masked template
hash; the genesis-state literals of its constructor are the canonical zeros. The boxId slot is the
only free byte range, so another boxId is another official Box of the same collection. The deploy form
and the owner-literal shape are spendable by the contract but not official.

## Wallet policy (`plan.ts`)

`planMove` reads the spent state from the spent script, never from the request, and refuses, before
anything is built or signed:

- Box value below 1 sat or above 2^31-1 sats, on the spent Box and on the successor (a wallet may set
  a lower `maxBoxValue`);
- `target32` that is not 32 bytes, is zero, or equals the current owner's key. This holds for claim too;
- withdraw unless the Box is OPENED, and withdraw outside `1 <= R <= V - 1`;
- a Box whose script is not an official script of the pinned collection on the wallet's network;
- any action in a phase it does not belong to, and the per-action amounts, manifest and payee;
- a generation that can no longer advance (`gen` is a signed 64-bit contract property).

A plan is a complete description of the transaction. Its `digest` is SHA-256 of the canonical JSON of
everything else in it, and `verifyPlan` re-plans from the plan's own inputs and refuses unless the
same digest comes out, so an altered plan is never built.

## Derived Box keys (`derive.ts`)

Built from the protocol specification `design/issue42/derived-keys-spec.md` (DRAFT 0.2, 2026-12-08,
bsv-vault-box #42: sections 2, 3 and 9). One 32-byte `boxSeed`, covered by one wallet backup, recomputes
every Box key. Only the derivation and the pure line matching are built here: the wallet backup container,
the key counter, the chain gate and the lifecycle flows of that specification are later build steps.

```
keySeed(N, j) = HKDF-SHA-256(IKM = boxSeed, salt = "BoxSV/key/v1" ‖ u32le(N), info = "lamport" ‖ u32le(j), L = 32)
secret[i][b]  = SHA-256(keySeed(N, j) ‖ be16(i) ‖ byte(b))      the unchanged expansion of lamport.ts
keyId(N, j)   = SHA-256(public[0] ‖ … ‖ public[511])
```

`N` is the line index and `j` the key index, both `uint32`; the receive key of a line is `K(N, 0)`.

- **`deriveBoxKey(boxSeed, N, j)` is the one audited entry point.** It is the only non-test code that
  calls `LamportPrivateKey.fromSeedBytes(seed)`, the strict seed constructor, which throws unless the seed
  is exactly 32 bytes. A wallet's own Box key is made in no other way. The caller signs only after
  `ledger.reserve` returned and calls `destroy()` in a `finally`.
- **`deriveKeyId(boxSeed, N, j)` is the compare-only form**, for the chain gate, line matching and the
  receive-ID issue: derive, read the key ID, `destroy()`. It never reveals a secret and never signs.
- **`matchBoxLine(boxSeed, history, candidates)` is the pure core of the bind algorithm** (specification
  section 3.5). Given a Box's owner sequence with its generations and the candidate line indices, it
  answers which line the Box is on (`held`: start generation and key index), where it left the line
  (`left`), that it is on no key of this seed (`none`), or that a receive key occurs twice in the history
  (`conflict`, which the caller refuses as `LINE_CONFLICT`).
- **Zeroing.** The 32-byte key-seed buffer is zeroed before `deriveBoxKey` returns, also when the
  expansion throws. `destroy()` zeroes the 16,384 secret bytes and the 16,384 public elements; the key ID
  string stays, because it is public. The JavaScript memory limit under "Gaps" applies to all of it.
- **`LamportPrivateKey.generate()` stays for tests and for another party's key only.** The committed
  cross-language vectors keep their string seeds through `fromTestSeed`, which lives in `test-support/`,
  outside the audited path.

`derive-gate.test.ts` is the source gate: under `src/` (outside `test-support/`) and `desktop/src/` the
strict seed constructor is named in `derive.ts` only, as a call, and in `lamport.ts`, as its definition;
the string-seed constructor is named in `test-support/` only. `derive.test.ts` reproduces
`test-support/derive-vectors.json`, the specification's table (D1-D5 and RFC 5869 test case 1), exactly
through the module, and recomputes it with an HKDF and an expansion written out in the test, independent
of `node:crypto`'s `hkdfSync` and of `lamport.ts`.

## Fee and signing order (`build.ts`)

The shell supplies a miner-fee quote before the owner approves a move: a rate (`sats` per `bytes`) and
the approved cap. `feeQuoteDecision` refuses an absent or malformed quote and nothing is signed. The
fee of a transaction is `ceil(bytes * sats / bytes)`, taken from the size of the assembled transaction
with the witness numbers at their widest, so it is an upper bound. If what remains of the fee input is
at least 1,000 sats it becomes a change output, else it is the fee; in both cases a fee below the quoted
rate or above the cap is refused.

`executeOwnerMove` runs: plan, assemble and sign the fee input, `ledger.reserve` (durable), and only
then open the secret, sign with Lamport, `ledger.archive` (durable), return the bytes. The secret
buffer is zeroed in a `finally`. `executeGenesis` uses no Lamport key. `executeClaim` carries no owner
signature.

## Ledger state machine (`ledger.ts`)

One directory `<root>/keys/`. Each key has a record `<keyId>.json`; archived transaction bytes are
`<keyId>.<intentId>.tx`. Every transition is one synchronous critical section under an exclusively
created `ledger.lock`, written as temp file, fsync, rename, directory fsync.

```
            reserve(keyId, intentId)         archive(grant, txBytes)        release(grant)
  (absent) --------------------> reserved ------------------------> signed ---------------> released
                                   |                                  |
                                   | crash, no bytes                  | crash
                                   v                                  v
                              quarantined                         (stays signed; bytes kept)

  quarantined  <---- burn(keyId, reason), and any record that cannot be understood or verified
```

- `reserve` is durable before the secret is opened. A key is reserved exactly once; a second
  reservation is refused even for the identical intent.
- `archive` stores the exact signed bytes durably before they are released, with their SHA-256.
- After that the bytes are retrieved, never re-signed. `retrieve` refuses to return bytes that do not
  match the recorded digest.
- On open, a `reserved` record that has no bytes means the key was opened and may exist somewhere:
  it is burned and quarantined. A `reserved` record whose bytes survived is promoted to `signed`.
  Either way the key is never used again.
- An unreadable record fails closed: it is listed as unresolved and every operation on that key is
  refused.
- A crash inside a critical section leaves the lock behind. A plain `open` refuses; only the explicit
  forensic option `takeOverAbandonedLock` continues.

Opening the ledger while another instance holds a reservation is treated as a crashed reservation and
burns it. Run one wallet process per ledger directory.

Crash points `afterReserve`, `afterBytes`, `afterSigned`, `afterRelease` are injectable through
`KeyLedger.open(root, { crash })`; `ledger.test.ts` exercises each one, plus a crash right after the
archive returned.

## Backup (`kdf.ts`, `shares.ts`, `backup.ts`)

A backup file never holds a secret in the clear. Inside an AES-256-GCM ciphertext is the canonical
JSON of the 16,384 secret bytes. The key ID is in the clear, because it is public, so a wallet can
pick the right backup without opening it.

- `password` mode: the sealing key is PBKDF2-HMAC-SHA-256(NFKC(password), 16-byte salt, 600,000
  iterations).
- `shares` mode: the sealing key is random and is split 2-of-3 by Shamir over GF(2^8). The backup
  file says how its shares travel (`shareKind`), so the app knows whether to ask for a password:
  - `plain` (the default, `createSharedBackup(key, null)`): each custodian's share travels in the
    clear. One share reveals nothing; any 2 custodians restore the Box **without the password**, which
    is what makes the shares a recovery route when the password is forgotten. Choose custodians who
    could be trusted with the Box itself: two of them together can move it.
  - `sealed` (the strict variant, `createSharedBackup(key, password)`): each share is sealed under
    the password with its own salt, so restoring needs the password AND any 2 custodians. A forgotten
    password then leaves the Box locked, exactly as with `password` mode.
  A password backup and a shared backup of the same key can coexist: the key ID names the key both
  restore. Plain and sealed shares are never mixed, and a share of another backup is refused.

A wrong password, a damaged file or a tampered field fails the GCM tag check and returns nothing.
The file format is strict: an unknown or missing field is refused.

`restoreFromText` proves its own result: the restored public elements must hash to the file's key ID.
`proveBackup(text, password, expectedKeyId)` is the restore check a sale requires (`password` is `null` for plain shares); the expected key ID
is read from the Box script on chain. `proveBackupInFreshContext` runs the same restore in a Worker
that holds nothing of the wallet's and reports only the key ID it computed there.

## Wallet backup container (`wallet-container.ts`)

Under owner decision D20 (one backup for everything) the whole wallet is one encrypted file,
`wallet.boxw`: box seed, ordinary BSV key, key counter, line map, key ledger, Box registry and the
signed bytes of every owner move. The specification is `derived-keys-spec.md` (DRAFT 0.2), §4 for the
container and §9.1 for the published example; at this commit that file is not on `main`, it sits under
`design/issue42/` on the branch that carries it.

```
FILE   = header ‖ payloadTag(16) ‖ ciphertext
header = "DOGFOODW" ‖ formatVersion u16le ‖ fileId(16) ‖ payloadLength u64le ‖ wrapCount u8
       ‖ WRAP[wrapCount] ‖ payloadNonce(12)
WRAP   = wrapKind u8 ‖ kdfId u32le ‖ scryptN u32le ‖ scryptR u32le ‖ scryptP u32le ‖ kdfSalt(16)
       ‖ wrapNonce(12) ‖ wrappedDek(32) ‖ wrapTag(16)
```

- The payload is canonical JSON (spec §4.1-4.2), sealed with AES-256-GCM under a random data key.
  The data key is sealed under `scrypt(NFKC(password), kdfSalt, N = 2^17, r = 8, p = 1)`: the
  password form, `wrapCount = 1`. `wrapCount = 0` is the sealed two-of-three share form, whose data
  key never stands in the file; this module reads that form with its data key but does not split shares.
- Every clear header byte is associated data, so no field can be changed without failing a tag.
- `openWalletContainer` checks the whole header first (a file cannot choose the cost of the key
  derivation it forces), then verifies both tags, then validates the payload. Every failure is a
  `WalletContainerError` with a code, and nothing is returned. `readWalletContainerInfo` reads the
  public header without a password; `atomicWrite` writes through a temporary file, fsync and rename.
- `wallet-container.test.ts` reproduces the published example byte for byte. The deterministic seal
  it needs is reached through `test-support/wallet-container.ts` only.
- `openWalletContainerSession` opens the password form and hands the data key to the caller, which
  owns that buffer from then on and zeroes it itself; every other key buffer is wiped as always.
  `sealWalletPayloadUnderKey` writes the next file of the same wallet under that key and the same
  wrap (spec §5.2 step 3): a fresh payload nonce, the payload length rewritten, no password and no
  key derivation, so the file opens with the owner's password like any other. `openWalletPayloadUnderKey`
  opens a wallet file under a data key the caller already holds, which is how a caller proves a file
  it has just written under its own key. `walletContainerFileId` reads the file identifier a file
  claims to carry, in the clear, and nothing else.

## Certificate of Authenticity (`coa.ts`)

Two outputs, built and verified, never broadcast:

```
ordinal output (1 sat): OP_0 OP_IF "ord" OP_1 "application/json" OP_0 <canonical JSON> OP_ENDIF <P2PKH lock>
MAP output (0 sat):     OP_RETURN <MAP prefix> "SET" app boxsv type coa v 1 collection <id> number <n>
                              box <boxId> genesis <txid> issuer <pubkey>
```

The signed message is the canonical JSON of the certificate without the signature:
`{ app, type, v, collection, number, box, issuer: { alg, pubkey } }`. The signature is a Bitcoin Signed
Message by the issuer's key, and `SHA-256(ascii("BoxSV/issuer/v1") ‖ pubkey)` must equal the `issuerId`
compiled into the collection's contract, where `pubkey` is the 33-byte compressed public key (collection
identity §2.1, `design/issue42/collection-identity.md` in bsv-vault-box), so the signer is pinned by
the template and not by the certificate.
`verifyCoaInscription` reads both output scripts back, requires the inscribed JSON to be canonical and
the MAP fields to agree with it. The card is a reference: selling it does not sell the Box.

## Chain layer (`chain.ts`, `../woc.ts`)

G3 preparation: what the wallet does with a signed move once it has been broadcast. It does not
broadcast or sign anything itself.

- **`chain.ts` is pure.** No socket, no clock, no file. `watchSpend(reader, previous, { now, template })`
  is a step function of (previous state, what the reader answered, now) and returns the next state
  with a human-readable reason. `startWatch` makes the first record; `checkWatchState` refuses a
  record that does not parse, so a tampered registry decides nothing.
- **The happy path.** `pending` -> `seen` (the Box outpoint is spent by the signed transaction) ->
  `confirmed` (the transaction is in a block with at least `minConfirmations`, default 6) -> `applied`
  (the transaction's output whose script is an official Box of the pinned template, the same boxId,
  generation + 1 and the planned owner is located - by identity, never by output index).
- **Terminal failures, each final.** `raced`: the outpoint was spent by ANOTHER transaction; the
  verdict is verified first (that transaction's bytes must hash to its id and spend this outpoint).
  `evicted`: the signed transaction was not found and the outpoint stayed unspent for longer than
  `evictionWindowMs` (default 24 h) after the broadcast. `malformed`: an answer that is well-formed but
  impossible (bytes that are not the transaction they claim, an unconfirmed confirmation).
  `wrong-successor`: the confirmed transaction does not carry the planned successor Box, or carries it
  ambiguously.
- **It fails closed on every ambiguity.** A reader that throws decides nothing (the state comes back
  unchanged, kind `unreadable`), two well-formed answers that disagree decide nothing, an eviction is
  declared only while the outpoint is answered UNSPENT, and a spent outpoint whose spender is not
  named is not called a race.
- **`../woc.ts` is the only code that talks to a node.** It implements `ChainReader` for WhatsOnChain
  on the `main` and `test` base URLs. The URL/request builders and the response parsers are pure and
  exported, so they are tested without network. Every request has a 30 s deadline, a redirect is an
  error, a response is capped at 8 MB, the User-Agent is explicit and no API key is used. A read is
  retried only while the node throttles it (HTTP 429, `DOGFOOD_READ_RETRY_MS` as elsewhere in this
  repository). **A broadcast is sent exactly once and is never retried**, this build sends to the
  **test** network only (on `main` it is refused before anything is sent), and an acknowledgement that
  does not name the sent transaction is an unclear outcome, never a success.

**No blockchain API was called while this layer was written.** Every test runs offline against a
scripted reader and a scripted `fetch`; nothing was broadcast and no key in the tests is funded. The
real endpoints have therefore never been exercised from this repository: their response shapes were
taken from this repository's own WhatsOnChain callers (`src/send.ts`, `src/btc.ts`) and from the
research harness's checker in `bsv-vault-box`, not observed live. The first live use must be read-only
(an import by transaction id) and must be watched.

## Gates and what they prove

- **State bytes.** `state.test.ts` compares the tail and whole lock scripts the wallet writes with
  scryptlib 2.2.6's own output for the same state.
- **Cross-language.** `message.test.ts` reproduces the 5 Python vectors: key IDs, public elements,
  messages and signatures computed by `xlang/sign.py`.
- **Interop.** `interop.test.ts` builds the chain deposit -> seal -> transfer -> open -> reseal ->
  list -> claim -> open -> withdraw -> addValue, plus importGenesis, open after import and delist,
  and runs each transaction through the pinned compiled contract in the Script VM. All are ACCEPTED.
  18 negatives are REJECTED with the evidence's error and opcode: LSB-first signature, stale and
  skipped generation, reused target, zero target, former owner, action not bound, target not bound,
  seal twice, withdraw while SEALED, withdraw with V' != V - R, Box value not preserved, and six
  claim faults (no payout, wrong amount, wrong payee, unlisted Box, Box value changed, seller as target).
- **Chain, offline.** `chain.test.ts` and `chain-failures.test.ts` drive `watchSpend` through every
  transition and every terminal failure with a scripted reader (a reader that throws, malformed hex, a
  successor at a non-zero output index, two Box-shaped outputs, a tampered stored record). `woc.test.ts`
  pins the URL, method and body of every request on both networks and the mapping of every error.

## Gaps

- **Standardness is not modelled.** The VM gate uses the research harness's flags and lifts the
  interpreter's element-size limits as the harness does (BSV removed the 520-byte element limit at
  Genesis). Miner policy on a real Box transaction (about 100 KB, 778 unlock chunks) is not modelled
  here.
- **Negative check addresses.** Control-flow rejections are matched at the evidence's exact program
  counter. Lamport rejections are matched on error and opcode, and on any of the 256 bit-assertion
  opcodes, because the first failing bit depends on the digest values of the run.
- **The KDF is `node:crypto`, not an `@bsv/sdk` primitive.** The SDK's `Hash.pbkdf2` is SHA-512-only
  and documented for deprecated BIP39 code, and its AES-GCM is pure JavaScript with a timing caveat.
  PBKDF2 and AES-256-GCM from `node:crypto` are used instead, as the repo's `vault.ts` does. That
  departs from the letter of the slice brief; the backup format is therefore wallet-local and not
  interoperable with another wallet's backup.
- **The CoA sub-formats are this wallet's reading.** G2 names the JSON fields; the BSM signature, the
  MAP field set and the `page` pointer are not part of the compiled contract and have no
  cross-language vectors.
- **The pinned template is the fixture.** It is compiled for network 0. A testnet or mainnet
  collection needs its own artifact, pin and re-run of the gates.
- **importGenesis builds the QPS2-side genesis only.** The Classic-side `upgrade` link is slice 5.
- **No coin selection and no live chain.** The shell supplies the fee input, its key and the quote. The
  library never queries UTXOs or fees. The core never queries the chain either: `chain.ts` decides only
  from answers a reader supplies, and `src/boxsv/woc.ts` is called only by the desktop shell, on an
  explicit owner action. Nothing in this repository has ever run against the live endpoints.
- **JavaScript memory.** Secrets are zeroed where the library holds them, but a JS runtime gives no
  guarantee that a copy is gone.
- **Not packaged.** No package export and no inventory entry; wiring it to a shell is a later slice
  that must update the frozen-surface gates together.
