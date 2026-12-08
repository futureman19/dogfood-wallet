import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isWatchFailure, isWatchTerminal, type SpentStatus, type TxStatus, type WatchState, type WatchStart, type WatchStep } from "./chain";
import { parseBoxScript } from "./state";
import { chainFixture, type ChainFixture, type Output } from "./test-support/chain-fixture";
import { ScriptedReader, SPENT_UNNAMED, spentBy, UNSPENT, Unreadable } from "./test-support/scripted-reader";

// The four ways a watch ends badly, OFFLINE against a scripted reader: raced (another transaction
// spent the Box), evicted (the signed transaction left the mempool), malformed (an answer that is not
// what it claims), wrong-successor (the confirmed transaction does not carry the planned successor).

let f: ChainFixture;
beforeAll(async () => { f = await chainFixture(); });
afterAll(() => { f.destroy(); });

const kind = (result: WatchStep) => result.kind;
const short = (hex: string) => `${hex.slice(0, 8)}…${hex.slice(-4)}`;
const OUTPOINT = () => `${short(f.genesis.txid)}:0`;

describe("raced: the chain shows the Box spent by another transaction", () => {
  test("a verified race is terminal: the spender, the signed transaction and 'never sign again' are named", async () => {
    const reader = new ScriptedReader();
    f.race(reader);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("failed");
    expect(result.state).toEqual({
      ...f.watch(), status: "raced", steps: 1, lastStepAt: f.T0 + 1_000,
      failure: { code: "raced", spentBy: f.other.txid, reason: result.reason }, note: result.reason,
    });
    expect(result.reason).toBe(
      `The Box outpoint ${OUTPOINT()} was spent by ANOTHER transaction, ${f.other.txid} (at its input 0), not by the ${f.move.txid} this wallet signed. `
      + "The signed move can never confirm, and the Box is no longer where this wallet recorded it. The key that signed is used and will never sign again. "
      + "There is no retry and no reset.");
    expect(result.state).toMatchObject({ located: null, seenAt: null, missingSince: null });
    expect(isWatchFailure(result.state.status)).toBe(true);
    expect(isWatchTerminal(result.state.status)).toBe(true);
    // the signed transaction's own status is not even asked for: the outpoint has decided
    expect(reader.calls).toEqual([`spent ${f.OUTPOINT}`, `hex ${f.other.txid}`]);
  });

  test("a race seen after a sighting is still a race", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(f.move.txid));
    reader.status.set(f.move.txid, { exists: true, confirmed: false });
    const seen = await f.step(reader, f.watch());
    expect(seen.state.status).toBe("seen");
    f.race(reader);
    const result = await f.step(reader, seen.state);
    expect(result.state).toMatchObject({ status: "raced", seenAt: f.T0 + 1_000, steps: 2, failure: { code: "raced", spentBy: f.other.txid } });
  });

  test("the reported spender could not be read: a race is not declared on an unread transaction", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(f.other.txid));
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("unreadable");
    expect(result.state).toMatchObject({ status: "pending", failure: null, steps: 1, lastStepAt: f.T0 + 1_000 });
    expect(result.reason).toBe(
      `The chain reports that another transaction, ${short(f.other.txid)}, spends the Box outpoint ${OUTPOINT()}, and that transaction could not be read yet `
      + `(HTTP 404: ${f.other.txid} is not known to the chain). A race is not declared on an unread transaction: nothing was decided. Check again.`);
    // and later, when it can be read, the verdict is the same as if it had been readable at once
    reader.hex.set(f.other.txid, f.other.txHex);
    expect((await f.step(reader, result.state)).state.status).toBe("raced");
  });

  test("a thrown read of the reported spender, of an Error or of something that is not one, also decides nothing", async () => {
    for (const thrown of [new Error("timeout after 30000 ms"), new Unreadable("not an error"), new Unreadable({ code: "ECONNRESET" })]) {
      const reader = new ScriptedReader();
      reader.spent.set(f.OUTPOINT, spentBy(f.other.txid));
      reader.hex.set(f.other.txid, thrown);
      const result = await f.step(reader, f.watch());
      expect(kind(result)).toBe("unreadable");
      expect(result.state).toMatchObject({ status: "pending", failure: null });
      expect(result.reason).toContain(thrown instanceof Error ? thrown.message : String(thrown.thrown));
    }
  });

  test("a reported spender that does not spend the outpoint is a contradiction, not a race", async () => {
    const elsewhere = f.spending({ txid: f.genesis.txid, vout: 1 }, [f.plain(1)]);
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(elsewhere.txid));
    reader.hex.set(elsewhere.txid, elsewhere.txHex);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("unreadable");
    expect(result.state.status).toBe("pending");
    expect(result.reason).toBe(
      `The chain reports that transaction ${short(elsewhere.txid)} spends the Box outpoint ${OUTPOINT()}, but that transaction does not spend it. `
      + "The two answers disagree; nothing was decided. Check again.");
  });

  test("reported spender bytes that are not that transaction: the reader is not trusted again", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(f.other.txid));
    reader.hex.set(f.other.txid, f.move.txHex);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("failed");
    expect(result.state).toMatchObject({ status: "malformed", failure: { code: "malformed", spentBy: null } });
    expect(result.reason).toBe(
      `The chain reports that transaction ${short(f.other.txid)} spent the Box outpoint ${OUTPOINT()}, and returned bytes for it that are not that transaction `
      + `(the bytes hash to ${f.move.txid}, not to ${f.other.txid}). That reader is not trusted again; nothing was decided.`);
  });

  test("spent by an unnamed transaction: raced only once the signed transaction is proven absent, never before", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, SPENT_UNNAMED);
    reader.status.set(f.move.txid, { exists: false, confirmed: false });
    const early = await f.step(reader, f.watch(), f.T0 + 30_000);
    expect(kind(early)).toBe("unreadable");
    expect(early.state).toMatchObject({ status: "pending", failure: null, missingSince: f.T0 + 30_000 });
    expect(early.reason).toBe(
      `The Box outpoint ${OUTPOINT()} is spent, the chain does not say by whom, and the signed transaction ${short(f.move.txid)} is not on the chain. `
      + "An unanswered question decides nothing; check again.");
    const late = await f.step(reader, early.state, f.T0 + f.CONFIG.evictionWindowMs);
    expect(kind(late)).toBe("failed");
    expect(late.state).toMatchObject({ status: "raced", steps: 2, failure: { code: "raced", spentBy: null } });
    expect(late.reason).toBe(
      `The Box outpoint ${OUTPOINT()} is spent and the chain does not name the spender. The signed transaction ${f.move.txid} was not found on the chain for 1 min `
      + "after it was broadcast, so the spend is not this wallet's: the Box is no longer where this wallet recorded it. The key that signed is used and will never "
      + "sign again. There is no retry and no reset.");
  });

  test("spent by an unnamed transaction while the signed one is still known: nothing can be said", async () => {
    for (const standing of [{ exists: true, confirmed: false }, { exists: true, confirmed: true, height: 800_000, confirmations: 2 }] as TxStatus[]) {
      const reader = new ScriptedReader();
      reader.spent.set(f.OUTPOINT, SPENT_UNNAMED);
      reader.status.set(f.move.txid, standing);
      const result = await f.step(reader, f.watch());
      expect(kind(result)).toBe("unreadable");
      expect(result.state).toMatchObject({ status: "pending", seenAt: null, failure: null, missingSince: null });
      expect(result.reason).toMatch(
        new RegExp(`^The Box outpoint ${OUTPOINT()} is spent, but the chain does not say by whom, and the signed transaction ${short(f.move.txid)} `
          + "(is known to the chain, not in a block yet|is in a block with 2 of the 3 confirmations needed)\\. The step is not marked seen until the chain says who "
          + "spent the Box; nothing changed\\.$"));
    }
  });

  test("spent by an unnamed transaction that turns out to be the signed one, confirmed: applied, because a block is consensus", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, SPENT_UNNAMED);
    reader.status.set(f.move.txid, { exists: true, confirmed: true, height: 800_000, confirmations: 3 });
    reader.hex.set(f.move.txid, f.move.txHex);
    const result = await f.step(reader, f.watch());
    expect(kind(result)).toBe("applied");
    expect(result.state).toMatchObject({ status: "applied", seenAt: null });
    expect(result.state.located!.vout).toBe(0);
  });
});

