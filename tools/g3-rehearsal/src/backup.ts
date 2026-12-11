// The harness backup: one sealed file per test wallet, under the owner's password.
//
// THIS IS A HARNESS BACKUP, NOT THE PRODUCT'S `.boxw` FORMAT. The product's wallet container is
// `src/boxsv/core/wallet-container.ts` and this file neither reads nor writes it. The format is its own,
// small and strict, so that nobody mistakes a rehearsal file for a wallet backup:
//
//   FILE   = header ‖ ciphertext ‖ payloadTag(16)
//   header = MAGIC "G3-REHEARSAL-BACKUP" (19 B) ‖ formatVersion u16le ‖ walletId u8 ‖ scryptN u32le
//          ‖ scryptR u32le ‖ scryptP u32le ‖ kdfSalt(16) ‖ wrapNonce(12) ‖ wrappedDek(32) ‖ wrapTag(16)
//          ‖ payloadNonce(12) ‖ payloadLength u32le                                  (126 B)
//
// The payload is the canonical JSON of the wallet's secrets (the 32-byte ordinary testnet key, and for
// amy and ben the 32-byte boxSeed every Box key of that wallet is derived from), sealed with AES-256-GCM
// under a random data key. The data key is sealed under scrypt(NFKC(password), kdfSalt, N = 2^17,
// r = 8, p = 1). Every clear header byte is associated data: the key wrap is bound to the header with
// its own ciphertext and tag fields zeroed, the payload to the complete header, so no clear field can
// be changed without failing a tag.
//
// The order of opening is the rule: the whole header is checked BEFORE any derivation runs (a file
// cannot choose the cost of the key derivation it forces), then both tags are verified, then the payload
// is validated - exact fields, exact types, and re-serialised to the very bytes it came as. Nothing is
// returned before all of that, and every secret buffer is zeroed on the success path and in a `finally`
// on every failure path (a JavaScript runtime gives no guarantee that a copy is gone).
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrivateKey, Utils } from "@bsv/sdk";
import { canonicalJson, concat, fromHex, isHex32, toHex, utf8, writeLe, zero } from "../../../src/boxsv/core/bytes";
import { hash160Of } from "../../../src/boxsv/core/build";
import { HarnessRefused } from "./node";

export const WALLET_NAMES = ["issuer", "amy", "ben"] as const;
export type WalletName = (typeof WALLET_NAMES)[number];
const WALLET_IDS: Record<WalletName, number> = { issuer: 0, amy: 1, ben: 2 };

export const BACKUP_MAGIC = "G3-REHEARSAL-BACKUP";
/** Deliberately not `.boxw`: a harness backup is no wallet backup. */
export const BACKUP_EXTENSION = ".g3bak";
export const BACKUP_FORMAT_VERSION = 1;
/** scrypt N = 2^17, r = 8, p = 1: 128 MiB per guess. The values are written in every file and checked, never assumed. */
export const SCRYPT_COST = { n: 2 ** 17, r: 8, p: 1 } as const;
const KEY_BYTES = 32;
const TAG_BYTES = 16;
/** node:crypto refuses a maxmem of exactly the memory scrypt needs, so headroom is passed explicitly. */
const SCRYPT_MEMORY_HEADROOM = 64 * 1024 * 1024;
/** The base58-check version byte of a BSV testnet P2PKH address. */
const TESTNET_P2PKH_PREFIX = 0x6f;

const MAGIC_BYTES = utf8(BACKUP_MAGIC).length;
const LAYOUT = [
  ["formatVersion", 2], ["walletId", 1], ["scryptN", 4], ["scryptR", 4], ["scryptP", 4], ["kdfSalt", 16],
  ["wrapNonce", 12], ["wrappedDek", KEY_BYTES], ["wrapTag", TAG_BYTES], ["payloadNonce", 12], ["payloadLength", 4],
] as const;
type HeaderField = (typeof LAYOUT)[number][0];
const AT: Record<HeaderField, number> = (() => {
  const at: Record<string, number> = {};
  let offset = MAGIC_BYTES;
  for (const [name, size] of LAYOUT) {
    at[name] = offset;
    offset += size;
  }
  return at as Record<HeaderField, number>;
})();
const HEADER_BYTES = MAGIC_BYTES + LAYOUT.reduce((n, [, size]) => n + size, 0);
const MIN_FILE_BYTES = HEADER_BYTES + TAG_BYTES + 1;

const PAYLOAD_FORMAT = "g3-rehearsal-backup";
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

type BackupCode = "BACKUP_FORMAT" | "BACKUP_PASSWORD" | "BACKUP_PAYLOAD" | "BACKUP_MISSING";
function backupRefused(code: BackupCode, message: string): never {
  throw new HarnessRefused(code, message);
}

