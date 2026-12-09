import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { PrivateKey } from "@bsv/sdk";
import { equalBytes, fromHex, isHex32, randomBytes, toHex, zero } from "../../../src/boxsv/core/bytes";
import { deriveKeyId } from "../../../src/boxsv/core/derive";
import type { LedgerRecord } from "../../../src/boxsv/core/ledger";
import {
  WalletContainerError,
  atomicWrite,
  openWalletContainer,
  readWalletContainerInfo,
  sealWalletContainer,
  validateWalletPayload,
  walletPayloadBytes,
  type ArchiveEntry,
  type LineRecord,
  type WalletBoxRecord,
  type WalletContainerErrorCode,
  type WalletContainerInfo,
  type WalletPayload,
} from "../../../src/boxsv/core/wallet-container";

// The wallet store (owner decision D20; design/issue42/derived-keys-spec.md sections 4, 5 and 7; the
// desktop integration plan, section 1). It owns the ONE encrypted wallet file on this device, the
// unlocked session and the key counter.
//
// Two files under the wallet's data directory:
//   wallet.boxw         the device copy: the `.boxw` container of wallet-container.ts. The only
//                       durable home of the box seed, the ordinary BSV key, the key counter, the
//                       line map, the key ledger, the Box registry and the signed bytes of every
//                       owner move. Sealed under the owner's password.
//   wallet-store.json   a PUBLIC record, no secret in it: where the last backup was saved and at
//                       which revision, the idle lock the owner chose, and the revision of the last
//                       container this device wrote.
//
// One wallet has ONE 16-byte file identifier for its whole life: the device copy and every backup
// file carry it, so a file can be told from another wallet's without a password.
//
// What the store promises:
//   - a wallet is set up only when its backup has been PROVEN: the file is read back from disk and
//     opened with the password. Any failure leaves no wallet behind;
//   - nothing is returned before it is on disk: a receive ID, a ledger record or a Box record is
//     written into the device copy first, and a write that fails leaves the old file complete;
//   - the device copy is never swapped for an older one without a refusal (STALE_CONTAINER);
//   - at lock the seed and the key are zeroed and the opened records are dropped;
//   - no secret is ever written in the clear, logged, or shown by JSON.stringify or inspect.
//
// NOT BUILT HERE, because no decision covers it: the check of specification section 5.3 (a receive ID
// never equals a key ID already in a Box history). receiveId issues K(nextLine, 0) and compares
// nothing; the Box records' current owners and the chain reader belong to the service.
//
// This module is ELECTRON-FREE: it imports node: builtins, @bsv/sdk and the core modules only.
// Nothing here signs, broadcasts or touches a network.

export const WALLET_FILE_NAME = "wallet.boxw";
export const WALLET_MARKER_NAME = "wallet-store.json";
export const WALLET_MARKER_VERSION = 1;
/** The idle lock: 15 minutes by default; 60 is the only other value. */
export const LOCK_MINUTES = [15, 60] as const;
export type LockMinutes = (typeof LOCK_MINUTES)[number];
export const DEFAULT_LOCK_MINUTES: LockMinutes = 15;
/** The idle interval a lock-after setting stands for: 15 minutes, or an hour. */
export const idleLockMs = (minutes: LockMinutes): number => minutes * MINUTE_MS;
/** The password rule at setup: at least this many characters, or at least this many words. */
export const PASSWORD_MIN_CHARACTERS = 12;
export const PASSWORD_MIN_WORDS = 6;
export const FILE_ID_BYTES = 16;
export const SEED_BYTES = 32;
export const BSV_KEY_BYTES = 32;
/** A wallet file longer than this is not one of this wallet's files. It is refused before it is read into memory. */
export const MAX_WALLET_FILE_BYTES = 512 * 2 ** 20;
const UINT32_MAX = 0xffff_ffff;
const MINUTE_MS = 60_000;
const UPDATE_LISTS: readonly string[] = ["registry", "ledger", "archive"];
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

export type WalletStoreErrorCode =
  /** The caller's arguments are wrong: a relative path, an empty password, an update that names what it may not replace. */
  | "ARGUMENT"
  /** A wallet already exists on this device where none was expected. */
  | "WALLET_EXISTS"
  /** No wallet exists on this device where one is required. */
  | "WALLET_NONE"
  /** The wallet is locked, or it was locked while the call was running. */
  | "LOCKED"
  /** At unlock: the password is wrong or the wallet file on this computer is damaged (one refusal, by decision). */
  | "WRONG_PASSWORD"
  /** At setup: fewer than 12 characters and fewer than 6 words. */
  | "PASSWORD_TOO_SHORT"
  /** At setup: the backup written to the owner's path did not open as this wallet. No wallet was kept. */
  | "PROOF_FAILED"
  /** At unlock: the wallet file on this computer is older than what this computer last wrote. */
  | "STALE_CONTAINER"
  /** A file in the sealed two-of-three share form: that form is not built in this version. */
  | "SHARE_FORM_NOT_BUILT"
  /** A file could not be read or written. */
  | "IO"
  /** A file, a record, or the public record file is not a valid wallet. */
  | "PAYLOAD";

export class WalletStoreError extends Error {
  readonly code: WalletStoreErrorCode;
  constructor(code: WalletStoreErrorCode, message: string) {
    super(message);
    this.name = "WalletStoreError";
    this.code = code;
  }
}

function refuse(code: WalletStoreErrorCode, message: string): never {
  throw new WalletStoreError(code, message);
}

/** An operating-system failure, with its error code: a path, never a secret. */
function io(error: unknown, what: string): WalletStoreError {
  const code = (error as { code?: unknown } | null)?.code;
  return new WalletStoreError("IO", `${what}${typeof code === "string" ? ` (${code})` : ""}: ${detailOf(error)}`);
}

const detailOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const shown = (value: unknown): string => JSON.stringify(value) ?? "undefined";

