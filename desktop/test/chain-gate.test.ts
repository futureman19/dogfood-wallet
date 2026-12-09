import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LockingScript, Transaction, UnlockingScript } from "@bsv/sdk";
import { fromHex, toHex } from "../../src/boxsv/core/bytes";
import { executeGenesis } from "../../src/boxsv/core/build";
import { ChainError, DEFAULT_MIN_CONFIRMATIONS, type ChainReader, type TxStatus } from "../../src/boxsv/core/chain";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { ABSENT, MEMPOOL, SPENT_UNNAMED, UNSPENT, ScriptedReader, Unreadable, inBlock, spentBy } from "../../src/boxsv/core/test-support/scripted-reader";
import { artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { parseBoxScript, successorScript, successorState, type BoxState, type BoxTemplate } from "../../src/boxsv/core/state";
import {
  checkBeforeSign, type GateCheck, type GateExpectation, type GateOptions, type GateReader, type GateRecord, type GateRefusal, type GateVerdict,
} from "../src/main/chain-gate";

// The chain gate before signing (desktop/src/main/chain-gate.ts), under plain Bun, with a SCRIPTED
// reader: nothing here opens a socket, nothing is signed, nothing is broadcast, no blockchain API is
// called and no directory is written. The Boxes are built by the core (executeGenesis) with
// disposable deterministic keys. No key in this file is ever funded.
//
// Three real Box transactions are the chain:
//   GENESIS_A  Box A at generation 0, owner A, at output 0        (a deposit built by the core)
//   SEALED_A   Box A one move on: generation 1, owner C, output 1 (the core's own successor script)
//   GENESIS_B  another Box, generation 0, owner B, at output 0

const ARTIFACT = artifactText();
const TEMPLATE: BoxTemplate = loadPinnedTemplate();
const MIN = DEFAULT_MIN_CONFIRMATIONS;
const BOX_A = fixtureHash("desktop-gate-box-a");
const BOX_B = fixtureHash("desktop-gate-box-b");
const ZERO32 = "00".repeat(32);

/** Disposable deterministic test keys. NEVER FUND. */
const ownerA = testKey("desktop-gate-owner-a");
const ownerB = testKey("desktop-gate-owner-b");
const ownerC = testKey("desktop-gate-owner-c");

/** A Box output as the chain holds it. */
interface Held {
  txid: string;
  txHex: string;
  vout: number;
  scriptHex: string;
  satoshis: bigint;
  outputs: number;
}

let GENESIS_A: Held;
let SEALED_A: Held;
let GENESIS_B: Held;
let genesisReceiptTxid = "";

function held(txHex: string, vout: number): Held {
  const tx = Transaction.fromHex(txHex);
  const output = tx.outputs[vout]!;
  return {
    txid: tx.id("hex"), txHex, vout,
    scriptHex: toHex(Uint8Array.from(output.lockingScript.toBinary())),
    satoshis: BigInt(output.satoshis ?? 0),
    outputs: tx.outputs.length,
  };
}

beforeAll(async () => {
  const mint = async (boxId: string, ownerKeyId: string, n: number) => {
    const funding = feeUtxo(20_000, n);
    return executeGenesis({
      request: { action: "deposit", boxId, ownerKeyId, satoshis: 1000n }, template: TEMPLATE, policy: { network: 0 }, parent: null,
      funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
    });
  };
  const a = await mint(BOX_A, ownerA.keyId, 960);
  genesisReceiptTxid = a.txid;
  GENESIS_A = held(a.txHex, 0);
  GENESIS_B = held((await mint(BOX_B, ownerB.keyId, 961)).txHex, 0);
  // Box A after one owner move (seal): the successor state and script the core itself would build
  const spent = parseBoxScript(fromHex(GENESIS_A.scriptHex), TEMPLATE).state;
  const next = successorState(spent, "seal", { target: ownerC.keyId, manifest: fixtureHash("desktop-gate-manifest") });
  const script = successorScript(GENESIS_A.scriptHex, TEMPLATE, next);
  const tx = new Transaction(0x02000000);
  tx.addInput({ sourceTXID: GENESIS_A.txid, sourceOutputIndex: 0, unlockingScript: new UnlockingScript([]) });
  tx.addOutput({ satoshis: 1, lockingScript: LockingScript.fromBinary([0x6a]), change: false });
  tx.addOutput({ satoshis: 1000, lockingScript: LockingScript.fromBinary(Array.from(script)), change: false });
  SEALED_A = held(tx.toHex(), 1);
});

afterAll(() => {
  for (const key of [ownerA, ownerB, ownerC]) key.destroy();
});

// ---- scripting the chain ----------------------------------------------------------------------------

const readers: ScriptedReader[] = [];

/** A chain that shows `box` as a clean Box: its transaction known, in a block, its output unspent. */
function chainOf(box: Held, confirmations: number = MIN): ScriptedReader {
  const reader = new ScriptedReader();
  reader.hex.set(box.txid, box.txHex);
  reader.status.set(box.txid, inBlock(confirmations));
  reader.spent.set(`${box.txid}:${box.vout}`, UNSPENT);
  readers.push(reader);
  return reader;
}

/** Replaces one scripted answer with anything at all (an answer that is not an answer included). */
function answerWith(reader: ScriptedReader, kind: "hex" | "status" | "spent", key: string, value: unknown): void {
  (reader[kind] as unknown as Map<string, unknown>).set(key, value);
}

// ---- what the wallet recorded and expects ------------------------------------------------------------

/** The stored record of a Box: its outpoint (with its satoshis) and its script. */
const recordOf = (box: Held): GateRecord => ({ outpoint: { txid: box.txid, vout: box.vout, satoshis: box.satoshis.toString() }, scriptHex: box.scriptHex });

/** What the wallet expects the chain to show for that Box: read from the script, as the record holds it. */
function expectationOf(box: Held): GateExpectation {
  const state: BoxState = parseBoxScript(fromHex(box.scriptHex), TEMPLATE).state;
  return { ownerKeyId: state.owner, generation: state.gen };
}

// ---- running the gate ---------------------------------------------------------------------------------

const messages: string[] = [];

async function run(reader: unknown, record: unknown, expected: unknown, template: unknown = TEMPLATE, options?: unknown): Promise<GateVerdict> {
  return checkBeforeSign(
    reader as GateReader, record as GateRecord, expected as GateExpectation, template as BoxTemplate, options as GateOptions,
  );
}

/** Runs the gate, and requires the `check` refusal: it must not throw and it must not pass. */
async function refused(check: GateCheck, attempt: () => Promise<GateVerdict>, pattern: RegExp = /nothing is signed/): Promise<GateRefusal> {
  const verdict = await attempt();
  if (verdict.ok) throw new Error(`expected the "${check}" refusal, and the gate passed`);
  messages.push(verdict.refusal.message);
  expect(verdict.refusal.check).toBe(check);
  expect(verdict.refusal.message).toMatch(pattern);
  return verdict.refusal;
}

const RACER = fixtureHash("desktop-gate-racer");
const UNKNOWN = "cd".repeat(32);

describe("the chain gate before signing, over a scripted reader (offline)", () => {
  test("the fixtures are what the core reports: a real genesis transaction whose bytes hash to its id", () => {
    expect(GENESIS_A.txid).toBe(genesisReceiptTxid);
    expect(GENESIS_A).toMatchObject({ vout: 0, satoshis: 1000n });
    expect(SEALED_A).toMatchObject({ vout: 1, satoshis: 1000n });
    expect(SEALED_A.txid).not.toBe(GENESIS_A.txid);
    expect(parseBoxScript(fromHex(GENESIS_A.scriptHex), TEMPLATE).state).toMatchObject({ owner: ownerA.keyId, gen: 0n });
    expect(parseBoxScript(fromHex(SEALED_A.scriptHex), TEMPLATE).identity.boxId).toBe(BOX_A);
    expect(parseBoxScript(fromHex(SEALED_A.scriptHex), TEMPLATE).state).toMatchObject({ owner: ownerC.keyId, gen: 1n });
    expect(MIN).toBe(6);
  });

  test("a clean Box at 6 confirmations passes: the verdict carries the confirmations, and exactly three questions were asked, in order", async () => {
    const reader = chainOf(GENESIS_A, 6);
    const verdict = await run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A));
    expect(verdict).toEqual({ ok: true, confirmations: 6 });
    expect(reader.calls).toEqual([`hex ${GENESIS_A.txid}`, `status ${GENESIS_A.txid}`, `spent ${GENESIS_A.txid}:0`]);
    // more confirmations are still a pass, and the number reported is the number the chain gave
    for (const n of [7, 100, 800_000]) {
      reader.status.set(GENESIS_A.txid, inBlock(n));
      expect(await run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A))).toEqual({ ok: true, confirmations: n });
    }
  });

  test("a Box that is not at output 0 is checked at the output the record names", async () => {
    const reader = chainOf(SEALED_A);
    expect(await run(reader, recordOf(SEALED_A), expectationOf(SEALED_A))).toEqual({ ok: true, confirmations: MIN });
    expect(reader.calls).toEqual([`hex ${SEALED_A.txid}`, `status ${SEALED_A.txid}`, `spent ${SEALED_A.txid}:1`]);
  });

  test("a pass is good for the reads it was made of: nothing is cached, so the same record is refused as soon as the chain changes", async () => {
    const reader = chainOf(GENESIS_A);
    expect((await run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A))).ok).toBe(true);
    reader.spent.set(`${GENESIS_A.txid}:0`, spentBy(RACER));
    await refused("unspent", () => run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A)), /already moved/);
  });

  test("the default requirement is DEFAULT_MIN_CONFIRMATIONS: one confirmation short is refused, and the spent question is never reached", async () => {
    const reader = chainOf(GENESIS_A, MIN - 1);
    const refusal = await refused("confirmations", () => run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A)), new RegExp(`has ${MIN - 1} confirmations, and ${MIN} are needed`));
    expect(refusal.message).toBe(`The transaction that holds the Box (${GENESIS_A.txid.slice(0, 8)}…${GENESIS_A.txid.slice(-4)}) has ${MIN - 1} confirmations, and ${MIN} are needed: nothing is signed until then.`);
    expect(reader.calls).toEqual([`hex ${GENESIS_A.txid}`, `status ${GENESIS_A.txid}`]);
  });

  test("not in a block yet: in the mempool, or not shown at all, is 0 confirmations and is refused", async () => {
    for (const status of [MEMPOOL, ABSENT, { exists: true, confirmed: false }]) {
      const reader = chainOf(GENESIS_A);
      reader.status.set(GENESIS_A.txid, status);
      await refused("confirmations", () => run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A)), /is not in a block yet/);
    }
  });

  test("the confirmation requirement is an option: a higher one holds the Box back, the default is the protocol's, and one that cannot be read never passes", async () => {
    const record = recordOf(GENESIS_A);
    const expected = expectationOf(GENESIS_A);
    const ten = chainOf(GENESIS_A, 6);
    await refused("confirmations", () => run(ten, record, expected, TEMPLATE, { minConfirmations: 10 }), /and 10 are needed/);
    ten.status.set(GENESIS_A.txid, inBlock(10));
    expect(await run(ten, record, expected, TEMPLATE, { minConfirmations: 10 })).toEqual({ ok: true, confirmations: 10 });
    const one = chainOf(GENESIS_A, 1);
    expect(await run(one, record, expected, TEMPLATE, { minConfirmations: 1 })).toEqual({ ok: true, confirmations: 1 });
    // `{}` and an absent option mean the default; anything else is not a number of confirmations
    const five = chainOf(GENESIS_A, 5);
    for (const options of [{}, undefined, null, { minConfirmations: undefined }]) {
      await refused("confirmations", () => run(five, record, expected, TEMPLATE, options), new RegExp(`and ${MIN} are needed`));
    }
    for (const bad of [0, -1, 1.5, NaN, Infinity, "6", null, true]) {
      const reader = chainOf(GENESIS_A, MIN);
      await refused("confirmations", () => run(reader, record, expected, TEMPLATE, { minConfirmations: bad }), /could not say how many confirmations/);
    }
  });
});

