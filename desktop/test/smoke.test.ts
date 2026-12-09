import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Launch smoke test: the real Electron binary, the built app, a TEMPORARY data directory. It is
// opt-in (BOXSV_SMOKE=1, after `bun run build`) so the plain `bun test` never spawns a GUI app.
// The app is started with --smoke: it opens the real window and the real service, runs its checks
// through the same dispatch the renderer uses, writes a result file and exits 0 only if all hold.

const ROOT = resolve(import.meta.dir, "..");
const ELECTRON = join(ROOT, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const ENTRY = join(ROOT, "out", "main", "index.js");
const enabled = process.env.BOXSV_SMOKE === "1";
const built = existsSync(ENTRY);

/**
 * Chromium switches that leave the smoke run no way out to a network: names resolve to nothing and
 * any request is routed to a dead proxy. (The main process needs no such switch: in a --smoke run the
 * service's chain reader is built without a fetch at all.)
 */
const OFFLINE = ["--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9"];

describe("launch smoke (opt-in: BOXSV_SMOKE=1 after bun run build)", () => {
  // Skipped unless the build exists and BOXSV_SMOKE=1 is set: the plain `bun test` never spawns a GUI app.
  test.skipIf(!enabled || !built)(
    "the app starts, exposes only the bridge, and exits 0",
    async () => {
      const parent = mkdtempSync(join(tmpdir(), "boxsv-smoke-"));
      const dataDir = join(parent, "wallet");
      const resultPath = join(parent, "result.json");
      mkdirSync(dataDir);
      try {
        const code = await new Promise<number | null>((resolveExit) => {
          const child = spawn(ELECTRON, [...OFFLINE, ENTRY, "--smoke"], {
            env: { ...process.env, BOXSV_DATA_DIR: dataDir, BOXSV_SMOKE_RESULT: resultPath, ELECTRON_ENABLE_LOGGING: "", ELECTRON_RENDERER_URL: "http://127.0.0.1:1" },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
          child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
          const timer = setTimeout(() => { child.kill(); resolveExit(null); }, 120_000);
          child.on("exit", (exitCode) => { clearTimeout(timer); if (exitCode !== 0) console.error(output.slice(-4000)); resolveExit(exitCode); });
        });
        expect(code).toBe(0);
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
        expect(result.code).toBe(0);
        expect(result.checks.bridgeExposed).toBe(true);
        expect(result.checks.noNodeInRenderer).toBe(true);
        expect(result.checks.bridgeKeys).toBe("invoke");
        expect(result.checks.rendererScreen).toBe(true);
        expect(result.checks.boxes).toBe(0);
        expect(result.checks.keys).toBe(0);
        expect(result.checks.infoBroadcast).toBe("never");
        expect(result.checks.ledgerLock).toBe(false);
        expect(result.checks.firstRun).toBe(null);
        // the temporary data directory holds nothing but the registry, settings, events and the key ledger
        // (files appear when first written; a fresh start creates only the ledger directory)
        const files = readdirSync(dataDir).sort();
        expect(files).toContain("keys");
        expect(files.every((name) => ["events.jsonl", "keys", "registry.json", "settings.json"].includes(name))).toBe(true);
        expect(readdirSync(join(dataDir, "keys")).sort()).toEqual([]);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    },
    { timeout: 150_000 },
  );
});
