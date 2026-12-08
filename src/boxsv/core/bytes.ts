import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";

// Shared byte helpers for the BoxSV core (bsv-vault-box #42, G2 slice 3). Pure: no I/O, no logging.

export const ZERO32 = "00".repeat(32);
export const ZERO20 = "00".repeat(20);

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

export function fromHex(hex: string): Uint8Array {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error("invalid hex string");
  }
  const buf = Buffer.from(hex, "hex");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

function digest(algorithm: "sha256" | "ripemd160", parts: readonly Uint8Array[]): Uint8Array {
  const hash = createHash(algorithm);
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

export function sha256(...parts: readonly Uint8Array[]): Uint8Array {
  return digest("sha256", parts);
}

export function ripemd160(...parts: readonly Uint8Array[]): Uint8Array {
  return digest("ripemd160", parts);
}

export function hash160(...parts: readonly Uint8Array[]): Uint8Array {
  return ripemd160(sha256(...parts));
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function randomBytes(length: number): Uint8Array {
  const buf = nodeRandomBytes(length);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function zero(bytes: Uint8Array): void {
  bytes.fill(0);
}

export function isHex32(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isHex20(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

/** Little-endian unsigned integer of a fixed width. */
export function writeLe(value: bigint, bytes: number): Uint8Array {
  if (value < 0n || value >= 1n << BigInt(8 * bytes)) throw new Error(`value ${value} does not fit in ${bytes} byte(s)`);
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) {
    out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  }
  return out;
}

export function readLe(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

/** Bitcoin CompactSize (transaction serialization). */
export function compactSize(length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error("invalid length");
  if (length <= 0xfc) return Uint8Array.of(length);
  if (length <= 0xffff) return concat(Uint8Array.of(0xfd), writeLe(BigInt(length), 2));
  if (length <= 0xffffffff) return concat(Uint8Array.of(0xfe), writeLe(BigInt(length), 4));
  return concat(Uint8Array.of(0xff), writeLe(BigInt(length), 8));
}

/**
 * Push of a byte string exactly as bsv `Script.fromASM(data).toHex()` emits it (the form every
 * scryptlib serializer uses): OP_0 for empty, a direct push up to 75 bytes, then OP_PUSHDATA1/2/4.
 */
export function pushData(data: Uint8Array): Uint8Array {
  if (data.length === 0) return Uint8Array.of(0x00);
  if (data.length <= 75) return concat(Uint8Array.of(data.length), data);
  if (data.length <= 0xff) return concat(Uint8Array.of(0x4c, data.length), data);
  if (data.length <= 0xffff) return concat(Uint8Array.of(0x4d), writeLe(BigInt(data.length), 2), data);
  return concat(Uint8Array.of(0x4e), writeLe(BigInt(data.length), 4), data);
}

/**
 * Canonical JSON (RFC 8785 shape, the subset these documents need): no whitespace, object keys sorted
 * by UTF-16 code unit, integers only, a BigInt as its decimal string (the evidence convention: "gen":"0").
 * Anything else (undefined, a float, a lone surrogate) throws, so two encoders can never disagree on
 * the bytes a signature covers.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) throw new Error("canonical JSON: undefined");
  if (typeof value === "string") {
    if (!Buffer.from(value, "utf8").equals(Buffer.from(Buffer.from(value, "utf8").toString("utf8"), "utf8")) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
      throw new Error("canonical JSON: string is not well-formed UTF-16");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("canonical JSON: only safe integers");
    return String(value);
  }
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    for (const key of keys) if (record[key] === undefined) throw new Error(`canonical JSON: undefined at ${key}`);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new Error(`canonical JSON: unsupported ${typeof value}`);
}

export function canonicalSha256(value: unknown): string {
  return toHex(sha256(utf8(canonicalJson(value))));
}