describe("each of the seven checks refuses on its own condition, and refuses immediately", () => {
  const asked = (box: Held, upTo: number): string[] => [
    `hex ${box.txid}`, `status ${box.txid}`, `spent ${box.txid}:${box.vout}`,
  ].slice(0, upTo);

  test("no reader: nothing is asked at all", async () => {
    const spy = chainOf(GENESIS_A);
    const record = recordOf(GENESIS_A);
    const expected = expectationOf(GENESIS_A);
    const none = [undefined, null, 42, "reader", {}, { fetchTxHex: spy.fetchTxHex }, { txStatus: spy.txStatus }, { outpointSpent: spy.outpointSpent },
      { fetchTxHex: spy.fetchTxHex, txStatus: spy.txStatus }, { fetchTxHex: spy.fetchTxHex, outpointSpent: spy.outpointSpent }, { txStatus: spy.txStatus, outpointSpent: spy.outpointSpent },
      { fetchTxHex: "not a function", txStatus: spy.txStatus, outpointSpent: spy.outpointSpent }];
    for (const reader of none) {
      const refusal = await refused("reader", () => run(reader, record, expected), /no chain reader/);
      expect(refusal.message).toBe("This run has no chain reader, so the Box cannot be checked against the chain and nothing is signed.");
    }
    expect(spy.calls).toEqual([]);
  });

  test("1. outpoint-known: the parent transaction is unknown to the chain, and the spent answer is never asked for or believed", async () => {
    // The reader answers { spent: false } for ANY outpoint (a 404 read as "nobody spent that", as src/boxsv/woc.ts does),
    // and the status is confirmed: only the missing parent transaction keeps this from passing.
    const wocLike: GateReader = {
      fetchTxHex: async (txid) => { throw new ChainError("READ", `HTTP 404: the transaction is not known to the node (GET /tx/${txid}/hex on test).`); },
      txStatus: async () => inBlock(MIN),
      outpointSpent: async () => ({ spent: false, spendingTxid: null }),
    };
    await refused("outpoint-known", () => run(wocLike, recordOf(GENESIS_A), expectationOf(GENESIS_A)), /not known to the node/);
    // the scripted reader: no transaction scripted, the output scripted unspent
    const reader = new ScriptedReader();
    readers.push(reader);
    reader.status.set(GENESIS_A.txid, inBlock(MIN));
    reader.spent.set(`${GENESIS_A.txid}:0`, UNSPENT);
    await refused("outpoint-known", () => run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A)), /not known to the chain/);
    expect(reader.calls).toEqual(asked(GENESIS_A, 1));
  });

  test("2. outpoint-known: the record names an output index the transaction does not have, while the chain calls that outpoint unspent", async () => {
    const missing = GENESIS_A.outputs + 5;
    const reader = new ScriptedReader();
    readers.push(reader);
    reader.hex.set(GENESIS_A.txid, GENESIS_A.txHex);
    reader.status.set(GENESIS_A.txid, inBlock(MIN));
    reader.spent.set(`${GENESIS_A.txid}:${missing}`, UNSPENT);
    const record: GateRecord = { outpoint: { txid: GENESIS_A.txid, vout: missing, satoshis: "1000" }, scriptHex: GENESIS_A.scriptHex };
    await refused("outpoint-known", () => run(reader, record, expectationOf(GENESIS_A)), new RegExp(`has no output ${missing}`));
    expect(reader.calls).toEqual(asked(GENESIS_A, 1));
  });

  test("3. confirmations: 5 confirmations refuse before the record's script is looked at", async () => {
    const reader = chainOf(GENESIS_A, 5);
    await refused("confirmations", () => run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A)), /5 confirmations/);
    expect(reader.calls).toEqual(asked(GENESIS_A, 2));
  });

  test("4. output-matches: the output's script is not the recorded one", async () => {
    // the chain holds another Box at that output
    const other = chainOf(GENESIS_B);
    const stale: GateRecord = { outpoint: { txid: GENESIS_B.txid, vout: 0, satoshis: "1000" }, scriptHex: GENESIS_A.scriptHex };
    await refused("output-matches", () => run(other, stale, { ownerKeyId: ownerB.keyId, generation: 0n }), /does not carry the Box script this wallet recorded/);
    expect(other.calls).toEqual(asked(GENESIS_B, 2));
    // the record is one move behind: the chain holds Box A sealed, the record still has its genesis script
    const sealed = chainOf(SEALED_A);
    const behind: GateRecord = { outpoint: { txid: SEALED_A.txid, vout: 1, satoshis: "1000" }, scriptHex: GENESIS_A.scriptHex };
    await refused("output-matches", () => run(sealed, behind, expectationOf(SEALED_A)), /does not carry the Box script this wallet recorded/);
    expect(sealed.calls).toEqual(asked(SEALED_A, 2));
  });

  test("5. unspent: the output is spent, so the Box already moved", async () => {
    const reader = chainOf(GENESIS_A);
    reader.spent.set(`${GENESIS_A.txid}:0`, spentBy(RACER));
    const refusal = await refused("unspent", () => run(reader, recordOf(GENESIS_A), expectationOf(GENESIS_A)), new RegExp(`spent by transaction ${RACER}`));
    expect(refusal.message).toBe(`The Box has already moved (its output was spent by transaction ${RACER}), so nothing is signed: locate the Box again.`);
    expect(reader.calls).toEqual(asked(GENESIS_A, 3));
  });

  test("6. owner: the output belongs to another key than the one about to sign", async () => {
    const reader = chainOf(GENESIS_A);
    const expected: GateExpectation = { ownerKeyId: ownerC.keyId, generation: 0n };
    await refused("owner", () => run(reader, recordOf(GENESIS_A), expected), /not to the key .* this wallet was about to sign with/);
    expect(reader.calls).toEqual(asked(GENESIS_A, 3));
    // a record one move behind names the key the Box left
    const sealed = chainOf(SEALED_A);
    const behind: GateExpectation = { ...expectationOf(SEALED_A), ownerKeyId: ownerA.keyId };
    await refused("owner", () => run(sealed, recordOf(SEALED_A), behind), /nothing is signed/);
    expect(sealed.calls).toEqual(asked(SEALED_A, 3));
  });

  test("7. generation: the Box is at another generation than the one recorded", async () => {
    // the chain shows Box A at generation 1; the wallet still believes generation 0
    const reader = chainOf(SEALED_A);
    const behind: GateExpectation = { ...expectationOf(SEALED_A), generation: 0n };
    const refusal = await refused("generation", () => run(reader, recordOf(SEALED_A), behind), /at generation 1, not at generation 0/);
    expect(refusal.message).toBe("The Box is at generation 1, not at generation 0 as this wallet recorded, so nothing is signed: plan the move again.");
    expect(reader.calls).toEqual(asked(SEALED_A, 3));
    // and the other way round: at generation 0 on the chain, generation 1 recorded
    const genesis = chainOf(GENESIS_A);
    await refused("generation", () => run(genesis, recordOf(GENESIS_A), { ...expectationOf(GENESIS_A), generation: "1" }), /at generation 0, not at generation 1/);
    expect(genesis.calls).toEqual(asked(GENESIS_A, 3));
  });
});

