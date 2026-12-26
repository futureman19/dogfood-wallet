// The DISPOSABLE issuer wallet of the dry run: one sealed file in the workdir, never funded, deleted
// with the workdir. It holds two secrets of the mint: the ordinary pay key that pays every
// transaction (deposits, seals, lists) and the 32-byte boxSeed every Box key of the issuer's wallet is
// derived from (`deriveBoxKey`), exactly as a buyer's wallet derives its keys.
//
// THIS IS NOT THE PRODUCT'S WALLET BACKUP. The product's container is `.boxw`
// (src/boxsv/core/wallet-container.ts, design/issue42/derived-keys-spec.md section 4); this file
// neither reads nor writes it and carries its own magic, so nobody mistakes a dry-run file for a wallet.
//
//   FILE = MAGIC "BOXSV-MINT-DISPOSABLE" (22 B) ‖ formatVersion u16le ‖ kdfSalt(16) ‖ iv(12) ‖ ciphertext ‖ tag(16)
//
// plaintext = canonicalJson({ format: "boxsv-mint-disposable-wallet", version: 1, payKey: hex32, boxSeed: hex32, createdAt })
// key       = PBKDF2-HMAC-SHA-256(NFKC(password), kdfSalt, 600,000 iterations)   (the wallet core's kdf.ts)
// seal      = AES-256-GCM with every clear header byte as associated data (a header field cannot be changed)
//
// The order of opening is the rule: header, then the tag, then the payload is validated and
// re-serialised to the very bytes it came as. Nothing is returned before all of that, and every secret
// buffer is zeroed in a `finally` on every path.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PrivateKey, Utils } from "@bsv/sdk";
import { canonicalJson, concat, fromHex, isHex32, sha256, toHex, utf8, writeLe, zero } from "../../../src/boxsv/core/bytes";
import { hash160Of } from "../../../src/boxsv/core/build";
import { deriveKeyId } from "../../../src/boxsv/core/derive";
import { KDF_ITERATIONS, deriveKey } from "../../../src/boxsv/core/kdf";

export const WALLET_MAGIC = "BOXSV-MINT-DISPOSABLE";
/** Deliberately not `.boxw`: a dry-run wallet is no wallet backup. */
export const WALLET_EXTENSION = ".disposable";
export const WALLET_FORMAT_VERSION = 1;
export const PAYLOAD_FORMAT = "boxsv-mint-disposable-wallet";
export const PASSWORD_FILE = "password.txt";
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const MAGIC_BYTES = utf8(WALLET_MAGIC).length;
const HEADER_BYTES = MAGIC_BYTES + 2 + 16 + 12;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** base58-check version bytes of a BSV P2PKH address. */
const PREFIX = { mainnet: 0x00, testnet: 0x6f } as const;

export type WalletCode = "WALLET_ARGUMENT" | "WALLET_FORMAT" | "WALLET_PASSWORD" | "WALLET_PAYLOAD" | "WALLET_EXISTS" | "WALLET_MISSING";

export class WalletRefused extends Error {
  readonly code: WalletCode;
  constructor(code: WalletCode, message: string) {
    super(message);
    this.name = "WalletRefused";
    this.code = code;
  }
}

function refuse(code: WalletCode, message: string): never {
  throw new WalletRefused(code, message);
}

export function walletPath(workdir: string): string {
  return join(workdir, `issuer${WALLET_EXTENSION}`);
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
  if (bytes.length !== KEY_BYTES) refuse("WALLET_PAYLOAD", "the pay key must be 32 bytes");
  const words = Array.from(bytes);
  try {
    return new PrivateKey(words, 10, "be", "error");
  } finally {
    words.fill(0);
    zero(bytes);
  }
}

/** The P2PKH address of a key on a network, decoded again and checked against the key's hash160. */
export function addressOf(key: PrivateKey, network: "mainnet" | "testnet"): string {
  const address = key.toAddress(network);
  const decoded = Utils.fromBase58Check(address) as { prefix?: unknown; data?: unknown };
  const { prefix, data } = decoded;
  if (!Array.isArray(prefix) || prefix.length !== 1 || prefix[0] !== PREFIX[network] || !Array.isArray(data) || data.length !== 20) {
    refuse("WALLET_PAYLOAD", "the pay key does not produce a BSV P2PKH address");
  }
  if (toHex(Uint8Array.from(data as number[])) !== hash160Of(key)) refuse("WALLET_PAYLOAD", "the address does not belong to the pay key");
  return address;
}

