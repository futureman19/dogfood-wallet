import { afterAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { PrivateKey } from "@bsv/sdk";
import { concat, fromHex, randomBytes, sha256, toHex, utf8, writeLe, zero } from "../../src/boxsv/core/bytes";
import { deriveKeySeed } from "../../src/boxsv/core/derive";
import type { LedgerRecord } from "../../src/boxsv/core/ledger";
import { fixtureHash } from "../../src/boxsv/core/test-support/fixtures";
import { C1_DATA_KEY, C1_FILE_ID, C1_PAYLOAD_NONCE, sealDeterministically } from "../../src/boxsv/core/test-support/wallet-container";
import {
  MIN_SCRYPT_N, SCRYPT_COST, WalletContainerError, openWalletContainer, readWalletContainerInfo,
  type WalletBoxRecord, type WalletPayload,
} from "../../src/boxsv/core/wallet-container";
import { WalletStore, WalletStoreError, idleLockMs, type LockMinutes, type WalletSealer, type WalletStoreErrorCode, type WalletStoreTestOptions, type WalletUpdate } from "../src/main/wallet-store";

// The wallet store of the desktop app (decision D20; derived-keys-spec.md sections 4, 5 and 7). Every
// wallet here is made in a temporary directory from fresh random keys and thrown away: nothing is
// funded, signed or broadcast, and no test ever touches a real data directory or vault. No test
// prints a seed, a private key or a WIF: secrets are compared as booleans, and a payload is only ever
// printed with its secrets taken out (`publicView`).
//
// The tests run the container's floor scrypt cost and a short idle interval through the store's test
// option; wallet-store-gate.test.ts fails if any file but the tests can reach that option.

const DESKTOP = resolve(import.meta.dir, "..");
const TEMP_PREFIX = "boxsv-wallet-store-";
const NOW = "2026-12-09T10:00:00.000Z";
const DEVICE = "wallet.boxw";
const RECORD = "wallet-store.json";
/** A password of the tests: at least 12 characters, disposable like every wallet here. */
const PASSPHRASE = ["a disposable", "test password"].join(" ");
const WRONG = "this is not the password";
/** The idle interval of the tests that wait for the lock. */
const IDLE_MS = 300;
/** An idle interval no test waits out. */
const FAR_MS = 3_600_000;

const made: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  made.push(dir);
  return dir;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The production seal's shape at the floor of the allowed scrypt cost, with random material each time. */
const floorSeal: WalletSealer = (payload, password, fileId) =>
  sealDeterministically(
    payload,
    password,
    { fileId, dataKey: randomBytes(32), kdfSalt: randomBytes(16), wrapNonce: randomBytes(12), payloadNonce: randomBytes(12) },
    { scryptN: MIN_SCRYPT_N },
  );

function openStore(dataDir: string, test: Partial<WalletStoreTestOptions> = {}): WalletStore {
  return WalletStore.open({ dataDir, now: () => new Date(NOW), testOnly: { seal: floorSeal, idleMs: () => FAR_MS, ...test } });
}

/** A wallet set up in a fresh data directory, with its first backup in another fresh directory. */
async function wallet(test: Partial<WalletStoreTestOptions> = {}): Promise<{ store: WalletStore; dataDir: string; backups: string; backup: string }> {
  const dataDir = temp();
  const backups = temp();
  const store = openStore(dataDir, test);
  const backup = join(backups, "dogfood-wallet-backup-20261209.boxw");
  await store.create(PASSPHRASE, backup);
  return { store, dataDir, backups, backup };
}

const deviceBytes = (dataDir: string): Uint8Array => new Uint8Array(readFileSync(join(dataDir, DEVICE)));
const recordOf = (dataDir: string): Record<string, unknown> => JSON.parse(readFileSync(join(dataDir, RECORD), "utf8"));
/** An independent opening of the device copy: the container itself, given only the file and the password. */
const openOnes = (dataDir: string, password = PASSPHRASE): Promise<WalletPayload> => openWalletContainer(deviceBytes(dataDir), password);

/** The payload without its secrets, so a failed expectation prints no seed and no WIF. */
function publicView(payload: WalletPayload): Record<string, unknown> {
  return { ...payload, boxSeed: "<taken out>", bsv: { address: payload.bsv.address } };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** True where `needle` stands in `haystack` somewhere. */
function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let i = 0; i < needle.length; i++) {
      if (haystack[at + i] !== needle[i]) continue outer;
    }
    return true;
  }
  return false;
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...allFiles(path));
    else out.push(path);
  }
  return out;
}

/** A copy of a file with `bytes` written at `at`. */
function patched(file: Uint8Array, at: number, bytes: number[]): Uint8Array {
  const out = Uint8Array.from(file);
  out.set(bytes, at);
  return out;
}

function describeError(error: unknown): string {
  if (error instanceof WalletStoreError) return `a ${error.code} refusal "${error.message}"`;
  if (error instanceof WalletContainerError) return `a container ${error.code} refusal "${error.message}"`;
  return error instanceof Error ? `${error.constructor.name} "${error.message}"` : String(error);
}

function check(error: unknown, code: WalletStoreErrorCode, message: RegExp, what: string): WalletStoreError {
  if (!(error instanceof WalletStoreError) || error.code !== code || !message.test(error.message)) {
    throw new Error(`${what}: expected a ${code} refusal matching ${message}, got ${describeError(error)}`);
  }
  return error;
}

/** A call that must be refused, and the refusal it should throw. */
async function refusal(promise: Promise<unknown>, code: WalletStoreErrorCode, message: RegExp, what: string): Promise<WalletStoreError> {
  return check(await promise.then(
    () => new Error("it was not refused"),
    (thrown: unknown) => thrown,
  ), code, message, what);
}

/** A synchronous call that must be refused, and the refusal it should throw. */
function refusalNow(action: () => unknown, code: WalletStoreErrorCode, message: RegExp, what: string): WalletStoreError {
  let error: unknown;
  try {
    action();
    error = new Error("it was not refused");
  } catch (thrown) {
    error = thrown;
  }
  return check(error, code, message, what);
}

/**
 * K(N, 0) written out here, independent of lamport.ts: the key seed is the module's keySeed(N, 0)
 * of derive.ts; the expansion into 512 secrets, their 512 hashes and the hash of those is this file's.
 */
function keyIdByHand(boxSeed: Uint8Array, line: number): string {
  const seed = deriveKeySeed(boxSeed, line, 0);
  const secrets = new Uint8Array(512 * 32);
  for (let i = 0; i < 256; i++) {
    for (let b = 0; b < 2; b++) secrets.set(sha256(seed, Uint8Array.of(i >>> 8, i & 0xff, b)), (i * 2 + b) * 32);
  }
  const publics = new Uint8Array(512 * 32);
  for (let i = 0; i < 512; i++) publics.set(sha256(secrets.subarray(i * 32, i * 32 + 32)), i * 32);
  return toHex(sha256(publics));
}

