import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { LockingScript, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { concat, fromHex, toHex, utf8, writeLe } from "./bytes";
import { signDigest, verifyDigest } from "./lamport";
import { GEN_MAX, SIGHASH_ALL_FORKID, TX_NVERSION_HEX, TX_VERSION, forkidPreimage, parseForkidPreimage, preimageTransactionView, qps2Message, qps2MessagePreimage } from "./message";
import { p2pkhLock } from "./build";
import { fromTestSeed } from "./test-support/fixtures";

const H = (...parts: Uint8Array[]) => Uint8Array.from(createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());

interface XlangVector {
  id: string;
  key: string;
  expect: "accept" | "reject";
  message: { network: number; boxId: string; gen: string; action: number; role: number; target: string; preimage: string };
  M: string;
  signature: string[];
  note: string;
}
interface XlangFile {
  generator: string;
  domain: string;
  bitOrder: string;
  disclaimer: string;
  keys: { id: string; seed: string; keyId: string; public: string[] }[];
  vectors: XlangVector[];
}

const xlang = JSON.parse(readFileSync(new URL("../../../testdata/boxsv/xlang-vectors.json", import.meta.url), "utf8")) as XlangFile;

describe("QPS2 message (G2.md section 3)", () => {
  const base = { network: 0, boxId: "11".repeat(32), gen: 5n, action: 2, role: 0, target: "22".repeat(32), preimage: fromHex("02000000" + "ab".repeat(60) + "41000000") };

  test("M = SHA256('BoxSV/QPS2' || 00 || network || boxId || gen LE64 || action || role || target || D(preimage)), built with node:crypto alone", () => {
    const preimage = qps2MessagePreimage(base);
    expect(toHex(preimage)).toBe(toHex(concat(
      utf8("BoxSV/QPS2"), Uint8Array.of(0x00), Uint8Array.of(0x00), fromHex("11".repeat(32)), writeLe(5n, 8), Uint8Array.of(0x02), Uint8Array.of(0x00), fromHex("22".repeat(32)), H(H(base.preimage)),
    )));
    expect(preimage.length).toBe(10 + 1 + 1 + 32 + 8 + 1 + 1 + 32 + 32);
    expect(toHex(preimage.subarray(0, 10))).toBe(toHex(utf8("BoxSV/QPS2")));
    expect(toHex(writeLe(5n, 8))).toBe("0500000000000000");
    expect(toHex(qps2Message(base))).toBe(toHex(H(preimage)));
  });

  test("every bound field changes M: network, boxId, gen, action, role, target, preimage", () => {
    const m = toHex(qps2Message(base));
    const changed: Record<string, unknown> = {
      network: { network: 1 }, boxId: { boxId: "33".repeat(32) }, gen: { gen: 6n }, action: { action: 3 }, role: { role: 1 },
      target: { target: "44".repeat(32) }, preimage: { preimage: fromHex(toHex(base.preimage).replace("ab", "cd")) },
    };
    for (const [field, patch] of Object.entries(changed)) {
      const other = toHex(qps2Message({ ...base, ...(patch as object) } as typeof base));
      expect(other).not.toBe(m);
      expect(other).toHaveLength(64);
      void field;
    }
    expect(toHex(qps2Message({ ...base }))).toBe(m);
  });

  test("fails closed on malformed input: gen out of uint64, bad hex, missing preimage, bad bytes", () => {
    expect(() => qps2Message({ ...base, gen: GEN_MAX + 1n })).toThrow(/uint64/);
    expect(() => qps2Message({ ...base, gen: -1n })).toThrow(/uint64/);
    expect(() => qps2Message({ ...base, gen: 5 as unknown as bigint })).toThrow(/uint64/);
    expect(() => qps2Message({ ...base, boxId: "11" })).toThrow();
    expect(() => qps2Message({ ...base, target: "zz".repeat(32) })).toThrow();
    expect(() => qps2Message({ ...base, network: 256 })).toThrow(/byte/);
    expect(() => qps2Message({ ...base, role: -1 })).toThrow(/byte/);
    expect(() => qps2Message({ ...base, preimage: new Uint8Array(0) })).toThrow(/preimage/);
    expect(() => qps2Message({ ...base, preimage: "0200" as unknown as Uint8Array })).toThrow(/preimage/);
    expect(toHex(qps2Message({ ...base, gen: GEN_MAX }))).toHaveLength(64);
  });
});

describe("cross-language gate: the Python vectors (vault/qps2/xlang/vectors.json, sign.py)", () => {
  test("the file is the committed one: 5 vectors, MSB-first, domain BoxSV/QPS2", () => {
    expect(xlang.domain).toBe("BoxSV/QPS2");
    expect(xlang.bitOrder).toMatch(/7 - i mod 8/);
    expect(xlang.vectors.map((v) => v.id)).toEqual(["X1", "X2", "X3", "X4", "X5"]);
    expect(xlang.vectors.filter((v) => v.expect === "accept")).toHaveLength(2);
    expect(xlang.disclaimer).toMatch(/NEVER FUND/);
  });

  test("key material: the string-seed constructor of test-support reproduces the Python key id and all 512 public elements", () => {
    for (const def of xlang.keys) {
      const key = fromTestSeed(def.seed);
      expect(key.keyId).toBe(def.keyId);
      const elements: string[] = [];
      for (let i = 0; i < 512; i++) elements.push(toHex(key.publicKey.elements.subarray(i * 32, i * 32 + 32)));
      expect(elements).toEqual(def.public);
    }
  });

  test("message.ts reproduces M for all 5 vectors and lamport.ts reproduces all 5 Python signatures (5/5)", () => {
    let reproduced = 0;
    for (const vector of xlang.vectors) {
      const key = fromTestSeed(xlang.keys.find((k) => k.id === vector.key)!.seed);
      const digest = qps2Message({ ...vector.message, gen: BigInt(vector.message.gen), preimage: fromHex(vector.message.preimage) });
      expect(toHex(digest)).toBe(vector.M);
      const secrets = key.reveal();
      const signature = signDigest(digest, secrets);
      secrets.fill(0);
      const elements: string[] = [];
      for (let i = 0; i < 256; i++) elements.push(toHex(signature.subarray(i * 32, i * 32 + 32)));
      expect(elements).toEqual(vector.signature);
      // the Python signature verifies against the Python public elements with the wallet's verifier
      expect(verifyDigest(digest, Uint8Array.from(vector.signature.flatMap((h) => Array.from(fromHex(h)))), key.publicKey)).toBe(true);
      reproduced++;
    }
    expect(reproduced).toBe(5);
  });

  test("the Python signatures are bound to their message: none verifies under another vector's M", () => {
    for (const vector of xlang.vectors) {
      const key = fromTestSeed(xlang.keys.find((k) => k.id === vector.key)!.seed);
      const signature = Uint8Array.from(vector.signature.flatMap((h) => Array.from(fromHex(h))));
      for (const other of xlang.vectors) {
        if (other.id === vector.id) continue;
        const m = qps2Message({ ...other.message, gen: BigInt(other.message.gen), preimage: fromHex(other.message.preimage) });
        expect(verifyDigest(m, signature, key.publicKey)).toBe(false);
      }
    }
  });
});

describe("legacy ALL|FORKID preimage", () => {
  function sample() {
    const feeKey = new PrivateKey(7);
    const payer = new Transaction(TX_VERSION, [{ sourceTXID: "0f".repeat(32), sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff }], [], 0);
    payer.addOutput({ satoshis: 50000, lockingScript: p2pkhLock("aa".repeat(20)), change: false });
    const parent = new Transaction(TX_VERSION, [{ sourceTXID: "e0".repeat(32), sourceOutputIndex: 1, unlockingScript: new UnlockingScript(), sequence: 0xffffffff }], [], 5);
    parent.addOutput({ satoshis: 1, lockingScript: p2pkhLock("bb".repeat(20)), change: false });
    parent.addOutput({ satoshis: 1000, lockingScript: LockingScript.fromBinary(Array.from(new Uint8Array(37085).fill(0x51))), change: false });
    const tx = new Transaction(TX_VERSION, [
      { sourceTransaction: parent, sourceOutputIndex: 1, unlockingScript: new UnlockingScript(), sequence: 0xffffffff },
      { sourceTransaction: payer, sourceOutputIndex: 0, unlockingScript: UnlockingScript.fromHex("00".repeat(107)), sequence: 0xfffffffe },
    ], [], 0);
    tx.addOutput({ satoshis: 1000, lockingScript: p2pkhLock("dd".repeat(20)), change: false });
    return { tx, parent, payer, scriptCode: Uint8Array.from(parent.outputs[1]!.lockingScript.toBinary()) };
  }

  test("message.ts derives the same preimage as the SDK, from the fields alone", () => {
    const { tx, parent, payer, scriptCode } = sample();
    const fromSdk = Uint8Array.from(tx.preimage(0, SIGHASH_ALL_FORKID));
    const mine = forkidPreimage({
      version: TX_VERSION, lockTime: 0,
      inputs: [{ txid: parent.id("hex"), vout: 1, sequence: 0xffffffff }, { txid: payer.id("hex"), vout: 0, sequence: 0xfffffffe }],
      inputIndex: 0, scriptCode, value: 1000n,
      outputs: [{ satoshis: 1000n, script: Uint8Array.from(tx.outputs[0]!.lockingScript.toBinary()) }],
    });
    expect(toHex(mine)).toBe(toHex(fromSdk));
    expect(toHex(mine.subarray(mine.length - 4))).toBe("41000000");
    expect(mine.length).toBe(4 + 32 + 32 + 36 + 3 + scriptCode.length + 8 + 4 + 32 + 4 + 4);
    expect(toHex(mine.subarray(0, 4))).toBe(TX_NVERSION_HEX);
    // a field-level check of the layout: outpoint, scriptCode, value, sequence
    let at = 4 + 32 + 32;
    expect(toHex(mine.subarray(at, at + 32))).toBe(toHex(fromHex(parent.id("hex")).reverse()));
    expect(toHex(mine.subarray(at + 32, at + 36))).toBe("01000000");
    at += 36;
    expect(toHex(mine.subarray(at, at + 3))).toBe("fddd90");
    at += 3;
    expect(toHex(mine.subarray(at, at + scriptCode.length))).toBe(toHex(scriptCode));
    at += scriptCode.length;
    expect(toHex(mine.subarray(at, at + 8))).toBe("e803000000000000");
    expect(toHex(mine.subarray(at + 8, at + 12))).toBe("ffffffff");
    expect(toHex(mine.subarray(at + 12, at + 44))).toBe(toHex(H(H(concat(writeLe(1000n, 8), Uint8Array.of(25), fromHex("76a914" + "dd".repeat(20) + "88ac"))))));
  });

  test("every bound field is inside the preimage: nVersion, outpoints, sequences, script, value, outputs, lockTime, sighash type", () => {
    const { tx, parent, payer, scriptCode } = sample();
    const view = {
      version: TX_VERSION, lockTime: 0,
      inputs: [{ txid: parent.id("hex"), vout: 1, sequence: 0xffffffff }, { txid: payer.id("hex"), vout: 0, sequence: 0xfffffffe }],
      inputIndex: 0, scriptCode, value: 1000n,
      outputs: [{ satoshis: 1000n, script: Uint8Array.from(tx.outputs[0]!.lockingScript.toBinary()) }],
    };
    const reference = toHex(forkidPreimage(view));
    const variant = (patch: Partial<typeof view>) => toHex(forkidPreimage({ ...view, ...patch }));
    expect(variant({ lockTime: 1 })).not.toBe(reference);
    expect(variant({ value: 1001n })).not.toBe(reference);
    expect(variant({ inputs: [{ ...view.inputs[0]!, sequence: 0xfffffffe }, view.inputs[1]!] })).not.toBe(reference);
    expect(variant({ inputs: [{ ...view.inputs[0]!, vout: 0 }, view.inputs[1]!] })).not.toBe(reference);
    expect(variant({ inputs: [{ ...view.inputs[0]!, txid: "01".repeat(32) }, view.inputs[1]!] })).not.toBe(reference);
    expect(variant({ outputs: [{ satoshis: 1000n, script: p2pkhScriptBytes("ee".repeat(20)) as Uint8Array<ArrayBuffer> }] })).not.toBe(reference);
    expect(variant({ scriptCode: scriptCode.subarray(1) })).not.toBe(reference);
  });

  function p2pkhScriptBytes(hash160: string): Uint8Array {
    return concat(Uint8Array.of(0x76, 0xa9, 0x14), fromHex(hash160), Uint8Array.of(0x88, 0xac));
  }

  test("fails closed: nVersion must be 02000000, the input index must exist", () => {
    const { parent, payer, scriptCode } = sample();
    const view = {
      version: TX_VERSION, lockTime: 0,
      inputs: [{ txid: parent.id("hex"), vout: 1, sequence: 0xffffffff }, { txid: payer.id("hex"), vout: 0, sequence: 0xfffffffe }],
      inputIndex: 0, scriptCode, value: 1000n, outputs: [],
    };
    expect(() => forkidPreimage({ ...view, version: 1 })).toThrow(/02000000/);
    expect(() => forkidPreimage({ ...view, inputIndex: 2 })).toThrow(/inputIndex/);
    expect(() => forkidPreimage({ ...view, inputs: [{ ...view.inputs[0]!, txid: "xyz" }, view.inputs[1]!] })).toThrow(/txid/);
  });

  test("parseForkidPreimage reads back what was written", () => {
    const { tx, parent, payer, scriptCode } = sample();
    const mine = forkidPreimage({
      version: TX_VERSION, lockTime: 0,
      inputs: [{ txid: parent.id("hex"), vout: 1, sequence: 0xffffffff }, { txid: payer.id("hex"), vout: 0, sequence: 0xfffffffe }],
      inputIndex: 0, scriptCode, value: 1000n,
      outputs: [{ satoshis: 1000n, script: Uint8Array.from(tx.outputs[0]!.lockingScript.toBinary()) }],
    });
    const parsed = parseForkidPreimage(mine);
    expect(parsed.version).toBe(TX_VERSION);
    expect(parsed.value).toBe(1000n);
    expect(parsed.sequence).toBe(0xffffffff);
    expect(toHex(parsed.scriptCode as Uint8Array)).toBe(toHex(scriptCode as Uint8Array));
    expect(parsed.sigHashType).toBe(0x41);
    expect(preimageTransactionView(parsed)).toEqual({ txid: parent.id("hex"), vout: 1 });
    expect(() => parseForkidPreimage(mine.subarray(0, mine.length - 1))).toThrow();
    const wrongType = new Uint8Array(mine); wrongType[wrongType.length - 4] = 0x01;
    expect(() => parseForkidPreimage(wrongType)).toThrow();
    const wrongVersion = new Uint8Array(mine); wrongVersion[0] = 0x01;
    expect(() => parseForkidPreimage(wrongVersion)).toThrow(/02000000/);
  });
});
