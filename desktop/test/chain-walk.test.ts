import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "@bsv/sdk";
import { executeGenesis, executeOwnerMove } from "../../src/boxsv/core/build";
import { toHex } from "../../src/boxsv/core/bytes";
import { KeyLedger } from "../../src/boxsv/core/ledger";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { ChainWalkError, MAX_WALK_STEPS, walkBoxOutput } from "../src/main/chain-walk";

// The chain walk of the desktop service's wallet mode (desktop/src/main/chain-walk.ts): the owner
// sequence of a Box as the chain shows it, which the service hands the wallet store before a receive
// ID is issued (design/issue42/derived-keys-spec.md, sections 3.6 and 5.3).
//
// The Box transactions here are built by the core from disposable deterministic test keys (NEVER
// FUND). Nothing is broadcast, no blockchain API is called, and every ledger lives in a temporary
// directory. The walk is driven by a source over a map, so that every answer the chain could give,
// including the wrong ones, is put in its place on purpose. No test prints a seed or a private key.

const template = loadPinnedTemplate();
const QUOTE = { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n };
const made: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "boxsv-chain-walk-"));
  made.push(dir);
  return dir;
}

let feeN = 900;
function fund(): { quote: typeof QUOTE; input: { source: Transaction; outputIndex: number }; key: ReturnType<typeof feeUtxo>["key"] } {
  const utxo = feeUtxo(20_000, feeN++);
  return { quote: QUOTE, input: utxo.input, key: utxo.key };
}

const id = (hex: string): string => Transaction.fromHex(hex).id("hex");
const boxOutpoint = (txHex: string): { txid: string; vout: number; satoshis: bigint; scriptHex: string } => {
  const tx = Transaction.fromHex(txHex);
  const output = tx.outputs[0]!;
  return { txid: tx.id("hex"), vout: 0, satoshis: BigInt(output.satoshis ?? 0), scriptHex: toHex(Uint8Array.from(output.lockingScript.toBinary())) };
};

/** One Box on a chain: a genesis owned by its first key, sealed to its second key, then transferred to a third. */
interface Chain {
  boxId: string;
  genesis: string;
  sealed: string;
  transferred: string;
  /** The owner of each output, oldest first. */
  owners: string[];
}

async function chain(label: string): Promise<Chain> {
  const first = testKey(`chain-walk-${label}-first`);
  const second = testKey(`chain-walk-${label}-second`);
  const third = testKey(`chain-walk-${label}-third`);
  try {
    const boxId = fixtureHash(`boxsv-chain-walk-${label}-box`);
    const genesis = await executeGenesis({
      request: { action: "deposit", boxId, ownerKeyId: first.keyId, satoshis: 1000n }, template, policy: { network: 0 }, parent: null, funding: fund(),
    });
    const sealed = await executeOwnerMove({
      request: { action: "seal", box: boxOutpoint(genesis.txHex), targetKeyId: second.keyId, manifestHash: fixtureHash(`boxsv-chain-walk-${label}-manifest`) },
      template, policy: { network: 0 }, parent: Transaction.fromHex(genesis.txHex), funding: fund(), ledger: KeyLedger.open(temp()), intentId: `intent-${label}-1`, owner: first,
    });
    const transferred = await executeOwnerMove({
      request: { action: "transfer", box: boxOutpoint(sealed.receipt.txHex), targetKeyId: third.keyId },
      template, policy: { network: 0 }, parent: Transaction.fromHex(sealed.receipt.txHex), funding: fund(), ledger: KeyLedger.open(temp()), intentId: `intent-${label}-2`, owner: second,
    });
    return { boxId, genesis: genesis.txHex, sealed: sealed.receipt.txHex, transferred: transferred.receipt.txHex, owners: [first.keyId, second.keyId, third.keyId] };
  } finally {
    first.destroy();
    second.destroy();
    third.destroy();
  }
}

/** A chain source over a map: what the map holds, or an error saying it holds nothing (as a reader would). */
function source(holding: Map<string, string>, asked?: string[]): (txid: string) => Promise<string> {
  return async (txid: string): Promise<string> => {
    asked?.push(txid);
    const hex = holding.get(txid);
    if (hex === undefined) throw new Error(`no transaction ${txid}`);
    return hex;
  };
}

