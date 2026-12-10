import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, sha256, utf8 } from "../../../src/boxsv/core/bytes";
import { MIN_SCRYPT_N } from "../../../src/boxsv/core/wallet-container";
import { sealDeterministically } from "../../../src/boxsv/core/test-support/wallet-container";
import {
  WalletStore, WalletStoreError, type WalletSealer, type WalletStoreOptions,
} from "./wallet-store";

// All files live below fresh temporary directories. Mutations and the clock are fixed; no network,
// funded key, real wallet directory or vault is touched. Snapshots contain only names, entry types
// and hashes, and failures never print a seed, private key, WIF or password.

const DEVICE = "wallet.boxw";
const RECORD = "wallet-store.json";
const NOW = "2026-12-09T10:00:00.000Z";
const PASSPHRASE = ["a disposable", "test password"].join(" ");
const made: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "boxsv-wallet-store-robustness-"));
  made.push(dir);
  return dir;
}

function materialPart(label: string, fileId: Uint8Array, length: number): Uint8Array {
  return sha256(concat(utf8(`wallet-store-robustness:${label}`), fileId)).subarray(0, length);
}

const floorSeal: WalletSealer = (payload, password, fileId) => sealDeterministically(payload, password, {
  fileId,
  dataKey: materialPart("data", fileId, 32),
  kdfSalt: materialPart("salt", fileId, 16),
  wrapNonce: materialPart("wrap", fileId, 12),
  payloadNonce: materialPart("payload", fileId, 12),
}, { scryptN: MIN_SCRYPT_N });

function openStore(dataDir: string): WalletStore {
  const options: WalletStoreOptions = {
    dataDir,
    now: () => new Date(NOW),
    testOnly: { seal: floorSeal, idleMs: () => 3_600_000 },
  };
  return WalletStore.open(options);
}

async function wallet(): Promise<{ store: WalletStore; dataDir: string; backups: string; backup: string }> {
  const dataDir = temp();
  const backups = temp();
  const store = openStore(dataDir);
  const backup = join(backups, "first.boxw");
  await store.create(PASSPHRASE, backup);
  return { store, dataDir, backups, backup };
}

/** Relative entry names plus SHA-256 for files; directories have a trailing slash and no hash. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = `${prefix}${entry.name}`;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        out.push(`${relative}/`);
        walk(path, `${relative}/`);
      } else {
        const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
        out.push(`${relative}:${hash}`);
      }
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out;
}

/** Null means a clean typed refusal; otherwise a non-secret description of the failure. */
async function refusalProblem(action: () => unknown | Promise<unknown>): Promise<string | null> {
  try {
    await action();
    return "returned normally";
  } catch (error) {
    if (error instanceof WalletStoreError) return null;
    return error instanceof Error ? `threw ${error.constructor.name}` : `threw ${typeof error}`;
  }
}

async function expectRefusal(dataDir: string, what: string, action: () => unknown | Promise<unknown>): Promise<void> {
  const before = snapshot(dataDir);
  const problem = await refusalProblem(action);
  if (problem !== null) throw new Error(`${what}: ${problem}`);
  expect(snapshot(dataDir)).toEqual(before);
}

function flip(bytes: Uint8Array, at: number): Uint8Array {
  const out = Uint8Array.from(bytes);
  out[at]! ^= 0x01;
  return out;
}

