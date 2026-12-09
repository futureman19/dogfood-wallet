# Dogfood BoxSV Wallet - desktop app (G2 slice 4)

An Electron + React shell around the BoxSV wallet core in `src/boxsv/core`. It creates your keys,
writes encrypted backups, plans and signs Box transactions and exports the signed bytes to a file
you choose. **By default it never broadcasts and never contacts a network service.** One switch in
Settings - off until you turn it on - lets it send an EXPORTED signed transaction to the BSV **test**
network, and two explicit owner actions read the chain through WhatsOnChain (test): importing a Box by
`txid:vout` and checking a move this app broadcast. Nothing is asked or sent otherwise, nothing is
asked in the background, and nothing is ever sent to mainnet.

This build recognises the network-0 **fixture** collection only. It is a reference wallet for the
protocol, not a product for real Boxes.

## The rules it embeds

| Rule | Where it lives |
| --- | --- |
| Buyer-held keys: created locally, one-time; no server, no BoxSV account | `service.prepareReceive` (fresh Lamport key per receive) |
| "Lost device + lost backup = locked forever. There is no reset and no 12-word recovery." - at first run and before the first backup | `renderer/screens/FirstRun.tsx`, `renderer/screens/BackupFlow.tsx` |
| A Box cannot move until its current key has a **verified** backup (restore proof in a fresh context) | `service.signAction` refuses `NO_BACKUP`; `service.backupBox`, `service.prepareReceive` set `backupVerified` only after `FreshContext.prove` |
| Backup + restore check is ONE flow (one password prompt + one confirmation) | `BackupFlow`: choose kind -> password -> save dialogs -> write -> restore check -> verified |
| A key ID is shown for receiving only after its key has a verified backup | `service.prepareReceive` returns the key only after the proof; the receive key exists nowhere before |
| Nothing is broadcast unless the owner turns that on: Settings, **off by default**, BSV test network only; then only EXPORTED bytes, once per move, and only when the owner presses Broadcast | `service.setAllowBroadcast` (persisted in `settings.json`, read back as ON only for exactly `true`), `service.broadcastSigned` (refuses `BROADCAST` while off, `STATE` for bytes that were not exported, `BROADCAST` for a move already sent); `renderer/screens/SettingsScreen.tsx` |
| A one-time key that signed is never used again - whatever the chain then did | the ledger (unchanged): `released` stays `released`; no method re-signs |
| The chain is read only when the owner asks: importing by `txid:vout`, or checking a broadcast move. Nothing polls | `service.importBoxFromChain`, `service.applyAfterConfirmation`; the reader is injected (`src/boxsv/woc.ts`) and every chain action is refused (`CHAIN`) without one |
| The chain decides a broadcast move. Applied only from a transaction with the needed confirmations that carries the planned successor Box; spent by ANOTHER transaction = `raced` = lost, explained, with no retry anywhere | core `chain.ts` (`watchSpend`, pure) through `service.applyAfterConfirmation`; a lost Box refuses `LOST` for plan, sign, broadcast, apply and backup |
| What the chain answers is never trusted on its word: bytes must hash to the id they claim; an answer that cannot be read decides nothing | core `chain.ts` (`parseChainTransaction`, fail-closed steps); `src/boxsv/woc.ts` (redirects are errors, a broadcast is sent once and never retried) |
| Ledger discipline is surfaced, never "retried": reserve before the secret opens, archive exact bytes before release, a reservation without bytes is burned -> quarantine | core `ledger.ts` through `service.signAction`; `renderer/screens/Ledger.tsx` has no retry button |
| 2-of-3 shares: the default restores WITHOUT the password; password AND 2 custodians (sealed shares) is an explicit choice | `BackupFlow` variant list; "Two of your three people together can recover this Box - choose people you would trust with the Box itself." |

## Architecture

