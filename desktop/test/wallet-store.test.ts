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
  MIN_SCRYPT_N, SCRYPT_COST, WRAP_HEADER_BYTES, WalletContainerError, openWalletContainer, openWalletContainerSession, readWalletContainerInfo,
  type WalletBoxRecord, type WalletPayload,
} from "../../src/boxsv/core/wallet-container";
import { FILE_ID_BYTES, WalletStore, WalletStoreError, idleLockMs, type LockMinutes, type ReceiveIdOptions, type WalletRecords, type WalletSealer, type WalletStoreErrorCode, type WalletStoreTestOptions, type WalletUpdate } from "../src/main/wallet-store";

// The wallet store of the desktop app (decision D20; derived-keys-spec.md sections 4, 5 and 7). Every
// wallet here is made in a temporary directory from fresh random keys and thrown away: nothing is
// funded, signed or broadcast, and no test ever touches a real data directory or vault. No test
// prints a seed, a private key or a WIF: secrets are compared as booleans, and a payload is only ever
// printed with its secrets taken out (`publicView`).
//
// The tests run the container's floor scrypt cost and a short idle interval through the store's test
// option; wallet-store-gate.test.ts fails if any file but the tests can reach that option. The floor
// cost is paid for the first seal of a wallet and for every opening with a password; a change or a
// backup derives no key at all (specification §5.2 step 3), and a test below holds the store to it.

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