describe("evicted: the signed transaction left the mempool without being mined", () => {
  test("declared only once the window has passed, with the outpoint known to be unspent", async () => {
    const reader = new ScriptedReader();
    f.nothing(reader);
    const inside = await f.step(reader, f.watch(), f.T0 + f.CONFIG.evictionWindowMs - 1);
    expect(kind(inside)).toBe("waiting");
    expect(inside.state.missingSince).toBe(f.T0 + f.CONFIG.evictionWindowMs - 1);
    const edge = await f.step(reader, inside.state, f.T0 + f.CONFIG.evictionWindowMs);
    expect(kind(edge)).toBe("failed");
    expect(edge.state).toMatchObject({ status: "evicted", steps: 2, lastStepAt: f.T0 + f.CONFIG.evictionWindowMs, missingSince: f.T0 + f.CONFIG.evictionWindowMs - 1, located: null });
    expect(edge.state.failure).toEqual({ code: "evicted", spentBy: null, reason: edge.reason });
    expect(edge.reason).toBe(
      `The signed transaction ${short(f.move.txid)} was not found on the chain for 1 min after it was broadcast, and the Box outpoint ${OUTPOINT()} is still unspent. `
      + "It left the mempool without being mined. The key that signed is used and will never sign again; nothing is re-signed and this app does not send it again. "
      + "The exported file still holds the same signed bytes.");
    expect(isWatchTerminal(edge.state.status)).toBe(true);
    // far beyond the window, with the first step already: declared at once
    const late = new ScriptedReader();
    f.nothing(late);
    expect((await f.step(late, f.watch(), f.T0 + 86_400_000)).state.status).toBe("evicted");
  });

  test("seen, then gone: the window counts from the broadcast, not from the first missed sighting", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, spentBy(f.move.txid));
    reader.status.set(f.move.txid, { exists: true, confirmed: false });
    const seen = await f.step(reader, f.watch(), f.T0 + 50_000);
    expect(seen.state.status).toBe("seen");
    f.nothing(reader);
    const gone = await f.step(reader, seen.state, f.T0 + 59_000);
    expect(kind(gone)).toBe("waiting");
    expect(gone.state).toMatchObject({ status: "seen", missingSince: f.T0 + 59_000, seenAt: f.T0 + 50_000 });
    expect(gone.reason).toMatch(/^Not seen yet: .* \(59 s since broadcast; the watch gives up 1 min after broadcast\)\.$/);
    const out = await f.step(reader, gone.state, f.T0 + 70_000);
    expect(kind(out)).toBe("failed");
    expect(out.state.status).toBe("evicted");
    expect(out.reason).toMatch(/for 1 min after it was broadcast/);
  });

  test("a sighting that comes back clears the recorded absence; the window itself does not move", async () => {
    const reader = new ScriptedReader();
    f.nothing(reader);
    const missing = await f.step(reader, f.watch(), f.T0 + 10_000);
    expect(missing.state.missingSince).toBe(f.T0 + 10_000);
    reader.status.set(f.move.txid, { exists: true, confirmed: false });
    const back = await f.step(reader, missing.state, f.T0 + 20_000);
    expect(back.state.missingSince).toBeNull();
    expect(back.reason).toMatch(/index lags behind/);
    f.nothing(reader);
    const again = await f.step(reader, back.state, f.T0 + 70_000);
    expect(kind(again)).toBe("failed");
    expect(again.state.status).toBe("evicted");
    expect(again.reason).toMatch(/for 1 min after it was broadcast/);
  });

  test("never declared while the outpoint lookup goes unanswered, however long the transaction is missing", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, new Error("HTTP 500"));
    reader.status.set(f.move.txid, { exists: false, confirmed: false });
    const result = await f.step(reader, f.watch(), f.T0 + 100 * f.CONFIG.evictionWindowMs);
    expect(kind(result)).toBe("unreadable");
    expect(result.state).toMatchObject({ status: "pending", failure: null, missingSince: null });
    expect(result.reason).toBe(
      `The signed transaction ${short(f.move.txid)} was not found, and the Box outpoint ${OUTPOINT()} could not be checked (HTTP 500). `
      + "An eviction or a race is not declared on an unanswered question; nothing changed.");
  });

  test("never declared while the transaction is known to the chain", async () => {
    const reader = new ScriptedReader();
    reader.spent.set(f.OUTPOINT, UNSPENT);
    reader.status.set(f.move.txid, { exists: true, confirmed: false });
    const result = await f.step(reader, f.watch(), f.T0 + 100 * f.CONFIG.evictionWindowMs);
    expect(kind(result)).toBe("waiting");
    expect(result.state).toMatchObject({ status: "pending", failure: null, missingSince: null });
  });
});