/** A file in the sealed two-of-three share form (wrap count 0), built from the layout of §4.3 alone. */
function shareFormFile(plaintext: Uint8Array): Uint8Array {
  const payloadNonce = fromHex(C1_PAYLOAD_NONCE);
  const header = concat(utf8("DOGFOODW"), Uint8Array.of(1, 0), fromHex(C1_FILE_ID), writeLe(BigInt(plaintext.length), 8), Uint8Array.of(0), payloadNonce);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(fromHex(C1_DATA_KEY)), Buffer.from(payloadNonce));
  cipher.setAAD(Buffer.from(header));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return concat(header, new Uint8Array(cipher.getAuthTag()), new Uint8Array(ciphertext));
}

// ---- records the tests store -------------------------------------------------------------------------------------

function boxRecord(n: number): WalletBoxRecord {
  return {
    boxId: fixtureHash(`wallet-store-box-${n}`), label: `Box ${n}`, network: 0,
    issuerId: fixtureHash("wallet-store-issuer"), collectionId: fixtureHash("wallet-store-collection"),
    outpoint: { txid: fixtureHash(`wallet-store-txid-${n}`), vout: 0, satoshis: "1000" },
    scriptHex: "6a", official: true, officialReasons: [], holder: "external", pending: null, history: [],
    importedAt: NOW, updatedAt: NOW,
  };
}

/** A signed move as the service archives it: one ledger record and the bytes it names. */
function signedMove(n: number): { ledger: LedgerRecord; archive: { id: string; tx: string } } {
  const keyId = fixtureHash(`wallet-store-key-${n}`);
  const intentId = `intent-000${n}`;
  const tx = `02000000${toHex(randomBytes(64))}`;
  return {
    ledger: { version: 1, keyId, intentId, state: "signed", bytes: { file: `${keyId}.${intentId}.tx`, sha256: toHex(sha256(fromHex(tx))), length: tx.length / 2 }, created: NOW, updated: NOW },
    archive: { id: `${keyId}.${intentId}`, tx },
  };
}

/** Every secret a wallet file holds, as bytes and as text, to search the disk for. */
function secretsOf(payload: WalletPayload, password: string) {
  return {
    raw: [
      { name: "box seed", bytes: fromHex(payload.boxSeed) },
      { name: "private key", bytes: Uint8Array.from(PrivateKey.fromWif(payload.bsv.wif).toArray("be", 32)) },
      { name: "password (UTF-16)", bytes: new Uint8Array(Buffer.from(password, "utf16le")) },
    ],
    text: [
      { name: "box seed as lower-case hex", text: payload.boxSeed },
      { name: "box seed as upper-case hex", text: payload.boxSeed.toUpperCase() },
      { name: "WIF", text: payload.bsv.wif },
      { name: "password", text: password },
    ],
  };
}

/** Fails, naming the secret but never printing it. */
function expectNoSecret(text: string, secrets: ReturnType<typeof secretsOf>, what: string): void {
  for (const { name, text: secret } of secrets.text) {
    if (text.includes(secret)) throw new Error(`${what} contains the ${name}`);
  }
}

/** Records the sizes of the buffers that are zeroed while it is on. */
function watchZeroing(): { lengths: number[]; stop: () => void } {
  const lengths: number[] = [];
  const original = Uint8Array.prototype.fill;
  Uint8Array.prototype.fill = function (this: Uint8Array, value: number): Uint8Array {
    if (value === 0) lengths.push(this.length);
    return (original as (...args: unknown[]) => Uint8Array).call(this, value);
  };
  return { lengths, stop: () => void (Uint8Array.prototype.fill = original) };
}

function run(command: string, args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done, fail) => {
    execFile(command, args, { env: { ...process.env, ...env }, timeout: 45_000, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error !== null && error.killed) {
        fail(new Error(`the process was still running after 45 seconds: ${stderr.slice(0, 400)}`));
        return;
      }
      done({ code: error !== null && typeof error.code === "number" ? error.code : error === null ? 0 : -1, out: stdout, err: stderr });
    });
  });
}

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  // every temporary directory the tests made is gone again
  for (const dir of made) expect(existsSync(dir)).toBe(false);
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX))).toEqual([]);
});

// ---- setup -------------------------------------------------------------------------------------------------------

