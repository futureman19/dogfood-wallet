# G3 testnet rehearsal, run 1 (2026-12-10 22:14 to 2026-12-11 08:10 PST)

**One Box went through ten transitions on BSV testnet. Every transaction was built by the wallet
core's own code, checked against the pinned contract, broadcast exactly once and confirmed.** The
run was authorised by the owner's decision D24 ("Testnet go", bsv-vault-box#42 comment 7607722465):
test coins only, no mainnet, no issuer key, no launch name, no sale.

## What ran

- The harness in this folder at main `e0cf7c1`, driven by a stand-alone runner script that issues one
  command at a time and never retries (`runner.log` is its complete output). The runner script is not
  part of the repository; the harness commands are.
- Box 1 (`a569bb06…5550`) of the test collection `Genesis (testnet rehearsal)`, contract artifact
  md5 `db24a72b…`, fee rate 1 sat/byte. Each step waited for six confirmations of the transaction
  holding the Box before the next signature (the wallet's default).
- Three test wallets: the issuer (creates the Box), amy (first owner), ben (buyer). Each holds one
  seed sealed under a password in a harness-only file. This is not the product's wallet backup.

## The ten transitions

Every row: built, `Script VM: ACCEPTED by the pinned contract`, broadcast once, in a block, applied
after six confirmations. "To block" is minutes from broadcast to the block time the explorer
shows; "applied" is minutes until the harness marked the step applied (it checks once a minute).

| Step | Wallet | Action | Transaction | Bytes | Fee (sats) | Block | To block | Applied | Signed with |
|---|---|---|---|---|---|---|---|---|---|
| 0 | issuer | pays amy and ben | `bbf855c4…5439` | 259 | 261 | 1,774,066 | 1 | - | ordinary key |
| 1 | issuer | deposit (the Box is created) | `15060a4b…534a` | 37,296 | 37,296 | 1,774,070 | 2 | 40 | ordinary key |
| 2 | amy | seal | `346fd56a…0254` | 100,055 | 100,061 | 1,774,076 | 5 | 22 | amy key 0 `3056eae4…` |
| 3 | amy | list at 2,500 sats | `1db0407f…1774` | 100,058 | 100,064 | 1,774,082 | 16 | 71 | amy key 1 `d76be18e…` |
| 4 | amy | transfer | `b83b30dc…b555` | 100,056 | 100,062 | 1,774,088 | 8 | 69 | amy key 2 `138992ca…` |
| 5 | amy | list at 2,500 sats | `589e78f6…b665` | 100,058 | 100,064 | 1,774,094 | 15 | 79 | amy key 3 `c5769035…` |
| 6 | ben | claim (buys) | `66187acf…428f` | 74,688 | 74,694 | 1,774,100 | 13 | 32 | payment; no one-time key |
| 7 | ben | open | `e0eab13f…30d0` | 100,055 | 100,061 | 1,774,106 | 1 | 53 | ben key 0 `11fdfbc0…` |
| 8 | ben | withdraw 500 sats | `e1e828e3…3340` | 100,091 | 100,097 | 1,774,112 | 11 | 82 | ben key 1 `5a6534fe…` |
| 9 | ben | reseal | `84b01ef4…94d1` | 100,055 | 100,061 | 1,774,118 | 17 | 48 | ben key 2 `6c4339b7…` |
| 10 | ben | add 1,000 sats | `e60f0e53…b361` | 100,057 | 100,063 | 1,774,124 | 11 | 62 | ben key 3 `ee7f0aa8…` |

Full transaction ids are in `device-1-evidence.json` (steps 0 to 6) and `device-2-evidence.json`
(steps 7 to 10), and in `glm-chain-read.json`.

**Where the Box rests:** `e60f0e5380e243e7bc967b729d8c57230797c89d23b5fde3aec3e8d83800b361:0` - sealed
(seal 2), 1,500 sats, not listed, generation 9, owner `fc0ef79d…` (ben key 4, never used). The
explorer's spent lookup answers that the output is unspent (08:14 PST).

## What the run shows

1. **The G3 list on a real network:** pack, seal, transfer, open, withdraw - each broadcast and
   confirmed on testnet, with a fee measurement per transition (the table). List, claim, reseal and
   addValue were run as well.
2. **One-time keys on a real network.** Seven owner moves, each signed with a different key (amy 0 to
   3, ben 0 to 3). The chain named the key to use each time (the on-chain owner), no key signed
   twice, and every move installed the next key.
3. **"Once it's sold, they cannot take it back" (D22) on a real chain, twice.** The transfer (step 4)
   and the claim (step 6) each moved a Box that was listed at 2,500 sats. After each, the chain
   shows price 0 and a zero seller hash: the listing ended (`device-1-evidence.json`, field `d22`).
4. **A sale.** Ben's claim paid 2,500 sats to amy's address (output 1 of step 6, read on the
   explorer) and the Box became ben's: amy's keys no longer match the on-chain owner. The claimant
   signs no one-time key; the claim declares the key the Box will belong to and pays.
5. **The lost-device drill.** Before step 7 the work directory was reduced to the three sealed seed
   files and the password. The next command rebuilt the Box's history from the chain (six outputs
   since the deposit), worked out which wallet holds the Box and since which generation, and signed
   with ben key 0. Steps 7 to 10 were all made that way, on the second device.
6. **Miners took every transaction at 1 sat/byte,** including moves of about 100 KB whose one-time-key
   signature alone is 62.7 KB.

## Read again by the glm lane, independently of the harness

`glm-chain-read.json` is what WhatsOnChain's testnet API (the non-BoxSV explorer's own data)
answered at 08:14 PST, read by `glm-chain-read.py`: all eleven transactions are in blocks 1,774,066
to 1,774,124 with 8 to 65 confirmations, every size equals the size the harness measured, the claim
carries a 2,500-sat output, the withdrawal a 500-sat output, and the final outpoint is unspent. The
explorer's web pages (https://test.whatsonchain.com/tx/<txid>) show a human check to automated
visitors; they open for a person.

## Cost and time

- Fees: 912,784 sats for the ten transitions, 261 more for the funding payment. Deposit 37,296;
  owner moves 100,055 to 100,091; claim 74,688. All test coins.
- The Box itself: 1,000 sats at deposit, 1,000 after the sale, 500 after the withdrawal, 1,500 after
  addValue.
- 22 to 82 minutes per step: 1 to 17 minutes from broadcast to the block, 16 to 70 minutes from the
  block to six confirmations. In this period testnet made a block every 4 to 15 minutes on average
  (single gaps from 1 to 20 minutes), slower at night.

## What did not go smoothly (nothing was signed or sent twice)

- **Two stops before any signature (stage e).** Step 5: a read of a 100 KB transaction timed out.
  Step 7: the node answered HTTP 429. In both cases the evidence row says "stopped at (e)", nothing
  was signed, and a person read the row before the runner was started again at that step.
- **The watch could not read the standing of an unconfirmed transaction** (dogfood-wallet#47).
  After every broadcast it reported "could not say where the signed transaction stands" until the
  first block. It decided nothing on that and recovered each time at the first block.
- **The node's unspent list lagged** behind a spend for about a minute (dogfood-wallet#49); the
  fee-input rule that asks the outpoint directly was added before the run (PR #48).

## What this run does not prove

- Miner policy on mainnet (that is G5, the canary), or behaviour under other node software.
- The desktop app's own screens: the harness drove the wallet core, not the app.
- The product's wallet backup format: the drill used the harness's sealed seed files.
- Any fee rate other than 1 sat/byte, or a collection with more than one Box.
