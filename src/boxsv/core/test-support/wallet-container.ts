// Test-only. The published container example of derived-keys-spec.md §9.1 (C1), and the one entrance
// to the deterministic seal: every byte a real seal draws from the operating system is fixed here, so
// the example is reproduced through the production sealing code, byte for byte.
//
// Never imported by a runtime module, and the only module besides wallet-container.ts itself that
// names `sealWalletContainerWithMaterial`: wallet-container.test.ts reads the source and fails when
// any other file under src/ or desktop/src/ does. A wallet seals through sealWalletContainer, which
// takes no material at all.
import { fromHex } from "../bytes";
import { sealWalletContainerWithMaterial, type SealMaterial, type WalletPayload } from "../wallet-container";

/** The password of the example. */
export const C1_PASSWORD = "correct horse battery staple";
export const C1_FILE_ID = "000102030405060708090a0b0c0d0e0f";
/** The data key of the example. A published fixture: never fund. */
export const C1_DATA_KEY = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";
export const C1_KDF_SALT = "101112131415161718191a1b1c1d1e1f";
export const C1_WRAP_NONCE = "303132333435363738393a3b";
export const C1_PAYLOAD_NONCE = "404142434445464748494a4b";

/** The payload of the example: an empty wallet whose BSV pair is the public test scalar 1. */
export function c1Payload(): WalletPayload {
  return {
    archive: [],
    boxSeed: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    bsv: { address: "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH", wif: "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn" },
    createdAt: "2026-12-08T00:00:00.000Z",
    ledger: [],
    lines: [],
    nextLine: 0,
    payloadVersion: 1,
    registry: [],
    revision: 0,
  };
}

/** Fresh buffers on every call (a seal works on its own copies and zeroes them). */
export function c1Material(): SealMaterial {
  return {
    fileId: fromHex(C1_FILE_ID),
    dataKey: fromHex(C1_DATA_KEY),
    kdfSalt: fromHex(C1_KDF_SALT),
    wrapNonce: fromHex(C1_WRAP_NONCE),
    payloadNonce: fromHex(C1_PAYLOAD_NONCE),
  };
}

/**
 * Seals with the production code and material chosen by the test. `scryptN` is lowered to the floor
 * of the allowed range for the many negative cases; a real seal uses the default cost.
 */
export function sealDeterministically(
  payload: WalletPayload,
  password: string,
  material: SealMaterial = c1Material(),
  options: { scryptN?: number } = {},
): Promise<Uint8Array> {
  return sealWalletContainerWithMaterial(payload, password, material, options);
}
