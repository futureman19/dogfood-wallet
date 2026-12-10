import { createCipheriv } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { canonicalJson, concat, fromHex, utf8, writeLe } from "./bytes";
import {
  MIN_SCRYPT_N,
  WalletContainerError,
  openWalletContainer,
  openWalletContainerWithKey,
  walletPayloadBytes,
  type WalletPayload,
} from "./wallet-container";
import {
  C1_PASSWORD,
  C1_DATA_KEY,
  C1_FILE_ID,
  C1_PAYLOAD_NONCE,
  c1Material,
  c1Payload,
  sealDeterministically,
} from "./test-support/wallet-container";

// Every input below is fixed by the published C1 fixture. Nothing is funded, signed, broadcast or
// read from a network, and no seed, private key, WIF or password is printed.

let passwordFixture: Promise<Uint8Array> | null = null;
const passwordFile = (): Promise<Uint8Array> => (passwordFixture ??= sealDeterministically(
  c1Payload(), C1_PASSWORD, c1Material(), { scryptN: MIN_SCRYPT_N },
));

/** Independent sealed-share construction, so arbitrary plaintext can sit behind a valid GCM tag. */
function sealShare(plaintext: Uint8Array): Uint8Array {
  const payloadNonce = fromHex(C1_PAYLOAD_NONCE);
  const header = concat(
    utf8("DOGFOODW"), Uint8Array.of(1, 0), fromHex(C1_FILE_ID),
    writeLe(BigInt(plaintext.length), 8), Uint8Array.of(0), payloadNonce,
  );
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(fromHex(C1_DATA_KEY)), Buffer.from(payloadNonce));
  cipher.setAAD(Buffer.from(header));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return concat(header, new Uint8Array(cipher.getAuthTag()), new Uint8Array(ciphertext));
}

/** Reuse a valid password wrap while sealing arbitrary plaintext under its known fixture data key. */
function sealPasswordPayload(plaintext: Uint8Array, valid: Uint8Array): Uint8Array {
  const header = Uint8Array.from(valid.subarray(0, 140));
  header.set(writeLe(BigInt(plaintext.length), 8), 26);
  const cipher = createCipheriv(
    "aes-256-gcm", Buffer.from(fromHex(C1_DATA_KEY)), Buffer.from(header.subarray(128, 140)),
  );
  cipher.setAAD(Buffer.from(header));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return concat(header, new Uint8Array(cipher.getAuthTag()), new Uint8Array(ciphertext));
}

const shareFile = (): Uint8Array => sealShare(walletPayloadBytes(c1Payload()));
const openShare = (file: Uint8Array): Promise<WalletPayload> => openWalletContainerWithKey(file, fromHex(C1_DATA_KEY));

function patched(file: Uint8Array, at: number, bytes: Uint8Array): Uint8Array {
  const out = Uint8Array.from(file);
  out.set(bytes, at);
  return out;
}

function flipped(file: Uint8Array, at: number): Uint8Array {
  const out = Uint8Array.from(file);
  out[at]! ^= 0xff;
  return out;
}

/** A returned payload or a non-WalletContainerError is a test failure, not a clean refusal. */
async function refused(what: string, attempt: () => Promise<unknown>): Promise<void> {
  let thrown: unknown;
  try {
    await attempt();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof WalletContainerError)) {
    const kind = thrown === undefined ? "a returned payload" : thrown instanceof Error ? thrown.constructor.name : typeof thrown;
    throw new Error(`${what}: expected WalletContainerError, got ${kind}`);
  }
}

async function expectOpens(attempt: () => Promise<WalletPayload>): Promise<void> {
  const opened = await attempt();
  // Do not print the payload on failure: it contains fixture secret material.
  expect(opened.payloadVersion === 1 && opened.revision === 0).toBe(true);
}

const nonCanonicalPayloads = (): Array<[string, Uint8Array]> => {
  const text = canonicalJson(c1Payload());
  return [
    ["duplicate key", utf8(text.replace('"revision":0', '"revision":0,"revision":1'))],
    ["unknown key", utf8(`${text.slice(0, -1)},"mystery":123}`)],
    ["keys out of order", utf8(text.replace('"nextLine":0,"payloadVersion":1', '"payloadVersion":1,"nextLine":0'))],
    ["trailing newline", utf8(`${text}\n`)],
    ["byte-order mark", concat(Uint8Array.of(0xef, 0xbb, 0xbf), utf8(text))],
    ["float", utf8(text.replace('"revision":0', '"revision":0.5'))],
    ["integer beyond 2^53-1", utf8(text.replace('"revision":0', '"revision":9007199254740993'))],
    ["lone surrogate", utf8(text.replace('"createdAt":"2026-12-08T00:00:00.000Z"', '"createdAt":"\\ud800"'))],
    ["empty line record", utf8(text.replace('"lines":[]', '"lines":[{}]'))],
  ];
};

