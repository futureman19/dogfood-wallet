# The mint path of Quantum-Sealed Boxes — DESIGN (DRAFT 0.1)

Status: DRAFT 0.1, written by the glm build lane on 2026-12-25. Scope: how 201 Quantum-Sealed Boxes of the
collection `BoxSV Country` are created (deposit, seal, optional sale offer), what each transaction contains,
what the issuer wallet must fund, how fast it can run, and what must be true before one real sat moves.
The tool next to this note, `tools/boxsv-mint`, is the DRY RUN of that path: it plans, builds with
disposable keys, checks every transaction against the pinned compiled contract in the Script VM, and writes a
public plan. **Nothing is sent.** The funded path is a later slice.

Sources are cited by file; protocol files are in bsv-vault-box at `origin/master efa22f0` (read-only),
wallet files in this repository at `main 9b7f904`. Numbers the tool measured itself are marked
"measured by tools/boxsv-mint" with the command in Appendix A.

---

## 1. The mint sequence per Box, and who signs

One Box is one output of one transaction chain. At mint, each Box needs two owner-agnostic facts fixed in
advance: its `boxId` (derived from the collection, §2.2) and the issuer wallet's key line that will own it
(§1.2). Then two moves make it a sealed, sellable Box; a third puts it on sale.

| step | action (byte) | who signs | phase before → after | what changes in the Box state | source |
|---|---|---|---|---|---|
| 1 | deposit (00) | the **issuer's ordinary pay key** pays; no covenant input; no one-time key | genesis → PACKED | `gen=0`, `sealNo=0`, `contentRef=0`, `price=0`, `owner = K(N,0)` | G2.md §4 row "deposit"; `plan.ts` `GenesisRequest`; `build.ts` `executeGenesis` |
| 2 | seal (01) | the **owner**, i.e. the one-time key `K(N,0)` derived from the issuer wallet's seed | PACKED → SEALED | `sealNo := 1`, `contentRef := SHA-256(manifest)`, `owner := K(N,1)`, `gen := 1` | G2.md §4 row "seal"; derived-keys-spec.md §3.4 |
| 3 (optional) | list (07) | the owner, i.e. `K(N,1)` | SEALED → SEALED | `price := P`, `sellerHash := issuer payout hash160`, `owner := K(N,2)`, `gen := 2` | G2.md §4 row "list" |

The Box state itself is the continuation tail of the lock script
(`00 | 0x20 owner | phase | sealNo | gen | 0x20 contentRef | price | 0x14 sellerHash | state-length LE32 | 00`,
G2.md §2; parsed by `state.ts` `parseBoxScript`). Every owner move must be built from the **spent** script's
code region (`successorScript`, G2.md; a fresh constructor is rejected — rehearsal refusal N18), so the
sequence is strictly ordered: the seal cannot exist before the deposit is a real transaction.

### 1.1 Why the issuer pays the deposit but signs nothing with a one-time key

The deposit is the only Box transaction without a covenant input (G2.md §4: "issuer (ordinary key; no
covenant input)"). The Script does not know the issuer there; `owner = target32` is a witness value the
issuer chooses, and the builder's rule (not a Script rule) is that `target32` is the key ID of the wallet
that will own the Box (`depositState`, `state.ts`). The deposit therefore costs one ECDSA signature on a
P2PKH input and nothing else; it is repeatable and carries no one-time-key risk.

### 1.2 Which key line owns a minted Box, and how the owner key is derived

At mint the owner is the **issuer's own wallet**. The protocol says a Box arrives on a wallet's *receive
key* `K(N,0)` where `N` is the wallet's line counter, and from then on the key that owns the Box at
on-chain generation `g` is `K(N, g − startGen)` with `startGen = 0` for a minted Box (derived-keys-spec.md
§3.4). Every owner move signs with `K(N, j)` and installs `K(N, j+1)`; `j` is in the Lamport message
(`plan.ts` `LamportMessageFields.gen`), so a signature for one generation can never be replayed at
another.

The keys come from the one audited function (derived-keys-spec.md §3.3; `derive.ts`):

```
keySeed(N, j) = HKDF-SHA-256(IKM = boxSeed, salt = "BoxSV/key/v1" ‖ u32le(N), info = "lamport" ‖ u32le(j), L = 32)
keyId(N, j)   = SHA-256(public[0] ‖ … ‖ public[511])            (deriveKeyId: compare only)
K(N, j)        = deriveBoxKey(boxSeed, N, j)                     (the signing key: derived only after the ledger reserved)
```

