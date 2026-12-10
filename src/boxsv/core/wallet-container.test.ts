import { afterAll, describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateKey } from "@bsv/sdk";
import { canonicalJson, concat, fromHex, sha256, toHex, utf8, writeLe, ZERO20 } from "./bytes";
import type { LedgerRecord } from "./ledger";
import {
  MAX_SCRYPT_N, MIN_SCRYPT_N, SCRYPT_COST, WRAP_HEADER_BYTES, WalletContainerError,
  atomicWrite, openWalletContainer, openWalletContainerSession, openWalletContainerWithKey, openWalletPayloadUnderKey,
  readWalletContainerInfo, sealWalletContainer, sealWalletPayloadUnderKey, walletContainerFileId,
  validateWalletPayload, walletPayloadBytes,
  type SealOptions, type WalletBoxRecord, type WalletContainerErrorCode, type WalletContainerSession, type WalletPayload,
} from "./wallet-container";
import { fixtureHash, repoRoot } from "./test-support/fixtures";
import { C1_DATA_KEY, C1_FILE_ID, C1_KDF_SALT, C1_PASSWORD, C1_PAYLOAD_NONCE, C1_WRAP_NONCE, c1Material, c1Payload, sealDeterministically } from "./test-support/wallet-container";

// The wallet backup container (derived-keys-spec.md §4). The published example is reproduced byte for
// byte; every other case is built from it or against it. Every key in here is a published or a
// disposable fixture: nothing is signed, broadcast or funded.

/** What §9.1 publishes about container C1, as the specification prints it. */
const C1_PAYLOAD_TEXT = '{"archive":[],"boxSeed":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f","bsv":{"address":"1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH","wif":"KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn"},"createdAt":"2026-12-08T00:00:00.000Z","ledger":[],"lines":[],"nextLine":0,"payloadVersion":1,"registry":[],"revision":0}';
const C1_PAYLOAD_SHA256 = "8d369467faa023948d9c43bb52262f4639fa770ade3f449c80ecb71426f06c2b";
const C1_FILE_BYTES = 484;
const C1_FILE_SHA256 = "bed7d2796d15ece4693f0faf391497cad82f226e1512a26ba727e8cff47a007a";
const C1_WRAPPED_DEK = "84352e04c66e391fcb5d1eef796a241f390e51022e16b5d14011692c4a06ea76";
const C1_PAYLOAD_TAG = "1a6e8d2fe3aae2049ab7a84ab97c7017";

const TEMP_PREFIX = "boxsv-wallet-container-";
const NOW = "2026-12-08T00:00:00.000Z";
const WRONG = "wrong horse battery staple";

let example: Promise<Uint8Array> | null = null;
/** The published example, sealed once at the production cost and read by every test that needs it. */
const exampleFile = (): Promise<Uint8Array> => (example ??= sealDeterministically(c1Payload(), C1_PASSWORD));
let cheap: Promise<Uint8Array> | null = null;
/** The same payload at the floor of the allowed cost: for the cases that must reach a derivation to be refused. */
const cheapFile = (): Promise<Uint8Array> => (cheap ??= sealDeterministically(c1Payload(), C1_PASSWORD, c1Material(), { scryptN: MIN_SCRYPT_N }));

function temp(): string {
  return mkdtempSync(join(tmpdir(), TEMP_PREFIX));
}

const sha256Hex = (bytes: Uint8Array): string => toHex(sha256(bytes));
const latin1 = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes);

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let i = 0; i < needle.length; i++) {
      if (haystack[at + i] !== needle[i]) continue outer;
    }
    return true;
  }
  return false;
}

/** The error a call threw, or a failure that says it was not refused. */
async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("it was not refused"),
    (thrown: unknown) => thrown,
  );
}

/** The error a synchronous call threw, or a failure that says it was not refused. */
function errorOfCall(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return new Error("it was not refused");
}

function describeError(error: unknown): string {
  if (error instanceof WalletContainerError) return `a ${error.code} refusal "${error.message}"`;
  return error instanceof Error ? `${error.constructor.name} "${error.message}"` : String(error);
}

/** Waits for a call that must be refused, and checks that it threw the typed refusal it should. */
async function refusal(promise: Promise<unknown>, code: WalletContainerErrorCode, message: RegExp, what: string): Promise<void> {
  const error = await errorOf(promise);
  if (!(error instanceof WalletContainerError) || error.code !== code || !message.test(error.message)) {
    throw new Error(`${what}: expected a ${code} refusal matching ${message}, got ${describeError(error)}`);
  }
}

/** A synchronous call that must be refused, and the refusal it should throw. */
function refusalNow(action: () => unknown, code: WalletContainerErrorCode, message: RegExp, what: string): WalletContainerError {
  const error = errorOfCall(action);
  if (!(error instanceof WalletContainerError) || error.code !== code || !message.test(error.message)) {
    throw new Error(`${what}: expected a ${code} refusal matching ${message}, got ${describeError(error)}`);
  }
  return error;
}

/** Little-endian bytes of a 32-bit integer: how the header stores kdfId, scryptN, scryptR and scryptP. */
const le32 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];

/** A copy of the example with `bytes` written at `at`. */
async function patched(at: number, bytes: number[]): Promise<Uint8Array> {
  const file = Uint8Array.from(await exampleFile());
  file.set(bytes, at);
  return file;
}

let noise = 0x6d2b79f5;
/** Deterministic opaque bytes (an xorshift): a stand-in for data whose content does not matter. */
function pseudoBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    noise ^= noise << 13;
    noise ^= noise >>> 17;
    noise ^= noise << 5;
    out[i] = noise & 0xff;
  }
  return out;
}

/** A stand-in for a signed transaction: nVersion 02000000, then opaque bytes. Never a real transaction. */
function transactionHex(bytes: number): string {
  return "02000000" + toHex(pseudoBytes(bytes - 4));
}

const digestOf = (tx: string): string => sha256Hex(fromHex(tx));
const byKeyId = (a: { keyId: string }, b: { keyId: string }): number => (a.keyId < b.keyId ? -1 : 1);
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : 1);
const byBoxId = (a: { boxId: string }, b: { boxId: string }): number => (a.boxId < b.boxId ? -1 : 1);

/** A ledger record whose signed bytes are archived under the name of the ledger's bytes file. */
function archivedRecord(keyId: string, intentId: string, tx: string, state: "signed" | "released"): LedgerRecord {
  return { version: 1, keyId, intentId, state, bytes: { file: `${keyId}.${intentId}.tx`, sha256: digestOf(tx), length: tx.length / 2 }, created: NOW, updated: NOW };
}

