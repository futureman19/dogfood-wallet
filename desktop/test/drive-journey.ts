import { spawn, spawnSync } from "node:child_process";
import { expect } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupText, createBackup } from "../../src/boxsv/core/backup";
import { executeGenesis } from "../../src/boxsv/core/build";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { FIXTURE_BOX_ID, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import type { DriveStep } from "../src/main/smoke-drive";

// The owner journey the UI drive walks, in one place for both drives: test/drive.test.ts (the
// development build under electron.exe) and test/package.test.ts (the packaged exe). It prepares
// the fixture Box and the scripted dialog answers, launches the app with `--smoke` and the drive
// environment, and checks what the journey must leave on disk.
//
// The journey ends with the chain layer's screens: the broadcast switch in Settings (off by default,
// turned on and off again) and the status line of the signed move ("Not broadcast"). The drive never
// presses Broadcast or "Check the chain": nothing is sent, no chain is asked anything (and the
// --smoke run's service has a chain reader without a fetch at all).
//
// Disposable deterministic test keys. NEVER FUND.

const fwd = (path: string): string => path.split("\\").join("/");

export interface DriveJourney {
  /** the step list (BOXSV_SMOKE_DRIVE); {{keyId}} is filled in by the drive at run time */
  stepsPath: string;
  /** the dialog answers in order (BOXSV_SMOKE_PATHS) */
  queuePath: string;
  /** where the scripted dialogs write; outside the data directory on purpose */
  files: string;
  destroy(): void;
}

/** A fresh journey: the fixture Box built by the core, its backup file, the steps and the dialog queue. */
export async function prepareDriveJourney(base: string): Promise<DriveJourney> {
  const owner = testKey("desktop-drive-owner");
  const files = join(base, "files");
  mkdirSync(files, { recursive: true });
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
  const wrong = testKey("drive-unrelated-key");
  const wrongPath = join(files, "unrelated.json");
  try { writeFileSync(wrongPath, backupText(createBackup(wrong, SOURCE_PASSWORD))); } finally { wrong.destroy(); }
  const fee = feeUtxo(20_000, 951);
  const phaseFiles: Record<string,string> = {};
  for (const [name, phase] of [["sealed",1n],["opened",2n]] as const) {
    const boxId = fixtureHash(`slice-1-${name}`);
    const input = feeUtxo(20_000, 960 + Number(phase));
    const phaseKey = testKey(`slice-1-${name}-owner`);
    const receipt = await executeGenesis({
      request:{action:"importGenesis",boxId,ownerKeyId:phaseKey.keyId,satoshis:1000n,classic:{boxId,contentRef:fixtureHash(name),sealNo:1n,phase}},
      template:loadPinnedTemplate(),policy:{network:0},parent:null,
      funding:{quote:{rate:{sats:1n,bytes:200n},maxFeeSats:2000n},input:input.input,key:input.key}
    });
    phaseKey.destroy();
    phaseFiles[name] = receipt.txHex;
  }
  const v = {
    genesisHex: genesis.txHex, sourceBackup: fwd(sourceBackup), sourcePassword: SOURCE_PASSWORD, newPassword: NEW_PASSWORD,
    feeHex: fee.source.toHex(), wif: fee.key.toWif(), manifest: fixtureHash("boxsv42-g2-slice4-drive-manifest"),
  };
  const stepsPath = join(base, "steps.json");
  const queuePath = join(base, "paths.json");
  // the fixture values go into the steps; {{keyId}} stays for the drive to fill in at run time
  const values: Record<string,string> = {...v,...phaseFiles,wrongPath:fwd(wrongPath),proofPath:fwd(join(files,"fixture-proof.json"))};
  writeFileSync(stepsPath, JSON.stringify(steps()).replace(/\{\{(\w+)\}\}/g, (m, name: string) => values[name] ?? m));
  // every dialog in order: receive key (backup + 3 plain shares), the Box key's new password backup, the export
  writeFileSync(queuePath, JSON.stringify([
    join(files, "cancelled.json"), "",
    join(files, "receive-backup.json"), join(files, "share-1.json"), join(files, "share-2.json"), join(files, "share-3.json"),
    ...["sealed.json", "sealed-1.json", "sealed-2.json", "sealed-3.json", "mismatch.json", "box-backup.json", "seal.tx.hex"].map(n => join(files,n)),
  ].map(fwd)));
  return { stepsPath, queuePath, files, destroy: () => owner.destroy() };
}

/**
 * Launches the app with the drive: the given executable and arguments plus `--smoke`, the temporary
 * data directory, the result file and the journey. With `shots` the window is shown and a picture
 * of every screen is kept there. Exit code, or null when it had to be killed after 180 s.
 */
export function launchDrive(exe: string, args: string[], run: { dataDir: string; resultPath: string; journey: DriveJourney; shots?: string }): Promise<number | null> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise<number | null>((resolveExit) => {
    const child = spawn(exe, [...args, "--smoke"], {
      env: {
        ...env,
        BOXSV_DATA_DIR: run.dataDir, BOXSV_SMOKE_RESULT: run.resultPath,
        BOXSV_SMOKE_DRIVE: run.journey.stepsPath, BOXSV_SMOKE_PATHS: run.journey.queuePath,
        BOXSV_SMOKE_SHOT_DIR: run.shots ?? "", BOXSV_SMOKE_SHOW: run.shots ? "1" : "",
      },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const timer = setTimeout(() => {
      // the whole tree: a packaged exe (the portable launcher) has a child of its own
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill();
      resolveExit(null);
    }, 180_000);
    child.on("exit", (code) => { clearTimeout(timer); if (code !== 0) console.error(output.slice(-3000)); resolveExit(code); });
  });
}

/**
 * What the journey must have left: the drive reports "ok", the files and the ledger record are
 * there, and the broadcast switch is off again with nothing broadcast.
 */
export function assertDriveJourney(result: { code: number; checks: Record<string, unknown> }, files: string, dataDir: string): void {
  expect(result.code).toBe(0);
  expect(result.checks.drive).toBe("ok");
  // what the journey left on disk, in the temporary file area only
  expect(readdirSync(files).map(fwd).sort()).toEqual(["box-backup.json", "fixture-proof.json", "receive-backup.json", "seal.tx.hex", "share-1.json", "share-2.json", "share-3.json", "source-backup.json", "sealed.json", "sealed-1.json", "sealed-2.json", "sealed-3.json", "unrelated.json"].sort());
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
}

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
    { text: "Imported · ownership not verified" },
    { notext: "Back up the current key" },
    { notext: "Actions" },
    { text: "official Box" },
    { shot: "03-box-detail" },
    { click: "Receive" },
    { text: "Receive a Box" }, { shot: "receive-home" },
    { click: "Create a receive key" },
    { text: "Two of your three people together can recover this Box" },
    { shot: "04-backup-choose" },
    { click: "I understand: lost device" },
    { click: "Continue" },
    { fill: ["Label for this key", "rotation 1"] },
    { shot: "05-backup-form" },
    { click: "Create the key, write the backup" }, {text:"no backup was written"},
    {notext:"Public receiving ID"}, {eval:'window.boxsv.invoke("listKeys").then(ks=>{if(ks.length || /\\b[0-9a-f]{64}\\b/i.test(document.body.innerText)) throw Error("ID exposed before proof")})'}, {shot:"receive-cancelled"},
    { click: "Create the key, write the backup" },
    { text: "Verified." },
    { shot: "06-backup-verified" },
    { eval: 'window.boxsv.invoke("listKeys", undefined).then((keys) => keys.find((k) => k.label === "rotation 1").keyId)', as: "keyId" },
    { click: "Done" },
    {click:"Receive"}, {click:"Create a receive key"}, {click:"2-of-3 shares + password"}, {shot:"receive-sealed-choice"}, {click:"Continue"},
    {fill:["Password (one prompt","{{newPassword}}"]}, {fill:["Repeat the password","{{newPassword}}"]}, {notext:"Public receiving ID"}, {shot:"receive-sealed-form"},
    {click:"Create the key, write the backup"}, {text:"Public receiving ID"}, {text:"sealed-shares"}, {shot:"receive-sealed-verified"}, {click:"Done"},
    { text: "fixture 1" },
    { shot: "07-boxes-list" },
    { viewport: 'narrow' },
    { eval: '(() => { const el=document.querySelector("button.card"); el.focus(); if(document.activeElement!==el || el.tabIndex!==0) throw Error("Card not keyboard reachable"); window.scrollTo(0,0); })()' },
    { eval: '(() => { if(innerWidth!==420 || getComputedStyle(document.querySelector(".desk .rail")).flexDirection!=="row") throw Error("Expected a 420px viewport with horizontal navigation"); for(const el of [document.documentElement,document.querySelector(".desk"),document.querySelector("#desk-main")]) if(el.scrollWidth>el.clientWidth+1)throw Error("Gallery overflows at narrow width: "+el.tagName); })()' },
    { shot: "gallery-narrow" },
    { viewport: 'restore' },
    { text: "Needs attention · 1" },
    // Establish the disposable owner's existing backup through the real restore-proof service.
    // The unverified detail intentionally has no such control. Then exercise replacement via UI.
    { eval: 'window.boxsv.invoke("listBoxes").then(([b]) => window.boxsv.invoke("backupBox",{boxId:b.boxId,source:{backupPath:"{{sourceBackup}}",password:"{{sourcePassword}}"},variant:"password",password:"{{sourcePassword}}",backupPath:"{{proofPath}}"})).then(b=>b.backupVerified)' },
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
    {fill:["Existing backup file","{{wrongPath}}"]}, {click:"Write the backup and run the restore check"},
    {text:"another key"}, {shot:"replacement-mismatch"}, {fill:["Existing backup file","{{sourceBackup}}"]},
    { click: "Write the backup and run the restore check" },
    { text: "Current key backup verified" },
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
    { shot: "detail-pending" },
    { click: "Ledger" },
    { text: "released" },
    { shot: "15-ledger" },
    { click: "Boxes" },
    { shot: "16-boxes-after" },

    ...(["sealed","opened"] as const).flatMap((phase): DriveStep[] => [
      {click:"Import a Box"},{fill:["02000000",`{{${phase}}}`]},{fill:["Label",`${phase} fixture`]},{click:"Check and import"},
      {text:phase.toUpperCase()},{shot:`detail-${phase}`},{click:"← Back"},{text:`${phase} fixture`},
    ]),

    // the chain layer's screens: the broadcast switch (off by default) and the status line of a signed
    // move. The drive never presses Broadcast or Check: nothing is sent and nothing is asked of any chain.
    { click: "Settings" },
    { text: "Allow broadcasting signed transactions (testnet only)" },
    { text: "Off (the default): this app signs and exports" },
    { text: "Signs only" },
    { shot: "17-settings-off" },
    { click: "Allow broadcasting signed transactions (testnet only)" },
    { text: "Broadcasting to testnet is ON" },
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
    { text: "Signs only" },
    { click: "Boxes" },
    { click: "fixture 1" },
    { notext: "Broadcast to BSV testnet" },
    { text: "Not broadcast" },
    { eval: '(([...document.querySelectorAll("h2")].find((h) => (h.textContent || "").includes("Signed move")) || {}).scrollIntoView(), "scrolled")' },
    { shot: "20-box-move-switch-off" },

  ];
}