describe("what the chain answers", () => {
  const failures: [Error | Unreadable, RegExp][] = [
    [new ChainError("READ", "HTTP 500: the node is unavailable"), /HTTP 500: the node is unavailable/],
    [new ChainError("READ", "first line\nsecond line é"), /first line\?second line \?/],
    [new Error("socket hang up"), /socket hang up/],
    [new TypeError("fetch failed"), /fetch failed/],
    // something thrown that is not an Error at all
    [new Unreadable("connection reset by peer"), /connection reset by peer/],
    [new Unreadable(42), /\(42\)/],
    [new Unreadable(undefined), /\(undefined\)/],
    [new Unreadable(null), /\(null\)/],
    [new Unreadable({ code: "ECONNRESET" }), /\[object Object\]/],
    [new Unreadable(Symbol("gone")), /Symbol\(gone\)/],
    [new Error(""), /\(no detail\)/],
  ];

  test("a reader that throws is refused at the step in progress and never passes: a ChainError, a network error, something that is not an Error", async () => {
    const record = recordOf(GENESIS_A);
    const expected = expectationOf(GENESIS_A);
    const steps: ["hex" | "status" | "spent", string, GateCheck][] = [
      ["hex", GENESIS_A.txid, "outpoint-known"],
      ["status", GENESIS_A.txid, "confirmations"],
      ["spent", `${GENESIS_A.txid}:0`, "unspent"],
    ];
    for (const [kind, key, check] of steps) {
      for (const [failure, pattern] of failures) {
        const reader = chainOf(GENESIS_A);
        answerWith(reader, kind, key, failure);
        await refused(check, () => run(reader, record, expected), pattern);
      }
    }
  });

  test("bytes that are not the parent transaction are refused: not hex, not canonical, another transaction, truncated", async () => {
    const record = recordOf(GENESIS_A);
    const expected = expectationOf(GENESIS_A);
    const cases: [unknown, RegExp][] = [
      // not an answer at all, or not hex
      [null, /could not be read from the chain/],
      ["", /not transaction hex/],
      ["zz", /not transaction hex/],
      [GENESIS_A.txHex.toUpperCase(), /not transaction hex/],
      // another transaction's bytes: they do not hash to the record's id
      [GENESIS_B.txHex, /hash to/],
      // not a transaction, or not a canonical one
      ["00", /could not be read from the chain/],
      [GENESIS_A.txHex.slice(0, -2), /could not be read from the chain/],
      [`${GENESIS_A.txHex}00`, /could not be read from the chain/],
    ];
    for (const [hex, pattern] of cases) {
      const reader = chainOf(GENESIS_A);
      answerWith(reader, "hex", GENESIS_A.txid, hex);
      await refused("outpoint-known", () => run(reader, record, expected), pattern);
    }
  });

  test("a status that is not an answer is refused as unreadable, never read as a number of confirmations", async () => {
    const record = recordOf(GENESIS_A);
    const expected = expectationOf(GENESIS_A);
    const malformed: unknown[] = [
      null, 42, "confirmed", {}, { exists: true }, { confirmed: true },
      { exists: true, confirmed: true },
      { exists: true, confirmed: true, confirmations: MIN },
      { exists: true, confirmed: true, height: 800_000 },
      { exists: true, confirmed: true, height: 800_000, confirmations: "6" },
      { exists: true, confirmed: true, height: 800_000, confirmations: 0 },
      { exists: true, confirmed: true, height: 800_000, confirmations: -1 },
      { exists: true, confirmed: true, height: 800_000, confirmations: 1.5 },
      { exists: true, confirmed: true, height: 800_000, confirmations: NaN },
      { exists: true, confirmed: true, height: 800_000, confirmations: 6n },
      { exists: true, confirmed: true, height: "800000", confirmations: MIN },
      { exists: true, confirmed: true, height: -1, confirmations: MIN },
      { exists: false, confirmed: true, height: 800_000, confirmations: MIN },
    ];
    for (const status of malformed) {
      const reader = chainOf(GENESIS_A);
      answerWith(reader, "status", GENESIS_A.txid, status);
      await refused("confirmations", () => run(reader, record, expected), /could not say how many confirmations/);
    }
    // a status that is well-formed but says "not in a block" is 0 confirmations, whatever else it carries
    for (const status of [{ exists: false, confirmed: false, confirmations: MIN }, { exists: true, confirmed: false, height: 800_000 }]) {
      const reader = chainOf(GENESIS_A);
      answerWith(reader, "status", GENESIS_A.txid, status);
      await refused("confirmations", () => run(reader, record, expected), /is not in a block yet/);
    }
    // an answer of `undefined`: a reader that returns nothing at all
    const blank: GateReader = { fetchTxHex: async () => GENESIS_A.txHex, txStatus: async () => undefined as unknown as TxStatus, outpointSpent: async () => UNSPENT };
    await refused("confirmations", () => run(blank, record, expected), /not a transaction status/);
  });

  test("only { spent: false }, with no spender named, is an unspent answer; anything else is refused", async () => {
    const record = recordOf(GENESIS_A);
    const expected = expectationOf(GENESIS_A);
    const notUnspent: [unknown, RegExp][] = [
      // not an answer, or not a clear one
      [null, /did not clearly say/],
      [42, /did not clearly say/],
      ["unspent", /did not clearly say/],
      [{}, /did not clearly say/],
      [{ spent: "false" }, /did not clearly say/],
      [{ spent: 0 }, /did not clearly say/],
      [{ spent: false, spendingTxid: RACER }, /did not clearly say/],
      [{ spent: false, spendingTxid: "not-a-txid" }, /did not clearly say/],
      // spent
      [{ spent: true }, /already moved \(its output is spent\)/],
      [{ spent: true, spendingTxid: null }, /already moved \(its output is spent\)/],
      [SPENT_UNNAMED, /already moved \(its output is spent\)/],
      [{ spent: true, spendingTxid: RACER }, /spent by transaction/],
      [spentBy(RACER), new RegExp(`spent by transaction ${RACER}`)],
    ];
    for (const [spent, pattern] of notUnspent) {
      const reader = chainOf(GENESIS_A);
      answerWith(reader, "spent", `${GENESIS_A.txid}:0`, spent);
      await refused("unspent", () => run(reader, record, expected), pattern);
    }
    // a reader that returns nothing at all for the spent question: unreadable, never unspent
    const blank: GateReader = { fetchTxHex: async () => GENESIS_A.txHex, txStatus: async () => inBlock(MIN), outpointSpent: async () => undefined as never };
    await refused("unspent", () => run(blank, record, expected), /did not clearly say/);
    // the answer itself, in each of the forms a reader may give it
    for (const unspent of [{ spent: false, spendingTxid: null }, { spent: false, spendingTxid: undefined }, { spent: false }]) {
      const reader = chainOf(GENESIS_A);
      answerWith(reader, "spent", `${GENESIS_A.txid}:0`, unspent);
      expect(await run(reader, record, expected)).toEqual({ ok: true, confirmations: MIN });
    }
  });
});

