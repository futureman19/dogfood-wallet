# Independent `.boxw` reader

`boxw_reader.py` opens a version-1, password-form Dogfood BoxSV wallet backup and prints one JSON summary. It is an offline, read-only second implementation of the container specification in `bsv-vault-box/design/issue42/derived-keys-spec.md` (sections 4 and 9.1). It never prints the password, wallet seed, private key or WIF, never writes a wallet file and makes no network calls.

## What you need

- Python 3 (developed and tested with Python 3.14.9).
- The Python package `cryptography` (tested with 50.0.2) for AES-256-GCM and secp256k1.
- Python's OpenSSL build must provide RIPEMD-160 for the BSV address check.
- Bun 1.3.9 or newer only to regenerate the production TypeScript fixtures, not to read a backup.

If `cryptography` is missing, create a local environment rather than installing it system-wide:

```sh
cd tools/boxw-reader
python -m venv .venv
.venv/Scripts/python -m pip install cryptography  # Windows
# .venv/bin/python -m pip install cryptography    # Unix-like systems
```

Use the resulting Python executable in place of `python` below. Installing the dependency may require a package network connection; reading and testing an existing backup do not.

## Read a backup

From the repository root:

```sh
python tools/boxw-reader/boxw_reader.py /path/to/wallet.boxw
```

Enter the password at the hidden prompt. For automation, supply exactly one password line on standard input through a protected channel. Never put the password in the command line. Passwords are normalized with Unicode NFKC before UTF-8 and scrypt, so canonically equivalent spellings are equivalent.

Success prints one JSON object and exits 0:

```json
{"address":"1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH","archiveCount":0,"boxCount":0,"fileId":"000102030405060708090a0b0c0d0e0f","ledgerCount":0,"lineCount":0,"nextLine":0,"payloadSha256":"8d369467faa023948d9c43bb52262f4639fa770ade3f449c80ecb71426f06c2b","revision":0}
```

The fields are:

- `fileId`: the authenticated 16-byte file identifier as lowercase hex.
- `revision` and `nextLine`: the wallet revision and next unused line index.
- `address`: the BSV address independently derived from and checked against the stored WIF.
- `lineCount`, `boxCount`, `ledgerCount`, `archiveCount`: the array lengths in the payload.
- `payloadSha256`: lowercase SHA-256 of the exact canonical-JSON plaintext bytes.

The example above is the published C1 vector. Its complete file is 484 bytes with SHA-256 `bed7d2796d15ece4693f0faf391497cad82f226e1512a26ba727e8cff47a007a`.

## What is checked and refused

Before deriving a key, the reader checks the exact file length, magic, format version, wrap form, payload-length bounds and every scrypt parameter. It then verifies both AES-GCM tags, decodes strict UTF-8 and canonical JSON, rejects duplicate, missing or unknown fields, validates all wallet records and their ordering, checks the mainnet compressed WIF/address pair, and matches every archived ledger byte description to the archive entry's SHA-256 and length.

A failure prints no JSON, exits 1 and emits only one of these public messages:

- `not a wallet file`
- `unknown format version`
- `wrong password or damaged file`
- `truncated`
- `sealed-share form: not supported by this reader`

Wrong passwords, flipped authenticated bytes, invalid payload data and trailing bytes are deliberately indistinguishable where the format does not safely provide more detail. Empty and short files are reported as `truncated`. This reader supports only the password form (`wrapCount = 1`); it does not reconstruct a data key from sealed shares (`wrapCount = 0`).

Python cannot guarantee erasure of every immutable intermediate buffer. The reader never persists decrypted plaintext and its output contains only the public summary above.

## Regenerate and test the fixtures

From the repository root, after `bun install --frozen-lockfile`:

```sh
bun tools/boxw-reader/make_fixtures.ts
python -m unittest discover -s tools/boxw-reader/tests -v
```

The Bun script calls the production `sealWalletContainer` and prints a newly created temporary directory. It writes an empty wallet, a populated wallet (two lines, one Box, one ledger record and one archive entry), and a secret-free `manifest.json` of expected public summaries. `BOXW_FIXTURE_DIR` may name a different temporary output directory. The fixed test credential in the script is only for disposable fixtures.

The tests independently reconstruct published vector C1, reproduce its file and payload hashes, open both production fixtures, exercise NFKC password normalization, and require refusal for a wrong password, every header region, both ciphertext ends, truncation, trailing bytes, an empty file and the sealed-share form. Every captured output is checked not to contain the fixture password, seed or WIF.

The repository-wide compatibility gates are:

```sh
bun run typecheck
bun test
```
