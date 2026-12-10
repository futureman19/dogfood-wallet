import { describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import { canonicalJson, concat, fromHex, sha256, toHex, utf8, writeLe } from "./bytes";
import {
  MIN_SCRYPT_N,
  WalletContainerError,
  openWalletContainer,
  openWalletContainerSession,
  openWalletContainerWithKey,
  sealWalletPayloadUnderKey,
  type WalletContainerErrorCode,
  type WalletPayload,
} from "./wallet-container";
import { C1_DATA_KEY, C1_FILE_ID, C1_PASSWORD, C1_PAYLOAD_NONCE, c1Material, c1Payload, sealDeterministically } from "./test-support/wallet-container";
import {
  APPENDIX_EXAMPLE,
  APPENDIX_EXAMPLE_TEXT,
  CONTAINER_COUNTER_EXAMPLES,
  CONTAINER_REFUSAL_PREFIX,
  EXAMPLE_FIXTURE_COUNTS,
  PAYLOAD_COUNTER_EXAMPLES,
  PAYLOAD_REFUSAL_PREFIX,
  RAW_COUNTER_EXAMPLES,
} from "./test-support/wallet-payload-appendix";

// Behavioural proof for bsv-vault-box design/issue42/wallet-payload.md. No production module is
// changed, no network is used, and nothing is signed or broadcast. All secret-looking values are the
// repository's published C1 fixture; failures compare hashes or booleans rather than printing them.

function sealShareForm(plaintext: Uint8Array): Uint8Array {
  const header = concat(
    utf8("DOGFOODW"),
    Uint8Array.of(1, 0),
    fromHex(C1_FILE_ID),
    writeLe(BigInt(plaintext.length), 8),
    Uint8Array.of(0),
    fromHex(C1_PAYLOAD_NONCE),
  );
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(fromHex(C1_DATA_KEY)), Buffer.from(fromHex(C1_PAYLOAD_NONCE)));
  cipher.setAAD(Buffer.from(header));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return concat(header, new Uint8Array(cipher.getAuthTag()), new Uint8Array(ciphertext));
}

const openPlaintext = (plaintext: Uint8Array): Promise<WalletPayload> => openWalletContainerWithKey(sealShareForm(plaintext), fromHex(C1_DATA_KEY));
const openText = (text: string): Promise<WalletPayload> => openPlaintext(utf8(text));
const payloadDigest = (payload: WalletPayload): string => toHex(sha256(utf8(canonicalJson(payload))));

async function refusal(promise: Promise<unknown>, code: WalletContainerErrorCode, expected: string): Promise<void> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof WalletContainerError)) throw new Error("the fixture was not refused with WalletContainerError");
  expect(thrown.code).toBe(code);
  expect(thrown.message).toBe(CONTAINER_REFUSAL_PREFIX + expected);
}

function edited(edit: (value: any) => void): WalletPayload {
  const value = structuredClone(APPENDIX_EXAMPLE) as any;
  edit(value);
  return value as WalletPayload;
}

async function opens(payload: WalletPayload): Promise<WalletPayload> {
  return openText(canonicalJson(payload));
}

let passwordExample: Promise<Uint8Array> | null = null;
const passwordFile = (): Promise<Uint8Array> => (passwordExample ??= sealDeterministically(c1Payload(), C1_PASSWORD, c1Material(), { scryptN: MIN_SCRYPT_N }));

function patched(file: Uint8Array, at: number, bytes: ArrayLike<number>): Uint8Array {
  const changed = Uint8Array.from(file);
  changed.set(bytes, at);
  return changed;
}

const le32 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];

