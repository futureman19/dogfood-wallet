import { equalBytes, fromHex, randomBytes, sha256, toHex } from "./bytes";

// Lamport-256 one-time keys and signatures (design/issue42/G1.md byte contract, G2.md section 3).
//
// A key is 256 ordered pairs of 32-byte secrets. Public elements are SHA-256(secret), serialised
// (i,0),(i,1) for i = 0..255. Key ID = SHA-256(all 512 public elements). A signature reveals one
// 32-byte secret per digest bit, MSB first: bit i of the digest = bit (7 - i % 8) of byte i // 8.
//
// A Lamport signature is ONE-TIME: producing it reveals half the key. Nothing here persists or
// logs a secret; the private key has no serialisation, its inspect output is redacted and JSON
// encoding drops it. Encrypted backups live in backup.ts; durable use lives in ledger.ts.

export const LAMPORT_PAIRS = 256;
export const LAMPORT_SECRET_BYTES = LAMPORT_PAIRS * 2 * 32; // 16,384
export const LAMPORT_PUBLIC_BYTES = LAMPORT_PAIRS * 2 * 32; // 16,384
export const LAMPORT_SIGNATURE_BYTES = LAMPORT_PAIRS * 32; // 8,192

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/** Digest bit i, MSB first. */
export function digestBit(digest: Uint8Array, i: number): 0 | 1 {
  if (digest.length !== 32) throw new Error("Lamport digest must be 32 bytes");
  if (!Number.isInteger(i) || i < 0 || i >= LAMPORT_PAIRS) throw new Error("Lamport digest bit must be 0..255");
  return ((digest[i >>> 3]! >>> (7 - (i & 7))) & 1) as 0 | 1;
}

/** The 512 public elements of a secret buffer laid out as 256 × (secret0 ‖ secret1). */
export function publicElements(secrets: Uint8Array): Uint8Array {
  if (secrets.length !== LAMPORT_SECRET_BYTES) throw new Error(`Lamport secrets must be ${LAMPORT_SECRET_BYTES} bytes`);
  const out = new Uint8Array(LAMPORT_PUBLIC_BYTES);
  for (let i = 0; i < LAMPORT_PAIRS * 2; i++) {
    out.set(sha256(secrets.subarray(i * 32, i * 32 + 32)), i * 32);
  }
  return out;
}

export function keyIdOfPublic(elements: Uint8Array): string {
  if (elements.length !== LAMPORT_PUBLIC_BYTES) throw new Error(`Lamport public key must be ${LAMPORT_PUBLIC_BYTES} bytes`);
  return toHex(sha256(elements));
}

export class LamportPublicKey {
  readonly elements: Uint8Array;
  readonly keyId: string;

  constructor(elements: Uint8Array) {
    this.elements = new Uint8Array(elements);
    this.keyId = keyIdOfPublic(this.elements);
  }

  static fromHex(hex: string): LamportPublicKey {
    return new LamportPublicKey(fromHex(hex));
  }

  toHex(): string {
    return toHex(this.elements);
  }
}

export class LamportPrivateKey {
  #secrets: Uint8Array;
  readonly publicKey: LamportPublicKey;

