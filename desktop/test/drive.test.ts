import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertDriveJourney, launchDrive, prepareDriveJourney } from "./drive-journey";

// End-to-end UI drive (opt-in: BOXSV_SMOKE=1 after `bun run build`): the real Electron binary runs
// the built app against a TEMPORARY data directory and walks the real screens through the whole
// owner journey: first run -> import a fixture Box -> create a receive key (plain shares) -> back up
// the Box's current key (password) -> plan a seal -> sign -> export ("signed, not broadcast") -> the
// ledger shows the key released. Dialogs answer from a scripted queue (BOXSV_SMOKE_PATHS). Exit 0
// only when every step holds. The journey itself lives in test/drive-journey.ts; the same one runs
// against the packaged exe in test/package.test.ts.

const ROOT = resolve(import.meta.dir, "..");
const ELECTRON = join(ROOT, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const ENTRY = join(ROOT, "out", "main", "index.js");
const enabled = process.env.BOXSV_SMOKE === "1";
const built = existsSync(ENTRY);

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
        const exitCode = await launchDrive(ELECTRON, [ENTRY], { dataDir, resultPath, journey, shots });
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
        if (result.checks.drive !== "ok") console.error(JSON.stringify(result, null, 2));
        expect(exitCode).toBe(0);
        assertDriveJourney(result, journey.files, dataDir);
      } finally {
        journey.destroy();
        rmSync(parent, { recursive: true, force: true });
      }
    },
    { timeout: 240_000 },
  );
});
