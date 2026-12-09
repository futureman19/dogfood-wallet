import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { createHash } from "node:crypto";
import { fromHex, sha256, toHex, utf8 } from "./bytes";
import {
  LAMPORT_PAIRS, LAMPORT_PUBLIC_BYTES, LAMPORT_SECRET_BYTES, LAMPORT_SIGNATURE_BYTES, LamportPrivateKey, LamportPublicKey,
  digestBit, keyIdOfPublic, publicElements, publicPushes, signDigest, signaturePushes, verifyDigest,
} from "./lamport";
import { fromTestSeed } from "./test-support/fixtures";

const H = (...parts: Uint8Array[]) => Uint8Array.from(createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());

describe("Lamport-256 keys (G1 byte contract)", () => {
  test("sizes and key id: 256 pairs, 512 public elements, key id = SHA-256(public || public)", () => {
    const key = LamportPrivateKey.generate();
    expect(key.reveal().length).toBe(LAMPORT_SECRET_BYTES);
    expect(key.publicKey.elements.length).toBe(LAMPORT_PUBLIC_BYTES);
    expect(LAMPORT_SECRET_BYTES).toBe(16384);
    expect(LAMPORT_SIGNATURE_BYTES).toBe(8192);
    expect(key.keyId).toBe(toHex(sha256(key.publicKey.elements)));
    expect(key.keyId).toBe(keyIdOfPublic(key.publicKey.elements));
    expect(LamportPublicKey.fromHex(toHex(key.publicKey.elements)).keyId).toBe(key.keyId);
  });

  test("public elements are SHA-256 of each secret, in (i,0),(i,1) order", () => {
    const key = LamportPrivateKey.generate();
    const secrets = key.reveal();
    const expected = new Uint8Array(LAMPORT_PUBLIC_BYTES);
    for (let i = 0; i < LAMPORT_PAIRS * 2; i++) expected.set(H(secrets.subarray(i * 32, i * 32 + 32)), i * 32);
    expect(toHex(key.publicKey.elements)).toBe(toHex(expected));
    expect(toHex(publicElements(secrets))).toBe(toHex(expected));
    secrets.fill(0);
  });

  test("the string-seed derivation of the committed cross-language vectors (test-support) is secret[i][b] = SHA-256(seed || i_be16 || b)", () => {
    const text = "boxsv42-g2-xlang-key-1-NEVER-FUND";
    const seed = utf8(text);
    const key = fromTestSeed(text);
    const secrets = key.reveal();
    expect(toHex(secrets.subarray(0, 32))).toBe(toHex(H(seed, Uint8Array.of(0, 0, 0))));
    expect(toHex(secrets.subarray(32, 64))).toBe(toHex(H(seed, Uint8Array.of(0, 0, 1))));
    expect(toHex(secrets.subarray(255 * 64, 255 * 64 + 32))).toBe(toHex(H(seed, Uint8Array.of(0, 255, 0))));
    expect(toHex(secrets.subarray(255 * 64 + 32, 256 * 64))).toBe(toHex(H(seed, Uint8Array.of(0, 255, 1))));
    secrets.fill(0);
    expect(fromTestSeed(text).keyId).toBe(key.keyId);
  });

  test("digest bits are MSB first: bit i = bit 7 - i % 8 of byte i // 8", () => {
    const digest = fromHex("80010000" + "00".repeat(28));
    expect(digestBit(digest, 0)).toBe(1);
    expect(digestBit(digest, 1)).toBe(0);
    expect(digestBit(digest, 7)).toBe(0);
    expect(digestBit(digest, 8)).toBe(0);
    expect(digestBit(digest, 15)).toBe(1);
    expect(digestBit(digest, 23)).toBe(0);
    expect(digestBit(digest, 16)).toBe(0);
    expect(digestBit(digest, 255)).toBe(0);
    expect(() => digestBit(digest, 256)).toThrow();
    expect(() => digestBit(new Uint8Array(31), 0)).toThrow();
  });

  test("a signature reveals exactly the secret each digest bit selects, and verifies against the public elements", () => {
    const key = LamportPrivateKey.generate();
    const digest = sha256(utf8("BoxSV/QPS2 test message"));
    const secrets = key.reveal();
    const signature = signDigest(digest, secrets);
    expect(signature.length).toBe(LAMPORT_SIGNATURE_BYTES);
    for (let i = 0; i < LAMPORT_PAIRS; i++) {
      const at = (i * 2 + digestBit(digest, i)) * 32;
      expect(toHex(signature.subarray(i * 32, i * 32 + 32))).toBe(toHex(secrets.subarray(at, at + 32)));
    }
    secrets.fill(0);
    expect(verifyDigest(digest, signature, key.publicKey)).toBe(true);
    expect(verifyDigest(digest, signature, key.publicKey.elements)).toBe(true);
    expect(verifyDigest(digest, signature, LamportPrivateKey.generate().publicKey)).toBe(false);
    expect(verifyDigest(sha256(utf8("another message")), signature, key.publicKey)).toBe(false);
    const corrupted = new Uint8Array(signature);
    corrupted[7 * 32] ^= 0x01;
    expect(verifyDigest(digest, corrupted, key.publicKey)).toBe(false);
    expect(verifyDigest(digest, signature.subarray(0, 8192 - 32), key.publicKey)).toBe(false);
  });

  test("an LSB-first signature (the research bit order) is not a G1 signature", () => {
    const key = LamportPrivateKey.generate();
    const digest = sha256(utf8("bit order"));
    const secrets = key.reveal();
    const lsb = new Uint8Array(LAMPORT_SIGNATURE_BYTES);
    let differing = 0;
    for (let i = 0; i < LAMPORT_PAIRS; i++) {
      const bit = (digest[i >>> 8]! >>> (i & 7)) & 1;
      if (bit !== digestBit(digest, i)) differing++;
      lsb.set(secrets.subarray((i * 2 + bit) * 32, (i * 2 + bit) * 32 + 32), i * 32);
    }
    secrets.fill(0);
    expect(differing).toBeGreaterThan(100);
    expect(verifyDigest(digest, lsb, key.publicKey)).toBe(false);
  });

  test("witness form: 256 and 512 pushes of 32 bytes (0x20 || bytes)", () => {
    const key = LamportPrivateKey.generate();
    const signature = signDigest(sha256(utf8("x")), key.reveal());
    const pushes = signaturePushes(signature);
    expect(pushes.length).toBe(8192 + 256);
    for (let i = 0; i < 256; i++) {
      expect(pushes[i * 33]).toBe(0x20);
      expect(toHex(pushes.subarray(i * 33 + 1, i * 33 + 33))).toBe(toHex(signature.subarray(i * 32, i * 32 + 32)));
    }
    const publicPushesForm = publicPushes(key.publicKey.elements);
    expect(publicPushesForm.length).toBe(16384 + 512);
    expect(publicPushesForm[0]).toBe(0x20);
    expect(publicPushesForm[33]).toBe(0x20);
    expect(() => signaturePushes(signature.subarray(0, 100))).toThrow();
    expect(() => publicPushes(new Uint8Array(10))).toThrow();
  });

  test("a private key is never serialised or printed: redacted inspect, no JSON, reveal() is a copy", () => {
    const key = LamportPrivateKey.generate();
    const secrets = key.reveal();
    const firstSecret = toHex(secrets.subarray(0, 32));
    secrets.fill(0);
    expect(toHex(key.reveal().subarray(0, 32))).toBe(firstSecret);
    expect(JSON.stringify({ key })).toBe("{}");
    expect(JSON.stringify(key)).toBeUndefined();
    expect(String(key)).not.toContain(firstSecret);
    expect(inspect(key)).toBe(`LamportPrivateKey(${key.keyId})`);
    expect(inspect(key, { showHidden: true })).not.toContain(firstSecret);
    expect(inspect({ key }, { depth: 5 })).not.toContain(firstSecret);
    expect(Object.keys(key)).toEqual(["publicKey"]);
    expect(Object.keys(key.publicKey)).toEqual(["elements", "keyId"]);
    key.destroy();
    expect(toHex(key.reveal())).toBe("00".repeat(LAMPORT_SECRET_BYTES));
  });

  test("fail closed on malformed material", () => {
    expect(() => signDigest(new Uint8Array(31), new Uint8Array(16384))).toThrow(/32 bytes/);
    expect(() => signDigest(new Uint8Array(32), new Uint8Array(16383))).toThrow(/16384/);
    expect(() => publicElements(new Uint8Array(0))).toThrow();
    expect(() => new LamportPublicKey(new Uint8Array(16383))).toThrow(/16384/);
    expect(() => keyIdOfPublic(new Uint8Array(512))).toThrow();
  });
});