function openAesGcm(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array): Uint8Array {
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag));
  return Uint8Array.from(Buffer.concat([decipher.update(Buffer.from(ciphertext)), decipher.final()]));
}

function sealAesGcm(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): { ciphertext: Uint8Array; tag: Uint8Array } {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Uint8Array.from(Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]));
  return { ciphertext, tag: Uint8Array.from(cipher.getAuthTag()) };
}

function parsePayload(plain: Uint8Array, createdAtMustBe?: string): { payKey: Uint8Array; boxSeed: Uint8Array } {
  const text = Buffer.from(plain).toString("utf8");
  let value: unknown;
  try { value = JSON.parse(text); } catch { refuse("WALLET_PAYLOAD", "the sealed payload is not JSON"); }
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || Array.isArray(record)) refuse("WALLET_PAYLOAD", "the sealed payload is not a record");
  if (Object.keys(record).sort().join(",") !== "boxSeed,createdAt,format,payKey,version") refuse("WALLET_PAYLOAD", "the sealed payload has an unknown or a missing field");
  if (record.format !== PAYLOAD_FORMAT || record.version !== WALLET_FORMAT_VERSION) refuse("WALLET_PAYLOAD", "the sealed payload is not a version-1 disposable wallet");
  if (typeof record.createdAt !== "string" || !ISO_UTC.test(record.createdAt)) refuse("WALLET_PAYLOAD", "the sealed payload has no creation time");
  if (!isHex32(record.payKey) || !isHex32(record.boxSeed)) refuse("WALLET_PAYLOAD", "the sealed payload does not hold a 32-byte pay key and a 32-byte box seed");
  if (canonicalJson(record) !== text) refuse("WALLET_PAYLOAD", "the sealed payload is not in its canonical form");
  return { payKey: fromHex(record.payKey), boxSeed: fromHex(record.boxSeed) };
}

/** Creates the disposable issuer wallet in `workdir`. Never replaces an existing one: use a new workdir. */
export function createWallet(workdir: string, password: string): { file: string; payHash160: string } {
  if (typeof password !== "string" || password.length === 0) refuse("WALLET_ARGUMENT", "a non-empty password is required");
  const file = walletPath(workdir);
  if (existsSync(file)) refuse("WALLET_EXISTS", `a disposable wallet already exists at ${file}: it is never replaced (a wallet is one identity; use a new workdir)`);
  mkdirSync(workdir, { recursive: true });
  const payKey = newPrivateKeyBytes();
  const boxSeed = new Uint8Array(randomBytes(KEY_BYTES));
  const salt = new Uint8Array(randomBytes(16));
  const iv = new Uint8Array(randomBytes(12));
  const header = concat(utf8(WALLET_MAGIC), writeLe(BigInt(WALLET_FORMAT_VERSION), 2), salt, iv);
  const plain = utf8(canonicalJson({ format: PAYLOAD_FORMAT, version: WALLET_FORMAT_VERSION, payKey: toHex(payKey), boxSeed: toHex(boxSeed), createdAt: new Date().toISOString() }));
  let key: Uint8Array | null = null;
  let sealed: { ciphertext: Uint8Array; tag: Uint8Array };
  try {
    key = deriveKey(password, salt, KDF_ITERATIONS);
    sealed = sealAesGcm(key, iv, header, plain);
  } finally {
    zero(payKey); zero(boxSeed); zero(plain);
    if (key) zero(key);
  }
  const bytes = concat(header, sealed.ciphertext, sealed.tag);
  // Written exclusively: the file is new or the command stops.
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  const check = openWallet(workdir, password);
  try {
    return { file, payHash160: check.hash160 };
  } finally {
    check.destroy();
  }
}

/** A wallet opened for one command. The caller calls `destroy()` in a `finally`. */
export interface OpenedWallet {
  readonly file: string;
  readonly key: PrivateKey;
  readonly boxSeed: Uint8Array;
  readonly hash160: string;
  /** The pay key's P2PKH address on the given network (mainnet-shaped for the fixture network 00). */
  readonly address: string;
  /** The key IDs of a line of this wallet: K(N, 0), K(N, 1), ... by compare only (deriveKeyId). */
  keyId(line: number, index: number): string;
  destroy(): void;
}

