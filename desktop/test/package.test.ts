import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { assertDriveJourney, launchDrive, prepareDriveJourney } from "./drive-journey";

// Verification of the PACKAGED binaries (opt-in: BOXSV_PACKAGE_TEST=1, on Windows, after `bun run
// dist:win`). It launches the artifacts under desktop/release/ - never the development build - with
// the smoke contract of smoke.test.ts (`--smoke`, BOXSV_DATA_DIR, BOXSV_SMOKE_RESULT):
//
//   1. the portable exe, launched directly - and once more through the whole owner journey of
//      test/drive.test.ts, so the packaged restore proof (its worker, from inside the asar), the
//      signing and the export run from the packaged files too;
//   2. the NSIS installer: a silent install into a TEMPORARY directory (`/S /D=<dir>`, /D last and
//      unquoted), the installed exe with the same smoke contract, then the silent uninstall - and
//      the installed exe must be gone.
//
// Every launch points BOXSV_DATA_DIR at a temporary directory, and the owner's real profile directory
// is compared before and after each launch. The installer test is skipped when an installation is
// already registered, when one of its shortcuts already exists or when the default per-user
// location is taken: installing over any of those would replace or remove it.
//
// What the installer writes outside its install directory: the per-user registry keys and the
// Desktop and Start Menu shortcuts (the uninstaller removes all of them), a copy of the installer
// for differential updates under %LOCALAPPDATA% and the uninstaller's temporary copy of itself in
// %TEMP% (neither is removed by the uninstaller; the test deletes both when the test created them).
// Windows itself also notes the Start Menu shortcut in its own caches, keyed by the appId; those
// are the shell's bookkeeping and are left alone.

const ROOT = resolve(import.meta.dir, "..");
const enabled = process.env.BOXSV_PACKAGE_TEST === "1";
const windows = process.platform === "win32";
const runTests = enabled && windows;

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string; productName: string; version: string };
const PRODUCT = pkg.productName;
const RELEASE = join(ROOT, "release");
const PORTABLE = join(RELEASE, `${PRODUCT} ${pkg.version}.exe`);
const INSTALLER = join(RELEASE, `${PRODUCT} Setup ${pkg.version}.exe`);
const APP_EXE = `${PRODUCT}.exe`;
const UNINSTALLER = `Uninstall ${PRODUCT}.exe`;
const built = existsSync(PORTABLE) && existsSync(INSTALLER);

/** Everything of the smoke contract except the two paths this file chooses per launch. */
function smokeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // the launch smoke only: never a scripted UI drive, a screenshot or a plain Node run
  for (const name of ["BOXSV_SMOKE_DRIVE", "BOXSV_SMOKE_PATHS", "BOXSV_SMOKE_SHOT", "BOXSV_SMOKE_SHOT_DIR", "BOXSV_SMOKE_SHOW", "ELECTRON_RUN_AS_NODE"]) delete env[name];
  env.ELECTRON_ENABLE_LOGGING = "";
  return env;
}

/** Runs a program to completion. Its exit code, or null when it had to be killed after the timeout. */
function run(exe: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv; verbatim?: boolean; quiet?: boolean }): Promise<number | null> {
  return new Promise((resolveExit) => {
    const child = spawn(exe, args, {
      env: options.env ?? smokeEnv(),
      stdio: options.quiet ? "ignore" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // NSIS reads /D= from the raw command line: with this set nothing is quoted, exactly as given
      windowsVerbatimArguments: options.verbatim === true,
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const timer = setTimeout(() => {
      // the whole tree: the portable launcher has the app as a child of its own
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill();
      resolveExit(null);
    }, options.timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); console.error(`${exe} could not be started: ${error.message}`); resolveExit(-1); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 && output) console.error(`--- ${exe} ${args.join(" ")} (exit ${code}) ---\n${output.slice(-4000)}`);
      resolveExit(code);
    });
  });
}

async function waitFor(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > until) return false;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  return true;
}

/**
 * The uninstaller does its work from a copy of itself in %TEMP%\~nsu.tmp and, run silently, leaves
 * that copy behind. Removes the copies this test's uninstall left (the files that appeared since
 * `before`) and the directory when the test created it.
 */
