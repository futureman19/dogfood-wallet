import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P2PKH, Transaction } from "@bsv/sdk";
import { executeGenesis } from "../../src/boxsv/core/build";
import { deriveKeyId } from "../../src/boxsv/core/derive";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { ScriptedReader, UNSPENT, inBlock } from "../../src/boxsv/core/test-support/scripted-reader";
import { openWalletContainer, type WalletPayload } from "../../src/boxsv/core/wallet-container";
import { BoxsvRefused, BoxsvService } from "../src/main/service";
import { workerThreadsFreshContext, type FreshContext } from "../src/main/fresh-context";
import { openWalletLifecycle, type WalletServiceHooks } from "../src/main/wallet-lifecycle";

// The APP PATH of wallet mode (dogfood-wallet#4, RULING 25, and this slice): the store that
// wallet-lifecycle.ts opens is the BoxSV service's store, wired exactly as main/index.ts wires it,
// with the wallet's own steps calling the service's part of them. What is proved here, through that
// path and no other:
//   - every lock of the store reaches the app's state, whoever asked for it, and the audit trail
//     names the cause;
//   - a wallet that has no Box mirror while the device holds Box records (the wallet the app made
//     before wallet mode, on a device that kept its records) is brought to agree by the app's own
//     unlock: the device's records are mirrored into the wallet and nothing on the device is lost;
//   - no key is derived again for a generation that was already used: after that unlock a receive
//     ID is never the key a device record shows as having signed, even when the wallet's counter says
//     that line was never issued;
//   - the app's restore (the lifecycle's) writes the wallet's records into the data directory too,
//     so the Box list is the wallet's from the first screen and the first mirror after it can never
//     write an empty device over the wallet;
//   - a hook that fails leaves no half state behind: a restore whose service part failed has the
//     wallet file removed again, the app knows of no wallet, the owner's backup is untouched and the
//     audit trail names it; an unlock whose service part failed leaves the wallet locked.
//
// Offline: a scripted reader, temporary directories, the PRODUCTION scrypt cost (the app's own path
// opens the production store). No test prints a seed, a private key or a password.

const ARTIFACT = artifactText();
const template = loadPinnedTemplate();
const MANIFEST = fixtureHash("boxsv-desktop-app-path-manifest-1");
const PASSWORD = "a disposable app-path wallet password";
const MIN_CONFIRMATIONS = 6;

