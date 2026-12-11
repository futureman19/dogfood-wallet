import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "@bsv/sdk";
import { fromHex, toHex } from "./bytes";
import { executeOwnerMove } from "./build";
import {
  ChainError, DEFAULT_EVICTION_WINDOW_MS, DEFAULT_MIN_CONFIRMATIONS, isWatchFailure, isWatchTerminal, parseChainTransaction, spendingInput,
  startWatch, watchSpend, type ChainReader, type TxStatus, type WatchState, type WatchStart, type WatchStatus, type WatchStep,
} from "./chain";
import { KeyLedger } from "./ledger";
import { parseBoxScript, type BoxTemplate } from "./state";
import { chainFixture, type ChainFixture } from "./test-support/chain-fixture";
import { ABSENT, inBlock, MEMPOOL, ScriptedReader, spentBy, Unreadable, UNSPENT } from "./test-support/scripted-reader";

// The watch, OFFLINE, against a scripted reader: a test is (answers, time) -> (next state, reason).
// The companion file chain-failures.test.ts covers the four terminal failures.

let f: ChainFixture;
beforeAll(async () => { f = await chainFixture(); });
afterAll(() => { f.destroy(); });

const kind = (result: WatchStep) => result.kind;
const status = (result: WatchStep): WatchStatus => result.state.status;
const short = (hex: string) => `${hex.slice(0, 8)}…${hex.slice(-4)}`;

