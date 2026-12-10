import { createCipheriv, createDecipheriv, randomUUID, scrypt } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PrivateKey } from "@bsv/sdk";
import { canonicalJson, concat, fromHex, isHex32, randomBytes, readLe, sha256, toHex, writeLe, zero } from "./bytes";
import type { WatchState } from "./chain";
import type { LedgerRecord, LedgerState } from "./ledger";

// The wallet backup container (design/issue42/derived-keys-spec.md §4; owner decision D20, one backup
// for everything). The one encrypted file that carries a wallet's keys and records: the box seed, the
// ordinary BSV key, the key counter, the line map, the key ledger, the Box registry and the exact bytes
// of every signed owner move.
//
//   FILE   = header ‖ payloadTag ‖ ciphertext
//   header = magic ‖ formatVersion ‖ fileId ‖ payloadLength ‖ wrapCount ‖ WRAP[wrapCount] ‖ payloadNonce
//   WRAP   = wrapKind ‖ kdfId ‖ scryptN ‖ scryptR ‖ scryptP ‖ kdfSalt ‖ wrapNonce ‖ wrappedDek ‖ wrapTag
//
// The payload (canonical JSON, §4.1-4.2) is sealed under a random data key DEK with AES-256-GCM. The DEK
// itself is sealed under a key derived from the owner's password with scrypt: the password form,
// wrapCount = 1, the default. wrapCount = 0 is the sealed two-of-three share form (§4.5), whose DEK
// never stands in the file: such a file opens only with its data key. Every clear header byte is
// associated data, so no field of a file can be changed without failing a tag.
//
// Opening follows the order of §4.4 and never crashes on a hostile or damaged file: the whole header is
// checked first (so a hostile file cannot choose the cost of the key derivation it forces), then the
// wrap is opened, then the payload, then the payload is parsed and validated. Every failure throws
// WalletContainerError, with a code, and returns nothing; every key buffer is zeroed on the way out,
// the plaintext included. One exception, and it is the caller's to keep: `openWalletContainerSession`
// hands the data key to the caller, which then zeroes it itself, so that every later file of the same
// wallet is written under that key and the same wrap (`sealWalletPayloadUnderKey`) with the password
// nowhere in memory.
//
// node:crypto only, through the APIs Bun and Electron's Node share. The password KDF uses the callback
// form of scrypt, which runs on the runtime's thread pool: the event loop is never blocked by it.

export const WALLET_CONTAINER_MAGIC = "DOGFOODW";
export const WALLET_CONTAINER_EXTENSION = ".boxw";
export const WALLET_CONTAINER_FORMAT_VERSION = 1;
export const PAYLOAD_VERSION = 1;

/** The password KDF of version 1 (§4.4): OWASP's minimum scrypt work factor, 128 MiB per guess. The values stand in every file; the reader never assumes them. */
export const SCRYPT_COST = { n: 2 ** 17, r: 8, p: 1 } as const;
/** The reader accepts a scrypt cost N from 2^15 to 2^20 and refuses anything else before any derivation runs. */
export const MIN_SCRYPT_N = 2 ** 15;
export const MAX_SCRYPT_N = 2 ** 20;
export const MAX_PAYLOAD_BYTES = 2 ** 32 - 1;

const MAGIC = Uint8Array.of(0x44, 0x4f, 0x47, 0x46, 0x4f, 0x4f, 0x44, 0x57);
const WRAP_KIND_SCRYPT = 1;
const KDF_SCRYPT = 1;
const DEK_BYTES = 32;
/** node:crypto refuses a maxmem of exactly the memory scrypt needs, so headroom is passed explicitly (§4.4 asks for at least 4,096). */
const SCRYPT_MEMORY_HEADROOM = 65_536;

export type WalletContainerErrorCode =
  /** The caller's arguments are wrong: no password, a data key of the wrong length. */
  | "CONTAINER_ARGUMENT"
  /** The bytes are not a wallet backup. */
  | "CONTAINER_NOT_BACKUP"
  /** A format version this reader does not speak. */
  | "CONTAINER_VERSION"
  /** The header is malformed, or a parameter is outside the range the reader allows. */
  | "CONTAINER_FORMAT"
  /** The wrap does not open: the password is wrong, or the wrap is damaged. Nothing else was touched. */
  | "CONTAINER_PASSWORD"
  /** The payload does not authenticate: the file is damaged. */
  | "CONTAINER_DAMAGED"
  /** What was decrypted is not a valid wallet payload. */
  | "CONTAINER_PAYLOAD";

export class WalletContainerError extends Error {
  readonly code: WalletContainerErrorCode;
  constructor(code: WalletContainerErrorCode, message: string) {
    super(`wallet container: ${message}`);
    this.name = "WalletContainerError";
    this.code = code;
  }
}

function fail(code: WalletContainerErrorCode, message: string): never {
  throw new WalletContainerError(code, message);
}

// ---- The payload (§4.1) -------------------------------------------------------------------------------------------

/** The exact bytes of one owner move this wallet signed. `id` is `<keyId>.<intentId>`, the name of the ledger's bytes file. */
export interface ArchiveEntry {
  id: string;
  /** Lowercase hex of the signed transaction. */
  tx: string;
}

/** The ordinary BSV key: a mainnet WIF (compressed public key) and its address. */
export interface WalletBsvKey {
  address: string;
  wif: string;
}

export const LINE_STATES = ["issued", "bound", "excluded"] as const;
export type LineState = (typeof LINE_STATES)[number];

/** One line of the Box-to-line map. `keyIds[k - 1]` is the key ID of `K(index, k)`. */
export interface LineRecord {
  /** The Box bound to the line, once one has arrived. */
  boxId: string | null;
  index: number;
  keyIds: string[];
  label: string;
  /** The key ID of `K(index, 0)`. */
  receiveKeyId: string;
  /** The on-chain generation at which the Box arrived. Set when the line is bound. */
  startGen: number | null;
  state: LineState;
}

export const BOX_MOVE_NAMES = ["seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist", "claim"] as const;
export type BoxMoveName = (typeof BOX_MOVE_NAMES)[number];

/** The state a Box has, or will have once a signed move confirms. Amounts are decimal strings. */
export interface BoxStateRecord {
  owner: string;
  phase: "PACKED" | "SEALED" | "OPENED";
  phaseCode: number;
  sealNo: string;
  gen: string;
  contentRef: string;
  price: string;
  sellerHash: string;
}

/** A signed move that was not applied yet when the container was written. A claim's bytes stand here (`claimTxHex`), not in the archive. */
export interface PendingMoveRecord {
  action: BoxMoveName;
  planDigest: string;
  /** null for a claim: it carries no owner signature and no ledger record. */
  keyId: string | null;
  intentId: string | null;
  txid: string;
  bytes: number;
  feeSats: string;
  targetKeyId: string;
  successor: BoxStateRecord;
  claimTxHex: string | null;
  signedAt: string;
  exportedTo: string | null;
  exportedAt: string | null;
  broadcastAt: string | null;
  /** The core's watch record once the bytes were handed to the chain. Only its presence is checked here: the app already shows a watch record it cannot read as unreadable, and that must not lock an owner out of the whole backup. */
  watch?: WatchState | null;
  /** What the hand-over came to once this app sent the bytes: `accepted`, or `unclear`. Absent while the move was not sent by this app, and after a refused send. */
  handoffOutcome?: "accepted" | "unclear";
}

