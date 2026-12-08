# Dogfood BoxSV Wallet - desktop app (G2 slice 4)

An Electron + React shell around the BoxSV wallet core in `src/boxsv/core`. It creates your keys,
writes encrypted backups, plans and signs Box transactions and exports the signed bytes to a file
you choose. **It never broadcasts, never reads the chain and never contacts a network service.**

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
| Nothing is broadcast: signed bytes are exported; the UI says "signed, not broadcast" | `service.exportSigned` + a save dialog; every action screen |
| Ledger discipline is surfaced, never "retried": reserve before the secret opens, archive exact bytes before release, a reservation without bytes is burned -> quarantine | core `ledger.ts` through `service.signAction`; `renderer/screens/Ledger.tsx` has no retry button |
| 2-of-3 shares: the default restores WITHOUT the password; password AND 2 custodians (sealed shares) is an explicit choice | `BackupFlow` variant list; "Two of your three people together can recover this Box - choose people you would trust with the Box itself." |

## Architecture

```
desktop/
  src/main/        Electron main process
    index.ts         lifecycle, single-instance lock, one BrowserWindow, IPC whitelist, dialogs, --smoke
    service.ts       THE wallet service. No electron import: it takes the data directory as a parameter
    collection.ts    the pinned collection (network-0 fixture) and its compiled-template artifact
    fresh-context.ts       the restore proof: a worker_threads Worker that restores from the files on disk
    fresh-context-worker.ts  the worker entry; its only import is the core's backup module
  src/preload/index.ts   contextBridge: exposes exactly one function, window.boxsv.invoke(method, payload)
  src/shared/       the typed bridge contract (api.ts) and the public DTOs (types.ts) both sides share
  src/renderer/     React (no framework, no assets): FirstRun, Boxes, BoxDetail, ActionFlow, BackupFlow/Receive, Ledger
  test/service.test.ts  the service under plain Bun with a temp data dir and the core's fixture helpers
  test/smoke.test.ts    the launch smoke test (opt-in: BOXSV_SMOKE=1 after `bun run build`)
```

Flow of a move: **plan** (`planAction`: parses the Box script with `state.ts`, checks it against the
pinned template, builds the move with `plan.ts`, quotes the fee in sats + bytes with `quoteMove`;
signs nothing, touches no ledger) -> **sign** (`signAction`: refuses without a verified backup, with a
pending move, with an external holder, when the outpoint changed, when the key already has a ledger
record, or above the quoted fee; restores the key from the backup material; reserve -> build ->
archive the exact signed bytes) -> **export** (`exportSigned`: the bytes are written to a file the
owner chose, read back and compared, and only then the ledger record is released) -> the owner
broadcasts elsewhere -> **apply** (`applyConfirmedMove`: records the new outpoint and key; signs
nothing).

The intent id is `intent-<plan digest>`: the same plan can never be signed twice, by construction.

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

### Data directory

`BOXSV_DATA_DIR` if set; otherwise Electron's `userData` for a packaged build and
`desktop/.data-dev` for a development run. The `--smoke` run refuses to start without
`BOXSV_DATA_DIR`. Chromium's own profile is kept under the same root (`electron` subdirectory, or a
sibling of the smoke data directory) so an unpackaged run never touches your real Electron profile.

## What this app does NOT do

- No chain reader: you supply the transaction that holds a Box (hex) and the transaction that pays
  the fee yourself.
- No broadcast, in this slice. Exported transactions are signed and waiting; broadcasting is a later,
  owner-approved step done with another tool.
- No real collection constants: the template is the network-0 fixture
  (`testdata/boxsv/qps2box.json`, md5 `60ef81e5d2e34bff430588ecaba34dd0`). A testnet or mainnet
  collection needs its own artifact, its own pin in `collection.ts` and a re-run of the core's gates.
- No installer, code signing or auto-update: `electron-builder` is not configured here.
- No recovery of any kind: a lost password, lost shares or a quarantined key are final.

## Run and build

From `desktop/` (the repository root must be installed first: the core and `@bsv/sdk` are imported
from the root, there is exactly one copy of the SDK in the process):

```sh
bun install                 # desktop dependencies (Electron binary included)
bun run typecheck           # tsc for the main/preload and the renderer projects
bun test                    # service tests, plain Bun, temp data dir
bun run build               # electron-vite build -> out/
bun run test:smoke          # build + launch smoke + the end-to-end UI drive (see below)
bun run dev                 # electron-vite dev; data under desktop/.data-dev (never your real profile)
```

The launch smoke test spawns the built app with `--smoke` and a temporary data directory. The app opens
its real window and service, verifies through the same dispatch the renderer uses that the bridge is
exposed and is the only global, that Node is absent from the renderer, that the renderer rendered and
that the service answers (`broadcast: "never"`, empty registry, no lock), writes a result file and
exits 0 only when all of that holds.

The UI drive (`test/drive.test.ts`, same opt-in) walks the real screens through the whole owner
journey - first run, import a fixture Box, create a receive key with plain shares, back up the Box's
current key with a password, plan a seal, sign, export, and read the ledger - against a temporary
data directory. Its dialogs answer from a scripted queue (`BOXSV_SMOKE_PATHS`, smoke only); set
`BOXSV_SMOKE_SHOT_DIR` to keep a picture of every screen on the way (that variant shows the window).

## Refusal codes

`ARGUMENT`, `NOT_FOUND`, `SCRIPT`, `UNOFFICIAL`, `NETWORK`, `PENDING`, `STATE`, `HOLDER`, `NO_BACKUP`,
`KEY_USED`, `QUARANTINED`, `LEDGER_HELD`, `EXTERNAL_TARGET`, `PLAN`, `BUILD`, `FEE_QUOTE`, `BACKUP`,
`BACKUP_PROOF`, `IO`; the Electron entry adds `REFUSED` (a call this window may not make) and
`INTERNAL` (an unexpected error). Every refusal carries a sentence that is safe to show.