// ---- How the container's refusals are named here -----------------------------------------------------------------
//
// The container throws WalletContainerError with a code of its own. It is mapped here and never
// leaves this module. Where the decisions are silent the mapping is this module's choice:
//
//   container code        at unlock (the device copy)      at restore (the owner's file)   at a seal
//   CONTAINER_ARGUMENT    ARGUMENT                          ARGUMENT                         ARGUMENT
//   CONTAINER_NOT_BACKUP  WRONG_PASSWORD                    PAYLOAD                          PAYLOAD
//   CONTAINER_VERSION     WRONG_PASSWORD                    PAYLOAD                          PAYLOAD
//   CONTAINER_FORMAT      WRONG_PASSWORD                    PAYLOAD                          PAYLOAD
//   CONTAINER_PASSWORD    WRONG_PASSWORD                    WRONG_PASSWORD                   PAYLOAD
//   CONTAINER_DAMAGED     WRONG_PASSWORD                    PAYLOAD                          PAYLOAD
//   CONTAINER_PAYLOAD     PAYLOAD                           PAYLOAD                          PAYLOAD
//
// At unlock the owner chose no file, so a wrong password and a damaged file are one refusal (decision
// E). At restore the owner picked the file, so it is judged as a file and only the wrap names the
// password. The share form is recognised from the public header and refused before any password is
// used. At setup the proof failed, whatever the container said: that is PROOF_FAILED.

type CodeMap = Record<WalletContainerErrorCode, WalletStoreErrorCode>;
type WordMap = Record<WalletContainerErrorCode, string>;

const UNLOCK_CODE: CodeMap = {
  CONTAINER_ARGUMENT: "ARGUMENT",
  CONTAINER_NOT_BACKUP: "WRONG_PASSWORD",
  CONTAINER_VERSION: "WRONG_PASSWORD",
  CONTAINER_FORMAT: "WRONG_PASSWORD",
  CONTAINER_PASSWORD: "WRONG_PASSWORD",
  CONTAINER_DAMAGED: "WRONG_PASSWORD",
  CONTAINER_PAYLOAD: "PAYLOAD",
};
const UNLOCK_WORDS: WordMap = {
  CONTAINER_ARGUMENT: "the password is missing",
  CONTAINER_NOT_BACKUP: "Wrong password, or the wallet file on this computer is damaged (it is not a wallet backup)",
  CONTAINER_VERSION: "Wrong password, or the wallet file on this computer is damaged (its format version is not read by this version)",
  CONTAINER_FORMAT: "Wrong password, or the wallet file on this computer is damaged (it is not shaped as a wallet backup)",
  CONTAINER_PASSWORD: "Wrong password, or the wallet file on this computer is damaged",
  CONTAINER_DAMAGED: "Wrong password, or the wallet file on this computer is damaged",
  CONTAINER_PAYLOAD: "the wallet file on this computer does not hold a valid wallet",
};
const RESTORE_CODE: CodeMap = {
  CONTAINER_ARGUMENT: "ARGUMENT",
  CONTAINER_NOT_BACKUP: "PAYLOAD",
  CONTAINER_VERSION: "PAYLOAD",
  CONTAINER_FORMAT: "PAYLOAD",
  CONTAINER_PASSWORD: "WRONG_PASSWORD",
  CONTAINER_DAMAGED: "PAYLOAD",
  CONTAINER_PAYLOAD: "PAYLOAD",
};
const RESTORE_WORDS: WordMap = {
  CONTAINER_ARGUMENT: "the password is missing",
  CONTAINER_NOT_BACKUP: "that file is not a wallet backup",
  CONTAINER_VERSION: "that file was written in a format this version does not read",
  CONTAINER_FORMAT: "that file is not shaped as a wallet backup",
  CONTAINER_PASSWORD: "that password did not open the file, or the file is damaged",
  CONTAINER_DAMAGED: "that file is damaged",
  CONTAINER_PAYLOAD: "that file does not hold a valid wallet",
};
const SEAL_CODE: CodeMap = {
  CONTAINER_ARGUMENT: "ARGUMENT",
  CONTAINER_NOT_BACKUP: "PAYLOAD",
  CONTAINER_VERSION: "PAYLOAD",
  CONTAINER_FORMAT: "PAYLOAD",
  CONTAINER_PASSWORD: "PAYLOAD",
  CONTAINER_DAMAGED: "PAYLOAD",
  CONTAINER_PAYLOAD: "PAYLOAD",
};
const SEAL_WORDS: WordMap = {
  CONTAINER_ARGUMENT: "the password is missing",
  CONTAINER_NOT_BACKUP: "the wallet file could not be sealed",
  CONTAINER_VERSION: "the wallet file could not be sealed",
  CONTAINER_FORMAT: "the wallet file could not be sealed",
  CONTAINER_PASSWORD: "the wallet file could not be sealed",
  CONTAINER_DAMAGED: "the wallet file could not be sealed",
  CONTAINER_PAYLOAD: "the wallet record is not valid",
};
const CONTAINER_PREFIX = /^wallet container: /;

/** The container's own sentence, without its module prefix. It never contains a secret. */
const containerDetail = (error: WalletContainerError): string => error.message.replace(CONTAINER_PREFIX, "");

/** A container refusal under the code and the words of where it happened. Anything else is a fault of this module and is left as it is. */
function fromContainer(error: unknown, codeOf: CodeMap, words: WordMap): WalletStoreError {
  if (!(error instanceof WalletContainerError)) throw error;
  return new WalletStoreError(codeOf[error.code], `${words[error.code]} (${containerDetail(error)})`);
}

// ---- Keys and records -------------------------------------------------------------------------------------------

/** 32 random bytes from the operating system, never all zero (the container refuses an all-zero seed). */
function freshSeed(): Uint8Array {
  for (;;) {
    const seed = randomBytes(SEED_BYTES);
    if (!seed.every((byte) => byte === 0)) return seed;
  }
}

/**
 * The wallet's ordinary BSV key from 32 random bytes: a compressed mainnet key, its WIF and its
 * address. The SDK keeps a key's value in a BigInt that cannot be wiped; the key object is used
 * here and dropped. The bytes and the word array this function made are zeroed before it returns.
 */