async function removeNsisUninstallerCopy(dir: string, before: string[] | null): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    const added = existsSync(dir) ? readdirSync(dir).filter((name) => before === null || !before.includes(name)) : [];
    if (added.length === 0) break;
    try {
      for (const name of added) rmSync(join(dir, name), { recursive: true, force: true });
    } catch {
      // still in use: the copy is finishing
    }
    if (Date.now() > until) break;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  if (before === null && existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
}

/** The owner's real Electron profile directory for this app (a packaged run without --smoke). */
function realUserDataDir(): string {
  return join(process.env.APPDATA ?? "", PRODUCT);
}

function snapshotDir(dir: string): { exists: false } | { exists: true; modified: number; entries: string[] } {
  if (!existsSync(dir)) return { exists: false };
  return { exists: true, modified: statSync(dir).mtimeMs, entries: readdirSync(dir).sort() };
}

function shellOutput(command: string): string {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true }).stdout.trim();
}

function regKeyExists(key: string): boolean {
  return spawnSync("reg", ["query", key], { windowsHide: true, stdio: "ignore" }).status === 0;
}

function regValue(key: string, name: string): string | null {
  const out = spawnSync("reg", ["query", key, "/v", name], { encoding: "utf8", windowsHide: true });
  const line = out.stdout.split(/\r?\n/).find((text) => /REG_\w+/.test(text));
  return line === undefined ? null : line.replace(/^\s*\S+\s+REG_\w+\s*/, "").trim();
}

function regKeyDelete(key: string): void {
  if (!regKeyExists(key)) return;
  console.error(`removing a registry key the uninstaller left behind: ${key}`);
  spawnSync("reg", ["delete", key, "/f"], { windowsHide: true, stdio: "ignore" });
}

/**
 * electron-builder names the installer's registry keys after the appId: a UUID v5 in its own
 * namespace. Derived here with plain sha1 so the test can recognise an existing installation.
 */
function appIdGuid(appId: string): string {
  const bytes = createHash("sha1").update(Buffer.from("50e065bc313411e69bab38c9862bdaf3", "hex")).update(appId, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A registry path (HKCU\\ or HKLM\\) or a file path. */
function taken(path: string): boolean {
  return path.startsWith("HKCU\\") || path.startsWith("HKLM\\") ? regKeyExists(path) : existsSync(path);
}

/**
 * What an installation of this app owns outside its install directory: the registry keys (per user
 * and per machine), the two shortcuts, the installer's own copy for differential updates, and the
 * default per-user location it would go to without /D.
 */
function installationFootprint(): { registry: string[]; shortcuts: string[]; store: string; defaultDir: string } {
  const appId = /^appId:\s*(\S+)\s*$/m.exec(readFileSync(join(ROOT, "electron-builder.yml"), "utf8"))?.[1];
  if (!appId) throw new Error("appId not found in electron-builder.yml");
  const guid = appIdGuid(appId);
  const local = process.env.LOCALAPPDATA ?? "";
  const folders = shellOutput("[Environment]::GetFolderPath('Desktop'); [Environment]::GetFolderPath('Programs')").split(/\r?\n/);
  if (folders.length < 2 || !folders[0] || !folders[1]) throw new Error("the Desktop and the Programs shell folders could not be resolved");
  return {
    registry: [
      `HKCU\\Software\\${guid}`,
      `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`,
      `HKLM\\Software\\${guid}`,
      `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`,
    ],
    shortcuts: [join(folders[0], `${PRODUCT}.lnk`), join(folders[1], `${PRODUCT}.lnk`)],
    store: join(local, `${pkg.name.toLowerCase()}-updater`, "installer.exe"),
    defaultDir: join(local, "Programs", PRODUCT),
  };
}

// Only when opted in: the registry and shell-folder lookups stay out of the plain `bun test`.
const footprint = runTests && built ? installationFootprint() : null;
const alreadyInstalled = footprint === null ? [] : [...footprint.registry, ...footprint.shortcuts, footprint.defaultDir].filter(taken);
if (alreadyInstalled.length > 0) console.error(`the installer test is skipped, an installation or its shortcuts already exist:\n  ${alreadyInstalled.join("\n  ")}`);

/** One launch of a packaged exe with the smoke contract; the same assertions as smoke.test.ts. */
async function packagedSmoke(exe: string, label: string): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), "boxsv-pkg-smoke-"));
  const dataDir = join(parent, "wallet");
  const resultPath = join(parent, "result.json");
  mkdirSync(dataDir);
  const profileBefore = snapshotDir(realUserDataDir());
  try {
    const code = await run(exe, ["--smoke"], { timeoutMs: 180_000, env: { ...smokeEnv(), BOXSV_DATA_DIR: dataDir, BOXSV_SMOKE_RESULT: resultPath } });
    expect(code, `${label}: exit code`).toBe(0);
    const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
    expect(result.code, `${label}: result file`).toBe(0);
    expect(result.checks.bridgeExposed).toBe(true);
    expect(result.checks.noNodeInRenderer).toBe(true);
    expect(result.checks.bridgeKeys).toBe("invoke");
    expect(result.checks.rendererScreen).toBe(true);
    expect(result.checks.boxes).toBe(0);
    expect(result.checks.keys).toBe(0);
    expect(result.checks.infoBroadcast, `${label}: the service must answer broadcast "never"`).toBe("never");
    expect(result.checks.ledgerLock).toBe(false);
    expect(result.checks.firstRun).toBe(null);
    const files = readdirSync(dataDir).sort();
    expect(files).toContain("keys");
    expect(files.every((name) => ["events.jsonl", "keys", "registry.json", "settings.json"].includes(name))).toBe(true);
    expect(readdirSync(join(dataDir, "keys")).sort()).toEqual([]);
    console.log(`${label} ${exe}: ${JSON.stringify(result.checks)}`);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
  // the packaged run wrote its data under BOXSV_DATA_DIR only
  expect(snapshotDir(realUserDataDir()), `${label}: the owner's real profile directory must not change`).toEqual(profileBefore);
}