describe("malformed: an answer that is not what it claims", () => {
  test("transaction bytes that are not the confirmed transaction", async () => {
    const cases: [string, RegExp][] = [
      ["zz" + f.move.txHex.slice(2), /the answer is not transaction hex/],
      ["", /the answer is not transaction hex/],
      [f.move.txHex.slice(1), /the answer is not transaction hex/],
      [f.move.txHex.toUpperCase(), /the answer is not transaction hex/],
      [f.genesis.txHex, new RegExp(`the bytes hash to ${f.genesis.txid}, not to ${f.move.txid}`)],
      [f.move.txHex + "00", /the bytes are not a (canonical )?transaction/],
      ["02000000", /the bytes (are not a transaction|hash to)/],
    ];
    for (const [hex, pattern] of cases) {
      const reader = new ScriptedReader();
      f.mined(reader, 6);
      reader.hex.set(f.move.txid, hex);
      const result = await f.step(reader, f.watch());
      expect(kind(result)).toBe("failed");
      expect(result.state).toMatchObject({ status: "malformed", confirmations: 6, located: null, failure: { code: "malformed", spentBy: null } });
      expect(result.reason).toMatch(pattern);
      expect(result.reason).toMatch(/That reader is not trusted again; a human must check the chain by hand\. Nothing was applied\.$/);
    }
  });

  test("a spend status that does not say whether, or by whom, the outpoint was spent", async () => {
    const cases: unknown[] = [
      null, "yes", {}, { spent: "true" },
      { spent: true }, { spent: true, spendingTxid: "abc" }, { spent: true, spendingTxid: f.other.txid.toUpperCase() },
      { spent: false }, { spent: false, spendingTxid: f.other.txid },
    ];
    let asked = 0;
    for (const answer of cases) {
      const reader = new ScriptedReader();
      reader.spent.set(f.OUTPOINT, answer as SpentStatus);
      reader.status.set(f.move.txid, { exists: false, confirmed: false });
      const result = await f.step(reader, f.watch());
      expect(result.state).toMatchObject({ status: "malformed", failure: { code: "malformed", spentBy: null } });
      expect(result.reason).toMatch(/^The chain answered the question "who spent the Box outpoint\?" with something that is not an answer \(.+\)\. That reader is not trusted again\. Nothing was decided\.$/);
      asked += reader.calls.length;
    }
    expect(asked).toBe(cases.length); // the transaction's status was never asked for
  });

  test("a transaction status that cannot be true", async () => {
    const cases: unknown[] = [
      null, [], "confirmed", { exists: "yes", confirmed: false }, { exists: true }, { confirmed: false },
      { exists: false, confirmed: true },
      { exists: true, confirmed: true }, { exists: true, confirmed: true, confirmations: 1 }, { exists: true, confirmed: true, height: 5 },
      { exists: true, confirmed: true, height: 5, confirmations: 0 }, { exists: true, confirmed: true, height: 5, confirmations: -1 },
      { exists: true, confirmed: true, height: 5, confirmations: 1.5 }, { exists: true, confirmed: true, height: "5", confirmations: 1 },
      { exists: true, confirmed: true, height: -1, confirmations: 1 }, { exists: true, confirmed: false, confirmations: 1 },
      { exists: true, confirmed: false, height: null },
    ];
    let asked = 0;
    for (const answer of cases) {
      const reader = new ScriptedReader();
      reader.spent.set(f.OUTPOINT, UNSPENT);
      reader.status.set(f.move.txid, answer as TxStatus);
      const result = await f.step(reader, f.watch());
      expect(result.state).toMatchObject({ status: "malformed", failure: { code: "malformed", spentBy: null } });
      expect(result.reason).toMatch(/^The chain answered the question "where does the signed transaction stand\?" with something that is not an answer \(.+\)\. That reader is not trusted again\. Nothing was decided\.$/);
      asked += reader.calls.length;
    }
    expect(asked).toBe(cases.length * 2);
  });

  test("a stored record that was altered fails closed before anything is read", async () => {
    const tampered: [string, (state: WatchState) => void][] = [
      ["not a version-1 watch record", (s) => { (s as unknown as { version: number }).version = 2; }],
      ["unknown watch status", (s) => { (s as unknown as { status: string }).status = "done"; }],
      ["boxId is not 32 bytes of hex", (s) => { s.boxId = "nothex"; }],
      ["the spent outpoint is not valid", (s) => { s.spent.vout = -1; }],
      ["the signed transaction id is not valid", (s) => { s.txid = "ff".repeat(31); }],
      ["a transaction cannot spend its own output", (s) => { s.txid = s.spent.txid; }],
      ["the successor generation is not valid", (s) => { s.successor.gen = "0"; }],
      ["the planned owner key is not valid", (s) => { s.successor.owner = "00".repeat(32); }],
      ["the watch configuration is not valid", (s) => { s.config.minConfirmations = 0; }],
      ["the watch configuration is not valid", (s) => { s.config.evictionWindowMs = -1; }],
      ["the broadcast time is not valid", (s) => { s.broadcastAt = -5; }],
      ["missingSince is not a time or a count", (s) => { (s as unknown as { missingSince: string }).missingSince = "yesterday"; }],
      ["a live watch carries no failure", (s) => { s.failure = { code: "raced", reason: "x", spentBy: null }; }],
      ["only an applied watch locates the successor", (s) => { s.located = { txid: s.txid, vout: 0, satoshis: "1", scriptHex: "00" }; }],
      ["a pending watch has seen nothing", (s) => { s.seenAt = f.T0; }],
      ["the note is not text", (s) => { s.note = null as unknown as string; }],
    ];
    for (const [what, alter] of tampered) {
      const reader = new ScriptedReader();
      f.mined(reader, 6);
      const state = f.watch();
      alter(state);
      const result = await f.step(reader, state);
      expect(result.state).toMatchObject({ status: "malformed", steps: 1, failure: { code: "malformed", spentBy: null } });
      expect(result.reason).toBe(`The stored watch record is not valid (${what}). Nothing was read and nothing was decided.`);
      expect(reader.calls).toEqual([]);
    }
    const nothingRead = new ScriptedReader();
    for (const broken of [null, "pending", []]) {
      const result = await f.step(nothingRead, broken as unknown as WatchState);
      expect(result.state).toMatchObject({ status: "malformed", version: 1, failure: { code: "malformed", spentBy: null } });
      expect(result.reason).toMatch(/The stored watch record is not valid \(not a version-1 watch record\)/);
    }
    expect(nothingRead.calls).toEqual([]);
  });
});