describe("startWatch: the first record, and what it refuses", () => {
  test("a pending record holding everything the later steps need, and nothing they may change", () => {
    const state = f.watch();
    expect(state).toEqual({
      version: 1, status: "pending", boxId: f.BOX, spent: { txid: f.genesis.txid, vout: 0 }, txid: f.move.txid,
      successor: { gen: "1", owner: f.ownerB.keyId }, config: { minConfirmations: 3, evictionWindowMs: 60_000 }, broadcastAt: f.T0,
      missingSince: null, seenAt: null, confirmedAt: null, height: null, confirmations: null, located: null, failure: null, steps: 0, lastStepAt: null,
      note: "Broadcast: waiting for the chain to show the transaction that spends the Box.",
    });
    // the generation may be given as a bigint; without a configuration the public defaults are 6 confirmations and a day
    const withDefaults = startWatch({ boxId: f.BOX, spent: { txid: f.genesis.txid, vout: 0 }, txid: f.move.txid, successor: { gen: 1n, owner: f.ownerB.keyId }, broadcastAt: f.T0 });
    expect(withDefaults.config).toEqual({ minConfirmations: DEFAULT_MIN_CONFIRMATIONS, evictionWindowMs: DEFAULT_EVICTION_WINDOW_MS });
    expect(withDefaults.successor).toEqual({ gen: "1", owner: f.ownerB.keyId });
    expect(DEFAULT_MIN_CONFIRMATIONS).toBe(6);
    expect(DEFAULT_EVICTION_WINDOW_MS).toBe(86_400_000);
    expect(withDefaults).toMatchObject({ status: "pending", steps: 0, located: null, failure: null });
  });

  test("refuses an incomplete or impossible start; nothing is guessed", () => {
    const cases: [Partial<WatchStart>, RegExp][] = [
      [{ boxId: "ABC" }, /boxId must be 32 bytes of lowercase hex/],
      [{ spent: { txid: "00".repeat(31), vout: 0 } }, /spent outpoint's txid must be 32 bytes/],
      [{ spent: { txid: f.genesis.txid, vout: -1 } }, /spent output index must be an integer of at least 0/],
      [{ spent: { txid: f.genesis.txid, vout: 1.5 } }, /spent output index must be an integer of at least 0/],
      [{ txid: f.move.txid.toUpperCase() }, /signed transaction id must be 32 bytes of lowercase hex/],
      [{ txid: f.genesis.txid }, /a transaction cannot spend its own output/],
      [{ successor: { gen: "0", owner: f.ownerB.keyId } }, /successor generation must be a decimal integer between 1 and 2\^63-1/],
      [{ successor: { gen: 0n, owner: f.ownerB.keyId } }, /successor generation must be between 1 and 2\^63-1/],
      [{ successor: { gen: "01", owner: f.ownerB.keyId } }, /successor generation must be a decimal integer/],
      [{ successor: { gen: "99999999999999999999", owner: f.ownerB.keyId } }, /successor generation must be a decimal integer/],
      [{ successor: { gen: "1", owner: "00".repeat(32) } }, /planned owner key must be non-zero/],
      [{ successor: { gen: "1", owner: f.ownerB.keyId.toUpperCase() } }, /planned owner key must be 32 bytes/],
      [{ broadcastAt: -1 }, /broadcast time must be an integer of at least 0/],
      [{ broadcastAt: f.T0 + 0.5 }, /broadcast time must be an integer of at least 0/],
      [{ config: { minConfirmations: 0 } }, /minConfirmations must be an integer of at least 1/],
      [{ config: { minConfirmations: 2.5 } }, /minConfirmations must be an integer of at least 1/],
      [{ config: { evictionWindowMs: -1 } }, /evictionWindowMs must be an integer of at least 0/],
    ];
    for (const [over, pattern] of cases) {
      let error: unknown;
      try { f.watch(over); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(ChainError);
      expect((error as ChainError).code).toBe("ARGUMENT");
      expect((error as Error).message).toMatch(pattern);
    }
    for (const broken of [null, "pending", undefined]) expect(() => startWatch(broken as unknown as WatchStart)).toThrow(ChainError);
    const reader = new ScriptedReader();
    const template = f.template;
    expect(() => watchSpend(reader, f.watch(), { now: f.T0, template: null as unknown as BoxTemplate })).toThrow(ChainError);
    expect(() => watchSpend(reader, f.watch(), { now: f.T0 - 1.5, template })).toThrow(ChainError);
    expect(() => watchSpend(reader, f.watch(), { now: NaN, template })).toThrow(ChainError);
    expect(reader.calls).toEqual([]);
  });
});

describe("pending -> seen -> confirmed -> applied", () => {
  test("not seen yet: the outpoint is unspent and the transaction absent. The wait is recorded, nothing is decided", async () => {
    const reader = new ScriptedReader();
    f.nothing(reader);
    const first = await f.step(reader, f.watch());
    expect(kind(first)).toBe("waiting");
    expect(status(first)).toBe("pending");
    expect(first.state).toMatchObject({ missingSince: f.T0 + 1_000, steps: 1, lastStepAt: f.T0 + 1_000, seenAt: null, failure: null });
    expect(first.reason).toBe(`Not seen yet: the signed transaction ${short(f.move.txid)} is not on the chain and the Box outpoint ${short(f.genesis.txid)}:0 is unspent (1 s since broadcast; the watch gives up 1 min after broadcast).`);
    const later = await f.step(reader, first.state, f.T0 + 2_000);
    expect(later.state).toMatchObject({ missingSince: f.T0 + 1_000, steps: 2, lastStepAt: f.T0 + 2_000 });
    expect(reader.calls).toEqual([`spent ${f.OUTPOINT}`, `status ${f.move.txid}`, `spent ${f.OUTPOINT}`, `status ${f.move.txid}`]);
  });

  test("known to the chain but the outpoint not reported spent yet: an index lag is a wait, not a sighting", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, UNSPENT);
    reader.status.set(f.move.txid, MEMPOOL);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("waiting");
    expect(status(result)).toBe("pending");
    expect(result.state).toMatchObject({ seenAt: null, missingSince: null, failure: null });
    expect(result.reason).toBe(`The signed transaction ${short(f.move.txid)} is known to the node, not in a block yet, and the Box outpoint ${short(f.genesis.txid)}:0 is not reported as spent yet (the index lags behind). Nothing changed.`);
  });

  test("seen: the outpoint is spent by the signed transaction, which is not in a block yet", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(f.move.txid));
    reader.status.set(f.move.txid, {exists:true,confirmed:false,height:null,confirmations:0});
    const seen = await f.step(reader, f.watch());
    expect(kind(seen)).toBe("advanced");
    expect(status(seen)).toBe("seen");
    expect(seen.state).toMatchObject({ seenAt: f.T0 + 1_000, missingSince: null, confirmations: 0, height: null, confirmedAt: null, located: null, failure: null, steps: 1 });
    expect(seen.reason).toBe("Seen: the Box outpoint is spent by the signed transaction. It is known to the node, not in a block yet.");
    const again = await f.step(reader, seen.state, f.T0 + 5_000);
    expect(kind(again)).toBe("waiting");
    expect(status(again)).toBe("seen");
    expect(again.state).toMatchObject({ seenAt: f.T0 + 1_000, steps: 2, lastStepAt: f.T0 + 5_000 });
  });

  test("in a block but below the confirmation count: still seen, with the height and the count recorded", async () => {
    const reader = new ScriptedReader();
    f.mined(reader, 2);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("advanced");
    expect(status(result)).toBe("seen");
    expect(result.state).toMatchObject({ confirmations: 2, height: 800_000, confirmedAt: null, located: null, failure: null });
    expect(result.reason).toBe("Seen, and in a block at height 800000: 2 of the 3 confirmations needed.");
  });

  test("applied: the successor is located in the confirmed transaction and the Box's new outpoint is recorded", async () => {
    const reader = new ScriptedReader();
    f.mined(reader, 3);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("applied");
    expect(status(result)).toBe("applied");
    expect(result.state).toEqual({
      ...f.watch(), status: "applied", confirmations: 3, height: 800_000, confirmedAt: f.T0 + 1_000, steps: 1, lastStepAt: f.T0 + 1_000,
      located: { txid: f.move.txid, vout: 0, satoshis: "1000", scriptHex: f.successorScriptHex },
      note: `Applied: Box ${short(f.BOX)} is at ${short(f.move.txid)}:0, 1000 sats, generation 1, owner ${short(f.ownerB.keyId)}, in block 800000 with 3 confirmations.`,
    });
    expect(result.reason).toBe(result.state.note);
    expect(isWatchTerminal("applied")).toBe(true);
    expect(isWatchFailure("applied")).toBe(false);
    // only what was needed was asked, and nothing was sent
    expect(reader.calls).toEqual([`spent ${f.OUTPOINT}`, `status ${f.move.txid}`, `hex ${f.move.txid}`]);
    expect(reader.broadcasts).toEqual([]);
  });

  test("the whole way, one step at a time, with the confirmation count reached on a later step", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(f.move.txid));
    reader.status.set(f.move.txid, MEMPOOL);
    let state = (await f.step(reader, f.watch(), f.T0 + 1_000)).state;
    expect(state.status).toBe("seen");
    for (const [confirmations, at] of [[1, 2_000], [2, 3_000]] as const) {
      reader.status.set(f.move.txid, inBlock(confirmations));
      state = (await f.step(reader, state, f.T0 + at)).state;
      expect(state).toMatchObject({ status: "seen", confirmations, seenAt: f.T0 + 1_000, confirmedAt: null, located: null });
    }
    f.mined(reader, 4);
    const applied = await f.step(reader, state, f.T0 + 4_000);
    expect(applied.state).toMatchObject({ status: "applied", seenAt: f.T0 + 1_000, confirmedAt: f.T0 + 4_000, confirmations: 4, steps: 4 });
    expect(applied.state.located!.vout).toBe(0);
  });

  test("one step covers the whole way when the chain is already there (a watch resumed long after broadcast)", async () => {
    const reader = new ScriptedReader();
    f.mined(reader, 40);
    const result = await f.step(reader, f.watch(), f.T0 + 9_000_000);
    expect(kind(result)).toBe("applied");
    expect(result.state).toMatchObject({ seenAt: null, confirmedAt: f.T0 + 9_000_000, missingSince: null, confirmations: 40, steps: 1 });
  });

  test("a terminal record is returned as it is, without asking the reader anything", async () => {
    const reader = new ScriptedReader();
    f.mined(reader, 3);
    const applied = (await f.step(reader, f.watch())).state;
    const quiet = new ScriptedReader();
    expect(await f.step(quiet, applied, f.T0 + 999_000)).toEqual({ kind: "applied", state: applied, reason: applied.note });
    f.race(quiet);
    const raced = (await f.step(quiet, f.watch())).state;
    expect(raced.status).toBe("raced");
    const silent = new ScriptedReader();
    expect(await f.step(silent, raced, f.T0 + 999_000)).toEqual({ kind: "failed", state: raced, reason: raced.note });
    for (const other of ["evicted", "malformed", "wrong-successor"] as const) {
      const stored: WatchState = { ...raced, status: other, failure: { code: other, reason: "explained", spentBy: null } };
      expect((await f.step(silent, stored)).kind).toBe("failed");
    }
    expect(silent.calls).toEqual([]);
  });

  test("the watch never broadcasts, and the same answers at the same time give the same record", async () => {
    const a = new ScriptedReader();
    const b = new ScriptedReader();
    for (const reader of [a, b]) {
      reader.spent.set(f.OUTPOINT, spentBy(f.move.txid));
      reader.status.set(f.move.txid, inBlock(2));
      reader.broadcastAnswer = { txid: f.move.txid };
    }
    const one = await f.step(a, f.watch(), f.T0 + 7_000);
    const two = await f.step(b, f.watch(), f.T0 + 7_000);
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    expect(JSON.stringify(one.state)).not.toBe(JSON.stringify(f.watch()));
    expect([...a.broadcasts, ...b.broadcasts]).toEqual([]);
  });
});