describe("setup", () => {
  test("one seal, two files: the device copy and the backup are byte-identical, the wallet is unlocked and nothing is behind", async () => {
    const dataDir = temp();
    const backups = temp();
    const store = openStore(dataDir);
    expect(store.status()).toEqual({ exists: false, unlocked: false, address: null, backup: null, lockAfterMinutes: 15 });
    const backup = join(backups, "dogfood-wallet-backup-20261209.boxw");
    const status = await store.create(PASSPHRASE, backup);
    const device = deviceBytes(dataDir);
    const saved = new Uint8Array(readFileSync(backup));
    expect(sameBytes(device, saved)).toBe(true);
    expect(readWalletContainerInfo(device)).toEqual({
      formatVersion: 1, fileId: expect.stringMatching(/^[0-9a-f]{32}$/), payloadLength: expect.any(Number), wrapCount: 1,
      kdf: { name: "scrypt", n: MIN_SCRYPT_N, r: SCRYPT_COST.r, p: SCRYPT_COST.p },
    });
    const opened = await openWalletContainer(saved, PASSPHRASE);
    expect(status).toEqual({ exists: true, unlocked: true, address: opened.bsv.address, backup: { savedAt: NOW, path: resolve(backup), changesBehind: 0 }, lockAfterMinutes: 15 });
    expect(publicView(opened)).toEqual({
      archive: [], boxSeed: "<taken out>", bsv: { address: opened.bsv.address }, createdAt: NOW, ledger: [], lines: [], nextLine: 0, payloadVersion: 1, registry: [], revision: 0,
    });
    // a compressed mainnet key: the address on record is the address of the key in the file
    expect(opened.bsv.address).toMatch(/^1[a-km-zA-HJ-NP-Z1-9]{25,34}$/);
    expect(PrivateKey.fromWif(opened.bsv.wif).toAddress()).toBe(opened.bsv.address);
    expect(fromHex(opened.boxSeed).length).toBe(32);
    // the public record: a path, three numbers and a time
    expect(recordOf(dataDir)).toEqual({ version: 1, backupPath: resolve(backup), backupRevision: 0, backupSavedAt: NOW, lockAfterMinutes: 15, lastRevision: 0 });
    expect(readdirSync(dataDir).sort()).toEqual([DEVICE, RECORD].sort());
  });

  test("the password rule: 11 characters and 5 words are refused with nothing made; 12 characters and 6 words are accepted", async () => {
    const cases: [string, boolean, string][] = [
      ["abcdefghijk", false, "11 characters"],
      ["a b c d e", false, "5 words"],
      ["short words", false, "2 words of 11 characters"],
      ["", false, "nothing"],
      ["abcdefghijkl", true, "12 characters"],
      ["a b c d e f", true, "6 words"],
      ["one two three four five six", true, "6 words and 27 characters"],
    ];
    for (const [password, accepted, why] of cases) {
      const dataDir = temp();
      const backup = join(temp(), "wallet.boxw");
      const store = openStore(dataDir);
      if (!accepted) {
        await refusal(store.create(password, backup), "PASSWORD_TOO_SHORT", /At least 12 characters, or 6 words/, why);
        expect(readdirSync(dataDir)).toEqual([]);
        expect(existsSync(backup)).toBe(false);
        expect(store.status().exists).toBe(false);
        continue;
      }
      expect((await store.create(password, backup)).unlocked).toBe(true);
    }
  });

  test("setup refuses what it must before it makes anything", async () => {
    const dataDir = temp();
    const store = openStore(dataDir);
    const taken = join(temp(), "taken.boxw");
    writeFileSync(taken, "an older backup, not this app's to replace");
    await refusal(store.create(PASSPHRASE, taken), "ARGUMENT", /a file is already at .*never replaces an existing file/, "an occupied backup path");
    expect(readFileSync(taken, "utf8")).toBe("an older backup, not this app's to replace");
    await refusal(store.create(PASSPHRASE, "wallet.boxw"), "ARGUMENT", /must be an absolute path/, "a relative backup path");
    await refusal(store.create(PASSPHRASE, join(dataDir, DEVICE)), "ARGUMENT", /must not be one of this wallet's own files/, "the device copy's own path");
    await refusal(store.create(PASSPHRASE, join(dataDir, RECORD)), "ARGUMENT", /must not be one of this wallet's own files/, "the public record's own path");
    expect(readdirSync(dataDir)).toEqual([]);
    await store.create(PASSPHRASE, join(temp(), "first.boxw"));
    store.lock();
    await refusal(openStore(dataDir).create(PASSPHRASE, join(temp(), "second.boxw")), "WALLET_EXISTS", /A wallet already exists/, "a second setup");
    // arguments of the store itself
    refusalNow(() => WalletStore.open({ dataDir: "relative" }), "ARGUMENT", /absolute path/, "a relative data directory");
    refusalNow(() => WalletStore.open({ dataDir: "" }), "ARGUMENT", /data directory is required/, "no data directory");
  });
});

// ---- unlock and lock ---------------------------------------------------------------------------------------------

describe("unlock and lock", () => {
  test("unlock after lock; a wrong password is refused and the wallet file is unchanged", async () => {
    const { store, dataDir } = await wallet();
    const address = store.status().address;
    const before = toHex(deviceBytes(dataDir));
    const recordBefore = readFileSync(join(dataDir, RECORD), "utf8");
    store.lock();
    expect(store.status()).toEqual({ exists: true, unlocked: false, address: null, backup: { savedAt: NOW, path: expect.any(String), changesBehind: 0 }, lockAfterMinutes: 15 });
    await refusal(store.unlock(WRONG), "WRONG_PASSWORD", /Wrong password, or the wallet file on this computer is damaged/, "a wrong password");
    expect(toHex(deviceBytes(dataDir))).toBe(before);
    expect(readFileSync(join(dataDir, RECORD), "utf8")).toBe(recordBefore);
    expect(store.status().unlocked).toBe(false);
    await refusal(store.unlock(""), "ARGUMENT", /password is required/, "an empty password");
    await refusal(store.receiveId(), "LOCKED", /locked/, "a receive ID while locked");
    expect((await store.unlock(PASSPHRASE)).address).toBe(address);
    // while already unlocked: a wrong password changes nothing, the right one keeps the wallet open
    await refusal(store.unlock(WRONG), "WRONG_PASSWORD", /Wrong password/, "a wrong password while unlocked");
    expect(store.status().unlocked).toBe(true);
    expect((await store.unlock(PASSPHRASE)).address).toBe(address);
    await refusal(openStore(temp()).unlock(PASSPHRASE), "WALLET_NONE", /no wallet on this computer/i, "unlock without a wallet");
  });

  test("a damaged device copy is refused as a wrong password or a damaged file, and nothing is written", async () => {
    const { store, dataDir } = await wallet();
    store.lock();
    const good = deviceBytes(dataDir);
    const flipped = Uint8Array.from(good);
    flipped[flipped.length - 5] ^= 1;
    const cases: [string, Uint8Array][] = [
      ["a flipped byte in the sealed data", flipped],
      ["a truncated file", good.subarray(0, good.length - 1)],
      ["a foreign file", utf8("this is not a wallet file at all, however long it is written out here")],
      ["a format version this version does not read", patched(good, 8, [9, 0])],
      ["an empty file", new Uint8Array(0)],
    ];
    for (const [why, bytes] of cases) {
      writeFileSync(join(dataDir, DEVICE), bytes);
      await refusal(store.unlock(PASSPHRASE), "WRONG_PASSWORD", /Wrong password, or the wallet file on this computer is damaged/, why);
      expect(store.status().unlocked).toBe(false);
    }
    // the real file back: it opens
    writeFileSync(join(dataDir, DEVICE), good);
    expect((await store.unlock(PASSPHRASE)).unlocked).toBe(true);
  });

  test("a file in the share form is named as not built, before any password is used", async () => {
    const dataDir = temp();
    const share = shareFormFile(utf8("{}"));
    writeFileSync(join(dataDir, DEVICE), share);
    await refusal(openStore(dataDir).unlock(PASSPHRASE), "SHARE_FORM_NOT_BUILT", /two-of-three shares.*not built/, "unlock from the share form");
    const file = join(temp(), "shares.boxw");
    writeFileSync(file, share);
    await refusal(openStore(temp()).restoreFrom(file, PASSPHRASE), "SHARE_FORM_NOT_BUILT", /two-of-three shares.*not built/, "restore from the share form");
  });

  test("a device copy older than what this device last wrote is refused at unlock", async () => {
    const { store, dataDir, backup } = await wallet();
    await store.update({ registry: [boxRecord(1)] });
    const current = deviceBytes(dataDir);
    const older = new Uint8Array(readFileSync(backup));
    store.lock();
    writeFileSync(join(dataDir, DEVICE), older);
    const reopened = openStore(dataDir);
    await refusal(reopened.unlock(PASSPHRASE), "STALE_CONTAINER", /older than the changes this computer made.*revision 0.*last wrote revision 1/s, "a stale device copy");
    expect(reopened.status().unlocked).toBe(false);
    // nothing was written: the stale file and the record are as they were
    expect(sameBytes(deviceBytes(dataDir), older)).toBe(true);
    expect(recordOf(dataDir).lastRevision).toBe(1);
    // the current file back: it opens
    writeFileSync(join(dataDir, DEVICE), current);
    expect((await reopened.unlock(PASSPHRASE)).unlocked).toBe(true);
  });

  test("the idle lock fires, tells the listener once, and touch() postpones it", async () => {
    const { store } = await wallet({ idleMs: () => IDLE_MS });
    let told = 0;
    store.setLockListener(() => {
      told++;
    });
    await sleep(IDLE_MS * 3);
    expect(store.status().unlocked).toBe(false);
    expect(told).toBe(1);
    // a lock on a locked wallet tells nothing; an explicit lock is told
    store.lock();
    expect(told).toBe(1);
    await store.unlock(PASSPHRASE);
    store.lock();
    expect(told).toBe(2);
    await store.unlock(PASSPHRASE);
    // touch restarts the timer: past the first deadline, not past the second
    await sleep(IDLE_MS * 0.5);
    store.touch();
    await sleep(IDLE_MS * 0.5);
    expect(store.status().unlocked).toBe(true);
    expect(told).toBe(2);
    await sleep(IDLE_MS * 1.2);
    expect(store.status().unlocked).toBe(false);
    expect(told).toBe(3);
    // what the listener throws is not let out, and null removes it
    store.setLockListener(() => {
      throw new Error("a listener that fails");
    });
    await store.unlock(PASSPHRASE);
    store.lock();
    expect(store.status().unlocked).toBe(false);
    store.setLockListener(null);
    await store.unlock(PASSPHRASE);
    store.lock();
    expect(told).toBe(3);
    refusalNow(() => store.setLockListener("no" as unknown as () => void), "ARGUMENT", /listener must be a function or null/, "a listener that is not a function");
  });

  test("the idle lock is 15 minutes by default and 60 is the only other value; it is kept in the public record", async () => {
    expect(idleLockMs(15)).toBe(15 * 60_000);
    expect(idleLockMs(60)).toBe(60 * 60_000);
    const minutes: number[] = [];
    const { store, dataDir } = await wallet({ idleMs: (value) => (minutes.push(value), FAR_MS) });
    expect(minutes).toEqual([15]);
    expect(store.status().lockAfterMinutes).toBe(15);
    refusalNow(() => store.setLockAfterMinutes(30 as LockMinutes), "ARGUMENT", /15 minutes or after 60 minutes/, "30 minutes");
    store.setLockAfterMinutes(60);
    expect(store.status().lockAfterMinutes).toBe(60);
    expect(recordOf(dataDir).lockAfterMinutes).toBe(60);
    expect(minutes).toEqual([15, 60]);
    // it holds while locked and across a restart
    store.lock();
    expect(store.status().lockAfterMinutes).toBe(60);
    expect(WalletStore.open({ dataDir }).status().lockAfterMinutes).toBe(60);
    await store.unlock(PASSPHRASE);
    expect(minutes).toEqual([15, 60, 60]);
    // a wallet set up on this device again keeps the idle lock this device was set to
    store.close();
    unlinkSync(join(dataDir, DEVICE));
    const again = await openStore(dataDir).create(PASSPHRASE, join(temp(), "again.boxw"));
    expect(again.lockAfterMinutes).toBe(60);
    expect(recordOf(dataDir).lockAfterMinutes).toBe(60);
    refusalNow(() => openStore(temp()).setLockAfterMinutes(60), "WALLET_NONE", /no wallet on this computer/i, "the idle lock without a wallet");
  });

  test("lock zeroes the seed and the key: two buffers of 32 bytes, and nothing else", async () => {
    const { store } = await wallet();
    const watched = watchZeroing();
    try {
      store.lock();
      expect(watched.lengths).toEqual([32, 32]);
      store.lock();
      expect(watched.lengths).toEqual([32, 32]);
    } finally {
      watched.stop();
    }
  });

  test("a public record that cannot be read is a refusal where it is needed, never read as empty", async () => {
    const { store, dataDir } = await wallet();
    await store.receiveId();
    store.lock();
    const good = recordOf(dataDir);
    const cases: [string, string][] = [
      ["not JSON", "{not json"],
      ["an unknown field", JSON.stringify({ ...good, extra: 1 })],
      ["a missing field", JSON.stringify(Object.fromEntries(Object.entries(good).filter(([key]) => key !== "lastRevision")))],
      ["a stale counter that is not a number", JSON.stringify({ ...good, lastRevision: "1" })],
      ["a lock-after value that is not 15 or 60", JSON.stringify({ ...good, lockAfterMinutes: 30 })],
      ["another version", JSON.stringify({ ...good, version: 2 })],
      ["an array", "[]"],
    ];
    for (const [why, text] of cases) {
      writeFileSync(join(dataDir, RECORD), text);
      const reopened = openStore(dataDir);
      await refusal(reopened.unlock(PASSPHRASE), "PAYLOAD", /public record .* is not (valid|readable)/, why);
      refusalNow(() => reopened.status(), "PAYLOAD", /public record/, `the status with ${why}`);
    }
    // with no record at all the wallet file alone is the wallet; the record is written again at the next change
    rmSync(join(dataDir, RECORD));
    const bare = openStore(dataDir);
    expect(bare.status()).toMatchObject({ exists: true, unlocked: false, backup: null });
    await bare.unlock(PASSPHRASE);
    expect((await bare.receiveId()).line).toBe(1);
    expect(recordOf(dataDir)).toEqual({ version: 1, backupPath: null, backupRevision: null, backupSavedAt: null, lockAfterMinutes: 15, lastRevision: 2 });
  });
});

// ---- receiveId ---------------------------------------------------------------------------------------------------

describe("receiveId", () => {
  test("issues K(N, 0) in order, checked against a derivation written out here", async () => {
    const { store, dataDir } = await wallet();
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    const first = await store.receiveId("first box");
    const second = await store.receiveId();
    expect([first.line, second.line]).toEqual([0, 1]);
    expect(sameBytes(utf8(first.keyId), utf8(keyIdByHand(seed, 0)))).toBe(true);
    expect(sameBytes(utf8(second.keyId), utf8(keyIdByHand(seed, 1)))).toBe(true);
    // the two lines give two keys, and neither is the other line's
    expect(first.keyId === second.keyId).toBe(false);
    expect(first.keyId).toMatch(/^[0-9a-f]{64}$/);
    expect(publicView(await openOnes(dataDir))).toMatchObject({
      nextLine: 2,
      revision: 2,
      lines: [
        { boxId: null, index: 0, keyIds: [], label: "first box", receiveKeyId: first.keyId, startGen: null, state: "issued" },
        { boxId: null, index: 1, keyIds: [], label: "", receiveKeyId: second.keyId, startGen: null, state: "issued" },
      ],
    });
    expect(store.status().backup?.changesBehind).toBe(2);
    zero(seed);
  });

  test("the counter persists across lock and unlock, and across a store", async () => {
    const { store, dataDir } = await wallet();
    await store.receiveId();
    await store.receiveId();
    store.lock();
    await refusal(store.receiveId(), "LOCKED", /locked/, "a receive ID while locked");
    await store.unlock(PASSPHRASE);
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    const third = await store.receiveId("third");
    expect(third.line).toBe(2);
    expect(sameBytes(utf8(third.keyId), utf8(keyIdByHand(seed, 2)))).toBe(true);
    // another store on the same files starts from the file, never from memory
    store.lock();
    const other = openStore(dataDir);
    await other.unlock(PASSPHRASE);
    const fourth = await other.receiveId();
    expect(fourth.line).toBe(3);
    expect(sameBytes(utf8(fourth.keyId), utf8(keyIdByHand(seed, 3)))).toBe(true);
    zero(seed);
  });

  test("two calls made together issue two different lines", async () => {
    const { store } = await wallet();
    const [a, b] = await Promise.all([store.receiveId(), store.receiveId()]);
    expect([a.line, b.line]).toEqual([0, 1]);
    expect(a.keyId === b.keyId).toBe(false);
  });

  test("a write that fails issues nothing the caller can use", async () => {
    const { store, dataDir } = await wallet();
    const good = deviceBytes(dataDir);
    const devicePath = join(dataDir, DEVICE);
    unlinkSync(devicePath);
    mkdirSync(devicePath);
    await refusal(store.receiveId(), "IO", /wallet file .* could not be written/, "a wallet file that cannot be written");
    expect(readdirSync(dataDir).filter((name) => name.startsWith(`${DEVICE}.tmp`))).toEqual([]);
    rmdirSync(devicePath);
    writeFileSync(devicePath, good);
    expect((await store.receiveId()).line).toBe(0);
    await refusal(store.receiveId(7 as unknown as string), "ARGUMENT", /a line label is text/, "a label that is not text");
  });
});

// ---- update and backupAgain --------------------------------------------------------------------------------------

describe("update and backupAgain", () => {
  test("an update raises the revision and changes the file; backupAgain brings the backup level", async () => {
    const { store, dataDir, backups } = await wallet();
    const before = toHex(deviceBytes(dataDir));
    const fileId = readWalletContainerInfo(deviceBytes(dataDir)).fileId;
    const registry = [boxRecord(1)];
    await store.update({ registry });
    const after = deviceBytes(dataDir);
    expect(toHex(after) === before).toBe(false);
    expect(readWalletContainerInfo(after).fileId).toBe(fileId);
    const opened = await openWalletContainer(after, PASSPHRASE);
    expect(publicView(opened)).toMatchObject({ revision: 1, nextLine: 0, lines: [], ledger: [], archive: [] });
    expect(opened.registry).toEqual(registry);
    expect(store.status().backup?.changesBehind).toBe(1);
    // the lists are copied: what the caller does with its array afterwards changes nothing
    registry.push(boxRecord(99));
    expect((await openOnes(dataDir)).registry).toHaveLength(1);
    const move = signedMove(1);
    await store.update({ ledger: [move.ledger], archive: [move.archive] });
    const both = await openOnes(dataDir);
    expect(publicView(both)).toMatchObject({ revision: 2, registry: [registry[0]] });
    expect(both.ledger).toEqual([move.ledger]);
    expect(both.archive).toEqual([move.archive]);
    expect(store.status().backup?.changesBehind).toBe(2);
    // a fresh copy: the same file identifier, other bytes, it opens with the password, and the wallet is level again
    const fresh = join(backups, "dogfood-wallet-backup-20261210.boxw");
    expect(await store.backupAgain(fresh)).toEqual({ savedAt: NOW, path: resolve(fresh), changesBehind: 0 });
    const freshBytes = new Uint8Array(readFileSync(fresh));
    expect(sameBytes(freshBytes, deviceBytes(dataDir))).toBe(false);
    expect(readWalletContainerInfo(freshBytes).fileId).toBe(fileId);
    expect((await openWalletContainer(freshBytes, PASSPHRASE)).revision).toBe(2);
    expect(store.status()).toMatchObject({ backup: { path: resolve(fresh), savedAt: NOW, changesBehind: 0 } });
    expect(recordOf(dataDir)).toEqual({ version: 1, backupPath: resolve(fresh), backupRevision: 2, backupSavedAt: NOW, lockAfterMinutes: 15, lastRevision: 2 });
    // the first backup still opens the wallet it was made for, one revision behind
    expect((await openWalletContainer(new Uint8Array(readFileSync(join(backups, "dogfood-wallet-backup-20261209.boxw"))), PASSPHRASE)).revision).toBe(0);
    // locked, the count is read from the record
    await store.receiveId();
    store.lock();
    expect(store.status().backup?.changesBehind).toBe(1);
    await refusal(store.backupAgain(join(backups, "locked.boxw")), "LOCKED", /locked/, "a backup while locked");
    expect(existsSync(join(backups, "locked.boxw"))).toBe(false);
  });

  test("a backup never replaces a file that is already there", async () => {
    const { store, backups } = await wallet();
    await refusal(store.backupAgain(join(backups, "dogfood-wallet-backup-20261209.boxw")), "ARGUMENT", /a file is already at .*never replaces/, "the first backup's own path");
    await refusal(store.backupAgain("relative.boxw"), "ARGUMENT", /absolute path/, "a relative path");
    // the backup of another wallet is never read as this one's
    const { store: other, backup: foreign } = await wallet();
    await refusal(store.backupAgain(foreign), "ARGUMENT", /a file is already at/, "another wallet's backup");
  });

  test("an update that is not valid is refused before the file is touched", async () => {
    const { store, dataDir } = await wallet();
    const before = toHex(deviceBytes(dataDir));
    const as = (value: unknown) => value as WalletUpdate;
    await refusal(store.update(as({})), "ARGUMENT", /must name at least one/, "an empty update");
    await refusal(store.update(as({ lines: [] })), "ARGUMENT", /registry, ledger and archive only, not lines/, "the line map");
    await refusal(store.update(as({ nextLine: 5 })), "ARGUMENT", /not nextLine/, "the key counter");
    await refusal(store.update(as({ boxSeed: "00".repeat(32) })), "ARGUMENT", /not boxSeed/, "the seed");
    await refusal(store.update(as({ bsv: { address: "x", wif: "y" } })), "ARGUMENT", /not bsv/, "the ordinary key");
    await refusal(store.update(as({ registry: [{ boxId: "not a box id" }] })), "PAYLOAD", /not a valid wallet record/, "a malformed Box record");
    await refusal(store.update(as({ registry: "not a list" })), "PAYLOAD", /not a valid wallet record/, "a list that is not a list");
    await refusal(store.update(as({ ledger: [{ ...signedMove(2).ledger, extra: () => 1 }] })), "PAYLOAD", /cannot be stored/, "a record that cannot be copied");
    await refusal(store.update(as(null)), "ARGUMENT", /an update is an object/, "nothing");
    await refusal(store.update(as([])), "ARGUMENT", /an update is an object/, "an array");
    expect(toHex(deviceBytes(dataDir))).toBe(before);
    expect((await openOnes(dataDir)).revision).toBe(0);
    expect(recordOf(dataDir).lastRevision).toBe(0);
    store.lock();
    await refusal(store.update({ registry: [] }), "LOCKED", /locked/, "an update while locked");
  });

  test("a lock during an update writes nothing", async () => {
    // the seal of the update waits at a gate until the test has locked the wallet
    const gate: { held: Promise<void> | null; open: () => void } = { held: null, open: () => undefined };
    const { store, dataDir } = await wallet({
      seal: async (payload, password, fileId) => {
        if (gate.held !== null) await gate.held;
        return floorSeal(payload, password, fileId);
      },
    });
    const before = toHex(deviceBytes(dataDir));
    store.lock();
    await store.unlock(PASSPHRASE);
    gate.held = new Promise<void>((done) => {
      gate.open = done;
    });
    const pending = store.update({ registry: [boxRecord(1)] });
    await sleep(50);
    store.lock();
    gate.open();
    await refusal(pending, "LOCKED", /locked while/, "an update interrupted by a lock");
    expect(toHex(deviceBytes(dataDir))).toBe(before);
    expect(recordOf(dataDir).lastRevision).toBe(0);
    expect(readdirSync(dataDir).sort()).toEqual([DEVICE, RECORD].sort());
  });

  test("an idle lock changed while a file is being sealed is kept by the record that follows", async () => {
    const gate: { held: Promise<void> | null; open: () => void } = { held: null, open: () => undefined };
    const { store, dataDir } = await wallet({
      seal: async (payload, password, fileId) => {
        if (gate.held !== null) await gate.held;
        return floorSeal(payload, password, fileId);
      },
    });
    gate.held = new Promise<void>((done) => {
      gate.open = done;
    });
    const pending = store.update({ registry: [boxRecord(1)] });
    await sleep(50);
    store.setLockAfterMinutes(60);
    gate.open();
    await pending;
    expect(recordOf(dataDir)).toMatchObject({ lockAfterMinutes: 60, lastRevision: 1 });
    expect(store.status().lockAfterMinutes).toBe(60);
  });

  test("when the public record cannot be written after a change, the call throws IO and the wallet file holds the change", async () => {
    const { store, dataDir } = await wallet();
    rmSync(join(dataDir, RECORD));
    mkdirSync(join(dataDir, RECORD));
    await refusal(store.update({ registry: [boxRecord(1)] }), "IO", /public record .* could not be written/, "a record that cannot be written");
    expect((await openOnes(dataDir)).revision).toBe(1);
    expect(store.status().backup?.changesBehind).toBe(1);
    rmdirSync(join(dataDir, RECORD));
    await store.update({ registry: [boxRecord(2)] });
    expect(recordOf(dataDir)).toMatchObject({ lastRevision: 2, backupRevision: 0 });
  });
});

// ---- restoreFrom -------------------------------------------------------------------------------------------------

describe("restoreFrom", () => {
  test("restores onto an empty data directory: same wallet, same lines, the next line next, the file identifier kept", async () => {
    const { store, dataDir, backups } = await wallet();
    await store.receiveId("kept label");
    await store.receiveId();
    await store.update({ registry: [boxRecord(3)] });
    const address = store.status().address;
    if (address === null) throw new Error("the wallet is not unlocked");
    const backup = join(backups, "dogfood-wallet-backup-20261210.boxw");
    await store.backupAgain(backup);
    const backupBytes = new Uint8Array(readFileSync(backup));
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    store.lock();

    const dataDir2 = temp();
    const store2 = openStore(dataDir2);
    const handed = await store2.restoreFrom(backup, PASSPHRASE);
    const device2 = deviceBytes(dataDir2);
    expect(readWalletContainerInfo(device2).fileId).toBe(readWalletContainerInfo(backupBytes).fileId);
    // the device copy is a fresh seal, not a copy of the bytes
    expect(sameBytes(device2, backupBytes)).toBe(false);
    const reopened = await openWalletContainer(device2, PASSPHRASE);
    expect(publicView(reopened)).toEqual(publicView(handed));
    expect(reopened.bsv.address).toBe(address);
    expect(sameBytes(fromHex(reopened.boxSeed), seed)).toBe(true);
    expect(reopened.lines).toEqual([
      { boxId: null, index: 0, keyIds: [], label: "kept label", receiveKeyId: keyIdByHand(seed, 0), startGen: null, state: "issued" },
      { boxId: null, index: 1, keyIds: [], label: "", receiveKeyId: keyIdByHand(seed, 1), startGen: null, state: "issued" },
    ]);
    expect(publicView(reopened)).toMatchObject({ nextLine: 2, revision: 3, registry: [boxRecord(3)] });
    expect(store2.status()).toEqual({ exists: true, unlocked: true, address, backup: { savedAt: NOW, path: resolve(backup), changesBehind: 0 }, lockAfterMinutes: 15 });
    const next = await store2.receiveId("after the restore");
    expect(next.line).toBe(2);
    expect(sameBytes(utf8(next.keyId), utf8(keyIdByHand(seed, 2)))).toBe(true);
    // the handed-over wallet is the caller's own copy
    handed.revision = 99;
    handed.lines.length = 0;
    expect((await store2.receiveId()).line).toBe(3);
    // the record is reset to that backup, and follows the device copy from there
    expect(recordOf(dataDir2)).toMatchObject({ backupPath: resolve(backup), backupRevision: 3, backupSavedAt: NOW, lastRevision: 5 });
    zero(seed);
  });

  test("restore refuses what it must and leaves nothing behind", async () => {
    const dataDir = temp();
    const store = openStore(dataDir);
    const files = temp();
    const foreign = join(files, "notes.txt");
    writeFileSync(foreign, "not a wallet backup");
    await refusal(store.restoreFrom(foreign, PASSPHRASE), "PAYLOAD", /that file is not a wallet backup/, "a foreign file");
    const { backup } = await wallet();
    await refusal(store.restoreFrom(backup, WRONG), "WRONG_PASSWORD", /that password did not open the file/, "a wrong password");
    const good = new Uint8Array(readFileSync(backup));
    const damaged = Uint8Array.from(good);
    damaged[damaged.length - 3] ^= 0x10;
    const damagedPath = join(files, "damaged.boxw");
    writeFileSync(damagedPath, damaged);
    await refusal(store.restoreFrom(damagedPath, PASSPHRASE), "PAYLOAD", /that file is damaged/, "a damaged backup");
    const futurePath = join(files, "future.boxw");
    writeFileSync(futurePath, patched(good, 8, [9, 0]));
    await refusal(store.restoreFrom(futurePath, PASSPHRASE), "PAYLOAD", /format this version does not read/, "a future format version");
    await refusal(store.restoreFrom("relative.boxw", PASSPHRASE), "ARGUMENT", /absolute path/, "a relative path");
    await refusal(store.restoreFrom("", PASSPHRASE), "ARGUMENT", /backup path is required/, "no backup path");
    await refusal(store.restoreFrom(join(files, "missing.boxw"), PASSPHRASE), "IO", /could not be read/, "a backup path that is no file");
    await refusal(store.restoreFrom(backup, ""), "ARGUMENT", /password is required/, "an empty password");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(store.status().exists).toBe(false);
    // onto a wallet that already exists, open or locked
    const { store: has, dataDir: hasDir } = await wallet();
    await refusal(has.restoreFrom(backup, PASSPHRASE), "WALLET_EXISTS", /already exists/, "restore over an open wallet");
    has.lock();
    await refusal(openStore(hasDir).restoreFrom(backup, PASSPHRASE), "WALLET_EXISTS", /already exists/, "restore over a locked wallet");
    // a record that cannot be written: the device copy is removed again, never a half-made wallet
    const blocked = temp();
    mkdirSync(join(blocked, RECORD));
    const third = openStore(blocked);
    await refusal(third.restoreFrom(backup, PASSPHRASE), "IO", /public record .* could not be written/, "a record that cannot be written");
    expect(existsSync(join(blocked, DEVICE))).toBe(false);
    refusalNow(() => third.withSeed(() => 1), "LOCKED", /locked/, "the seed after a failed restore");
  });
});

// ---- withSeed and withBsvKey -------------------------------------------------------------------------------------

describe("withSeed and withBsvKey", () => {
  test("hand a copy of what an independent opening of the file gives, and zero the copy afterwards", async () => {
    const { store, dataDir } = await wallet();
    const opened = await openOnes(dataDir);
    const seed = fromHex(opened.boxSeed);
    const key = Uint8Array.from(PrivateKey.fromWif(opened.bsv.wif).toArray("be", 32));
    let seen: Uint8Array | null = null;
    let equal = false;
    expect(store.withSeed((copy) => {
      seen = copy;
      equal = sameBytes(copy, seed);
      return copy.length;
    })).toBe(32);
    expect(equal).toBe(true);
    // the copy reads as zeros after the call, and is nobody else's buffer
    expect(seen!.every((byte) => byte === 0)).toBe(true);
    expect(seen!.buffer.byteLength).toBe(32);
    seen = null;
    equal = false;
    store.withBsvKey((copy) => {
      seen = copy;
      equal = sameBytes(copy, key);
      return undefined;
    });
    expect(equal).toBe(true);
    expect(seen!.every((byte) => byte === 0)).toBe(true);
    // a callback that throws still has its copy zeroed, and the throw is not swallowed
    seen = null;
    let thrown: unknown = null;
    try {
      store.withSeed((copy) => {
        seen = copy;
        throw new Error("a callback that fails");
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof Error && thrown.message === "a callback that fails").toBe(true);
    expect(seen!.every((byte) => byte === 0)).toBe(true);
    // the store's own seed is untouched: the next call gets it again
    equal = false;
    store.withSeed((copy) => {
      equal = sameBytes(copy, seed);
      return 0;
    });
    expect(equal).toBe(true);
    zero(seed);
    zero(key);
  });

  test("an async callback is refused without being run, and so is a locked store", async () => {
    const { store } = await wallet();
    let ran = false;
    refusalNow(() => store.withSeed(async () => {
      ran = true;
    }), "ARGUMENT", /synchronous function/, "an async function");
    expect(ran).toBe(false);
    let late: Uint8Array | null = null;
    refusalNow(
      () => store.withSeed((copy) => {
        late = copy;
        return Promise.resolve(1);
      }),
      "ARGUMENT",
      /returned a promise/,
      "a function that returns a promise",
    );
    expect(late!.every((byte) => byte === 0)).toBe(true);
    refusalNow(() => store.withBsvKey(async () => 1), "ARGUMENT", /withBsvKey takes a synchronous function/, "an async function for the key");
    refusalNow(() => store.withSeed(null as unknown as (bytes: Uint8Array) => void), "ARGUMENT", /takes a synchronous function/, "nothing");
    store.lock();
    ran = false;
    refusalNow(
      () => store.withSeed(() => {
        ran = true;
        return 0;
      }),
      "LOCKED",
      /locked/,
      "the seed while locked",
    );
    refusalNow(() => store.withBsvKey(() => 1), "LOCKED", /locked/, "the key while locked");
    expect(ran).toBe(false);
  });
});

// ---- hygiene -----------------------------------------------------------------------------------------------------

describe("hygiene", () => {
  test("no file holds the seed, the key or the password in the clear, and the store shows nothing", async () => {
    const { store, dataDir, backup } = await wallet();
    await store.receiveId("hygiene");
    const move = signedMove(7);
    await store.update({ registry: [boxRecord(1)], ledger: [move.ledger], archive: [move.archive] });
    const fresh = join(temp(), "again.boxw");
    await store.backupAgain(fresh);
    const secrets = secretsOf(await openOnes(dataDir), PASSPHRASE);
    const files = [...allFiles(dataDir), backup, fresh];
    expect(files.length).toBe(4);
    for (const path of files) {
      const bytes = new Uint8Array(readFileSync(path));
      for (const { name, bytes: raw } of secrets.raw) {
        if (contains(bytes, raw)) throw new Error(`${path} holds the ${name} in the clear`);
      }
      expectNoSecret(new TextDecoder("latin1").decode(bytes), secrets, path);
    }
    // the public record is JSON, and public
    expect(Object.keys(recordOf(dataDir)).sort()).toEqual(["backupPath", "backupRevision", "backupSavedAt", "lastRevision", "lockAfterMinutes", "version"]);
    // the store itself: no private field shows, shown or hidden
    expectNoSecret(JSON.stringify(store), secrets, "JSON.stringify(store)");
    expectNoSecret(inspect(store), secrets, "inspect(store)");
    expectNoSecret(inspect(store, { showHidden: true, depth: 6 }), secrets, "inspect(store, showHidden)");
    expectNoSecret(String(store), secrets, "String(store)");
    expect(JSON.parse(JSON.stringify(store))).toEqual({});
    expect(inspect(store)).toBe("WalletStore { unlocked }");
    // what the store says and throws carries no secret either
    expectNoSecret(JSON.stringify(store.status()), secrets, "status()");
    const errors: string[] = [];
    for (const run of [() => store.unlock(WRONG), () => openStore(temp()).unlock(PASSPHRASE), () => store.update({ registry: [{ boxId: "nope" }] as unknown as WalletBoxRecord[] })]) {
      errors.push(describeError(await run().then(
        () => "not refused",
        (error: unknown) => error,
      )));
    }
    expect(errors.every((text) => text.includes("refusal"))).toBe(true);
    expectNoSecret(errors.join("\n"), secrets, "the refusals");
    store.close();
    expect(inspect(store)).toBe("WalletStore { locked }");
  });
});

// ---- a setup that fails ------------------------------------------------------------------------------------------

describe("a setup that fails leaves nothing behind", () => {
  test("the proof fails when the backup on disk is not the wallet just written: PROOF_FAILED, no wallet kept", async () => {
    const dataDir = temp();
    const backups = temp();
    const backup = join(backups, "dogfood-wallet-backup-20261209.boxw");
    const store = openStore(dataDir, {
      afterBackupWritten: (path) => {
        const bytes = new Uint8Array(readFileSync(path));
        bytes[bytes.length - 1] ^= 1;
        writeFileSync(path, bytes);
      },
    });
    await refusal(store.create(PASSPHRASE, backup), "PROOF_FAILED", /The backup did not restore: .*did not read back as it was written.*No wallet was kept/s, "a backup changed after it was written");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(readdirSync(backups)).toEqual([]);
    expect(store.status()).toEqual({ exists: false, unlocked: false, address: null, backup: null, lockAfterMinutes: 15 });
    refusalNow(() => store.withSeed(() => 1), "LOCKED", /locked/, "the seed after a failed setup");
    // the data directory is usable again
    const again = openStore(dataDir);
    expect((await again.create(PASSPHRASE, backup)).unlocked).toBe(true);
  });

  test("the proof fails when the seal itself makes a file that will not open: PROOF_FAILED, no wallet kept", async () => {
    const dataDir = temp();
    const backup = join(temp(), "w.boxw");
    const store = openStore(dataDir, {
      // a broken seal: the bytes it hands out do not open, whichever copy they are in
      seal: async (payload, password, fileId) => {
        const file = await floorSeal(payload, password, fileId);
        file[file.length - 5] ^= 1;
        return file;
      },
    });
    await refusal(store.create(PASSPHRASE, backup), "PROOF_FAILED", /The backup did not restore: .*could not open this wallet.*No wallet was kept/s, "a seal whose file does not open");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(existsSync(backup)).toBe(false);
    expect(store.status().exists).toBe(false);
  });

  test("the proof fails when the backup opens as another wallet than the one just made: PROOF_FAILED, no wallet kept", async () => {
    const dataDir = temp();
    const backup = join(temp(), "w.boxw");
    const store = openStore(dataDir, {
      // a seal that seals another wallet: the file opens, but it is not the wallet that was just made
      seal: (payload, password, fileId) => floorSeal({ ...payload, revision: 5 }, password, fileId),
    });
    await refusal(store.create(PASSPHRASE, backup), "PROOF_FAILED", /The backup did not restore: .*holds another wallet than the one just made.*No wallet was kept/s, "a backup of another wallet");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(existsSync(backup)).toBe(false);
    expect(store.status().exists).toBe(false);
  });

  test("the proof fails when the backup does not read back as it was written", async () => {
    const dataDir = temp();
    const backup = join(temp(), "w.boxw");
    const store = openStore(dataDir, {
      afterBackupWritten: (path) => {
        const bytes = new Uint8Array(readFileSync(path));
        for (let i = 20; i < bytes.length; i++) bytes[i] ^= 0xff;
        writeFileSync(path, bytes);
      },
    });
    await refusal(store.create(PASSPHRASE, backup), "PROOF_FAILED", /did not read back as it was written/, "a backup that reads back different");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(existsSync(backup)).toBe(false);
  });

  test("a backup path that cannot be written: IO, no wallet kept", async () => {
    const parent = temp();
    const blocker = join(parent, "not-a-directory");
    writeFileSync(blocker, "a file where a folder should be");
    const dataDir = temp();
    const store = openStore(dataDir);
    await refusal(store.create(PASSPHRASE, join(blocker, "wallet.boxw")), "IO", /backup file .* could not be written/, "a backup path under a file");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(readFileSync(blocker, "utf8")).toBe("a file where a folder should be");
    expect(store.status().exists).toBe(false);
  });

  test("a lock during the proof keeps no wallet", async () => {
    const dataDir = temp();
    const backup = join(temp(), "w.boxw");
    const store = openStore(dataDir, {
      afterBackupWritten: () => {
        store.lock();
      },
    });
    await refusal(store.create(PASSPHRASE, backup), "LOCKED", /locked while/, "a lock during the proof");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(existsSync(backup)).toBe(false);
  });
});

// ---- production wiring ------------------------------------------------------------------------------------------

describe("production wiring", () => {
  test("without the test option the store seals at the production cost, under one file identifier", async () => {
    const dataDir = temp();
    const store = WalletStore.open({ dataDir, now: () => new Date(NOW) });
    const backup = join(temp(), "w.boxw");
    await store.create(PASSPHRASE, backup);
    const info = readWalletContainerInfo(deviceBytes(dataDir));
    expect(info.kdf).toEqual({ name: "scrypt", n: SCRYPT_COST.n, r: SCRYPT_COST.r, p: SCRYPT_COST.p });
    expect(readWalletContainerInfo(new Uint8Array(readFileSync(backup))).fileId).toBe(info.fileId);
    store.lock();
    expect((await store.unlock(PASSPHRASE)).unlocked).toBe(true);
  });

  test("an armed idle lock does not keep a process alive", async () => {
    const dataDir = temp();
    const backup = join(temp(), "w.boxw");
    const script = join(temp(), "armed.ts");
    writeFileSync(
      script,
      [
        `import { WalletStore } from ${JSON.stringify(pathToFileURL(join(DESKTOP, "src", "main", "wallet-store.ts")).href)};`,
        "const store = WalletStore.open({ dataDir: process.env.BOXSV_STORE_TEST_DATA ?? '' });",
        `await store.create(${JSON.stringify(PASSPHRASE)}, process.env.BOXSV_STORE_TEST_BACKUP ?? '');`,
        'process.stdout.write("armed\\n");',
        "",
      ].join("\n"),
    );
    // a wallet is set up with the idle timer armed and nothing else to do: the process must end by itself
    const { code, out } = await run(process.execPath, [script], { BOXSV_STORE_TEST_DATA: dataDir, BOXSV_STORE_TEST_BACKUP: backup });
    expect(code).toBe(0);
    expect(out).toBe("armed\n");
  }, 60_000);
});