/** One move of a Box's history. Its signed bytes are not here: they are re-read from the chain or taken from the archive. */
export interface BoxHistoryEntry {
  action: BoxMoveName;
  txid: string;
  fromTxid: string;
  fromVout: number;
  toKeyId: string;
  at: string;
  via?: "owner" | "chain";
  signingKey?: string | null;
}

/** A Box the chain shows spent by a transaction this wallet did not sign. */
export interface LostBoxRecord {
  kind: "raced";
  reason: string;
  at: string;
  outpoint: { txid: string; vout: number };
  byTxid: string;
  spentBy: string | null;
}

/** A Box of the registry mirror, without the transaction that holds it (re-read from the chain) and without the signed bytes of its history. */
export interface WalletBoxRecord {
  boxId: string;
  label: string;
  network: number;
  issuerId: string;
  collectionId: string;
  outpoint: { txid: string; vout: number; satoshis: string };
  scriptHex: string;
  official: boolean;
  officialReasons: string[];
  holder: "self" | "external" | "unverified";
  pending: PendingMoveRecord | null;
  /** Absent while the Box is not lost. */
  lost?: LostBoxRecord;
  history: BoxHistoryEntry[];
  importedAt: string;
  updatedAt: string;
}

/** What the container carries: the only durable home of the box seed, the BSV key, the key counter and the line map. */
export interface WalletPayload {
  /** Ascending by `id`. */
  archive: ArchiveEntry[];
  /** hex32. */
  boxSeed: string;
  bsv: WalletBsvKey;
  /** ISO-8601 UTC time of the wallet setup. */
  createdAt: string;
  /** One record per key ever reserved, ascending by `keyId`. */
  ledger: LedgerRecord[];
  /** Ascending by `index`. Every index is below `nextLine`. */
  lines: LineRecord[];
  /** The key counter: highest issued index + 1. */
  nextLine: number;
  payloadVersion: typeof PAYLOAD_VERSION;
  /** Ascending by `boxId`. */
  registry: WalletBoxRecord[];
  /** +1 every time the container is written. Orders two copies of one container. */
  revision: number;
}

// ---- File layout (§4.3) -------------------------------------------------------------------------------------------

/** Every field of the file in order, with the number of bytes §4.3 gives it. Offsets come from this table and from the wrap count; none is written as a constant. */
const FILE_FIELDS = [
  ["magic", 8], ["formatVersion", 2], ["fileId", 16], ["payloadLength", 8], ["wrapCount", 1],
  ["wrapKind", 1], ["kdfId", 4], ["scryptN", 4], ["scryptR", 4], ["scryptP", 4], ["kdfSalt", 16], ["wrapNonce", 12], ["wrappedDek", 32], ["wrapTag", 16],
  ["payloadNonce", 12], ["payloadTag", 16], ["ciphertext", 0],
] as const;
type FileField = (typeof FILE_FIELDS)[number][0];
const FIELD_BYTES: Record<FileField, number> = Object.fromEntries(FILE_FIELDS) as Record<FileField, number>;
/** The fields of the WRAP. They exist only when the wrap count is 1. */
const WRAP_FIELDS: readonly FileField[] = ["wrapKind", "kdfId", "scryptN", "scryptR", "scryptP", "kdfSalt", "wrapNonce", "wrappedDek", "wrapTag"];

/** Where every field begins. `ciphertext` is the number of bytes that precede the ciphertext. */
type Layout = Record<FileField, number>;

function layout(wrapCount: 0 | 1): Layout {
  const at = {} as Layout;
  let cursor = 0;
  for (const [field] of FILE_FIELDS) {
    if (wrapCount === 0 && WRAP_FIELDS.includes(field)) continue;
    at[field] = cursor;
    cursor += FIELD_BYTES[field];
  }
  return at;
}

const WRAPPED = layout(1);
const UNWRAPPED = layout(0);
/** magic ‖ formatVersion ‖ fileId ‖ payloadLength ‖ wrapCount: the part before the WRAP. Its offsets are the same with and without one. */
const PREFIX = UNWRAPPED;
/** payloadNonce ‖ payloadTag. */
const TAIL_BYTES = FIELD_BYTES.payloadNonce + FIELD_BYTES.payloadTag;
/** wrapKind through wrapNonce: the 45 clear bytes of a WRAP, the associated data of the wrap. */
const WRAP_CLEAR_BYTES = WRAPPED.wrappedDek - WRAPPED.wrapKind;
/** The smallest file there is: no wrap, no payload. */
const MIN_FILE_BYTES = UNWRAPPED.ciphertext;

interface WrapHeader {
  /** The 45 clear bytes of the WRAP: the associated data of the wrap. */
  clear: Uint8Array;
  kdfSalt: Uint8Array;
  nonce: Uint8Array;
  n: number;
  r: number;
  p: number;
  wrappedDek: Uint8Array;
  tag: Uint8Array;
}

interface Header {
  fileId: Uint8Array;
  payloadLength: number;
  wrapCount: 0 | 1;
  /** null for the sealed-share form. */
  wrap: WrapHeader | null;
  /** Every header byte before payloadTag: the associated data of the payload seal. */
  aad: Uint8Array;
  payloadNonce: Uint8Array;
  payloadTag: Uint8Array;
  ciphertext: Uint8Array;
}

const isPowerOfTwo = (value: number): boolean => value > 0 && (value & (value - 1)) === 0;

/** An unsigned little-endian integer of `bytes` bytes at `at`. */
function readUint(file: Uint8Array, at: number, bytes: number): number {
  return Number(readLe(file.subarray(at, at + bytes)));
}

/**
 * Steps (1) and (2) of the opening order, on the clear bytes alone: length, magic, format version,
 * wrap count and the exact file length; then every wrap parameter against its allowed range. Nothing
 * here derives a key, so a file refused here never costs a derivation.
 */
