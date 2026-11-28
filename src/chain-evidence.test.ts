import { expect, test } from "bun:test";
import { Beef } from "@bsv/sdk";
import { fixture } from "../testdata/sovereignty-proof";
import { verifyEvidence, EvidenceError } from "./chain-evidence";

test("binds raw output #1 to the synthetic two-leaf block through the tracker", async () => {
  const { input, tracker, root, rawTxHex } = fixture();
  for (const payload of [
    input.payload,
    { hex: Buffer.from(input.payload).toString("hex") },
    { base64: Buffer.from(input.payload).toString("base64") },
  ]) {
    expect(await verifyEvidence({ ...input, payload }, tracker)).toEqual({
      txid: input.txid,
      outputIndex: 1,
      satoshis: 42,
      lockingScriptHex: "52",
      blockHeight: 101,
      merkleRoot: root,
      rawTxHex,
      atomicHex: Buffer.from(input.payload).toString("hex"),
    });
  }
});
test("rejects invalid subject, bounds, encoding, version, output and unconfirmed evidence", async () => {
  const { input, tracker, rawTxHex } = fixture();
  const unconfirmed = new Beef(0xefbe0001);
  unconfirmed.mergeRawTx(Buffer.from(rawTxHex, "hex"));
  const only = new Beef();
  only.mergeTxidOnly(input.txid);
  for (const change of [
    { txid: input.txid.toUpperCase() },
    { txid: "00".repeat(32) },
    { outputIndex: -1 },
    { outputIndex: 2 },
    { outputIndex: 0.5 },
    { satoshis: 41 },
    { lockingScriptHex: "51" },
    { payload: only.toUint8ArrayAtomic(input.txid) },
    { payload: unconfirmed.toUint8ArrayAtomic(input.txid) },
    { payload: Buffer.concat([input.payload, Buffer.of(0)]) },
    { payload: input.payload.slice(36) },
    { payload: new Uint8Array(1024 * 1024 + 1) },
    { payload: { base64: "YQ==!" } },
    { payload: { hex: "f" } },
  ]) {
    await expect(verifyEvidence({ ...input, ...change }, tracker)).rejects.toBeInstanceOf(EvidenceError);
  }
});
test("timeout aborts a stalled root check without any positive result", async () => {
  const { input, tracker } = fixture();
  let observed: AbortSignal | undefined;
  await expect(
    verifyEvidence(input, {
      ...tracker,
      isValidRootForHeight: (_r, _h, signal) => {
        observed = signal;
        return new Promise(() => {});
      },
    }),
  ).rejects.toThrow("unavailable");
  expect(observed?.aborted).toBe(true);
});
test("malformed advertised tracker tokens cannot attest to a stable context", async () => {
  const { input, tracker } = fixture();
  await expect(
    verifyEvidence(input, { ...tracker, getVerificationContextToken: async () => "" }),
  ).rejects.toThrow("unavailable");
});
test("tracks current roots and brackets asynchronous context changes", async () => {
  const { input, tracker } = fixture();
  let epoch = 0;
  await expect(
    verifyEvidence(input, { ...tracker, isValidRootForHeight: async () => false }),
  ).rejects.toThrow("noncanonical");
  await expect(
    verifyEvidence(input, { ...tracker, getVerificationContextToken: async () => String(epoch++) }),
  ).rejects.toThrow("unavailable");
  await expect(
    verifyEvidence(input, {
      ...tracker,
      isValidRootForHeight: async () => {
        throw Error("private details");
      },
    }),
  ).rejects.toThrow("unavailable");
});
