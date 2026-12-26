# boxsv-mint — the dry-run mint path for Quantum-Sealed Boxes

**Nothing is sent.** This tool plans and builds the transactions that create and seal a Quantum-Sealed
Box, checks each one against the pinned compiled contract in the Script VM, and writes a public plan
with the fee bill. It has no broadcast code, imports no network module, and no command sends anything
anywhere. The funded path is a later slice, after the owner has seen the plan and the fee bill.

## For the owner, in plain English

Creating one Box takes two transactions: a **deposit** (the issuer's ordinary wallet key pays; the Box
is born with the issuer wallet's key as its owner) and a **seal** (the issuer wallet's one-time quantum
key signs; the manifest hash of what is inside goes on chain). A third, optional transaction puts the
Box **on sale** at a price. This tool does all of that on paper with throwaway keys and checks that the
contract accepts every byte. What you get is:

- the exact fee bill at the rate you name, per Box and in total, and the one coin the issuer wallet
  must hold before a real run;
- every Box ID, every key ID, every transaction id, an **intent hash** (wallet-independent: what a real run of the same mint must reproduce) and the **plan hash** and file hash of this exact build (what the owner of a real run approves, after that run has built and signed once; nothing is rebuilt afterwards);
- a `verify` command that re-checks a built plan without any key, as a second pair of eyes.

For the 201 launch Boxes of `BoxSV Country` this tool measured, at 1 sat/byte (testnet descriptor,
disposable keys, 2026-12-25):

| | deposit + seal | deposit + seal + list at 1.5 BSV |
|---|---:|---:|
| transactions | 402 | 603 |
| fees | **0.276 BSV** (27,608,757 sats) | **0.477 BSV** (47,722,425 sats) |
| the one coin the issuer wallet needs | 0.282 BSV | 0.485 BSV |

The deposit + seal figure equals the estimate on dogfood-wallet issue #4 exactly. Every transaction of a
full 201-Box dry run was accepted by the pinned contract in the Script VM. **None of this proves anything
about mainnet**: miner policy for ~100 KB transactions, the fee rate that clears, and block timing are
unverified until the canary Box (launch gate G5).

**A mainnet descriptor for `BoxSV Country` does not exist yet**, because its issuer id derives from the
owner's BoxSV issuer identity key, which has not been created (`tools/issuer-key`). This tool does not guess one: run it without
`--descriptor` and it says so.

Nothing is sent.

The design, with every number's source and the open product questions, is in `DESIGN.md`.

## Commands

From the repository root, in a **temporary folder** (the keys are disposable and never funded; delete
the folder afterwards):

```
# 1. a disposable issuer wallet in a temporary workdir (a password file is created beside it)
bun run tools/boxsv-mint/src/cli.ts wallet create --workdir <dir>

# 2. the quotes: sizes, fees, coins, key IDs, Box IDs - signs nothing
bun run tools/boxsv-mint/src/cli.ts plan  --workdir <dir> --descriptor <file> --content <file> \
     --boxes 1-3 --box-value 1000 --fee-rate 1            # [--list-price 150000000]

# 3. the build: every transaction built with disposable keys and checked in the Script VM
bun run tools/boxsv-mint/src/cli.ts build --workdir <dir> ...the same flags...

# 4. the second pair of eyes: no key, no wallet; with --descriptor/--content it also compares the files' hashes
bun run tools/boxsv-mint/src/cli.ts verify --plan <dir>/build.json [--descriptor <file>] [--content <file>]
```

