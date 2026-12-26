# BoxSV Country — your issuer identity

**Wait for independent review and approval. Then do this yourself, once, in private.** This is the identity for all 201 certificates, not a payment wallet. Making another file creates a different identity. There is no password reset.

1. On a trusted computer with the reviewed Dogfood Wallet source and Bun dependencies already installed, disconnect from the network. Open PowerShell in the wallet folder. Don't use a chat window, shared screen or recorded terminal. Choose a private local folder outside the project and cloud sync. On Windows use NTFS. The examples use your home folder.
2. Run:

   ```powershell
   bun tools/issuer-key/issuer-key.ts create --out "$HOME\boxsv-issuer-identity.json"
   ```

   Type a long, unique password (at least 12 characters), press Enter, wait for the second prompt, and repeat. Nothing appears while you type. Never put your password in the command. After it writes and reopens the file, you should see three lines: the **public key**, **issuer ID**, and **file location**. Record the first two for comparison. If creation fails, stop. Don't delete or replace any file left there.
3. Copy the file unchanged to a private encrypted backup drive. In the commands below replace `E:` with that drive's letter. Test the **copy**, not the original:

   ```powershell
   bun tools/issuer-key/issuer-key.ts check "E:\boxsv-issuer-identity.json"
   bun tools/issuer-key/issuer-key.ts show "E:\boxsv-issuer-identity.json"
   ```

   At `check`, type the password and press Enter. You need **yes**. `show` needs no password. Compare both lines exactly with what you recorded. If you see **no** or a difference, stop and keep the original. Do not use the identity until the backup passes. Disconnect and secure the backup.

**Two rules**

- Keep the file and password in two separate safe places. Keep a tested backup of the file.
- Never share the password, file or private key with anyone, including any AI lane. Only the public key and issuer ID are for sharing.

## Sign the certificates

Do this yourself, once per collection, in private, only after the lane has reviewed and approved the `sign-coa` command and has given you the collection's **mint record**: a small public file with the collection's IDs and one line per Box (its Box ID and its deposit transaction). The record is public data, so the lanes prepare it and you may keep it anywhere. Your password and identity file stay yours.

1. On the same trusted computer, offline, with the reviewed Dogfood Wallet source, save the mint record in your home folder (the examples use it). Plug in the backup drive, which holds the identity file, and replace `E:` with its letter. Open PowerShell in the wallet folder. The certificates file is written to your home folder, never to the backup drive.
2. Run:

   ```powershell
   bun tools/issuer-key/issuer-key.ts sign-coa "$HOME\boxsv-country-mint-record.json" --identity "E:\boxsv-issuer-identity.json" --out "$HOME\boxsv-country-certificates.json"
   ```

   Type the password and press Enter. Nothing appears while you type. Wait a moment: one certificate is signed for every Box.
3. Before you type the password, read the line that starts **About to sign**: it names the collection, the number of certificates (**201**), **mainnet**, a short issuer ID (the first eight characters of the one you recorded when you created the identity) and where the file will go. If anything on that line is not what you expect, close the window: nothing has been signed. The tool cannot check the deposit transaction ids in the record. Before this step, spot-check two or three of them against the mint list the lanes published, and ask the lanes about any difference.
4. After the password, you should see five lines: **Signed 201 certificates**, the **issuer ID** (the same one you recorded when you created the identity; if it differs, stop), the **collection ID**, the **file location**, and a long **hash**. A line starting with **Refused**, **Failed** or **Authentication failed** means nothing usable was written: read the sentence. If it names a file that could not be removed, delete that file first, correct what it names (usually the record file or a path), and run again. Never add `--allow-non-mainnet` for the real collection. If the count is not 201, a file with the wrong certificates **was** written where the line says: do not use it or share it, delete it, check which record file you passed, and run again.
5. Copy the certificates file from your home folder and send the lanes the copy and the hash. Both are public. Never point a lane at the backup drive. Disconnect and secure the drive before you hand anything to a lane. The identity file and the password never leave you, and the password never goes in chat.

The tool checks everything it can before it asks for your password: the record must be for mainnet and for your issuer ID, every Box must be listed exactly once with the Box ID that follows from the collection, and the certificates file must not exist yet. It never overwrites a file.

## For reviewers — boxsv-issuer-identity/v1

Source-only offline tool, not part of the published wallet. `create` without `--out` uses `boxsv-issuer-identity.json` in the current folder. Exclusive creation, mode 0600; on Windows the empty file's inherited permissions are removed and access granted to the current user before writing. Use a private directory; copies may inherit different permissions. Administrators, compromised hosts, memory dumps and swap are outside this protection. Mutable buffers are cleared where possible; JS and SDK objects cannot be reliably erased.