/** The secrets one wallet backup holds. The caller owns the buffers and zeroes them. */
export interface WalletSecrets {
  /** The 32-byte ordinary testnet key that pays the wallet's transactions. */
  payKey: Uint8Array;
  /** The 32-byte boxSeed of amy and ben; null for the issuer, which holds no Box key. */
  boxSeed: Uint8Array | null;
}

export function backupPath(workdir: string, wallet: WalletName): string {
  return join(workdir, `${wallet}${BACKUP_EXTENSION}`);
}

function readUint(file: Uint8Array, at: number, bytes: number): number {
  let value = 0;
  for (let i = bytes - 1; i >= 0; i--) value = value * 256 + (file[at + i] ?? 0);
  return value;
}

function sealAesGcm(key: Uint8Array, nonce: Uint8Array, associatedData: Uint8Array, plaintext: Uint8Array): { ciphertext: Uint8Array; tag: Uint8Array } {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(nonce));
  cipher.setAAD(Buffer.from(associatedData));
  const ciphertext = Uint8Array.from(Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]));
  return { ciphertext, tag: Uint8Array.from(cipher.getAuthTag()) };
}

function openAesGcm(key: Uint8Array, nonce: Uint8Array, associatedData: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array): Uint8Array {
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(nonce));
  decipher.setAAD(Buffer.from(associatedData));
  decipher.setAuthTag(Buffer.from(tag));
  return Uint8Array.from(Buffer.concat([decipher.update(Buffer.from(ciphertext)), decipher.final()]));
}

/** The password as the KDF takes it: NFKC, then UTF-8. One spelling per password. */
function kdfPassword(password: string): Uint8Array {
  if (typeof password !== "string" || password.length === 0) backupRefused("BACKUP_PASSWORD", "a non-empty password is required");
  return utf8(password.normalize("NFKC"));
}

function scryptKey(password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const { n, r, p } = SCRYPT_COST;
  return new Promise((resolve, reject) => {
    // The callback form runs on the runtime's thread pool, so the event loop is never blocked by it.
    scrypt(password, salt, KEY_BYTES, { N: n, r, p, maxmem: 128 * n * r * p + SCRYPT_MEMORY_HEADROOM }, (error, key) => {
      if (error) reject(new HarnessRefused("BACKUP_PASSWORD", `the password key could not be derived on this device (scrypt N = ${n} needs ${Math.round((128 * n * r * p) / 2 ** 20)} MiB): ${error.message}`));
      else resolve(new Uint8Array(key));
    });
  });
}

/** A fresh 32-byte scalar: never zero, never outside the curve order (refused, never reduced). */
export function newPrivateKeyBytes(): Uint8Array {
  for (;;) {
    const bytes = new Uint8Array(randomBytes(KEY_BYTES));
    const words = Array.from(bytes);
    try {
      // eslint-disable-next-line no-new
      new PrivateKey(words, 10, "be", "error");
      return bytes;
    } catch {
      zero(bytes);
    } finally {
      words.fill(0);
    }
  }
}

/** Exactly these 32 bytes as a key. `bytes` is zeroed before this returns. */
export function privateKeyFromBytes(bytes: Uint8Array): PrivateKey {
  if (bytes.length !== KEY_BYTES) backupRefused("BACKUP_PAYLOAD", "the ordinary key must be 32 bytes");
  const words = Array.from(bytes);
  try {
    return new PrivateKey(words, 10, "be", "error");
  } finally {
    words.fill(0);
    zero(bytes);
  }
}

function canonicalPayload(wallet: WalletName, secrets: WalletSecrets, createdAt: string): Uint8Array {
  const record: Record<string, string | number> = { format: PAYLOAD_FORMAT, version: 1, wallet, createdAt, payKey: toHex(secrets.payKey) };
  if (wallet !== "issuer") record.boxSeed = toHex(secrets.boxSeed!);
  return utf8(canonicalJson(record));
}