| flag | meaning |
|---|---|
| `--workdir` | a temporary folder: the disposable wallet, the key ledger and the plan files live here |
| `--descriptor` | the collection descriptor bsv-vault-box `vault/qps2/collection.js` writes (`boxsv-qps2-collection` v1). Tests use `test/fixtures/g3-testnet.json` |
| `--content` | the public content manifest of the Boxes, format `boxsv-mint-content` v1 (below) |
| `--boxes` | Box numbers and ranges, `1-3,7`; or `--from <n> --to <n>` |
| `--box-value` | the value of the Box at deposit, in sats. Required: the launch value is an open product question (the rehearsal used 1,000) |
| `--fee-rate` | sats per byte, `1` or `sats/bytes`. Required: only 1 sat/byte was ever measured |
| `--list-price` | when given, a list move per Box at this price in sats, paid to the issuer's own address |
| `--seller-hash160` | another payout address for the list (default: the issuer wallet's) |
| `--first-line` | the issuer wallet's key line of the first Box (default 0; Box n sits on line `firstLine + n − 1`). Every line must be inside the wallet app's search window `[--wallet-next-line, +1,024)`, or the mint is refused: the app would never find the Boxes |
| `--wallet-next-line` | the issuer wallet's key counter, the first line it has not issued (default 0) |
| `--split-outputs` | coin outputs per split transaction (default: all in one) |
| `--password-file` | the wallet's password file (default `<workdir>/password.txt`) |

Outputs: `<dir>/plan.json` + `plan.md` from `plan`; `<dir>/build.json` + `build.md` from `build`. The
JSON is the public plan (`boxsv-mint-plan` v1): the collection, the content file's hash, the parameters,
the never-funded root coin, the split(s), every Box with its key IDs and contentRef, every move with its
transaction bytes, size, fee, coin and Script VM result, the totals, and `planHash` (SHA-256 of the
canonical plan). The markdown is the same for reading. Exit codes: 0 did what it says; 1 stopped, and
said where and why; 2 the arguments were not understood.

## Inputs

**The collection descriptor.** Every field is checked against the rules `collection.js` derives or
asserts: the issuer id from the stored issuer input (a public key's hash, a test label's hash, or the
fixture's literals), the collection id from (issuer id, name, size), the sample Box IDs, the offsets, the
Classic pin, and the compiled contract this repository carries (`testdata/boxsv/qps2box.json`, by md5,
network, ids and masked template hash). A test issuer identity is refused on network 02. A fixture
collection's Box IDs are the suite's literals, so only its sample Boxes can be planned.

**The content file, `boxsv-mint-content` v1.** One entry per Box, each listing the files inside the
Box with their SHA-256 and size:

```json
{
  "format": "boxsv-mint-content",
  "version": 1,
  "collection": { "collectionId": "<hex32, must match the descriptor>" },
  "boxes": [
    { "n": 1, "label": "Iceland",
      "files": [ { "path": "iceland/model.glb", "sha256": "<hex64>", "bytes": 123456 } ] }
  ]
}
```

`contentRef(n)` = SHA-256 of the canonical JSON of `{ "collectionId", "number": n, "files": [{ "bytes",
"path", "sha256" }] sorted by path }` (the wallet core's `canonicalJson`). The label is not hashed.
Rules: at least one file per Box; clean POSIX relative paths; no duplicate path or Box number; the
collection id must match the descriptor. **What a launch Box's manifest should list is an open product
question** — this format is a proposal.

## Rules the tool keeps

- **Nothing is sent.** No broadcast code, no network import (a test scans every runtime file and the
  core modules it uses). A `--broadcast`/`--send` flag or a `send` command is "not understood".
- **No real key.** The wallet is a disposable file with its own magic (`BOXSV-MINT-DISPOSABLE`), sealed
  under a password; it is not a `.boxw` wallet backup and is never funded. No secret appears in any
  output file or line (tested).
- **The wallet core builds every transaction**: `planMove`, `quoteMove`, `executeGenesis`,
  `executeOwnerMove` with the `KeyLedger` and `deriveBoxKey`. A plan that does not re-derive byte for
  byte is refused; a fee above the quote is refused.
- **Every built transaction is checked in the Script VM** against the pinned compiled contract
  (`src/boxsv/core/vm.ts`). A rejection stops the build; the key that signed stays archived, never signed
  again.
- **A one-time key signs once, for one wallet.** `build` runs once per workdir; a second run is refused
  by the ledger. The ledger is bound to the wallet it was opened with (a marker under `keys/` names
  the wallet's fingerprint); another wallet in the same workdir is refused. Use a new workdir and a
  new disposable wallet to run again.
- **One coin per move.** Each transaction spends one P2PKH coin of exactly `fee + 1,000` sats (+ the Box
  value for a deposit), made by the split; the change comes back to the issuer.
- **A plan is never overwritten.** `verify` recomputes the plan hash: one byte changed anywhere and
  it is refused. A file changed *and* re-hashed is not caught by the hash; it is caught by the Script
  VM and the state checks, and by `--descriptor`/`--content`, which compare the inputs' hashes.
- **Two hashes mean two things.** The *intent hash* is wallet-independent (collection, contract,
  content file, parameters, per Box the line, boxId and contentRef): a dry run and a funded run of
  the same mint share it. The *plan hash* covers the signed bytes, the key IDs, the wallet
  fingerprint and the timestamps, so it is unique to one build with one wallet and cannot be
  reproduced by a later run. A funded run therefore builds and signs once, prints the hash of the
  file it wrote, and the owner approves that exact value; `build` prints both here to show the rule.
- **Mainnet**: a network-02 descriptor is dry-run like any other, and the tool says it is a dry run on
  mainnet. It reads no real issuer key; the issuer identity key never enters this tool.
- **Lines the wallet app can find.** The wallet app binds a Box by trying every key line it issued and
  the 1,024 lines beyond its counter. The tool refuses a `--first-line` outside that window. Note the
  larger gap: the app binds only over the owner sequence the *device* recorded, and this tool (not the
  app) makes the deposit and the seal, so the Boxes this path mints would show as **locked** in the
  issuer's wallet app until the funded mint writes into the real wallet container or the app walks the
  chain to genesis (DESIGN.md §8, §7.11).

## Tests

```
bun test tools/boxsv-mint
```

53 tests: three Boxes built with every move accepted by the pinned contract; the Box states as the
mint sequence says; totals equal to the per-move sums; the plan hash; tampered seals rejected by the
contract **at the named check** — one flipped bit in a signature push dies at *Lamport bit <element>*,
in a public-key element at the *Lamport key id* check, in the `target` witness at *a Lamport bit*, in
the `manifest` witness at the *outputs rebuild*, each the same check the core's own evidence vectors
(N26, N06/N07/N27, N22, N24) record; a changed ABI selector byte is a parse error; a tampered plan
refused by `verify`; a sale offer; plan versus build; the fixture collection; the descriptor, content,
Box-number and argument refusals; the one-time-key rule; no network import; no secret in any output;
the launch collection's missing descriptor named; the intent hash shared by two wallets; key lines
outside the wallet app's search window refused; a plan edited and re-hashed refused by the checks
behind the hash (key IDs, line, files, fee, totals, a coin spent twice, the Box list, the signer),
another descriptor or content file refused by hash; the ledger bound to its wallet; the no-network
scan walking every runtime file against an allowlist. This proves the pinned contract refuses a changed
seal; it proves nothing about a node's policy.

Typecheck: `bunx tsc -p tools/boxsv-mint/tsconfig.json` (also part of `bun run typecheck`).

## Limits

Dry run only. No mainnet descriptor exists. Miner policy, relay policy, fee rate and timing on mainnet
are unverified. There is no funded path. The disposable wallet is not a backup format. Certificates of
Authenticity are not built. The dry run performs none of the chain reads the protocol demands before a
real signature; the funded slice must (DESIGN.md §7). The issuer's wallet app would show the minted
Boxes as locked until the funded mint writes into the real wallet container or the app walks the chain
to genesis (DESIGN.md §8).