describe("wrong-successor: the confirmed transaction does not carry the planned successor", () => {
  async function confirmedWith(outputs: Output[], over: Partial<WatchStart> = {}): Promise<{ result: WatchStep; reader: ScriptedReader; txid: string }> {
    const tx = f.spending({ txid: f.genesis.txid, vout: 0 }, outputs);
    const reader = new ScriptedReader();
    reader.hex.set(tx.txid, tx.txHex);
    reader.status.set(tx.txid, { exists: true, confirmed: true, height: 800_000, confirmations: 5 });
    reader.spent.set(f.OUTPOINT, spentBy(tx.txid));
    return { result: await f.step(reader, f.watch({ txid: tx.txid, ...over })), reader, txid: tx.txid };
  }
  async function failed(result: WatchStep, pattern: RegExp): Promise<void> {
    expect(kind(result)).toBe("failed");
    expect(result.state).toMatchObject({ status: "wrong-successor", confirmations: 5, confirmedAt: f.T0 + 1_000, located: null, failure: { code: "wrong-successor", spentBy: null } });
    expect(result.reason).toMatch(pattern);
    expect(result.reason).toMatch(/nothing was applied\.$/i);
    expect(isWatchTerminal(result.state.status)).toBe(true);
  }
  const none = (txid: string) => new RegExp(
    `^The confirmed transaction ${short(txid)} has no output that is this Box's successor: none is an official Box of the pinned collection with this Box's id\\. `
    + "The Box did not arrive where the signed move said it would\\. Nothing is re-signed and nothing is retried; nothing was applied\\.$");

  test("no output of the confirmed transaction is this Box", async () => {
    let run = await confirmedWith([f.plain(1000)]);
    await failed(run.result, none(run.txid));
    // another Box of the collection, and a Box-shaped output whose code was altered: neither is this Box's successor
    run = await confirmedWith([f.boxOutput(1, f.boxScript(f.OTHER_BOX, f.state(0n, f.ownerC.keyId)))]);
    await failed(run.result, none(run.txid));
    const altered = new Uint8Array(f.boxScript(f.BOX, f.state(1n, f.ownerB.keyId)));
    altered[1000]! ^= 0x01;
    run = await confirmedWith([f.boxOutput(1000, altered)]);
    await failed(run.result, none(run.txid));
    // the failure record names the signed transaction, so a human can look it up by hand
    expect(run.result.state.failure!.reason).toBe(run.result.reason);
    expect(run.result.state.txid).toBe(run.txid);
  });

  test("the Box, but not as planned: another generation, another owner, or no satoshis", async () => {
    let run = await confirmedWith([f.successorOutput(2n, f.ownerB.keyId)]);
    await failed(run.result, new RegExp(`^Output 0 of the confirmed transaction ${short(run.txid)} carries Box ${short(f.BOX)}, but not as planned: generation 2 at owner ${short(f.ownerB.keyId)}, where generation 1 at owner ${short(f.ownerB.keyId)} was signed\\. Nothing was applied\\.$`));
    run = await confirmedWith([f.successorOutput(1n, f.ownerC.keyId)]);
    await failed(run.result, new RegExp(`but not as planned: generation 1 at owner ${short(f.ownerC.keyId)}, where generation 1 at owner ${short(f.ownerB.keyId)} was signed\\.`));
    run = await confirmedWith([f.successorOutput(1n, f.ownerB.keyId)], { successor: { gen: "7", owner: f.ownerB.keyId } });
    await failed(run.result, /where generation 7 at owner/);
    run = await confirmedWith([f.successorOutput(1n, f.ownerB.keyId, 0)]);
    await failed(run.result, new RegExp(`^Output 0 of the confirmed transaction ${short(run.txid)} carries Box ${short(f.BOX)} with no satoshis\\. A Box holds at least 1 sat; nothing was applied\\.$`));
  });

  test("two outputs carry the same Box: which one is the successor cannot be decided", async () => {
    const run = await confirmedWith([f.plain(3), f.successorOutput(1n, f.ownerB.keyId), f.successorOutput(1n, f.ownerC.keyId, 1)]);
    await failed(run.result, new RegExp(`^The confirmed transaction ${short(run.txid)} carries 2 outputs that are Box ${short(f.BOX)} \\(outputs 1, 2\\)\\. Which one is the successor cannot be decided, so nothing was applied\\.$`));
  });
});