function parseHeader(file: Uint8Array): Header {
  if (!(file instanceof Uint8Array)) fail("CONTAINER_ARGUMENT", "a wallet backup is bytes (a Uint8Array)");
  if (file.length < MIN_FILE_BYTES) fail("CONTAINER_NOT_BACKUP", `not a wallet backup: ${file.length} bytes is too short for one`);
  for (let i = 0; i < MAGIC.length; i++) {
    if (file[PREFIX.magic + i] !== MAGIC[i]) fail("CONTAINER_NOT_BACKUP", "not a wallet backup: the file does not start with DOGFOODW");
  }
  const version = readUint(file, PREFIX.formatVersion, FIELD_BYTES.formatVersion);
  if (version !== WALLET_CONTAINER_FORMAT_VERSION) fail("CONTAINER_VERSION", `format version ${version} is not supported: this wallet reads version ${WALLET_CONTAINER_FORMAT_VERSION}`);
  const count = file[PREFIX.wrapCount]!;
  if (count !== 0 && count !== 1) fail("CONTAINER_FORMAT", `the wrap count ${count} is not 1 (the password form) or 0 (the sealed share form)`);
  // A reader computes offsets from the wrap count, never from fixed numbers.
  const at = count === 1 ? WRAPPED : UNWRAPPED;
  const payloadLength = readLe(file.subarray(at.payloadLength, at.payloadLength + FIELD_BYTES.payloadLength));
  if (payloadLength < 1n || payloadLength > BigInt(MAX_PAYLOAD_BYTES)) fail("CONTAINER_FORMAT", `the payload length ${payloadLength} is outside 1..2^32-1`);
  const described = at.ciphertext + Number(payloadLength);
  if (file.length !== described) fail("CONTAINER_DAMAGED", `the file is ${file.length} bytes but its header describes ${described}: it is truncated or padded`);
  const part = (field: FileField, bytes = FIELD_BYTES[field]): Uint8Array => file.subarray(at[field], at[field] + bytes);
  let wrap: WrapHeader | null = null;
  if (count === 1) {
    const kind = file[at.wrapKind]!;
    if (kind !== WRAP_KIND_SCRYPT) fail("CONTAINER_FORMAT", `the wrap kind ${kind} is not supported: this wallet reads 1 (scrypt password)`);
    const kdfId = readUint(file, at.kdfId, FIELD_BYTES.kdfId);
    if (kdfId !== KDF_SCRYPT) fail("CONTAINER_FORMAT", `the KDF identifier ${kdfId} is not supported: this wallet reads 1 (scrypt)`);
    const n = readUint(file, at.scryptN, FIELD_BYTES.scryptN);
    const r = readUint(file, at.scryptR, FIELD_BYTES.scryptR);
    const p = readUint(file, at.scryptP, FIELD_BYTES.scryptP);
    // Checked before any KDF runs: a file must not choose a cost that is paid on every guess, nor one below the floor.
    if (!isPowerOfTwo(n) || n < MIN_SCRYPT_N || n > MAX_SCRYPT_N) fail("CONTAINER_FORMAT", `the scrypt cost N = ${n} is outside ${MIN_SCRYPT_N}..${MAX_SCRYPT_N} and must be a power of two`);
    if (r !== SCRYPT_COST.r) fail("CONTAINER_FORMAT", `scrypt r must be ${SCRYPT_COST.r}, not ${r}`);
    if (p !== SCRYPT_COST.p) fail("CONTAINER_FORMAT", `scrypt p must be ${SCRYPT_COST.p}, not ${p}`);
    wrap = {
      clear: part("wrapKind", WRAP_CLEAR_BYTES),
      kdfSalt: part("kdfSalt"),
      nonce: part("wrapNonce"),
      n,
      r,
      p,
      wrappedDek: part("wrappedDek"),
      tag: part("wrapTag"),
    };
  }
  return {
    fileId: part("fileId"),
    payloadLength: Number(payloadLength),
    wrapCount: count,
    wrap,
    aad: file.subarray(0, at.payloadTag),
    payloadNonce: part("payloadNonce"),
    payloadTag: part("payloadTag"),
    ciphertext: part("ciphertext", Number(payloadLength)),
  };
}

/** What the header says in the clear: all that is known about a file before any password is asked for. */
export interface WalletContainerInfo {
  formatVersion: typeof WALLET_CONTAINER_FORMAT_VERSION;
  /** hex32. Random at wallet setup; the same in every copy of one wallet. */
  fileId: string;
  /** The number of plaintext payload bytes the file carries. */
  payloadLength: number;
  /** 1 = the password form; 0 = the sealed two-of-three share form. */
  wrapCount: 0 | 1;
  /** The password KDF of the password form; null for the share form. */
  kdf: { name: "scrypt"; n: number; r: number; p: number } | null;
}

/**
 * Reads the public header of a file without a password, to show what the file is. The header is held
 * to exactly the checks `openWalletContainer` makes before any derivation, so what is refused here is
 * refused before a password is ever asked for. Throws WalletContainerError. Derives nothing.
 */
export function readWalletContainerInfo(file: Uint8Array): WalletContainerInfo {
  const header = parseHeader(file);
  const wrap = header.wrap;
  return {
    formatVersion: WALLET_CONTAINER_FORMAT_VERSION,
    fileId: toHex(header.fileId),
    payloadLength: header.payloadLength,
    wrapCount: header.wrapCount,
    kdf: wrap ? { name: "scrypt", n: wrap.n, r: wrap.r, p: wrap.p } : null,
  };
}

// ---- Keys and seals (§4.4) ----------------------------------------------------------------------------------------

/** A Uint8Array over exactly the bytes of a buffer the runtime handed back, so that it can be zeroed in place. */
function over(buffer: Uint8Array): Uint8Array {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** UTF-8 of a text in a buffer this module owns: one allocation, which the caller zeroes. */
function utf8Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(Buffer.byteLength(text, "utf8"));
  Buffer.from(bytes.buffer).write(text, 0, "utf8");
  return bytes;
}

/** Two outputs of one seal or open as one buffer. When the second is empty (the GCM case) nothing is copied. */
function joined(head: Uint8Array, tail: Uint8Array): Uint8Array {
  if (tail.length === 0) return head;
  const out = concat(head, tail);
  zero(head);
  zero(tail);
  return out;
}

/** AES-256-GCM. `aad` is authenticated, not encrypted: a changed byte of it fails the tag. */
function sealAesGcm(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): { ciphertext: Uint8Array; tag: Uint8Array } {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = joined(over(cipher.update(plaintext)), over(cipher.final()));
  return { ciphertext, tag: over(cipher.getAuthTag()) };
}

/** Authenticated decryption. Throws when the tag does not verify, and first wipes what it had decrypted: that text was never authenticated. */
function openAesGcm(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array, aad: Uint8Array): Uint8Array {
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = over(decipher.update(ciphertext));
  try {
    return joined(plaintext, over(decipher.final()));
  } catch (error) {
    zero(plaintext);
    throw error;
  }
}

/** Checked on its own, before any buffer is made: a refused argument must leave nothing to wipe. */
function checkPassword(password: string): void {
  if (typeof password !== "string" || password.length === 0) fail("CONTAINER_ARGUMENT", "a non-empty password is required");
}

/** The password as the KDF takes it: NFKC, then UTF-8 (one spelling per password, as kdf.ts does). The buffer is the caller's to zero. */
function passwordBytes(password: string): Uint8Array {
  return utf8Bytes(password.normalize("NFKC"));
}

/**
 * KEK = scrypt(UTF-8(NFKC(password)), kdfSalt, N, r, p, 32 bytes). The callback form runs on the
 * runtime's thread pool, so it never blocks the event loop. `password` and `kdfSalt` must stay
 * untouched until the promise settles; the result is the caller's to zero. A device that cannot
 * spare the memory the file asks for is refused in so many words, never weakened silently.
 */
