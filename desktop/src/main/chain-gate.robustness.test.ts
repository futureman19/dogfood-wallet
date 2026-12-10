import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fromHex, toHex } from "../../../src/boxsv/core/bytes";
import { executeGenesis } from "../../../src/boxsv/core/build";
import { DEFAULT_MIN_CONFIRMATIONS } from "../../../src/boxsv/core/chain";
import { feeUtxo } from "../../../src/boxsv/core/test-support/chain";
import { artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../../src/boxsv/core/test-support/fixtures";
import { inBlock, UNSPENT } from "../../../src/boxsv/core/test-support/scripted-reader";
import { parseBoxScript, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";
import { checkBeforeSign, type GateCheck, type GateExpectation, type GateReader, type GateRecord, type GateVerdict } from "./chain-gate";

// Offline scripted answers only: no socket, signing or broadcast. The one Box and its owner are
// deterministic disposable fixtures. Every call is bounded by the same two-second race.

type Call = "fetchTxHex" | "txStatus" | "outpointSpent";
type Mode = "value" | "reject" | "throw";
interface Hostile { label: string; value?: unknown; mode: Mode }
const TEMPLATE: BoxTemplate = loadPinnedTemplate();
const owner = testKey("desktop-gate-robustness-owner");
const BOX_ID = fixtureHash("desktop-gate-robustness-box");

let txid = "";
let txHex = "";
let record: GateRecord;
let expected: GateExpectation;

beforeAll(async () => {
  const mint = await executeGenesis({
    request: { action: "deposit", boxId: BOX_ID, ownerKeyId: owner.keyId, satoshis: 1000n },
    template: TEMPLATE,
    policy: { network: 0 },
    parent: null,
    funding: {
      quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n },
      input: feeUtxo(20_000, 1960).input,
      key: feeUtxo(20_000, 1960).key,
    },
  });
  txid = mint.txid;
  txHex = mint.txHex;
  const output = (await import("@bsv/sdk")).Transaction.fromHex(txHex).outputs[0]!;
  const scriptHex = toHex(Uint8Array.from(output.lockingScript.toBinary()));
  const state: BoxState = parseBoxScript(fromHex(scriptHex), TEMPLATE).state;
  record = { outpoint: { txid, vout: 0, satoshis: "1000" }, scriptHex };
  expected = { ownerKeyId: state.owner, generation: state.gen };
});

afterAll(() => owner.destroy());

const wrongTypes: Record<Call, unknown> = {
  fetchTxHex: { txHex: 42 },
  txStatus: { exists: "true", confirmed: "true", height: "800000", confirmations: "6" },
  outpointSpent: { spent: "false", spendingTxid: 42 },
};
const checkOf: Record<Call, GateCheck> = {
  fetchTxHex: "outpoint-known",
  txStatus: "confirmations",
  outpointSpent: "unspent",
};

function commonAnswers(call: Call): Hostile[] {
  return [
    { label: "undefined", value: undefined, mode: "value" },
    { label: "null", value: null, mode: "value" },
    { label: "number", value: 42, mode: "value" },
    { label: "string", value: "hostile answer", mode: "value" },
    { label: "empty object", value: {}, mode: "value" },
    { label: "right keys with wrong types", value: wrongTypes[call], mode: "value" },
    { label: "rejected promise", value: new Error("scripted rejection"), mode: "reject" },
    { label: "thrown string", value: "scripted thrown string", mode: "throw" },
    { label: "thrown null", value: null, mode: "throw" },
  ];
}

async function runHostile(call: Call, hostile: Hostile): Promise<void> {
  const calls: Call[] = [];
  let broadcasts = 0;
  const healthy = {
    fetchTxHex: async () => txHex,
    txStatus: async () => inBlock(DEFAULT_MIN_CONFIRMATIONS),
    outpointSpent: async () => UNSPENT,
  };
  const scripted = async (name: Call): Promise<unknown> => {
    calls.push(name);
    if (name !== call) return healthy[name]();
    switch (hostile.mode) {
      case "value": return hostile.value;
      case "reject": return Promise.reject(hostile.value);
      case "throw": throw hostile.value;
    }
  };
  const reader = {
    fetchTxHex: async () => scripted("fetchTxHex"),
    txStatus: async () => scripted("txStatus"),
    outpointSpent: async () => scripted("outpointSpent"),
    broadcast: async () => { broadcasts++; return { txid: "broadcast must not run" }; },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), 2_000);
  });
  const outcome = await Promise.race([
    checkBeforeSign(reader as unknown as GateReader, record, expected, TEMPLATE).then(
      (verdict) => ({ kind: "returned" as const, verdict }),
      (error: unknown) => ({ kind: "thrown" as const, error }),
    ),
    timeout,
  ]);
  if (timer !== undefined) clearTimeout(timer);
  expect(broadcasts).toBe(0);
  if (outcome === "timeout") throw new Error(`${call}: ${hostile.label}: no verdict within two seconds`);
  if (outcome.kind === "thrown") throw new Error(`${call}: ${hostile.label}: the gate threw`);
  const verdict: GateVerdict = outcome.verdict;
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.refusal.check).toBe(checkOf[call]);
  const index = call === "fetchTxHex" ? 0 : call === "txStatus" ? 1 : 2;
  expect(calls).toEqual((["fetchTxHex", "txStatus", "outpointSpent"] as Call[]).slice(0, index + 1));
}

describe("chain gate robustness: hostile scripted answers", () => {
  test("the deterministic clean fixture passes without broadcast", async () => {
    let broadcasts = 0;
    const reader = {
      fetchTxHex: async () => txHex,
      txStatus: async () => inBlock(DEFAULT_MIN_CONFIRMATIONS),
      outpointSpent: async () => UNSPENT,
      broadcast: async () => { broadcasts++; return { txid: "broadcast must not run" }; },
    };
    expect(await checkBeforeSign(reader, record, expected, TEMPLATE)).toEqual({
      ok: true, confirmations: DEFAULT_MIN_CONFIRMATIONS,
    });
    expect(broadcasts).toBe(0);
  });

  for (const call of ["fetchTxHex", "txStatus", "outpointSpent"] as const) {
    test(`${call}: every generic hostile answer is a named refusal without throwing`, async () => {
      for (const answer of commonAnswers(call)) await runHostile(call, answer);
    }, 15_000);
  }

  test("confirmed with zero confirmations or a negative height is refused", async () => {
    for (const value of [
      { exists: true, confirmed: true, height: 800_000, confirmations: 0 },
      { exists: true, confirmed: true, height: -1, confirmations: DEFAULT_MIN_CONFIRMATIONS },
    ]) {
      await runHostile("txStatus", { label: "internally inconsistent confirmed status", value, mode: "value" });
    }
  });

  test("an unspent answer that names a spender is refused", async () => {
    await runHostile("outpointSpent", {
      label: "spent false with a spending txid",
      value: { spent: false, spendingTxid: fixtureHash("desktop-gate-robustness-spender") },
      mode: "value",
    });
  });
});