/** Seals a wallet's secrets under the password. Every salt, key and nonce is fresh randomness. */
export async function sealBackup(wallet: WalletName, secrets: WalletSecrets, password: string, createdAt: string): Promise<Uint8Array> {
  if (!WALLET_NAMES.includes(wallet)) backupRefused("BACKUP_FORMAT", `${wallet} is not a wallet of this harness`);
  if (secrets.payKey.length !== KEY_BYTES || (wallet === "issuer" ? secrets.boxSeed !== null : secrets.boxSeed?.length !== KEY_BYTES)) {
    backupRefused("BACKUP_FORMAT", "a backup holds a 32-byte ordinary key and, for amy and ben, a 32-byte boxSeed");
  }
  const salt = new Uint8Array(randomBytes(16));
  const wrapNonce = new Uint8Array(randomBytes(12));
  const payloadNonce = new Uint8Array(randomBytes(12));
  const dataKey = new Uint8Array(randomBytes(KEY_BYTES));
  const plain = canonicalPayload(wallet, secrets, createdAt);
  const headerWith = (wrappedDek: Uint8Array, wrapTag: Uint8Array): Uint8Array => concat(
    utf8(BACKUP_MAGIC), writeLe(BigInt(BACKUP_FORMAT_VERSION), 2), Uint8Array.of(WALLET_IDS[wallet]),
    writeLe(BigInt(SCRYPT_COST.n), 4), writeLe(BigInt(SCRYPT_COST.r), 4), writeLe(BigInt(SCRYPT_COST.p), 4),
    salt, wrapNonce, wrappedDek, wrapTag, payloadNonce, writeLe(BigInt(plain.length), 4),
  );
  const secret: Uint8Array[] = [dataKey, plain, kdfPassword(password)];
  try {
    const keyEncryptionKey = await scryptKey(secret[2]!, salt);
    secret.push(keyEncryptionKey);
    // The key wrap is bound to the header with its own ciphertext and tag fields zeroed.
    const wrap = sealAesGcm(keyEncryptionKey, wrapNonce, headerWith(new Uint8Array(KEY_BYTES), new Uint8Array(TAG_BYTES)), dataKey);
    const header = headerWith(wrap.ciphertext, wrap.tag);
    const payload = sealAesGcm(dataKey, payloadNonce, header, plain);
    return concat(header, payload.ciphertext, payload.tag);
  } finally {
    for (const bytes of secret) zero(bytes);
  }
}

/** The decrypted and validated secrets of one backup: fresh buffers the caller owns and zeroes. */
export interface OpenedSecrets {
  payKey: Uint8Array;
  boxSeed: Uint8Array | null;
  createdAt: string;
}

function parsePayload(plain: Uint8Array, wallet: WalletName): OpenedSecrets {
  const text = Buffer.from(plain).toString("utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    bad("the sealed payload is not the JSON of a harness backup");
  }
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || Array.isArray(record)) bad("the sealed payload is not a record");
  const fields = wallet === "issuer" ? ["createdAt", "format", "payKey", "version", "wallet"] : ["boxSeed", "createdAt", "format", "payKey", "version", "wallet"];
  if (Object.keys(record).sort().join(",") !== fields.join(",")) bad("the sealed payload has an unknown or a missing field");
  if (record.format !== PAYLOAD_FORMAT || record.version !== 1 || record.wallet !== wallet) bad("the sealed payload is not a version-1 backup of this wallet");
  if (typeof record.createdAt !== "string" || !ISO_UTC.test(record.createdAt)) bad("the sealed payload has no creation time");
  if (!isHex32(record.payKey)) bad("the sealed payload does not hold a 32-byte ordinary key");
  if (wallet !== "issuer" && !isHex32(record.boxSeed)) bad("the sealed payload does not hold a 32-byte boxSeed");
  if (canonicalJson(record) !== text) bad("the sealed payload is not in its canonical form");
  return { payKey: fromHex(record.payKey), boxSeed: wallet === "issuer" ? null : fromHex(record.boxSeed as string), createdAt: record.createdAt };
}

function bad(message: string): never {
  return backupRefused("BACKUP_PAYLOAD", message);
}

/**
 * Opens a harness backup. The header is checked in full before any key is derived; a wrong password or a
 * damaged file fails a tag and returns nothing.
 */