describe("the wallet-payload appendix example", () => {
  test("one canonical example containing every record kind opens through both production container forms", async () => {
    expect(canonicalJson(APPENDIX_EXAMPLE)).toBe(APPENDIX_EXAMPLE_TEXT);
    const byKey = await openText(APPENDIX_EXAMPLE_TEXT);
    expect(payloadDigest(byKey) === payloadDigest(APPENDIX_EXAMPLE)).toBe(true);

    const file = await sealDeterministically(APPENDIX_EXAMPLE, C1_PASSWORD, c1Material(), { scryptN: MIN_SCRYPT_N });
    const byPassword = await openWalletContainer(file, C1_PASSWORD);
    expect(payloadDigest(byPassword) === payloadDigest(APPENDIX_EXAMPLE)).toBe(true);
  });

  test("accepted handoffOutcome and every optional-field absence/null form open", async () => {
    const accepted = edited((v) => { v.registry[0].pending.handoffOutcome = "accepted"; });
    expect((await opens(accepted)).registry[0]!.pending!.handoffOutcome).toBe("accepted");

    const optional = edited((v) => {
      delete v.ledger[0].reason;
      delete v.registry[0].lost;
      delete v.registry[0].history[0].via;
      v.registry[0].history[0].signingKey = null;
      const move = v.registry[0].pending;
      delete move.handoffOutcome;
      move.keyId = null;
      move.intentId = null;
      move.claimTxHex = null;
      move.exportedTo = null;
      move.exportedAt = null;
      move.broadcastAt = null;
      move.watch = null;
    });
    expect(payloadDigest(await opens(optional)) === payloadDigest(optional)).toBe(true);
  });

  test("reader bounds are literal: leading-zero decimals, sparse counter, arbitrary bytes.file and Date.parse-normalised times open", async () => {
    const variant = edited((v) => {
      v.nextLine = 10;
      v.registry[0].outpoint.satoshis = "0001";
      v.registry[0].pending.feeSats = "000";
      v.registry[0].pending.successor.gen = "000";
      v.ledger[0].bytes.file = "not used for archive lookup";
      v.createdAt = "2026-02-30T00:00:00Z";
      v.registry[0].pending.signedAt = "2026-01-01T24:00:00Z";
    });
    expect(payloadDigest(await opens(variant)) === payloadDigest(variant)).toBe(true);

    const unconventionalArchive = edited((v) => {
      v.archive[0].id = "x";
      v.ledger[0].state = "reserved";
      delete v.ledger[0].bytes;
    });
    expect(payloadDigest(await opens(unconventionalArchive)) === payloadDigest(unconventionalArchive)).toBe(true);
  });

  test("re-sealing an unchanged payload does not increment revision", async () => {
    const file = await sealDeterministically(APPENDIX_EXAMPLE, C1_PASSWORD, c1Material(), { scryptN: MIN_SCRYPT_N });
    const session = await openWalletContainerSession(file, C1_PASSWORD);
    try {
      const rewritten = sealWalletPayloadUnderKey(session.payload, session.dataKey, session.wrapHeader);
      expect((await openWalletContainer(rewritten, C1_PASSWORD)).revision).toBe(7);
    } finally {
      session.dataKey.fill(0);
    }
  });
});

describe("wallet-payload appendix field and invariant counter-examples", () => {
  test("the fixture catalogue has the documented unique ids", () => {
    const ids = [...PAYLOAD_COUNTER_EXAMPLES, ...RAW_COUNTER_EXAMPLES, ...CONTAINER_COUNTER_EXAMPLES].map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EXAMPLE_FIXTURE_COUNTS).toEqual({ examples: 1, payloadCounterExamples: 134, rawCounterExamples: 10, containerCounterExamples: 26 });
  });

  for (const fixture of PAYLOAD_COUNTER_EXAMPLES) {
    test(`${fixture.id}: ${fixture.change}`, async () => {
      const value = edited(fixture.mutate);
      await refusal(openText(canonicalJson(value)), "CONTAINER_PAYLOAD", "the payload is not valid: " + fixture.expected);
    });
  }

  for (const fixture of RAW_COUNTER_EXAMPLES) {
    test(`${fixture.id}: ${fixture.change}`, async () => {
      await refusal(openPlaintext(fixture.plaintext(APPENDIX_EXAMPLE_TEXT)), "CONTAINER_PAYLOAD", fixture.expected);
    });
  }
});