function deriveWrapKey(password: Uint8Array, kdfSalt: Uint8Array, n: number, r: number, p: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    scrypt(password, kdfSalt, DEK_BYTES, { N: n, r, p, maxmem: 128 * n * r * p + SCRYPT_MEMORY_HEADROOM }, (error, key) => {
      if (error) reject(new WalletContainerError("CONTAINER_FORMAT", `the password key could not be derived on this device (scrypt N = ${n} needs ${Math.round(128 * n * r * p / 2 ** 20)} MiB): ${error.message}`));
      else resolve(over(key));
    });
  });
}

// ---- The payload's shape (§4.1-4.2) -------------------------------------------------------------------------------

const HEX = /^[0-9a-f]+$/;
const DECIMAL = /^\d{1,20}$/;
/** The ECMAScript date-time form with a UTC designator: what the wallet writes, with or without fraction digits. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const LEDGER_STATES = ["reserved", "signed", "released", "quarantined"] as const satisfies readonly LedgerState[];
const PHASES = ["PACKED", "SEALED", "OPENED"] as const;
const HOLDERS = ["self", "external", "unverified"] as const;

type Unknowns = Record<string, unknown>;

const isRecord = (value: unknown): value is Unknowns => typeof value === "object" && value !== null && !Array.isArray(value);

/** `where` names the record a field sits in: "the payload" at the top, else a path such as "ledger[0]". */
function bad(where: string, message: string): never {
  throw new WalletContainerError("CONTAINER_PAYLOAD", `the payload is not valid: ${where} ${message}`);
}

/** The path of a field: bare at the top of the payload, else below the record's path. */
const field = (where: string, name: string): string => (where === "the payload" ? name : `${where}.${name}`);

function asRecord(value: unknown, where: string): Unknowns {
  if (!isRecord(value)) bad(where, "must be an object");
  return value;
}

function asList(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) bad(where, "must be an array");
  return value;
}

function asText(value: unknown, where: string): string {
  if (typeof value !== "string") bad(where, "must be text");
  return value;
}

/** A non-negative safe integer, at most `max`. */
function asInteger(value: unknown, where: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) bad(where, "must be an integer");
  return value as number;
}

/** Lowercase hex, not empty; with `bytes`, exactly that many bytes. */
function asHex(value: unknown, where: string, bytes?: number): string {
  const valid = typeof value === "string" && value.length > 0 && value.length % 2 === 0 && HEX.test(value) && (bytes === undefined || value.length === bytes * 2);
  if (!valid) bad(where, bytes === undefined ? "must be an even number of lowercase hex digits" : `must be ${bytes} bytes of lowercase hex`);
  return value as string;
}

function asDecimal(value: unknown, where: string): string {
  if (typeof value !== "string" || !DECIMAL.test(value)) bad(where, "must be a whole number written as decimal digits");
  return value;
}

function asTime(value: unknown, where: string): string {
  if (typeof value !== "string" || !ISO_UTC.test(value) || Number.isNaN(Date.parse(value))) bad(where, "must be an ISO-8601 UTC time");
  return value;
}

function asOneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) bad(where, `must be one of ${allowed.join(", ")}`);
  return value as T;
}

/** A record carries exactly its fields: an unknown one is refused, not ignored, and so is a missing one. */
function hasExactFields(record: Unknowns, required: readonly string[], optional: readonly string[], where: string): void {
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(record).find((key) => !allowed.has(key));
  if (unknown !== undefined) bad(field(where, unknown), "is an unknown field");
  const missing = required.find((key) => !Object.hasOwn(record, key));
  if (missing !== undefined) bad(where, `is missing the field ${missing}`);
}

/** Ascending by `keyOf`, strictly: an order that repeats itself carries a duplicate. */
function ascending<T>(items: readonly T[], keyOf: (item: T) => string | number, where: string): void {
  for (let i = 1; i < items.length; i++) {
    if (!(keyOf(items[i - 1] as T) < keyOf(items[i] as T))) bad(where, `is not strictly ascending at position ${i}: it must be ascending, without duplicates`);
  }
}

function archiveEntry(value: unknown, where: string): ArchiveEntry {
  const entry = asRecord(value, where);
  hasExactFields(entry, ["id", "tx"], [], where);
  const id = asText(entry.id, field(where, "id"));
  asHex(entry.tx, field(where, "tx"));
  if (id.length === 0 || id.length > 200) bad(field(where, "id"), "must be `<keyId>.<intentId>`");
  return value as ArchiveEntry;
}

function ledgerRecord(value: unknown, where: string): LedgerRecord {
  const record = asRecord(value, where);
  hasExactFields(record, ["version", "keyId", "intentId", "state", "created", "updated"], ["reason", "bytes"], where);
  if (record.version !== 1) bad(field(where, "version"), "must be 1");
  asHex(record.keyId, field(where, "keyId"), 32);
  const intentId = asText(record.intentId, field(where, "intentId"));
  if (intentId.length === 0 || intentId.length > 128) bad(field(where, "intentId"), "must be 1..128 characters");
  const state = asOneOf(record.state, LEDGER_STATES, field(where, "state"));
  if (Object.hasOwn(record, "reason")) asText(record.reason, field(where, "reason"));
  // Archived bytes are what makes a signed key retrievable after a restore: a record that says it signed must say where the bytes are.
  if ((state === "signed" || state === "released") && !Object.hasOwn(record, "bytes")) bad(field(where, "bytes"), `is required while the key is ${state}`);
  if (Object.hasOwn(record, "bytes")) {
    const at = field(where, "bytes");
    const bytes = asRecord(record.bytes, at);
    hasExactFields(bytes, ["file", "sha256", "length"], [], at);
    if (asText(bytes.file, `${at}.file`).length === 0) bad(`${at}.file`, "must not be empty");
    asHex(bytes.sha256, `${at}.sha256`, 32);
    asInteger(bytes.length, `${at}.length`);
  }
  asTime(record.created, field(where, "created"));
  asTime(record.updated, field(where, "updated"));
  return value as LedgerRecord;
}

function lineRecord(value: unknown, where: string): LineRecord {
  const line = asRecord(value, where);
  hasExactFields(line, ["boxId", "index", "keyIds", "label", "receiveKeyId", "startGen", "state"], [], where);
  asInteger(line.index, field(where, "index"), 0xffff_ffff);
  const state = asOneOf(line.state, LINE_STATES, field(where, "state"));
  if (state === "bound") {
    // A Box arrived: the line names it and remembers the generation it arrived at.
    asHex(line.boxId, field(where, "boxId"), 32);
    asInteger(line.startGen, field(where, "startGen"));
  } else if (line.boxId !== null || line.startGen !== null) {
    bad(where, `is ${state} and carries neither a Box nor a start generation`);
  }
  asList(line.keyIds, field(where, "keyIds")).forEach((keyId, i) => asHex(keyId, `${field(where, "keyIds")}[${i}]`, 32));
  asText(line.label, field(where, "label"));
  asHex(line.receiveKeyId, field(where, "receiveKeyId"), 32);
  return value as LineRecord;
}