describe("a reader that throws decides nothing", () => {
  test("the outpoint lookup fails: the record is unchanged apart from the step it took", async () => {
    const reader = new ScriptedReader();
    f.nothing(reader);
    const before = (await f.step(reader, f.watch())).state;
    reader.spent.set(f.OUTPOINT, new Error("fetch failed: ECONNRESET"));
    const result = await f.step(reader, before, f.T0 + 5_000);
    expect(kind(result)).toBe("unreadable");
    expect(result.state).toEqual({ ...before, note: result.reason, steps: 2, lastStepAt: f.T0 + 5_000 });
    expect(result.state).not.toBe(before);
    expect(result.reason).toBe(`The signed transaction ${short(f.move.txid)} was not found, and the Box outpoint ${short(f.genesis.txid)}:0 could not be checked (fetch failed: ECONNRESET). An eviction or a race is not declared on an unanswered question; nothing changed.`);
  });

  test("the status lookup fails", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, UNSPENT);
    reader.status.set(f.move.txid, new Error("HTTP 502 Bad Gateway"));
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("unreadable");
    expect(result.state).toMatchObject({ status: "pending", missingSince: null, seenAt: null, failure: null, steps: 1 });
    expect(result.reason).toBe(`The chain could not say where the signed transaction ${short(f.move.txid)} stands (HTTP 502 Bad Gateway). Nothing was decided; check again.`);
  });

  test("both lookups fail: one sentence, still no decision, and no crash", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, new Unreadable("outpoint lookup down"));
    reader.status.set(f.move.txid, new Error("status lookup down"));
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("unreadable");
    expect(result.state).toMatchObject({ status: "pending", failure: null });
    expect(result.reason).toBe(`The chain could not say where the signed transaction ${short(f.move.txid)} stands (status lookup down). Nothing was decided; check again.`);
    expect(reader.calls).toEqual([`spent ${f.OUTPOINT}`, `status ${f.move.txid}`]);
  });

  test("the confirmed transaction cannot be read: the watch is confirmed but not applied, and the next step only reads", async () => {
    const reader = new ScriptedReader();
    f.mined(reader, 6);
    reader.hex.set(f.move.txid, new Error("HTTP 500"));
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("advanced");
    expect(result.state).toMatchObject({ status: "confirmed", confirmations: 6, confirmedAt: f.T0 + 1_000, located: null, failure: null, steps: 1 });
    expect(result.reason).toBe(`The signed transaction ${short(f.move.txid)} is confirmed (6 confirmations), but it could not be read to locate the Box's new output (HTTP 500). Nothing was applied; check again.`);
    reader.hex.set(f.move.txid, f.move.txHex);
    const done = await f.step(reader, result.state, f.T0 + 2_000);
    expect(kind(done)).toBe("applied");
    expect(done.state).toMatchObject({ status: "applied", steps: 2, confirmations: 6 });
    expect(reader.calls).toEqual([`spent ${f.OUTPOINT}`, `status ${f.move.txid}`, `hex ${f.move.txid}`, `hex ${f.move.txid}`]);
  });

  test("a confirmed transaction is applied even when the outpoint lookup fails: being in a block is what spent the Box", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, new Error("HTTP 500"));
    reader.status.set(f.move.txid, inBlock(6));
    reader.hex.set(f.move.txid, f.move.txHex);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("applied");
    expect(result.state).toMatchObject({ status: "applied", seenAt: null, confirmations: 6 });
    expect(result.state.located!.vout).toBe(0);
  });

  test("an outpoint lookup that fails while the transaction is only in the mempool does not make it 'seen'", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, new Error("HTTP 500"));
    reader.status.set(f.move.txid, MEMPOOL);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("unreadable");
    expect(result.state).toMatchObject({ status: "pending", seenAt: null, missingSince: null, failure: null });
    expect(result.reason).toBe(`The signed transaction ${short(f.move.txid)} is known to the node, not in a block yet, but the Box outpoint ${short(f.genesis.txid)}:0 could not be checked (HTTP 500). The step is not marked seen until the chain says who spent the Box; nothing changed.`);
  });

  test("two answers that contradict each other decide nothing", async () => {
    const contradiction = new ScriptedReader();
    contradiction.spent.set(f.OUTPOINT, spentBy(f.move.txid));
    contradiction.status.set(f.move.txid, ABSENT);
    const result = await f.step(contradiction, f.watch());
    expect(kind(result)).toBe("unreadable");
    expect(result.state.status).toBe("pending");
    expect(result.reason).toBe(`The chain reports the Box outpoint ${short(f.genesis.txid)}:0 as spent by the signed transaction, but does not know that transaction. The two answers disagree; nothing was decided.`);
    const laggingIndex = new ScriptedReader();
    laggingIndex.spent.set(f.OUTPOINT, UNSPENT);
    laggingIndex.status.set(f.move.txid, inBlock(1));
    const lagging = await f.step(laggingIndex, f.watch());
    expect(kind(lagging)).toBe("unreadable");
    expect(lagging.state).toMatchObject({ status: "pending", seenAt: null, failure: null });
    expect(lagging.reason).toBe(`The chain reports the signed transaction ${short(f.move.txid)} in a block, and the Box outpoint ${short(f.genesis.txid)}:0 as unspent. The two answers disagree; nothing was decided.`);
  });

  test("something that is not a reader ends the watch as malformed without a single question", async () => {
    const brokenReaders: unknown[] = [null, undefined, {}, "woc", { fetchTxHex: async () => "" }, { outpointSpent: "x", txStatus: () => ({}), fetchTxHex: () => "" }];
    for (const broken of brokenReaders) {
      const result = await f.step(broken as ChainReader, f.watch());
      expect(kind(result)).toBe("failed");
      expect(result.state.status).toBe("malformed");
      expect(result.state.failure!.code).toBe("malformed");
      expect(result.reason).toBe("This run has no usable chain reader. Nothing was read and nothing was decided.");
    }
  });

  test("an error's text is shown printable and bounded, and an empty one is still named", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, UNSPENT);
    reader.status.set(f.move.txid, new Unreadable("boom \u0000\u007f" + "x".repeat(400)));
    const result = await f.step(reader, f.watch());
    // 407 characters with two unprintable ones: shown as "??", cut at 200
    expect(result.reason).toContain(`(boom ??${"x".repeat(193)})`);
    expect(result.reason).not.toContain("\u0000");
    expect(result.reason).not.toContain("\u007f");
    expect(result.reason).not.toContain("x".repeat(194));
    reader.status.set(f.move.txid, new Error(""));
    expect((await f.step(reader, f.watch())).reason).toContain("stands (no detail)");
  });

  test("well-formed statuses the step accepts", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, UNSPENT);
    const accepted: TxStatus[] = [ABSENT, MEMPOOL, { exists: false, confirmed: false, height: undefined, confirmations: undefined }];
    for (const answer of accepted) {
      reader.status.set(f.move.txid, answer);
      expect((await f.step(reader, f.watch())).state.status).toBe("pending");
    }
    for (const spent of [UNSPENT, { spent: true, spendingTxid: null }, { spent: true, spendingTxid: f.move.txid }]) {
      reader.spent.set(f.OUTPOINT, spent);
      expect(["pending", "seen"]).toContain((await f.step(reader, f.watch())).state.status);
    }
  });
});