`boxSeed` is the issuer wallet's 32-byte seed — the same seed a buyer's wallet holds. Nothing about the
mint is special to the issuer: a Box minted on line N of the issuer's wallet is, to the protocol, a Box
that wallet received, and when it is sold the buyer's `claim` installs the buyer's own receive key (G2.md
§4 row "claim": no owner signature). The mint uses **one line per Box**: "One line belongs to one Box for
the life of the seed" (derived-keys-spec.md §5.3), and the spec's bind rule refuses a line already bound
to another boxId (§3.5, `LINE_CONFLICT`). The tool binds Box n to line `N = firstLine + (n − 1)` in Box
order (an engineering choice, §9; default `firstLine = 0`).

The issuer's **identity key** is a different key with a different job: its public key's hash is the
`issuerId` inside every Box script and it signs the Certificates of Authenticity (collection-identity.md
§2.1; G2.md §7). It signs no Box transaction, and this tool never reads it.

### 1.3 The key ledger and the chain gate

Every owner move is signed under the wallet core's `KeyLedger` (`ledger.ts`): reserve (durable) → derive →
sign → archive (durable). A key that has signed is never signed with again; a crash between reserve and
archive burns the key on the next open (`build.ts` `executeOwnerMove` doc comment). The dry run keeps the
signed keys in the state `signed` and never calls `release`, because `release` means "the bytes were handed
to broadcast" and in a dry run they are handed to nobody (verified by a test).

Before any real signature the protocol's chain gate applies (derived-keys-spec.md §6.2): the outpoint is
unspent with enough confirmations, the parent transaction is read back, the official Box with the same
`boxId` shows byte-equal script and value, the on-chain owner equals `K(N, j)`, and the ledger holds no
record for it. The dry run has no chain and performs none of these reads (it must not: no network). The
funded slice must perform all of them; the rehearsal harness already implements them step by step
(`tools/g3-rehearsal/README.md` row d).

## 2. What each transaction contains

### 2.1 Deposit (issuer's ordinary key pays)

- Input 0: one P2PKH output of the issuer's pay key (the fee coin). The core takes exactly one fee input
  (`Funding.input`, `build.ts`), never a Box-shaped output, and leaves ≥ 1,000 sats change
  (`MIN_CHANGE_SATS`).
- Output 0: the Box — `genesisScript(template, boxId, depositState(K(N,0)))`, value `V` (§2.4).
- Output 1 (if any): P2PKH change to the issuer (`changeHash160`, default the fee input's own address).
- Size: 37,294–37,296 bytes (measured by tools/boxsv-mint over 201 Boxes, Appendix A). The variance is
  the ECDSA DER length of the P2PKH fee input's unlock (`P2PKH_UNLOCK_BYTES` 107 at its widest; a DER
  signature is 71 or 72 bytes), the only signed part; the rehearsal's single deposit was 37,296 bytes
  (`tools/g3-rehearsal/evidence/2026-12-10-run-1/README.md`).

### 2.2 Seal (the owner signs; `contentRef` goes in)

- Input 0: the Box output of the deposit (a 37,093-byte lock script as one script element; its unlock
  is 62,716 bytes in 778 chunks — the Lamport signature, the 512 public elements and the code region
  are pushed in ≤ 520-byte pieces; measured by tools/boxsv-mint via `verifyInVm(...).inputs`, Appendix A).
  `vm.ts` lifts the element-size limits for this, which is exactly what node policy may not do (§5.3).
- Input 1: the fee coin (P2PKH, issuer).
- Output 0: the successor Box, built from the spent script's code region
  (`successorScript`), state `{owner: K(N,1), phase: SEALED, sealNo: 1, gen: 1, contentRef, price: 0}`.
- Output 1: change.
- The Lamport message (G2.md §3; `plan.ts` `message`): `network, boxId, gen, action, role, target`; its
  SHA-256 is the 256-bit digest the one-time key signs (`message.ts`).