function boxStateRecord(value: unknown, where: string): void {
  const state = asRecord(value, where);
  hasExactFields(state, ["owner", "phase", "phaseCode", "sealNo", "gen", "contentRef", "price", "sellerHash"], [], where);
  asHex(state.owner, field(where, "owner"), 32);
  asOneOf(state.phase, PHASES, field(where, "phase"));
  asInteger(state.phaseCode, field(where, "phaseCode"));
  asDecimal(state.sealNo, field(where, "sealNo"));
  asDecimal(state.gen, field(where, "gen"));
  asDecimal(state.price, field(where, "price"));
  asHex(state.contentRef, field(where, "contentRef"), 32);
  asHex(state.sellerHash, field(where, "sellerHash"), 20);
}

function pendingMove(value: unknown, where: string): void {
  const pending = asRecord(value, where);
  hasExactFields(pending, ["action", "planDigest", "keyId", "intentId", "txid", "bytes", "feeSats", "targetKeyId", "successor", "claimTxHex", "signedAt", "exportedTo", "exportedAt", "broadcastAt"], ["watch", "handoffOutcome"], where);
  asOneOf(pending.action, BOX_MOVE_NAMES, field(where, "action"));
  asHex(pending.planDigest, field(where, "planDigest"), 32);
  if (pending.keyId !== null) asHex(pending.keyId, field(where, "keyId"), 32);
  if (pending.intentId !== null) asText(pending.intentId, field(where, "intentId"));
  asHex(pending.txid, field(where, "txid"), 32);
  asInteger(pending.bytes, field(where, "bytes"));
  asDecimal(pending.feeSats, field(where, "feeSats"));
  asHex(pending.targetKeyId, field(where, "targetKeyId"), 32);
  boxStateRecord(pending.successor, field(where, "successor"));
  if (pending.claimTxHex !== null) asHex(pending.claimTxHex, field(where, "claimTxHex"));
  asTime(pending.signedAt, field(where, "signedAt"));
  if (pending.exportedTo !== null) asText(pending.exportedTo, field(where, "exportedTo"));
  if (pending.exportedAt !== null) asTime(pending.exportedAt, field(where, "exportedAt"));
  if (pending.broadcastAt !== null) asTime(pending.broadcastAt, field(where, "broadcastAt"));
  if (pending.watch !== undefined && pending.watch !== null && !isRecord(pending.watch)) bad(field(where, "watch"), "must be a watch record or null");
  if (pending.handoffOutcome !== undefined) asOneOf(pending.handoffOutcome, ["accepted", "unclear"], field(where, "handoffOutcome"));
}

function boxHistoryEntry(value: unknown, where: string): void {
  const entry = asRecord(value, where);
  hasExactFields(entry, ["action", "txid", "fromTxid", "fromVout", "toKeyId", "at"], ["via", "signingKey"], where);
  asOneOf(entry.action, BOX_MOVE_NAMES, field(where, "action"));
  asHex(entry.txid, field(where, "txid"), 32);
  asHex(entry.fromTxid, field(where, "fromTxid"), 32);
  asInteger(entry.fromVout, field(where, "fromVout"));
  asHex(entry.toKeyId, field(where, "toKeyId"), 32);
  asTime(entry.at, field(where, "at"));
  if (entry.via !== undefined) asOneOf(entry.via, ["owner", "chain"], field(where, "via"));
  if (entry.signingKey !== undefined && entry.signingKey !== null) asHex(entry.signingKey, field(where, "signingKey"), 32);
}

function lostBox(value: unknown, where: string): void {
  const lost = asRecord(value, where);
  hasExactFields(lost, ["kind", "reason", "at", "outpoint", "byTxid", "spentBy"], [], where);
  if (lost.kind !== "raced") bad(field(where, "kind"), 'must be "raced"');
  asText(lost.reason, field(where, "reason"));
  asTime(lost.at, field(where, "at"));
  const outpoint = field(where, "outpoint");
  const spent = asRecord(lost.outpoint, outpoint);
  hasExactFields(spent, ["txid", "vout"], [], outpoint);
  asHex(spent.txid, `${outpoint}.txid`, 32);
  asInteger(spent.vout, `${outpoint}.vout`);
  asHex(lost.byTxid, field(where, "byTxid"), 32);
  if (lost.spentBy !== null) asHex(lost.spentBy, field(where, "spentBy"), 32);
}

function boxRecord(value: unknown, where: string): void {
  const box = asRecord(value, where);
  // No parentTxHex and no history[].signedHex: both are re-read from the chain or taken from the archive.
  hasExactFields(box, ["boxId", "label", "network", "issuerId", "collectionId", "outpoint", "scriptHex", "official", "officialReasons", "holder", "pending", "history", "importedAt", "updatedAt"], ["lost"], where);
  asHex(box.boxId, field(where, "boxId"), 32);
  asText(box.label, field(where, "label"));
  asInteger(box.network, field(where, "network"));
  asHex(box.issuerId, field(where, "issuerId"), 32);
  asHex(box.collectionId, field(where, "collectionId"), 32);
  const outpoint = field(where, "outpoint");
  const held = asRecord(box.outpoint, outpoint);
  hasExactFields(held, ["txid", "vout", "satoshis"], [], outpoint);
  asHex(held.txid, `${outpoint}.txid`, 32);
  asInteger(held.vout, `${outpoint}.vout`);
  asDecimal(held.satoshis, `${outpoint}.satoshis`);
  asHex(box.scriptHex, field(where, "scriptHex"));
  if (typeof box.official !== "boolean") bad(field(where, "official"), "must be true or false");
  const reasons = field(where, "officialReasons");
  asList(box.officialReasons, reasons).forEach((reason, i) => asText(reason, `${reasons}[${i}]`));
  asOneOf(box.holder, HOLDERS, field(where, "holder"));
  if (box.pending !== null) pendingMove(box.pending, field(where, "pending"));
  if (Object.hasOwn(box, "lost")) lostBox(box.lost, field(where, "lost"));
  const history = field(where, "history");
  asList(box.history, history).forEach((entry, i) => boxHistoryEntry(entry, `${history}[${i}]`));
  asTime(box.importedAt, field(where, "importedAt"));
  asTime(box.updatedAt, field(where, "updatedAt"));
}

/** The BSV pair: a mainnet WIF of a compressed key, and the address that key produces (the check vault.ts makes of its own key). */
function checkBsvKey(value: unknown): void {
  const bsv = asRecord(value, "bsv");
  hasExactFields(bsv, ["address", "wif"], [], "bsv");
  const address = asText(bsv.address, "bsv.address");
  const wif = asText(bsv.wif, "bsv.wif");
  let key: PrivateKey;
  try {
    key = PrivateKey.fromWif(wif);
  } catch {
    bad("bsv.wif", "is not a wallet import format key");
  }
  // fromWif reads a key of either network: only a mainnet WIF writes back as itself.
  if (key.toWif() !== wif) bad("bsv.wif", "is not a mainnet WIF of a compressed key");
  if (key.toAddress() !== address) bad("bsv.address", "is not the address of bsv.wif");
}

/**
 * Step (5) and (6) of the opening order, and the check a payload must pass before it is sealed: the
 * exact fields of §4.1 and their types, the order the lists are written in, and the link from every
 * ledger record to the archived bytes it claims. Throws WalletContainerError (CONTAINER_PAYLOAD) and
 * returns the same object, typed.
 */