  private constructor(secrets: Uint8Array, copy: boolean) {
    if (secrets.length !== LAMPORT_SECRET_BYTES) throw new Error(`Lamport secrets must be ${LAMPORT_SECRET_BYTES} bytes`);
    this.#secrets = copy ? new Uint8Array(secrets) : secrets;
    const pub = publicElements(this.#secrets);
    try {
      this.publicKey = new LamportPublicKey(pub);
    } finally {
      zero(pub);
    }
  }

  /**
   * A fresh key from the CSPRNG, for tests and for another party's key only: a wallet's own Box keys are
   * derived by `deriveBoxKey` (derive.ts), the one audited entry point of the derived-key scheme.
   */
  static generate(): LamportPrivateKey {
    return new LamportPrivateKey(randomBytes(LAMPORT_SECRET_BYTES), false);
  }

  /**
   * Deterministic key from a seed: secret[i][b] = SHA-256(seed ‖ i_be16 ‖ b), the expansion of the
   * committed cross-language vectors (vault/qps2/xlang/sign.py), unchanged. Throws unless the seed is
   * exactly 32 bytes. Every Box key a wallet holds is made here, from a 32-byte HKDF output that only
   * `deriveBoxKey` (derive.ts) supplies; the string-seed vectors use the test-support path instead.
   */
  static fromSeedBytes(seed: Uint8Array): LamportPrivateKey {
    if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("Lamport seed must be exactly 32 bytes");
    const out = new Uint8Array(LAMPORT_SECRET_BYTES);
    const frame = new Uint8Array(seed.length + 3);
    frame.set(seed);
    for (let i = 0; i < LAMPORT_PAIRS; i++) {
      frame[seed.length] = i >>> 8;
      frame[seed.length + 1] = i & 0xff;
      for (let b = 0; b < 2; b++) {
        frame[seed.length + 2] = b;
        out.set(sha256(frame), (i * 2 + b) * 32);
      }
    }
    zero(frame);
    return new LamportPrivateKey(out, false);
  }

  /**
   * A key restored from backup.ts: the 16,384 secret bytes of an existing key. Takes ownership and
   * zeroes the caller's buffer, so a restored secret exists in exactly one place.
   */
  static fromSecrets(secrets: Uint8Array): LamportPrivateKey {
    if (!(secrets instanceof Uint8Array) || secrets.length !== LAMPORT_SECRET_BYTES) throw new Error(`Lamport secrets must be ${LAMPORT_SECRET_BYTES} bytes`);
    const key = new LamportPrivateKey(secrets, true);
    zero(secrets);
    return key;
  }

  get keyId(): string {
    return this.publicKey.keyId;
  }

  /** A fresh copy of the secret bytes. The caller owns the copy and must zero it after use. */
  reveal(): Uint8Array {
    return new Uint8Array(this.#secrets);
  }

  /** Zeroes the 16,384 secret bytes and the 16,384 public elements of this key. The key ID stays: it is public. */
  destroy(): void {
    zero(this.#secrets);
    zero(this.publicKey.elements);
  }

  [INSPECT](): string {
    return `LamportPrivateKey(${this.publicKey.keyId})`;
  }

  toJSON(): undefined {
    return undefined;
  }
}

function zero(bytes: Uint8Array): void {
  bytes.fill(0);
}

/** One-time signature over a 32-byte digest: 256 revealed secrets in bit order (8,192 bytes). */
export function signDigest(digest: Uint8Array, secrets: Uint8Array): Uint8Array {
  if (secrets.length !== LAMPORT_SECRET_BYTES) throw new Error(`Lamport secrets must be ${LAMPORT_SECRET_BYTES} bytes`);
  const signature = new Uint8Array(LAMPORT_SIGNATURE_BYTES);
  for (let i = 0; i < LAMPORT_PAIRS; i++) {
    const at = (i * 2 + digestBit(digest, i)) * 32;
    signature.set(secrets.subarray(at, at + 32), i * 32);
  }
  return signature;
}

export function verifyDigest(digest: Uint8Array, signature: Uint8Array, publicElementsOrKey: Uint8Array | LamportPublicKey): boolean {
  const elements = publicElementsOrKey instanceof LamportPublicKey ? publicElementsOrKey.elements : publicElementsOrKey;
  if (elements.length !== LAMPORT_PUBLIC_BYTES) return false;
  if (signature.length !== LAMPORT_SIGNATURE_BYTES) return false;
  if (digest.length !== 32) return false;
  for (let i = 0; i < LAMPORT_PAIRS; i++) {
    const revealed = signature.subarray(i * 32, i * 32 + 32);
    const at = (i * 2 + digestBit(digest, i)) * 32;
    if (!equalBytes(sha256(revealed), elements.subarray(at, at + 32))) return false;
  }
  return true;
}

/** Witness form of a signature: 256 pushes of 32 bytes (order = digest bit 0..255). */
export function signaturePushes(signature: Uint8Array): Uint8Array {
  if (signature.length !== LAMPORT_SIGNATURE_BYTES) throw new Error("Lamport signature must be 8,192 bytes");
  const out = new Uint8Array(LAMPORT_SIGNATURE_BYTES + LAMPORT_PAIRS);
  for (let i = 0; i < LAMPORT_PAIRS; i++) {
    out[i * 33] = 0x20;
    out.set(signature.subarray(i * 32, i * 32 + 32), i * 33 + 1);
  }
  return out;
}

/** Witness form of a public key: 512 pushes of 32 bytes, (i,0),(i,1) for i = 0..255. */
export function publicPushes(elements: Uint8Array): Uint8Array {
  if (elements.length !== LAMPORT_PUBLIC_BYTES) throw new Error("Lamport public key must be 16,384 bytes");
  const out = new Uint8Array(LAMPORT_PUBLIC_BYTES + LAMPORT_PAIRS * 2);
  for (let i = 0; i < LAMPORT_PAIRS * 2; i++) {
    out[i * 33] = 0x20;
    out.set(elements.subarray(i * 32, i * 32 + 32), i * 33 + 1);
  }
  return out;
}
