# G3 testnet rehearsal harness

A stand-alone, **non-shipping** tool that takes one real Box (box 1 of the pinned testnet collection)
through its lifecycle on the BSV **test** network. Every transaction is built by the wallet core's own
code (`executeGenesis`, `executeOwnerMove`, `executeClaim`, `quoteMove`, `planMove`, `KeyLedger`,
`deriveBoxKey` in `src/boxsv/core`), checked against the pinned compiled contract in the Script VM, and
sent exactly once. The desktop app cannot do this yet (it recognises the network-0 fixture collection
only and has no mint tool); this harness is what the G3 gate rehearses with.

It changes nothing under `src/`, `desktop/` or `testdata/`: it imports the library and pins, in one
file (`src/collection.ts`), the collection it rehearses.

```
bun run tools/g3-rehearsal/src/cli.ts <command> --workdir <dir> --password-file <file> [...]
```

Run it from the repository root after `bun install`. One command is one process; nothing secret is
kept in memory across commands.

## The rules it keeps

- **Test network only.** Any other network is refused before a single request is made.
- **A transaction is sent exactly once.** The only sender is `WocReader.broadcast`. A broadcast is
  never retried and nothing is sent a second time, whatever the node answered. A refusal the node
  proves (HTTP 400/401/403/404/413/429) means nothing was accepted. Anything else (HTTP 500, a dropped
  connection, an unreadable acknowledgement) is *unclear*: the bytes may be on the chain, so the step
  is only ever followed from the chain afterwards, never resent.
- **A Box owner key signs once.** Owner moves are signed under the wallet core's `KeyLedger` (in the
  workdir). Before signing, the key this wallet derives for the Box's on-chain generation must equal
  the `owner` the chain shows; otherwise the wallet does not hold the Box and nothing is signed.
- **The chain gates every signature.** The Box output must be answered `unspent`, and the transaction
  holding it must have at least 6 confirmations (default of `--min-confirmations`), before anything is
  signed; the outpoint is read once more right before the bytes leave.
- **The fee input is the largest confirmed P2PKH output of the acting wallet's own key.** It is always
  a single output: the harness never merges coins. The unspent list is not trusted on its own: every
  candidate is read back from its transaction, and it counts as confirmed only through its block height
  or by asking the transaction's status. A 1-sat output is never used, nor an output whose script is
  not that key's P2PKH (checked byte for byte with `isP2pkh`), nor one that is not in a block, nor one
  the chain does not answer `unspent` for (the live testnet list kept naming an output that another
  transaction had already spent), nor one whose value the list got wrong. Fee rate 1 sat per byte; the
  input must also leave 1,000 sats of change.
- **The pinned contract must accept the transaction** in the Script VM (the check `interop.test.ts`
  makes) before it is broadcast.
- **Only public facts are printed or written**: addresses, key IDs, transaction ids, sizes, fees. No
  key, seed, WIF or password is ever printed, logged or written in clear.

Exit codes: `0` the command did what it says (a step: `applied`); `1` it stopped, and said where and
why; `2` the arguments were not understood.

## Commands

| Command | What it does |
| --- | --- |
| `init` | Creates the three sealed wallets and `state.json` in the workdir. Prints the three testnet addresses and amy's and ben's first key IDs. Never replaces an existing wallet: use a new workdir. |
| `addresses` | Prints the three testnet addresses, for the faucet request. |
| `fund-split --amy <sats> --ben <sats>` | The issuer pays amy and ben with plain P2PKH outputs (at least 1,000 sats each): the first, small, ordinary transaction of the rehearsal. |
| `step --wallet <issuer\|amy\|ben> --action <deposit\|seal\|transfer\|open\|withdraw\|reseal\|addValue\|list\|delist\|claim> [--amount N] [--to-hash160 H] [--genesis <txid>] [--min-confirmations N] [--watch-timeout <seconds>]` | One transition of the Box. `deposit` is the issuer's; every other action is amy's or ben's. |
| `status [--genesis <txid>]` | Every recorded transaction with its confirmations, block height and hash, and its explorer link; and the Box's current outpoint and state as the chain shows them. |

`step` options: `--amount` (list, withdraw, addValue) and `--to-hash160` (list, withdraw) override the
journey values below. `--watch-timeout` (default 10,800 seconds) is how long the command follows its own
transaction before it stops and reports; it polls about every 60 seconds.

## One step, in this order

A refusal names the letter where it stopped. From (c) on, the attempt is a row in the evidence.