export function validateWalletPayload(value: unknown): WalletPayload {
  const payload = asRecord(value, "the payload");
  // The version first: a payload of another version says so, whatever fields it shares.
  if (payload.payloadVersion !== PAYLOAD_VERSION) bad("payloadVersion", `must be ${PAYLOAD_VERSION}, not ${JSON.stringify(payload.payloadVersion) ?? "undefined"}`);
  hasExactFields(payload, ["archive", "boxSeed", "bsv", "createdAt", "ledger", "lines", "nextLine", "payloadVersion", "registry", "revision"], [], "the payload");
  if (!isHex32(payload.boxSeed)) bad("boxSeed", "must be 32 bytes of lowercase hex");
  if (payload.boxSeed === "00".repeat(32)) bad("boxSeed", "must not be all zero");
  checkBsvKey(payload.bsv);
  asTime(payload.createdAt, "createdAt");
  // uint32 indices: the counter can reach 2^32 only after every index was issued.
  const nextLine = asInteger(payload.nextLine, "nextLine", 0x1_0000_0000);
  const archive = asList(payload.archive, "archive").map((entry, i) => archiveEntry(entry, `archive[${i}]`));
  const ledger = asList(payload.ledger, "ledger").map((record, i) => ledgerRecord(record, `ledger[${i}]`));
  const lines = asList(payload.lines, "lines").map((line, i) => lineRecord(line, `lines[${i}]`));
  asInteger(payload.revision, "revision");
  const registry = asList(payload.registry, "registry");
  registry.forEach((box, i) => boxRecord(box, `registry[${i}]`));
  ascending(archive, (entry) => entry.id, "archive");
  ascending(ledger, (record) => record.keyId, "ledger");
  ascending(registry, (box) => (box as WalletBoxRecord).boxId, "registry");
  ascending(lines, (line) => line.index, "lines");
  lines.forEach((line, i) => {
    if (line.index >= nextLine) bad(`lines[${i}].index`, `is not below the key counter nextLine = ${nextLine}`);
  });
  // Every record that claims archived bytes finds them, and they are the bytes it describes.
  const archived = new Map(archive.map((entry) => [entry.id, entry.tx]));
  ledger.forEach((record, i) => {
    if (!record.bytes) return;
    const id = `${record.keyId}.${record.intentId}`;
    const tx = archived.get(id);
    if (tx === undefined) bad(`ledger[${i}].bytes`, `names the archive entry ${id}, which the archive does not carry`);
    const bytes = fromHex(tx);
    if (bytes.length !== record.bytes.length || toHex(sha256(bytes)) !== record.bytes.sha256) {
      bad(`ledger[${i}].bytes`, `does not describe the archived transaction ${id}: its SHA-256 or length differs`);
    }
  });
  return value as WalletPayload;
}

/** The plaintext a container seals: the payload as canonical JSON (§4.2), UTF-8, no byte order mark, no trailing newline. The buffer holds secrets: zero it after use. */
export function walletPayloadBytes(payload: WalletPayload): Uint8Array {
  const valid = validateWalletPayload(payload);
  let text: string;
  try {
    text = canonicalJson(valid);
  } catch (error) {
    fail("CONTAINER_PAYLOAD", `the payload cannot be written as canonical JSON (${(error as Error).message})`);
  }
  const bytes = utf8Bytes(text);
  if (bytes.length > MAX_PAYLOAD_BYTES) fail("CONTAINER_ARGUMENT", `the payload is ${bytes.length} bytes; a container carries at most ${MAX_PAYLOAD_BYTES}`);
  return bytes;
}

/** Steps (4) and (5): the decrypted plaintext must be well-formed UTF-8, JSON, a valid payload, and byte for byte the canonical form of itself, so a duplicate or unsorted key is refused instead of being resolved by chance. */
function parsePayload(plaintext: Uint8Array): WalletPayload {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } catch {
    fail("CONTAINER_PAYLOAD", "the decrypted payload is not well-formed UTF-8");
  }
  // The decoder would silently drop a byte order mark; the payload is UTF-8 without one.
  if (plaintext[0] === 0xef && plaintext[1] === 0xbb && plaintext[2] === 0xbf) fail("CONTAINER_PAYLOAD", "the decrypted payload starts with a byte order mark");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("CONTAINER_PAYLOAD", "the decrypted payload is not JSON");
  }
  const payload = validateWalletPayload(parsed);
  let canonical: string;
  try {
    canonical = canonicalJson(payload);
  } catch (error) {
    fail("CONTAINER_PAYLOAD", `the decrypted payload is not canonical JSON (${(error as Error).message})`);
  }
  if (canonical !== text) fail("CONTAINER_PAYLOAD", "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form");
  return payload;
}

// ---- Sealing and opening ------------------------------------------------------------------------------------------

/** Everything a seal draws from the operating system. INTERNAL: `test-support/wallet-container.ts`, which reproduces the published vectors, is the only other caller. */
export interface SealMaterial {
  /** 16 bytes. Random at wallet setup; the same in every copy of one wallet. */
  fileId: Uint8Array;
  /** 32 bytes. The data key that seals the payload. */
  dataKey: Uint8Array;
  /** 16 bytes. Unique to the wrap. */
  kdfSalt: Uint8Array;
  /** 12 bytes. */
  wrapNonce: Uint8Array;
  /** 12 bytes. */
  payloadNonce: Uint8Array;
}

function randomMaterial(): SealMaterial {
  return { fileId: randomBytes(16), dataKey: randomBytes(DEK_BYTES), kdfSalt: randomBytes(16), wrapNonce: randomBytes(12), payloadNonce: randomBytes(12) };
}

function checkMaterial(material: SealMaterial): void {
  const sizes: [keyof SealMaterial, number][] = [["fileId", 16], ["dataKey", DEK_BYTES], ["kdfSalt", 16], ["wrapNonce", 12], ["payloadNonce", 12]];
  for (const [name, bytes] of sizes) {
    const value: unknown = material?.[name];
    if (!(value instanceof Uint8Array) || value.length !== bytes) fail("CONTAINER_ARGUMENT", `the seal material ${name} must be ${bytes} bytes`);
  }
}

/**
 * INTERNAL, TEST SUPPORT ONLY. The seal with every random byte chosen by the caller, so that the
 * published example of the specification (§9.1) is reproduced through the production code, byte for
 * byte. `sealWalletContainer` is this function fed by the operating system; it takes no material, so
 * no wallet code can choose its own, and wallet-container.test.ts reads the source and fails if any
 * file outside test-support/ but this one names this function. The material is copied, never altered.
 */