describe("parseChainTransaction and spendingInput (pure)", () => {
  test("accepts exactly the bytes of the named transaction and refuses everything else", () => {
    const tx = parseChainTransaction(f.move.txHex, f.move.txid);
    expect(tx.id("hex")).toBe(f.move.txid);
    expect(spendingInput(tx, { txid: f.genesis.txid, vout: 0 })).toBe(0);
    expect(spendingInput(tx, { txid: f.genesis.txid, vout: 1 })).toBe(-1);
    expect(spendingInput(tx, { txid: f.other.txid, vout: 0 })).toBe(-1);
    for (const [hex, pattern] of [
      [f.move.txHex.toUpperCase(), /the answer is not transaction hex/],
      [f.move.txHex + "0", /the answer is not transaction hex/],
      ["zz" + f.move.txHex.slice(2), /the answer is not transaction hex/],
      ["", /the answer is not transaction hex/],
      [f.move.txHex + "00", /the bytes are not a (canonical )?transaction/],
      ["02000000", /the bytes (are not a transaction|hash to)/],
      [f.other.txHex, /the bytes hash to [0-9a-f]{64}, not to [0-9a-f]{64}/],
    ] as const) {
      expect(() => parseChainTransaction(hex, f.move.txid)).toThrow(pattern);
      try { parseChainTransaction(hex, f.move.txid); } catch (error) { expect((error as Error).name).toBe("MalformedChainData"); }
    }
    for (const txid of ["", "ABC", f.move.txid.toUpperCase(), "00".repeat(31)]) expect(() => parseChainTransaction(f.move.txHex, txid)).toThrow(ChainError);
  });
});