describe("locating the successor: by what it is, not by where it is", () => {
  test("a Box output that is not output 0 is still the successor", async () => {
    const tx = f.spending({ txid: f.genesis.txid, vout: 0 }, [f.plain(5), f.plain(6), f.successorOutput(1n, f.ownerB.keyId)]);
    const reader = new ScriptedReader();
    reader.hex.set(tx.txid, tx.txHex);
    reader.status.set(tx.txid, { exists: true, confirmed: true, height: 800_000, confirmations: 5 });
    reader.spent.set(f.OUTPOINT, spentBy(tx.txid));
    const result = await f.step(reader, f.watch({ txid: tx.txid }));
    expect(kind(result)).toBe("applied");
    expect(result.state.located).toEqual({ txid: tx.txid, vout: 2, satoshis: "1000", scriptHex: f.successorScriptHex });
    expect(result.reason).toBe(`Applied: Box ${short(f.BOX)} is at ${short(tx.txid)}:2, 1000 sats, generation 1, owner ${short(f.ownerB.keyId)}, in block 800000 with 5 confirmations.`);
  });

  test("another Box of the same collection in the same transaction is not a rival: the Box's id tells them apart", async () => {
    const otherOutput = f.boxOutput(1, f.boxScript(f.OTHER_BOX, f.state(0n, f.ownerC.keyId)));
    expect(parseBoxScript(otherOutput.script, f.template).identity.boxId).toBe(f.OTHER_BOX);
    for (const [outputs, vout] of [
      [[f.successorOutput(1n, f.ownerB.keyId), otherOutput], 0],
      [[otherOutput, f.successorOutput(1n, f.ownerB.keyId)], 1],
    ] as const) {
      const tx = f.spending({ txid: f.genesis.txid, vout: 0 }, [...outputs]);
      const reader = new ScriptedReader();
      reader.hex.set(tx.txid, tx.txHex);
      reader.status.set(tx.txid, { exists: true, confirmed: true, height: 800_000, confirmations: 5 });
      reader.spent.set(f.OUTPOINT, spentBy(tx.txid));
      const result = await f.step(reader, f.watch({ txid: tx.txid }));
      expect(kind(result)).toBe("applied");
      expect(result.state.located).toMatchObject({ txid: tx.txid, vout, satoshis: "1000" });
    }
  });
});