/** One of everything a payload can carry: every ledger state, every line state, a pending move, a history, a lost Box, a non-ASCII label. */
function samplePayload(): WalletPayload {
  const [seed, issuer, collection, manifest, box1, box2, box1Txid, pendingTxid, plan, line0, line0Key1, line1, line2, line5, spent, reserved] =
    ["seed", "issuer", "collection", "manifest", "box-1", "box-2", "box-1-txid", "pending-txid", "plan", "line-0", "line-0-key-1", "line-1", "line-2", "line-5", "spent-key", "reserved-key"].map(fixtureHash);
  const tx1 = transactionHex(100_039);
  const tx2 = transactionHex(1_000);
  const ledger: LedgerRecord[] = [
    archivedRecord(line0, "intent-0001", tx1, "released"),
    { version: 1, keyId: spent, intentId: "intent-0002", state: "quarantined", reason: "spent on chain; bytes not in this backup", created: NOW, updated: NOW },
    archivedRecord(line0Key1, "intent-0003", tx2, "signed"),
    { version: 1, keyId: reserved, intentId: "intent-0004", state: "reserved", created: NOW, updated: NOW },
  ];
  ledger.sort(byKeyId);
  const registry: WalletBoxRecord[] = [
    {
      boxId: box1, label: "Caja nº 7 — ☑", network: 0, issuerId: issuer, collectionId: collection,
      outpoint: { txid: box1Txid, vout: 0, satoshis: "1000" },
      scriptHex: toHex(pseudoBytes(37_085)), official: true, officialReasons: ["continuation form", "masked template hash"], holder: "self",
      pending: {
        action: "seal", planDigest: plan, keyId: line0, intentId: "intent-0001", txid: pendingTxid, bytes: 100_039, feeSats: "8903", targetKeyId: line0Key1,
        successor: { owner: line0Key1, phase: "SEALED", phaseCode: 1, sealNo: "1", gen: "2", contentRef: manifest, price: "0", sellerHash: ZERO20 },
        claimTxHex: null, signedAt: NOW, exportedTo: "D:\\backups\\box-1-seal.tx", exportedAt: NOW, watch: null, broadcastAt: null,
      },
      history: [{ via: "owner", signingKey: line0, action: "seal", txid: pendingTxid, fromTxid: box1Txid, fromVout: 0, toKeyId: line0Key1, at: NOW }],
      importedAt: NOW, updatedAt: NOW,
    },
    {
      boxId: box2, label: "Gone", network: 0, issuerId: issuer, collectionId: collection,
      outpoint: { txid: fixtureHash("box-2-txid"), vout: 1, satoshis: "1" },
      scriptHex: toHex(pseudoBytes(37_086)), official: true, officialReasons: [], holder: "external", pending: null, history: [],
      lost: { kind: "raced", reason: "The Box was spent by another transaction.", at: NOW, outpoint: { txid: fixtureHash("box-2-old-txid"), vout: 0 }, byTxid: fixtureHash("box-2-by-txid"), spentBy: null },
      importedAt: NOW, updatedAt: NOW,
    },
  ];
  registry.sort(byBoxId);
  const archive = [{ id: `${line0}.intent-0001`, tx: tx1 }, { id: `${line0Key1}.intent-0003`, tx: tx2 }];
  archive.sort(byId);
  return {
    archive,
    boxSeed: seed,
    bsv: c1Payload().bsv,
    createdAt: NOW,
    ledger,
    lines: [
      { boxId: box1, index: 0, keyIds: [line0Key1], label: "Caja nº 7", receiveKeyId: line0, startGen: 1, state: "bound" },
      { boxId: null, index: 1, keyIds: [], label: "next purchase", receiveKeyId: line1, startGen: null, state: "issued" },
      { boxId: null, index: 2, keyIds: [], label: "", receiveKeyId: line2, startGen: null, state: "excluded" },
      // Indices 3 and 4 were issued by a device this backup never saw: the counter was caught up from a funded line.
      { boxId: null, index: 5, keyIds: [], label: "caught up", receiveKeyId: line5, startGen: null, state: "issued" },
    ],
    nextLine: 6,
    payloadVersion: 1,
    registry,
    revision: 7,
  };
}

/** The sample payload as the container writes it, as text. */
function sampleText(): string {
  return new TextDecoder().decode(walletPayloadBytes(samplePayload()));
}

/** The sample payload with one change, still written as canonical JSON. */
function edited(change: (value: Record<string, any>) => void): Uint8Array {
  const value = JSON.parse(canonicalJson(samplePayload())) as Record<string, any>;
  change(value);
  return utf8(canonicalJson(value));
}

/**
 * A container with no wrap (wrap count 0), built here from the layout of §4.3 alone. It shares no
 * code with the builder, so the reader is checked against an independent construction, and it can
 * carry any plaintext: that is how a malformed payload gets inside a file whose tags are valid.
 */
function handSeal(plaintext: Uint8Array, dataKey: Uint8Array = fromHex(C1_DATA_KEY)): Uint8Array {
  const payloadNonce = fromHex(C1_PAYLOAD_NONCE);
  const header = concat(utf8("DOGFOODW"), Uint8Array.of(1, 0), fromHex(C1_FILE_ID), writeLe(BigInt(plaintext.length), 8), Uint8Array.of(0), payloadNonce);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(dataKey), Buffer.from(payloadNonce));
  cipher.setAAD(Buffer.from(header));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return concat(header, new Uint8Array(cipher.getAuthTag()), new Uint8Array(ciphertext));
}

/** The payload, or a refusal, that a file with no wrap carries. */
const openByKey = (file: Uint8Array, key: Uint8Array = fromHex(C1_DATA_KEY)): Promise<WalletPayload> => openWalletContainerWithKey(file, key);

/** The one pending move of the sample. */
const pendingOf = (payload: WalletPayload): WalletBoxRecord["pending"] => payload.registry.find((box) => box.pending)!.pending!;

afterAll(() => {
  // every temporary directory the tests made is gone again, and atomicWrite left no `*.tmp-*` anywhere
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX))).toEqual([]);
});

describe("the published example (specification §9.1, container C1)", () => {
  test("the payload of the example comes out of the canonical serialisation byte for byte", () => {
    const bytes = walletPayloadBytes(c1Payload());
    expect(bytes.length).toBe(328);
    expect(new TextDecoder().decode(bytes)).toBe(C1_PAYLOAD_TEXT);
    expect(sha256Hex(bytes)).toBe(C1_PAYLOAD_SHA256);
  });

  test("the file is reproduced exactly: 484 bytes, the published SHA-256, wrapped data key and payload tag", async () => {
    const file = await exampleFile();
    expect(file.length).toBe(C1_FILE_BYTES);
    expect(sha256Hex(file)).toBe(C1_FILE_SHA256);
    expect(toHex(file.subarray(80, 112))).toBe(C1_WRAPPED_DEK);
    expect(toHex(file.subarray(140, 156))).toBe(C1_PAYLOAD_TAG);
    // every field stands at the offset §4.3 gives it
    expect(latin1(file.subarray(0, 8))).toBe("DOGFOODW");
    expect(toHex(file.subarray(8, 10))).toBe("0100");
    expect(toHex(file.subarray(10, 26))).toBe(C1_FILE_ID);
    expect(toHex(file.subarray(26, 34))).toBe("4801000000000000");
    expect(toHex(file.subarray(34, 52))).toBe("01" + "01" + "01000000" + "00000200" + "08000000" + "01000000");
    expect(toHex(file.subarray(52, 68))).toBe(C1_KDF_SALT);
    expect(toHex(file.subarray(68, 80))).toBe(C1_WRAP_NONCE);
    expect(toHex(file.subarray(128, 140))).toBe(C1_PAYLOAD_NONCE);
    expect(SCRYPT_COST).toEqual({ n: 131072, r: 8, p: 1 });
    // nothing secret stands in the clear (§9.3's search): not as text, in either case of hex, not as raw bytes
    const text = latin1(file);
    for (const secret of [c1Payload().boxSeed, c1Payload().boxSeed.toUpperCase(), c1Payload().bsv.wif, c1Payload().bsv.address, C1_PASSWORD, C1_DATA_KEY, C1_DATA_KEY.toUpperCase()]) {
      expect(text.includes(secret)).toBe(false);
    }
    const rawPrivateKey = new Uint8Array(32);
    rawPrivateKey[31] = 1; // the public test scalar 1
    for (const secret of [fromHex(c1Payload().boxSeed), fromHex(C1_DATA_KEY), utf8(C1_PASSWORD), rawPrivateKey]) {
      expect(contains(file, secret)).toBe(false);
    }
    // and it opens, to the very payload
    expect(await openWalletContainer(file, C1_PASSWORD)).toEqual(c1Payload());
  });
});