```
desktop/
  src/main/        Electron main process
    index.ts         lifecycle, single-instance lock, one BrowserWindow, IPC whitelist, dialogs, --smoke;
                     wires the one chain reader (src/boxsv/woc.ts, WhatsOnChain test) into the service
    service.ts       THE wallet service. No electron import: it takes the data directory as a parameter
    collection.ts    the pinned collection (network-0 fixture) and its compiled-template artifact
    fresh-context.ts       the restore proof: a worker_threads Worker that restores from the files on disk
    fresh-context-worker.ts  the worker entry; its only import is the core's backup module
    wallet-store.ts   the wallet store (BUILT, NOT WIRED INTO THE APP YET): the one encrypted wallet file
                      on this device, the unlocked session and the key counter; no electron import. See
                      "The wallet store" below
  src/preload/index.ts   contextBridge: exposes exactly one function, window.boxsv.invoke(method, payload)
  src/shared/       the typed bridge contract (api.ts) and the public DTOs (types.ts) both sides share
  src/renderer/     React (no framework, no assets): FirstRun, Boxes, BoxDetail, ActionFlow, BackupFlow/Receive, Ledger, Settings
  test/service.test.ts  the service under plain Bun with a temp data dir and the core's fixture helpers
  test/wallet-store.test.ts       the wallet store under plain Bun, in temp dirs only
  test/wallet-store-gate.test.ts  source gate: only test files can reach the store's speed-for-tests option, and the open session keeps no password
  test/chain.test.ts    the chain layer in the service over a SCRIPTED reader: import by id, the broadcast
                        switch, broadcast once, the watch step by step, raced and evicted. Offline
  test/smoke.test.ts    the launch smoke test (opt-in: BOXSV_SMOKE=1 after `bun run build`)
  test/drive.test.ts    the end-to-end UI drive (same opt-in); the journey is in drive-journey.ts
  test/drive-journey.ts the owner journey both drives run: the development build and the packaged exe
  test/package.test.ts  the PACKAGED Windows binaries (opt-in: BOXSV_PACKAGE_TEST=1 after `bun run dist:win`)
  electron-builder.yml  the Windows installer and portable build configuration
```

The chain code itself lives outside `desktop/`: `src/boxsv/core/chain.ts` is the pure watch state
machine and `src/boxsv/woc.ts` the WhatsOnChain adapter (both described in `src/boxsv/core/README.md`).