| | | Stops when |
| --- | --- | --- |
| a | The backup file is opened with the password. | The password is wrong, or the file is damaged, or the action is not this wallet's. |
| b | The Box's current outpoint is read: from `state.json`, or by walking the chain from the deposit transaction (`--genesis`). | An earlier step is not applied yet, or nobody recorded where the Box is. |
| c | The transaction holding the Box is fetched, must hash to its id (`parseChainTransaction`), and its output must be an official Box of the pinned collection (`parseBoxScript` + `recogniseBox`). | It is not. |
| d | Chain gate: `outpointSpendStatus` must answer `unspent`, with enough confirmations; for an owner action the on-chain owner must be this wallet's derived key. | The outpoint is spent, or the owner is another key. Nothing is signed. |
| e | The fee input is chosen (rules above). | No confirmed output can pay the fee plus 1,000 sats of change. |
| f | The transaction is built with the core's executors; an owner move signs under the key ledger. | The wallet policy refuses the plan, or the key was already used on this device. |
| g | The built transaction is run against the pinned contract in the Script VM. | Rejected: nothing is broadcast. An owner key that signed stays used. |
| h | The outpoint is read once more, the pending record is written, the bytes are sent once, then the ledger grant is released. | The outpoint is no longer unspent, or the node provably refused. |
| i | The watch (`startWatch` + `watchSpend`) follows the transaction until it is applied, ends in a terminal failure, or the timeout passes. | Not applied when the timeout passes: nothing is resent; run the command again later. |
| j | One evidence row is appended. | |

## The journey

`deposit` gives the Box 1,000 sats. `seal` uses as manifest the SHA-256 of the UTF-8 text
`BoxSV G3 rehearsal - Genesis (testnet rehearsal) Box 1`; `reseal` appends ` - seal 2`. `list` asks
2,500 sats, paid to the listing wallet's own address; `withdraw` pays 500 sats to the owner's own
address; `addValue` adds 1,000 sats. `transfer` moves the Box to the same wallet's next key, which is
every Box transaction's rule: each one rotates the owner key.

The order the tests script, with the size and fee of each transaction as the pinned contract and the
core's builder produce them (so, at 1 sat per byte, what the live run costs):

| Step | Wallet | Action | Bytes | Fee (sats) |
| --- | --- | --- | --- | --- |
| 0 | issuer | fund-split | about 260 | about 260 |
| 1 | issuer | deposit | 37,295 | 37,296 |
| 2 | amy | seal | 100,056 | 100,061 |
| 3 | amy | transfer | 100,055 | 100,061 |
| 4 | amy | open | 100,055 | 100,061 |
| 5 | amy | reseal | 100,056 | 100,061 |
| 6 | amy | list | 100,059 | 100,064 |
| 7 | amy | transfer (of a listed Box: the D22 check) | 100,056 | 100,062 |
| 8 | amy | list | 100,058 | 100,064 |
| 9 | ben | claim (pays amy 2,500 sats) | 74,689 | 74,694 |
| 10 | ben | open | 100,055 | 100,061 |
| 11 | ben | withdraw | 100,091 | 100,097 |
| 12 | ben | list | 100,058 | 100,064 |
| 13 | ben | delist | 100,056 | 100,062 |
| 14 | ben | addValue | 100,057 | 100,063 |

About 1.31 million sats of fees in all: amy pays about 0.70 million, ben about 0.58 million plus the
2,500 sats of the claim and the 1,000 sats `addValue` puts into the Box, the issuer about 40,000. Fund
amy and ben with at least 1,000,000 sats each, all in the one payment `fund-split` makes. The issuer
needs one confirmed output of at least about 2,040,000 sats: the two payments, the fees, and 1,000 sats
of change after each of its two transactions.

## Files in the workdir

- `issuer.g3bak`, `amy.g3bak`, `ben.g3bak`: the harness backups. A file is a 126-byte header and an
  AES-256-GCM sealed payload under a key derived from the password with scrypt (N = 2^17, r = 8, p = 1,
  16-byte salt). The header starts with the magic `G3-REHEARSAL-BACKUP` and carries the wallet (issuer,
  amy or ben), the scrypt cost and the lengths; every clear header byte is bound to both tags. This is
  **not** the product's `.boxw` format and the product cannot read it. The issuer holds one pay key;
  amy and ben hold a pay key and a 32-byte `boxSeed` from which every Box key is derived
  (`deriveBoxKey`).