describe("opening: a wrong password, or one changed byte anywhere, is refused and returns nothing", () => {
  test("a wrong password is refused; the same password in another Unicode spelling opens", async () => {
    const file = await cheapFile();
    await refusal(openWalletContainer(file, WRONG), "CONTAINER_PASSWORD", /wrong password or damaged file/, "a wrong password");
    await refusal(openWalletContainer(file, C1_PASSWORD + " "), "CONTAINER_PASSWORD", /wrong password or damaged file/, "a trailing space");
    await refusal(openWalletContainer(file, ""), "CONTAINER_ARGUMENT", /non-empty password/, "an empty password");
    // NFKC, then UTF-8: one spelling per password, exactly as kdf.ts normalises
    const sealed = await sealDeterministically(c1Payload(), "caf\u00e9 correct horse battery staple", c1Material(), { scryptN: MIN_SCRYPT_N });
    expect(await openWalletContainer(sealed, "cafe\u0301 correct horse battery staple")).toEqual(c1Payload());
    await refusal(openWalletContainer(sealed, "cafe correct horse battery staple"), "CONTAINER_PASSWORD", /wrong password or damaged file/, "a letter dropped");
  });

  test("one flipped byte in every region of the file is refused, each by the check that owns the region", async () => {
    const file = await exampleFile();
    // region, first byte, length, the code it is refused with, and who sees it: the clear header, or only a tag
    const regions: [string, number, number, WalletContainerErrorCode, "header" | "tag"][] = [
      ["identifier (magic)", 0, 8, "CONTAINER_NOT_BACKUP", "header"],
      ["format version", 8, 2, "CONTAINER_VERSION", "header"],
      ["file identifier", 10, 16, "CONTAINER_DAMAGED", "tag"],
      ["payload length", 26, 8, "CONTAINER_DAMAGED", "header"],
      ["wrap count", 34, 1, "CONTAINER_DAMAGED", "header"],
      ["wrap kind", 35, 1, "CONTAINER_FORMAT", "header"],
      ["KDF identifier", 36, 4, "CONTAINER_FORMAT", "header"],
      ["scrypt N", 40, 4, "CONTAINER_FORMAT", "header"],
      ["scrypt r", 44, 4, "CONTAINER_FORMAT", "header"],
      ["scrypt p", 48, 4, "CONTAINER_FORMAT", "header"],
      ["KDF salt", 52, 16, "CONTAINER_PASSWORD", "tag"],
      ["wrap nonce", 68, 12, "CONTAINER_PASSWORD", "tag"],
      ["wrapped data key", 80, 32, "CONTAINER_PASSWORD", "tag"],
      ["wrap tag", 112, 16, "CONTAINER_PASSWORD", "tag"],
      ["payload nonce", 128, 12, "CONTAINER_DAMAGED", "tag"],
      ["payload tag", 140, 16, "CONTAINER_DAMAGED", "tag"],
      ["ciphertext", 156, 328, "CONTAINER_DAMAGED", "tag"],
    ];
    // the regions tile the file exactly, in the order §4.3 lists them
    let end = 0;
    for (const [region, at, bytes] of regions) {
      expect([region, at]).toEqual([region, end]);
      end = at + bytes;
    }
    expect(end).toBe(C1_FILE_BYTES);
    for (const [region, at, bytes, code, seenBy] of regions) {
      // the first byte of every region; of the ciphertext, the last byte of the file as well
      for (const offset of bytes > 300 ? [at, at + bytes - 1] : [at]) {
        const damaged = await patched(offset, [file[offset]! ^ 0x01]);
        expect(damaged.length).toBe(C1_FILE_BYTES);
        await refusal(openWalletContainer(damaged, C1_PASSWORD), code, /./, `a flipped byte at ${offset} (${region})`);
        if (seenBy === "header") refusalNow(() => readWalletContainerInfo(damaged), code, /./, `the header of a file with a flipped byte at ${offset} (${region})`);
        // the clear header cannot tell this byte is wrong (a public field simply reads differently): only a tag can
        else expect(readWalletContainerInfo(damaged)).toMatchObject({ payloadLength: 328, wrapCount: 1, kdf: { n: 131072, r: 8, p: 1 } });
      }
    }
  });

  test("a truncated, padded, empty or foreign file is refused as what it is", async () => {
    const file = await exampleFile();
    await refusal(openWalletContainer(file.subarray(0, C1_FILE_BYTES - 1), C1_PASSWORD), "CONTAINER_DAMAGED", /file is 483 bytes but its header describes 484/, "one byte short");
    await refusal(openWalletContainer(concat(file, Uint8Array.of(0)), C1_PASSWORD), "CONTAINER_DAMAGED", /file is 485 bytes but its header describes 484/, "one byte long");
    await refusal(openWalletContainer(new Uint8Array(0), C1_PASSWORD), "CONTAINER_NOT_BACKUP", /not a wallet backup/, "an empty file");
    await refusal(openWalletContainer(file.subarray(0, 62), C1_PASSWORD), "CONTAINER_NOT_BACKUP", /not a wallet backup/, "62 bytes");
    await refusal(openWalletContainer(utf8("DOGFOODW"), C1_PASSWORD), "CONTAINER_NOT_BACKUP", /not a wallet backup/, "the magic alone");
    // the retired per-key backup, and any other text, is not this file. (The length is checked first,
    // as §4.4 orders: a short file is no backup before its first byte is read.)
    const retired = utf8(JSON.stringify({ format: "boxsv-lamport-backup", version: 1, keyId: "00".repeat(32), filler: "x".repeat(200) }));
    await refusal(openWalletContainer(retired, C1_PASSWORD), "CONTAINER_NOT_BACKUP", /does not start with DOGFOODW/, "another format");
    await refusal(openWalletContainer(utf8('{"format":"boxsv-lamport-backup","version":1}'), C1_PASSWORD), "CONTAINER_NOT_BACKUP", /not a wallet backup/, "another format, short");
    await refusal(openWalletContainer(await patched(0, [...utf8("LAMPORT ")]), C1_PASSWORD), "CONTAINER_NOT_BACKUP", /does not start with DOGFOODW/, "another magic");
  });

  test("a format version this reader does not speak is refused by its number", async () => {
    for (const version of [0, 2, 65535]) {
      await refusal(openWalletContainer(await patched(8, le32(version).slice(0, 2)), C1_PASSWORD), "CONTAINER_VERSION", new RegExp(`format version ${version} is not supported`), `format version ${version}`);
    }
  });
});

