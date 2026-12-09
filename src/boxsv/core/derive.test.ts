import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { concat, fromHex, sha256, toHex, utf8 } from "./bytes";
import { LAMPORT_PAIRS, LAMPORT_PUBLIC_BYTES, LAMPORT_SECRET_BYTES, LamportPrivateKey, signDigest, verifyDigest } from "./lamport";
import { deriveBoxKey, deriveKeyId, deriveKeySeed, hkdfSha256, matchBoxLine, type BoxLineMatch, type BoxOwnerOutput } from "./derive";
import { fromTestSeed } from "./test-support/fixtures";

// The key derivation of the derived-key scheme (design/issue42/derived-keys-spec.md DRAFT 0.2, sections
// 3 and 9.1), against its published vectors. Every seed here is a published fixture: NEVER FUND.
// Nothing is signed but test digests; nothing is built, broadcast or read from a chain.

interface DerivationVector {
  id: string;
  seed: string;
  lineIndex: number;
  keyIndex: number;
  keySeed: string;
  "secret[0][0]": string;
  "secret[255][1]": string;
  keyId: string;
}
interface DerivationVectors {
  spec: string;
  disclaimer: string;
  hkdf: { source: string; ikm: string; salt: string; info: string; length: number; okm: string };
  seeds: Record<string, string>;
  derivations: DerivationVector[];
}
const vectors = JSON.parse(readFileSync(new URL("./test-support/derive-vectors.json", import.meta.url), "utf8")) as DerivationVectors;
const D = Object.fromEntries(vectors.derivations.map((v) => [v.id, v])) as Record<string, DerivationVector>;
const seedA = (): Uint8Array => fromHex(vectors.seeds.A!);
const seedB = (): Uint8Array => fromHex(vectors.seeds.B!);

const H = (...parts: Uint8Array[]) => Uint8Array.from(createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());
const u32le = (x: number): Uint8Array => Uint8Array.of(x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff);

/** RFC 5869 written out with createHmac: independent of node:crypto's hkdfSync, which derive.ts uses. */
function hkdfByHand(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const hmac = (key: Uint8Array, ...parts: Uint8Array[]): Uint8Array => {
    const h = createHmac("sha256", key);
    for (const part of parts) h.update(part);
    return Uint8Array.from(h.digest());
  };
  const prk = hmac(salt, ikm);
  const out = new Uint8Array(length);
  let block: Uint8Array = new Uint8Array(0);
  for (let i = 1, at = 0; at < length; i++) {
    block = hmac(prk, block, info, Uint8Array.of(i));
    out.set(block.subarray(0, Math.min(32, length - at)), at);
    at += 32;
  }
  return out;
}

/** The spec's expansion written out here: all 512 secrets, the 512 public elements and the key ID. */
function expandByHand(keySeed: Uint8Array): { secrets: Uint8Array; publicBytes: Uint8Array; keyId: string } {
  const secrets = new Uint8Array(LAMPORT_SECRET_BYTES);
  for (let i = 0; i < LAMPORT_PAIRS; i++) for (let b = 0; b < 2; b++) secrets.set(H(keySeed, Uint8Array.of(i >>> 8, i & 0xff, b)), (i * 2 + b) * 32);
  const publicBytes = new Uint8Array(LAMPORT_PUBLIC_BYTES);
  for (let i = 0; i < LAMPORT_PAIRS * 2; i++) publicBytes.set(H(secrets.subarray(i * 32, i * 32 + 32)), i * 32);
  return { secrets, publicBytes, keyId: toHex(H(publicBytes)) };
}

/** expect() with the context in the failure, for the loops below; long values are abbreviated. */
function shown(value: unknown): string {
  const text = String(value);
  return text.length <= 96 ? text : `${text.slice(0, 48)}…(${text.length} characters)`;
}

function exact(context: string, got: unknown, want: unknown): void {
  if (got !== want) throw new Error(`${context}: got ${shown(got)}\n${context}: want ${shown(want)}`);
}

