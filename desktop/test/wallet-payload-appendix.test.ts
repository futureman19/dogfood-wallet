import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, fromHex, utf8, writeLe } from "../../src/boxsv/core/bytes";
import { C1_FILE_ID, C1_PASSWORD, C1_PAYLOAD_NONCE } from "../../src/boxsv/core/test-support/wallet-container";
import {
  BSV_KEY_BYTES,
  DEFAULT_LOCK_MINUTES,
  FILE_ID_BYTES,
  LOCK_MINUTES,
  MAX_WALLET_FILE_BYTES,
  PASSWORD_MIN_CHARACTERS,
  PASSWORD_MIN_WORDS,
  SEED_BYTES,
  WALLET_FILE_NAME,
  WALLET_MARKER_NAME,
  WalletStore,
  WalletStoreError,
  idleLockMs,
  passwordMeetsRule,
} from "../src/main/wallet-store";

// Store-level constants and the three store refusals named by wallet-payload.md. Temporary empty or
// sparse files only: no real wallet directory, no network, no signing and no broadcast.
function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "wallet-payload-appendix-store-"));
}

function shareHeader(): Uint8Array {
  return concat(
    utf8("DOGFOODW"),
    Uint8Array.of(1, 0),
    fromHex(C1_FILE_ID),
    writeLe(2n, 8),
    Uint8Array.of(0),
    fromHex(C1_PAYLOAD_NONCE),
    new Uint8Array(18),
  );
}

async function storeRefusal(promise: Promise<unknown>, code: WalletStoreError["code"], expected: string): Promise<void> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof WalletStoreError)) throw new Error("the fixture was not refused with WalletStoreError");
  expect(thrown.code).toBe(code);
  expect(thrown.message).toBe(expected);
}

describe("wallet-payload appendix wallet-store constants", () => {
  test("file, password, key and idle-lock constants agree with the appendix", () => {
    expect([WALLET_FILE_NAME, WALLET_MARKER_NAME]).toEqual(["wallet.boxw", "wallet-store.json"]);
    expect([FILE_ID_BYTES, SEED_BYTES, BSV_KEY_BYTES]).toEqual([16, 32, 32]);
    expect([PASSWORD_MIN_CHARACTERS, PASSWORD_MIN_WORDS]).toEqual([12, 6]);
    expect(MAX_WALLET_FILE_BYTES).toBe(512 * 2 ** 20);
    expect(LOCK_MINUTES).toEqual([15, 60]);
    expect(DEFAULT_LOCK_MINUTES).toBe(15);
    expect([idleLockMs(15), idleLockMs(60)]).toEqual([15 * 60_000, 60 * 60_000]);
    expect(passwordMeetsRule("12345678901")).toBe(false);
    expect(passwordMeetsRule("123456789012")).toBe(true);
    expect(passwordMeetsRule("a b c d e")).toBe(false);
    expect(passwordMeetsRule("a b c d e f")).toBe(true);
  });

  test("S01: a setup password below both minima", async () => {
    const dir = temporaryDirectory();
    try {
      const store = WalletStore.open({ dataDir: dir });
      await storeRefusal(store.create("short", join(dir, "backup.boxw")), "PASSWORD_TOO_SHORT", "At least 12 characters, or 6 words.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("S02: the store names the unbuilt share form before KDF work", async () => {
    const dir = temporaryDirectory();
    const restoreDir = temporaryDirectory();
    try {
      writeFileSync(join(dir, WALLET_FILE_NAME), shareHeader());
      const expected = "This file is sealed under two-of-three shares. That form is not built in this version: use the backup file that opens with the password.";
      await storeRefusal(WalletStore.open({ dataDir: dir }).unlock(C1_PASSWORD), "SHARE_FORM_NOT_BUILT", expected);
      await storeRefusal(WalletStore.open({ dataDir: restoreDir }).restoreFrom(join(dir, WALLET_FILE_NAME), C1_PASSWORD), "SHARE_FORM_NOT_BUILT", expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(restoreDir, { recursive: true, force: true });
    }
  });

  test("S03: a device file above 512 MiB is refused before it is read", async () => {
    const dir = temporaryDirectory();
    try {
      const path = join(dir, WALLET_FILE_NAME);
      writeFileSync(path, new Uint8Array(0));
      truncateSync(path, MAX_WALLET_FILE_BYTES + 1);
      await storeRefusal(
        WalletStore.open({ dataDir: dir }).unlock(C1_PASSWORD),
        "WRONG_PASSWORD",
        `the wallet file on this computer is ${MAX_WALLET_FILE_BYTES + 1} bytes long, more than any wallet file. Nothing was changed.`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