describe("packaged Windows binaries (opt-in: BOXSV_PACKAGE_TEST=1 on Windows after bun run dist:win)", () => {
  test.skipIf(!runTests || !built)(
    'the portable exe starts with the smoke contract, answers broadcast "never" and exits 0',
    async () => {
      console.log(`portable: ${PORTABLE} (${statSync(PORTABLE).size} bytes)`);
      await packagedSmoke(PORTABLE, "portable");
    },
    { timeout: 300_000 },
  );

  test.skipIf(!runTests || !built)(
    "the portable exe runs the owner journey in wallet mode: the packaged app restores a backup (the proof runs in the worker inside the asar) and signs",
    async () => {
      const parent = mkdtempSync(join(tmpdir(), "boxsv-pkg-drive-"));
      const dataDir = join(parent, "wallet");
      mkdirSync(dataDir);
      const journey = await prepareDriveJourney(parent);
      const profileBefore = snapshotDir(realUserDataDir());
      try {
        // optional pictures of every screen on the way (BOXSV_SMOKE_SHOT_DIR; the window is shown for them)
        const shots = process.env.BOXSV_SMOKE_SHOT_DIR || undefined;
        const resultPath = join(parent, "result.json");
        const exitCode = await launchDrive(PORTABLE, [], { dataDir, resultPath, journey, shots });
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
        if (result.checks.drive !== "ok") console.error(JSON.stringify(result, null, 2));
        expect(exitCode).toBe(0);
        await assertDriveJourney(result, journey.files, dataDir);
        console.log(`drive through the portable exe: ${JSON.stringify(result.checks)}`);
      } finally {
        journey.destroy();
        rmSync(parent, { recursive: true, force: true });
      }
      expect(snapshotDir(realUserDataDir()), "the owner's real profile directory must not change").toEqual(profileBefore);
    },
    { timeout: 360_000 },
  );

  test.skipIf(!runTests || !built || alreadyInstalled.length > 0)(
    "the installer installs silently into a temporary directory, the installed exe passes the smoke contract, the uninstaller removes it",
    async () => {
      const places = footprint!;
      const storeBefore = existsSync(places.store);
      const storeDir = dirname(places.store);
      const storeDirBefore = existsSync(storeDir);
      const nsisTemp = join(tmpdir(), "~nsu.tmp");
      const nsisTempBefore = existsSync(nsisTemp) ? readdirSync(nsisTemp) : null;
      const parent = mkdtempSync(join(tmpdir(), "boxsv-pkg-"));
      const installRoot = join(parent, "install");
      let installDir: string | null = null;
      try {
        console.log(`installer: ${INSTALLER} (${statSync(INSTALLER).size} bytes)`);
        // /S: silent. /D=<dir>: the install directory. It MUST be the last argument and unquoted.
        const installed = await run(INSTALLER, ["/S", `/D=${installRoot}`], { timeoutMs: 600_000, verbatim: true, quiet: true });
        expect(installed, "the installer's exit code").toBe(0);
        // an interactive install appends the product folder to a directory that lacks its name
        installDir = [installRoot, join(installRoot, PRODUCT)].find((dir) => existsSync(join(dir, APP_EXE))) ?? null;
        if (installDir === null) {
          // The installer ignored /D. Report where it went, remove what it created there, stop.
          const stray = existsSync(places.defaultDir) ? places.defaultDir : null;
          if (stray !== null) {
            await run(join(stray, UNINSTALLER), ["/S"], { timeoutMs: 600_000, quiet: true });
            await waitFor(() => !existsSync(join(stray, APP_EXE)), 180_000);
          }
          throw new Error(`the installer ignored /D=${installRoot}: ${APP_EXE} is not there${stray === null ? " and not in the default per-user location either" : ` - it was installed into ${stray} (uninstalled again)`}`);
        }
        const appExe = join(installDir, APP_EXE);
        console.log(`installed into: ${installDir}`);
        expect(existsSync(places.defaultDir), "nothing may be installed into the default per-user location").toBe(false);
        // registered for this user (and for nobody else), at exactly the directory that was asked for
        expect(places.registry.filter(taken)).toEqual([places.registry[0], places.registry[1]]);
        expect(regValue(places.registry[0], "InstallLocation")?.replace(/\\/g, "/").toLowerCase()).toBe(installDir.replace(/\\/g, "/").toLowerCase());
        expect(places.shortcuts.filter(existsSync), "the installer creates the Desktop and the Start Menu shortcut").toEqual(places.shortcuts);
        if (!storeBefore) console.log(`note: the installer also copied itself to ${places.store} (kept for differential updates; the uninstaller does not remove it)`);

        await packagedSmoke(appExe, "installed");

        // the silent uninstall: the uninstaller hands its work to a copy of itself and returns at once
        const uninstalled = await run(join(installDir, UNINSTALLER), ["/S"], { timeoutMs: 600_000, quiet: true });
        expect(uninstalled, "the uninstaller's exit code").toBe(0);
        const removed = await waitFor(() => !existsSync(appExe) && places.registry.every((key) => !regKeyExists(key)) && places.shortcuts.every((link) => !existsSync(link)), 180_000);
        expect(existsSync(appExe), `${APP_EXE} must be gone after the uninstall`).toBe(false);
        expect(removed, "the uninstaller removes the registry keys and the shortcuts").toBe(true);
        console.log(`after the uninstall: ${existsSync(installDir) ? `the install directory still holds ${readdirSync(installDir).join(", ")}` : "the install directory is gone"}`);
      } finally {
        // only what this test created: the temporary tree and - should the uninstaller have failed -
        // the registry keys, the shortcuts, the installer copy and the uninstaller's own temp copy
        rmSync(parent, { recursive: true, force: true });
        for (const key of places.registry) regKeyDelete(key);
        for (const link of places.shortcuts) if (existsSync(link)) rmSync(link, { force: true });
        if (!storeBefore && existsSync(places.store)) rmSync(places.store, { force: true });
        if (!storeDirBefore && existsSync(storeDir) && readdirSync(storeDir).length === 0) rmSync(storeDir, { recursive: true, force: true });
        await removeNsisUninstallerCopy(nsisTemp, nsisTempBefore);
      }
    },
    { timeout: 1_500_000 },
  );
});