export async function sealWalletContainerWithMaterial(payload: WalletPayload, password: string, material: SealMaterial, options: { scryptN?: number } = {}): Promise<Uint8Array> {
  checkMaterial(material);
  const n = options.scryptN ?? SCRYPT_COST.n;
  if (!isPowerOfTwo(n) || n < MIN_SCRYPT_N || n > MAX_SCRYPT_N) fail("CONTAINER_ARGUMENT", `scrypt N must be a power of two between ${MIN_SCRYPT_N} and ${MAX_SCRYPT_N}, not ${n}`);
  // Everything that can be refused is refused before any buffer holding a secret exists.
  checkPassword(password);
  const plaintext = walletPayloadBytes(payload);
  const secret = passwordBytes(password);
  // The data key is copied: the caller's material is never touched, and the copy is zeroed below.
  const dataKey = new Uint8Array(material.dataKey);
  try {
    const wrapClear = concat(
      Uint8Array.of(WRAP_KIND_SCRYPT), writeLe(BigInt(KDF_SCRYPT), FIELD_BYTES.kdfId), writeLe(BigInt(n), FIELD_BYTES.scryptN),
      writeLe(BigInt(SCRYPT_COST.r), FIELD_BYTES.scryptR), writeLe(BigInt(SCRYPT_COST.p), FIELD_BYTES.scryptP),
      material.kdfSalt, material.wrapNonce,
    );
    // Wrap: AES-256-GCM(KEK, wrapNonce, DEK), associated data = the 45 clear bytes of the WRAP.
    const wrapKey = await deriveWrapKey(secret, material.kdfSalt, n, SCRYPT_COST.r, SCRYPT_COST.p);
    let wrapped: { ciphertext: Uint8Array; tag: Uint8Array };
    try {
      wrapped = sealAesGcm(wrapKey, material.wrapNonce, dataKey, wrapClear);
    } finally {
      zero(wrapKey);
    }
    const header = concat(
      MAGIC, writeLe(BigInt(WALLET_CONTAINER_FORMAT_VERSION), FIELD_BYTES.formatVersion), material.fileId,
      writeLe(BigInt(plaintext.length), FIELD_BYTES.payloadLength), Uint8Array.of(1),
      wrapClear, wrapped.ciphertext, wrapped.tag, material.payloadNonce,
    );
    // Payload seal: AES-256-GCM(DEK, payloadNonce, payload), associated data = every header byte before payloadTag.
    const sealed = sealAesGcm(dataKey, material.payloadNonce, plaintext, header);
    return concat(header, sealed.tag, sealed.ciphertext);
  } finally {
    zero(plaintext);
    zero(dataKey);
    zero(secret);
  }
}

/** What the production seal may be told: the file identifier of the wallet the file belongs to, and nothing else. */
export interface SealOptions {
  /** 16 bytes. The identifier the file must carry: the same in every copy of one wallet. Omitted: a new random one, as at wallet setup. */
  fileId?: Uint8Array;
}

/**
 * Seals a payload with a password into the bytes of a `.boxw` file (the password form). Every random
 * byte comes from the operating system, the file identifier excepted: it may be given so that the
 * device copy and every backup of one wallet carry the same one. The data key, the salt and both
 * nonces are new at every seal, so two seals of one wallet under one file identifier share no byte
 * of key material. The options are refused before anything is derived.
 */
export async function sealWalletContainer(payload: WalletPayload, password: string, options: SealOptions = {}): Promise<Uint8Array> {
  let fileId: Uint8Array | null = null;
  if (options === null || typeof options !== "object" || Array.isArray(options)) fail("CONTAINER_ARGUMENT", "the seal options must be an object");
  for (const key of Object.keys(options)) {
    if (key !== "fileId") fail("CONTAINER_ARGUMENT", `unknown seal option ${key}: a seal is told its file identifier and nothing else`);
  }
  if (options.fileId !== undefined) {
    if (!(options.fileId instanceof Uint8Array) || options.fileId.length !== 16) fail("CONTAINER_ARGUMENT", "the file identifier must be 16 bytes");
    fileId = new Uint8Array(options.fileId);
  }
  const material = randomMaterial();
  if (fileId !== null) material.fileId = fileId;
  return sealWalletContainerWithMaterial(payload, password, material);
}

/** Step (4): open the payload under the data key, parse it, and wipe the plaintext whatever happens. */
function openPayload(header: Header, dataKey: Uint8Array): WalletPayload {
  let plaintext: Uint8Array;
  try {
    plaintext = openAesGcm(dataKey, header.payloadNonce, header.ciphertext, header.payloadTag, header.aad);
  } catch {
    fail("CONTAINER_DAMAGED", "damaged file: the payload does not authenticate");
  }
  try {
    return parsePayload(plaintext);
  } finally {
    zero(plaintext);
  }
}

/**
 * Steps (1) to (4) of the opening order for the password form. The header is checked before the
 * password derives anything; both tags are verified; the payload is validated. A wrong password, a
 * damaged byte, an unknown version, a parameter out of range or a malformed payload throws
 * WalletContainerError and returns nothing. `file` is read, never altered. With `keepKey` the data
 * key is handed to the caller instead of being wiped: from then on that caller owns the buffer.
 */
async function openWithPassword(file: Uint8Array, password: string, keepKey: boolean): Promise<{ payload: WalletPayload; dataKey: Uint8Array }> {
  const header = parseHeader(file);
  const wrap = header.wrap;
  if (wrap === null) fail("CONTAINER_FORMAT", "this backup is sealed under shares (wrap count 0): it opens with its data key, not with a password");
  checkPassword(password);
  const secret = passwordBytes(password);
  try {
    const wrapKey = await deriveWrapKey(secret, wrap.kdfSalt, wrap.n, wrap.r, wrap.p);
    let dataKey: Uint8Array;
    try {
      try {
        dataKey = openAesGcm(wrapKey, wrap.nonce, wrap.wrappedDek, wrap.tag, wrap.clear);
      } catch {
        fail("CONTAINER_PASSWORD", "wrong password or damaged file: the sealed data key does not open");
      }
    } finally {
      zero(wrapKey);
    }
    let payload: WalletPayload;
    try {
      payload = openPayload(header, dataKey);
    } catch (error) {
      // Nobody will receive this key.
      zero(dataKey);
      throw error;
    }
    if (!keepKey) zero(dataKey);
    return { payload, dataKey };
  } finally {
    zero(secret);
  }
}

/**
 * Opens the password form of a wallet backup and returns its payload. The header is checked before the
 * password derives anything; both tags are verified; the payload is validated. A wrong password, a
 * damaged byte, an unknown version, a parameter out of range or a malformed payload throws
 * WalletContainerError and returns nothing. `file` is read, never altered. Every key buffer,
 * the data key included, is zeroed before this returns or throws.
 */
export async function openWalletContainer(file: Uint8Array, password: string): Promise<WalletPayload> {
  return (await openWithPassword(file, password, false)).payload;
}

/** How many bytes of a password-form file come before its payload nonce: magic, format version, file identifier, payload length, wrap count and the WRAP. */
export const WRAP_HEADER_BYTES = WRAPPED.payloadNonce;

/** What `openWalletContainerSession` returns: the wallet, and what writes the next file of that wallet under the wrap this file already has (§5.2 step 3). */
export interface WalletContainerSession {
  payload: WalletPayload;
  /**
   * 32 bytes. The data key the file's payload is sealed under. THE CALLER OWNS THIS BUFFER: it is
   * NOT zeroed here, and the caller must zero it when its session ends.
   */
  dataKey: Uint8Array;
  /** A copy of the file's first `WRAP_HEADER_BYTES` bytes. Public bytes: no secret is in them. The payload length in them is rewritten at every re-seal. */
  wrapHeader: Uint8Array;
}