Flow of a move: **plan** (`planAction`: parses the Box script with `state.ts`, checks it against the
pinned template, builds the move with `plan.ts`, quotes the fee in sats + bytes with `quoteMove`;
signs nothing, touches no ledger) -> **sign** (`signAction`: refuses without a verified backup, with a
pending move, with an external holder, when the outpoint changed, when the key already has a ledger
record, or above the quoted fee; restores the key from the backup material; reserve -> build ->
archive the exact signed bytes) -> **export** (`exportSigned`: the bytes are written to a file the
owner chose, read back and compared, and only then the ledger record is released) -> the owner
broadcasts elsewhere, or - with the switch on - presses Broadcast (`broadcastSigned`: the archived
exported bytes are sent once, and the move gets a watch record) -> **apply**: the owner's own
confirmation (`applyConfirmedMove`: records the new outpoint and key; signs nothing) or, for a move
this app sent, **follow** (`applyAfterConfirmation`: one step of the core's watch, per press).

The chain is read in exactly two places, both on an explicit owner action: `importBoxFromChain`
(`txid:vout`: one read-only lookup, then exactly the import path of the hex import - the bytes must
hash to that id, the script must be an official Box) and `applyAfterConfirmation`. The switch is
`setAllowBroadcast`: one boolean in `settings.json`, off unless the file says exactly `true`; turning
it on sends nothing. A signed move shows one status line: **Not broadcast** / **Broadcast: waiting for
confirmation** / **Applied** / **Problem** (with the sentence that says what the chain showed).

The intent id is `intent-<plan digest>`: the same plan can never be signed twice, by construction.

### The wallet store (built, not wired into the app yet)

`src/main/wallet-store.ts` is the module that will own the wallet of owner decision D20 (one backup
for everything): the ONE encrypted wallet file on this device (`wallet.boxw`, the `.boxw` container of
`src/boxsv/core/wallet-container.ts`), the unlocked session and the key counter. `service.ts` does not
use it yet, so nothing in this section changes what the app does today; wiring it is a later slice.

- Two files under the data directory: `wallet.boxw`, sealed under the owner's password, and
  `wallet-store.json`, a PUBLIC record with no secret in it (where the last backup was saved and at
  which revision, the idle lock, and the revision of the last wallet file this device wrote).
- A wallet is set up only when its backup is proven: the file is read back from disk, must equal the
  device copy, must open with the password and must carry the wallet just made. A restore is adopted
  only after the device copy it wrote is proven the same way. Any failure leaves no wallet behind.
- The owner's password is not kept after an opening. The store keeps the file's data key, as 32
  bytes it zeroes at lock, and the file's wrap header, and writes every later file of the wallet under
  them (a fresh payload nonce, the same wrap): a change or a backup derives no key, and every file
  still opens with the owner's password.
- A receive ID, a ledger record or a Box record is written into the wallet file before the call
  returns. A device copy older than what this device last wrote is refused at unlock.
- A backup (`backupAgain`) is proven before it takes its name: written under a temporary name, read
  back, opened as this wallet, then renamed over the target in one step. It replaces an existing file
  only where that file is this wallet's own backup, and never one that is ahead of this computer.
- `erase()` removes the wallet file and the public record from this computer, only while unlocked,
  and touches no backup anywhere.
- One error class, `WalletStoreError`, with a code; the container's own errors are mapped, never
  leaked. Refusals the service will show: `WRONG_PASSWORD`, `PASSWORD_TOO_SHORT`, `PROOF_FAILED`,
  `STALE_CONTAINER`, `SHARE_FORM_NOT_BUILT`, `BACKUP_NOT_SAVED` (the new backup did not prove out and
  never took the target's name), `RECORD_BEHIND` (the wallet file or the backup is saved and the public
  record could not follow), `LOCKED`, `WALLET_EXISTS`, `WALLET_NONE`.
- The tests run it at the container's floor scrypt cost through one option, `testOnly`, which no file
  outside the tests may pass: `test/wallet-store-gate.test.ts` reads the sources and fails otherwise.

## Security model

- **Renderer**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webviewTag: false`.
  One preload function over one IPC channel; the main process accepts a call only from its own
  window's main frame and only for a whitelisted method. A strict CSP is set both in the page and on
  every response (`default-src 'self'`, no remote script, style, frame, object or connection; the
  development server adds only what Vite's refresh needs). New windows, navigation, redirects and
  webviews are denied; every permission request is denied.
- **Main process**: the service is the only code that touches keys, the registry and the ledger. A
  password or WIF lives in main-process memory for the duration of one call; it is never written to
  disk, never put in an event or a log, and the renderer only ever receives public data (key IDs,
  states, paths, refusal messages).
- **On disk** the data directory holds exactly `registry.json`, `settings.json`, `events.jsonl` and
  the key ledger under `keys/` (one record per key that was reserved, plus the archived signed bytes
  of each signature). A private key is never written by this app: the only durable form of a Lamport
  key is the encrypted backup the owner wrote to a path they chose. Files are written atomically
  (temp file, fsync, rename) with mode 0600.
- **One process per ledger**: a single-instance lock; a lock left inside the ledger's critical section
  by a crashed process is never taken over silently - the owner is asked and told what it means.
- **Fresh-context restore proof**: the backup is restored by a Worker thread that holds nothing of the
  wallet; only the key ID crosses the thread boundary and is compared to the key that was backed up.
- **Chain**: the renderer cannot reach any network (the CSP is `connect-src 'self'`). The chain is
  reached only in the main process, through the injected reader (`src/boxsv/woc.ts`, WhatsOnChain
  **test**): a fixed host, redirects are errors, a 30 s deadline, an 8 MB response cap, an explicit
  User-Agent, no API key, reads retried only on HTTP 429, a broadcast sent exactly once and never
  retried. Nothing polls. A `--smoke` run is offline by construction (its reader has no fetch).

### Data directory

`BOXSV_DATA_DIR` if set; otherwise Electron's `userData` for a packaged build and
`desktop/.data-dev` for a development run. The `--smoke` run refuses to start without
`BOXSV_DATA_DIR`. Chromium's own profile is kept under the same root (`electron` subdirectory, or
a sibling of the smoke data directory) so a development run or a smoke run - packaged or not - never
touches your real Electron profile.

## What this app does NOT do

- No broadcast unless you turn it on (Settings, off by default) - and then only to the BSV **test**
  network, only an exported signed file, only when you press Broadcast. Nothing is ever sent to
  mainnet by this build.
- No background chain reading: the chain is asked only for an import by `txid:vout` and for a check
  you press. No polling, no fees or UTXO lookup: you still supply the transaction that pays the fee.
- No automatic recovery from a race: if the chain shows the Box was spent by another transaction, the
  Box is marked lost and explained; nothing is re-signed, re-sent or retried.
- No real collection constants: the template is the network-0 fixture
  (`testdata/boxsv/qps2box.json`, md5 `60ef81e5d2e34bff430588ecaba34dd0`). A testnet or mainnet
  collection needs its own artifact, its own pin in `collection.ts` and a re-run of the core's gates.
- No code signing and no auto-update. There is a Windows installer and a portable build (see
  [Windows installer](#windows-installer)); both are **unsigned**, and no update server is configured.
- No recovery of any kind: a lost password, lost shares or a quarantined key are final.

## Run and build

From `desktop/` (the repository root must be installed first: the core and `@bsv/sdk` are imported
from the root, there is exactly one copy of the SDK in the process):

```sh
bun install                 # desktop dependencies. If node_modules/electron/dist/electron.exe is missing afterwards
                            # (bun did not run the package's download script): node node_modules/electron/install.js
bun run typecheck           # tsc for the main/preload and the renderer projects
bun test                    # service tests, plain Bun, temp data dir
bun run build               # electron-vite build -> out/
bun run test:smoke          # build + launch smoke + the end-to-end UI drive (see below)
bun run dev                 # electron-vite dev; data under desktop/.data-dev (never your real profile)
bun run dist:win            # build + the Windows installer and the portable exe -> release/ (see "Windows installer")
bun run test:package        # launches the packaged files under release/ with the smoke contract (after dist:win)
```

The launch smoke test spawns the built app with `--smoke` and a temporary data directory. The app opens
its real window and service, verifies through the same dispatch the renderer uses that the bridge is
exposed and is the only global, that Node is absent from the renderer, that the renderer rendered and
that the service answers (`broadcast: "never"` with the switch off, the chain reader wired to the test
network, empty registry, no lock), writes a result file and exits 0 only when all of that holds. The
smoke run and the drive are started with Chromium switches that leave the renderer no route to any
network, and the `--smoke` service is built with a chain reader that has no `fetch` at all.

The UI drive (`test/drive.test.ts`, same opt-in) walks the real screens through the whole owner
journey - first run, import a fixture Box, create a receive key with plain shares, back up the Box's
current key with a password, plan a seal, sign, export, read the ledger, turn the broadcast switch on
and off in Settings, and see the signed move's "Not broadcast" line - against a temporary data
directory. Its dialogs answer from a scripted queue (`BOXSV_SMOKE_PATHS`, smoke only); set
`BOXSV_SMOKE_SHOT_DIR` to keep a picture of every screen on the way (that variant shows the window).
**No blockchain API was called while the chain layer was built.** `test/chain.test.ts` runs the service
over a scripted reader, the adapter's tests run over a scripted `fetch`, and the drive never presses
Broadcast or Check: the real endpoints have not been exercised from this app.

## Windows installer

`electron-builder` packages the built app for Windows x64. The artifacts land in `desktop/release/`
(git-ignored):

| File | What it is | Size (0.1.0, built 2026-12-08) |
| --- | --- | --- |
| `Dogfood BoxSV Wallet Setup 0.1.0.exe` | The NSIS installer: an assisted installer (not one-click), installs for the current user only, lets you pick the directory, creates a Desktop and a Start Menu shortcut | 121,858,762 bytes (116.2 MiB) |
| `Dogfood BoxSV Wallet 0.1.0.exe` | The portable build: one file, unpacks itself into a temporary folder when started and removes it on exit; nothing is installed | 110,842,228 bytes (105.7 MiB) |
| `Dogfood BoxSV Wallet Setup 0.1.0.exe.blockmap` | Block map of the installer, used for differential updates (no update server is configured) | 128,862 bytes |
| `win-unpacked/` | The unpacked app both of them are made of (74 files) | 376,611,906 bytes (359.2 MiB) |

Installed or portable, it opens the same wallet: both take `%APPDATA%\Dogfood BoxSV Wallet` as
the data directory unless `BOXSV_DATA_DIR` is set.

### Build it

From `desktop/`, after the root and `desktop/` are installed:

```sh
bun run dist:win            # electron-vite build, then the installer and the portable exe
bun run dist:win:portable   # electron-vite build, then the portable exe only
```

The configuration is `electron-builder.yml`:

- `appId` `world.boxsv.dogfoodwallet`, `productName` `Dogfood BoxSV Wallet` (from `package.json`).
- The asar holds `out/**` and `package.json`, nothing else. electron-vite bundles everything the app
  needs, and the package has no runtime `dependencies`: `react` and `react-dom` are devDependencies
  because they are bundled into the renderer at build time. (electron-builder copies a package's
  production `dependencies` into the asar whatever `files` says.)
- `extraResources` ships `testdata/boxsv/qps2box.json` next to the asar: a packaged build reads the
  pinned artifact from `process.resourcesPath`, never from a checkout and never from the network.
- The first build downloads Electron 45.6.1 for packaging (into `%LOCALAPPDATA%\electron\Cache`,
  the cache the development install uses too) and NSIS, its resources and 7-zip (into
  `%LOCALAPPDATA%\electron-builder\Cache`). Both are outside the repository and reused later.
- The application icon is `build/icon.png`: the Dogfood bowl mark (`site/public/cyber-bowl.png`) centred
  on a dark rounded tile, made for every icon size by electron-builder (it still reads at 16 px). A
  full icon set from a larger source belongs to the UI/UX design pass (dogfood-wallet#4).

### It is UNSIGNED

No certificate is configured and signing is switched off explicitly (`win.signExecutable: false`).
On a machine other than the one that built it, Windows SmartScreen therefore warns about an
unrecognized app: click **More info**, then **Run anyway**. A signed build needs a code-signing
certificate, which is an owner decision. Two more things that follow from the missing publisher
settings: the executable's file properties name the product's author (`Dogfood Wallet`, from
`package.json`) but no verified publisher, and neither artifact can be verified by anyone who
downloads it - compare the SHA-256 with the one the builder publishes.

### How it was verified

`bun run test:package` runs `test/package.test.ts`: opt-in (`BOXSV_PACKAGE_TEST=1`), Windows only,
skipped by the plain `bun test`. It launches the **packaged** files under `release/` - never the
development build - with the smoke contract from above (`--smoke`, `BOXSV_DATA_DIR`,
`BOXSV_SMOKE_RESULT`), and it compares the owner's real profile directory before and after every
launch:

1. **Portable**: `Dogfood BoxSV Wallet 0.1.0.exe --smoke` exits 0 and the result file reports the
   service answering `broadcast: "never"` (and every other smoke check).
2. **Portable, the whole owner journey**: the UI drive of `test/drive.test.ts` runs against the
   packaged exe - first run, import, receive key, backup with restore check, sign, export, ledger -
   and reports `drive: "ok"`. This is the proof that the restore check's worker thread, the signing
   and the export work from inside the packaged asar, not only from `out/`.
3. **Installer**: `Dogfood BoxSV Wallet Setup 0.1.0.exe /S /D=<temp dir>` (silent; the install
   directory; `/D` must be the last argument and unquoted) exits 0 and installs exactly there -
   it is registered in `HKCU` with that `InstallLocation`; the installed
   `Dogfood BoxSV Wallet.exe --smoke` exits 0 with `broadcast: "never"`; then
   `Uninstall Dogfood BoxSV Wallet.exe /S`, and the exe is gone together with the registry keys
   and the two shortcuts.

All three passed on the artifacts listed above. Nothing was installed into Program Files or the
owner's profile, and `%APPDATA%\Dogfood BoxSV Wallet` was not created by any of these runs.

The installer test is skipped when an installation is already registered or one of its shortcuts
already exists: installing over it would replace it. It cleans up what it created. What a real
install writes besides its directory: the per-user registry keys and a Desktop and a Start Menu
shortcut (all three removed by the uninstaller), a copy of the installer in
`%LOCALAPPDATA%\dogfood-boxsv-desktop-updater\installer.exe` for differential updates and the
uninstaller's temporary copy of itself in `%TEMP%\~nsu.tmp` (the uninstaller leaves both behind).
Windows also notes the Start Menu shortcut in its own caches, keyed by the appId.

## Refusal codes

`ARGUMENT`, `NOT_FOUND`, `SCRIPT`, `UNOFFICIAL`, `NETWORK`, `PENDING`, `STATE`, `HOLDER`, `NO_BACKUP`,
`KEY_USED`, `QUARANTINED`, `LEDGER_HELD`, `EXTERNAL_TARGET`, `PLAN`, `BUILD`, `FEE_QUOTE`, `BACKUP`,
`BACKUP_PROOF`, `IO`, `CHAIN` (no reader, or the chain could not answer), `BROADCAST` (the switch is
off, the bytes were not exported, or this move was already sent), `LOST` (the Box was raced away);
the Electron entry adds `REFUSED` (a call this window may not make) and `INTERNAL` (an unexpected
error). Every refusal carries a sentence that is safe to show.
