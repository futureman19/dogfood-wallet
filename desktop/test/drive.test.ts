import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {agentJourney,safetyJourney,restartSafety,unlockJourney,restoreJourney} from './drive-journey';
import {WalletStore} from '../src/main/wallet-store';
import { assertDriveJourney, launchDrive, prepareDriveJourney, ownerMoveJourney, prepareStatusRecords, waitingScreens } from "./drive-journey";

// End-to-end UI drive (opt-in: BOXSV_SMOKE=1 after `bun run build`): the real Electron binary runs
// the built app against a TEMPORARY data directory and walks the real screens through the whole
// owner journey: first run -> import a fixture Box -> create a receive key (plain shares) -> back up
// the Box's current key (password) -> plan a seal -> sign -> export ("signed, not broadcast") -> the
// ledger shows the key released -> Settings: the broadcast switch, off by default, turned on and off
// again -> the signed move's status line ("Not broadcast"). Dialogs answer from a scripted queue
// (BOXSV_SMOKE_PATHS). Only this smoke drive presses Send now, against a scripted reader and
// sender. Nothing reaches a real chain. The journey itself lives in
// test/drive-journey.ts; the same one runs against the packaged exe in test/package.test.ts.

const ROOT = resolve(import.meta.dir, "..");
const ELECTRON = join(ROOT, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const ENTRY = join(ROOT, "out", "main", "index.js");
const enabled = process.env.BOXSV_SMOKE === "1";
const built = existsSync(ENTRY);

/**
 * Chromium switches that leave the drive no way out to a network: names resolve to nothing and any
 * request is routed to a dead proxy. (The main process needs no such switch: in a --smoke run the
 * service's chain reader is built without a fetch at all.)
 */
const OFFLINE = ["--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9"];

describe("UI drive (opt-in: BOXSV_SMOKE=1 after bun run build)", () => {
  test.skipIf(!enabled || !built)(
    "first run -> import -> receive key -> backup -> plan -> sign -> export -> ledger, through the real screens",
    async () => {
      const parent = mkdtempSync(join(tmpdir(), "boxsv-drive-"));
      const dataDir = join(parent, "wallet");
      // optional pictures of every screen on the way (kept after the run; the window is shown for them)
      const shots = process.env.BOXSV_SMOKE_SHOT_DIR || undefined;
      mkdirSync(dataDir);
      const journey = await prepareDriveJourney(parent);
      try {
        const resultPath = join(parent, "result.json");
        writeFileSync(journey.stepsPath,JSON.stringify([...JSON.parse(readFileSync(journey.stepsPath,'utf8')),...agentJourney]));
        const exitCode = await launchDrive(ELECTRON, [...OFFLINE, ENTRY], { dataDir, resultPath, journey, shots });
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
        if (result.checks.drive !== "ok") console.error(JSON.stringify(result, null, 2));
        console.log(`UI drive clipboard: ${result.checks.clipboard}`);
        expect(exitCode).toBe(0);
        assertDriveJourney(result, journey.files, dataDir);
        const source=WalletStore.open({dataDir});
        let address:string;
        try {address=(await source.unlock('disposable journey wallet')).address!;expect(address).toBeTruthy();} finally {source.close();}
        const restoredDir=join(parent,'restored');mkdirSync(restoredDir);
        writeFileSync(journey.stepsPath,JSON.stringify(restoreJourney(address)));
        writeFileSync(journey.queuePath,JSON.stringify([join(parent,'second','copy.boxw')]));
        const restoredResult=join(parent,'restored-result.json');
        const restoredCode=await launchDrive(ELECTRON,[...OFFLINE,ENTRY],{dataDir:restoredDir,resultPath:restoredResult,journey,shots});
        expect(JSON.parse(readFileSync(restoredResult,'utf8')).checks.drive).toBe('ok');expect(restoredCode).toBe(0);
        const ownerDir=join(parent,'owner-wallet');
        const owners=await ownerMoveJourney(parent,ownerDir);
        owners.chainAnswer=journey.chainAnswer;
        const ownerResult=join(parent,'owner-result.json');
        writeFileSync(owners.stepsPath,JSON.stringify([...JSON.parse(readFileSync(owners.stepsPath,'utf8')),...safetyJourney]));
        const code=await launchDrive(ELECTRON,[...OFFLINE,ENTRY],{dataDir:ownerDir,resultPath:ownerResult,journey:owners,shots});
        const details=JSON.parse(readFileSync(ownerResult,'utf8'));
        if(details.checks.drive!=='ok') console.error(JSON.stringify(details,null,2));
        expect(code).toBe(0);
        expect(details.checks.drive).toBe('ok');
        const counts=JSON.parse(readFileSync(join(ownerDir,'smoke-send-counts.json'),'utf8'));
        expect(counts).toEqual({reads:1,sends:1,feeReads:8}); // seven owner signatures, one handoff
        for(const box of JSON.parse(readFileSync(join(ownerDir,'registry.json'),'utf8')).boxes) expect(box.pending).toMatchObject(box.pending.action==='delist'?{exportedTo:null,watch:{status:'pending'},handoffOutcome:'accepted'}:{watch:null,broadcastAt:null});
        console.log(`Before export: reads=${counts.reads}, sends=${counts.sends}`);
        // Restart with a disposable persisted watch. No network or broadcast operation.
        const registryPath = join(ownerDir, 'registry.json');
        const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
        const [watched, outside] = registry.boxes;
        const extra = await prepareStatusRecords(ownerDir);
        const apply = 'I sent the signed file with another tool and it confirmed — apply it here';
        const provenance = 'Applied on your word · not checked by this wallet';
        writeFileSync(owners.stepsPath, JSON.stringify([{wait:600},...extra,{click:watched.label},{click:'Where is my move?'},{text:'Check the chain'},{notext:apply},{shot:'status-watched'},...waitingScreens,{click:'Back to the Box'},{click:'Boxes'},{click:outside.label},{click:'Where is my move?'},{text:apply},{notext:'Check the chain'},{click:apply},{text:provenance},{text:'Download signed file'},{shot:'status-owner-applied'},{click:'Ledger'},{click:'Inspect local key records'},{text:provenance}]));
        const statusResult = join(parent,'status-result.json');
        const [startup,...remainder]=JSON.parse(readFileSync(owners.stepsPath,'utf8'));
        writeFileSync(owners.stepsPath,JSON.stringify([startup,...unlockJourney(),...restartSafety,...remainder]));
        const statusCode = await launchDrive(ELECTRON,[...OFFLINE,ENTRY],{dataDir:ownerDir,resultPath:statusResult,journey:owners,shots});
        const status = JSON.parse(readFileSync(statusResult,'utf8'));
        if (status.checks.drive !== 'ok') console.error(status);
        expect(statusCode).toBe(0);
        expect(status.checks).toMatchObject({boxes:'locked', keys:'locked', ledgerLock:'locked'});
        expect(status.checks.drive).toBe('ok');
        const applied = JSON.parse(readFileSync(registryPath,'utf8')).boxes[1];
        expect(applied.history.at(-1).signedHex).toBe(readFileSync(outside.pending.exportedTo,'utf8'));
      } finally {
        journey.destroy();
        rmSync(parent, { recursive: true, force: true });
      }
    },
    { timeout: 240_000 },
  );
});