async function refusal(run: () => Promise<unknown>): Promise<ChainWalkError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ChainWalkError) return error;
    throw error;
  }
  throw new Error("the walk did not refuse");
}

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("chain-walk: the owner sequence of a Box as the chain shows it", () => {
  let c: Chain;
  /** The chain as it really is: every transaction of the Box under its own id. */
  const whole = (): Map<string, string> => new Map([[id(c.genesis), c.genesis], [id(c.sealed), c.sealed], [id(c.transferred), c.transferred]]);
  const code = async (holding: Map<string, string>, expected: ChainWalkError["code"], txid = id(c.transferred), vout = 0): Promise<ChainWalkError> => {
    const error = await refusal(() => walkBoxOutput(txid, vout, source(holding), template));
    expect(error.code).toBe(expected);
    return error;
  };

  test("the fixtures: three owners, oldest first", async () => {
    c = await chain("main");
    expect(c.owners[0]).not.toBe(c.owners[1]);
    expect(c.owners[1]).not.toBe(c.owners[2]);
  });

  test("walks from the output the Box is at back to its genesis: the owner of every output, oldest first, each transaction asked for once", async () => {
    const asked: string[] = [];
    const walk = await walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template);
    expect(walk.boxId).toBe(c.boxId);
    expect(walk.owners).toEqual(c.owners);
    expect(walk.outputs.map((output) => [output.txid, output.vout, output.gen, output.owner])).toEqual([
      [id(c.genesis), 0, 0n, c.owners[0]],
      [id(c.sealed), 0, 1n, c.owners[1]],
      [id(c.transferred), 0, 2n, c.owners[2]],
    ]);
    expect(asked).toEqual([id(c.transferred), id(c.sealed), id(c.genesis)]);
  });

  test("from an output in the middle of the history, and from a genesis alone: the part from there back", async () => {
    const middle = await walkBoxOutput(id(c.sealed), 0, source(whole()), template);
    expect(middle.owners).toEqual(c.owners.slice(0, 2));
    expect(middle.outputs.map((output) => output.gen)).toEqual([0n, 1n]);
    const start = await walkBoxOutput(id(c.genesis), 0, source(whole()), template);
    expect(start.owners).toEqual([c.owners[0]]);
    expect(start.outputs.map((output) => output.gen)).toEqual([0n]);
  });

  test("nothing is kept between walks: the next walk asks again", async () => {
    const asked: string[] = [];
    await walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template);
    await walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template);
    expect(asked).toEqual([id(c.transferred), id(c.sealed), id(c.genesis), id(c.transferred), id(c.sealed), id(c.genesis)]);
  });

  test("a transaction the source has no bytes for: the source's own error passes out unchanged", async () => {
    const holding = whole();
    holding.delete(id(c.genesis));
    const asked: string[] = [];
    let caught: unknown;
    try {
      await walkBoxOutput(id(c.transferred), 0, source(holding, asked), template);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ChainWalkError);
    expect((caught as Error).message).toBe(`no transaction ${id(c.genesis)}`);
    expect(asked).toEqual([id(c.transferred), id(c.sealed), id(c.genesis)]);
  });

  test("bytes that are not a transaction: CHAIN", async () => {
    const holding = whole();
    holding.set(id(c.sealed), "not a transaction");
    const error = await code(holding, "CHAIN");
    expect(error.message).toMatch(/^the chain returned bytes that are not a transaction for [0-9a-f]{64}$/);
  });

  test("an output the transaction does not have: CHAIN", async () => {
    const error = await code(whole(), "CHAIN", id(c.transferred), 5);
    expect(error.message).toMatch(/^transaction [0-9a-f]{64} has no output 5$/);
  });

  test("an output that is not a Box script this wallet understands: SCRIPT", async () => {
    const txid = "ab".repeat(32);
    const holding = new Map([[txid, feeUtxo(20_000, feeN++).source.toHex()]]);
    const error = await code(holding, "SCRIPT", txid, 0);
    expect(error.message).toMatch(/^the output [0-9a-f]{64}:0 is not a Box script this wallet understands \(.+\)$/);
  });

  test("a predecessor that is not exactly one generation earlier: MISMATCH, nothing guessed", async () => {
    const holding = whole();
    // the id of the middle transaction, answered with the bytes of the last one
    holding.set(id(c.sealed), c.transferred);
    const error = await code(holding, "MISMATCH");
    expect(error.message).toMatch(/^the output [0-9a-f]{64}:0 is at generation 2 and the output that spends it at 2: they are not one Box transaction apart, so that chain answer is not trusted$/);
  });

  test("another Box in the history: MISMATCH", async () => {
    const other = await chain("other");
    const holding = whole();
    holding.set(id(c.genesis), other.genesis);
    const error = await code(holding, "MISMATCH");
    expect(error.message).toBe(`the output ${id(c.genesis)}:0 the chain shows before the Box's is another Box (${other.boxId}): that chain answer is not trusted`);
  });

  test("a transaction named twice in one walk: LOOP", async () => {
    // the last transaction, with its first input naming itself
    const looping = Transaction.fromHex(c.transferred);
    looping.inputs[0]!.sourceTXID = id(c.transferred);
    const holding = whole();
    holding.set(id(c.transferred), looping.toHex());
    const error = await code(holding, "LOOP");
    expect(error.message).toBe(`transaction ${id(c.transferred)} is named twice in one walk: that chain answer is not trusted`);
  });

  test("a Box transaction that names no transaction before it: CHAIN", async () => {
    const loose = Transaction.fromHex(c.sealed);
    loose.inputs = [];
    const holding = whole();
    holding.set(id(c.sealed), loose.toHex());
    const error = await code(holding, "CHAIN");
    expect(error.message).toBe(`transaction ${id(c.sealed)} is at generation 1 and names no transaction before it: the Box's history is not complete on the chain`);
  });

  test("the arguments are checked before anything is asked: CHAIN", async () => {
    const asked: string[] = [];
    const error = await refusal(() => walkBoxOutput("not a transaction id", 0, source(whole(), asked), template));
    expect(error.code).toBe("CHAIN");
    expect(error.message).toBe("the output's transaction id must be 64 lowercase hex characters");
    const negative = await refusal(() => walkBoxOutput(id(c.transferred), -1, source(whole(), asked), template));
    expect(negative.code).toBe("CHAIN");
    expect(negative.message).toBe("the output index must be a non-negative integer");
    const fractional = await refusal(() => walkBoxOutput(id(c.transferred), 0.5, source(whole(), asked), template));
    expect(fractional.message).toBe("the output index must be a non-negative integer");
    expect(asked).toEqual([]);
  });

  test("the limit of one walk is finite and far beyond any Box's history", () => {
    expect(Number.isSafeInteger(MAX_WALK_STEPS)).toBe(true);
    expect(MAX_WALK_STEPS).toBeGreaterThan(10_000);
  });
});