describe("opening: the header is checked before any key derivation runs", () => {
  test("a scrypt cost below the floor or above the ceiling is refused before any key derivation runs", async () => {
    const cases: [string, number, number[], RegExp][] = [
      ["N below the floor (2^14)", 40, le32(2 ** 14), /scrypt cost N = 16384 is outside 32768\.\.1048576/],
      ["N above the ceiling (2^21)", 40, le32(2 ** 21), /scrypt cost N = 2097152 is outside 32768\.\.1048576/],
      ["N far above the ceiling (2^28)", 40, le32(2 ** 28), /scrypt cost N = 268435456 is outside/],
      ["N not a power of two", 40, le32(131_073), /must be a power of two/],
      ["N zero", 40, le32(0), /scrypt cost N = 0 is outside/],
      ["r = 9", 44, le32(9), /scrypt r must be 8, not 9/],
      ["r = 0", 44, le32(0), /scrypt r must be 8, not 0/],
      ["p = 2", 48, le32(2), /scrypt p must be 1, not 2/],
      ["p = 0", 48, le32(0), /scrypt p must be 1, not 0/],
      ["KDF identifier 2", 36, le32(2), /KDF identifier 2 is not supported/],
      ["wrap kind 0", 35, [0], /wrap kind 0 is not supported/],
      ["wrap kind 2", 35, [2], /wrap kind 2 is not supported/],
      ["wrap count 2", 34, [2], /wrap count 2 is not 1/],
    ];
    expect(MIN_SCRYPT_N).toBe(2 ** 15);
    expect(MAX_SCRYPT_N).toBe(2 ** 20);
    expect(SCRYPT_COST.n).toBe(2 ** 17);
    for (const [what, at, bytes, message] of cases) {
      const file = await patched(at, bytes);
      // what the owner is told before any password is asked for
      refusalNow(() => readWalletContainerInfo(file), "CONTAINER_FORMAT", message, `the header of a file with ${what}`);
      // with the password: the same refusal, by name
      await refusal(openWalletContainer(file, C1_PASSWORD), "CONTAINER_FORMAT", message, `opening a file with ${what}`);
      // and with a password argument that is itself refused. The derivation is fed the checked
      // password, so a file refused before the password is checked has not reached it. That order is
      // what catches a cost below the floor, which would derive in a millisecond: timing cannot.
      await refusal(openWalletContainer(file, ""), "CONTAINER_FORMAT", message, `opening a file with ${what} and no password`);
    }
    // a valid file with that same refused password argument names the password, not the file
    await refusal(openWalletContainer(await exampleFile(), ""), "CONTAINER_ARGUMENT", /non-empty password/, "no password");
    // and the heaviest case costs nothing: one derivation at 2^21 takes seconds and a gigabyte
    const heavy = await patched(40, le32(2 ** 21));
    const started = performance.now();
    await refusal(openWalletContainer(heavy, C1_PASSWORD), "CONTAINER_FORMAT", /scrypt cost N = 2097152/, "N = 2^21");
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  test("a header that lies about its payload length is refused, at the bounds of the field too", async () => {
    // 2^32 with a 484-byte file: one more than the field may carry
    await refusal(openWalletContainer(await patched(26, [0, 0, 0, 0, 1, 0, 0, 0]), C1_PASSWORD), "CONTAINER_FORMAT", /payload length 4294967296 is outside 1\.\.2\^32-1/, "payload length 2^32");
    // 0 with a file that is all header
    const bare = concat(utf8("DOGFOODW"), Uint8Array.of(1, 0), fromHex(C1_FILE_ID), new Uint8Array(8), Uint8Array.of(1), new Uint8Array(93), new Uint8Array(28));
    expect(bare.length).toBe(156);
    await refusal(openWalletContainer(bare, C1_PASSWORD), "CONTAINER_FORMAT", /payload length 0 is outside/, "payload length 0");
  });

  test("a cost inside the allowed range but not the one the file was sealed with fails the wrap tag", async () => {
    // The header is valid, so the reader does derive a key: at another cost it is the wrong one.
    const other = Uint8Array.from(await cheapFile());
    other.set(le32(2 ** 16), 40);
    expect(readWalletContainerInfo(other).kdf?.n).toBe(2 ** 16);
    await refusal(openWalletContainer(other, C1_PASSWORD), "CONTAINER_PASSWORD", /wrong password or damaged file/, "another allowed cost");
  });
});

describe("the payload inside: its version and shape are checked before anything is returned", () => {
  test("a payload of another version, or with a field missing, extra or malformed, is refused", async () => {
    const broken = walletPayloadBytes(samplePayload());
    const at = broken.findIndex((byte: number, i: number) => byte === 0xc2 && broken[i + 1] === 0xba);
    broken[at + 1] = 0x41; // "º" (C2 BA) loses its continuation byte
    const cases: [string, Uint8Array, RegExp][] = [
      ["payload version 2", edited((v) => { v.payloadVersion = 2; }), /payloadVersion must be 1, not 2/],
      ["payload version missing", edited((v) => { delete v.payloadVersion; }), /payloadVersion must be 1, not undefined/],
      ["a field missing", edited((v) => { delete v.lines; }), /the payload is missing the field lines/],
      ["an unknown field", edited((v) => { v.owner = "someone"; }), /owner is an unknown field/],
      ["a seed of all zero", edited((v) => { v.boxSeed = "00".repeat(32); }), /boxSeed must not be all zero/],
      ["a seed of 31 bytes", edited((v) => { v.boxSeed = "00".repeat(31); }), /boxSeed must be 32 bytes of lowercase hex/],
      ["a seed in uppercase hex", edited((v) => { v.boxSeed = v.boxSeed.toUpperCase(); }), /boxSeed must be 32 bytes of lowercase hex/],
      ["an address that is not the key's", edited((v) => { v.bsv.address = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMJ"; }), /bsv\.address is not the address of bsv\.wif/],
      ["a WIF that is not one", edited((v) => { v.bsv.wif = "not a wif"; }), /bsv\.wif is not a wallet import format key/],
      ["a testnet WIF with its own testnet address", edited((v) => { v.bsv = { address: new PrivateKey(1).toAddress("testnet"), wif: new PrivateKey(1).toWif([0xef]) }; }), /bsv\.wif is not a mainnet WIF/],
      ["archived bytes the archive does not carry", edited((v) => { v.archive = []; }), /ledger\[\d\]\.bytes names the archive entry .* which the archive does not carry/],
      ["a ledger digest that is not the digest of the archived bytes", edited((v) => { v.archive[0].tx = transactionHex(v.archive[0].tx.length / 2); }), /ledger\[\d\]\.bytes does not describe the archived transaction/],
      ["archived bytes shorter than the ledger says", edited((v) => { v.archive[0].tx = v.archive[0].tx.slice(0, -2); }), /ledger\[\d\]\.bytes does not describe the archived transaction/],
      ["a signed record without archived bytes", edited((v) => { delete v.ledger.find((record: LedgerRecord) => record.state === "signed").bytes; }), /ledger\[\d\]\.bytes is required while the key is signed/],
      ["an unknown ledger state", edited((v) => { v.ledger[0].state = "spent"; }), /ledger\[0\]\.state must be one of reserved, signed, released, quarantined/],
      ["a ledger record with a field missing", edited((v) => { delete v.ledger[0].created; }), /ledger\[0\] is missing the field created/],
      ["a ledger record with an unknown field", edited((v) => { v.ledger[0].note = "x"; }), /ledger\[0\]\.note is an unknown field/],
      ["an archive that is not ascending", edited((v) => { v.archive.reverse(); }), /archive is not strictly ascending/],
      ["a ledger that is not ascending", edited((v) => { v.ledger.reverse(); }), /ledger is not strictly ascending/],
      ["a registry that is not ascending", edited((v) => { v.registry.reverse(); }), /registry is not strictly ascending/],
      ["lines that are not ascending", edited((v) => { v.lines.reverse(); }), /lines is not strictly ascending/],
      ["a line index past the key counter", edited((v) => { v.nextLine = 1; }), /lines\[\d\]\.index is not below the key counter nextLine = 1/],
      ["a negative key counter", edited((v) => { v.nextLine = -1; }), /nextLine must be an integer/],
      ["a negative revision", edited((v) => { v.revision = -1; }), /revision must be an integer/],
      ["a fractional revision", utf8(sampleText().replace('"revision":7', '"revision":7.5')), /revision must be an integer/],
      ["an issued line that claims a Box", edited((v) => { v.lines.find((line: { state: string }) => line.state === "issued").boxId = fixtureHash("box-1"); }), /lines\[\d\] is issued and carries neither a Box nor a start generation/],
      ["a bound line without a start generation", edited((v) => { v.lines[0].startGen = null; }), /lines\[0\]\.startGen must be an integer/],
      ["an unknown line state", edited((v) => { v.lines[0].state = "spent"; }), /lines\[0\]\.state must be one of issued, bound, excluded/],
      ["the transaction the container re-reads from the chain", edited((v) => { v.registry[0].parentTxHex = "00"; }), /registry\[0\]\.parentTxHex is an unknown field/],
      ["the signed bytes of a history entry", edited((v) => { v.registry[0].history[0].signedHex = "00"; }), /registry\[0\]\.history\[0\]\.signedHex is an unknown field/],
      ["a Box record with a field missing", edited((v) => { delete v.registry[0].outpoint; }), /registry\[0\] is missing the field outpoint/],
      ["a pending move of an unknown action", edited((v) => { pendingOf(v as unknown as WalletPayload)!.action = "deposit" as never; }), /pending\.action must be one of seal, transfer/],
      ["a lost Box that is not `raced`", edited((v) => { v.registry.find((box: { lost?: unknown }) => box.lost).lost.kind = "evicted"; }), /lost\.kind must be "raced"/],
      ["a lost Box written as null instead of absent", edited((v) => { v.registry[0].lost = null; }), /registry\[0\]\.lost must be an object/],
      ["not JSON", utf8("this is not a wallet payload"), /the decrypted payload is not JSON/],
      ["not UTF-8", broken, /not well-formed UTF-8/],
      ["a byte order mark", concat(Uint8Array.of(0xef, 0xbb, 0xbf), walletPayloadBytes(samplePayload())), /starts with a byte order mark/],
      ["a duplicate key", utf8(sampleText().replace('"revision":7', '"revision":7,"revision":8')), /not canonical JSON/],
      ["keys in another order", utf8(sampleText().replace('"nextLine":6,"payloadVersion":1', '"payloadVersion":1,"nextLine":6')), /not canonical JSON/],
      ["a trailing newline", concat(walletPayloadBytes(samplePayload()), Uint8Array.of(10)), /not canonical JSON/],
      ["whitespace", utf8(sampleText().replace('"archive":[', '"archive": [')), /not canonical JSON/],
      ["a literal character written escaped", utf8(sampleText().replace("Caja", "C\\u0061ja")), /not canonical JSON/],
    ];
    for (const [what, plaintext, message] of cases) {
      // The file is valid and both tags verify: only the payload is at fault.
      await refusal(openByKey(handSeal(plaintext)), "CONTAINER_PAYLOAD", message, `a payload with ${what}`);
    }
    // an empty payload never gets that far: its length is refused with the header, before any key is used
    await refusal(openByKey(handSeal(new Uint8Array(0))), "CONTAINER_FORMAT", /payload length 0 is outside/, "an empty payload");
  });

  test("the same refusal comes back through the password form, at the end of the production opening order", async () => {
    // The builder will not seal an invalid payload, so the payload seal is made here, under the data
    // key of a valid password-form file, in place of its own.
    const sealed = await cheapFile();
    // the example's own size, so the header of the valid file still describes it
    const bad = utf8(canonicalJson({ ...c1Payload(), payloadVersion: 3 }));
    expect(bad.length).toBe(328);
    const header = sealed.subarray(0, 140);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(fromHex(C1_DATA_KEY)), Buffer.from(sealed.subarray(128, 140)));
    cipher.setAAD(Buffer.from(header));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(bad)), cipher.final()]);
    const file = concat(header, new Uint8Array(cipher.getAuthTag()), new Uint8Array(ciphertext));
    expect(file.length).toBe(140 + 16 + bad.length);
    await refusal(openWalletContainer(file, C1_PASSWORD), "CONTAINER_PAYLOAD", /payloadVersion must be 1, not 3/, "a bad payload behind a valid wrap");
  });

  test("a well-formed payload with one of everything round-trips; non-ASCII text is literal UTF-8", async () => {
    const sample = samplePayload();
    const bytes = walletPayloadBytes(sample);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('"label":"Caja nº 7 — ☑"');
    expect(text).not.toMatch(/\\u[0-9a-f]{4}/);
    expect(text).not.toContain("parentTxHex");
    expect(text).not.toContain("signedHex");
    expect(validateWalletPayload(sample)).toBe(sample);
    const opened = await openByKey(handSeal(bytes));
    expect(opened).toEqual(sample);
    expect(canonicalJson(opened)).toBe(text);
    // a watch record is carried as it stands: the app already shows one it cannot read as unreadable,
    // and that must not lock an owner out of the whole backup
    const watch = { version: 1, status: "pending", note: "whatever the core wrote" };
    const withWatch = edited((v) => { v.registry.find((box: { pending: unknown }) => box.pending).pending.watch = watch; });
    expect<unknown>(pendingOf(await openByKey(handSeal(withWatch)))!.watch).toEqual(watch);
    // the hand-over outcome of a sent move is carried the same way: one of its two words, or nothing
    for (const outcome of ["accepted", "unclear"] as const) {
      const withOutcome = edited((v) => { v.registry.find((box: { pending: unknown }) => box.pending).pending.handoffOutcome = outcome; });
      expect(pendingOf(await openByKey(handSeal(withOutcome)))!.handoffOutcome).toBe(outcome);
      expect(validateWalletPayload(JSON.parse(new TextDecoder().decode(withOutcome)))).toEqual(JSON.parse(new TextDecoder().decode(withOutcome)));
    }
    const notAnOutcome = edited((v) => { v.registry.find((box: { pending: unknown }) => box.pending).pending.handoffOutcome = "maybe"; });
    await refusal(openByKey(handSeal(notAnOutcome)), "CONTAINER_PAYLOAD", /handoffOutcome must be one of accepted, unclear/, "a hand-over outcome that is not one of its two words");
  });

  test("the reader leaves the caller's file and key exactly as they were", async () => {
    const file = handSeal(walletPayloadBytes(samplePayload()));
    const key = fromHex(C1_DATA_KEY);
    const [fileBefore, keyBefore] = [toHex(file), toHex(key)];
    await openByKey(file, key);
    const wrong = fromHex(C1_DATA_KEY);
    wrong[31]! ^= 1;
    await openByKey(file, wrong).catch(() => undefined);
    expect([toHex(file), toHex(key)]).toEqual([fileBefore, keyBefore]);
    const owned = await cheapFile();
    const ownedBefore = toHex(owned);
    await openWalletContainer(owned, C1_PASSWORD);
    await openWalletContainer(owned, "wrong").catch(() => undefined);
    expect(toHex(owned)).toBe(ownedBefore);
  });

  test("sealing refuses such a payload before anything is derived", async () => {
    await refusal(sealWalletContainer({ ...c1Payload(), payloadVersion: 2 } as unknown as WalletPayload, C1_PASSWORD), "CONTAINER_PAYLOAD", /payloadVersion must be 1, not 2/, "sealing a payload of another version");
    await refusal(sealWalletContainer({ ...c1Payload(), lines: undefined } as unknown as WalletPayload, C1_PASSWORD), "CONTAINER_PAYLOAD", /lines must be an array/, "sealing without lines");
    await refusal(sealWalletContainer({ ...c1Payload(), revision: -1 } as WalletPayload, C1_PASSWORD), "CONTAINER_PAYLOAD", /revision must be an integer/, "sealing a negative revision");
    await refusal(sealWalletContainer(c1Payload(), ""), "CONTAINER_ARGUMENT", /non-empty password/, "sealing without a password");
    for (const notAPayload of [null, "a payload", [], 7]) {
      refusalNow(() => validateWalletPayload(notAPayload), "CONTAINER_PAYLOAD", /the payload must be an object/, `validating ${JSON.stringify(notAPayload)}`);
    }
  });
});

describe("the two forms the header names", () => {
  test("the header is read without a password and reports the public fields", async () => {
    const info = readWalletContainerInfo(await exampleFile());
    expect(info).not.toBeInstanceOf(Promise);
    expect(info).toEqual({ formatVersion: 1, fileId: C1_FILE_ID, payloadLength: 328, wrapCount: 1, kdf: { name: "scrypt", n: 131072, r: 8, p: 1 } });
    // the share form: no wrap, so no KDF, and 93 fewer bytes before the payload
    const shared = handSeal(walletPayloadBytes(c1Payload()));
    expect(shared.length).toBe(63 + 328);
    expect(readWalletContainerInfo(shared)).toEqual({ formatVersion: 1, fileId: C1_FILE_ID, payloadLength: 328, wrapCount: 0, kdf: null });
    await refusal(openWalletContainer(shared, C1_PASSWORD), "CONTAINER_FORMAT", /sealed under shares/, "the share form with a password");
    refusalNow(() => readWalletContainerInfo(utf8("DOGFOODW")), "CONTAINER_NOT_BACKUP", /not a wallet backup/, "the magic alone");
    refusalNow(() => readWalletContainerInfo(new Uint8Array(20)), "CONTAINER_NOT_BACKUP", /not a wallet backup/, "20 bytes");
  });

  test("the share form opens with its data key only: a wrong key, or one changed byte, is refused", async () => {
    const file = handSeal(walletPayloadBytes(c1Payload()));
    expect(await openByKey(file)).toEqual(c1Payload());
    const wrong = fromHex(C1_DATA_KEY);
    wrong[31]! ^= 1;
    await refusal(openByKey(file, wrong), "CONTAINER_DAMAGED", /damaged file: the payload does not authenticate/, "a wrong data key");
    const damaged: [number, WalletContainerErrorCode][] = [[0, "CONTAINER_NOT_BACKUP"], [8, "CONTAINER_VERSION"], [10, "CONTAINER_DAMAGED"], [26, "CONTAINER_DAMAGED"], [34, "CONTAINER_DAMAGED"], [35, "CONTAINER_DAMAGED"], [46, "CONTAINER_DAMAGED"], [62, "CONTAINER_DAMAGED"]];
    for (const [at, code] of damaged) {
      const changed = Uint8Array.from(file);
      changed[at]! ^= 0x01;
      // the wrap count read as 1 moves the payload 93 bytes: the length no longer adds up
      await refusal(openByKey(changed), code, /./, `the share form with a flipped byte at ${at}`);
    }
    // a password-form file is not opened by a key, whatever the key is
    await refusal(openByKey(await exampleFile()), "CONTAINER_FORMAT", /sealed by a password/, "the password form with a key");
    await refusal(openByKey(file, new Uint8Array(31)), "CONTAINER_ARGUMENT", /data key must be 32 bytes/, "a short data key");
    await refusal(openByKey(file, "not a key" as unknown as Uint8Array), "CONTAINER_ARGUMENT", /data key must be 32 bytes/, "no data key");
  });
});

describe("sealing with the system random source", () => {
  test("two seals of one payload share no byte of their key material, and both open", async () => {
    const a = await sealWalletContainer(c1Payload(), C1_PASSWORD);
    const b = await sealWalletContainer(c1Payload(), C1_PASSWORD);
    expect(a.length).toBe(C1_FILE_BYTES);
    expect(b.length).toBe(C1_FILE_BYTES);
    // file identifier, KDF salt, wrap nonce, payload nonce, wrapped data key
    for (const [from, to] of [[10, 26], [52, 68], [68, 80], [128, 140], [80, 112]] as const) {
      expect(toHex(a.subarray(from, to))).not.toBe(toHex(b.subarray(from, to)));
    }
    // the fixed material of the example is nowhere in a production seal
    expect(toHex(a.subarray(10, 26))).not.toBe(C1_FILE_ID);
    expect(toHex(a.subarray(52, 68))).not.toBe(C1_KDF_SALT);
    expect(contains(a, fromHex(C1_DATA_KEY))).toBe(false);
    expect(sha256Hex(a)).not.toBe(C1_FILE_SHA256);
    expect(await openWalletContainer(a, C1_PASSWORD)).toEqual(c1Payload());
    expect(await openWalletContainer(b, C1_PASSWORD)).toEqual(c1Payload());
  });

  test("the production seal may be told its file identifier, and nothing else: two seals under one identifier differ in bytes and both open", async () => {
    const fileId = fromHex(C1_FILE_ID);
    const a = await sealWalletContainer(c1Payload(), C1_PASSWORD, { fileId });
    const b = await sealWalletContainer(c1Payload(), C1_PASSWORD, { fileId });
    expect(a.length).toBe(C1_FILE_BYTES);
    expect(b.length).toBe(C1_FILE_BYTES);
    // the identifier given is the identifier carried
    expect(readWalletContainerInfo(a).fileId).toBe(C1_FILE_ID);
    expect(readWalletContainerInfo(b).fileId).toBe(C1_FILE_ID);
    // everything else is new at every seal: KDF salt, wrap nonce, wrapped data key, payload nonce
    for (const [from, to] of [[52, 68], [68, 80], [80, 112], [128, 140]] as const) {
      expect(toHex(a.subarray(from, to))).not.toBe(toHex(b.subarray(from, to)));
    }
    expect(sha256Hex(a)).not.toBe(sha256Hex(b));
    expect(await openWalletContainer(a, C1_PASSWORD)).toEqual(c1Payload());
    expect(await openWalletContainer(b, C1_PASSWORD)).toEqual(c1Payload());
    // the identifier is copied, not kept by reference
    fileId.fill(0);
    expect(readWalletContainerInfo(a).fileId).toBe(C1_FILE_ID);
    // omitted, it is random, as it was before
    expect(readWalletContainerInfo(await sealWalletContainer(c1Payload(), C1_PASSWORD)).fileId).not.toBe(C1_FILE_ID);
    expect(readWalletContainerInfo(await sealWalletContainer(c1Payload(), C1_PASSWORD, {})).fileId).not.toBe(C1_FILE_ID);
    // anything else is refused before a key is derived
    const option = { fileId: new Uint8Array(15) } as unknown as SealOptions;
    await refusal(sealWalletContainer(c1Payload(), C1_PASSWORD, option), "CONTAINER_ARGUMENT", /file identifier must be 16 bytes/, "a short file identifier");
    await refusal(sealWalletContainer(c1Payload(), C1_PASSWORD, { fileId: C1_FILE_ID } as unknown as SealOptions), "CONTAINER_ARGUMENT", /file identifier must be 16 bytes/, "a file identifier that is text");
    await refusal(sealWalletContainer(c1Payload(), C1_PASSWORD, { scryptN: MIN_SCRYPT_N } as unknown as SealOptions), "CONTAINER_ARGUMENT", /unknown seal option scryptN/, "an unknown option");
    await refusal(sealWalletContainer(c1Payload(), C1_PASSWORD, null as unknown as SealOptions), "CONTAINER_ARGUMENT", /seal options must be an object/, "options that are not an object");
  });

  test("about two megabytes of archived moves round-trip: 156 bytes of file per payload byte, nothing lost", async () => {
    const payload = samplePayload();
    const moves = Array.from({ length: 10 }, (_, i) => ({ keyId: fixtureHash(`large-key-${i}`), intentId: `intent-100${i}`, tx: transactionHex(100_039) }));
    payload.archive = [...payload.archive, ...moves.map((move) => ({ id: `${move.keyId}.${move.intentId}`, tx: move.tx }))].sort(byId);
    payload.ledger = [...payload.ledger, ...moves.map((move) => archivedRecord(move.keyId, move.intentId, move.tx, "signed"))].sort(byKeyId);
    const plaintext = walletPayloadBytes(payload);
    // ten moves of the transfer size of the current contract, and the two of the sample: about 2 MB of hex
    const archivedHex = payload.archive.reduce((total, entry) => total + entry.tx.length, 0);
    expect(archivedHex).toBeGreaterThan(2_000_000);
    expect(archivedHex).toBeLessThan(2_400_000);
    expect(plaintext.length).toBeGreaterThan(archivedHex);
    expect(plaintext.length).toBeLessThan(2_600_000);
    const file = await sealWalletContainer(payload, C1_PASSWORD);
    expect(file.length).toBe(156 + plaintext.length);
    expect(readWalletContainerInfo(file)).toMatchObject({ payloadLength: plaintext.length, wrapCount: 1 });
    const opened = await openWalletContainer(file, C1_PASSWORD);
    expect(opened).toEqual(payload);
    expect(opened.archive).toHaveLength(12);
    expect(opened.ledger).toHaveLength(14);
    expect(canonicalJson(opened)).toBe(new TextDecoder().decode(plaintext));
  });
});

// Every wallet file is one payload under a data key, behind one wrap. A session that keeps the key
// and the wrap writes the next file of the wallet under them (specification §5.2 step 3): the
// password is gone from memory after the opening, and nothing is derived again.
describe("a session keeps the key: the next file of a wallet is written under the wrap a file already has (§5.2 step 3)", () => {
  /** The 140 bytes of the header without the 12 of the payload nonce. */
  const WRAP_BYTES = 128;
  const openCheapSession = async (): Promise<WalletContainerSession> => {
    const session = await openWalletContainerSession(await cheapFile(), C1_PASSWORD);
    expect(toHex(session.dataKey)).toBe(C1_DATA_KEY);
    return session;
  };

  test("the published example still reproduces byte for byte, through the seals that are unchanged", async () => {
    const file = await exampleFile();
    expect(file.length).toBe(C1_FILE_BYTES);
    expect(sha256Hex(file)).toBe(C1_FILE_SHA256);
    expect(await openWalletContainer(file, C1_PASSWORD)).toEqual(c1Payload());
  });

  test("opening the example hands back its data key and its wrap; another payload sealed under them keeps the wrap and opens with the password to exactly that payload", async () => {
    const c1 = await exampleFile();
    const session = await openWalletContainerSession(c1, C1_PASSWORD);
    try {
      expect(session.payload).toEqual(c1Payload());
      expect(WRAP_HEADER_BYTES).toBe(WRAP_BYTES);
      expect(session.dataKey.length).toBe(32);
      expect(toHex(session.dataKey)).toBe(C1_DATA_KEY);
      expect(session.wrapHeader.length).toBe(WRAP_BYTES);
      // magic, format version, file identifier, payload length, wrap count, the wrap: the example's own bytes
      expect(toHex(session.wrapHeader)).toBe(toHex(c1.subarray(0, WRAP_BYTES)));
      // the header is a copy: the caller's file is not what the session holds
      expect(session.wrapHeader.buffer).not.toBe(c1.buffer);

      // another payload, as long as the example's
      const other = { ...c1Payload(), revision: 1 };
      expect(new TextDecoder().decode(walletPayloadBytes(other)).length).toBe(C1_PAYLOAD_TEXT.length);
      const file = sealWalletPayloadUnderKey(other, session.dataKey, session.wrapHeader);
      expect(file.length).toBe(C1_FILE_BYTES);
      // the first 140 minus 12 bytes are the example's
      expect(toHex(file.subarray(0, WRAP_BYTES))).toBe(toHex(c1.subarray(0, WRAP_BYTES)));
      // the payload nonce is new, so what follows is a new seal and not a copy
      expect(toHex(file.subarray(WRAP_BYTES, 140))).not.toBe(C1_PAYLOAD_NONCE);
      expect(sha256Hex(file)).not.toBe(C1_FILE_SHA256);
      expect(await openWalletContainer(file, C1_PASSWORD)).toEqual(other);
      // the same public header as the file it came from
      expect(readWalletContainerInfo(file)).toEqual(readWalletContainerInfo(c1));

      // two seals of one payload differ in their nonce, and both open
      const again = sealWalletPayloadUnderKey(other, session.dataKey, session.wrapHeader);
      expect(toHex(file.subarray(WRAP_BYTES, 140))).not.toBe(toHex(again.subarray(WRAP_BYTES, 140)));
      expect(await openWalletContainer(again, C1_PASSWORD)).toEqual(other);

      // a payload of another length rewrites the length field, and nothing else of the wrap
      const longer = { ...c1Payload(), revision: 10 };
      const grown = sealWalletPayloadUnderKey(longer, session.dataKey, session.wrapHeader);
      expect(grown.length).toBe(C1_FILE_BYTES + 1);
      expect(toHex(grown.subarray(0, 26))).toBe(toHex(c1.subarray(0, 26)));
      expect(toHex(grown.subarray(26, 34))).toBe("4901000000000000");
      expect(toHex(grown.subarray(34, WRAP_BYTES))).toBe(toHex(c1.subarray(34, WRAP_BYTES)));
      expect(await openWalletContainer(grown, C1_PASSWORD)).toEqual(longer);

      // the file it all came from is as it was
      expect(sha256Hex(c1)).toBe(C1_FILE_SHA256);
      expect(await openWalletContainer(c1, C1_PASSWORD)).toEqual(c1Payload());
    } finally {
      session.dataKey.fill(0);
    }
  });

  test("a file written under the session's key opens with the password, and with a wrong password or one changed byte it does not open at all", async () => {
    const session = await openCheapSession();
    try {
      const file = sealWalletPayloadUnderKey(c1Payload(), session.dataKey, session.wrapHeader);
      await refusal(openWalletContainer(file, WRONG), "CONTAINER_PASSWORD", /wrong password or damaged file/, "a wrong password on a re-sealed file");
      // where the byte lies decides who refuses it: the identifier and the payload part fail the payload tag, the wrap fails the wrap
      const regions: [number, WalletContainerErrorCode][] = [[10, "CONTAINER_DAMAGED"], [60, "CONTAINER_PASSWORD"], [100, "CONTAINER_PASSWORD"], [135, "CONTAINER_DAMAGED"], [141, "CONTAINER_DAMAGED"], [300, "CONTAINER_DAMAGED"]];
      for (const [at, code] of regions) {
        const changed = new Uint8Array(file);
        changed[at] = changed[at]! ^ 0x01;
        await refusal(openWalletContainer(changed, C1_PASSWORD), code, /./, `a changed byte at ${at} of a re-sealed file`);
        // under the key every byte of the file is authenticated by the payload tag, the wrap included
        refusalNow(() => openWalletPayloadUnderKey(changed, session.dataKey), "CONTAINER_DAMAGED", /./, `a changed byte at ${at} of a re-sealed file, under the key`);
      }
    } finally {
      session.dataKey.fill(0);
    }
  });

  test("a wrong data key cannot seal anything that opens under the wrap it is given", async () => {
    const session = await openCheapSession();
    try {
      const wrong = new Uint8Array(session.dataKey);
      wrong[0] = wrong[0]! ^ 0x80;
      const file = sealWalletPayloadUnderKey(c1Payload(), wrong, session.wrapHeader);
      // the wrap hands out the real key, which did not seal this payload
      await refusal(openWalletContainer(file, C1_PASSWORD), "CONTAINER_DAMAGED", /does not authenticate/, "a payload sealed under a wrong data key");
      refusalNow(() => openWalletPayloadUnderKey(file, session.dataKey), "CONTAINER_DAMAGED", /does not authenticate/, "the same file under the real key");
      // it opens under the key that did seal it, and only under it
      expect(openWalletPayloadUnderKey(file, wrong)).toEqual(c1Payload());
    } finally {
      session.dataKey.fill(0);
    }
  });

  test("what is refused before anything is encrypted", async () => {
    const session = await openCheapSession();
    try {
      refusalNow(() => sealWalletPayloadUnderKey(c1Payload(), new Uint8Array(31), session.wrapHeader), "CONTAINER_ARGUMENT", /data key must be 32 bytes/, "a short data key");
      refusalNow(() => sealWalletPayloadUnderKey(c1Payload(), session.dataKey, new Uint8Array(WRAP_BYTES - 1)), "CONTAINER_ARGUMENT", /wrap header must be the 128 bytes/, "a short wrap header");
      refusalNow(() => sealWalletPayloadUnderKey(c1Payload(), session.dataKey, new Uint8Array(WRAP_BYTES)), "CONTAINER_ARGUMENT", /wrap header is not a password form's: not a wallet backup/, "a wrap header of zero bytes");
      const shareForm = new Uint8Array(session.wrapHeader);
      shareForm[34] = 0;
      refusalNow(() => sealWalletPayloadUnderKey(c1Payload(), session.dataKey, shareForm), "CONTAINER_ARGUMENT", /wrap header is not a password form's/, "a wrap header that says there is no wrap");
      const outOfRange = new Uint8Array(session.wrapHeader);
      outOfRange.set(writeLe(BigInt(MAX_SCRYPT_N * 2), 4), 40);
      refusalNow(() => sealWalletPayloadUnderKey(c1Payload(), session.dataKey, outOfRange), "CONTAINER_ARGUMENT", /wrap header is not a password form's: the scrypt cost/, "a wrap header with a cost no reader accepts");
      refusalNow(() => sealWalletPayloadUnderKey({ ...c1Payload(), revision: -1 }, session.dataKey, session.wrapHeader), "CONTAINER_PAYLOAD", /revision/, "a payload that is not valid");
      const file = await cheapFile();
      refusalNow(() => openWalletPayloadUnderKey(file, new Uint8Array(31)), "CONTAINER_ARGUMENT", /data key must be 32 bytes/, "a short data key for the opener");
    } finally {
      session.dataKey.fill(0);
    }
  });

  test("neither new function reaches the deterministic seal or the material seal, and the re-seal derives nothing", () => {
    for (const opening of [openWalletContainerSession, openWalletPayloadUnderKey]) {
      expect(String(opening)).not.toMatch(/sealWalletContainerWithMaterial|sealDeterministically|randomMaterial/);
    }
    const reseal = String(sealWalletPayloadUnderKey);
    expect(reseal).not.toMatch(/sealWalletContainerWithMaterial|sealDeterministically|randomMaterial/);
    // no key is ever derived in it, and no password is in it
    expect(reseal).not.toMatch(/deriveWrapKey|scrypt|password/);
    expect(sealWalletPayloadUnderKey.length).toBe(3);
    expect(String(openWalletPayloadUnderKey)).not.toMatch(/deriveWrapKey|scrypt|password/);
  });

  test("the session opener wipes everything but the data key, which it hands over intact; the re-seal wipes its plaintext and its copy of the key", async () => {
    // The sizes of the buffers the library zeroes are recorded: every zeroing in it goes through Uint8Array.prototype.fill.
    const zeroed: number[] = [];
    const original = Uint8Array.prototype.fill;
    Uint8Array.prototype.fill = function (this: Uint8Array, value: number): Uint8Array {
      if (value === 0) zeroed.push(this.length);
      return (original as (...args: unknown[]) => Uint8Array).call(this, value);
    };
    const lengths = (): number[] => zeroed.slice().sort((a, b) => a - b);
    const password = utf8(C1_PASSWORD).length;
    try {
      const file = await cheapFile();
      zeroed.length = 0;
      const session = await openWalletContainerSession(file, C1_PASSWORD);
      // the password bytes, the wrap key, the plaintext: the data key is not among them, and it is whole
      expect(lengths()).toEqual([password, 32, 328]);
      expect(toHex(session.dataKey)).toBe(C1_DATA_KEY);

      zeroed.length = 0;
      sealWalletPayloadUnderKey(c1Payload(), session.dataKey, session.wrapHeader);
      // the plaintext, then the copy of the key (the sizes are sorted): the caller's key is untouched
      expect(lengths()).toEqual([32, 328]);
      expect(toHex(session.dataKey)).toBe(C1_DATA_KEY);

      zeroed.length = 0;
      openWalletPayloadUnderKey(file, session.dataKey);
      // the copy of the key, then the plaintext
      expect(lengths()).toEqual([32, 328]);
      expect(toHex(session.dataKey)).toBe(C1_DATA_KEY);

      // where the payload does not open, nobody receives the key that was unwrapped: it is wiped too
      const changed = new Uint8Array(file);
      changed[200] = changed[200]! ^ 0x01;
      zeroed.length = 0;
      await refusal(openWalletContainerSession(changed, C1_PASSWORD), "CONTAINER_DAMAGED", /does not authenticate/, "a file whose payload does not open");
      expect(lengths()).toEqual([password, 32, 32, 328]);

      zeroed.length = 0;
      await refusal(openWalletContainerSession(file, WRONG), "CONTAINER_PASSWORD", /wrong password or damaged file/, "a wrong password at the session opener");
      expect(lengths()).toEqual([utf8(WRONG).length, 32, 32]);
    } finally {
      Uint8Array.prototype.fill = original;
    }
  });

  test("the file identifier in the clear says what a file claims to be, and nothing more", async () => {
    const file = await cheapFile();
    const claimed = walletContainerFileId(file);
    if (claimed === null) throw new Error("the file claims no identifier");
    expect(toHex(claimed)).toBe(C1_FILE_ID);
    // a copy of its own
    expect(claimed.buffer).not.toBe(file.buffer);
    expect(walletContainerFileId(utf8("DOGFOODW"))).toBeNull();
    expect(walletContainerFileId(new Uint8Array(40))).toBeNull();
    expect(walletContainerFileId(new Uint8Array(5))).toBeNull();
    // damaged elsewhere, the claim stands: it is a claim, not a proof
    const changed = new Uint8Array(file);
    changed[200] = changed[200]! ^ 0x01;
    expect(toHex(walletContainerFileId(changed) ?? new Uint8Array())).toBe(C1_FILE_ID);
    refusalNow(() => walletContainerFileId("DOGFOODW" as unknown as Uint8Array), "CONTAINER_ARGUMENT", /bytes \(a Uint8Array\)/, "text for bytes");
  });
});

describe("files", () => {
  test("atomicWrite: the target name only ever names a complete file, and nothing temporary is left behind", () => {
    const dir = temp();
    try {
      const path = join(dir, "wallet.boxw");
      const bytes = utf8("DOGFOODW" + "\u0000\u0001\u00ff".repeat(50));
      atomicWrite(path, bytes);
      expect(toHex(readFileSync(path))).toBe(toHex(bytes));
      atomicWrite(path, "the second complete content");
      expect(readFileSync(path, "utf8")).toBe("the second complete content");
      // a directory that does not exist yet is made
      const nested = join(dir, "backups", "2026", "dogfood-wallet-backup-20261208.boxw");
      atomicWrite(nested, bytes);
      expect(toHex(readFileSync(nested))).toBe(toHex(bytes));
      expect(readdirSync(dir).sort()).toEqual(["backups", "wallet.boxw"]);
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("atomicWrite: when the write cannot complete, the old file is untouched and no temporary file remains", () => {
    const dir = temp();
    try {
      const path = join(dir, "wallet.boxw");
      atomicWrite(path, "complete");
      // the rename cannot put a file where a directory is: the temporary file is removed again
      mkdirSync(join(dir, "folder"));
      expect(() => atomicWrite(join(dir, "folder"), "x")).toThrow();
      // a parent that is a file: refused before anything is written
      writeFileSync(join(dir, "not-a-directory"), "");
      expect(() => atomicWrite(join(dir, "not-a-directory", "wallet.boxw"), "x")).toThrow();
      expect(readdirSync(dir).sort()).toEqual(["folder", "not-a-directory", "wallet.boxw"]);
      expect(readdirSync(join(dir, "folder"))).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe("complete");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("key material", () => {
  test("every key buffer is zeroed after use, on the success path and on every failure path", async () => {
    // There is no handle on a buffer the library owns, so the sizes of the buffers it zeroes are
    // recorded instead: every zeroing in the library goes through Uint8Array.prototype.fill.
    const zeroed: number[] = [];
    const original = Uint8Array.prototype.fill;
    Uint8Array.prototype.fill = function (this: Uint8Array, value: number): Uint8Array {
      if (value === 0) zeroed.push(this.length);
      return (original as (...args: unknown[]) => Uint8Array).call(this, value);
    };
    const lengths = (): number[] => zeroed.slice().sort((a, b) => a - b);
    const password = utf8(C1_PASSWORD).length;
    try {
      zeroed.length = 0;
      await openWalletContainer(await cheapFile(), C1_PASSWORD);
      // the password bytes, the wrap key, the data key, the plaintext
      expect(lengths()).toEqual([password, 32, 32, 328]);

      zeroed.length = 0;
      await openWalletContainer(await cheapFile(), WRONG).catch(() => undefined);
      // the password bytes, the wrap key, and the 32 bytes the refused wrap had returned unauthenticated
      expect(lengths()).toEqual([utf8(WRONG).length, 32, 32]);

      zeroed.length = 0;
      const sample = walletPayloadBytes(samplePayload());
      await openByKey(handSeal(sample));
      // the copy of the data key, the plaintext
      expect(lengths()).toEqual([32, sample.length]);

      zeroed.length = 0;
      const sealed = await sealDeterministically(c1Payload(), C1_PASSWORD, c1Material(), { scryptN: MIN_SCRYPT_N });
      expect(sealed.length).toBe(C1_FILE_BYTES);
      // the canonical payload, the copy of the data key, the wrap key, the password bytes
      expect(lengths()).toEqual([password, 32, 32, 328]);

      // a seal refused before anything is made: no key buffer ever existed
      zeroed.length = 0;
      await sealDeterministically({ ...c1Payload(), revision: -1 }, C1_PASSWORD).catch(() => undefined);
      await sealDeterministically(c1Payload(), "").catch(() => undefined);
      expect(zeroed).toEqual([]);
    } finally {
      Uint8Array.prototype.fill = original;
    }
  });
});

describe("the deterministic seal", () => {
  test("is reachable from the test support only: no runtime module names it", () => {
    const names = ["sealWalletContainerWithMaterial", "test-support/wallet-container"];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "test-support") walk(path);
          continue;
        }
        // every source file but a test, the module that defines the seal, and the test support
        const source = /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name) && !/wallet-container\.ts$/.test(entry.name) ? readFileSync(path, "utf8") : "";
        if (names.some((name) => source.includes(name))) offenders.push(path);
      }
    };
    walk(join(repoRoot, "src"));
    walk(join(repoRoot, "desktop", "src"));
    expect(offenders).toEqual([]);
  });
});