/** Counts what the key class does to its keys while `run` executes: every reveal(), every destroy(). */
function revealsDuring(run: () => void): { reveals: number; destroyed: number } {
  const proto = LamportPrivateKey.prototype;
  const realDestroy = proto.destroy;
  const realReveal = proto.reveal;
  let reveals = 0;
  let destroyed = 0;
  proto.destroy = function (this: LamportPrivateKey) {
    destroyed++;
    realDestroy.call(this);
  };
  proto.reveal = function (this: LamportPrivateKey) {
    reveals++;
    return realReveal.call(this);
  };
  try {
    run();
  } finally {
    proto.destroy = realDestroy;
    proto.reveal = realReveal;
  }
  return { reveals, destroyed };
}

describe("key derivation: the published vectors (derived-keys-spec §3.2, §9.1)", () => {
  test("the vectors file is the spec's table: D1-D5 over seeds A and B, the RFC 5869 case, never funded", () => {
    expect(vectors.derivations.map((v) => v.id)).toEqual(["D1", "D2", "D3", "D4", "D5"]);
    expect(vectors.seeds.A).toBe("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    expect(vectors.seeds.B).toBe("ff".repeat(32));
    expect(vectors.disclaimer).toMatch(/NEVER FUND/);
    expect(D.D4!.lineIndex).toBe(4294967295);
    expect(D.D4!.keyIndex).toBe(4294967295);
  });

  test("the vectors file is the committed one, pinned by sha256 (the README's pin table)", () => {
    const file = readFileSync(new URL("./test-support/derive-vectors.json", import.meta.url));
    exact("sha256 of derive-vectors.json", createHash("sha256").update(file).digest("hex"), "fbc811f956426046c37ed3932c0207408ea1915184dd6cfcc0241d9a27fb8169");
  });

  test("HKDF-SHA-256 is RFC 5869: test case 1, 42 bytes over two blocks", () => {
    const { ikm, salt, info, length, okm } = vectors.hkdf;
    exact("rfc5869 hkdfSha256", toHex(hkdfSha256(fromHex(ikm), fromHex(salt), fromHex(info), length)), okm);
    exact("rfc5869 by hand", toHex(hkdfByHand(fromHex(ikm), fromHex(salt), fromHex(info), length)), okm);
  });

  test("keySeed(N, j) = HKDF-SHA-256(boxSeed, \"BoxSV/key/v1\" || u32le(N), \"lamport\" || u32le(j), 32)", () => {
    const salt = (n: number): Uint8Array => concat(utf8("BoxSV/key/v1"), u32le(n));
    const info = (j: number): Uint8Array => concat(utf8("lamport"), u32le(j));
    exact("salt bytes", salt(0).length, 16);
    exact("info bytes", info(0).length, 11);
    for (const v of vectors.derivations) {
      const seed = fromHex(vectors.seeds[v.seed]!);
      exact(`${v.id} keySeed`, toHex(deriveKeySeed(seed, v.lineIndex, v.keyIndex)), v.keySeed);
      exact(`${v.id} keySeed by hand`, toHex(hkdfByHand(seed, salt(v.lineIndex), info(v.keyIndex), 32)), v.keySeed);
    }
    // other pairs, including both ends of the uint32 range, against the by-hand HKDF
    const pairs: [number, number][] = [[0, 1], [1, 0], [255, 0], [256, 0], [65536, 65536], [0x01020304, 0x05060708], [4294967295, 0], [0, 4294967295]];
    for (const seed of [seedA(), seedB()]) {
      for (const [n, j] of pairs) exact(`keySeed(${n}, ${j}) by hand`, toHex(deriveKeySeed(seed, n, j)), toHex(hkdfByHand(seed, salt(n), info(j), 32)));
    }
    // a fresh buffer every time: zeroing one leaves the others
    const first = deriveKeySeed(seedA(), 0, 0);
    const second = deriveKeySeed(seedA(), 0, 0);
    expect(first).not.toBe(second);
    first.fill(0);
    exact("second keySeed", toHex(second), D.D1!.keySeed);
    second.fill(0);
  });

  test("every listed derivation is exact: key seed, secret[0][0], secret[255][1] and key ID (D1-D5)", () => {
    for (const v of vectors.derivations) {
      const seed = fromHex(vectors.seeds[v.seed]!);
      exact(`${v.id} keySeed`, toHex(deriveKeySeed(seed, v.lineIndex, v.keyIndex)), v.keySeed);
      const key = deriveBoxKey(seed, v.lineIndex, v.keyIndex);
      const secrets = key.reveal();
      exact(`${v.id} keyId`, key.keyId, v.keyId);
      exact(`${v.id} secret[0][0]`, toHex(secrets.subarray(0, 32)), v["secret[0][0]"]);
      exact(`${v.id} secret[255][1]`, toHex(secrets.subarray(511 * 32, 512 * 32)), v["secret[255][1]"]);
      // and all 16,384 + 16,384 bytes against the expansion written out above
      const byHand = expandByHand(fromHex(v.keySeed));
      exact(`${v.id} secrets`, toHex(secrets), toHex(byHand.secrets));
      exact(`${v.id} public elements`, toHex(key.publicKey.elements), toHex(byHand.publicBytes));
      exact(`${v.id} keyId by hand`, key.keyId, byHand.keyId);
      exact(`${v.id} deriveKeyId`, deriveKeyId(seed, v.lineIndex, v.keyIndex), v.keyId);
      secrets.fill(0);
      byHand.secrets.fill(0);
      key.destroy();
    }
  });

  test("no two (line, key) pairs of one seed share a key ID: 32 lines x 32 keys, the corners, a swapped pair, another seed", () => {
    const seed = seedA();
    const ids = new Set<string>();
    for (let line = 0; line < 32; line++) for (let key = 0; key < 32; key++) ids.add(deriveKeyId(seed, line, key));
    exact("distinct key IDs", ids.size, 1024);
    const corners = new Set([[0, 0], [0, 4294967295], [4294967295, 0], [4294967295, 4294967295]].map(([line, key]) => deriveKeyId(seed, line!, key!)));
    exact("distinct corners", corners.size, 4);
    expect(deriveKeyId(seed, 3, 5)).not.toBe(deriveKeyId(seed, 5, 3));
    expect(deriveKeyId(seedB(), 0, 0)).toBe(D.D5!.keyId);
    expect(deriveKeyId(seedB(), 0, 0)).not.toBe(D.D1!.keyId);
  });

  test("the domain is bound: another salt or info text, a big-endian index or a swapped pair gives another key", () => {
    const seed = seedA();
    const u32be = (x: number): Uint8Array => Uint8Array.of(x >>> 24, (x >>> 16) & 0xff, (x >>> 8) & 0xff, x & 0xff);
    const keyIdOf = (keySeed: Uint8Array): string => {
      const key = LamportPrivateKey.fromSeedBytes(keySeed);
      const id = key.keyId;
      key.destroy();
      return id;
    };
    const saltV2 = hkdfByHand(seed, concat(utf8("BoxSV/key/v2"), u32le(0)), concat(utf8("lamport"), u32le(0)), 32);
    const infoCaps = hkdfByHand(seed, concat(utf8("BoxSV/key/v1"), u32le(0)), concat(utf8("Lamport"), u32le(0)), 32);
    const saltBigEndian = hkdfByHand(seed, concat(utf8("BoxSV/key/v1"), u32be(1)), concat(utf8("lamport"), u32le(0)), 32);
    expect(toHex(saltV2)).not.toBe(D.D1!.keySeed);
    expect(toHex(infoCaps)).not.toBe(D.D1!.keySeed);
    expect(keyIdOf(saltV2)).not.toBe(D.D1!.keyId);
    expect(keyIdOf(infoCaps)).not.toBe(D.D1!.keyId);
    expect(keyIdOf(saltBigEndian)).not.toBe(D.D3!.keyId); // D3 is (N = 1, j = 0): little-endian only
    expect(deriveKeyId(seed, 1, 0)).not.toBe(deriveKeyId(seed, 0, 1));
  });

  test("deriveBoxKey returns the signing-capable key of the triple: deterministic, and it verifies against its own public elements", () => {
    const seed = seedA();
    const key = deriveBoxKey(seed, 2, 3);
    const same = deriveBoxKey(seed, 2, 3);
    try {
      expect(key).not.toBe(same);
      expect(key.keyId).toBe(deriveKeyId(seed, 2, 3));
      expect(same.keyId).toBe(key.keyId);
      const digest = sha256(utf8("BoxSV derived-key test digest"));
      const secrets = key.reveal();
      const signature = signDigest(digest, secrets);
      secrets.fill(0);
      expect(verifyDigest(digest, signature, key.publicKey)).toBe(true);
      expect(verifyDigest(digest, signature, same.publicKey)).toBe(true);
      // the caller's seed is never touched by a derivation
      expect(toHex(seed)).toBe(vectors.seeds.A);
    } finally {
      key.destroy();
      same.destroy();
    }
  });
});

describe("the strict seed constructor and the derivation's refusals", () => {
  test("fromSeedBytes accepts a seed of exactly 32 bytes and refuses 0, 1, 16, 31, 33 and 64 bytes", () => {
    for (const length of [0, 1, 16, 31, 33, 64]) {
      expect(() => LamportPrivateKey.fromSeedBytes(new Uint8Array(length))).toThrow(/exactly 32 bytes/);
      expect(() => LamportPrivateKey.fromSeedBytes(utf8("s".repeat(length)))).toThrow(/exactly 32 bytes/);
    }
    // not a byte array: refused even when its length reads as 32
    for (const bad of ["s".repeat(32), null, undefined, 32, new Array(32).fill(1), { length: 32 }]) {
      expect(() => LamportPrivateKey.fromSeedBytes(bad as unknown as Uint8Array)).toThrow(/exactly 32 bytes/);
    }
    // 32 bytes: the unchanged expansion, so the derivation's own key seed gives the derivation's key
    const key = LamportPrivateKey.fromSeedBytes(fromHex(D.D1!.keySeed));
    expect(key.keyId).toBe(D.D1!.keyId);
    key.destroy();
    const asBuffer = Buffer.from(fromHex(D.D1!.keySeed)); // a Buffer is a Uint8Array
    const fromBuffer = LamportPrivateKey.fromSeedBytes(asBuffer);
    expect(fromBuffer.keyId).toBe(D.D1!.keyId);
    fromBuffer.destroy();
  });

  test("the derivation refuses every seed that is not exactly 32 bytes", () => {
    const derivers = [deriveKeySeed, deriveBoxKey, deriveKeyId] as const;
    for (const deriver of derivers) {
      for (const length of [0, 16, 31, 33, 64]) {
        expect(() => deriver(new Uint8Array(length), 0, 0)).toThrow(/exactly 32 bytes/);
      }
      for (const bad of [undefined, null, "s".repeat(32), 32, new Array(32).fill(7)]) {
        expect(() => deriver(bad as unknown as Uint8Array, 0, 0)).toThrow(/exactly 32 bytes/);
      }
      expect(() => deriver(seedA(), 0, 0)).not.toThrow();
    }
  });

  test("the derivation refuses every index that is not a uint32 integer: negative, fractional, beyond 2^32 - 1, not a number", () => {
    const derivers = [deriveKeySeed, deriveBoxKey, deriveKeyId] as const;
    const bad = [-1, -0.5, 0.5, 1.5, 4294967296, 4294967297, 1e30, NaN, Infinity, -Infinity, 2n, "1", "0", null, undefined, {}, [], true];
    for (const deriver of derivers) {
      for (const value of bad) {
        expect(() => deriver(seedA(), value as unknown as number, 0)).toThrow(/line index must be a uint32/);
        expect(() => deriver(seedA(), 0, value as unknown as number)).toThrow(/key index must be a uint32/);
      }
      // 0 and 2^32 - 1 are the ends of the range and are accepted
      expect(() => deriver(seedA(), 0, 0)).not.toThrow();
      expect(() => deriver(seedA(), 4294967295, 4294967295)).not.toThrow();
    }
    expect(deriveKeyId(seedA(), 4294967295, 4294967295)).toBe(D.D4!.keyId);
    // the seed is checked first: a wrong seed is refused whatever the indices say
    expect(() => deriveKeyId(new Uint8Array(16), -1, -1)).toThrow(/exactly 32 bytes/);
  });

  test("fromTestSeed is the test-support path of the committed string-seed vectors: it agrees with the strict constructor on a 32-byte text", () => {
    const thirtyTwo = "0123456789abcdef0123456789abcdef";
    const loose = fromTestSeed(thirtyTwo);
    const strict = LamportPrivateKey.fromSeedBytes(utf8(thirtyTwo));
    try {
      expect(loose.keyId).toBe(strict.keyId);
      expect(toHex(loose.reveal())).toBe(toHex(strict.reveal()));
      expect(toHex(loose.publicKey.elements)).toBe(toHex(strict.publicKey.elements));
    } finally {
      loose.destroy();
      strict.destroy();
    }
  });
});

describe("zeroing: what a derivation leaves behind (derived-keys-spec section 3.3)", () => {
  /** Stands in for the strict constructor, remembers the buffer it was handed, and defers to `behaviour`. */
  function watchStrict(behaviour: (seed: Uint8Array, strict: (seed: Uint8Array) => LamportPrivateKey) => LamportPrivateKey): { handed: () => Uint8Array | null; restore: () => void } {
    const strict = LamportPrivateKey.fromSeedBytes;
    let handed: Uint8Array | null = null;
    LamportPrivateKey.fromSeedBytes = (seed: Uint8Array) => {
      handed = seed;
      return behaviour(seed, strict);
    };
    return { handed: () => handed, restore: () => { LamportPrivateKey.fromSeedBytes = strict; } };
  }

  test("deriveBoxKey zeroes the 32-byte key-seed buffer before it returns the key, and the key is intact", () => {
    const watch = watchStrict((seed, strict) => strict(seed));
    try {
      const key = deriveBoxKey(seedA(), 0, 0);
      exact("bytes handed to the strict constructor", watch.handed()!.length, 32);
      exact("key seed after deriveBoxKey returned", toHex(watch.handed()!), "00".repeat(32));
      exact("the key is the vector's", key.keyId, D.D1!.keyId);
      key.destroy();
    } finally {
      watch.restore();
    }
  });

  test("the key-seed buffer is zeroed even when the expansion throws", () => {
    const watch = watchStrict(() => {
      throw new Error("expansion failed");
    });
    try {
      expect(() => deriveBoxKey(seedA(), 0, 0)).toThrow(/expansion failed/);
      exact("key seed after a failed expansion", toHex(watch.handed()!), "00".repeat(32));
    } finally {
      watch.restore();
    }
  });

  test("deriveKeyId is compare only: it never reveals, the key it built is destroyed, and what is left cannot sign", () => {
    const proto = LamportPrivateKey.prototype;
    const realDestroy = proto.destroy;
    const realReveal = proto.reveal;
    const built: LamportPrivateKey[] = [];
    const publicBefore: string[] = [];
    let reveals = 0;
    proto.destroy = function (this: LamportPrivateKey) {
      built.push(this);
      publicBefore.push(toHex(this.publicKey.elements));
      realDestroy.call(this);
    };
    proto.reveal = function (this: LamportPrivateKey) {
      reveals++;
      return realReveal.call(this);
    };
    let keyId = "";
    try {
      keyId = deriveKeyId(seedA(), 0, 0);
    } finally {
      proto.destroy = realDestroy;
      proto.reveal = realReveal;
    }
    exact("compare-only key ID", keyId, D.D1!.keyId);
    exact("keys built for one key ID", built.length, 1);
    exact("reveal() calls", reveals, 0);
    const key = built[0]!;
    exact("key ID still readable", key.keyId, D.D1!.keyId);
    exact("secret buffer after deriveKeyId", toHex(realReveal.call(key)), "00".repeat(LAMPORT_SECRET_BYTES));
    exact("public buffer after deriveKeyId", toHex(key.publicKey.elements), "00".repeat(LAMPORT_PUBLIC_BYTES));
    exact("the public elements were real before destroy", publicBefore[0] === "00".repeat(LAMPORT_PUBLIC_BYTES), false);
    // a signature made from what is left is not a signature of this key
    const digest = sha256(utf8("BoxSV derived-key compare-only digest"));
    const leftover = realReveal.call(key);
    const signature = signDigest(digest, leftover);
    leftover.fill(0);
    expect(verifyDigest(digest, signature, fromHex(publicBefore[0]!))).toBe(false);
  });

  test("destroy() zeroes the 16,384-byte secret buffer and the 16,384-byte public buffer; only the public key ID string remains", () => {
    const key = deriveBoxKey(seedA(), 1, 2);
    const keyId = key.keyId;
    const secrets = key.reveal();
    expect(toHex(secrets)).not.toBe("00".repeat(LAMPORT_SECRET_BYTES));
    secrets.fill(0);
    expect(toHex(key.publicKey.elements)).not.toBe("00".repeat(LAMPORT_PUBLIC_BYTES));
    key.destroy();
    exact("secrets after destroy", toHex(key.reveal()), "00".repeat(LAMPORT_SECRET_BYTES));
    exact("public elements after destroy", toHex(key.publicKey.elements), "00".repeat(LAMPORT_PUBLIC_BYTES));
    exact("key ID after destroy", keyId, deriveKeyId(seedA(), 1, 2));
  });
});

describe("matching a Box to its line (derived-keys-spec section 3.5): the pure core of the bind algorithm", () => {
  const SELLER = "11".repeat(32);
  const OTHER = "22".repeat(32);
  /** keyId(N, j) of seed A, and one output of a Box history. */
  const id = (line: number, key: number): string => deriveKeyId(seedA(), line, key);
  const at = (keyId: string, gen: bigint): BoxOwnerOutput => ({ keyId, gen });

  test("a Box minted to our receive key is held on that line from generation 0, found through the candidate list", () => {
    expect(matchBoxLine(seedA(), [at(id(0, 0), 0n)], [0])).toEqual({ kind: "held", lineIndex: 0, startGen: 0n, keyIndex: 0 });
    expect(matchBoxLine(seedA(), [at(id(5, 0), 0n)], [0, 1, 2, 3, 4, 5, 6])).toEqual({ kind: "held", lineIndex: 5, startGen: 0n, keyIndex: 0 });
  });

  test("L1, a Box bought by transfer: held from the transfer's generation, and every owner move advances the key index", () => {
    const bought = [at(SELLER, 0n), at(id(0, 0), 1n)];
    expect(matchBoxLine(seedA(), bought, [0])).toEqual({ kind: "held", lineIndex: 0, startGen: 1n, keyIndex: 0 });
    expect(matchBoxLine(seedA(), [...bought, at(id(0, 1), 2n)], [0])).toEqual({ kind: "held", lineIndex: 0, startGen: 1n, keyIndex: 1 });
    expect(matchBoxLine(seedA(), [...bought, at(id(0, 1), 2n), at(id(0, 2), 3n), at(id(0, 3), 4n)], [0])).toEqual({ kind: "held", lineIndex: 0, startGen: 1n, keyIndex: 3 });
    // the next move is signed with K(0, keyIndex) and installs K(0, keyIndex + 1)
    const held = matchBoxLine(seedA(), [...bought, at(id(0, 1), 2n)], [0]);
    expect(held.kind === "held" && held.keyIndex).toBe(1);
  });

  test("L2, a Box bought by claim: held from the claim's generation, because the claim consumed no key", () => {
    const bought = [at(SELLER, 0n), at(SELLER, 1n), at(id(1, 0), 2n)];
    expect(matchBoxLine(seedA(), bought, [0, 1])).toEqual({ kind: "held", lineIndex: 1, startGen: 2n, keyIndex: 0 });
    expect(matchBoxLine(seedA(), [...bought, at(id(1, 1), 3n)], [1])).toEqual({ kind: "held", lineIndex: 1, startGen: 2n, keyIndex: 1 });
  });

  test("a Box that left the line: the line, the generation it arrived at, and the generation at which it left", () => {
    expect(matchBoxLine(seedA(), [at(SELLER, 0n), at(id(2, 0), 1n), at(id(2, 1), 2n), at(id(2, 2), 3n), at(OTHER, 4n), at(SELLER, 5n)], [2]))
      .toEqual({ kind: "left", lineIndex: 2, startGen: 1n, leftAtGen: 4n });
    // transferred away straight from the receive key
    expect(matchBoxLine(seedA(), [at(id(2, 0), 1n), at(OTHER, 2n)], [2])).toEqual({ kind: "left", lineIndex: 2, startGen: 1n, leftAtGen: 2n });
  });

  test("a Box is held only when every later owner is the next key of the line: a gap is a departure, not a hold", () => {
    // the current owner is K(0, 1), but the output before it belonged to someone else
    expect(matchBoxLine(seedA(), [at(id(0, 0), 1n), at(OTHER, 2n), at(id(0, 1), 3n)], [0])).toEqual({ kind: "left", lineIndex: 0, startGen: 1n, leftAtGen: 2n });
    // a skipped key is a departure too
    expect(matchBoxLine(seedA(), [at(id(0, 0), 1n), at(id(0, 2), 2n)], [0])).toEqual({ kind: "left", lineIndex: 0, startGen: 1n, leftAtGen: 2n });
  });

  test("a generation gap is not a hold: every Box transaction raises the generation by exactly one (G2.md section 4)", () => {
    // every owner is the next key of the line, but one output of the history is missing
    expect(matchBoxLine(seedA(), [at(id(0, 0), 1n), at(id(0, 1), 2n), at(id(0, 2), 4n)], [0])).toEqual({ kind: "left", lineIndex: 0, startGen: 1n, leftAtGen: 4n });
    // the same history, complete, is a hold
    expect(matchBoxLine(seedA(), [at(id(0, 0), 1n), at(id(0, 1), 2n), at(id(0, 2), 3n)], [0])).toEqual({ kind: "held", lineIndex: 0, startGen: 1n, keyIndex: 2 });
  });

  test("a Box on no key of this seed is none: a foreign history, or a current owner equal to K(N, j > 0) with no arrival", () => {
    expect(matchBoxLine(seedA(), [at(SELLER, 0n), at(OTHER, 1n)], [0, 1, 2])).toEqual({ kind: "none" });
    // section 3.5 step 5: only an arrival at j = 0 makes a Box holdable
    expect(matchBoxLine(seedA(), [at(SELLER, 0n), at(SELLER, 1n), at(id(3, 1), 2n)], [3])).toEqual({ kind: "none" });
    expect(matchBoxLine(seedA(), [at(SELLER, 0n)], [])).toEqual({ kind: "none" });
    expect(matchBoxLine(seedA(), [at(id(0, 0), 0n)], [1, 2, 3])).toEqual({ kind: "none" });
  });

  test("a receive key ID that occurs twice in one history is a conflict: the key was consumed by its first stay", () => {
    expect(matchBoxLine(seedA(), [at(id(0, 0), 0n), at(id(0, 1), 1n), at(OTHER, 2n), at(id(0, 0), 3n)], [0])).toEqual({ kind: "conflict", lineIndex: 0 });
    // it is refused even when another line would hold the Box now, whichever order the candidates come in
    const history = [at(id(4, 0), 0n), at(id(4, 1), 1n), at(OTHER, 2n), at(id(4, 0), 3n), at(OTHER, 4n), at(id(6, 0), 5n)];
    expect(matchBoxLine(seedA(), history, [4, 5, 6])).toEqual({ kind: "conflict", lineIndex: 4 });
    expect(matchBoxLine(seedA(), history, [6, 5, 4])).toEqual({ kind: "conflict", lineIndex: 4 });
  });

  test("a Box that left and came back on a new line sits on the line of its latest arrival", () => {
    const history = [at(id(0, 0), 1n), at(id(0, 1), 2n), at(OTHER, 3n), at(id(1, 0), 4n), at(id(1, 1), 5n)];
    const held: BoxLineMatch = { kind: "held", lineIndex: 1, startGen: 4n, keyIndex: 1 };
    expect(matchBoxLine(seedA(), history, [0, 1])).toEqual(held);
    expect(matchBoxLine(seedA(), history, [1, 0])).toEqual(held);
    expect(matchBoxLine(seedA(), [...history, at(OTHER, 6n)], [0, 1])).toEqual({ kind: "left", lineIndex: 1, startGen: 4n, leftAtGen: 6n });
  });

  test("each candidate is tried once whatever their order or repetition; lines that do not occur change nothing", () => {
    const history = [at(SELLER, 0n), at(id(7, 0), 1n), at(id(7, 1), 2n)];
    const held: BoxLineMatch = { kind: "held", lineIndex: 7, startGen: 1n, keyIndex: 1 };
    expect(matchBoxLine(seedA(), history, [7, 7, 7])).toEqual(held);
    expect(matchBoxLine(seedA(), history, [9, 8, 7, 0, 1, 2])).toEqual(held);
    expect(matchBoxLine(seedA(), history, Array.from({ length: 12 }, (_, n) => 11 - n))).toEqual(held);
  });

  test("line matching is compare only: one key per candidate and one per owner move after the arrival, each destroyed, none revealed", () => {
    const history = [at(SELLER, 0n), at(id(7, 0), 1n), at(id(7, 1), 2n), at(id(7, 2), 3n)];
    const counts = revealsDuring(() => matchBoxLine(seedA(), history, [7, 7, 8, 9, 10]));
    exact("reveal() calls during a bind", counts.reveals, 0);
    exact("keys built and destroyed: 4 candidates, then 2 owner moves after the arrival", counts.destroyed, 6);
  });

  test("malformed input is refused: the seed, a candidate that is not a uint32, a history that is not a list of owner outputs", () => {
    expect(() => matchBoxLine(new Uint8Array(16), [at(SELLER, 0n)], [0])).toThrow(/exactly 32 bytes/);
    for (const bad of [-1, 4294967296, 1.5, NaN, "1", null]) {
      expect(() => matchBoxLine(seedA(), [at(SELLER, 0n)], [0, bad as unknown as number])).toThrow(/uint32/);
    }
    expect(() => matchBoxLine(seedA(), [at(SELLER, 0n)], undefined as unknown as number[])).toThrow(/candidate/);
    expect(() => matchBoxLine(seedA(), [], [0])).toThrow(/history/);
    expect(() => matchBoxLine(seedA(), null as unknown as BoxOwnerOutput[], [0])).toThrow(/history/);
    expect(() => matchBoxLine(seedA(), [null as unknown as BoxOwnerOutput], [0])).toThrow(/history/);
    expect(() => matchBoxLine(seedA(), [{ keyId: "ab".repeat(32).toUpperCase(), gen: 0n }], [0])).toThrow(/key ID/);
    expect(() => matchBoxLine(seedA(), [{ keyId: "11".repeat(31), gen: 0n }], [0])).toThrow(/key ID/);
    expect(() => matchBoxLine(seedA(), [{ keyId: SELLER, gen: -1n }], [0])).toThrow(/generation/);
    expect(() => matchBoxLine(seedA(), [{ keyId: SELLER, gen: 1 as unknown as bigint }], [0])).toThrow(/generation/);
  });
});
