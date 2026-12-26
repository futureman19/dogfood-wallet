import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OWNER_PASSWORD, agentJourney, assertCreateWalletJourney, assertDriveJourney, boxWalkJourney, createWalletJourney, launchDrive, ownerMoveJourney, prepareStatusRecords, restartSafety, safetyJourney, unlockJourney, waitingScreens } from './drive-journey';
import { WalletStore } from '../src/main/wallet-store';

// End-to-end UI drive (opt-in: BOXSV_SMOKE=1 after `bun run build`): the real Electron binary runs
// the built app against TEMPORARY data directories and walks the real screens through the whole
// owner journey in wallet mode (D20: Box keys come from the wallet, the fee of a move comes from the
// wallet's own BSV):
//   1. first run -> the wallet is made in the app (password, first backup and its proof) -> a
//      receive ID is taken from it and copied -> two fresh copies of the backup -> the agents journey;
//   2. that wallet is restored from the app's own second copy into a new data directory -> a Box
//      whose key is not in this wallet is found by its chain ID and only looked at -> the Box that
//      arrived on the receive ID is imported -> plan a seal -> sign (the fee from the wallet's own
//      coin) -> export ("signed, not broadcast") -> the ledger shows the key released -> a listed Box
//      is bought onto a second receive ID -> Settings: the broadcast switch, off by default, turned
//      on and off again -> the signed move's status line ("Not broadcast") -> Send now, against the
//      scripted reader and sender only;
//   3. seven owner moves on a wallet made here (one key line each), then the safety journey;
//   4. a restart behind the unlock screen: the persisted safety rules, the persisted watches and the quarantine record.
// Dialogs answer from a scripted queue (BOXSV_SMOKE_PATHS); the chain answers from one scripted file.
// Nothing reaches a real chain. The journeys live in test/drive-journey.ts; the Box walk is also the
// packaged exe's drive in test/package.test.ts.