describe("what the wallet recorded", () => {
  test("the record's satoshis are checked when it carries them, and a field that is there but cannot be read is not trusted", async () => {
    const expected = expectationOf(GENESIS_A);
    const without: GateRecord = { outpoint: { txid: GENESIS_A.txid, vout: 0 }, scriptHex: GENESIS_A.scriptHex };
    expect(await run(chainOf(GENESIS_A), without, expected)).toEqual({ ok: true, confirmations: MIN });
    for (const satoshis of ["abc", "01000", "", " 1000", "1000.0", "-1000", "1000 ", "1e3", null, 1000, 1000n]) {
      const record: GateRecord = { outpoint: { txid: GENESIS_A.txid, vout: 0, satoshis: satoshis as unknown as string }, scriptHex: GENESIS_A.scriptHex };
      await refused("output-matches", () => run(chainOf(GENESIS_A), record, expected), /satoshis cannot be read/);
    }
    const wrong: GateRecord = { outpoint: { txid: GENESIS_A.txid, vout: 0, satoshis: "1001" }, scriptHex: GENESIS_A.scriptHex };
    await refused("output-matches", () => run(chainOf(GENESIS_A), wrong, expected), /carries 1000 satoshis, not the 1001 this wallet recorded/);
    // the satoshis are the output's: the change output of the same transaction is not the Box
    expect(GENESIS_A.outputs).toBeGreaterThan(1);
    const change = Transaction.fromHex(GENESIS_A.txHex).outputs[1]!;
    const changeRecord: GateRecord = {
      outpoint: { txid: GENESIS_A.txid, vout: 1, satoshis: BigInt(change.satoshis ?? 0).toString() },
      scriptHex: toHex(Uint8Array.from(change.lockingScript.toBinary())),
    };
    const reader = chainOf(GENESIS_A);
    reader.spent.set(`${GENESIS_A.txid}:1`, UNSPENT);
    await refused("owner", () => run(reader, changeRecord, expected), /owner of the Box's output could not be read/);
    expect(reader.calls).toEqual([`hex ${GENESIS_A.txid}`, `status ${GENESIS_A.txid}`, `spent ${GENESIS_A.txid}:1`]);
  });

  test("a record whose script cannot be read is refused before it is compared, and readable bytes that are not the recorded ones are refused by the comparison", async () => {
    const expected = expectationOf(GENESIS_A);
    // not hex a record can hold: refused before anything is compared
    for (const scriptHex of [undefined, null, 42, "", "abc", "zz", "ABCDEF01", GENESIS_A.scriptHex.toUpperCase()]) {
      const record: GateRecord = { outpoint: { txid: GENESIS_A.txid, vout: 0, satoshis: "1000" }, scriptHex: scriptHex as unknown as string };
      await refused("output-matches", () => run(chainOf(GENESIS_A), record, expected), /script cannot be read/);
    }
    // readable hex that is not the recorded bytes: the comparison refuses it
    for (const scriptHex of ["00", `${GENESIS_A.scriptHex}00`, GENESIS_A.scriptHex.slice(0, -2)]) {
      const record: GateRecord = { outpoint: { txid: GENESIS_A.txid, vout: 0, satoshis: "1000" }, scriptHex };
      await refused("output-matches", () => run(chainOf(GENESIS_A), record, expected), /does not carry the Box script this wallet recorded/);
    }
  });

  test("the expected owner key must be a key ID", async () => {
    const record = recordOf(GENESIS_A);
    for (const ownerKeyId of [undefined, null, 42, "", "no", ownerA.keyId.toUpperCase(), `${ownerA.keyId}00`, ownerA.keyId.slice(0, 62)]) {
      const expected: GateExpectation = { ownerKeyId: ownerKeyId as unknown as string, generation: 0n };
      await refused("owner", () => run(chainOf(GENESIS_A), record, expected), /does not name the key it expects to own the Box/);
    }
    await refused("owner", () => run(chainOf(GENESIS_A), record, { ownerKeyId: ZERO32, generation: 0n }), /belongs to key/);
  });

  test("the expected generation is a non-negative bigint or a decimal string of one", async () => {
    const record = recordOf(GENESIS_A);
    const ownerKeyId = ownerA.keyId;
    for (const generation of [undefined, null, 42, 0, "", "abc", "-1", "01", "1.5", "1 ", " 1", "0x1", "1e0", -1n, 1_000n]) {
      const expected: GateExpectation = { ownerKeyId, generation: generation as unknown as bigint };
      const pattern = generation === 1_000n ? /at generation 0, not at generation 1000/ : /does not record a valid generation/;
      await refused("generation", () => run(chainOf(GENESIS_A), record, expected), pattern);
    }
    // a generation above anything a Box can be at is simply not the one on the chain
    await refused("generation", () => run(chainOf(GENESIS_A), record, { ownerKeyId, generation: "9223372036854775807" }), /not at generation 9223372036854775807/);
    // the accepted forms, for a Box that is there
    for (const generation of [0n, "0"]) {
      expect(await run(chainOf(GENESIS_A), record, { ownerKeyId, generation })).toEqual({ ok: true, confirmations: MIN });
    }
  });

  test("a record, an expectation or a template that cannot be read is the refusal of the check that needed it, and nothing is thrown", async () => {
    const expected = expectationOf(GENESIS_A);
    const scriptHex = GENESIS_A.scriptHex;
    const outpoint = recordOf(GENESIS_A).outpoint;
    const badRecords: [unknown, GateCheck][] = [
      [undefined, "outpoint-known"], [null, "outpoint-known"], [42, "outpoint-known"], ["record", "outpoint-known"],
      [{}, "outpoint-known"], [{ scriptHex }, "outpoint-known"], [{ outpoint: null, scriptHex }, "outpoint-known"], [{ outpoint: "txid:0", scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: "xyz", vout: 0, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: "", vout: 0, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid.toUpperCase(), vout: 0, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: `${GENESIS_A.txid}00`, vout: 0, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { vout: 0, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: -1, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: 1.5, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: "0", satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: null, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: NaN, satoshis: "1000" }, scriptHex }, "outpoint-known"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: 0 }, scriptHex: 42 }, "output-matches"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: 0 }, scriptHex: null }, "output-matches"],
      [{ outpoint: { txid: GENESIS_A.txid, vout: 0 }, scriptHex: "no" }, "output-matches"],
    ];
    for (const [record, check] of badRecords) {
      await refused(check, () => run(chainOf(GENESIS_A), record, expected));
    }
    // an expectation that is not there, or not a key ID: refused where the owner is compared
    for (const notExpected of [undefined, null, 42, "expected", {}, { generation: 0n }]) {
      await refused("owner", () => run(chainOf(GENESIS_A), recordOf(GENESIS_A), notExpected));
    }
    await refused("generation", () => run(chainOf(GENESIS_A), recordOf(GENESIS_A), { ownerKeyId: ownerA.keyId }), /does not record a valid generation/);
    // no template: the owner cannot be read from the script. The gate is called directly, because
    // `run` has a default for the template and an explicit `undefined` must not fall back to it.
    const noTemplates: [unknown, RegExp][] = [
      [undefined, /collection template is missing/], [null, /collection template is missing/], [42, /collection template is missing/], ["template", /collection template is missing/],
      [{}, /collection template is missing/], [{ offsets: null }, /collection template is missing/],
      // an object whose layout is not this script's: the owner cannot be read from it either
      [{ offsets: {} }, /could not be read from the chain's script/],
    ];
    for (const [noTemplate, pattern] of noTemplates) {
      const reader = chainOf(GENESIS_A);
      await refused("owner", () => checkBeforeSign(reader, recordOf(GENESIS_A), expected, noTemplate as unknown as BoxTemplate), pattern);
      expect(reader.calls).toEqual([`hex ${GENESIS_A.txid}`, `status ${GENESIS_A.txid}`, `spent ${GENESIS_A.txid}:0`]);
    }
  });
});

