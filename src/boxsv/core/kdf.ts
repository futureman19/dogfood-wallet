import { createDecipheriv, createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { toHex, zero } from "./bytes";

// Password key derivation and authenticated sealing for the Lamport key backup (backup.ts).
//
// PBKDF2-HMAC-SHA-256 (OWASP's 600,000 iterations) derives a 256-bit key from a password; AES-256-GCM
// seals the secret. Both come from node:crypto, as the repo's vault.ts does: @bsv/sdk's `Hash.pbkdf2`
// is a deprecated SHA-512-only BIP39 helper, not a password KDF. Wrong password or a damaged backup
// fails the GCM tag check: `open` throws and never returns key material.

export const KDF_NAME = "pbkdf2-sha256";
export const KDF_ITERATIONS = 600_000;
export const MIN_KDF_ITERATIONS = 1_000;
export const MAX_KDF_ITERATIONS = 10_000_000;
export const SALT_BYTES = 16;
export const KEY_BYTES = 32;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;

export class BackupError extends Error {
  readonly code: "BACKUP_ARGUMENT" | "BACKUP_SEALED" | "BACKUP_SHARES";
  constructor(code: "BACKUP_ARGUMENT" | "BACKUP_SEALED" | "BACKUP_SHARES", message: string) {
    super(`backup: ${message}`);
    this.code = code;
  }
}

/** One spelling per password: Unicode composed form (NFKC). The same password typed on two keyboards derives one key. */
export function normalizePassword(password: string): string {
  if (typeof password !== "string" || password.length === 0) throw new BackupError("BACKUP_ARGUMENT", "a non-empty password is required");
  return password.normalize("NFKC");
}

export function checkIterations(iterations: number): void {
  if (!Number.isInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
    throw new BackupError("BACKUP_ARGUMENT", `KDF iterations must be an integer between ${MIN_KDF_ITERATIONS} and ${MAX_KDF_ITERATIONS}`);
  }
}

export function deriveKey(password: string, salt: Uint8Array, iterations = KDF_ITERATIONS): Uint8Array {
  checkIterations(iterations);
  if (!(salt instanceof Uint8Array) || salt.length !== SALT_BYTES) throw new BackupError("BACKUP_ARGUMENT", `the KDF salt must be ${SALT_BYTES} bytes`);
  return Uint8Array.from(pbkdf2Sync(Buffer.from(normalizePassword(password), "utf8"), Buffer.from(salt), iterations, KEY_BYTES, "sha256"));
}

export interface Sealed {
  iv: string;
  ciphertext: string;
  tag: string;
}

export function seal(key: Uint8Array, plaintext: Uint8Array, iv = Uint8Array.from(randomBytes(IV_BYTES))): Sealed {
  if (key.length !== KEY_BYTES) throw new BackupError("BACKUP_ARGUMENT", `the sealing key must be ${KEY_BYTES} bytes`);
  if (iv.length !== IV_BYTES) throw new BackupError("BACKUP_ARGUMENT", `the nonce must be ${IV_BYTES} bytes`);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return { iv: toHex(iv), ciphertext: toHex(Uint8Array.from(ciphertext)), tag: toHex(Uint8Array.from(cipher.getAuthTag())) };
}

/** Authenticated decryption. A wrong key (wrong password, wrong shares) or one flipped bit throws. */
export function open(key: Uint8Array, sealed: Sealed): Uint8Array {
  if (key.length !== KEY_BYTES) throw new BackupError("BACKUP_ARGUMENT", `the sealing key must be ${KEY_BYTES} bytes`);
  if (!/^[0-9a-f]{24}$/.test(sealed.iv ?? "") || !/^[0-9a-f]{32}$/.test(sealed.tag ?? "") || typeof sealed.ciphertext !== "string" || sealed.ciphertext.length % 2 !== 0 || !/^[0-9a-f]*$/.test(sealed.ciphertext)) {
    throw new BackupError("BACKUP_SEALED", "the sealed record is malformed");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(sealed.iv, "hex"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "hex"));
    return Uint8Array.from(Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "hex")), decipher.final()]));
  } catch {
    throw new BackupError("BACKUP_SEALED", "wrong password, wrong shares or a damaged backup");
  }
}

export function newSalt(): Uint8Array {
  return Uint8Array.from(randomBytes(SALT_BYTES));
}

/** Zeroises every key buffer it is given. Callers own their copies; this is the only place keys die. */
export function destroyKey(...keys: Uint8Array[]): void {
  for (const key of keys) zero(key);
}