/**
 * Opens the password form exactly as `openWalletContainer` does, and additionally hands back what
 * lets the caller write the next file of this wallet with no password and no key derivation: the
 * data key and the wrap header (§5.2 step 3), for `sealWalletPayloadUnderKey`.
 *
 * THE DATA KEY IS NOT ZEROED HERE. The caller owns that buffer from the moment this returns, and
 * zeroes it when its session ends. When this throws, no key of this opening is left alive: the
 * password bytes, the wrap key and the plaintext are wiped on every path, as always. `file` is
 * read, never altered.
 */
export async function openWalletContainerSession(file: Uint8Array, password: string): Promise<WalletContainerSession> {
  const opened = await openWithPassword(file, password, true);
  return { payload: opened.payload, dataKey: opened.dataKey, wrapHeader: new Uint8Array(file.subarray(0, WRAP_HEADER_BYTES)) };
}

/**
 * Opens the sealed-share form (wrap count 0) with the data key that two shares rebuild (§4.5). The
 * key is copied and the copy is zeroed: the caller keeps its own buffer and zeroes it. The same
 * refusals as `openWalletContainer`, with CONTAINER_DAMAGED for a key that did not seal the file.
 */
export async function openWalletContainerWithKey(file: Uint8Array, dataKey: Uint8Array): Promise<WalletPayload> {
  const header = parseHeader(file);
  if (header.wrap !== null) fail("CONTAINER_FORMAT", "this backup is sealed by a password (wrap count 1): it opens with the password, not with a data key");
  if (!(dataKey instanceof Uint8Array) || dataKey.length !== DEK_BYTES) fail("CONTAINER_ARGUMENT", `the data key must be ${DEK_BYTES} bytes`);
  const key = new Uint8Array(dataKey);
  try {
    return openPayload(header, key);
  } finally {
    zero(key);
  }
}

/**
 * A wrap header is held to the checks a reader makes of a file's clear bytes, on a one-byte probe
 * file built from it: a file written under it must be one this reader accepts.
 */
function checkWrapHeader(wrapHeader: Uint8Array): void {
  if (!(wrapHeader instanceof Uint8Array) || wrapHeader.length !== WRAP_HEADER_BYTES) {
    fail("CONTAINER_ARGUMENT", `the wrap header must be the ${WRAP_HEADER_BYTES} bytes of a password-form file that come before its payload nonce`);
  }
  const probe = concat(wrapHeader, new Uint8Array(TAIL_BYTES + 1));
  probe.set(writeLe(1n, FIELD_BYTES.payloadLength), WRAPPED.payloadLength);
  try {
    parseHeader(probe);
  } catch (error) {
    if (!(error instanceof WalletContainerError)) throw error;
    fail("CONTAINER_ARGUMENT", `the wrap header is not a password form's: ${error.message.replace(/^wallet container: /, "")}`);
  }
}

/**
 * Production. Writes the next file of a wallet whose data key and wrap header the caller holds
 * (§5.2 step 3): a fresh payload nonce, the payload encrypted and tagged under the SAME data key,
 * and the SAME wrap in front, so the file opens with the owner's password like any other.
 *
 *   file = wrapHeader (its payload length set to the new payload's) ‖ payload nonce ‖ payload tag ‖ ciphertext
 *
 * There is no password here and no key derivation. The caller's key and wrap header are read, never
 * altered, never zeroed; the plaintext and the copy of the key made here are wiped. An invalid
 * payload, a key of another length or a wrap header that is not a password form's is refused with
 * WalletContainerError before anything is encrypted.
 */
export function sealWalletPayloadUnderKey(payload: WalletPayload, dataKey: Uint8Array, wrapHeader: Uint8Array): Uint8Array {
  if (!(dataKey instanceof Uint8Array) || dataKey.length !== DEK_BYTES) fail("CONTAINER_ARGUMENT", `the data key must be ${DEK_BYTES} bytes`);
  checkWrapHeader(wrapHeader);
  const plaintext = walletPayloadBytes(payload);
  const key = new Uint8Array(dataKey);
  try {
    const header = concat(wrapHeader, randomBytes(FIELD_BYTES.payloadNonce));
    header.set(writeLe(BigInt(plaintext.length), FIELD_BYTES.payloadLength), WRAPPED.payloadLength);
    // The same payload seal as every file: AES-256-GCM(DEK, payloadNonce, payload), associated data = every header byte before payloadTag.
    const sealed = sealAesGcm(key, header.subarray(WRAPPED.payloadNonce), plaintext, header);
    return concat(header, sealed.tag, sealed.ciphertext);
  } finally {
    zero(plaintext);
    zero(key);
  }
}

/**
 * Opens the payload of a wallet file under a data key the caller already holds, whichever form the
 * file is: the clear bytes are checked as every reader checks them, then the payload is decrypted,
 * which authenticates every header byte too. No password and no derivation. This is how a caller
 * proves a file it has just written under its own key. The caller's key is copied and the copy is
 * wiped; `file` is never altered. A key that did not seal the file throws CONTAINER_DAMAGED, as
 * does one changed byte anywhere.
 */
export function openWalletPayloadUnderKey(file: Uint8Array, dataKey: Uint8Array): WalletPayload {
  const header = parseHeader(file);
  if (!(dataKey instanceof Uint8Array) || dataKey.length !== DEK_BYTES) fail("CONTAINER_ARGUMENT", `the data key must be ${DEK_BYTES} bytes`);
  const key = new Uint8Array(dataKey);
  try {
    return openPayload(header, key);
  } finally {
    zero(key);
  }
}

/**
 * The file identifier a file CLAIMS to carry: the 16 bytes of it in the clear, as a copy, or null
 * where the bytes are too short to hold one or do not start with the magic. Nothing else is checked
 * and nothing is derived. Those bytes are not authenticated: only opening the file proves what it is.
 */
export function walletContainerFileId(file: Uint8Array): Uint8Array | null {
  if (!(file instanceof Uint8Array)) fail("CONTAINER_ARGUMENT", "a wallet backup is bytes (a Uint8Array)");
  const end = PREFIX.fileId + FIELD_BYTES.fileId;
  if (file.length < end) return null;
  for (let i = 0; i < MAGIC.length; i++) {
    if (file[i] !== MAGIC[i]) return null;
  }
  return new Uint8Array(file.subarray(PREFIX.fileId, end));
}

// ---- Files --------------------------------------------------------------------------------------------------------

function syncDirectory(dir: string): void {
  // Windows does not support fsync on directories; the file's own fsync remains mandatory.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a file so that its name only ever names a complete file: a temporary file in the same
 * directory, opened exclusively with mode 0600; write; fsync; rename over the target; fsync the
 * directory. On any failure the temporary file is removed and the old file is left as it was.
 */
export function atomicWrite(path: string, data: Uint8Array | string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.tmp-${randomUUID()}`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    syncDirectory(dir);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* nothing to clean */
    }
    throw error;
  }
}