- Size: 100,054–100,055 bytes (measured over 201 Boxes; the rehearsal's seal was 100,055 bytes).
- `contentRef` is the only field the mint decides by hand: see §3.

### 2.3 List (optional sale offer)

Same shape as the seal, signed by `K(N,1)`, installing `K(N,2)`; `price := P` and
`sellerHash := hash160(issuer payout address)` are witness values (`MoveRequest.amount`, `.payHash160`).
A buyer's later `claim` must pay exactly `P` sats to `sellerHash` (G2.md §5). This tool quotes a list at
100,068 sats at 1 sat/byte (the quoted upper bound of its shape); the rehearsal's one list was 100,058
bytes for a 100,064-sat fee (evidence README). A listing ends with any later move (G2.md §4 after the
table), so a list is only worth its fee when the sale is meant.

### 2.4 Value `V` inside the Box at deposit

The wallet policy caps `V` at 2^31−1 sats (`plan.ts` `MAX_BOX_VALUE`, a policy the caller may lower;
the Script's int arithmetic is what bounds any value, G2.md §5) and the Script requires `V ≥ 1` (G2.md §5).
Fees are never deducted from `V` (ibid.). The rehearsal deposited **1,000 sats** per Box (evidence README
step 1: output 1,000 sats). The launch value is an **open product question** (§10): the Box's value is
what a buyer receives inside the Box and what a `withdraw` can later take out; 1.5 BSV is the sale
*price* (paid by the buyer's claim, G2.md §4 row "claim"), not necessarily the value inside the Box.

### 2.5 Key IDs in the plan

The public plan records, per Box, `K(N,0)`, `K(N,1)`, `K(N,2)` (`deriveKeyId`, compare only), the
`targetKeyId` each move installs, the key that signed (`receipt.lamport.keyId`, `build.ts`) and the
message digest it signed. Key IDs are public facts (SHA-256 of 512 public elements).

## 3. The content manifest: what is defined and what is not

**Defined by the protocol.** `contentRef` is "SHA-256 of the canonical content manifest of what is inside
this seal" (VAULT-0005-quantum-sealed-box.md lines 43, 47; `plan.ts` `manifestHash` doc; `coa.ts:48`
"SHA-256 of the canonical content manifest this certificate attests"). It is set by `seal`
(`contentRef := manifest hash`, witness), kept by `transfer`/`open`/`list`, and replaced by `reseal` under
the partial-withdrawal rule (G2.md §4). A sealed Box must have `contentRef ≠ 0` (VAULT-0005 lines 79–84).

**Not defined by the protocol.** Which files a country Box's manifest lists; the manifest's schema; the
canonicalisation (key order, whitespace, encoding); whether the Box's name, number or collection are part
of the hashed manifest; whether file sizes are included; how the art pipeline produces the file hashes.
The wallet core passes `manifestHash` as an opaque 32-byte hex argument (`desktop/src/main/service.ts`
lines 415, 1019–1023, 1080, 1113, 2664). bsv-vault-box's root `manifest.js` (`manifestRoot =
sha256(canonicalSerialize)` over odds/pack tables) belongs to the **ordinary-seal** draw-at-open design and
is not reused here; nor are `mint/` and `launch/mint/`.

**What this tool defines (an engineering decision, §9), format `boxsv-mint-content/v1`:**

```
manifest(n)  = canonicalJson({ "collectionId": <hex32>, "number": n,
                               "files": [ { "bytes": B, "path": P, "sha256": H }, … sorted by path ] })
contentRef(n) = SHA-256(utf8(manifest(n)))
```

`canonicalJson` is the wallet core's (`bytes.ts`: sorted keys, no whitespace, integers only). The
collection id and the Box number are inside the hashed manifest, so the same files committed for another
Box or collection never share a `contentRef`. The content file carries sha256 **values**; the tool does
not read the art. Rules the tool enforces: one entry per Box number; at least one file per entry (an
empty manifest would seal nothing); clean POSIX relative paths; no duplicate path; lowercase hex.
`label` is metadata outside the hash. **What goes into a launch Box's manifest is an open product
question** (§10).

## 4. Funding: how many coins the issuer wallet needs

### 4.1 The coin rule

A move's fee input is **one** confirmed P2PKH output of the issuer's pay key; the rehearsal never merges
coins (`tools/g3-rehearsal/README.md`, fee-input rule: largest confirmed P2PKH output, verified against
its parent transaction, single output, 1,000 sats change). Each move therefore needs its own coin of
`fee + 1,000` (+ `V` for a deposit). The fee is quoted on the longest transaction of its shape
(`quoteMove` → `settle`, `build.ts`: placeholder unlocks at their widest, change output present) and the
executor refuses a fee above the quote (`maxFeeSats`), so the coin is sized exactly and the change is
exactly 1,000 sats.

### 4.2 The split

One ordinary P2PKH transaction (or a few, `--split-outputs`) turns the issuer's one funded coin into the
exact coins: output 0 is the change back to the issuer, outputs 1..k the coins. No Box input, no one-time
key, only the pay key signs. Measured by tools/boxsv-mint for 402 coins (deposit + seal × 201): **13,861
bytes, fee 13,862 sats at 1 sat/byte**; for 603 coins (with list): 20,696 sats (plan quote). In a funded
run the split must confirm (6 confirmations, §5.1) before the first deposit can spend from it.

### 4.3 The bill for 201 Boxes at 1 sat/byte (measured by tools/boxsv-mint, Appendix A)

| | without a list | with a list at 1.5 BSV |
|---|---:|---:|
| moves | 402 | 603 |
| deposit fees | 201 × 37,296 = 7,496,496 | same |
| seal fees | 201 × 100,061 = 20,112,261 | same |
| list fees | — | 201 × 100,068 = 20,113,668 (quoted by this tool; the rehearsal's list fee was 100,064) |
| **move fees** | **27,608,757 sats (0.276 BSV)** | **47,722,425 sats (0.477 BSV)** |
| split fee | 13,862 | 20,696 |
| Box values inside the Boxes (V = 1,000 sats, the rehearsal's) | 201,000 | 201,000 |
| change returned to the issuer (1,000 per move + 1,000) | 403,000 | 604,000 |
| **one confirmed coin the issuer wallet must hold** | **28,226,619 sats (0.282 BSV)** | **48,548,121 sats (0.485 BSV)** |

The move-fee total without a list equals the estimate of dogfood-wallet issue #4 comment 8025322365
(27,608,757 sats = 201 × (37,296 + 100,061)) exactly: the estimate used the rehearsal's steps 1–2 and
this tool's quotes reproduce them byte for byte. Every Box cost exactly 137,357 sats (deposit + seal) in
the 201-Box build. The list adds 20,113,668 sats ≈ **0.201 BSV** for 201 Boxes, inside the brief's
"roughly 0.20 to 0.24 BSV". The 402 signed transactions total 27,607,356 bytes — 1,401 bytes under the
quoted budgets (2 to 7 bytes per move), which the miner receives. Why each seal is 6 to 7 bytes under its
quote: the fee is quoted on a frame whose change-amount witness int is at its widest (9 bytes,
`WIDEST_INT` in `build.ts`) and 1,000 sats encodes in 3 bytes, a difference of 6; plus the DER length of
the P2PKH fee input's signature, 0 or 1 byte. A deposit has no witness int to quote wide: it is 0 to 2
bytes under its quote, from the DER length alone.

These are fees at the only rate ever measured, 1 sat/byte. The mainnet rate is unverified (§5.3); the
owner's D12 rule says the checkout fee is dynamic (rate × measured size × moves covered, SKILL.md D12),
which applies to what the *buyer* pays later, not to the issuer's mint bill.

### 4.4 What the issuer does NOT pay

Per the launch terms of 2026-12-23 buyers pay the miner fees (SKILL.md "Launch terms"; mainnet brief,
issue #4 comment 8023631516: the issuer's costs are the mint). D10/D13 (SKILL.md) say a network fee charged
at checkout funds a fee-allowance output "attached to each Box at mint, locked to the buyer's own key".
That allowance is **not built here**: at mint the buyer is unknown, so an output locked to the buyer's key
cannot be created by the mint run. This is an open product question (§10); it changes the funding bill
(allowance × 201) and the deposit's shape.

## 5. Pacing and order

### 5.1 The confirmation waits

Each owner move needs the transaction holding the Box to have **6 confirmations** before a one-time key
signs (`tools/g3-rehearsal/README.md`: "at least 6 confirmations … before anything is signed";
derived-keys-spec.md §6.2 chain gate), and the fee coin must be confirmed too. So a Box chain is three
sequential rounds after the split: split → (6 conf) → deposits → (6 conf) → seals → (6 conf) → lists.
The rehearsal measured 22 to 82 minutes per step on **testnet** (1 to 17 minutes to a block, 16 to 70
minutes to six confirmations; blocks every 4 to 15 minutes on average, slower at night; evidence README
lines 82–84). For the mint that is roughly 3 × (1–2 h) ≈ **3 to 6 hours of waiting** if mainnet behaves
like testnet — **unverified**: no mainnet block cadence is measured in any source named here.

### 5.2 How many Box chains can run in parallel

The chains are independent by construction: different `boxId`s, different key lines, different fee coins,
no shared input. Nothing in the protocol serialises them. So the 201 deposits can all be built, checked
and (in a funded run) sent in one round; then 201 seals; then 201 lists. Parallelism is bounded by:

- **key derivation and signing**: trivial. The dry run built and VM-checked all 402 moves in 46 s
  (measured, Appendix A).
- **the node API**: about 25 reads per step at ≥ 2 s between requests (rehearsal README, "Timing"): a
  funded run with the rehearsal's chain gate reads would need ~25 × 603 ≈ 15,000 requests; at 2 s each
  that is ≈ 8 hours of read time unless reads are batched per round. HTTP 429 happened once in the
  rehearsal (step 7; evidence README line 89; the harness asks again after 30 s then 60 s).
- **the mempool and the miners**: unknown (§5.3).

### 5.3 Miner-policy unknowns for many ~100 KB transactions — what is unverified

- **Standardness / relay policy.** The Script VM check is the consensus VM with element-size limits lifted
  (a 37 KB Box script is one script element; a seal's Box-input unlock is 62,716 bytes in 778 chunks,
  measured, Appendix A). A node's standardness policy is not modelled (`tools/g3-rehearsal/README.md`
  "Relay policy"; `src/boxsv/core/README.md` limits). The rehearsal's ten ~100 KB transactions were mined
  on **testnet** at 1 sat/byte (evidence README); **mainnet is G5, the canary** (evidence README "What
  this run does not prove").
- **Volume.** 402 moves are 27.6 MB of transaction bytes; with lists 47.7 MB. Whether mainnet miners take
  hundreds of 100 KB transactions in a few blocks, at 1 sat/byte, is not measured anywhere. A batched
  schedule (canary, then tens, then the rest) keeps the unknown bounded (§6).
- **Fee rate.** Only 1 sat/byte was ever used. The mainnet rate that clears in reasonable time is
  unknown; the plan scales linearly (`--fee-rate`).
- **Node software.** Behaviour under node software other than the one the rehearsal read is unverified
  (evidence README).
- **Ordinal rules.** Sat-ordering rules for a value-carrying output are unverified (G2.md §5, last
  line); the Box carries `V ≥ 1` sat, and a 1,000-sat Box is an ordinal range like any other output.

## 6. Canary first (launch gate G5)

bsv-vault-box issue #42 defines G5 as the mainnet canary: "one box, trivial value, owner-approved". Plan:

1. **Before anything is real**: the owner creates the BoxSV issuer identity key himself
   (`tools/issuer-key`, PR #69), glm derives the mainnet descriptor with `collection.js --network 02
   --name "BoxSV Country" --size 201`, and the owner fixes the open product questions (§10).
2. **Dry run on the real descriptor** with this tool: `plan`, then `build`, then `verify`, over all
   201 Boxes (or `--boxes 1` first). The owner reads the plan and the fee bill and approves the
   **intent hash** (wallet-independent, §7).
3. **Canary**: a funded run of **Box #1 only**, with trivial value. The funded tool builds and signs
   once, archives the bytes and prints the hash of that file; the owner approves that exact hash
   (§7). Wait for the deposit to confirm, then the seal (22 to 82 minutes per step on testnet, evidence
   README; mainnet unmeasured); check inclusion, block times and fees
   actually paid. If the seal is not mined at 1 sat/byte within the owner's patience, stop: the fee
   rate is the knob, not the contract.
4. **A small batch** (for example Boxes 2–21) with the measured rate, observed through one full
   round of confirmations.
5. **The rest** (22–201), same procedure. Each batch is its own intent, its own built file, its own
   approved hash and its own go.

The funded slice must make the batch size a flag with a default of one Box, so the canary is the path of
least resistance and the full run needs an explicit `--boxes 1-201`.

## 7. Safety interlocks for the later funded run

Nothing here is built; this is the list the funded slice must satisfy before its first real send.

1. **The owner's go, twice: the intent, then the exact bytes.**
   - *The intent.* The dry run (this tool) on the real descriptor and content produces an **intent hash**
     (`planfile.ts` `MintIntent`): the collection ids and the compiled contract, the content file's
     SHA-256, the parameters (Boxes, value, price, seller, fee rate, first line), and per Box the line,
     the boxId and the contentRef. It is wallet-independent by construction — no key ID, no address, no
     timestamp, no path, no signed byte — so the funded run of the same mint computes the same value.
     The owner reads the dry run's bill and approves this intent.
   - *The exact bytes.* A plan hash cannot be reproduced between the dry run and the funded run, and must
     not be: it covers the signed transaction bytes (ECDSA signatures differ per signing), the key IDs
     (the issuer wallet's seed), the wallet fingerprint (random salt and IV), `createdAt` and the
     absolute paths (the dry run's own test shows `plan.intentHash` equal and `plan.planHash` different
     across two builds). So the **funded tool builds and signs ONCE** under the ledger, archives the
     signed bytes, and prints the **SHA-256 of that built plan file**. The owner approves that exact
     value. Nothing is rebuilt or re-signed afterwards. The send is gated on (a) `verify` passing on the
     archived file and (b) the archived file hashing to the approved value.
2. **Approval is checked, not assumed.** The funded tool takes the approved hash as an input, recomputes
   the file's hash and the plan's own hash, and refuses to proceed if either differs by one byte.
   `verify` is the independent re-check (no key, no wallet, no network): hashes, every transaction in
   the Script VM, every Box state, the totals, and — with `--descriptor` and `--content` — the inputs'
   hashes and every contentRef.
3. **The one-send rule.** Each transaction is broadcast exactly once, never retried; an ambiguous
   outcome (HTTP 500, dropped connection) stops the run and is resolved by reading the chain
   (`tools/g3-rehearsal/README.md` step rules; evidence README line 89). A one-time key that has
   signed is never signed with again (`KeyLedger`, `build.ts`), and the ledger is bound to the wallet
   container it was opened with (§7.10).
4. **Restart from the chain.** On restart the funded tool reads the chain for every Box — which moves
   are confirmed, which are in the mempool, which were never sent — and resumes from there, never from
   its own memory of what it did. A Box whose seal is in flight is left alone until the chain says.
   Re-signing is never the recovery: the archived bytes are re-sent only when the chain shows them
   unconfirmed and the mempool has dropped them, under the same one-send accounting.
5. **The chain gate before every signature** (derived-keys-spec.md §6.2; rehearsal row d): unspent,
   confirmations, byte-equal official Box, owner = `K(N, j)`, empty ledger record.
6. **Fee cap per move = the plan's quoted fee** (`maxFeeSats`), never a floating rate; coins sized
   for the quote; `MIN_CHANGE_SATS` respected.
7. **Mainnet-only, and explicit.** The tool refuses network 01 after the mainnet-only decision (issue #4
   comment 8023631516); mainnet needs the explicit opt-in before any key is loaded (SKILL.md: "explicit
   mainnet canary opt-in before key loading").
8. **No secret in any output.** Key IDs, txids, sizes only. Tested in the dry run (no WIF, pay key,
   seed or password appears in any file or line).
9. **Batch default of one Box** (§6), so the canary is the default and the full run is a deliberate
   act.
10. **The ledger is bound to the wallet container.** The one-time-key ledger is opened with the wallet
    it belongs to: the funded tool writes the wallet container's identity into the ledger at first
    use and refuses to open or sign with a ledger that belongs to another wallet (the dry run already
    does this with its disposable wallet's fingerprint, `keys/wallet`).
11. **The issuer's real wallet must be able to hold the Boxes afterwards** (§8, line binding): the
    funded mint either writes into the issuer's real wallet container (its line map, ledger records
    for `K(N,0)` and `K(N,1)`, the Box history), or the app implements the spec §3.6 locate-to-genesis
    walk before binding. Without one of the two, the Boxes this path mints show as **locked** in the
    issuer's wallet app.
12. **Lines within the wallet's reach.** The key lines used must be among the wallet's issued lines
    or inside the app's 1,024-line search window beyond its counter (`desktop/src/main/line-bind.ts`
    `SEARCH_WINDOW`), or the app will never find the Box on import.

## 8. What this design does NOT establish

- That any of this works on **mainnet**: miner policy, relay policy, fee rate, block cadence and
  volume are unverified (§5.3). The only chain evidence is ten testnet transactions.
- That a **mainnet descriptor** for `BoxSV Country` exists: it does not (collection-identity.md §8; the
  issuer identity key does not exist). Every id in this note's examples is the testnet rehearsal's.
- What `V` (the Box value at deposit) should be, whether a list belongs to the mint run, or what a
  launch Box's manifest lists (§10). The tool makes each an explicit input with no default.
- That D10's fee-allowance output fits the mint: it is not built and cannot be, as specified, before a
  buyer exists (§4.4).
- That the mint's issuer wallet is the product's `.boxw` container: the dry run uses a disposable
  tool-local wallet. The funded run needs the real issuer wallet with its line map and backups
  (derived-keys-spec.md §4), and a backup drill before the first signature.
- That the issuer's wallet app can hold the Boxes this path mints. Confirmed by reading the app on
  main (read-only): it binds a Box only over the owner sequence the **device recorded**
  (`desktop/src/main/service.ts` `ownerSequenceOf`, used by `bindToLine`; `src/boxsv/core/derive.ts`
  `matchBoxLine`). A Box imported with an empty history at generation 1 or later has no receive key
  `K(N,0)` in its sequence, so the verdict is `none` and the Box is `holder: "external"` — locked,
  "no receive key of this wallet is in the Box's history as this device knows it". The deposit and the
  seal are made by the mint tool, not by the app, so the app records nothing: **the 201 sealed (and
  listed) Boxes would show as locked in the issuer's wallet app.** Either the funded mint writes into
  the issuer's real wallet container (its line map, ledger records for `K(N,0)` and `K(N,1)`, the Box
  history), or the app implements the spec §3.6 locate-to-genesis walk before binding. Neither exists
  (§7.11).
- The Certificates of Authenticity: not built here (`sign-coa` is not built, SKILL.md). Each Box's CoA
  must name the `genesis` txid of its deposit and the boxId (G2.md §7), so CoAs come after the mint.
- Ordinal sat-ordering behaviour for the Box output (G2.md §5).
- Any fee rate but 1 sat/byte.
- That the dry run's disposable wallet file is a backup format: it is not, and must never become one.

## 9. Engineering decisions in the tool (the owner may overrule)

- The `boxsv-mint-content/v1` manifest rule (§3): files sorted by path; `bytes`, `path`, `sha256` per file;
  `collectionId` and `number` inside the hash; `label` outside.
- "At least one file per manifest" as a refusal.
- Line binding `N = firstLine + (n − 1)`, default `firstLine = 0`, one line per Box in Box order,
  every line inside the wallet app's search window `[walletNextLine, walletNextLine + 1,024)` beyond
  the wallet's key counter (`--wallet-next-line`, default 0; `desktop/src/main/line-bind.ts`
  `SEARCH_WINDOW`; spec §3.6). A line outside it is refused (`MINT_LINES`): the app would never find
  the Box on import.
- `sellerHash160` of a list defaults to the issuer's own pay-key hash160 (the rehearsal's rule: paid to
  the listing wallet's own address).
- The seller/issuer payout address is the pay key's; a separate payout address is a flag.
- Coins sized `fee + 1,000 (+ V)`; one split transaction unless `--split-outputs` is given.
- `plan` signs nothing (deposits are quoted, not built) and opens no ledger; `build` signs; both
  write the same plan format with `mode`.
- A plan file is never overwritten; a `build` runs once per workdir (the one-time-key rule made
  visible); a second run needs a new workdir and a new disposable wallet.
- A mainnet-shaped descriptor **can** be dry-run (bytes only, disposable keys) and the tool says so
  loudly; the launch collection still has no descriptor.
- Exit codes as the rehearsal's: 0 did what it says; 1 stopped, and said where and why; 2 arguments
  not understood.

## 10. Open product questions (for the owner; not decided here)

1. **Sale offer in the mint run?** A list move at 1.5 BSV per Box is a third ~100 KB transaction:
   about **0.20 BSV more** for 201 Boxes at 1 sat/byte (measured 20,113,668 sats) and one more
   confirmation round. Without it, each Box is sold later by a separate list (same cost, paid when the
   sale is intended) or never.
2. **Box value `V` at deposit.** The rehearsal used 1,000 sats (201,000 sats for all). The launch
   wallet policy caps `V` at 2^31−1 sats (`plan.ts` `MAX_BOX_VALUE`), the Script requires at least 1 sat
   (G2.md §5). A larger `V` is locked inside the Boxes, not a
   fee; it changes the deposit coin sizes only.
3. **Does one canary Box go first?** G5 says so (issue #42); this design assumes yes (§6). The cost is
   one more confirmation round (hours); the benefit is bounding every unknown in §5.3 to one Box.
4. **What exactly is the content manifest of a launch Box?** Which files (model, texture, metadata,
   licence?), their hashing by the art pipeline, and whether the Box's name or number are part of the
   hashed manifest. The tool's format is a proposal (§3, §9).
5. **D10's fee allowance at mint.** D10 attaches an allowance output "locked to the buyer's own key" at
   mint. With 201 pre-minted Boxes the buyer is unknown at mint. Options: (a) attach the allowance at
   sale time (the claim transaction or a move right after it), (b) mint per order instead of in
   advance, (c) drop the allowance for the launch. Costs: (a) one more move or a larger claim per sale;
   (b) the mint runs 201 times on demand; (c) buyers fund their own first moves (the 2026-12-23 terms
   already say they pay the fees).

---

## Appendix A — what tools/boxsv-mint measured (2026-12-25, disposable keys, nothing sent)

Commands (from the repository root, `--descriptor tools/boxsv-mint/test/fixtures/g3-testnet.json`, a
201-entry content file of fixed strings, `--box-value 1000 --fee-rate 1`):

| command | result |
|---|---|
| `plan --boxes 1-201` | 402 moves, 27,608,757 bytes quoted, fee 27,608,757 sats; split 13,862 sats; issuer needs 28,226,619 sats; 8.7 s |
| `plan --boxes 1-201 --list-price 150000000` | 603 moves, 47,722,425 bytes, fee 47,722,425 sats; split 20,696 sats; issuer needs 48,548,121 sats; 15.6 s |
| `build --boxes 1-201` | 402 moves built and **ACCEPTED** by the pinned contract in the Script VM; deposits 37,294–37,296 B; seals 100,054–100,055 B; split 13,861 B; signed total 27,607,356 B; per Box exactly 137,357 sats of fees; 46 s |
| `verify --plan build.json` | 403 transactions re-checked and accepted; totals are the sums; 14.5 s |

Tests: `bun test tools/boxsv-mint` — 53 pass, 0 fail (3 Boxes built with every move accepted; tampered seals
rejected by the contract at their named checks; a tampered plan refused by `verify`, also when re-hashed;
totals equal to the per-move sums; the intent hash shared by two wallets; key lines outside the wallet
app's search window refused; the ledger bound to its wallet; the descriptor's inputs compared by hash;
the refusals; no network import in any runtime file, directly or through the core modules it uses).

What the negative Script-VM tests prove, exactly (`mint.test.ts` "tampered transactions are rejected, each
at its named check"; the spent lock script's checks are located by shape as the research harness does in
`vault/qps2/lib.js makeLocator`, and each result is compared with the core's own vectors in
`testdata/boxsv/qps2-evidence.json`):

| tamper of a seal's Box-input unlock (selector kept) | rejected at | the core's vector |
|---|---|---|
| one bit in signature element 7 (also elements 0 and 200) | **Lamport bit 7**: `SCRIPT_ERR_EQUALVERIFY`, `OP_EQUALVERIFY`, pc = the 7th loop assertion (13622) | N26 |
| one bit in a public-key element (0, 300, 511) | **Lamport key id**: `SCRIPT_ERR_EQUALVERIFY`, `OP_EQUALVERIFY`, pc 13302 | N06, N07, N27 |
| one bit in the `target` witness | **Lamport bit k** for some k in 0..255 (the digest changed; which bit depends on the fresh key) | N22 |
| one bit in the `manifest` witness | **outputs rebuild (hashOutputs)**: `SCRIPT_ERR_EVAL_FALSE_IN_STACK`, `OP_RETURN`, pc 30846 | N24 |
| the ABI selector byte (OP_0 → OP_1) | a parse error of the claim path ("Length of push value…"), no named check | — (determined by running) |

They prove that the pinned contract refuses a seal whose signature, key, target or manifest was changed by
one bit, at the check the evidence names for that defect. They do not prove anything about a node's
policy (§5.3), and the signature case is one bit per element at three positions, not every bit.

## Appendix B — sources

Protocol (bsv-vault-box `origin/master efa22f0`): `design/issue42/G2.md` (§2 state, §3 message, §4
actions, §5 value rules, §7 identity and CoA, §12 one box one seal), `design/issue42/collection-identity.md`
(§2 derivations, §2.6 fixture exception, §8 open items), `design/issue42/derived-keys-spec.md` (§3
derivation, §3.4–3.5 lines, §5 counter, §6 chain gate), `VAULT-0005-quantum-sealed-box.md`,
`vault/qps2/README.md`, `vault/qps2/collection.js`, `vault/qps2/artifacts/collections/g3-testnet.json`
(copied to `tools/boxsv-mint/test/fixtures/`). Issue #42 (launch gates G1–G6).

Wallet (this repository, `main 9b7f904`): `src/boxsv/core/README.md`, `build.ts`, `plan.ts`, `state.ts`,
`derive.ts`, `ledger.ts`, `vm.ts`, `message.ts`, `bytes.ts`; `tools/g3-rehearsal/README.md`;
`tools/g3-rehearsal/evidence/2026-12-10-run-1/README.md`; `tools/issuer-key/README.md`. Issue #4
comments 8023631516 (mainnet only), 8024588137, 8025322365 (the 27,608,757-sat estimate).

Decisions: `boxsv-enforced-vault/SKILL.md` — launch terms 2026-12-23 (1.5 BSV per Box; buyers pay miner
fees; all 201 approved), D7/D8 (`BoxSV Country`, 201, mainnet), D10/D12/D13 (checkout fee, dynamic fee,
ten moves covered), the mainnet-only brief.
