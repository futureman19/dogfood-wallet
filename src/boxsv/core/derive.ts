import { hkdfSync } from "node:crypto";
import { concat, isHex32, utf8, zero } from "./bytes";
import { LamportPrivateKey } from "./lamport";

// Derived Box keys under one wallet backup (design/issue42/derived-keys-spec.md DRAFT 0.2, sections 2-3).
//
// One 32-byte boxSeed, covered by one wallet backup, recomputes every Box key:
//
//   keySeed(N, j) = HKDF-SHA-256(IKM = boxSeed, salt = "BoxSV/key/v1" ‖ u32le(N), info = "lamport" ‖ u32le(j), L = 32)
//   secret[i][b]  = SHA-256(keySeed(N, j) ‖ be16(i) ‖ byte(b))     the unchanged expansion of lamport.ts
//   keyId(N, j)   = SHA-256(public[0] ‖ … ‖ public[511])
//
// N is the line index and j the key index, both uint32. THE ONE AUDITED ENTRY POINT is deriveBoxKey: the
// only non-test code that calls LamportPrivateKey.fromSeedBytes(seed), and the only way a wallet's own Box
// key is made. Two call patterns exist, nothing else (spec 3.3):
//   - compare only, deriveKeyId (and matchBoxLine, which is built on it): derive, read the key ID,
//     destroy() in a finally; never reveal, never sign;
//   - sign, deriveBoxKey: only after ledger.reserve returned; the caller destroys the key in its finally.
//
// Nothing here signs, stores or logs a key, and the caller's boxSeed is never modified.

export const BOX_SEED_BYTES = 32;

const KEY_SEED_BYTES = 32;
const UINT32_MAX = 0xffffffff;
/** ASCII, 12 bytes, no terminator and no length prefix (spec 3.1): with u32le(N) the salt is 16 bytes. */
const SALT_PREFIX = utf8("BoxSV/key/v1");
/** ASCII, 7 bytes: with u32le(j) the info is 11 bytes. */
const INFO_PREFIX = utf8("lamport");

/** HKDF-SHA-256 of RFC 5869, the primitive keySeed is made with. The output is a fresh buffer. */
export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", ikm, salt, info, length));
}

function u32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

function checkBoxSeed(boxSeed: Uint8Array): void {
  if (!(boxSeed instanceof Uint8Array) || boxSeed.length !== BOX_SEED_BYTES) throw new Error(`boxSeed must be exactly ${BOX_SEED_BYTES} bytes`);
}

function checkUint32(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) throw new Error(`${name} must be a uint32 integer`);
}

/**
 * keySeed(N, j): the 32-byte seed of one key. Returns a fresh buffer the caller owns and must zero.
 */
export function deriveKeySeed(boxSeed: Uint8Array, lineIndex: number, keyIndex: number): Uint8Array {
  checkBoxSeed(boxSeed);
  checkUint32("line index", lineIndex);
  checkUint32("key index", keyIndex);
  return hkdfSha256(boxSeed, concat(SALT_PREFIX, u32le(lineIndex)), concat(INFO_PREFIX, u32le(keyIndex)), KEY_SEED_BYTES);
}

/**
 * K(N, j), the signing-capable one-time key of line `lineIndex` at key index `keyIndex`. The caller
 * owns the key and destroys it in a finally. The 32-byte key-seed buffer is zeroed before this returns.
 */
export function deriveBoxKey(boxSeed: Uint8Array, lineIndex: number, keyIndex: number): LamportPrivateKey {
  const keySeed = deriveKeySeed(boxSeed, lineIndex, keyIndex);
  try {
    return LamportPrivateKey.fromSeedBytes(keySeed);
  } finally {
    zero(keySeed);
  }
}

/**
 * keyId(N, j) by compare only: 64 lowercase hex characters, and no signing-capable key left behind.
 * For the chain gate, line matching and the receive-ID issue: never reveal, never sign.
 */
export function deriveKeyId(boxSeed: Uint8Array, lineIndex: number, keyIndex: number): string {
  const key = deriveBoxKey(boxSeed, lineIndex, keyIndex);
  try {
    return key.keyId;
  } finally {
    key.destroy();
  }
}