function makeBsvKey(): { address: string; wif: string } {
  for (;;) {
    const bytes = randomBytes(BSV_KEY_BYTES);
    if (bytes.every((byte) => byte === 0)) {
      zero(bytes);
      continue;
    }
    const words = Array.from(bytes);
    let key: PrivateKey;
    try {
      // A scalar outside the curve order is refused ("error"), never reduced: the key is exactly these bytes.
      key = new PrivateKey(words, 10, "be", "error");
    } catch {
      zero(bytes);
      words.fill(0);
      continue;
    } finally {
      words.fill(0);
    }
    zero(bytes);
    return { address: key.toAddress(), wif: key.toWif() };
  }
}

/** The 32 bytes of the private key a WIF carries. A fresh buffer the caller owns and zeroes. */
function keyBytesOf(wif: string): Uint8Array {
  const words = PrivateKey.fromWif(wif).toArray("be", BSV_KEY_BYTES);
  const bytes = Uint8Array.from(words);
  words.fill(0);
  return bytes;
}

/** The password rule of setup: at least 12 characters, or at least 6 whitespace-separated words. Normalisation is the container's job. */
export function passwordMeetsRule(password: string): boolean {
  if (typeof password !== "string") return false;
  const characters = [...password].length;
  const words = password.trim().split(/\s+/).filter((word) => word.length > 0).length;
  return characters >= PASSWORD_MIN_CHARACTERS || words >= PASSWORD_MIN_WORDS;
}

function emptyPayload(createdAt: string): WalletPayload {
  const seed = freshSeed();
  const boxSeed = toHex(seed);
  zero(seed);
  const key = makeBsvKey();
  return {
    archive: [],
    boxSeed,
    bsv: { address: key.address, wif: key.wif },
    createdAt,
    ledger: [],
    lines: [],
    nextLine: 0,
    payloadVersion: 1,
    registry: [],
    revision: 0,
  };
}

// ---- The public record ------------------------------------------------------------------------------------------

/** What the data directory remembers in the clear. No secret: a path, three numbers and a time. */
interface Marker {
  version: typeof WALLET_MARKER_VERSION;
  /** Where the last backup was saved; null until there is one on record. */
  backupPath: string | null;
  /** The wallet revision that backup holds. */
  backupRevision: number | null;
  backupSavedAt: string | null;
  lockAfterMinutes: LockMinutes;
  /** The revision of the last container this device wrote. Null when this device has none on record. */
  lastRevision: number | null;
}

const NO_MARKER: Marker = { version: WALLET_MARKER_VERSION, backupPath: null, backupRevision: null, backupSavedAt: null, lockAfterMinutes: DEFAULT_LOCK_MINUTES, lastRevision: null };

const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTime = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) && !Number.isNaN(Date.parse(value));

/**
 * The public record, strictly: exactly its six fields, each of its type. A record that cannot be
 * understood is a refusal, never read as empty (the rule the specification gives the container: its
 * `lastRevision` is what tells a stale wallet file from the current one).
 */
