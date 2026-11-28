# Local chain evidence (S1)

A positive check answers one question: **does the supplied tracker recognize the block root proving inclusion of these exact parent bytes, and what is at the selected output?** The tracker is the trust boundary. S1 neither validates block headers independently nor establishes unspentness, ownership, payment eligibility or safe respend. No zero-confirmation mode is provided.

## Verification

`verifyEvidence({payload, txid, outputIndex, satoshis?, lockingScriptHex?}, tracker)` accepts copied bytes, `{hex}` (lowercase) or `{base64}` (canonical padded encoding). The binary limit is 64 KiB; text is bounded before decoding. Supply a lowercase txid and a zero-based output index. Optional value/script expectations must match exactly. Returned evidence includes the original canonical Atomic BEEF and raw transaction as lowercase hex, the selected output, block height and Merkle root.

S1 requires the Atomic wrapper with inner BEEF **V1**, strict SDK parsing to end of input, canonical framing, a real raw subject, and a marked subject leaf in its indexed BUMP. It hashes the raw bytes and decodes the output, then requires SDK structural and tracker verification with txid-only disabled. Asynchronous tracker checks have a three-second timeout. Optional local context and fresh verification tokens must match before and after verification. Tokens narrow the observation window; they cannot prevent a subsequent reorg or detect a change back to the same token. Without tokens the caller supplies only a point-in-time root verdict.

## Persistence and rechecks

Construct `EvidenceStore({root, key, wallet, chain})` with an **existing private absolute directory**, an explicit 32-byte key, and nonempty namespace strings. Use a separate directory per namespace pair, under trusted ancestors. No default path, environment lookup, key generation, wallet import, provider or spending adapter is involved.

- `put(input, tracker)` verifies before first publication. Identical retries still recheck the tracker and do not rewrite the file. To replace a prior observation use `put(input, tracker, expectedRevision)`; a stale revision fails. A failed candidate does not consume a revision.
- `check(txid, tracker)` authenticates the file, reconstructs the current proof and queries the tracker again. Explicit rejection of the subject root records `orphaned`; the proof is retained. A later accepted check or new valid proof can establish another verified revision. A timeout, exception or context change returns no status and makes no transition.
- `history(txid)` returns **historical observations**, not a current verification. The payload of each revision preserves the exact Atomic bytes and selected index; other fields are derived from those bytes. Missing/corrupt data, wrong key/context and publication failures throw rather than supplying an empty or trusted replacement.

Each `<txid>.s1` contains the entire ordered history: four ASCII bytes `S1E1`, a fresh 12-byte IV, a 16-byte tag, then AES-256-GCM ciphertext. AAD is UTF-8 JSON of `["dogfood/chain-evidence","1",chain,wallet,txid]`. File size is capped at 2 MiB, history at 64 revisions. Limits fail closed; no pruning. The filename reveals the txid, and size/timing are not hidden. AEAD does not detect deletion or rollback to an older authentic file by someone controlling the filesystem. This is not a whole-vault export.

## Publication and recovery

Writers claim an exclusive per-txid lock, compare the persisted revision, write a private same-directory temporary file, fsync it, rename over the old envelope and fsync the directory on POSIX. A crash around rename exposes a complete old or new envelope to readers. A busy/abandoned lock refuses mutation and is never stolen automatically. Stop **all** writers before manually inspecting the complete authenticated history and clearing abandoned lock/temp files. An error after rename is ambiguous: re-read rather than assuming the write was lost. Do not run on shared, untrusted or network filesystems. POSIX requires a private root and requests 0600 files; on Windows protect the directory with an owner-only ACL. Windows directory fsync and power-loss durability are not established.

These are internal source modules, not CLI/MCP/HTTP or package-root APIs. They do not fetch headers, load a vault, choose or mark coins, sign or broadcast. Tests use locally generated synthetic transactions, a two-leaf Merkle tree, disposable directories and injected trackers; no LBSX source or fixtures are included.