describe("the gate only reads", () => {
  test("it never calls broadcast: not once, in any verdict above, and not on a reader that has no broadcast at all", async () => {
    expect(readers.length).toBeGreaterThan(100);
    for (const reader of readers) {
      expect(reader.broadcasts).toEqual([]);
      expect(reader.calls.includes("broadcast")).toBe(false);
    }
    // a reader with the three reads and nothing else is a reader for the gate
    const threeReadsOnly: GateReader = {
      fetchTxHex: async () => GENESIS_A.txHex,
      txStatus: async () => inBlock(MIN),
      outpointSpent: async () => UNSPENT,
    };
    expect("broadcast" in threeReadsOnly).toBe(false);
    expect(await run(threeReadsOnly, recordOf(GENESIS_A), expectationOf(GENESIS_A))).toEqual({ ok: true, confirmations: MIN });
    // and a broadcast that would record itself is never reached, on a pass and on a refusal
    const touched: string[] = [];
    const guarded: ChainReader = {
      fetchTxHex: async () => GENESIS_A.txHex,
      txStatus: async () => inBlock(MIN),
      outpointSpent: async () => UNSPENT,
      broadcast: async () => { touched.push("broadcast"); throw new Error("the gate called broadcast"); },
    };
    expect((await run(guarded, recordOf(GENESIS_A), expectationOf(GENESIS_A))).ok).toBe(true);
    await refused("owner", () => run(guarded, recordOf(GENESIS_A), { ownerKeyId: ownerC.keyId, generation: 0n }));
    await refused("unspent", () => run({ ...guarded, outpointSpent: async () => spentBy(RACER) }, recordOf(GENESIS_A), expectationOf(GENESIS_A)));
    expect(touched).toEqual([]);
  });

  test("every refusal is one plain sentence for the owner that says nothing is signed", () => {
    expect(messages.length).toBeGreaterThan(150);
    for (const message of messages) {
      expect(message.length).toBeGreaterThan(20);
      expect(message.length).toBeLessThanOrEqual(400);
      expect(message.endsWith(".")).toBe(true);
      expect(message).toMatch(/nothing is signed/);
      // one line, no control characters, and never the core's internal prefix
      expect(/[\u0000-\u001f\u007f]/.test(message)).toBe(false);
      expect(message).not.toMatch(/REJECTED:/);
    }
    // the owner is told what to do next wherever a record is stale
    expect(messages.filter((m) => m.includes("locate the Box again")).length).toBeGreaterThan(10);
    expect(messages.filter((m) => m.includes("plan the move again")).length).toBeGreaterThan(5);
  });
});