describe("wallet container robustness: deterministic malformed files", () => {
  test("both valid forms open as positive controls", async () => {
    const password = await passwordFile();
    await expectOpens(() => openWalletContainer(password, C1_PASSWORD));
    await expectOpens(() => openShare(shareFile()));
  });

  test("every single-byte mutation of the first 156 bytes of both forms is typed-refused", async () => {
    const password = await passwordFile();
    const share = shareFile();
    for (let at = 0; at < 156; at++) {
      await refused(`password form byte ${at}`, () => openWalletContainer(flipped(password, at), C1_PASSWORD));
      await refused(`share form byte ${at}`, () => openShare(flipped(share, at)));
    }
  }, 90_000);

  test("every strict truncation of both forms is typed-refused", async () => {
    const password = await passwordFile();
    const share = shareFile();
    for (let length = 0; length < password.length; length++) {
      await refused(`password form truncated to ${length}`, () => openWalletContainer(password.subarray(0, length), C1_PASSWORD));
    }
    for (let length = 0; length < share.length; length++) {
      await refused(`share form truncated to ${length}`, () => openShare(share.subarray(0, length)));
    }
    // A zero-byte truncation is not damage: the full-length controls must still open.
    await expectOpens(() => openWalletContainer(password.subarray(0, password.length), C1_PASSWORD));
    await expectOpens(() => openShare(share.subarray(0, share.length)));
  });

  test("1 through 64 deterministic trailing bytes on both forms are typed-refused", async () => {
    const password = await passwordFile();
    const share = shareFile();
    for (let length = 1; length <= 64; length++) {
      // Fixed xorshift-style bytes, not a random source; every length has a different suffix.
      const suffix = Uint8Array.from({ length }, (_, i) => (0xa5 + length * 17 + i * 29) & 0xff);
      await refused(`password form with ${length} trailing bytes`, () => openWalletContainer(concat(password, suffix), C1_PASSWORD));
      await refused(`share form with ${length} trailing bytes`, () => openShare(concat(share, suffix)));
    }
  });

  test("hostile declared payload lengths in both forms are typed-refused", async () => {
    const password = await passwordFile();
    const share = shareFile();
    for (const value of [0n, 1n, (1n << 32n) - 1n, (1n << 64n) - 1n]) {
      await refused(`password payloadLength ${value}`, () => openWalletContainer(patched(password, 26, writeLe(value, 8)), C1_PASSWORD));
      await refused(`share payloadLength ${value}`, () => openShare(patched(share, 26, writeLe(value, 8))));
    }
  });

  test("wrapCount 0, 1, 2 and 255 cannot cross forms or invent a layout", async () => {
    const password = await passwordFile();
    const share = shareFile();
    for (const count of [0, 1, 2, 255]) {
      if (count !== 1) {
        await refused(`password form wrapCount ${count}`, () => openWalletContainer(patched(password, 34, Uint8Array.of(count)), C1_PASSWORD));
      }
      if (count !== 0) {
        await refused(`share form wrapCount ${count}`, () => openShare(patched(share, 34, Uint8Array.of(count))));
      }
    }
    // The valid wrap counts still cannot be opened with the other form's secret input.
    await refused("wrapCount 0 with a password", () => openWalletContainer(share, C1_PASSWORD));
    await refused("wrapCount 1 with a data key", () => openShare(password));
    await expectOpens(() => openWalletContainer(password, C1_PASSWORD));
    await expectOpens(() => openShare(share));
  });

  test("nine non-canonical payloads behind valid seals in both forms are typed-refused", async () => {
    const password = await passwordFile();
    for (const [what, plaintext] of nonCanonicalPayloads()) {
      await refused(`password payload: ${what}`, () => openWalletContainer(sealPasswordPayload(plaintext, password), C1_PASSWORD));
      await refused(`share payload: ${what}`, () => openShare(sealShare(plaintext)));
    }
  }, 30_000);

  test("a correctly sealed payload whose declared length is wrong is typed-refused in both forms", async () => {
    const password = await passwordFile();
    const share = shareFile();
    await refused("password payload wrong length", () => openWalletContainer(patched(password, 26, writeLe(1n, 8)), C1_PASSWORD));
    await refused("share payload wrong length", () => openShare(patched(share, 26, writeLe(1n, 8))));
  });
});