/** The wrap of a wallet file: its clear bytes before the payload nonce, the payload length left out, because it changes with every payload. */
function wrapOf(file: Uint8Array): Uint8Array {
  return concat(file.subarray(0, 26), file.subarray(34, WRAP_HEADER_BYTES));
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

/** The bytes of the password, which every opening with a password makes and zeroes: a derivation leaves this length behind. */
const PASSWORD_BYTES = Buffer.byteLength(PASSPHRASE, "utf8");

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
    expect(store.status()).toEqual({ exists: false, unlocked: false, address: null, backup: null, lockAfterMinutes: 15, publicRecordExists: false });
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
    expect(status).toEqual({ exists: true, unlocked: true, address: opened.bsv.address, backup: { savedAt: NOW, path: resolve(backup), changesBehind: 0 }, lockAfterMinutes: 15, publicRecordExists: true });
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
    expect(store.status()).toEqual({ exists: true, unlocked: false, address: null, backup: { savedAt: NOW, path: expect.any(String), changesBehind: 0 }, lockAfterMinutes: 15, publicRecordExists: true });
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
    const watched = watchZeroing();
    try {
      await refusal(reopened.unlock(PASSPHRASE), "STALE_CONTAINER", /older than the changes this computer made.*revision 0.*last wrote revision 1/s, "a stale device copy");
      // the key the stale file was unwrapped to is nobody's: it is zeroed with the wrap key
      expect(watched.lengths.filter((length) => length === 32).length).toBeGreaterThanOrEqual(2);
    } finally {
      watched.stop();
    }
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

  test("lock zeroes the seed, the key and the data key: three buffers of 32 bytes, one of them the file's data key, and nothing else", async () => {
    const { store, dataDir } = await wallet();
    // what an independent opening says the file is sealed under
    const session = await openWalletContainerSession(deviceBytes(dataDir), PASSPHRASE);
    const dataKey = toHex(session.dataKey);
    zero(session.dataKey);
    // the 32-byte buffers are read as they are zeroed, and only ever compared
    const wiped: string[] = [];
    const lengths: number[] = [];
    const original = Uint8Array.prototype.fill;
    Uint8Array.prototype.fill = function (this: Uint8Array, value: number): Uint8Array {
      if (value === 0) {
        lengths.push(this.length);
        if (this.length === 32) wiped.push(toHex(this));
      }
      return (original as (...args: unknown[]) => Uint8Array).call(this, value);
    };
    try {
      store.lock();
      expect(lengths).toEqual([32, 32, 32]);
      expect(wiped).toHaveLength(3);
      expect(wiped.includes(dataKey)).toBe(true);
      // three different keys: the box seed, the BSV key and the data key
      expect(new Set(wiped).size).toBe(3);
      // a second lock has nothing left to zero
      store.lock();
      expect(lengths).toEqual([32, 32, 32]);
    } finally {
      Uint8Array.prototype.fill = original;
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

// ---- receiveId under the check of specification 5.3 -----------------------------------------------------------

describe("receiveId never issues a key ID that is already in a Box history (specification 5.3)", () => {
  const byBox = (a: WalletBoxRecord, b: WalletBoxRecord): number => (a.boxId < b.boxId ? -1 : a.boxId > b.boxId ? 1 : 0);

  test("an index whose receive key the caller forbids is recorded excluded, and the counter never reuses it: not after lock and unlock, not after a restore", async () => {
    const { dataDir, backups, backup } = await wallet();
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    // line 0 of this wallet was issued already, by a copy of it (a second device, or this one after a copy was taken)
    const used = keyIdByHand(seed, 0);
    // a stale copy: restored from the setup backup, so its counter still stands on 0
    const staleDir = temp();
    const stale = openStore(staleDir);
    await stale.restoreFrom(backup, PASSPHRASE);
    const issued = await stale.receiveId("fresh", { extraForbidden: [used] });
    expect(issued.line).toBe(1);
    expect(sameBytes(utf8(issued.keyId), utf8(keyIdByHand(seed, 1)))).toBe(true);
    expect(publicView(await openOnes(staleDir))).toMatchObject({
      nextLine: 2,
      revision: 2,
      lines: [
        { boxId: null, index: 0, keyIds: [], label: "", receiveKeyId: used, startGen: null, state: "excluded" },
        { boxId: null, index: 1, keyIds: [], label: "fresh", receiveKeyId: issued.keyId, startGen: null, state: "issued" },
      ],
    });
    // one rewrite per index: the excluded one was on the disk before the next was tried
    expect(recordOf(staleDir).lastRevision).toBe(2);
    // after lock and unlock the counter stands past the index it spent: line 0 is never issued
    stale.lock();
    await stale.unlock(PASSPHRASE);
    const next = await stale.receiveId("later", { extraForbidden: [keyIdByHand(seed, 2)] });
    expect(next.line).toBe(3);
    expect(sameBytes(utf8(next.keyId), utf8(keyIdByHand(seed, 3)))).toBe(true);
    // and after a restore: the excluded indices stay excluded, and the counter stays where it was
    const later = join(backups, "later.boxw");
    await stale.backupAgain(later);
    const restoredDir = temp();
    const restored = openStore(restoredDir);
    await restored.restoreFrom(later, PASSPHRASE);
    const after = await restored.receiveId();
    expect(after.line).toBe(4);
    expect((await openOnes(restoredDir)).lines.map((line) => [line.index, line.state])).toEqual([[0, "excluded"], [1, "issued"], [2, "excluded"], [3, "issued"], [4, "issued"]]);
    zero(seed);
  });

  test("what the caller forbids holds for the call it is given in: the wallet keeps what it spent, so a caller that knows more says so every time", async () => {
    const { dataDir, backup } = await wallet();
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    const taken = [keyIdByHand(seed, 0), keyIdByHand(seed, 2)];
    // index 2 is never reached while index 1 is free, so nothing about it is kept
    const told = openStore(temp());
    await told.restoreFrom(backup, PASSPHRASE);
    expect((await told.receiveId("a", { extraForbidden: taken })).line).toBe(1);
    expect(told.records().lines.map((line) => line.state)).toEqual(["excluded", "issued"]);
    // said again, index 2 is excluded; the line map and the Box records are what the wallet holds by itself
    expect((await told.receiveId("b", { extraForbidden: [taken[1]] })).line).toBe(3);
    expect(told.records().lines.map((line) => line.state)).toEqual(["excluded", "issued", "excluded", "issued"]);
    // not said again on a copy that never reached index 2: nothing in this wallet knows it is taken
    const untold = openStore(temp());
    await untold.restoreFrom(backup, PASSPHRASE);
    expect((await untold.receiveId("a", { extraForbidden: taken })).line).toBe(1);
    expect((await untold.receiveId("b")).line).toBe(2);
    zero(seed);
  });

  test("a key ID in the Box records the wallet mirrors excludes the index: one a history names, one a pending move names", async () => {
    const { store, dataDir } = await wallet();
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    const inHistory = keyIdByHand(seed, 0);
    const inPending = keyIdByHand(seed, 1);
    const arrived: WalletBoxRecord = {
      ...boxRecord(1),
      history: [{ action: "transfer", txid: fixtureHash("wallet-store-history-txid-1"), fromTxid: fixtureHash("wallet-store-history-from-1"), fromVout: 0, toKeyId: inHistory, at: NOW }],
    };
    const claimed: WalletBoxRecord = {
      ...boxRecord(2),
      pending: {
        action: "claim", planDigest: fixtureHash("wallet-store-plan-digest-2"), keyId: null, intentId: null, txid: fixtureHash("wallet-store-claim-txid-2"), bytes: 5000, feeSats: "300",
        targetKeyId: inPending, successor: { owner: inPending, phase: "PACKED", phaseCode: 0, sealNo: "0", gen: "1", contentRef: "00".repeat(32), price: "0", sellerHash: "00".repeat(20) },
        claimTxHex: "02000000", signedAt: NOW, exportedTo: null, exportedAt: null, broadcastAt: null,
      },
    };
    await store.update({ registry: [arrived, claimed].sort(byBox) });
    const issued = await store.receiveId();
    expect(issued.line).toBe(2);
    expect(sameBytes(utf8(issued.keyId), utf8(keyIdByHand(seed, 2)))).toBe(true);
    expect(store.records().lines.map((line) => line.state)).toEqual(["excluded", "excluded", "issued"]);
    zero(seed);
  });

  test("the key that signed a recorded move owned the Box before it: it is in the Box's history, and it excludes the index", async () => {
    const { store, dataDir } = await wallet();
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    const signer = keyIdByHand(seed, 0);
    const signed: WalletBoxRecord = {
      ...boxRecord(3),
      history: [{
        action: "seal", txid: fixtureHash("wallet-store-history-txid-3"), fromTxid: fixtureHash("wallet-store-history-from-3"), fromVout: 0,
        toKeyId: fixtureHash("wallet-store-history-target-3"), at: NOW, signingKey: signer,
      }],
    };
    await store.update({ registry: [signed] });
    const issued = await store.receiveId();
    expect(issued.line).toBe(1);
    expect(sameBytes(utf8(issued.keyId), utf8(keyIdByHand(seed, 1)))).toBe(true);
    expect(store.records().lines.map((line) => line.state)).toEqual(["excluded", "issued"]);
    zero(seed);
  });

  test("the caller's list is checked before anything is spent: a value that is not a key ID refuses the call", async () => {
    const { store } = await wallet();
    await refusal(store.receiveId("x", { extraForbidden: ["not a key id"] }), "ARGUMENT", /extraForbidden\[0\] is not a key ID/, "a forbidden list holding a value that is not a key ID");
    await refusal(store.receiveId("x", { extraForbidden: "00".repeat(32) } as unknown as { extraForbidden: string[] }), "ARGUMENT", /extraForbidden is a list of key IDs/, "a forbidden list that is not a list");
    await refusal(store.receiveId("x", { extraForbidden: [], other: 1 } as unknown as ReceiveIdOptions), "ARGUMENT", /name extraForbidden only, not other/, "an option nobody reads");
    await refusal(store.receiveId("x", [] as unknown as ReceiveIdOptions), "ARGUMENT", /an options object, or nothing/, "options that are not an object");
    expect(store.records()).toEqual({ nextLine: 0, lines: [], registry: [], ledger: [], archive: [] });
    expect((await store.receiveId()).line).toBe(0);
  });

  test("the loop is bounded: after 4,096 excluded line indices in a row nothing more is excluded, nothing is issued, and the refusal says so", async () => {
    const { dataDir, backups } = await wallet();
    const payload = await openOnes(dataDir);
    const seed = fromHex(payload.boxSeed);
    // a wallet whose line map ends in 4,093 excluded lines, sealed in one file. It is what a wallet that
    // excluded them one by one holds; making them one by one here would be 4,093 rewrites of a growing wallet
    const long: WalletPayload = {
      ...payload,
      lines: Array.from({ length: 4093 }, (_, index): WalletPayload["lines"][number] => ({ boxId: null, index, keyIds: [], label: "", receiveKeyId: keyIdByHand(seed, index), startGen: null, state: "excluded" })),
      nextLine: 4093,
      revision: payload.revision + 1,
    };
    const file = join(backups, "long-run.boxw");
    writeFileSync(file, await floorSeal(long, PASSPHRASE, randomBytes(FILE_ID_BYTES)));
    const dir = temp();
    const store = openStore(dir);
    await store.restoreFrom(file, PASSPHRASE);
    const start = store.records();
    expect([start.nextLine, start.lines.length, start.lines.at(-1)!.state]).toEqual([4093, 4093, "excluded"]);
    // the next three indices are excluded and written, as specification 5.2 says; the 4,097th in a row is not
    const taken = [4093, 4094, 4095, 4096].map((index) => keyIdByHand(seed, index));
    await refusal(
      store.receiveId("x", { extraForbidden: taken }),
      "PAYLOAD",
      /^No receive ID was issued: 4096 line indices in a row are excluded because their receive keys are already in a Box history, and this wallet excludes no more in a row\. The excluded indices stay recorded in the wallet\.$/,
      "a run of excluded lines at its limit",
    );
    const after = store.records();
    expect([after.nextLine, after.lines.length]).toEqual([4096, 4096]);
    expect(after.lines.every((line) => line.state === "excluded")).toBe(true);
    expect(after.lines.slice(4093).map((line) => line.receiveKeyId)).toEqual(taken.slice(0, 3));
    expect(publicView(await openOnes(dir))).toMatchObject({ nextLine: 4096, revision: payload.revision + 4 });
    // said again: refused at once, and nothing is written
    const before = deviceBytes(dir);
    await refusal(store.receiveId("x", { extraForbidden: taken }), "PAYLOAD", /^No receive ID was issued: 4096 line indices in a row/, "the same run again");
    expect(sameBytes(deviceBytes(dir), before)).toBe(true);
    // an index that is free ends the run and is issued; a new run starts after it
    const issued = await store.receiveId("free", { extraForbidden: [keyIdByHand(seed, 4097)] });
    expect([issued.line, store.records().lines.length]).toEqual([4096, 4097]);
    expect(store.records().lines.at(-1)).toMatchObject({ index: 4096, label: "free", state: "issued" });
    const next = await store.receiveId("after", { extraForbidden: [keyIdByHand(seed, 4097)] });
    expect(next.line).toBe(4098);
    expect(store.records().lines.slice(-2).map((line) => [line.index, line.state])).toEqual([[4097, "excluded"], [4098, "issued"]]);
    zero(seed);
  }, 120_000);
});

// ---- bindLine ---------------------------------------------------------------------------------------------------

describe("bindLine", () => {
  test("binds a line to the Box that arrived on it, at the generation it arrived at; the wallet is written, and a restored copy holds it", async () => {
    const { store, dataDir, backups } = await wallet();
    const first = await store.receiveId("first");
    const second = await store.receiveId("second");
    const box = boxRecord(7).boxId;
    store.bindLine(second.line, box, 4);
    expect(store.records().lines).toEqual([
      { boxId: null, index: 0, keyIds: [], label: "first", receiveKeyId: first.keyId, startGen: null, state: "issued" },
      { boxId: box, index: 1, keyIds: [], label: "second", receiveKeyId: second.keyId, startGen: 4, state: "bound" },
    ]);
    expect(publicView(await openOnes(dataDir))).toMatchObject({ revision: 3 });
    // said again for the same Box at the same generation: nothing changes, not even the file
    const before = deviceBytes(dataDir);
    store.bindLine(second.line, box, 4);
    expect(sameBytes(deviceBytes(dataDir), before)).toBe(true);
    // a backup taken after it, restored elsewhere, holds the binding
    const backup = join(backups, "bound.boxw");
    await store.backupAgain(backup);
    store.lock();
    const copy = openStore(temp());
    await copy.restoreFrom(backup, PASSPHRASE);
    expect(copy.records().lines[1]).toEqual({ boxId: box, index: 1, keyIds: [], label: "second", receiveKeyId: second.keyId, startGen: 4, state: "bound" });
  });

  test("a line this copy excluded, because another copy of the wallet issued it, is bound like any other when its Box arrives", async () => {
    const { dataDir, backup } = await wallet();
    const seed = fromHex((await openOnes(dataDir)).boxSeed);
    const stale = openStore(temp());
    await stale.restoreFrom(backup, PASSPHRASE);
    const issued = await stale.receiveId("fresh", { extraForbidden: [keyIdByHand(seed, 0)] });
    expect(issued.line).toBe(1);
    // the Box the other copy received on line 0 is located here too: line 0 is its line
    stale.bindLine(0, boxRecord(8).boxId, 0);
    expect(stale.records().lines[0]).toEqual({ boxId: boxRecord(8).boxId, index: 0, keyIds: [], label: "", receiveKeyId: keyIdByHand(seed, 0), startGen: 0, state: "bound" });
    zero(seed);
  });

  test("refuses what it must and writes nothing", async () => {
    const { store, dataDir } = await wallet();
    const first = await store.receiveId("first");
    const second = await store.receiveId("second");
    const mine = boxRecord(1).boxId;
    const theirs = boxRecord(2).boxId;
    store.bindLine(first.line, mine, 0);
    const before = deviceBytes(dataDir);
    const unchanged = (): void => expect(sameBytes(deviceBytes(dataDir), before)).toBe(true);
    refusalNow(() => store.bindLine(9, mine, 0), "ARGUMENT", /line 9 was never issued/, "a line that was never issued");
    refusalNow(() => store.bindLine(first.line, theirs, 0), "ARGUMENT", /bound to another Box already/, "a line that is another Box's");
    refusalNow(() => store.bindLine(first.line, mine, 1), "ARGUMENT", /bound to this Box at generation 0 already, not at 1/, "the same Box at another generation");
    refusalNow(() => store.bindLine(second.line, "not a box", 0), "ARGUMENT", /a Box id is 32 bytes of lowercase hex/, "a Box id that is not one");
    refusalNow(() => store.bindLine(second.line, mine, -1), "ARGUMENT", /must be a non-negative integer/, "a negative generation");
    refusalNow(() => store.bindLine(second.line, mine, 1.5), "ARGUMENT", /must be a non-negative integer/, "a generation that is not an integer");
    refusalNow(() => store.bindLine(-1, mine, 0), "ARGUMENT", /must be a uint32 integer/, "a negative line index");
    refusalNow(() => store.bindLine(0x1_0000_0000, mine, 0), "ARGUMENT", /must be a uint32 integer/, "a line index past uint32");
    unchanged();
    expect(store.records().lines.map((line) => line.state)).toEqual(["bound", "issued"]);
    store.lock();
    refusalNow(() => store.bindLine(second.line, mine, 0), "LOCKED", /locked/, "a line while the wallet is locked");
    unchanged();
  });
});

// ---- update and backupAgain --------------------------------------------------------------------------------------

describe("update and backupAgain", () => {
  test("an update raises the revision and changes the file; backupAgain brings the backup level", async () => {
    const { store, dataDir, backups } = await wallet();
    const device = deviceBytes(dataDir);
    const before = toHex(device);
    const fileId = readWalletContainerInfo(device).fileId;
    const registry = [boxRecord(1)];
    await store.update({ registry });
    const after = deviceBytes(dataDir);
    expect(toHex(after) === before).toBe(false);
    expect(readWalletContainerInfo(after).fileId).toBe(fileId);
    // the same wrap as the file it replaces, so it opens with the owner's password like any file of this wallet
    expect(sameBytes(wrapOf(after), wrapOf(device))).toBe(true);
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
    expect(sameBytes(wrapOf(freshBytes), wrapOf(deviceBytes(dataDir)))).toBe(true);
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

  test("a change and a backup derive no key: the password's bytes are never made after the opening", async () => {
    const { store, dataDir, backups } = await wallet();
    const watched = watchZeroing();
    try {
      await store.receiveId();
      await store.update({ registry: [boxRecord(1)] });
      await store.backupAgain(join(backups, "no-derivation.boxw"));
      // an opening with a password makes the password's bytes and zeroes them; none of the three did
      expect(watched.lengths).not.toContain(PASSWORD_BYTES);
      watched.lengths.length = 0;
      await openWalletContainer(deviceBytes(dataDir), PASSPHRASE);
      expect(watched.lengths).toContain(PASSWORD_BYTES);
    } finally {
      watched.stop();
    }
  });

  test("a change is on disk before any other code runs: there is no moment where it is half written", async () => {
    const { store, dataDir } = await wallet();
    let seen: unknown = null;
    const pending = store.update({ registry: [boxRecord(1)] });
    queueMicrotask(() => {
      // runs after the change, which never yields between its checks and its writes
      seen = recordOf(dataDir).lastRevision;
      store.lock();
    });
    await pending;
    expect(seen).toBe(1);
    expect((await openOnes(dataDir)).revision).toBe(1);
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

  test("a lock that arrives before a queued change runs leaves the wallet untouched", async () => {
    const { store, dataDir } = await wallet();
    const before = toHex(deviceBytes(dataDir));
    const never = join(temp(), "never.boxw");
    const queued: [Promise<unknown>, string][] = [
      [store.update({ registry: [boxRecord(1)] }), "an update"],
      [store.receiveId(), "a receive ID"],
      [store.backupAgain(never), "a backup"],
    ];
    store.lock();
    for (const [pending, what] of queued) await refusal(pending, "LOCKED", /locked/, `${what} queued before a lock`);
    expect(toHex(deviceBytes(dataDir))).toBe(before);
    expect(recordOf(dataDir).lastRevision).toBe(0);
    expect(existsSync(never)).toBe(false);
  });

  test("the record a change writes carries the idle lock as it is set at that moment", async () => {
    const { store, dataDir } = await wallet();
    store.setLockAfterMinutes(60);
    await store.update({ registry: [boxRecord(1)] });
    expect(recordOf(dataDir)).toMatchObject({ lockAfterMinutes: 60, lastRevision: 1 });
    expect(store.status().lockAfterMinutes).toBe(60);
  });

  test("when the public record cannot be written after a change, the call throws RECORD_BEHIND: the wallet is saved and the note file is behind", async () => {
    const { store, dataDir, backups } = await wallet();
    rmSync(join(dataDir, RECORD));
    mkdirSync(join(dataDir, RECORD));
    await refusal(store.update({ registry: [boxRecord(1)] }), "RECORD_BEHIND", /The wallet is saved.*note file is behind.*public record .* could not be written/s, "an update whose record cannot be written");
    // the wallet file is the record: the change is on disk and opens
    expect((await openOnes(dataDir)).revision).toBe(1);
    expect(store.status().backup?.changesBehind).toBe(1);
    // a receive ID is written too: its ID is not handed out, and the line is spent
    await refusal(store.receiveId(), "RECORD_BEHIND", /note file is behind/, "a receive ID whose record cannot be written");
    expect(publicView(await openOnes(dataDir))).toMatchObject({ revision: 2, nextLine: 1, lines: [{ index: 0, state: "issued" }] });
    // a backup is saved and proven all the same; only the record that names it is missing
    const saved = join(backups, "saved-but-unrecorded.boxw");
    await refusal(store.backupAgain(saved), "RECORD_BEHIND", /The backup is saved at .*note file is behind/s, "a backup whose record cannot be written");
    expect((await openWalletContainer(new Uint8Array(readFileSync(saved)), PASSPHRASE)).revision).toBe(2);
    // the next change that can write the record puts it level with the wallet file
    rmdirSync(join(dataDir, RECORD));
    await store.update({ registry: [boxRecord(2)] });
    expect(recordOf(dataDir)).toMatchObject({ lastRevision: 3, backupRevision: 0 });
    expect(store.status().backup?.changesBehind).toBe(3);
  });

  test("a change whose wallet file cannot be written is IO, and nothing of it is kept", async () => {
    const { store, dataDir } = await wallet();
    const good = deviceBytes(dataDir);
    const recordBefore = readFileSync(join(dataDir, RECORD), "utf8");
    const devicePath = join(dataDir, DEVICE);
    unlinkSync(devicePath);
    mkdirSync(devicePath);
    await refusal(store.update({ registry: [boxRecord(1)] }), "IO", /wallet file .* could not be written\. Nothing was changed/, "an update over a wallet file that cannot be written");
    expect(readFileSync(join(dataDir, RECORD), "utf8")).toBe(recordBefore);
    expect(store.status().backup?.changesBehind).toBe(0);
    rmdirSync(devicePath);
    writeFileSync(devicePath, good);
    await store.update({ registry: [boxRecord(1)] });
    expect((await openOnes(dataDir)).revision).toBe(1);
  });
});

// ---- what backupAgain may replace -------------------------------------------------------------------------------

describe("a backup replaces only this wallet's own backup, and only with a file that has been proven", () => {
  const FIRST = "dogfood-wallet-backup-20261209.boxw";
  /** Damages the file the store has just written and is about to prove. */
  const damage = (path: string): void => {
    const bytes = new Uint8Array(readFileSync(path));
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(path, bytes);
  };

  test("a second backup over the previous one succeeds: the new file opens with the password and nothing temporary is left", async () => {
    const { store, dataDir, backups, backup } = await wallet();
    await store.receiveId("before the second backup");
    await store.update({ registry: [boxRecord(1)] });
    const old = new Uint8Array(readFileSync(backup));
    expect(await store.backupAgain(backup)).toEqual({ savedAt: NOW, path: resolve(backup), changesBehind: 0 });
    const now = new Uint8Array(readFileSync(backup));
    expect(sameBytes(now, old)).toBe(false);
    const opened = await openWalletContainer(now, PASSPHRASE);
    expect(publicView(opened)).toMatchObject({ revision: 2, nextLine: 1 });
    expect(readWalletContainerInfo(now).fileId).toBe(readWalletContainerInfo(old).fileId);
    expect(sameBytes(wrapOf(now), wrapOf(old))).toBe(true);
    expect(recordOf(dataDir)).toEqual({ version: 1, backupPath: resolve(backup), backupRevision: 2, backupSavedAt: NOW, lockAfterMinutes: 15, lastRevision: 2 });
    // the folder holds that one backup and nothing else: no temporary file was left beside it
    expect(readdirSync(backups)).toEqual([FIRST]);
    // relative paths and the wallet's own two files are refused as before
    await refusal(store.backupAgain("relative.boxw"), "ARGUMENT", /absolute path/, "a relative path");
    await refusal(store.backupAgain(join(dataDir, DEVICE)), "ARGUMENT", /must not be one of this wallet's own files/, "the device copy's own path");
    await refusal(store.backupAgain(join(dataDir, RECORD)), "ARGUMENT", /must not be one of this wallet's own files/, "the public record's own path");
  });

  test("a copy of this wallet's backup under another name is replaced as well, and so is a damaged file at the path on record", async () => {
    const { store, backups, backup } = await wallet();
    const copy = join(backups, "a copy of the first backup.boxw");
    writeFileSync(copy, readFileSync(backup));
    await store.receiveId();
    await store.backupAgain(copy);
    expect((await openWalletContainer(new Uint8Array(readFileSync(copy)), PASSPHRASE)).revision).toBe(1);
    // the path this device recorded is its own, whatever has become of the file there
    await store.backupAgain(backup);
    writeFileSync(backup, utf8("damaged beyond recognition: not one byte of the magic is left here"));
    await store.backupAgain(backup);
    expect((await openWalletContainer(new Uint8Array(readFileSync(backup)), PASSPHRASE)).revision).toBe(1);
    expect(readdirSync(backups).sort()).toEqual([FIRST, "a copy of the first backup.boxw"].sort());
  });

  test("a corrupted write leaves the previous backup byte-identical and throws BACKUP_NOT_SAVED", async () => {
    let corrupt = false;
    const { store, dataDir, backups, backup } = await wallet({ afterBackupWritten: (path) => void (corrupt ? damage(path) : undefined) });
    await store.receiveId();
    const before = new Uint8Array(readFileSync(backup));
    const recordBefore = readFileSync(join(dataDir, RECORD), "utf8");
    corrupt = true;
    await refusal(store.backupAgain(backup), "BACKUP_NOT_SAVED", /The backup was not saved: .*did not read back as it was written.*The previous backup was not touched/s, "a corrupted write");
    expect(sameBytes(new Uint8Array(readFileSync(backup)), before)).toBe(true);
    expect(readFileSync(join(dataDir, RECORD), "utf8")).toBe(recordBefore);
    // the temporary file is gone, and the wallet on this computer is untouched
    expect(readdirSync(backups)).toEqual([FIRST]);
    expect(store.status().backup?.changesBehind).toBe(1);
    expect((await openOnes(dataDir)).nextLine).toBe(1);
    // the next attempt is an ordinary one
    corrupt = false;
    await store.backupAgain(backup);
    expect((await openWalletContainer(new Uint8Array(readFileSync(backup)), PASSPHRASE)).revision).toBe(1);
    expect(readdirSync(backups)).toEqual([FIRST]);
  });

  test("a folder that cannot be written is BACKUP_NOT_SAVED too, and nothing changes elsewhere", async () => {
    const { store, backups, backup } = await wallet();
    const before = new Uint8Array(readFileSync(backup));
    const blocker = join(backups, "not-a-folder");
    writeFileSync(blocker, "a file where a folder should be");
    await refusal(store.backupAgain(join(blocker, "wallet.boxw")), "BACKUP_NOT_SAVED", /The backup was not saved: .*The previous backup was not touched/s, "a backup path under a file");
    expect(sameBytes(new Uint8Array(readFileSync(backup)), before)).toBe(true);
    expect(readdirSync(backups).sort()).toEqual([FIRST, "not-a-folder"].sort());
  });

  test("a file that is not this wallet's is refused before anything is written, and left exactly as it is", async () => {
    const { store, backups } = await wallet();
    const notes = join(backups, "notes.txt");
    writeFileSync(notes, "the owner's notes, not a backup");
    await refusal(store.backupAgain(notes), "ARGUMENT", /another file is already at .* replaces only a backup of this wallet/, "a file that is no backup");
    expect(readFileSync(notes, "utf8")).toBe("the owner's notes, not a backup");
    // another wallet's backup carries another file identifier: it is never read as this wallet's
    const { backup: foreign } = await wallet();
    const foreignBytes = new Uint8Array(readFileSync(foreign));
    await refusal(store.backupAgain(foreign), "ARGUMENT", /another file is already at .* replaces only a backup of this wallet/, "another wallet's backup");
    expect(sameBytes(new Uint8Array(readFileSync(foreign)), foreignBytes)).toBe(true);
    // a file that starts like a wallet backup but is too short to carry an identifier
    const stump = join(backups, "stump.boxw");
    writeFileSync(stump, utf8("DOGFOODW"));
    await refusal(store.backupAgain(stump), "ARGUMENT", /another file is already at/, "a file too short to be a backup");
    expect(readFileSync(stump, "utf8")).toBe("DOGFOODW");
    expect(readdirSync(backups).sort()).toEqual([FIRST, "notes.txt", "stump.boxw"].sort());
    // and of course a backup may still be written to a free name
    await store.backupAgain(join(backups, "free.boxw"));
    expect(readdirSync(backups).sort()).toEqual([FIRST, "free.boxw", "notes.txt", "stump.boxw"].sort());
  });

  test("a backup of this wallet that is AHEAD of the wallet on this computer is not replaced", async () => {
    const { store, backups, backup } = await wallet();
    for (let i = 0; i < 3; i++) await store.receiveId();
    const newer = join(backups, "newer.boxw");
    await store.backupAgain(newer);
    const newerBytes = new Uint8Array(readFileSync(newer));
    store.close();
    // a new computer restores the OLDER backup, then is asked to save over the newer one
    const other = openStore(temp());
    await other.restoreFrom(backup, PASSPHRASE);
    await refusal(other.backupAgain(newer), "ARGUMENT", /is 3 changes ahead of the wallet on this computer.*It is not replaced\. Restore from it/s, "a backup that is ahead");
    expect(sameBytes(new Uint8Array(readFileSync(newer)), newerBytes)).toBe(true);
    expect(readdirSync(backups).sort()).toEqual([FIRST, "newer.boxw"].sort());
    // a wallet that is level with that backup may replace it
    for (let i = 0; i < 3; i++) await other.receiveId();
    await other.backupAgain(newer);
    expect((await openWalletContainer(new Uint8Array(readFileSync(newer)), PASSPHRASE)).revision).toBe(3);
  });

  test("setup keeps refusing a path that is already taken", async () => {
    const dataDir = temp();
    const store = openStore(dataDir);
    const taken = join(temp(), "taken.boxw");
    writeFileSync(taken, "an older backup, whoever made it");
    await refusal(store.create(PASSPHRASE, taken), "ARGUMENT", /a file is already at .*never replaces/, "an occupied backup path at setup");
    expect(readFileSync(taken, "utf8")).toBe("an older backup, whoever made it");
    expect(readdirSync(dataDir)).toEqual([]);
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
    // the device copy is a new seal under the backup's own wrap: other bytes, because the payload nonce is new,
    // and the same wrap, so the file opens with the owner's password like the backup does
    expect(sameBytes(device2, backupBytes)).toBe(false);
    expect(sameBytes(wrapOf(device2), wrapOf(backupBytes))).toBe(true);
    const reopened = await openWalletContainer(device2, PASSPHRASE);
    expect(publicView(reopened)).toEqual(publicView(handed));
    expect(reopened.bsv.address).toBe(address);
    expect(sameBytes(fromHex(reopened.boxSeed), seed)).toBe(true);
    expect(reopened.lines).toEqual([
      { boxId: null, index: 0, keyIds: [], label: "kept label", receiveKeyId: keyIdByHand(seed, 0), startGen: null, state: "issued" },
      { boxId: null, index: 1, keyIds: [], label: "", receiveKeyId: keyIdByHand(seed, 1), startGen: null, state: "issued" },
    ]);
    expect(publicView(reopened)).toMatchObject({ nextLine: 2, revision: 3, registry: [boxRecord(3)] });
    expect(store2.status()).toEqual({ exists: true, unlocked: true, address, backup: { savedAt: NOW, path: resolve(backup), changesBehind: 0 }, lockAfterMinutes: 15, publicRecordExists: true });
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

  test("the device copy a restore writes is proven before the wallet is adopted: one that does not prove out leaves no wallet", async () => {
    const { backup } = await wallet();
    const dataDir = temp();
    const store = openStore(dataDir, {
      afterDeviceWritten: (path) => {
        const bytes = new Uint8Array(readFileSync(path));
        bytes[bytes.length - 1] ^= 1;
        writeFileSync(path, bytes);
      },
    });
    await refusal(store.restoreFrom(backup, PASSPHRASE), "PROOF_FAILED", /The backup did not restore: .*did not read back as it was written.*No wallet was kept on this computer/s, "a device copy changed after it was written");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(store.status().exists).toBe(false);
    refusalNow(() => store.withSeed(() => 1), "LOCKED", /locked/, "the seed after a failed proof");
    // the same directory takes the wallet on the next attempt
    expect((await openStore(dataDir).restoreFrom(backup, PASSPHRASE)).revision).toBe(0);
    expect(readdirSync(dataDir).sort()).toEqual([DEVICE, RECORD].sort());
  });

  test("a lock that arrives while the device copy is being proven keeps no wallet", async () => {
    const { backup } = await wallet();
    const dataDir = temp();
    const store = openStore(dataDir, { afterDeviceWritten: () => store.lock() });
    await refusal(store.restoreFrom(backup, PASSPHRASE), "LOCKED", /locked while/, "a lock during the proof of the device copy");
    expect(readdirSync(dataDir)).toEqual([]);
    expect(store.status()).toMatchObject({ exists: false, unlocked: false });
    // a record that was there before the restore is not the restore's to remove: here the record of a
    // wallet whose file was taken away
    const { store: earlier, dataDir: orphan } = await wallet();
    earlier.close();
    unlinkSync(join(orphan, DEVICE));
    const recordBefore = readFileSync(join(orphan, RECORD), "utf8");
    const kept = openStore(orphan, { afterDeviceWritten: () => kept.lock() });
    await refusal(kept.restoreFrom(backup, PASSPHRASE), "LOCKED", /locked while/, "a lock during the proof, with a record present");
    expect(readFileSync(join(orphan, RECORD), "utf8")).toBe(recordBefore);
    expect(existsSync(join(orphan, DEVICE))).toBe(false);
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
    // the data key is a secret too: what every file of this wallet is sealed under
    const session = await openWalletContainerSession(deviceBytes(dataDir), PASSPHRASE);
    secrets.raw.push({ name: "data key", bytes: new Uint8Array(session.dataKey) });
    secrets.text.push({ name: "data key as lower-case hex", text: toHex(session.dataKey) });
    zero(session.dataKey);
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

// ---- erase -------------------------------------------------------------------------------------------------------

describe("erase", () => {
  test("is refused while locked, and then touches nothing", async () => {
    const { store, dataDir, backup } = await wallet();
    store.lock();
    refusalNow(() => store.erase(), "LOCKED", /locked/, "erase while locked");
    expect(existsSync(join(dataDir, DEVICE))).toBe(true);
    expect(existsSync(join(dataDir, RECORD))).toBe(true);
    expect(existsSync(backup)).toBe(true);
    // there is no wallet to erase on an empty data directory either
    refusalNow(() => openStore(temp()).erase(), "LOCKED", /locked/, "erase without a wallet");
  });

  test("a clean erase leaves no wallet on this computer, tells the listener once, and leaves every backup exactly as it was", async () => {
    const { store, dataDir, backups, backup } = await wallet();
    await store.receiveId("issued before the erase");
    const later = join(backups, "later.boxw");
    await store.backupAgain(later);
    // a backup inside the data directory, under a name of its own, is a backup like any other
    const inside = join(dataDir, "copies", "inside.boxw");
    await store.backupAgain(inside);
    const kept: [string, Uint8Array, number][] = [
      [backup, new Uint8Array(readFileSync(backup)), 0],
      [later, new Uint8Array(readFileSync(later)), 1],
      [inside, new Uint8Array(readFileSync(inside)), 1],
    ];
    let told = 0;
    store.setLockListener(() => {
      told++;
    });
    expect(store.erase()).toEqual([]);
    expect(told).toBe(1);
    expect(store.status()).toEqual({ exists: false, unlocked: false, address: null, backup: null, lockAfterMinutes: 15, publicRecordExists: false });
    expect(existsSync(join(dataDir, DEVICE))).toBe(false);
    expect(existsSync(join(dataDir, RECORD))).toBe(false);
    expect(readdirSync(dataDir)).toEqual(["copies"]);
    // no wallet is left: not to unlock, not to use
    await refusal(store.unlock(PASSPHRASE), "WALLET_NONE", /no wallet on this computer/i, "unlock after an erase");
    refusalNow(() => store.withSeed(() => 1), "LOCKED", /locked/, "the seed after an erase");
    refusalNow(() => store.erase(), "LOCKED", /locked/, "a second erase");
    // every backup elsewhere is as it was, and still opens
    for (const [path, bytes, revision] of kept) {
      expect(sameBytes(new Uint8Array(readFileSync(path)), bytes)).toBe(true);
      expect((await openWalletContainer(bytes, PASSPHRASE)).revision).toBe(revision);
    }
    // the same directory takes a new wallet
    const fresh = await store.create(PASSPHRASE, join(temp(), "after-the-erase.boxw"));
    expect(fresh.unlocked).toBe(true);
    expect(recordOf(dataDir).lastRevision).toBe(0);
    expect(readdirSync(dataDir).sort()).toEqual(["copies", DEVICE, RECORD].sort());
  });

  test("a file that cannot be removed is named in an IO refusal, and the wallet is not called gone", async () => {
    const { store, dataDir } = await wallet();
    // a full directory where the wallet file was: its name cannot be unlinked
    const devicePath = join(dataDir, DEVICE);
    unlinkSync(devicePath);
    mkdirSync(join(devicePath, "held"), { recursive: true });
    const error = refusalNow(() => store.erase(), "IO", /could not be fully removed from this computer.*still there: .*wallet\.boxw/s, "an erase over a name it cannot remove");
    // the public record could be removed, and was: it names no wallet that is there
    expect(error.message.includes(RECORD)).toBe(false);
    expect(existsSync(join(dataDir, RECORD))).toBe(false);
    expect(store.status()).toMatchObject({ exists: true, unlocked: false, backup: null });
    // once the name is free the wallet is gone from this computer
    rmSync(devicePath, { recursive: true, force: true });
    expect(store.status().exists).toBe(false);
  });

  test("a backup can never be one of the two files an erase removes", async () => {
    const { store, dataDir } = await wallet();
    for (const own of [DEVICE, RECORD]) {
      await refusal(store.backupAgain(join(dataDir, own)), "ARGUMENT", /must not be one of this wallet's own files/, `a backup at the ${own} path`);
    }
    expect(readdirSync(dataDir).sort()).toEqual([DEVICE, RECORD].sort());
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
    expect(store.status()).toEqual({ exists: false, unlocked: false, address: null, backup: null, lockAfterMinutes: 15, publicRecordExists: false });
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

// ---- what the service reads -------------------------------------------------------------------------------------

describe("what the service reads from the store", () => {
  test("status says whether the public record exists: none before setup and after an erase, one after setup, a lock and a restore", async () => {
    const dataDir = temp();
    const store = openStore(dataDir);
    expect(store.status().publicRecordExists).toBe(false);
    const backup = join(temp(), "w.boxw");
    expect((await store.create(PASSPHRASE, backup)).publicRecordExists).toBe(true);
    store.lock();
    expect(store.status().publicRecordExists).toBe(true);
    // the record removed behind the wallet file's back: a store opened after that says there is none
    unlinkSync(join(dataDir, RECORD));
    expect(store.status().publicRecordExists).toBe(true);
    const reopened = openStore(dataDir);
    expect(reopened.status().publicRecordExists).toBe(false);
    expect((await reopened.unlock(PASSPHRASE)).publicRecordExists).toBe(false);
    reopened.erase();
    expect(reopened.status().publicRecordExists).toBe(false);
    // a restored wallet has its record
    const other = temp();
    const restored = openStore(other);
    await restored.restoreFrom(backup, PASSPHRASE);
    expect(restored.status().publicRecordExists).toBe(true);
  });

  test("records hands out the key counter, the line map and the mirrored lists, as copies, only while unlocked", async () => {
    const { store, dataDir } = await wallet();
    store.lock();
    refusalNow(() => store.records(), "LOCKED", /locked/, "records while locked");
    await store.unlock(PASSPHRASE);
    expect(store.records()).toEqual({ nextLine: 0, lines: [], registry: [], ledger: [], archive: [] });
    const id = await store.receiveId("first");
    const move = signedMove(1);
    await store.update({ registry: [boxRecord(1)], ledger: [move.ledger], archive: [move.archive] });
    const records = store.records();
    const expected: WalletRecords = {
      nextLine: 1,
      lines: [{ boxId: null, index: 0, keyIds: [], label: "first", receiveKeyId: id.keyId, startGen: null, state: "issued" }],
      registry: [boxRecord(1)],
      ledger: [move.ledger],
      archive: [move.archive],
    };
    expect(records).toEqual(expected);
    // nothing secret is among them
    const opened = await openOnes(dataDir);
    const shown = JSON.stringify(records);
    expect(shown.includes(opened.boxSeed)).toBe(false);
    expect(shown.includes(opened.bsv.wif)).toBe(false);
    expect(shown.includes(toHex(fromHex(opened.boxSeed)))).toBe(false);
    // copies: what the caller does with them does not reach the wallet
    records.lines.push({ boxId: null, index: 9, keyIds: [], label: "changed", receiveKeyId: "00".repeat(32), startGen: null, state: "issued" });
    records.registry.length = 0;
    records.ledger.length = 0;
    records.archive[0]!.tx = "00";
    records.nextLine = 99;
    expect(store.records()).toEqual(expected);
    expect((await openOnes(dataDir)).ledger).toEqual([move.ledger]);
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
