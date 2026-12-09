import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertDriveJourney, launchDrive, prepareDriveJourney, ownerMoveJourney } from "./drive-journey";

// End-to-end UI drive (opt-in: BOXSV_SMOKE=1 after `bun run build`): the real Electron binary runs
// the built app against a TEMPORARY data directory and walks the real screens through the whole
// owner journey: first run -> import a fixture Box -> create a receive key (plain shares) -> back up
// the Box's current key (password) -> plan a seal -> sign -> export ("signed, not broadcast") -> the
// ledger shows the key released -> Settings: the broadcast switch, off by default, turned on and off
// again -> the signed move's status line ("Not broadcast"). Dialogs answer from a scripted queue
// (BOXSV_SMOKE_PATHS). Exit 0 only when every step holds. The drive never presses Broadcast or
// "Check the chain": nothing is sent, no chain is asked anything. The journey itself lives in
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
        const exitCode = await launchDrive(ELECTRON, [...OFFLINE, ENTRY], { dataDir, resultPath, journey, shots });
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
        if (result.checks.drive !== "ok") console.error(JSON.stringify(result, null, 2));
        expect(exitCode).toBe(0);
        assertDriveJourney(result, journey.files, dataDir);
        const ownerDir=join(parent,'owner-wallet');
        const owners=await ownerMoveJourney(parent,ownerDir);
        const ownerResult=join(parent,'owner-result.json');
        const code=await launchDrive(ELECTRON,[...OFFLINE,ENTRY],{dataDir:ownerDir,resultPath:ownerResult,journey:owners,shots});
        const details=JSON.parse(readFileSync(ownerResult,'utf8'));
        if(details.checks.drive!=='ok') console.error(JSON.stringify(details,null,2));
        expect(code).toBe(0);
        expect(details.checks.drive).toBe('ok');
        for(const box of JSON.parse(readFileSync(join(ownerDir,'registry.json'),'utf8')).boxes) expect(box.pending).toMatchObject({watch:null,broadcastAt:null});
      } finally {
        journey.destroy();
        rmSync(parent, { recursive: true, force: true });
      }
    },
    { timeout: 240_000 },
  );
});
