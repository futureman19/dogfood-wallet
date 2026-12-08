import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backupText, createBackup } from "../../src/boxsv/core/backup";
import { executeGenesis } from "../../src/boxsv/core/build";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { FIXTURE_BOX_ID, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import type { DriveStep } from "../src/main/smoke-drive";

// End-to-end UI drive (opt-in: BOXSV_SMOKE=1 after `bun run build`): the real Electron binary runs
// the built app against a TEMPORARY data directory and this script walks the real screens through
// the whole owner journey: first run -> import a fixture Box -> create a receive key (plain shares)
// -> back up the Box's current key (password) -> plan a seal -> sign -> export ("signed, not
// broadcast") -> the ledger shows the key released -> Settings: the broadcast switch, off by
// default, turned on and off again -> the signed move's status line ("Not broadcast"). Dialogs
// answer from a scripted queue (BOXSV_SMOKE_PATHS). Exit 0 only when every step held. The drive
// never presses Broadcast or Check the chain: nothing is sent, no chain is asked anything.
//
// Disposable deterministic test keys. NEVER FUND.

const ROOT = resolve(import.meta.dir, "..");
const ELECTRON = join(ROOT, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const ENTRY = join(ROOT, "out", "main", "index.js");
const enabled = process.env.BOXSV_SMOKE === "1";
const built = existsSync(ENTRY);

/** Chromium switches that leave the drive no way out to a network (names resolve to nothing, every request goes to a dead proxy). */
const OFFLINE = ["--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9"];

const fwd = (path: string): string => path.split("\\").join("/");

describe("UI drive (opt-in: BOXSV_SMOKE=1 after bun run build)", () => {
  test.skipIf(!enabled || !built)(
    "first run -> import -> receive key -> backup -> plan -> sign -> export -> ledger, through the real screens",
    async () => {
      const owner = testKey("desktop-drive-owner");
      const parent = mkdtempSync(join(tmpdir(), "boxsv-drive-"));
      const dataDir = join(parent, "wallet");
      const files = join(parent, "files");
      // optional pictures of every screen on the way (kept after the run; the window is shown for them)
      const shots = process.env.BOXSV_SMOKE_SHOT_DIR || undefined;
      mkdirSync(dataDir);
      mkdirSync(files);
      try {
        // the fixture Box: a deposit built by the core, imported the way an owner would
        const funding = feeUtxo(20_000, 950);
        const genesis = await executeGenesis({
          request: { action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: owner.keyId, satoshis: 1000n },
          template: loadPinnedTemplate(), policy: { network: 0 }, parent: null,
          funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
        });
        const SOURCE_PASSWORD = "the-source-password-1";
        const NEW_PASSWORD = "the-new-password-2";
        const sourceBackup = join(files, "source-backup.json");
        writeFileSync(sourceBackup, backupText(createBackup(owner, SOURCE_PASSWORD)));
        const fee = feeUtxo(20_000, 951);
        const v = {
          genesisHex: genesis.txHex, sourceBackup: fwd(sourceBackup), sourcePassword: SOURCE_PASSWORD, newPassword: NEW_PASSWORD,
          feeHex: fee.source.toHex(), wif: fee.key.toWif(), manifest: fixtureHash("boxsv42-g2-slice4-drive-manifest"),
        };
        const stepsPath = join(parent, "steps.json");
        const queuePath = join(parent, "paths.json");
        // the fixture values go into the steps; {{keyId}} stays for the drive to fill in at run time
        const values = v as Record<string, string>;
        writeFileSync(stepsPath, JSON.stringify(steps()).replace(/\{\{(genesisHex|sourceBackup|sourcePassword|newPassword|feeHex|wif|manifest)\}\}/g, (_m, name: string) => values[name]!));
        // every dialog in order: receive key (backup + 3 plain shares), the Box key's new password backup, the export
        writeFileSync(queuePath, JSON.stringify([
          join(files, "receive-backup.json"), join(files, "share-1.json"), join(files, "share-2.json"), join(files, "share-3.json"),
          join(files, "box-backup.json"), join(files, "seal.tx.hex"),
        ].map(fwd)));
        const resultPath = join(parent, "result.json");
        const exitCode = await new Promise<number | null>((resolveExit) => {
          const child = spawn(ELECTRON, [...OFFLINE, ENTRY, "--smoke"], {
            env: { ...process.env, BOXSV_DATA_DIR: dataDir, BOXSV_SMOKE_RESULT: resultPath, BOXSV_SMOKE_DRIVE: stepsPath, BOXSV_SMOKE_PATHS: queuePath, BOXSV_SMOKE_SHOT_DIR: shots ?? "", BOXSV_SMOKE_SHOW: shots ? "1" : "" },
            stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
          child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
          const timer = setTimeout(() => { child.kill(); resolveExit(null); }, 180_000);
          child.on("exit", (code) => { clearTimeout(timer); if (code !== 0) console.error(output.slice(-3000)); resolveExit(code); });
        });
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { code: number; checks: Record<string, unknown> };
        if (result.checks.drive !== "ok") console.error(JSON.stringify(result, null, 2));
        expect(exitCode).toBe(0);
        expect(result.checks.drive).toBe("ok");
        // what the journey left on disk, in the temporary file area only
        expect(readdirSync(files).map(fwd).sort()).toEqual(["box-backup.json", "receive-backup.json", "seal.tx.hex", "share-1.json", "share-2.json", "share-3.json", "source-backup.json"]);
        expect(readFileSync(join(files, "seal.tx.hex"), "utf8")).toMatch(/^[0-9a-f]+$/);
        // one ledger record (the key that signed) and the archived signed bytes, in the temporary data dir
        const ledgerFiles = readdirSync(join(dataDir, "keys"));
        expect(ledgerFiles.filter((name) => name.endsWith(".json"))).toHaveLength(1);
        expect(ledgerFiles.length).toBe(2);
        // the broadcast switch was turned on and off again through the real screen, and is off on disk;
        // nothing was broadcast: the move is still exported-and-not-sent
        expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"))).toMatchObject({ allowBroadcast: false, allowBroadcastAt: null });
        const events = readFileSync(join(dataDir, "events.jsonl"), "utf8");
        expect(events).toContain('"event":"broadcast.enabled"');
        expect(events).toContain('"event":"broadcast.disabled"');
        expect(events).not.toContain('"event":"move.broadcast"');
        expect(JSON.parse(readFileSync(join(dataDir, "registry.json"), "utf8")).boxes[0].pending).toMatchObject({ watch: null, broadcastAt: null });
      } finally {
        owner.destroy();
        rmSync(parent, { recursive: true, force: true });
      }
    },
    { timeout: 240_000 },
  );
});

function steps(): DriveStep[] {
  return [
    { wait: 600 },
    { text: "Lost device + lost backup = locked forever" },
    { shot: "01-first-run" },
    { click: "I understand that lost device" },
    { click: "open the wallet" },
    { text: "No Boxes yet" },
    { shot: "02-boxes-empty" },
    { click: "Import a Box" },
    { shot: "02b-import" },
    { fill: ["02000000", "{{genesisHex}}"] },
    { fill: ["Label", "fixture 1"] },
    { click: "Check and import" },
    { text: "No verified backup of the current key" },
    { text: "official Box" },
    { shot: "03-box-detail" },
    { click: "Receive" },
    { click: "Create a receive key" },
    { text: "Two of your three people together can recover this Box" },
    { shot: "04-backup-choose" },
    { click: "I understand: lost device" },
    { click: "Continue" },
    { fill: ["Label for this key", "rotation 1"] },
    { shot: "05-backup-form" },
    { click: "Create the key, write the backup" },
    { text: "Verified." },
    { shot: "06-backup-verified" },
    { eval: 'window.boxsv.invoke("listKeys", undefined).then((keys) => keys.find((k) => k.label === "rotation 1").keyId)', as: "keyId" },
    { click: "Done" },
    { text: "fixture 1" },
    { shot: "07-boxes-list" },
    { click: "fixture 1" },
    { click: "Back up the current key" },
    { text: "Back up the Box's current key" },
    { click: "Password" },
    { click: "Continue" },
    { fill: ["Existing backup file", "{{sourceBackup}}"] },
    { fill: ["Password of the existing backup", "{{sourcePassword}}"] },
    { fill: ["Password (one prompt", "{{newPassword}}"] },
    { fill: ["Repeat the password", "{{newPassword}}"] },
    { shot: "08-box-backup-form" },
    { click: "Write the backup and run the restore check" },
    { text: "backup verified = true" },
    { shot: "09-box-backup-verified" },
    { click: "Back to the Box" },
    { text: "Backup verified: this key's backup was restored" },
    { shot: "10-box-detail-ready" },
    { click: "css:button[data-action=seal]" },
    { text: "Signed, not broadcast" },
    { fill: ["One of your keys", "{{keyId}}"] },
    { fill: ["Manifest hash", "{{manifest}}"] },
    { fill: ["02000000", "{{feeHex}}"] },
    { fill: ["WIF private key", "{{wif}}"] },
    { shot: "11-action-parameters" },
    { click: "Plan it" },
    { text: "I approve this move" },
    { shot: "12-action-plan" },
    { click: "I approve this move" },
    { fill: ["Password of the current key", "{{newPassword}}"] },
    { click: "Sign (one-time key" },
    { text: "Signed, not broadcast." },
    { shot: "13-action-signed" },
    { click: "Export the signed transaction" },
    { text: "Written to" },
    { shot: "14-action-exported" },
    { click: "Later" },
    { text: "Signed move" },
    { click: "Ledger" },
    { text: "released" },
    { shot: "15-ledger" },
    { click: "Boxes" },
    { shot: "16-boxes-after" },
    // the chain layer's screens: the broadcast switch (off by default) and the status line of a signed
    // move. The drive never presses Broadcast or Check: nothing is sent and nothing is asked of any chain.
    { click: "Settings" },
    { text: "Allow broadcasting signed transactions (testnet only)" },
    { text: "Off (the default): this app signs and exports" },
    { text: "signs only · never broadcasts" },
    { shot: "17-settings-off" },
    { click: "Allow broadcasting signed transactions (testnet only)" },
    { text: "switched ON by you" },
    { text: "It never sends to mainnet" },
    { shot: "18-settings-on" },
    { click: "Boxes" },
    { click: "fixture 1" },
    { text: "Not broadcast" },
    { text: "Broadcast to BSV testnet" },
    { notext: "Check the chain" },
    { eval: '(([...document.querySelectorAll("h2")].find((h) => (h.textContent || "").includes("Signed move")) || {}).scrollIntoView(), "scrolled")' },
    { shot: "19-box-move-not-broadcast" },
    { click: "Settings" },
    { click: "Allow broadcasting signed transactions (testnet only)" },
    { text: "signs only · never broadcasts" },
    { click: "Boxes" },
    { click: "fixture 1" },
    { notext: "Broadcast to BSV testnet" },
    { text: "Not broadcast" },
    { eval: '(([...document.querySelectorAll("h2")].find((h) => (h.textContent || "").includes("Signed move")) || {}).scrollIntoView(), "scrolled")' },
    { shot: "20-box-move-switch-off" },
  ];
}