The exact file is compact UTF-8 JSON in this order, followed by one LF (no BOM). All binary fields are lowercase hex:

```text
{format,kdf:{scrypt:{N,r,p,salt}},cipher,iv,ciphertext,tag,pubkey,issuerId,createdAt}
```

- `format` = `boxsv-issuer-identity/v1`. scrypt uses the exact UTF-8 password, N=131072, r=8, p=1, fresh 16-byte salt, 32-byte result. `cipher` = `aes-256-gcm`, fresh 12-byte IV, 16-byte tag. Plaintext is just the SDK-generated secp256k1 scalar (32 bytes, big endian).
- GCM additional authenticated data is the same compact JSON without `ciphertext` and `tag`, no trailing LF. `createdAt` is UTC `toISOString()`. `pubkey` is compressed (33 bytes); `issuerId` is the wallet core's SHA-256 of ASCII `BoxSV/issuer/v1` followed by the public key bytes. Old bare-public-key hash pins are not accepted.
- `show` validates structure, point and derived ID only. It cannot authenticate encrypted data. `check` authenticates and matches the recovered key to the public key. `sign-coa` (below) is the certificate signer and uses the same synchronous `withIdentity` callback; the key exists only inside it.
- `test/vector.json` is disposable, never a launch identity. Its certificate uses the network 02 test run's collection and Box #1 IDs, synthetic genesis and manifest values, and a placeholder page. No mint or network transaction occurred.

### `sign-coa` — reviewer notes

`sign-coa RECORD --identity FILE --out FILE [--allow-non-mainnet]`. Source-only, offline, outside the published package, like the rest of the tool. Order of events:

1. The mint record is read and checked (`boxsv-mint-record/v1`, below). Refused: a field that is unknown or missing, a `collectionId` that does not recompute from `issuerId`, `name` and `size`, a `network` other than `02` unless `--allow-non-mainnet` is given, `size` and the number of entries that disagree, a Box number listed twice or missing, a `boxId` that is not `boxId(n)`, and a `genesis`, `seal` or `manifest` that is not 32 bytes of lowercase hex. No text from the record reaches a refusal sentence: an unknown field is named only when it is a plain ASCII identifier, otherwise by its length, and the name refuses control and bidirectional-override characters, so the summary line reads the same way everywhere.
2. The identity file is read through `loadIdentity` (public data only, read-only) and the record's `issuerId` must equal the identity's.
3. Every certificate document is validated by the core's `validateCoa`, with a placeholder signature that passes the shape check only, so a `page` or name the certificate cannot carry is refused before the password is asked.
4. The folder of `--out` must exist and be writable, and an existing `--out` is refused, all before the password. At write time the file is created with `wx`, so a file that arrives meanwhile is refused as well and never overwritten.
5. One public line is printed from the checked data, before the password prompt: `About to sign 201 certificates for "BoxSV Country" (mainnet, issuer ID 0123ab...) into <output path>` (the network code is named instead of `mainnet` for a non-mainnet record). Record text on this line is stripped of control characters.
6. Only then is the password asked (`check`'s hidden prompt, cleared in the same `finally`) and `withIdentity` called. The key exists only inside its callback, where every Box is signed with the core's `issueCoa` against `{ issuerId, collectionId }` from the record. Nothing in the tool opens the identity file for writing; a test proves its bytes, size, inode and modification time are identical before and after.
7. After the callback, every certificate must equal the document the record describes (canonical JSON, byte for byte), carry this identity's public key, and pass the core's `verifyCoa` with the same `issuerId`, `collectionId` and `boxId`. Any failure prints one sentence and writes nothing; a signer that returns garbage, signs as somebody else or stops halfway is caught the same way.
8. The bundle is created exclusively and fsynced. A failure after the file exists removes only the file this run created, recognised by its device and inode, its change and modification time in nanoseconds, its size and, when it can be read, its content being the start of the bundle (device and inode alone would not do: a replacement created right after the original vanished can take the freed inode back on Linux). Before every removal attempt the path is checked to hold that file: a file that vanished meanwhile is left alone, and a replacement that took the path, before the first attempt or during a retry pause, is never touched and is named as such. The removal is tried up to four times with short pauses, because a scanner may hold a fresh file on Windows (an open handle does not change the times); if it still fails the sentence says the partial file is still there and asks the owner to delete that path himself. The check and the unlink are two calls, so a swap in the instant between them is outside what a path-based API can prevent. Printed: the count, the issuer ID, the collection ID, the absolute path and the SHA-256 of the file, all public. A wrong password is `Authentication failed: …`, with nothing signed and nothing written.

Every refusal is one plain sentence that carries public data only; the error objects of the SDK and of node are never printed. `create`, `show` and `check` are unchanged.

The derivations `collectionId` and `boxId(n)` (collection-identity §2.3 and §2.4) are implemented in `mint-record.ts` because the wallet core has neither; `mint-record.test.ts` reproduces the published worked examples of that document (§7) and the `g3-testnet` descriptor's sample Box IDs. `maskedTemplateHash` is carried and shape-checked only: this tool cannot verify it (that is `collection.js --verify` in bsv-vault-box). The offline gate is `offline-gate.test.ts`: the runtime sources name no network module or API (`fetch`, browser or WebSocket APIs, Bun APIs, `require`, `process.getBuiltinModule`, computed or backtick imports, node network modules, HTTP client libraries); every import they reach transitively is a local module, `@bsv/sdk`, or one of the node builtins `fs`, `path`, `crypto`, `buffer`, `os`, `util`, `url`, `assert` and `stream`, none of which can open a socket; `node:child_process` is imported by `identity.ts` alone, for the two System32 executables `create` runs on Windows (`whoami.exe` for the owner's SID and `icacls.exe` on the still-empty file), and for nothing else. At run time, `--help`, `create`, `show`, `check` and a full `sign-coa` are driven with `fetch`, `Bun.connect`, `Bun.listen`, `process.getBuiltinModule`, `node:http`, `node:https`, `node:net` and `node:dns` forbidden and `node:child_process` taped: no forbidden entry point is called, and the only executables run are those two on Windows (none elsewhere). Every test uses disposable identities and records in temporary folders.