- `state.json`: public facts only (transaction ids, step numbers, the Box's outpoint, the generation at
  which a wallet's key line starts, and the pending step if one is not applied yet).
- `evidence.json` and `summary.md`: one row per step, the same rows as a table in the markdown.
- `keys/`: the wallet core's key ledger, the record of every key this device signed with.
- The password file: whatever path `--password-file` names.

An evidence row: step number, wallet, action, generation before and after, txid, bytes, fee sats, sats
per byte, spent outpoint, fee outpoint, the signing key ID and message digest, the Script VM result,
the broadcast outcome and its text, the first-seen time, block height and hash, confirmations, the
watch status, the explorer URL (`https://test.whatsonchain.com/tx/{txid}`), the key ledger's state for
the key, and the outcome. For a step that moves a listed Box the row also carries the **D22 check**:
the successor Box's state read from the chain after `applied`, and whether its price and seller hash
are both zero (a move ends the listing).

## The lost-device drill

The state file is a cache; the chain and the backups are the truth. With only the three backups and
the password:

```
bun run tools/g3-rehearsal/src/cli.ts status --workdir <dir> --password-file <file> --genesis <deposit txid>
bun run tools/g3-rehearsal/src/cli.ts step --workdir <dir> --password-file <file> --wallet ben --action open --genesis <deposit txid>
```

`--genesis` walks the Box forward from the deposit transaction with the spent lookup, binds amy's and
ben's key lines by comparing key IDs with the owners the chain shows (compare only: nothing is
revealed or signed), and rebuilds `state.json`. A missing or damaged state file is replaced by what
the chain shows; without `--genesis` a damaged one is refused rather than read as empty. A pending
record is dropped by a recovery: the chain says where the Box is, and the key ledger still keeps a key
from being signed twice.

## Tests

Offline: a scripted WhatsOnChain (no socket), a fake clock, temp dirs, disposable never funded keys.

```
bun test tools/g3-rehearsal
```

- `test/harness.test.ts`: `init` writes sealed files and prints no secret; the backup format refuses a
  wrong password, a damaged file, a flipped header byte and any other scrypt cost before it returns a
  secret; the unspent answer is read in each shape and refused when malformed; mainnet is refused
  before a single request; the command line refuses what the rehearsal does not do; `status`.
- `test/lifecycle.test.ts`: the whole journey through every command, deposit to addValue, including
  the claim and the D22 check row, with each transaction accepted by the real pinned contract in the
  real Script VM; the lost-device drill; a damaged state file.
- `test/refusals.test.ts`: a spent outpoint; too few confirmations; a wallet that is not the on-chain
  owner; a 1-sat, Box-shaped, foreign, unconfirmed, misstated or unreadable output never chosen as the
  fee input; a fee input that cannot pay the fee plus change; a Script VM rejection means no broadcast
  call, and the key that signed is never signed with again; a broadcast is sent exactly once when the
  node answers HTTP 500, not at all, or HTTP 429; a throttled read is asked again after 30 s then 60 s;
  the pre-send read; a race; a watch that times out.

## What this harness does not prove

- **Relay policy.** The Script VM check is the consensus VM with the limits the research harness lifts
  (a 37 KB Box script is one script element); a node's standardness policy is not modelled. A
  transaction can be accepted here and still be refused by nodes.
- **The node's exact answers.** The shapes read are the ones the wallet's adapter already parses, plus
  the unspent list as a bare array of `{ height, tx_pos, tx_hash, value }` rows (also read wrapped in
  `result` or `unspent_outputs`, with optional `status`). The route the harness asks,
  `/address/{address}/unspent`, is no longer in the node's public documentation (which lists
  `/unspent/all`); read-only, it still answered that bare array while this was written, and nothing was
  sent to the node. Whether it also lists outputs that are not in a block is not known: such an output
  is skipped either way, because the harness does not spend from a list it has not read back.
  `WocReader.broadcast` posts `{"txhex": ...}`, which is what the node documents.
- **Timing.** How long six confirmations take on the real testnet is not measured here: the tests
  simulate a block every minute. Each step also waits at least 2 seconds between two requests to the
  node, about 25 requests a step.

## The live rehearsal, for whoever runs it

No test opens a socket and no transaction was broadcast while this harness was built. The only
requests sent to the node were four read-only GETs, to see whether the unspent route exists and what
it answers.

1. `bun install` at the repository root. Pick a workdir on a disk you trust and a password file you
   keep with the backups. Write your own passphrase into the password file first; if the file does not
   exist, `init` generates a random one into it.
2. `init`, then `addresses`. Send testnet BSV to the three addresses from a testnet faucet or another
   testnet wallet. Only the issuer needs coins of its own: one output of at least about 2,040,000 sats
   (several small payments do not add up for it, because the fee input is one output). Amy and ben are
   paid by `fund-split`.
3. When the issuer's output is in a block (the explorer's page for the address shows it), run
   `fund-split --amy 1000000 --ben 1000000`. While the output is not confirmed the command stops at
   (e) and says so; nothing is lost, run it again later. It sends once and does not wait.
4. When the payments to amy and ben are in a block, `step --wallet issuer --action deposit`, then the
   journey above one command at a time. A step that ends `applied` has waited for its own transaction;
   one that stops names the stage, and nothing is signed or sent past it. Check each row in
   `summary.md` and its explorer link.
5. Keep `evidence.json`, `summary.md` and the explorer links: they are what the G3 gate reads.