describe("wallet-container appendix opening counter-examples", () => {
  for (const fixture of CONTAINER_COUNTER_EXAMPLES) {
    test(`${fixture.id}: ${fixture.change}`, async () => {
      const base = await passwordFile();
      let call: Promise<unknown>;
      switch (fixture.id) {
        case "H01": call = openWalletContainer(new Uint8Array(0), C1_PASSWORD); break;
        case "H02": call = openWalletContainer(patched(base, 0, [0x58]), C1_PASSWORD); break;
        case "H03": call = openWalletContainer(patched(base, 8, [2, 0]), C1_PASSWORD); break;
        case "H04": call = openWalletContainer(patched(base, 34, [2]), C1_PASSWORD); break;
        case "H05": call = openWalletContainer(patched(base, 26, new Uint8Array(8)), C1_PASSWORD); break;
        case "H06": call = openWalletContainer(base.subarray(0, base.length - 1), C1_PASSWORD); break;
        case "H07": call = openWalletContainer(concat(base, Uint8Array.of(0)), C1_PASSWORD); break;
        case "H08": call = openWalletContainer(patched(base, 35, [2]), C1_PASSWORD); break;
        case "H09": call = openWalletContainer(patched(base, 36, le32(2)), C1_PASSWORD); break;
        case "H10": call = openWalletContainer(patched(base, 40, le32(2 ** 14)), C1_PASSWORD); break;
        case "H11": call = openWalletContainer(patched(base, 40, le32(32_769)), C1_PASSWORD); break;
        case "H12": call = openWalletContainer(patched(base, 44, le32(9)), C1_PASSWORD); break;
        case "H13": call = openWalletContainer(patched(base, 48, le32(2)), C1_PASSWORD); break;
        case "H14": call = openWalletContainer(base, C1_PASSWORD + " "); break;
        case "H15": call = openWalletContainer(base, ""); break;
        case "H16": call = openWalletContainer(patched(base, 52, [base[52]! ^ 1]), C1_PASSWORD); break;
        case "H17": call = openWalletContainer(patched(base, 10, [base[10]! ^ 1]), C1_PASSWORD); break;
        case "H18": call = openWalletContainer(patched(base, 140, [base[140]! ^ 1]), C1_PASSWORD); break;
        case "H19": call = openWalletContainer(patched(base, base.length - 1, [base[base.length - 1]! ^ 1]), C1_PASSWORD); break;
        case "H20": call = openWalletContainer(sealShareForm(utf8(APPENDIX_EXAMPLE_TEXT)), ""); break;
        case "H21": call = openWalletContainerWithKey(base, fromHex(C1_DATA_KEY)); break;
        case "H22": {
          const wrong = fromHex(C1_DATA_KEY);
          wrong[31]! ^= 1;
          call = openWalletContainerWithKey(sealShareForm(utf8(APPENDIX_EXAMPLE_TEXT)), wrong);
          break;
        }
        case "H23": call = openWalletContainerWithKey(sealShareForm(utf8(APPENDIX_EXAMPLE_TEXT)), new Uint8Array(31)); break;
        case "H24": call = openWalletContainer(patched(base, 34, [0]), C1_PASSWORD); break;
        case "H25": call = openWalletContainer(patched(base, 26, [0, 0, 0, 0, 1, 0, 0, 0]), C1_PASSWORD); break;
        case "H26": call = openWalletContainer(patched(base, 40, le32(2 ** 21)), C1_PASSWORD); break;
        default: throw new Error(`unhandled fixture ${fixture.id}`);
      }
      await refusal(call, fixture.code, fixture.expected);
    });
  }
});

// Referenced so a future edit cannot accidentally remove the schema prefix used by the document.
void PAYLOAD_REFUSAL_PREFIX;