function parseMarker(text: string, path: string): Marker {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse("PAYLOAD", `the wallet's public record (${path}) is not readable. Nothing was changed.`);
  }
  function bad(why: string): never {
    return refuse("PAYLOAD", `the wallet's public record (${path}) is not valid: ${why}. Nothing was changed.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) bad("it is not an object");
  const record = value as Record<string, unknown>;
  const fields = ["version", "backupPath", "backupRevision", "backupSavedAt", "lockAfterMinutes", "lastRevision"];
  const unknown = Object.keys(record).find((key) => !fields.includes(key));
  if (unknown !== undefined) bad(`${unknown} is an unknown field`);
  const missing = fields.find((key) => !Object.hasOwn(record, key));
  if (missing !== undefined) bad(`the field ${missing} is missing`);
  if (record.version !== WALLET_MARKER_VERSION) bad(`its version is ${shown(record.version)}, not ${WALLET_MARKER_VERSION}`);
  const lockAfter = record.lockAfterMinutes;
  if (lockAfter !== 15 && lockAfter !== 60) bad(`lockAfterMinutes must be 15 or 60, not ${shown(lockAfter)}`);
  const lastRevision = record.lastRevision;
  if (lastRevision !== null && !isRevision(lastRevision)) bad("lastRevision must be a revision");
  const { backupPath, backupRevision, backupSavedAt } = record;
  if (backupPath !== null) {
    if (typeof backupPath !== "string" || backupPath.length === 0) bad("backupPath must be a path");
    if (!isRevision(backupRevision)) bad("backupRevision must be a revision");
    if (!isTime(backupSavedAt)) bad("backupSavedAt must be a time");
  }
  return {
    version: WALLET_MARKER_VERSION,
    backupPath: backupPath as string | null,
    backupRevision: backupRevision as number | null,
    backupSavedAt: backupSavedAt as string | null,
    lockAfterMinutes: lockAfter,
    lastRevision,
  };
}

// ---- What the store holds while unlocked -----------------------------------------------------------------------

interface Session {
  /** Equals the device copy on disk: every change is written before it is made here. Owned by the store. */
  payload: WalletPayload;
  /** The box seed, 32 bytes. Zeroed at lock. */
  seed: Uint8Array;
  /** The 32 bytes of the ordinary BSV private key. Zeroed at lock. */
  key: Uint8Array;
  /** Public: the same in every copy of this wallet. */
  fileId: Uint8Array;
  /**
   * The owner's password, kept while the wallet is unlocked because every re-seal of the device copy
   * and every backup is a production seal under that password (decisions H and I). A JavaScript string
   * cannot be zeroed: at lock the reference is dropped, and that is all that can be done for it.
   */
  password: string;
}

/** Seals a payload under a password with the file identifier of one wallet. The production seal; the tests run the container's floor scrypt cost through this type. */
export type WalletSealer = (payload: WalletPayload, password: string, fileId: Uint8Array) => Promise<Uint8Array>;

const productionSeal: WalletSealer = (payload, password, fileId) => sealWalletContainer(payload, password, { fileId });

// ---- Public shapes ----------------------------------------------------------------------------------------------

/** What `receiveId` hands out. Both fields are public. */
export interface IssuedReceiveId {
  /** 64 lowercase hex characters: the key ID of K(line, 0), what the owner pastes into BoxSV. */
  keyId: string;
  /** The line index that was issued. */
  line: number;
}

/** What `update` may replace. Everything else in the wallet is the store's to change. */
export interface WalletUpdate {
  registry?: WalletBoxRecord[];
  ledger?: LedgerRecord[];
  archive?: ArchiveEntry[];
}

export interface WalletBackupStatus {
  /** ISO-8601 UTC time of the last backup this device put on record. */
  savedAt: string;
  path: string;
  /** How many changes the wallet has made since that backup. */
  changesBehind: number;
}

export interface WalletStatus {
  /** A wallet file exists on this device, or the wallet is open. */
  exists: boolean;
  unlocked: boolean;
  /** The wallet's BSV address while unlocked; null while locked, because it lives inside the sealed file. */
  address: string | null;
  /** The last backup on record, or null when there is none. */
  backup: WalletBackupStatus | null;
  lockAfterMinutes: LockMinutes;
}

/**
 * TEST SUPPORT ONLY. No file outside the tests may pass it: wallet-store-gate.test.ts reads the
 * sources and fails when any other file under src/ or desktop/src/ names it. With it the tests run
 * the container's floor scrypt cost and a short idle interval; production code cannot reach either.
 */
export interface WalletStoreTestOptions {
  /** Replaces the production seal. */
  seal: WalletSealer;
  /** Replaces the idle interval that `lockAfterMinutes` stands for. */
  idleMs?: (minutes: LockMinutes) => number;
  /** Runs right after the setup backup was written and before it is proven: the tests damage the file there. */
  afterBackupWritten?: (backupPath: string) => void;
}

export interface WalletStoreOptions {
  /** The wallet's data directory, absolute: wallet.boxw and wallet-store.json live in it. */
  dataDir: string;
  /** The clock, for the times the store writes. */
  now?: () => Date;
  /** TEST SUPPORT ONLY, see WalletStoreTestOptions. */
  testOnly?: WalletStoreTestOptions;
}

/** A COPY of a secret handed to a synchronous callback, zeroed when the callback returns, whatever it returned. */
function withCopy<T>(fn: (bytes: Uint8Array) => T, secret: Uint8Array, method: string): T {
  const copy = new Uint8Array(secret);
  try {
    const result = fn(copy);
    if (typeof result === "object" && result !== null && typeof (result as { then?: unknown }).then === "function") {
      refuse("ARGUMENT", `${method} takes a synchronous function: this one returned a promise and would use the bytes after they were zeroed`);
    }
    return result;
  } finally {
    zero(copy);
  }
}

/** Refuses what `withSeed` and `withBsvKey` may not take: a function that is async would use the bytes after they were zeroed. */
function checkSyncCallback(fn: unknown, method: string): asserts fn is (bytes: Uint8Array) => unknown {
  if (typeof fn !== "function") refuse("ARGUMENT", `${method} takes a synchronous function`);
  if (/^Async/.test(fn.constructor.name)) refuse("ARGUMENT", `${method} takes a synchronous function: an async one would use the bytes after they were zeroed`);
}

export class WalletStore {
  readonly #devicePath: string;
  readonly #markerPath: string;
  readonly #now: () => Date;
  readonly #seal: WalletSealer;
  readonly #idleMs: (minutes: LockMinutes) => number;
  readonly #afterBackupWritten: ((backupPath: string) => void) | undefined;
  /** The public record as last read or written; null when there is none. */
  #marker: Marker | null = null;
  /** Set when the public record exists but could not be understood. It is thrown where the record is needed. */
  #markerFailure: WalletStoreError | null = null;
  #session: Session | null = null;
  /** Raised by every lock. An operation that was awaiting when a lock arrived sees it change and stops. */
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #listener: (() => void) | null = null;
  /** The calls that change the wallet run one at a time, in the order they were made. */
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(options: WalletStoreOptions) {
    if (!options || typeof options !== "object") refuse("ARGUMENT", "the wallet store needs its options");
    const dataDir = options.dataDir;
    if (typeof dataDir !== "string" || dataDir.length === 0) refuse("ARGUMENT", "the wallet's data directory is required");
    if (!isAbsolute(dataDir)) refuse("ARGUMENT", `the wallet's data directory must be an absolute path, not a relative one: ${dataDir}`);
    const dir = resolve(dataDir);
    this.#devicePath = join(dir, WALLET_FILE_NAME);
    this.#markerPath = join(dir, WALLET_MARKER_NAME);
    if (options.now !== undefined && typeof options.now !== "function") refuse("ARGUMENT", "now must be a function");
    this.#now = options.now ?? (() => new Date());
    const test = options.testOnly;
    if (test !== undefined) {
      if (!test || typeof test !== "object" || typeof test.seal !== "function") refuse("ARGUMENT", "the test seal must be a function");
      if (test.idleMs !== undefined && typeof test.idleMs !== "function") refuse("ARGUMENT", "the test idle interval must be a function");
      if (test.afterBackupWritten !== undefined && typeof test.afterBackupWritten !== "function") refuse("ARGUMENT", "the test hook must be a function");
    }
    this.#seal = test?.seal ?? productionSeal;
    this.#idleMs = test?.idleMs ?? idleLockMs;
    this.#afterBackupWritten = test?.afterBackupWritten;
    if (existsSync(this.#markerPath)) {
      try {
        this.#marker = parseMarker(readFileSync(this.#markerPath, "utf8"), this.#markerPath);
      } catch (error) {
        this.#markerFailure = error instanceof WalletStoreError ? error : io(error, `the wallet's public record (${this.#markerPath}) could not be read`);
      }
    }
  }

  /** Opens the store on a data directory. Reads the public record; writes nothing; opens no wallet. */
  static open(options: WalletStoreOptions): WalletStore {
    return new WalletStore(options);
  }

  // ---- paths, files and the record ------------------------------------------------------------------------------

  /** True where two paths name the same file on this system. */
  #samePath(a: string, b: string): boolean {
    const fold = (path: string): string => (process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path);
    return fold(a) === fold(b);
  }

  /** A backup path the store may use: absolute, and never one of this wallet's own two files. */
  #backupTarget(path: string, what: string): string {
    if (typeof path !== "string" || path.length === 0) refuse("ARGUMENT", `${what} is required`);
    if (!isAbsolute(path)) refuse("ARGUMENT", `${what} must be an absolute path, not a relative one: ${path}`);
    const target = resolve(path);
    if (this.#samePath(target, this.#devicePath) || this.#samePath(target, this.#markerPath)) {
      refuse("ARGUMENT", `${what} must not be one of this wallet's own files: ${target}`);
    }
    return target;
  }

  /**
   * This store never replaces a file that is already there with a backup. An older backup still opens
   * the wallet it was made for, and a backup that is overwritten cannot be proven first.
   */
  #refuseOccupied(target: string): void {
    if (existsSync(target)) {
      refuse("ARGUMENT", `a file is already at ${target}. This app never replaces an existing file with a backup: choose another name or folder.`);
    }
  }

  /** The public record, or the refusal of one that could not be understood. */
  #record(): Marker | null {
    if (this.#markerFailure !== null) throw this.#markerFailure;
    return this.#marker;
  }

  #writeRecord(marker: Marker): void {
    try {
      atomicWrite(this.#markerPath, JSON.stringify(marker, null, 2) + "\n");
    } catch (error) {
      throw io(error, `the wallet's public record (${this.#markerPath}) could not be written`);
    }
    this.#marker = marker;
    this.#markerFailure = null;
  }

  /** Reads a wallet file. A file too long to be one is refused with `longCode` before it is read into memory. */
  #readWalletFile(path: string, what: string, longCode: WalletStoreErrorCode): Uint8Array {
    let size: number;
    try {
      size = statSync(path).size;
    } catch (error) {
      throw io(error, `${what} (${path}) could not be read`);
    }
    if (size > MAX_WALLET_FILE_BYTES) refuse(longCode, `${what} is ${size} bytes long, more than any wallet file. Nothing was changed.`);
    try {
      return readFileSync(path);
    } catch (error) {
      throw io(error, `${what} (${path}) could not be read`);
    }
  }

  /** The public header of a wallet file. The share form is named before any password is used. */
  #headerOf(file: Uint8Array, codeOf: CodeMap, words: WordMap): WalletContainerInfo {
    let info: WalletContainerInfo;
    try {
      info = readWalletContainerInfo(file);
    } catch (error) {
      throw fromContainer(error, codeOf, words);
    }
    if (info.wrapCount === 0) {
      refuse("SHARE_FORM_NOT_BUILT", "This file is sealed under two-of-three shares. That form is not built in this version: use the backup file that opens with the password.");
    }
    return info;
  }

  async #sealWallet(payload: WalletPayload, password: string, fileId: Uint8Array): Promise<Uint8Array> {
    try {
      return await this.#seal(payload, password, fileId);
    } catch (error) {
      throw fromContainer(error, SEAL_CODE, SEAL_WORDS);
    }
  }

  // ---- the session ----------------------------------------------------------------------------------------------

  /** The open session, or LOCKED. */
  #openSession(): Session {
    const session = this.#session;
    if (session === null) refuse("LOCKED", "the wallet is locked. Unlock it first.");
    return session;
  }

  /** LOCKED when the wallet was locked since `session` was taken: what was in flight writes nothing. */
  #stillOpen(session: Session): void {
    if (this.#session !== session) refuse("LOCKED", "the wallet was locked while this was running. Nothing was written.");
  }

  /** LOCKED when any lock arrived since the call was made. */
  #undisturbed(generation: number): void {
    if (this.#generation !== generation) refuse("LOCKED", "the wallet was locked while this was running. Nothing was written.");
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Zeroes the seed and the key and drops the opened records. Tells the listener nothing: `lock` does. */
  #dropSession(): void {
    this.#clearTimer();
    const session = this.#session;
    this.#session = null;
    if (session !== null) {
      zero(session.seed);
      zero(session.key);
    }
  }

  #lockMinutes(): LockMinutes {
    return this.#marker?.lockAfterMinutes ?? DEFAULT_LOCK_MINUTES;
  }

  /** Starts the idle timer again from now. It never keeps the process alive. */
  #arm(): void {
    this.#clearTimer();
    if (this.#session === null) return;
    const timer = setTimeout(() => {
      this.#timer = null;
      this.lock();
    }, this.#idleMs(this.#lockMinutes()));
    timer.unref();
    this.#timer = timer;
  }

  /** Makes `payload` the open session: the seed and the key as zeroable buffers, the file identifier, the password for re-seals. */
  #adopt(payload: WalletPayload, fileId: Uint8Array, password: string): void {
    const seed = new Uint8Array(SEED_BYTES);
    const key = new Uint8Array(BSV_KEY_BYTES);
    try {
      if (!isHex32(payload.boxSeed)) throw new Error("the box seed is not 32 bytes");
      seed.set(fromHex(payload.boxSeed));
      key.set(keyBytesOf(payload.bsv.wif));
    } catch (error) {
      zero(seed);
      zero(key);
      refuse("PAYLOAD", `the wallet file holds a key this version cannot read (${detailOf(error)})`);
    }
    this.#dropSession();
    this.#session = { payload, seed, key, fileId: new Uint8Array(fileId), password };
    this.#arm();
  }

  #tellLocked(): void {
    const listener = this.#listener;
    if (listener === null) return;
    try {
      listener();
    } catch {
      /* what the listener does never undoes a lock */
    }
  }

  /** One call at a time, in order; a call that failed never blocks the next. */
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Writes `next` as the device copy. The device copy is the record: once it is written the wallet IS
   * the new state, whatever happens after. The public record's `lastRevision` follows it. If that
   * second write fails the call throws IO with the wallet file already written: the caller's next
   * attempt starts from the file, never from an older memory of it.
   */
  async #persist(session: Session, next: WalletPayload): Promise<void> {
    // Refused before the wallet file is touched: a public record that cannot be trusted must not be left behind by a new wallet file.
    this.#record();
    const file = await this.#sealWallet(next, session.password, session.fileId);
    this.#stillOpen(session);
    try {
      atomicWrite(this.#devicePath, file);
    } catch (error) {
      throw io(error, `the wallet file (${this.#devicePath}) could not be written. Nothing was changed`);
    }
    session.payload = next;
    // The record as it is now: the idle lock may have been changed while the file was being sealed.
    this.#writeRecord({ ...(this.#record() ?? NO_MARKER), lastRevision: next.revision });
  }

  /** Removes what a failed setup or restore wrote. Returns what could not be removed. */
  #removeAll(paths: readonly string[]): string[] {
    const left: string[] = [];
    for (const path of paths) {
      try {
        unlinkSync(path);
      } catch {
        /* not there, or gone already */
      }
      if (existsSync(path)) left.push(path);
    }
    return left;
  }

  /** The failure of a call that cleaned up after itself, saying so when something could not be removed. */
  #afterCleanup(error: unknown, left: readonly string[]): unknown {
    if (left.length === 0) return error;
    const note = ` These files could not be removed and are still on disk: ${left.join(", ")}.`;
    return error instanceof WalletStoreError ? new WalletStoreError(error.code, error.message + note) : error;
  }

  // ---- setup ----------------------------------------------------------------------------------------------------

  /** The proof: the backup is read back from disk, must equal the device copy, must open with the password, and must carry the wallet just made. */
  async #proveSetup(target: string, file: Uint8Array, payload: WalletPayload, password: string): Promise<void> {
    const failed = (why: string): WalletStoreError => new WalletStoreError("PROOF_FAILED", `The backup did not restore: ${why}. No wallet was kept, so there is nothing to lose.`);
    let device: Uint8Array;
    let backup: Uint8Array;
    try {
      device = readFileSync(this.#devicePath);
      backup = readFileSync(target);
    } catch (error) {
      throw failed(`the file saved at ${target} could not be read back (${detailOf(error)})`);
    }
    if (!equalBytes(device, file)) throw failed("the wallet file on this computer did not read back as it was written");
    if (!equalBytes(backup, file)) throw failed(`the file saved at ${target} did not read back as it was written`);
    let opened: WalletPayload;
    try {
      opened = await openWalletContainer(backup, password);
    } catch (error) {
      throw failed(`the file saved at ${target} could not open this wallet (${error instanceof WalletContainerError ? containerDetail(error) : detailOf(error)})`);
    }
    let same: boolean;
    try {
      const mine = walletPayloadBytes(payload);
      const theirs = walletPayloadBytes(opened);
      try {
        same = equalBytes(mine, theirs);
      } finally {
        zero(mine);
        zero(theirs);
      }
    } catch (error) {
      throw failed(`the wallet just made could not be compared with its backup (${error instanceof WalletContainerError ? containerDetail(error) : detailOf(error)})`);
    }
    if (!same) throw failed(`the file saved at ${target} holds another wallet than the one just made`);
  }

  async #setup(password: string, backupPath: string, generation: number): Promise<WalletStatus> {
    const target = this.#backupTarget(backupPath, "the backup path");
    if (!passwordMeetsRule(password)) refuse("PASSWORD_TOO_SHORT", `At least ${PASSWORD_MIN_CHARACTERS} characters, or ${PASSWORD_MIN_WORDS} words.`);
    if (this.#session !== null || existsSync(this.#devicePath)) {
      refuse("WALLET_EXISTS", "A wallet already exists on this computer. Unlock it; a new wallet is set up only where there is none.");
    }
    this.#refuseOccupied(target);
    const written: string[] = [];
    try {
      const payload = emptyPayload(this.#now().toISOString());
      const fileId = randomBytes(FILE_ID_BYTES);
      // Sealed ONCE: the device copy and the backup are the same bytes.
      const file = await this.#sealWallet(payload, password, fileId);
      this.#undisturbed(generation);
      try {
        atomicWrite(this.#devicePath, file);
      } catch (error) {
        throw io(error, `the wallet file (${this.#devicePath}) could not be written`);
      }
      written.push(this.#devicePath);
      try {
        atomicWrite(target, file);
      } catch (error) {
        throw io(error, `the backup file (${target}) could not be written`);
      }
      written.push(target);
      this.#afterBackupWritten?.(target);
      await this.#proveSetup(target, file, payload, password);
      this.#undisturbed(generation);
      // The record is written last: where there is a record, the wallet behind it is proven.
      this.#writeRecord({ ...NO_MARKER, backupPath: target, backupRevision: payload.revision, backupSavedAt: this.#now().toISOString(), lockAfterMinutes: this.#lockMinutes(), lastRevision: payload.revision });
      written.push(this.#markerPath);
      this.#adopt(payload, fileId, password);
      return this.status();
    } catch (error) {
      throw this.#afterCleanup(error, this.#removeAll(written));
    }
  }

  // ---- unlock ---------------------------------------------------------------------------------------------------

  async #unlock(password: string, generation: number): Promise<WalletStatus> {
    if (typeof password !== "string" || password.length === 0) refuse("ARGUMENT", "the password is required");
    if (!existsSync(this.#devicePath)) refuse("WALLET_NONE", "There is no wallet on this computer yet. Set one up, or restore it from your backup.");
    const record = this.#record();
    this.#undisturbed(generation);
    // The owner chose no file here, so a wrong password and a damaged file are one refusal.
    const file = this.#readWalletFile(this.#devicePath, "the wallet file on this computer", "WRONG_PASSWORD");
    const info = this.#headerOf(file, UNLOCK_CODE, UNLOCK_WORDS);
    let payload: WalletPayload;
    try {
      payload = await openWalletContainer(file, password);
    } catch (error) {
      throw fromContainer(error, UNLOCK_CODE, UNLOCK_WORDS);
    }
    this.#undisturbed(generation);
    if (record !== null && record.lastRevision !== null && record.lastRevision > payload.revision) {
      refuse("STALE_CONTAINER", `The wallet file on this computer is older than the changes this computer made: it holds revision ${payload.revision} and this computer last wrote revision ${record.lastRevision}. Put back the current wallet file, or restore from your newest backup. Nothing was changed.`);
    }
    this.#adopt(payload, fromHex(info.fileId), password);
    return this.status();
  }

  // ---- restore --------------------------------------------------------------------------------------------------

  async #restore(path: string, password: string, generation: number): Promise<WalletPayload> {
    const source = this.#backupTarget(path, "the backup path");
    if (typeof password !== "string" || password.length === 0) refuse("ARGUMENT", "the backup password is required");
    if (this.#session !== null || existsSync(this.#devicePath)) {
      refuse("WALLET_EXISTS", "A wallet already exists on this computer. A backup is restored onto a computer that holds no wallet.");
    }
    this.#undisturbed(generation);
    // The owner picked this file, so it is judged as a file and only the wrap names the password.
    const file = this.#readWalletFile(source, "that backup file", "PAYLOAD");
    const info = this.#headerOf(file, RESTORE_CODE, RESTORE_WORDS);
    let payload: WalletPayload;
    try {
      payload = await openWalletContainer(file, password);
    } catch (error) {
      throw fromContainer(error, RESTORE_CODE, RESTORE_WORDS);
    }
    this.#undisturbed(generation);
    const fileId = fromHex(info.fileId);
    // The device copy is a fresh seal of the opened wallet under the file identifier the backup carries.
    const deviceFile = await this.#sealWallet(payload, password, fileId);
    this.#undisturbed(generation);
    let handedOver: WalletPayload;
    try {
      handedOver = structuredClone(payload);
    } catch (error) {
      refuse("PAYLOAD", `the restored wallet could not be handed over (${detailOf(error)})`);
    }
    try {
      atomicWrite(this.#devicePath, deviceFile);
    } catch (error) {
      throw io(error, `the wallet file (${this.#devicePath}) could not be written. No wallet was kept on this computer`);
    }
    try {
      this.#writeRecord({ ...NO_MARKER, backupPath: source, backupRevision: payload.revision, backupSavedAt: this.#now().toISOString(), lockAfterMinutes: this.#lockMinutes(), lastRevision: payload.revision });
    } catch (error) {
      // Never a half-made wallet: without its record the device copy is removed again.
      throw this.#afterCleanup(error, this.#removeAll([this.#devicePath]));
    }
    this.#adopt(payload, fileId, password);
    return handedOver;
  }

  // ---- the public interface -------------------------------------------------------------------------------------

  /**
   * Sets the wallet up and leaves it unlocked. Makes the ordinary BSV key and an independent box seed,
   * seals an empty wallet ONCE, writes those bytes to the device copy and to the owner's backup path,
   * then PROVES the backup. Any failure removes the device copy, the public record and the backup file
   * this call wrote, and throws PROOF_FAILED (a path that cannot be written throws IO).
   *
   * `backupPath` is absolute and names no existing file: this store never replaces a file with a
   * backup. The password has at least 12 characters or at least 6 words (PASSWORD_TOO_SHORT).
   */
  create(password: string, backupPath: string): Promise<WalletStatus> {
    const generation = this.#generation;
    return this.#serial(() => this.#setup(password, backupPath, generation));
  }

  /**
   * Opens the device copy and keeps the wallet in memory for the session. A wrong password or a
   * damaged file is WRONG_PASSWORD and nothing is written. A device copy older than what this device
   * last wrote (the public record's revision is above the file's) is STALE_CONTAINER and the wallet
   * stays locked. Called while already unlocked, it opens the file again: a right password keeps the
   * session, a wrong one is refused and changes nothing.
   */
  unlock(password: string): Promise<WalletStatus> {
    const generation = this.#generation;
    return this.#serial(() => this.#unlock(password, generation));
  }

  /** Locks now: zeroes the seed and the key, drops the opened records, stops the idle timer. Tells the listener once, if the wallet was unlocked. */
  lock(): void {
    this.#generation++;
    const wasOpen = this.#session !== null;
    this.#dropSession();
    if (wasOpen) this.#tellLocked();
  }

  /** Locks, and forgets the listener. The last call before the process that owns this store ends. */
  close(): void {
    this.lock();
    this.#listener = null;
  }

  /** Starts the idle timer again from now. Does nothing while locked. */
  touch(): void {
    if (this.#session !== null) this.#arm();
  }

  /** The function told once per lock, on an idle lock and on an explicit one. `null` removes it. What it throws is not let out. */
  setLockListener(listener: (() => void) | null): void {
    if (listener !== null && typeof listener !== "function") refuse("ARGUMENT", "the lock listener must be a function or null");
    this.#listener = listener;
  }

  /** The idle lock: 15 minutes (the default) or 60. Kept in the public record, so it holds while locked too. */
  setLockAfterMinutes(minutes: LockMinutes): void {
    if (minutes !== 15 && minutes !== 60) refuse("ARGUMENT", "the wallet locks after 15 minutes or after 60 minutes");
    if (this.#session === null && !existsSync(this.#devicePath)) refuse("WALLET_NONE", "There is no wallet on this computer yet.");
    this.#writeRecord({ ...(this.#record() ?? NO_MARKER), lockAfterMinutes: minutes });
    if (this.#session !== null) this.#arm();
  }

  /**
   * Issues the next receive ID, only while unlocked: the key ID of K(line, 0) for the line the key
   * counter stands on. Appends an issued line record, moves the counter, and writes the wallet file
   * before the ID is returned.
   */
  async receiveId(label = ""): Promise<IssuedReceiveId> {
    return this.#serial(async () => {
      const session = this.#openSession();
      if (typeof label !== "string") refuse("ARGUMENT", "a line label is text");
      const payload = session.payload;
      const line = payload.nextLine;
      if (line > UINT32_MAX) refuse("PAYLOAD", "every line index has been issued: this wallet cannot issue another receive ID");
      const keyId = deriveKeyId(session.seed, line, 0);
      const record: LineRecord = { boxId: null, index: line, keyIds: [], label, receiveKeyId: keyId, startGen: null, state: "issued" };
      const next: WalletPayload = { ...payload, lines: [...payload.lines, record], nextLine: line + 1, revision: payload.revision + 1 };
      await this.#persist(session, next);
      return { keyId, line };
    });
  }

  /**
   * Replaces the registry, the ledger or the archive, only while unlocked. The lists are copied, the
   * whole wallet is validated as the container validates it, the revision rises by one, and the device
   * copy is re-sealed under the wallet's file identifier and written before the call returns. The
   * seed, the BSV key, the key counter and the line map are not this call's to change.
   */
  update(changes: WalletUpdate): Promise<void> {
    return this.#serial(async () => {
      const session = this.#openSession();
      if (changes === null || typeof changes !== "object" || Array.isArray(changes)) refuse("ARGUMENT", "an update is an object naming registry, ledger and archive");
      const named = Object.keys(changes);
      if (named.length === 0) refuse("ARGUMENT", "an update must name at least one of registry, ledger and archive");
      const stranger = named.find((name) => !UPDATE_LISTS.includes(name));
      if (stranger !== undefined) refuse("ARGUMENT", `an update replaces registry, ledger and archive only, not ${stranger}`);
      let next: WalletPayload;
      try {
        const replaced = Object.fromEntries(named.map((name) => [name, structuredClone((changes as Record<string, unknown>)[name])]));
        next = { ...session.payload, ...replaced, revision: session.payload.revision + 1 } as WalletPayload;
      } catch (error) {
        refuse("PAYLOAD", `the update cannot be stored in the wallet (${detailOf(error)})`);
      }
      try {
        validateWalletPayload(next);
      } catch (error) {
        if (!(error instanceof WalletContainerError)) throw error;
        refuse("PAYLOAD", `the update is not a valid wallet record (${containerDetail(error)})`);
      }
      await this.#persist(session, next);
    });
  }

  /**
   * Writes a fresh copy of the wallet to `path`, only while unlocked: a new seal of the current wallet
   * under the same file identifier. The public record then names that path, the current revision and
   * the time. `path` is absolute and names no existing file.
   */
  async backupAgain(path: string): Promise<WalletBackupStatus> {
    return this.#serial(async () => {
      const session = this.#openSession();
      const target = this.#backupTarget(path, "the backup path");
      this.#record();
      this.#refuseOccupied(target);
      const file = await this.#sealWallet(session.payload, session.password, session.fileId);
      this.#stillOpen(session);
      const savedAt = this.#now().toISOString();
      try {
        atomicWrite(target, file);
      } catch (error) {
        throw io(error, `the backup file (${target}) could not be written`);
      }
      // The record as it is now: the idle lock may have been changed while the file was being sealed.
      this.#writeRecord({ ...(this.#record() ?? NO_MARKER), backupPath: target, backupRevision: session.payload.revision, backupSavedAt: savedAt });
      return { savedAt, path: target, changesBehind: 0 };
    });
  }

  /**
   * Restores the wallet from the owner's backup file, only onto a data directory that holds no wallet,
   * and leaves it unlocked. The device copy becomes a fresh seal under the file identifier the backup
   * carries; the public record is reset to that backup. The wallet is returned to the caller, who
   * rebuilds the service's own files from it: the returned object holds the seed and the WIF as text
   * and is the caller's to drop. A file in the share form is SHARE_FORM_NOT_BUILT.
   */
  restoreFrom(path: string, password: string): Promise<WalletPayload> {
    const generation = this.#generation;
    return this.#serial(() => this.#restore(path, password, generation));
  }

  /**
   * Calls `fn` synchronously with a COPY of the box seed (32 bytes), zeroes the copy in a `finally`,
   * and returns what `fn` returned. Refuses a function that is async (ARGUMENT: it would use the
   * bytes after they were zeroed) and refuses while locked (LOCKED).
   */
  withSeed<T>(fn: (seed: Uint8Array) => T): T {
    checkSyncCallback(fn, "withSeed");
    return withCopy(fn as (bytes: Uint8Array) => T, this.#openSession().seed, "withSeed");
  }

  /** The same, with a COPY of the 32 bytes of the ordinary BSV private key (a WIF is text and cannot be zeroed). */
  withBsvKey<T>(fn: (key: Uint8Array) => T): T {
    checkSyncCallback(fn, "withBsvKey");
    return withCopy(fn as (bytes: Uint8Array) => T, this.#openSession().key, "withBsvKey");
  }

  /** What anyone may know: whether a wallet is here and open, its address while open, the backup on record and the idle lock. */
  status(): WalletStatus {
    const session = this.#session;
    const record = this.#record();
    const backup = record !== null && record.backupPath !== null && record.backupRevision !== null && record.backupSavedAt !== null
      ? {
          savedAt: record.backupSavedAt,
          path: record.backupPath,
          // while locked the current revision is inside the sealed file: the last one this device wrote stands in for it
          changesBehind: Math.max(0, (session?.payload.revision ?? record.lastRevision ?? record.backupRevision) - record.backupRevision),
        }
      : null;
    return {
      exists: session !== null || existsSync(this.#devicePath),
      unlocked: session !== null,
      address: session?.payload.bsv.address ?? null,
      backup,
      lockAfterMinutes: this.#lockMinutes(),
    };
  }

  /** Shows nothing but whether the wallet is locked: no path, and none of the private fields. */
  [INSPECT](): string {
    return this.#session !== null ? "WalletStore { unlocked }" : "WalletStore { locked }";
  }
}