describe("the wallet's own signed move, read back from the chain", () => {
  test("a move signed by the core (about 100 kB) is read, proven by its id, and its successor located at output 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boxsv-chain-ledger-"));
    try {
      const { receipt } = await executeOwnerMove({
        request: { action: "seal", box: { txid: f.genesis.txid, vout: 0, satoshis: f.V, scriptHex: f.genesis.scriptHex }, targetKeyId: f.ownerB.keyId, manifestHash: f.MANIFEST },
        template: f.template, policy: { network: 0 }, parent: Transaction.fromHex(f.genesis.txHex), funding: f.funding(50), ledger: KeyLedger.open(dir),
        intentId: "intent-chain-1", owner: f.ownerA,
      });
      expect(receipt.bytes).toBeGreaterThan(90_000);
      expect(receipt).toMatchObject({ action: "seal", boxVout: 0, lamport: { keyId: f.ownerA.keyId } });
      const reader = new ScriptedReader();
      reader.hex.set(receipt.txid, receipt.txHex);
      reader.status.set(receipt.txid, inBlock(6));
      reader.spent.set(f.OUTPOINT, spentBy(receipt.txid));
      const state = startWatch({
        boxId: f.BOX, spent: { txid: f.genesis.txid, vout: 0 }, txid: receipt.txid, successor: { gen: 1n, owner: f.ownerB.keyId }, broadcastAt: f.T0,
      });
      expect(state.successor).toEqual({ gen: "1", owner: f.ownerB.keyId });
      const result = await f.step(reader, state);
      expect(kind(result)).toBe("applied");
      const output = Transaction.fromHex(receipt.txHex).outputs[0]!;
      const scriptHex = toHex(Uint8Array.from(output.lockingScript.toBinary()));
      expect(result.state.located).toEqual({ txid: receipt.txid, vout: 0, satoshis: "1000", scriptHex });
      expect(parseBoxScript(fromHex(scriptHex), f.template).state).toMatchObject({ phase: 1n, sealNo: 1n, gen: 1n, owner: f.ownerB.keyId, contentRef: f.MANIFEST });
      expect(result.reason).toMatch(/is at .*:0, 1000 sats, generation 1, owner .*, in block 800000 with 6 confirmations\.$/);
      expect(spendingInput(Transaction.fromHex(receipt.txHex), { txid: f.genesis.txid, vout: 0 })).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