const freshContext: FreshContext = workerThreadsFreshContext(new URL("../src/main/fresh-context-worker.ts", import.meta.url), { timeoutMs: 60_000 });
const made: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** The reader with the one read a plan makes (the wallet's coins), as service-wallet.test.ts drives it. */
class WalletSendReader extends ScriptedReader {
  private coins = new Map<string, string>();
  private fee = 700;
  async unspent(address: string) {
    const decoy = feeUtxo(500_000, this.fee++).source;
    const own = feeUtxo(400_000, this.fee++).source;
    own.outputs[0]!.lockingScript = new P2PKH().lock(address);
    return [decoy, own].map((tx) => {
      const txid = tx.id("hex");
      this.coins.set(txid, tx.toHex());
      return { txid, vout: 0, height: 10, satoshis: tx.outputs[0]!.satoshis! };
    });
  }
  override async fetchTxHex(id: string) {
    return this.coins.get(id) ?? super.fetchTxHex(id);
  }
  async outpointSpendStatus() {
    return "unspent" as const;
  }
}

interface App {
  lifecycle: ReturnType<typeof openWalletLifecycle>;
  service: BoxsvService;
}
const apps: App[] = [];

/** The app's wiring (main/index.ts): the lifecycle's store first, then the service in wallet mode on it, with the hooks. `instead` replaces hooks, for a hook that fails. */
function app(dataDir: string, reader: ScriptedReader, instead: Partial<WalletServiceHooks> = {}): App {
  let service: BoxsvService | null = null;
  const boxService = (): BoxsvService => {
    if (!service) throw new Error("the service is not open");
    return service;
  };
  const lifecycle = openWalletLifecycle(dataDir, () => {}, () => 3_600_000, {
    unlocked: () => boxService().walletUnlocked(),
    restored: () => boxService().walletRestored(),
    lock: (cause) => boxService().lockWallet(cause),
    ...instead,
  });
  service = BoxsvService.open({ dataDir, artifactText: ARTIFACT, freshContext, chainReader: reader, wallet: { openStore: () => lifecycle.wallet } });
  const made_: App = { lifecycle, service };
  apps.push(made_);
  return made_;
}
/** The app closed (the owner quit it): both halves, in the order main/index.ts closes them. */
function quit(a: App): void {
  a.lifecycle.close();
  a.service.close();
  apps.splice(apps.indexOf(a), 1);
}

interface Held {
  txid: string;
  txHex: string;
  vout: number;
}
function held(txHex: string, vout: number): Held {
  const tx = Transaction.fromHex(txHex);
  return { txid: tx.id("hex"), txHex, vout };
}
/** A deposit of 1000 sats to `ownerKeyId`, built by the core: the transaction a Box arrives in. */
async function mint(boxId: string, ownerKeyId: string, n: number): Promise<Held> {
  const funding = feeUtxo(20_000, n);
  const receipt = await executeGenesis({
    request: { action: "deposit", boxId, ownerKeyId, satoshis: 1000n }, template, policy: { network: 0 }, parent: null,
    funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
  });
  return held(receipt.txHex, 0);
}
/** A chain that shows `box` as a clean Box: known, in a block with enough confirmations, its output unspent. */
function onChain(reader: ScriptedReader, box: Held): void {
  reader.hex.set(box.txid, box.txHex);
  reader.status.set(box.txid, inBlock(MIN_CONFIRMATIONS));
  reader.spent.set(`${box.txid}:${box.vout}`, UNSPENT);
}

const deviceBytes = (dir: string): Uint8Array => new Uint8Array(readFileSync(join(dir, "wallet.boxw")));
/** The wallet's own copy of its records, read by the container itself from the device file (the payload holds the seed: it never goes into an expectation). */
async function walletPayload(dir: string): Promise<WalletPayload> {
  return openWalletContainer(deviceBytes(dir), PASSWORD);
}
/** Box records without what the wallet never carries: the holding transaction, the key line and the signed bytes of the history; and without `lost`/`watch` while they are null. Sorted, as plain data. */
function carried(records: unknown): unknown[] {
  const boxes = records as unknown[];
  return boxes
    .map((box) => JSON.parse(JSON.stringify(box, (key, value) => {
      if (key === "parentTxHex" || key === "binding" || key === "signedHex") return undefined;
      if ((key === "lost" || key === "watch") && value === null) return undefined;
      return value;
    })) as unknown)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
/** Every file of the data directory with its bytes, the wallet's two files, the audit trail and the settings apart: what "nothing on the device is lost" is measured on. */
function deviceRecordFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, prefix: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`);
      else if (!["wallet.boxw", "wallet-store.json", "events.jsonl", "settings.json"].includes(name)) out[`${prefix}${name}`] = readFileSync(path, "utf8");
    }
  };
  walk(dir, "");
  return out;
}
function events(dir: string): { event: string; cause?: string }[] {
  return readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; cause?: string });
}
const locks = (dir: string): { event: string; cause?: string }[] => events(dir).filter((entry) => entry.event === "wallet.locked");

afterAll(() => {
  for (const a of apps) quit(a);
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("the app path of wallet mode: the lifecycle's store is the BoxSV service's store", () => {
  test("every lock reaches the app's state whoever asked for it, and the audit trail names the cause", async () => {
    const dir = temp("boxsv-app-path-lock-");
    const a = app(dir, new WalletSendReader());
    await a.lifecycle.setup(PASSWORD, dir);
    expect(a.lifecycle.status()).toMatchObject({ exists: true, unlocked: false });
    expect(a.service.walletStatus()).toMatchObject({ exists: true, unlocked: false });
    expect(locks(dir).map((entry) => [entry.event, entry.cause])).toEqual([["wallet.locked", "setup"]]);
    await a.lifecycle.unlock(PASSWORD);
    expect(a.lifecycle.status().unlocked).toBe(true);
    expect(() => a.lifecycle.requireWalletAccess("listBoxes")).not.toThrow();
    // the service's own lock (a refusal, or the idle timer) is the app's too
    a.service.lockWallet();
    expect(a.lifecycle.status().unlocked).toBe(false);
    expect(() => a.lifecycle.requireWalletAccess("listBoxes")).toThrow(BoxsvRefused);
    expect(locks(dir).at(-1)).toMatchObject({ event: "wallet.locked", cause: "owner" });
    await a.lifecycle.unlock(PASSWORD);
    expect(() => a.lifecycle.requireWalletAccess("listBoxes")).not.toThrow();
    // the app's own lock is the service's too, with its cause in the audit trail
    a.lifecycle.lock();
    expect(a.service.walletStatus().unlocked).toBe(false);
    expect(() => a.lifecycle.requireWalletAccess("listBoxes")).toThrow(BoxsvRefused);
    expect(locks(dir).map((entry) => [entry.event, entry.cause])).toEqual([["wallet.locked", "setup"], ["wallet.locked", "owner"], ["wallet.locked", "owner"]]);
    quit(a);
  }, 120_000);

  test("a wallet with no Box mirror and a device with Box records: the app's unlock mirrors the device's records into the wallet and loses nothing", async () => {
    const dir = temp("boxsv-app-path-adopt-");
    const files = temp("boxsv-app-path-adopt-files-");
    // the device as the app left it before wallet mode: Box records with keys of their own, made by the no-wallet service
    const legacy = testKey("desktop-app-path-legacy-owner");
    try {
      const before = BoxsvService.open({ dataDir: dir, artifactText: ARTIFACT, freshContext });
      const boxId = fixtureHash("boxsv-desktop-app-path-legacy-box");
      const genesis = await mint(boxId, legacy.keyId, 300);
      before.importBox({ parentTxHex: genesis.txHex, vout: 0, label: "legacy" });
      before.close();
    } finally { legacy.destroy(); }
    const recordsBefore = deviceRecordFiles(dir);
    expect(Object.keys(recordsBefore)).toContain("registry.json");
    // the app, in wallet mode, on a wallet made now: nothing of the Box records is in it yet
    const a = app(dir, new WalletSendReader());
    await a.lifecycle.setup(PASSWORD, files);
    expect((await walletPayload(dir)).registry).toEqual([]);
    // the APP PATH: the lifecycle's unlock, which calls the service's reconcile
    const status = await a.lifecycle.unlock(PASSWORD);
    expect(status).toMatchObject({ exists: true, unlocked: true });
    const payload = await walletPayload(dir);
    expect(carried(payload.registry)).toEqual(carried(deviceRegistry(dir)));
    expect(payload.registry).toHaveLength(1);
    // nothing on the device was lost or rewritten by the adoption, and the Box is still the record it was
    expect(deviceRecordFiles(dir)).toEqual(recordsBefore);
    expect(a.service.listBoxes().map((box) => [box.label, box.holder])).toEqual([["legacy", "external"]]);
    expect(events(dir).filter((entry) => entry.event === "wallet.unlocked")).toHaveLength(1);
    quit(a);
    // the app started again: the wallet keeps what it took, and the next unlock finds nothing to adopt
    const again = app(dir, new WalletSendReader());
    expect((await again.lifecycle.unlock(PASSWORD)).unlocked).toBe(true);
    expect(carried((await walletPayload(dir)).registry)).toEqual(carried(deviceRegistry(dir)));
    expect(deviceRecordFiles(dir)).toEqual(recordsBefore);
    quit(again);
  }, 180_000);

  test("no key is derived again for a generation that was already used: a wallet behind its device never issues the key a record shows as signed", async () => {
    const dir = temp("boxsv-app-path-used-");
    const files = temp("boxsv-app-path-used-files-");
    const reader = new WalletSendReader();
    // 1. the wallet as the app makes it: no line, no record. A copy of it is what an owner may put back (an older backup file).
    const a = app(dir, reader);
    await a.lifecycle.setup(PASSWORD, files);
    const older = temp("boxsv-app-path-used-older-");
    for (const name of ["wallet.boxw", "wallet-store.json"]) copyFileSync(join(dir, name), join(older, name));
    const empty = await walletPayload(dir);
    expect(empty.registry).toEqual([]);
    expect(empty.ledger).toEqual([]);
    expect(empty.lines).toEqual([]);
    expect(empty.nextLine).toBe(0);
    // 2. the owner uses the wallet: a receive ID, a Box on it, a first seal signed, exported and applied
    await a.lifecycle.unlock(PASSWORD);
    const issued = await a.service.prepareReceive({ label: "first" });
    expect(issued.line).toBe(0);
    const boxId = fixtureHash("boxsv-desktop-app-path-used-box");
    const genesis = await mint(boxId, issued.keyId, 400);
    onChain(reader, genesis);
    expect(a.service.importBox({ parentTxHex: genesis.txHex, vout: 0, label: "mine" })).toMatchObject({ holder: "self", line: { kind: "held", line: 0, keyIndex: 0 } });
    const plan = await a.service.planAction({ boxId, action: "seal", manifestHash: MANIFEST });
    const signed = await a.service.signAction({ planId: plan.planId });
    expect(signed.lamport?.keyId).toBe(issued.keyId);
    const exported = join(files, "seal.hex");
    await a.service.exportSigned(boxId, (bytes) => { writeFileSync(exported, bytes); return exported; });
    const sealed = held(readFileSync(exported, "utf8").trim(), 0);
    onChain(reader, sealed);
    expect(a.service.applyConfirmedMove(boxId).history).toHaveLength(1);
    // the device now holds it all: the Box on its next key, the key that signed released in the ledger
    const recordsBefore = deviceRecordFiles(dir);
    expect(a.service.listKeys().find((key) => key.keyId === issued.keyId)?.ledgerState).toBe("released");
    quit(a);
    // 3. the older wallet file is back in place: the wallet knows nothing of any of this, the device keeps everything
    for (const name of ["wallet.boxw", "wallet-store.json"]) copyFileSync(join(older, name), join(dir, name));
    const behind = await walletPayload(dir);
    expect(behind.registry).toEqual([]);
    expect(behind.nextLine).toBe(0);
    const again = app(dir, reader);
    expect(again.service.listBoxes()[0]!.history).toHaveLength(1);
    expect(again.lifecycle.status().unlocked).toBe(false);
    // 4. the APP PATH: unlock brings them to agree; the device's record is the newer one and the wallet takes it
    expect((await again.lifecycle.unlock(PASSWORD)).unlocked).toBe(true);
    const payload = await walletPayload(dir);
    expect(carried(payload.registry)).toEqual(carried(deviceRegistry(dir)));
    expect(payload.registry[0]!.history).toHaveLength(1);
    expect(payload.ledger.map((record) => [record.keyId, record.state])).toEqual([[issued.keyId, "released"]]);
    expect(payload.archive).toHaveLength(1);
    expect(deviceRecordFiles(dir)).toEqual(recordsBefore);
    // the Box moves on from the record that came back: it is on the next key of its line
    expect(again.service.listBoxes()[0]).toMatchObject({ holder: "self", currentKeyId: again.lifecycle.wallet.withSeed((seed) => deriveKeyId(seed, 0, 1)) });
    // 5. no key is derived again for a generation that was already used: the wallet's counter says line 0 was never issued, and the key that signed is still never handed out
    const next = await again.service.prepareReceive({ label: "second" });
    expect(next.line).toBe(1);
    expect(next.keyId).not.toBe(issued.keyId);
    const records = again.lifecycle.wallet.records();
    expect(records.lines.map((line) => [line.index, line.state, line.receiveKeyId === issued.keyId])).toEqual([[0, "excluded", true], [1, "issued", false]]);
    expect(records.nextLine).toBe(2);
    expect(events(dir).filter((entry) => entry.event === "wallet.unlocked")).toHaveLength(2);
    quit(again);
  }, 240_000);

  test("the app's restore writes the wallet's records into the data directory, so the Box list is the wallet's and the first mirror after it carries the whole device", async () => {
    const source = temp("boxsv-app-path-restore-source-");
    const files = temp("boxsv-app-path-restore-files-");
    const reader = new WalletSendReader();
    // a wallet with a Box, a signed and exported move waiting, and a backup
    const a = app(source, reader);
    await a.lifecycle.setup(PASSWORD, files);
    await a.lifecycle.unlock(PASSWORD);
    const issued = await a.service.prepareReceive({ label: "source" });
    const boxId = fixtureHash("boxsv-desktop-app-path-restore-box");
    const genesis = await mint(boxId, issued.keyId, 500);
    onChain(reader, genesis);
    a.service.importBox({ parentTxHex: genesis.txHex, vout: 0, label: "carried" });
    const plan = await a.service.planAction({ boxId, action: "seal", manifestHash: MANIFEST });
    await a.service.signAction({ planId: plan.planId });
    await a.service.exportSigned(boxId, (bytes) => { const path = join(files, "seal.hex"); writeFileSync(path, bytes); return path; });
    const sealed = held(readFileSync(join(files, "seal.hex"), "utf8").trim(), 0);
    onChain(reader, sealed);
    const listed = a.service.listBoxes();
    const sourceLedger = a.lifecycle.wallet.records().ledger;
    expect(sourceLedger.map((record) => record.keyId)).toEqual([issued.keyId]);
    const backup = join(files, "carry.boxw");
    await a.lifecycle.backupAgain(backup);
    quit(a);
    // a new computer: the app's restore is the lifecycle's; the service's part of it writes the records
    const target = temp("boxsv-app-path-restore-target-");
    // the chain this computer reads knows the restored Box's transactions (the pending move's among them)
    const targetReader = new WalletSendReader();
    onChain(targetReader, genesis);
    onChain(targetReader, sealed);
    const b = app(target, targetReader);
    const result = await b.lifecycle.restore(backup, PASSWORD, { boxes: b.service.listBoxes().length, records: b.service.ledgerStatus().entries.length });
    expect(result).toMatchObject({ status: { exists: true, unlocked: true }, boxes: 1 });
    expect(b.service.listBoxes().map((box) => [box.label, box.pending?.action ?? null, box.history.length])).toEqual([["carried", "seal", 0]]);
    expect(b.service.listBoxes()[0]!.pending).toEqual(listed[0]!.pending);
    expect(existsSync(join(target, "registry.json"))).toBe(true);
    expect(readdirSync(join(target, "keys")).length).toBe(2);
    expect(carried((await walletPayload(target)).registry)).toEqual(carried(deviceRegistry(target)));
    expect(b.lifecycle.wallet.records().ledger).toEqual(sourceLedger);
    // a change on the device after the restore mirrors the whole device: the Box and its pending move stay in the wallet.
    // (setBoxLabel returns before its mirror is written; the next wallet step waits for the mirror of everything before it)
    expect(b.service.setBoxLabel(boxId, "renamed").label).toBe("renamed");
    expect((await b.service.prepareReceive({ label: "after the restore" })).line).toBe(1);
    const after = await walletPayload(target);
    expect(after.registry).toHaveLength(1);
    expect(after.registry[0]).toMatchObject({ label: "renamed", pending: { action: "seal" } });
    // the key line the Box was bound to is bound still (it is the wallet's own line map, restored with the wallet)
    expect(after.lines.map((line) => [line.index, line.state])).toEqual([[0, "bound"], [1, "issued"]]);
    expect(carried(after.registry)).toEqual(carried(deviceRegistry(target)));
    expect(events(target).some((entry) => entry.event === "wallet.restored")).toBe(true);
    expect(events(target).filter((entry) => entry.event === "wallet.restored")).toHaveLength(2);
    quit(b);
  }, 240_000);
});

describe("the app path of wallet mode: a hook that fails", () => {
  /** A wallet the owner already has, with its backup file: the first app on another data directory. */
  async function ownedBackup(): Promise<string> {
    const dir = temp("boxsv-app-path-hook-source-");
    const files = temp("boxsv-app-path-hook-files-");
    const a = app(dir, new WalletSendReader());
    await a.lifecycle.setup(PASSWORD, files);
    const backup = a.lifecycle.status().backup?.path;
    if (!backup) throw new Error("the setup made no backup file");
    quit(a);
    return backup;
  }

  test("a restore hook that fails: the wallet file is removed again, the app knows of no wallet, the backup is untouched, and the audit trail names it", async () => {
    const backup = await ownedBackup();
    const before = readFileSync(backup);
    const target = temp("boxsv-app-path-hook-restore-");
    // the service's part of the restore fails before it wrote anything (here: a hook that throws)
    const a = app(target, new WalletSendReader(), { restored: async () => { throw new Error("scripted"); } });
    const result = await a.lifecycle.restore(backup, PASSWORD, { boxes: 0, records: 0 });
    expect(result).toEqual({ refusal: "scripted Close and reopen the app before trying again." });
    // GUARD wallet-lifecycle.ts, restore, the catch of the restored hook: the device copy the store just made is erased
    expect(existsSync(join(target, "wallet.boxw"))).toBe(false);
    expect(existsSync(join(target, "wallet-store.json"))).toBe(false);
    expect(readdirSync(target).sort()).toEqual(["events.jsonl", "keys"]);
    // and the app's state does not say a wallet exists
    expect(a.lifecycle.status()).toMatchObject({ exists: false, unlocked: false });
    expect(a.service.walletStatus()).toMatchObject({ exists: false, unlocked: false });
    // the owner's backup file is what it was, byte for byte
    expect(readFileSync(backup).equals(before)).toBe(true);
    // the audit trail says the restore failed, and that the wallet is locked; it does not say a wallet was restored
    expect(events(target).map((entry) => entry.event)).toEqual(["wallet.restore-failed", "wallet.locked"]);
    expect(events(target)[0]).toMatchObject({ event: "wallet.restore-failed" });
    quit(a);
  }, 120_000);

  test("the service's own write of a restored wallet's records failing: what was written goes, the wallet file is removed again, the service closes itself, and the owner is told to reopen the app", async () => {
    const backup = await ownedBackup();
    const before = readFileSync(backup);
    const target = temp("boxsv-app-path-hook-write-");
    const a = app(target, new WalletSendReader());
    // the data directory's keys directory cannot be written to: a file sits where the directory must be
    rmSync(join(target, "keys"), { recursive: true, force: true });
    writeFileSync(join(target, "keys"), "not a directory");
    const result = await a.lifecycle.restore(backup, PASSWORD, { boxes: 0, records: 0 });
    expect(result.refusal).toContain("a ledger record could not be written to this device");
    expect(result.refusal).toContain("Nothing of it was kept. The wallet file was removed again: no wallet is on this computer. Close and reopen the app before trying again.");
    // GUARD service.ts, writeRestoredWallet, its catch: what it wrote is unlinked and the wallet file the store made is erased
    expect(readdirSync(target).sort()).toEqual(["events.jsonl", "keys"]);
    expect(existsSync(join(target, "wallet.boxw"))).toBe(false);
    expect(existsSync(join(target, "wallet-store.json"))).toBe(false);
    expect(a.lifecycle.status()).toMatchObject({ exists: false, unlocked: false });
    expect(readFileSync(backup).equals(before)).toBe(true);
    // GUARD service.ts, writeRestoredWallet, its catch: the service closes itself, so nothing more happens in this process
    expect(() => a.service.listBoxes()).toThrow("the service is closed");
    // the audit trail names it: the service's erasure locks (its line comes first here), then this module names the failure; nothing says a wallet was restored
    expect(events(target).map((entry) => entry.event)).toEqual(["wallet.locked", "wallet.restore-failed"]);
    quit(a);
  }, 120_000);

  test("an unlock hook that fails leaves the wallet locked, and the audit trail names the lock", async () => {
    const dir = temp("boxsv-app-path-hook-unlock-");
    const a = app(dir, new WalletSendReader(), { unlocked: async () => { throw new Error("scripted"); } });
    await a.lifecycle.setup(PASSWORD, temp("boxsv-app-path-hook-unlock-files-"));
    await expect(a.lifecycle.unlock(PASSWORD)).rejects.toThrow("scripted");
    // GUARD wallet-lifecycle.ts, unlock, the catch of the unlocked hook: the store is locked again
    expect(a.lifecycle.status()).toMatchObject({ exists: true, unlocked: false });
    expect(a.service.walletStatus().unlocked).toBe(false);
    expect(() => a.lifecycle.requireWalletAccess("listBoxes")).toThrow(BoxsvRefused);
    expect(locks(dir).map((entry) => entry.cause)).toEqual(["setup", "owner"]);
    expect(events(dir).filter((entry) => entry.event === "wallet.unlocked")).toHaveLength(0);
    quit(a);
  }, 120_000);
});

function deviceRegistry(dir: string): unknown[] {
  const path = join(dir, "registry.json");
  if (!existsSync(path)) return [];
  return (JSON.parse(readFileSync(path, "utf8")) as { boxes: unknown[] }).boxes;
}
