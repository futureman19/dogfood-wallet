import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeGenesis, executeOwnerMove } from "./build";
import { fromHex, sha256, toHex, utf8 } from "./bytes";
import { KeyLedger, LedgerCrash, LedgerHeldError, LedgerRefused, type CrashPoint } from "./ledger";
import { testKey } from "./test-support/fixtures";
import { feeUtxo, toParent } from "./test-support/chain";
import { FIXTURE_BOX_ID, loadPinnedTemplate } from "./test-support/fixtures";

// The durable one-time-key ledger. Every transition is exercised with an injected crash at each point.

const KEY = toHex(sha256(utf8("ledger-key-1")));
const INTENT = "intent-0001";
const BYTES = fromHex("02000000" + "00".repeat(40));

function temp(): string {
  return mkdtempSync(join(tmpdir(), "boxsv-ledger-"));
}

function files(dir: string): string[] {
  return readdirSync(join(dir, "keys")).sort();
}

describe("key ledger: reserve before the secret is opened, archive before release, never twice", () => {
  test("reserved -> signed -> released, each transition durable on disk and visible to a new instance", () => {
    const dir = temp();
    const ledger = KeyLedger.open(dir);
    expect(ledger.retrieve(KEY)).toBeNull();
    expect(ledger.isConsumed(KEY)).toBe(false);
    const grant = ledger.reserve(KEY, INTENT);
    expect(grant).toEqual({ keyId: KEY, intentId: INTENT });
    expect(ledger.retrieve(KEY)!.record.state).toBe("reserved");
    expect(ledger.retrieve(KEY)!.bytes).toBeNull();
    // durable: a reader that opens the file sees the reservation. (Opening the LEDGER while a reservation
    // is in flight is a different matter: that reservation has no bytes, so it is burned, see below.)
    expect(JSON.parse(readFileSync(join(dir, "keys", `${KEY}.json`), "utf8"))).toMatchObject({ version: 1, keyId: KEY, intentId: INTENT, state: "reserved" });
    expect(() => ledger.archive(grant, BYTES)).not.toThrow();
    const signed = ledger.retrieve(KEY)!;
    expect(signed.record.state).toBe("signed");
    expect(toHex(signed.bytes!)).toBe(toHex(BYTES));
    expect(signed.record.bytes).toEqual({ file: `${KEY}.${INTENT}.tx`, sha256: toHex(sha256(BYTES)), length: BYTES.length });
    expect(() => ledger.release(grant)).not.toThrow();
    expect(ledger.retrieve(KEY)!.record.state).toBe("released");
    expect(toHex(ledger.retrieve(KEY)!.bytes!)).toBe(toHex(BYTES));
    expect(KeyLedger.open(dir).retrieve(KEY)!.record.state).toBe("released");
    expect(files(dir)).toEqual([`${KEY}.${INTENT}.tx`, `${KEY}.json`]);
    expect(existsSync(join(dir, "keys", "ledger.lock"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a one-time key is reserved exactly once: any later reservation is refused, same intent or other", () => {
    const dir = temp();
    const ledger = KeyLedger.open(dir);
    const grant = ledger.reserve(KEY, INTENT);
    for (const state of ["reserved", "signed", "released"]) {
      if (state === "signed") ledger.archive(grant, BYTES);
      if (state === "released") ledger.release(grant);
      expect(() => ledger.reserve(KEY, INTENT)).toThrow(/already reserved|already signed|already released/);
      expect(() => ledger.reserve(KEY, "intent-0002")).toThrow(LedgerRefused);
      expect(() => ledger.reserve(KEY, INTENT)).toThrow(/never reserved twice/);
    }
    expect(() => KeyLedger.open(dir).reserve(KEY, INTENT)).toThrow(/already released/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("one wallet per ledger: an open reservation without bytes is burned when another instance opens the ledger", () => {
    const dir = temp();
    const first = KeyLedger.open(dir);
    const grant = first.reserve(KEY, INTENT);
    const second = KeyLedger.open(dir);
    expect(second.recovery.burned).toEqual([KEY]);
    expect(first.retrieve(KEY)!.record.state).toBe("quarantined");
    // the instance that held the reservation can no longer archive or release: nothing is signed twice
    expect(() => first.archive(grant, BYTES)).toThrow(/no open reservation/);
    expect(() => first.release(grant)).toThrow(/nothing signed/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("fail closed on bad arguments and out-of-order transitions", () => {
    const dir = temp();
    const ledger = KeyLedger.open(dir);
    expect(() => ledger.reserve("zz", INTENT)).toThrow(/32 bytes/);
    expect(() => ledger.reserve(KEY, "short")).toThrow(LedgerRefused);
    expect(() => ledger.reserve(KEY, "has spaces in it")).toThrow(/8\.\.128/);
    expect(() => ledger.archive({ keyId: KEY, intentId: INTENT }, BYTES)).toThrow(/no open reservation/);
    expect(() => ledger.release({ keyId: KEY, intentId: INTENT })).toThrow(/nothing signed/);
    const grant = ledger.reserve(KEY, INTENT);
    expect(() => ledger.archive({ keyId: KEY, intentId: "intent-0002" }, BYTES)).toThrow(/no open reservation/);
    expect(() => ledger.archive(grant, new Uint8Array(4))).toThrow(/bytes are required/);
    expect(() => ledger.release(grant)).toThrow(/nothing signed/);
    ledger.archive(grant, BYTES);
    expect(() => ledger.archive(grant, BYTES)).toThrow(/no open reservation/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("burn: an explicit quarantine with a reason; the key is never reserved again", () => {
    const dir = temp();
    const ledger = KeyLedger.open(dir);
    ledger.burn(KEY, "suspected exposure");
    const record = ledger.retrieve(KEY)!;
    expect(record.record.state).toBe("quarantined");
    expect(record.record.reason).toBe("suspected exposure");
    expect(record.bytes).toBeNull();
    expect(() => ledger.reserve(KEY, INTENT)).toThrow(/already quarantined/);
    expect(() => ledger.burn(toHex(sha256(utf8("k2"))), "x")).toThrow(/burn reason/);
    expect(ledger.isConsumed(KEY)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("key ledger: crashes", () => {
  const open = (dir: string, crash?: Partial<Record<CrashPoint, boolean>>, takeOverAbandonedLock = true) => KeyLedger.open(dir, { crash, takeOverAbandonedLock });

  test("a crash inside a critical section leaves the lock; a plain open refuses, a forensic takeover continues", () => {
    const dir = temp();
    mkdirSync(join(dir, "keys"), { recursive: true });
    writeFileSync(join(dir, "keys", "ledger.lock"), "", { flag: "w" });
    expect(() => KeyLedger.open(dir)).toThrow(LedgerHeldError);
    expect(() => KeyLedger.open(dir)).toThrow(/Human forensic recovery required/);
    const taken = open(dir);
    expect(taken.recovery.lockTakenOver).toBe(true);
    expect(existsSync(join(dir, "keys", "ledger.lock"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("crash after reserve, no bytes: the key is BURNED on the next open and can never be used again", () => {
    const dir = temp();
    const crashed = open(dir, { afterReserve: true });
    expect(() => crashed.reserve(KEY, INTENT)).toThrow(LedgerCrash);
    // a dead instance never cleans up: the lock is still there, exactly as after a real crash
    expect(existsSync(join(dir, "keys", "ledger.lock"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "keys", `${KEY}.json`), "utf8")).state).toBe("reserved");
    const recovered = open(dir);
    expect(recovered.recovery).toEqual({ promoted: [], burned: [KEY], unresolved: [], lockTakenOver: true });
    expect(recovered.retrieve(KEY)!.record.state).toBe("quarantined");
    expect(recovered.retrieve(KEY)!.record.reason).toMatch(/reservation without archived bytes/);
    expect(recovered.retrieve(KEY)!.bytes).toBeNull();
    expect(() => recovered.reserve(KEY, INTENT)).toThrow(/already quarantined/);
    expect(() => recovered.reserve(KEY, "intent-0009")).toThrow(/already quarantined/);
    expect(recovered.isConsumed(KEY)).toBe(true);
    expect(() => crashed.reserve(toHex(sha256(utf8("other"))), INTENT)).toThrow(LedgerCrash);
    rmSync(dir, { recursive: true, force: true });
  });

  test("crash after the bytes were written but before the record flipped: promoted to signed, bytes intact, still never reused", () => {
    const dir = temp();
    const crashed = open(dir, { afterBytes: true });
    const grant = crashed.reserve(KEY, INTENT);
    expect(() => crashed.archive(grant, BYTES)).toThrow(LedgerCrash);
    expect(existsSync(join(dir, "keys", `${KEY}.${INTENT}.tx`))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "keys", `${KEY}.json`), "utf8")).state).toBe("reserved");
    const recovered = open(dir);
    expect(recovered.recovery.promoted).toEqual([KEY]);
    expect(recovered.recovery.burned).toEqual([]);
    expect(recovered.retrieve(KEY)!.record.state).toBe("signed");
    expect(toHex(recovered.retrieve(KEY)!.bytes!)).toBe(toHex(BYTES));
    expect(() => recovered.reserve(KEY, INTENT)).toThrow(/already signed/);
    // the bytes are released from the archive; nothing is re-signed
    const again = recovered.retrieve(KEY)!;
    recovered.release({ keyId: again.record.keyId, intentId: again.record.intentId });
    expect(recovered.retrieve(KEY)!.record.state).toBe("released");
    rmSync(dir, { recursive: true, force: true });
  });

  test("crash after the record flipped to signed, or after release: the next open keeps the state", () => {
    const first = temp();
    const a = open(first, { afterSigned: true });
    const ga = a.reserve(KEY, INTENT);
    expect(() => a.archive(ga, BYTES)).toThrow(LedgerCrash);
    expect(open(first).retrieve(KEY)!.record.state).toBe("signed");
    const second = temp();
    const b = open(second, { afterRelease: true });
    const gb = b.reserve(KEY, INTENT);
    b.archive(gb, BYTES);
    expect(() => b.release(gb)).toThrow(LedgerCrash);
    expect(open(second).retrieve(KEY)!.record.state).toBe("released");
    expect(open(second).recovery.burned).toEqual([]);
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  });

  test("archived bytes altered or deleted after the fact: quarantined on the next open, retrieval refuses", () => {
    const dir = temp();
    const ledger = open(dir);
    const grant = ledger.reserve(KEY, INTENT);
    ledger.archive(grant, BYTES);
    ledger.release(grant);
    const path = join(dir, "keys", `${KEY}.${INTENT}.tx`);
    const damaged = new Uint8Array(BYTES);
    damaged[10] ^= 0x01;
    writeFileSync(path, damaged);
    const recovered = open(dir);
    expect(recovered.recovery.burned).toEqual([KEY]);
    // the damaged bytes are never handed out
    expect(() => recovered.retrieve(KEY)).toThrow(/do not match the ledger/);
    rmSync(path);
    const afterDelete = open(dir).retrieve(KEY)!;
    expect(afterDelete.record.state).toBe("quarantined");
    expect(afterDelete.record.reason).toMatch(/missing or do not match/);
    expect(afterDelete.bytes).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  test("an unreadable record fails closed: listed as unresolved, every operation on that key refused", () => {
    const dir = temp();
    const ledger = open(dir);
    ledger.reserve(KEY, INTENT);
    writeFileSync(join(dir, "keys", `${KEY}.json`), "{ not json");
    const recovered = open(dir);
    expect(recovered.recovery.unresolved).toEqual([KEY]);
    expect(() => recovered.reserve(KEY, "intent-0003")).toThrow(/unreadable/);
    expect(() => recovered.retrieve(KEY)).toThrow(/unreadable/);
    expect(recovered.isConsumed(KEY)).toBe(true);
    // a record of an unknown shape is refused too
    writeFileSync(join(dir, "keys", `${KEY}.json`), JSON.stringify({ version: 2, keyId: KEY, intentId: INTENT, state: "signed" }));
    expect(open(dir).recovery.unresolved).toEqual([KEY]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("recovery leaves healthy keys alone and handles several keys in one pass", () => {
    const dir = temp();
    const live = open(dir);
    const healthy = live.reserve(toHex(sha256(utf8("healthy"))), "intent-0004");
    live.archive(healthy, BYTES);
    live.release(healthy);
    const signedOnly = live.reserve(toHex(sha256(utf8("signed-only"))), "intent-0005");
    live.archive(signedOnly, BYTES);
    // a second wallet process crashes inside its own reservation
    const crashed = open(dir, { afterReserve: true });
    expect(() => crashed.reserve(KEY, INTENT)).toThrow(LedgerCrash);
    const recovered = open(dir);
    expect(recovered.recovery.burned).toEqual([KEY]);
    expect(recovered.retrieve(toHex(sha256(utf8("healthy"))))!.record.state).toBe("released");
    expect(recovered.retrieve(toHex(sha256(utf8("signed-only"))))!.record.state).toBe("signed");
    expect(files(dir).filter((f) => f.endsWith(".lock"))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("key ledger with the builder: the order is reserve -> open -> sign -> archive", () => {
  const template = loadPinnedTemplate();
  const policy = { network: 0 };
  const QUOTE = { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2_000n };

  async function deposit(): Promise<{ txHex: string; txid: string; scriptHex: string }> {
    const utxo = feeUtxo(20_000, 11);
    const key = testKey("ledger-owner-0");
    const receipt = await executeGenesis({ request: { action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: key.keyId, satoshis: 1000n }, template, policy, parent: null, funding: { quote: QUOTE, input: utxo.input, key: utxo.key } });
    const out = toParent(receipt.txHex).outputs[0]!;
    return { txHex: receipt.txHex, txid: receipt.txid, scriptHex: toHex(Uint8Array.from(out.lockingScript.toBinary())) };
  }

  function spied(key: ReturnType<typeof testKey>): { owner: ReturnType<typeof testKey>; reveals: () => number } {
    let reveals = 0;
    const owner = new Proxy(key, { get: (target, property) => (property === "reveal" ? () => { reveals++; return target.reveal(); } : Reflect.get(target, property)) });
    return { owner: owner as ReturnType<typeof testKey>, reveals: () => reveals };
  }

  test("a crash right after the reservation: the secret was never opened, the key is burned on recovery", async () => {
    const dir = temp();
    const box = await deposit();
    const utxo = feeUtxo(20_000, 12);
    const { owner, reveals } = spied(testKey("ledger-owner-0"));
    const ledger = KeyLedger.open(dir, { crash: { afterReserve: true } });
    await expect(executeOwnerMove({ request: { action: "seal", box: { txid: box.txid, vout: 0, satoshis: 1000n, scriptHex: box.scriptHex }, targetKeyId: testKey("ledger-owner-1").keyId, manifestHash: toHex(sha256(utf8("ledger-manifest"))) }, template, policy, parent: toParent(box.txHex), funding: { quote: QUOTE, input: utxo.input, key: utxo.key }, ledger, intentId: "intent-seal-1", owner })).rejects.toThrow(LedgerCrash);
    expect(reveals()).toBe(0);
    const recovered = KeyLedger.open(dir, { takeOverAbandonedLock: true });
    expect(recovered.recovery.burned).toEqual([testKey("ledger-owner-0").keyId]);
    expect(files(dir).some((f) => f.endsWith(".tx"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a crash right after the archive: the signed bytes survive, are retrieved and never re-signed", async () => {
    const dir = temp();
    const box = await deposit();
    const utxo = feeUtxo(20_000, 13);
    const { owner, reveals } = spied(testKey("ledger-owner-0"));
    const ledger = KeyLedger.open(dir);
    // the process dies after the archive returned and before the caller got the bytes
    await expect(executeOwnerMove({ request: { action: "seal", box: { txid: box.txid, vout: 0, satoshis: 1000n, scriptHex: box.scriptHex }, targetKeyId: testKey("ledger-owner-1").keyId, manifestHash: toHex(sha256(utf8("ledger-manifest"))) }, template, policy, parent: toParent(box.txHex), funding: { quote: QUOTE, input: utxo.input, key: utxo.key }, ledger, intentId: "intent-seal-2", owner, hooks: { afterArchive: () => { throw new LedgerCrash("afterSigned"); } } })).rejects.toThrow(LedgerCrash);
    expect(reveals()).toBe(1);
    expect(existsSync(join(dir, "keys", "ledger.lock"))).toBe(false);
    const recovered = KeyLedger.open(dir);
    expect(recovered.recovery.promoted).toEqual([]);
    const archived = recovered.retrieve(testKey("ledger-owner-0").keyId)!;
    expect(archived.record.state).toBe("signed");
    expect(archived.bytes!.length).toBeGreaterThan(99_000);
    expect(toHex(archived.bytes!.subarray(0, 4))).toBe("02000000");
    // a retry of the same move is refused at the reservation: the secret is never opened a second time
    const retry = spied(testKey("ledger-owner-0"));
    await expect(executeOwnerMove({ request: { action: "seal", box: { txid: box.txid, vout: 0, satoshis: 1000n, scriptHex: box.scriptHex }, targetKeyId: testKey("ledger-owner-1").keyId, manifestHash: toHex(sha256(utf8("ledger-manifest"))) }, template, policy, parent: toParent(box.txHex), funding: { quote: QUOTE, input: feeUtxo(20_000, 14).input, key: feeUtxo(20_000, 14).key }, ledger: recovered, intentId: "intent-seal-2", owner: retry.owner })).rejects.toThrow(/already signed/);
    expect(retry.reveals()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the ledger never holds more of the key than the signature itself reveals", async () => {
    const dir = temp();
    const box = await deposit();
    const key = testKey("ledger-owner-0");
    const secrets = key.reveal();
    const utxo = feeUtxo(20_000, 15);
    const ledger = KeyLedger.open(dir);
    const { grant, receipt } = await executeOwnerMove({ request: { action: "seal", box: { txid: box.txid, vout: 0, satoshis: 1000n, scriptHex: box.scriptHex }, targetKeyId: testKey("ledger-owner-1").keyId, manifestHash: toHex(sha256(utf8("ledger-manifest"))) }, template, policy, parent: toParent(box.txHex), funding: { quote: QUOTE, input: utxo.input, key: utxo.key }, ledger, intentId: "intent-seal-3", owner: key });
    ledger.release(grant);
    const onDisk = Buffer.concat(files(dir).map((f) => readFileSync(join(dir, "keys", f))));
    // every one of the 512 secrets must be absent from disk unless the signature revealed it
    const signature = toParent(receipt.txHex).inputs[0]!.unlockingScript!.toBinary();
    let revealed = 0;
    for (let i = 0; i < 512; i++) {
      const secret = secrets.subarray(i * 32, i * 32 + 32);
      if (onDisk.includes(Buffer.from(secret))) { revealed++; expect(toHex(Uint8Array.from(signature)).includes(toHex(secret))).toBe(true); }
    }
    expect(revealed).toBe(256);
    secrets.fill(0);
    rmSync(dir, { recursive: true, force: true });
  });
});