const ROOT = resolve(import.meta.dir, "..");
const ELECTRON = join(ROOT, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const ENTRY = join(ROOT, "out", "main", "index.js");
const enabled = process.env.BOXSV_SMOKE === "1";
const built = existsSync(ENTRY);

/**
 * Chromium switches that leave the drive no way out to a network: names resolve to nothing and any
 * request is routed to a dead proxy. (The main process needs no such switch: in a --smoke run the
 * service's chain reader answers from one scripted file and has no network at all.)
 */
const OFFLINE = ["--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9"];

type Result = { code: number; checks: Record<string, unknown> };
const readResult = (path: string): Result => JSON.parse(readFileSync(path, "utf8")) as Result;
const readSteps = (path: string): unknown[] => JSON.parse(readFileSync(path, "utf8")) as unknown[];

describe("UI drive (opt-in: BOXSV_SMOKE=1 after bun run build)", () => {
  test.skipIf(!enabled || !built)(
    "wallet made in the app -> receive ID -> restored -> import -> seal -> sign -> export -> ledger -> buy -> the broadcast switch, through the real screens",
    async () => {
      const parent = mkdtempSync(join(tmpdir(), "boxsv-drive-"));
      const dataDir = join(parent, "wallet");
      // optional pictures of every screen on the way (kept after the run; the window is shown for them)
      const shots = process.env.BOXSV_SMOKE_SHOT_DIR || undefined;
      mkdirSync(dataDir);
      const first = await createWalletJourney(parent);
      try {
        // 1. the wallet is made in the app, a receive ID is taken from it, two fresh copies of the backup are saved; then the agents journey
        writeFileSync(first.stepsPath, JSON.stringify([...readSteps(first.stepsPath), ...agentJourney]));
        const resultPath = join(parent, "result.json");
        const exitCode = await launchDrive(ELECTRON, [...OFFLINE, ENTRY], { dataDir, resultPath, journey: first, shots });
        const result = readResult(resultPath);
        if (result.checks.drive !== "ok") console.error(JSON.stringify(result, null, 2));
        console.log(`UI drive clipboard: ${result.checks.clipboard}`);
        expect(exitCode).toBe(0);
        await assertCreateWalletJourney(result, first.files, dataDir, join(parent, "second"));
        const source = WalletStore.open({ dataDir });
        let address: string;
        try { address = (await source.unlock("disposable journey wallet")).address!; expect(address).toBeTruthy(); } finally { source.close(); }
        const registry = JSON.parse(readFileSync(join(dataDir, "registry.json"), "utf8")) as { keys: { keyId: string; label: string }[] };
        const receiveKey = registry.keys.find((key) => key.label === "rotation 1")?.keyId;
        expect(receiveKey).toMatch(/^[0-9a-f]{64}$/);
        // 2. the Box walk on that wallet, restored from the app's own second copy into a new data directory
        const restoredDir = join(parent, "restored");
        mkdirSync(restoredDir);
        const walk = await boxWalkJourney(parent, { backup: join(parent, "second", "copy.boxw"), address, receiveKey: receiveKey!, files: join(parent, "walk-files") });
        const restoredResult = join(parent, "restored-result.json");
        const restoredCode = await launchDrive(ELECTRON, [...OFFLINE, ENTRY], { dataDir: restoredDir, resultPath: restoredResult, journey: walk, shots });
        const restored = readResult(restoredResult);
        if (restored.checks.drive !== "ok") console.error(JSON.stringify(restored, null, 2));
        expect(restoredCode).toBe(0);
        await assertDriveJourney(restored, walk.files, restoredDir);
        // 3. seven owner moves on a wallet made here, each on a key line of its own; then the safety journey
        const ownerDir = join(parent, "owner-wallet");
        mkdirSync(ownerDir);
        const owners = await ownerMoveJourney(parent, ownerDir);
        const ownerResult = join(parent, "owner-result.json");
        writeFileSync(owners.stepsPath, JSON.stringify([...readSteps(owners.stepsPath), ...safetyJourney]));
        const code = await launchDrive(ELECTRON, [...OFFLINE, ENTRY], { dataDir: ownerDir, resultPath: ownerResult, journey: owners, shots });
        const details = readResult(ownerResult);
        if (details.checks.drive !== "ok") console.error(JSON.stringify(details, null, 2));
        expect(code).toBe(0);
        expect(details.checks.drive).toBe("ok");
        const counts = JSON.parse(readFileSync(join(ownerDir, "smoke-send-counts.json"), "utf8"));
        // Every read of the chain this launch makes, by the step that makes it. The smoke reader (main/index.ts) counts a
        // read of any outpoint that is not a Box's current one as a fee read; each one here is the wallet's fee coin,
        // read by walletCoin (service.ts) when a plan is made and again when the move is signed:
        //   Archive 1, transfer: the screen plans twice (to the owner's own receive ID, then to an external key after
        //     "Edit plan") and signs once: 3; open, reseal, withdraw, add sats, list: a plan and a signature each: 10;
        //   Archive 7, delist: a plan and a signature: 2; Send now: the fee coin's standing once more: 1. That is 16.
        //   The one read is the Box's standing before the one handoff (the delist), the one send.
        expect(counts).toEqual({ reads: 1, sends: 1, feeReads: 16 });
        // seven records: the listed Box the wallet restored, and the six imported through the screen
        const ownerRegistry = JSON.parse(readFileSync(join(ownerDir, "registry.json"), "utf8")) as { boxes: { label: string; pending: { action: string } | null }[] };
        expect(ownerRegistry.boxes.map((box) => box.label)).toEqual(["Archive 7", "Archive 1", "Archive 2", "Archive 3", "Archive 4", "Archive 5", "Archive 6"]);
        for (const box of ownerRegistry.boxes) expect(box.pending).toMatchObject(box.pending?.action === "delist" ? { action: "delist", exportedTo: null, watch: { status: "pending" }, handoffOutcome: "accepted" } : { watch: null, broadcastAt: null });
        console.log(`Owner launch: ${JSON.stringify(counts)}`);
        // 4. Restart behind the unlock screen with the persisted watches and the quarantine record. No network or broadcast operation.
        //    (the owner wallet is ahead of its backup after seven moves, so the unlock journey's last wait, "BACKUP IS UP TO DATE", is not part of this launch)
        const registryPath = join(ownerDir, "registry.json");
        const registry2 = JSON.parse(readFileSync(registryPath, "utf8"));
        // by name, not by place. Two different Boxes play the two parts: the one whose move was handed over and is watched
        // (the transfer), and one whose signed file left this wallet and is applied here on the owner's word (the withdrawal);
        // the opening that the test applied itself is a third.
        const watched = registry2.boxes.find((box: { label: string }) => box.label === "Archive 1");
        const outside = registry2.boxes.find((box: { label: string }) => box.label === "Archive 4");
        const extra = await prepareStatusRecords(parent, ownerDir);
        const apply = "I sent the signed file with another tool and it confirmed — apply it here";
        const provenance = "Applied on your word · not checked by this wallet";
        writeFileSync(owners.stepsPath, JSON.stringify([{ wait: 600 }, ...unlockJourney(OWNER_PASSWORD).slice(0, -1), { text: "Your wallet" }, ...restartSafety, ...extra, { click: watched.label }, { click: "Where is my move?" }, { text: "Check the chain" }, { notext: apply }, { shot: "status-watched" }, ...waitingScreens, { click: "Back to the Box" }, { click: "Boxes" }, { click: outside.label }, { click: "Where is my move?" }, { text: apply }, { notext: "Check the chain" }, { click: apply }, { text: provenance }, { text: "Download signed file" }, { shot: "status-owner-applied" }, { click: "Ledger" }, { click: "Inspect local key records" }, { text: provenance }]));
        const statusResult = join(parent, "status-result.json");
        const statusCode = await launchDrive(ELECTRON, [...OFFLINE, ENTRY], { dataDir: ownerDir, resultPath: statusResult, journey: owners, shots });
        const status = readResult(statusResult);
        if (status.checks.drive !== "ok") console.error(JSON.stringify(status, null, 2));
        expect(statusCode).toBe(0);
        expect(status.checks).toMatchObject({ boxes: "locked", keys: "locked", ledgerLock: "locked" });
        expect(status.checks.drive).toBe("ok");
        // applied on the word, from the file the owner named: the record now holds exactly the signed bytes that file holds
        const applied = JSON.parse(readFileSync(registryPath, "utf8")).boxes.find((box: { label: string }) => box.label === "Archive 4");
        expect(applied.history.at(-1).signedHex).toBe(readFileSync(outside.pending.exportedTo, "utf8"));
        // After the restart the wallet file and the device agree on every Box. The audit trail shows why that is a proof:
        // a wallet locked before its mirror was written leaves the wallet behind ("wallet.mirror-failed"), and the next
        // unlock brings it level again; the move applied in this launch on the owner's word was mirrored as well.
        expect(readFileSync(join(ownerDir, "events.jsonl"), "utf8")).toContain('"event":"wallet.mirror-failed"');
        const device = JSON.parse(readFileSync(registryPath, "utf8")) as { boxes: { boxId: string; history: unknown[]; pending: unknown }[] };
        const copy = WalletStore.open({ dataDir: ownerDir });
        try {
          await copy.unlock(OWNER_PASSWORD);
          const mirrored = copy.records().registry as unknown as { boxId: string; history: unknown[]; pending: unknown }[];
          copy.lock();
          expect(mirrored.length).toBe(device.boxes.length);
          for (const box of device.boxes) {
            const inWallet = mirrored.find((record) => record.boxId === box.boxId);
            expect(inWallet?.history.length).toBe(box.history.length);
            expect(inWallet?.pending != null).toBe(box.pending != null);
          }
        } finally {
          copy.close();
        }
      } finally {
        first.destroy();
        // BOXSV_SMOKE_KEEP=1 leaves the temporary directory for looking at what a failed run left behind
        if (process.env.BOXSV_SMOKE_KEEP === "1") console.error(`kept ${parent}`);
        else rmSync(parent, { recursive: true, force: true });
      }
    },
    { timeout: 420_000 },
  );
});