export async function openBackup(file: Uint8Array, wallet: WalletName, password: string): Promise<OpenedSecrets> {
  if (!WALLET_NAMES.includes(wallet)) backupRefused("BACKUP_FORMAT", `${wallet} is not a wallet of this harness`);
  if (file.length < MIN_FILE_BYTES) backupRefused("BACKUP_FORMAT", "the file is too short to be a harness backup");
  if (toHex(file.subarray(0, MAGIC_BYTES)) !== toHex(utf8(BACKUP_MAGIC))) {
    backupRefused("BACKUP_FORMAT", "the file is not a G3 rehearsal backup: its header does not start with G3-REHEARSAL-BACKUP. This harness reads neither the product's .boxw format nor any other file");
  }
  const version = readUint(file, AT.formatVersion, 2);
  if (version !== BACKUP_FORMAT_VERSION) backupRefused("BACKUP_FORMAT", `the file is a version ${version} harness backup; this harness reads version ${BACKUP_FORMAT_VERSION} only`);
  const holder = WALLET_NAMES[readUint(file, AT.walletId, 1)];
  if (holder !== wallet) backupRefused("BACKUP_FORMAT", `the file is the backup of ${holder ?? "no wallet of this harness"}, not of ${wallet}`);
  const cost = { n: readUint(file, AT.scryptN, 4), r: readUint(file, AT.scryptR, 4), p: readUint(file, AT.scryptP, 4) };
  if (cost.n !== SCRYPT_COST.n || cost.r !== SCRYPT_COST.r || cost.p !== SCRYPT_COST.p) {
    backupRefused("BACKUP_FORMAT", `the file asks for a scrypt cost of N = ${cost.n}, r = ${cost.r}, p = ${cost.p}; this harness seals with N = ${SCRYPT_COST.n}, r = ${SCRYPT_COST.r}, p = ${SCRYPT_COST.p} and derives nothing else`);
  }
  const payloadLength = readUint(file, AT.payloadLength, 4);
  if (payloadLength === 0 || HEADER_BYTES + payloadLength + TAG_BYTES !== file.length) backupRefused("BACKUP_FORMAT", "the file is not as long as its header says: it is truncated or carries extra bytes");

  const part = (name: HeaderField): Uint8Array => file.subarray(AT[name], AT[name] + LAYOUT.find(([field]) => field === name)![1]);
  const header = file.subarray(0, HEADER_BYTES);
  // The key wrap was bound to the header with its own ciphertext and tag fields zeroed: a wrap cannot
  // carry itself as associated data.
  const wrapAssociatedData = new Uint8Array(header);
  wrapAssociatedData.fill(0, AT.wrappedDek, AT.wrapTag + TAG_BYTES);
  const ciphertext = file.subarray(HEADER_BYTES, HEADER_BYTES + payloadLength);
  const payloadTag = file.subarray(HEADER_BYTES + payloadLength);
  const secret: Uint8Array[] = [];
  try {
    const password_ = kdfPassword(password);
    secret.push(password_);
    const keyEncryptionKey = await scryptKey(password_, part("kdfSalt"));
    secret.push(keyEncryptionKey);
    let dataKey: Uint8Array;
    try {
      dataKey = openAesGcm(keyEncryptionKey, part("wrapNonce"), wrapAssociatedData, part("wrappedDek"), part("wrapTag"));
    } catch {
      return backupRefused("BACKUP_PASSWORD", "wrong password, or the backup is damaged (the key wrap did not verify)");
    }
    secret.push(dataKey);
    let plain: Uint8Array;
    try {
      plain = openAesGcm(dataKey, part("payloadNonce"), header, ciphertext, payloadTag);
    } catch {
      return backupRefused("BACKUP_PASSWORD", "wrong password, or the backup is damaged (the sealed payload did not verify)");
    }
    secret.push(plain);
    return parsePayload(plain, wallet);
  } finally {
    for (const bytes of secret) zero(bytes);
  }
}

/** A wallet opened for one command: its ordinary key, its testnet address and, for amy and ben, its boxSeed. */
export interface OpenedWallet {
  readonly wallet: WalletName;
  readonly address: string;
  readonly hash160: string;
  readonly key: PrivateKey;
  readonly boxSeed: Uint8Array | null;
  /** Zeroes the seed. Call it in a `finally`; the command ends right after anyway (nothing is kept across commands). */
  destroy(): void;
}

/** The testnet P2PKH address of a key, decoded again and checked against the key's hash160. */
export function testnetAddress(key: PrivateKey): { address: string; hash160: string } {
  const address = key.toAddress("testnet");
  let decoded: { prefix?: unknown; data?: unknown };
  try {
    decoded = Utils.fromBase58Check(address) as { prefix: unknown; data: unknown };
  } catch {
    return backupRefused("BACKUP_PAYLOAD", "the key does not produce a base58-check address");
  }
  const { prefix, data } = decoded;
  if (!Array.isArray(prefix) || prefix.length !== 1 || prefix[0] !== TESTNET_P2PKH_PREFIX || !Array.isArray(data) || data.length !== 20) {
    backupRefused("BACKUP_PAYLOAD", "the key does not produce a BSV testnet P2PKH address");
  }
  const hash160 = toHex(Uint8Array.from(data as number[]));
  if (hash160 !== hash160Of(key)) backupRefused("BACKUP_PAYLOAD", "the address does not belong to the key");
  return { address, hash160 };
}

/** Opens one wallet's backup file from the workdir with the password. */
export async function openWallet(workdir: string, wallet: WalletName, password: string): Promise<OpenedWallet> {
  let file: Uint8Array;
  try {
    file = new Uint8Array(readFileSync(backupPath(workdir, wallet)));
  } catch {
    return backupRefused("BACKUP_MISSING", `there is no backup of ${wallet} in ${workdir}: run init first`);
  }
  const secrets = await openBackup(file, wallet, password);
  let key: PrivateKey;
  try {
    key = privateKeyFromBytes(secrets.payKey);
  } finally {
    zero(secrets.payKey);
  }
  const { address, hash160 } = testnetAddress(key);
  const boxSeed = secrets.boxSeed;
  return {
    wallet, address, hash160, key, boxSeed,
    destroy: () => {
      if (boxSeed) zero(boxSeed);
    },
  };
}