/** Independent schema check: a mutation that leaves a valid public record is not a malformed input. */
function isValidPublicRecord(bytes: Uint8Array): boolean {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return false;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const fields = ["version", "backupPath", "backupRevision", "backupSavedAt", "lockAfterMinutes", "lastRevision"];
  if (Object.keys(record).some((key) => !fields.includes(key))) return false;
  if (fields.some((key) => !Object.hasOwn(record, key))) return false;
  const revision = (input: unknown): boolean => Number.isSafeInteger(input) && (input as number) >= 0;
  const time = (input: unknown): boolean => typeof input === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(input)
    && !Number.isNaN(Date.parse(input));
  if (record.version !== 1 || (record.lockAfterMinutes !== 15 && record.lockAfterMinutes !== 60)) return false;
  if (record.lastRevision !== null && !revision(record.lastRevision)) return false;
  if (record.backupPath === null) return true;
  return typeof record.backupPath === "string" && record.backupPath.length > 0
    && revision(record.backupRevision) && time(record.backupSavedAt);
}

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("wallet store robustness: damaged files cannot change the data directory", () => {
  test("every eighth wallet-file byte flip is typed-refused at unlock without a write", async () => {
    const { store, dataDir } = await wallet();
    const path = join(dataDir, DEVICE);
    const good = new Uint8Array(readFileSync(path));
    store.lock();
    for (let at = 0; at < good.length; at += 8) {
      writeFileSync(path, flip(good, at));
      await expectRefusal(dataDir, `wallet byte ${at}`, () => store.unlock(PASSPHRASE));
    }
    writeFileSync(path, good);
    expect((await store.unlock(PASSPHRASE)).unlocked).toBe(true);
    store.close();
  }, 30_000);

  test("schema-invalid public-record byte flips are typed-refused by status without a write", async () => {
    const { store, dataDir } = await wallet();
    store.close();
    const path = join(dataDir, RECORD);
    const good = new Uint8Array(readFileSync(path));
    for (let at = 0; at < good.length; at += 8) {
      const changed = flip(good, at);
      writeFileSync(path, changed);
      // Valid edits (for example a path character or a revision digit) are reported, not asserted as damage.
      if (isValidPublicRecord(changed)) continue;
      await expectRefusal(dataDir, `record byte ${at}`, () => openStore(dataDir).status());
    }
    writeFileSync(path, good);
    expect(openStore(dataDir).status().exists).toBe(true);
  });

  test("every strict truncation of the wallet file is typed-refused without a write", async () => {
    const { store, dataDir } = await wallet();
    store.lock();
    const path = join(dataDir, DEVICE);
    const good = new Uint8Array(readFileSync(path));
    for (let length = 0; length < good.length; length++) {
      writeFileSync(path, good.subarray(0, length));
      await expectRefusal(dataDir, `wallet truncation ${length}`, () => store.unlock(PASSPHRASE));
    }
    writeFileSync(path, good);
    expect((await store.unlock(PASSPHRASE)).unlocked).toBe(true);
    store.close();
  });

  test("every malformed strict truncation of the public record is typed-refused without a write", async () => {
    const { store, dataDir } = await wallet();
    store.close();
    const path = join(dataDir, RECORD);
    const good = new Uint8Array(readFileSync(path));
    for (let length = 0; length < good.length; length++) {
      const truncated = good.subarray(0, length);
      writeFileSync(path, truncated);
      // Removing only the final newline leaves valid JSON and is reported separately.
      if (isValidPublicRecord(truncated)) continue;
      await expectRefusal(dataDir, `record truncation ${length}`, () => openStore(dataDir).status());
    }
    writeFileSync(path, good);
    expect(openStore(dataDir).status().exists).toBe(true);
  });

  test("malformed JSON and wrong JSON shapes in the public record are typed-refused", async () => {
    const { store, dataDir } = await wallet();
    store.close();
    const path = join(dataDir, RECORD);
    const good = readFileSync(path);
    for (const [what, text] of [
      ["unterminated object", "{"],
      ["non-JSON tokens", "{not json"],
      ["array", "[]"],
      ["null", "null"],
    ] as const) {
      writeFileSync(path, text);
      await expectRefusal(dataDir, `record ${what}`, () => openStore(dataDir).status());
    }
    writeFileSync(path, good);
    expect(openStore(dataDir).status().exists).toBe(true);
  });

  test("a directory at the device path is typed-refused without partial files", async () => {
    const { store, dataDir } = await wallet();
    const path = join(dataDir, DEVICE);
    unlinkSync(path);
    mkdirSync(path);
    await expectRefusal(dataDir, "device path is a directory", () => store.update({ registry: [] }));
    store.close();
  });

  test("re-backup to unreadable or unwritable targets is typed-refused without partial files", async () => {
    const { store, dataDir, backups } = await wallet();
    const directoryTarget = join(backups, "target-is-a-directory.boxw");
    mkdirSync(directoryTarget);
    const beforeData = snapshot(dataDir);
    const beforeBackups = snapshot(backups);
    await expectRefusal(dataDir, "directory backup target", () => store.backupAgain(directoryTarget));
    expect(snapshot(dataDir)).toEqual(beforeData);
    expect(snapshot(backups)).toEqual(beforeBackups);

    const parentFile = join(backups, "not-a-directory");
    writeFileSync(parentFile, "fixed blocker");
    const afterBlocker = snapshot(backups);
    await expectRefusal(dataDir, "backup target below a file", () => store.backupAgain(join(parentFile, "again.boxw")));
    expect(snapshot(dataDir)).toEqual(beforeData);
    expect(snapshot(backups)).toEqual(afterBlocker);
    store.close();
  });
});