export function openWallet(workdir: string, password: string, network: "mainnet" | "testnet" = "mainnet"): OpenedWallet {
  const file = walletPath(workdir);
  let fileBytes: Uint8Array;
  try {
    fileBytes = new Uint8Array(readFileSync(file));
  } catch {
    return refuse("WALLET_MISSING", `there is no disposable issuer wallet in ${workdir}: run \`wallet create --workdir ${workdir}\` first`);
  }
  if (fileBytes.length < HEADER_BYTES + TAG_BYTES + 1) refuse("WALLET_FORMAT", "the file is too short to be a disposable wallet");
  if (toHex(fileBytes.subarray(0, MAGIC_BYTES)) !== toHex(utf8(WALLET_MAGIC))) {
    refuse("WALLET_FORMAT", "the file is not a disposable dry-run wallet: its header does not start with BOXSV-MINT-DISPOSABLE. This tool reads neither a .boxw wallet backup nor any other file");
  }
  const version = fileBytes[MAGIC_BYTES]! | (fileBytes[MAGIC_BYTES + 1]! << 8);
  if (version !== WALLET_FORMAT_VERSION) refuse("WALLET_FORMAT", `the file is a version ${version} disposable wallet; this tool reads version ${WALLET_FORMAT_VERSION} only`);
  const header = fileBytes.subarray(0, HEADER_BYTES);
  const salt = header.subarray(MAGIC_BYTES + 2, MAGIC_BYTES + 18);
  const iv = header.subarray(MAGIC_BYTES + 18, HEADER_BYTES);
  const ciphertext = fileBytes.subarray(HEADER_BYTES, fileBytes.length - TAG_BYTES);
  const tag = fileBytes.subarray(fileBytes.length - TAG_BYTES);
  const secrets: Uint8Array[] = [];
  let key: PrivateKey;
  let boxSeed: Uint8Array;
  let hash160: string;
  let address: string;
  try {
    const kek = deriveKey(password, salt, KDF_ITERATIONS);
    secrets.push(kek);
    let plain: Uint8Array;
    try {
      plain = openAesGcm(kek, iv, header, ciphertext, tag);
    } catch {
      return refuse("WALLET_PASSWORD", "wrong password, or the disposable wallet is damaged (the seal did not verify)");
    }
    secrets.push(plain);
    const parsed = parsePayload(plain);
    secrets.push(parsed.payKey, parsed.boxSeed);
    try {
      key = privateKeyFromBytes(parsed.payKey);
    } catch (error) {
      return refuse("WALLET_PAYLOAD", `the pay key is not a key: ${(error as Error).message}`);
    }
    // the wallet's own copy: the parsed bytes are zeroed by the finally below
    boxSeed = Uint8Array.from(parsed.boxSeed);
    hash160 = hash160Of(key);
    address = addressOf(key, network);
  } finally {
    for (const bytes of secrets) zero(bytes);
  }
  let destroyed = false;
  return {
    file, key, boxSeed, hash160, address,
    keyId: (line: number, index: number): string => {
      if (destroyed) throw new WalletRefused("WALLET_ARGUMENT", "the wallet was destroyed");
      // the one audited entry point of a key ID (derive.ts): compare only, never a secret
      return deriveKeyId(boxSeed, line, index);
    },
    destroy: () => {
      destroyed = true;
      zero(boxSeed);
    },
  };
}

/** The password file: read as the rehearsal does (one line, trimmed of its line ending). Created by `wallet create` when absent. */
export function readPasswordFile(path: string, createIfMissing: boolean): string {
  if (!existsSync(path)) {
    if (!createIfMissing) refuse("WALLET_ARGUMENT", `there is no password file at ${path}`);
    const generated = toHex(new Uint8Array(randomBytes(24)));
    writeFileSync(path, `${generated}\n`, { mode: 0o600, flag: "wx" });
    return generated;
  }
  const password = readFileSync(path, "utf8").replace(/\r?\n$/, "");
  if (password.length === 0) refuse("WALLET_ARGUMENT", `the password file ${path} is empty`);
  return password;
}

/** Public fingerprint of a wallet file: SHA-256 of its clear header. Never a secret. */
export function walletFingerprint(workdir: string): string | null {
  try {
    return toHex(sha256(new Uint8Array(readFileSync(walletPath(workdir))).subarray(0, HEADER_BYTES)));
  } catch {
    return null;
  }
}
