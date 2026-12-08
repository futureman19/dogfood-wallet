import { randomBytes } from "node:crypto";
import { isHex32, toHex } from "./bytes";
import { BackupError } from "./kdf";

// Shamir secret sharing over GF(2^8) (the AES polynomial x^8 + x^4 + x^3 + x + 1): an optional 2-of-3
// split of a backup key. Any 2 shares rebuild the key; one share reveals nothing about it. The shares
// backup.ts hands out are sealed under the password first (kdf.ts), so a custodian alone cannot read one.

export const GF_POLYNOMIAL = 0x11b;
export const SHARE_THRESHOLD = 2;
export const SHARE_TOTAL = 3;
export const MAX_SHARES = 255;

/** Multiplication in GF(2^8), Russian peasant reduction. */
export function gfMul(a: number, b: number): number {
  let product = 0;
  let x = a;
  let y = b;
  while (y > 0) {
    if (y & 1) product ^= x;
    x <<= 1;
    if (x & 0x100) x ^= GF_POLYNOMIAL;
    y >>= 1;
  }
  return product;
}

export function gfPow(base: number, exponent: number): number {
  let result = 1;
  for (let i = 0; i < exponent; i++) result = gfMul(result, base);
  return result;
}

/** Multiplicative inverse by brute force: 255 multiplications at most, exact, no extended-Euclid edge cases. */
export function gfInv(a: number): number {
  if (a === 0) throw new BackupError("BACKUP_SHARES", "zero has no inverse in GF(2^8)");
  for (let b = 1; b < 256; b++) if (gfMul(a, b) === 1) return b;
  throw new BackupError("BACKUP_SHARES", "no inverse found");
}

export function gfAdd(a: number, b: number): number {
  return a ^ b;
}

export function gfDiv(a: number, b: number): number {
  return gfMul(a, gfInv(b));
}

export interface Share {
  /** 1..255, never 0 (a share at x = 0 would be the secret). */
  index: number;
  /** One GF(2^8) element per key byte, same length as the key. */
  value: string;
}

export interface SplitOptions {
  threshold?: number;
  total?: number;
  /** Deterministic randomness for tests: one byte per call. A real split uses node:crypto. */
  random?: (length: number) => Uint8Array;
}

/**
 * Splits a 32-byte key into `total` shares, `threshold` of which rebuild it: a random polynomial of
 * degree threshold - 1 per byte, f(0) = the key byte, share i = f(i).
 */
export function splitKey(key: Uint8Array, options: SplitOptions = {}): Share[] {
  const threshold = options.threshold ?? SHARE_THRESHOLD;
  const total = options.total ?? SHARE_TOTAL;
  const random = options.random ?? ((length: number) => Uint8Array.from(randomBytes(length)));
  if (key.length !== 32) throw new BackupError("BACKUP_SHARES", "a backup key is 32 bytes");
  if (!Number.isInteger(threshold) || !Number.isInteger(total) || threshold < 2 || total < threshold || total > MAX_SHARES) {
    throw new BackupError("BACKUP_SHARES", "shares need 2 <= threshold <= total <= 255");
  }
  // coefficients[c][byte] for c = 1..threshold-1; the constant term is the key itself
  const coefficients: Uint8Array[] = [];
  for (let c = 1; c < threshold; c++) coefficients.push(random(32));
  const shares: Share[] = [];
  for (let x = 1; x <= total; x++) {
    const value = new Uint8Array(32);
    for (let byte = 0; byte < 32; byte++) {
      let y = key[byte]!;
      for (let c = 1; c < threshold; c++) y = gfAdd(y, gfMul(coefficients[c - 1]![byte]!, gfPow(x, c)));
      value[byte] = y;
    }
    shares.push({ index: x, value: toHex(value) });
  }
  return shares;
}

/** Lagrange interpolation at x = 0 over exactly `threshold` distinct shares. */
export function combineKey(shares: Share[], threshold = SHARE_THRESHOLD): Uint8Array {
  if (!Array.isArray(shares) || shares.length < threshold) throw new BackupError("BACKUP_SHARES", `${threshold} shares are required, ${shares?.length ?? 0} given`);
  const chosen = shares.slice(0, threshold);
  const seen = new Set<number>();
  for (const share of chosen) {
    if (!Number.isInteger(share.index) || share.index < 1 || share.index > MAX_SHARES) throw new BackupError("BACKUP_SHARES", "a share index is 1..255");
    if (seen.has(share.index)) throw new BackupError("BACKUP_SHARES", "the same share was given twice");
    if (!isHex32(share.value)) throw new BackupError("BACKUP_SHARES", "a share is 32 bytes of hex");
    seen.add(share.index);
  }
  const xs = chosen.map((share) => share.index);
  const key = new Uint8Array(32);
  for (let byte = 0; byte < 32; byte++) {
    let sum = 0;
    for (let i = 0; i < threshold; i++) {
      // Lagrange basis at 0: product over j != i of x_j / (x_j + x_i)   (subtraction is XOR in GF(2^8))
      let weight = 1;
      for (let j = 0; j < threshold; j++) {
        if (j !== i) weight = gfMul(weight, gfDiv(xs[j]!, gfAdd(xs[j]!, xs[i]!)));
      }
      sum = gfAdd(sum, gfMul(parseInt(chosen[i]!.value.slice(byte * 2, byte * 2 + 2), 16), weight));
    }
    key[byte] = sum;
  }
  return key;
}

/** Shares as they travel in a file or a message, checked: index 1..255, 32 bytes of hex. */
export function sharesFromJson(value: unknown): Share[] {
  if (!Array.isArray(value)) throw new BackupError("BACKUP_SHARES", "shares must be a list");
  return value.map((share) => {
    const s = share as Partial<Share> | null;
    if (!s || !Number.isInteger(s.index) || typeof s.value !== "string") throw new BackupError("BACKUP_SHARES", "malformed share");
    return { index: s.index as number, value: s.value.toLowerCase() };
  });
}

export function sharesToJson(shares: Share[]): unknown {
  return shares.map((share) => ({ index: share.index, value: share.value }));
}