Out of scope for this command, by decision: publishing or inscribing the certificates (1Sat ordinal, website), a second hash-based signature on the certificate, any network call, any change to the certificate format.

### The mint record — `boxsv-mint-record/v1`

No format for a per-Box mint record existed in dogfood-wallet or bsv-vault-box, so it is defined here. Public data only; JSON; at most 8 MiB. The `collection` section carries the field names of the `boxsv-qps2-collection` descriptor (bsv-vault-box `vault/qps2/artifacts/collections/`); the Box entries may be listed in any order and must number exactly 1 to `size`.

```json
{
  "format": "boxsv-mint-record/v1",
  "collection": {
    "network": "02",
    "issuerId": "<64 hex>",
    "collectionId": "<64 hex>",
    "name": "BoxSV Country",
    "size": 201,
    "maskedTemplateHash": "<64 hex>"
  },
  "boxes": [
    { "n": 1, "boxId": "<64 hex>", "genesis": "<64 hex>", "seal": "<64 hex, or null when not sealed>", "manifest": "<64 hex>", "page": "https://<where the certificate page lives>" },
    { "n": 2, "boxId": "<64 hex>", "genesis": "<64 hex>", "seal": null, "manifest": "<64 hex>", "page": "https://…", "upgradedFrom": "<64 hex, only for a Box imported from a Classic Box>" }
  ]
}
```

- `collectionId` must equal SHA-256(`BoxSV/collection/v1` ‖ issuerId ‖ utf8(name) ‖ u32le(size)); every `boxId` must equal SHA-256(`BoxSV/box/v1` ‖ collectionId ‖ u32le(n)). `name` follows the collection tool's text rule (NFC, no edge whitespace or control characters, 1–256 bytes) and additionally refuses bidirectional-override characters, because the name is shown on the terminal before the owner types his password.
- `genesis` is the deposit (or import) transaction id: the certificate's `box.genesis`. `manifest` is SHA-256 of the canonical content manifest: the certificate's `box.check`. `page` is where the certificate page lives: the certificate's `box.page` (1–256 characters, composed form). `upgradedFrom` is the Classic transaction an imported Box was upgraded from, and is omitted otherwise.
- `seal` is the seal transaction id, or `null` when the Box is not sealed yet. It is kept for the record only: the certificate format has no field for it.
- `maskedTemplateHash` is the descriptor's value; this tool checks its shape only.

### The certificate bundle — `boxsv-coa-bundle/v1`

The `--out` file, public data only: `{ format, issuerPubkey, issuerId, collectionId, createdAt, certificates }`, with `certificates` in Box order (1 to `size`), each exactly as the core's `issueCoa` returned it. The exact JSON to inscribe is the core's canonical form of a certificate (`coaInscriptionJson`), not the bundle's indentation. Signing the same record again with the same identity gives the same certificates (deterministic nonce); only `createdAt` differs.