/** One output of a Box's history: the owner key ID it carried and the on-chain generation of that output. */
export interface BoxOwnerOutput {
  keyId: string;
  gen: bigint;
}

/**
 * What a bind found.
 * - `none`: no candidate line's receive key is in the history, so the Box is on no key of this seed and
 *   nothing is ever signed for it.
 * - `conflict`: the receive key of `lineIndex` occurs more than once in the history, so the key was
 *   consumed by its first stay; the caller refuses `LINE_CONFLICT`.
 * - `held`: the Box sits on `lineIndex` since generation `startGen`; its current key index is `keyIndex`.
 * - `left`: the Box was on `lineIndex` from `startGen` and left it; `leftAtGen` is the generation of the
 *   first output that is not a key of the line.
 */
export type BoxLineMatch =
  | { kind: "none" }
  | { kind: "conflict"; lineIndex: number }
  | { kind: "held"; lineIndex: number; startGen: bigint; keyIndex: number }
  | { kind: "left"; lineIndex: number; startGen: bigint; leftAtGen: bigint };

/**
 * The pure core of the bind algorithm (spec 3.5, steps 3 and 5), by compare only: which candidate line,
 * if any, the Box sits on and where it left the line. `history` is the owner sequence O[0..k], from the
 * genesis output to the current one, each with its generation; `candidates` are the line indices to try,
 * each once. Only an arrival at a receive key makes a Box holdable, and it is held only while every later
 * owner is the next key of that line.
 *
 * The spec keeps three things with the caller: reading the history (step 1), building the candidate list
 * (step 2: the line map, then the 1,024 indices beyond the counter), and refusing a line that is bound
 * to another Box (step 4).
 */
export function matchBoxLine(boxSeed: Uint8Array, history: readonly BoxOwnerOutput[], candidates: readonly number[]): BoxLineMatch {
  checkBoxSeed(boxSeed);
  if (!Array.isArray(history) || history.length === 0) throw new Error("the Box history must be a non-empty list of outputs");
  for (const output of history) {
    if (!output || !isHex32(output.keyId)) throw new Error("every output of the Box history must carry a 32-byte lowercase-hex key ID");
    if (typeof output.gen !== "bigint" || output.gen < 0n) throw new Error("every output of the Box history must carry a non-negative bigint generation");
  }
  if (!Array.isArray(candidates)) throw new Error("the candidate line indices must be a list");
  const last = history.length - 1;
  let conflict: number | null = null;
  let arrival: { lineIndex: number; at: number } | null = null;
  for (const lineIndex of new Set(candidates)) {
    checkUint32("line index", lineIndex);
    const receive = deriveKeyId(boxSeed, lineIndex, 0);
    const hits: number[] = [];
    for (let p = 0; p <= last; p++) if (history[p]!.keyId === receive) hits.push(p);
    if (hits.length > 1) conflict ??= lineIndex;
    else if (hits.length === 1 && (!arrival || hits[0]! > arrival.at)) arrival = { lineIndex, at: hits[0]! };
  }
  if (conflict !== null) return { kind: "conflict", lineIndex: conflict };
  if (!arrival) return { kind: "none" };
  const { lineIndex, at } = arrival;
  const startGen = history[at]!.gen;
  for (let q = at + 1; q <= last; q++) {
    const output = history[q]!;
    // Every Box transaction raises the generation by exactly one (G2.md section 4), so the position in the
    // owner sequence and the generation must agree. A gap means this is not a history the line's keys
    // describe (an output was missed or could not be read): the Box is not held, and nothing is signed.
    if (output.gen !== startGen + BigInt(q - at)) return { kind: "left", lineIndex, startGen, leftAtGen: output.gen };
    if (output.keyId !== deriveKeyId(boxSeed, lineIndex, q - at)) return { kind: "left", lineIndex, startGen, leftAtGen: output.gen };
  }
  return { kind: "held", lineIndex, startGen, keyIndex: last - at };
}
