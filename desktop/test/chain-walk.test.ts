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
//
// Every answer must hash to the transaction id it was asked for. So a wrong answer is a real
// transaction stored under another id (refused as CHAIN), and a link the core would never build is a
// transaction made for the test and stored under ITS OWN id: the walk reads outputs and the links
// between them, it does not verify signatures (the chain did that).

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

/** A transaction of the fixtures with its first input pointing elsewhere, or removed: a link the core would not build. Returned under its own id. */
function relinked(txHex: string, firstInput: { txid: string; vout: number } | "none"): { txid: string; txHex: string } {
  const tx = Transaction.fromHex(txHex);
  if (firstInput === "none") tx.inputs = [];
  else {
    tx.inputs[0]!.sourceTXID = firstInput.txid;
    tx.inputs[0]!.sourceOutputIndex = firstInput.vout;
  }
  const hex = tx.toHex();
  return { txid: id(hex), txHex: hex };
}

/** One Box on a chain: a genesis owned by its first key, sealed to its second key, then transferred to a third. */
interface Chain {
  boxId: string;
  genesis: string;
  sealed: string;
  transferred: string;
  /** A second seal of the same genesis, to another key: the same Box at generation 1, in another transaction. */
  resealed: string;
  /** The owner the second seal names. */
  fourth: string;
  /** The owner of each output, oldest first. */
  owners: string[];
}

async function chain(label: string): Promise<Chain> {
  const first = testKey(`chain-walk-${label}-first`);
  const second = testKey(`chain-walk-${label}-second`);
  const third = testKey(`chain-walk-${label}-third`);
  const fourth = testKey(`chain-walk-${label}-fourth`);
  try {
    const boxId = fixtureHash(`boxsv-chain-walk-${label}-box`);
    const genesis = await executeGenesis({
      request: { action: "deposit", boxId, ownerKeyId: first.keyId, satoshis: 1000n }, template, policy: { network: 0 }, parent: null, funding: fund(),
    });
    const sealed = await executeOwnerMove({
      request: { action: "seal", box: boxOutpoint(genesis.txHex), targetKeyId: second.keyId, manifestHash: fixtureHash(`boxsv-chain-walk-${label}-manifest`) },
      template, policy: { network: 0 }, parent: Transaction.fromHex(genesis.txHex), funding: fund(), ledger: KeyLedger.open(temp()), intentId: `intent-${label}-1`, owner: first,
    });
    const resealed = await executeOwnerMove({
      request: { action: "seal", box: boxOutpoint(genesis.txHex), targetKeyId: fourth.keyId, manifestHash: fixtureHash(`boxsv-chain-walk-${label}-manifest`) },
      template, policy: { network: 0 }, parent: Transaction.fromHex(genesis.txHex), funding: fund(), ledger: KeyLedger.open(temp()), intentId: `intent-${label}-1b`, owner: first,
    });
    const transferred = await executeOwnerMove({
      request: { action: "transfer", box: boxOutpoint(sealed.receipt.txHex), targetKeyId: third.keyId },
      template, policy: { network: 0 }, parent: Transaction.fromHex(sealed.receipt.txHex), funding: fund(), ledger: KeyLedger.open(temp()), intentId: `intent-${label}-2`, owner: second,
    });
    return {
      boxId, genesis: genesis.txHex, sealed: sealed.receipt.txHex, transferred: transferred.receipt.txHex, resealed: resealed.receipt.txHex, fourth: fourth.keyId,
      owners: [first.keyId, second.keyId, third.keyId],
    };
  } finally {
    first.destroy();
    second.destroy();
    third.destroy();
    fourth.destroy();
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

  test("the walk stops at a transaction it is told it may stop at: that output is read, and what is older is not asked for", async () => {
    // the caller vouches for everything older than the first recorded move: two requests, not three
    let asked: string[] = [];
    let walk = await walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, { known: [id(c.sealed), id(c.genesis)] });
    expect(asked).toEqual([id(c.transferred), id(c.sealed)]);
    expect(walk.owners).toEqual(c.owners.slice(1));
    expect(walk.boxId).toBe(c.boxId);
    // stopped where it starts: one request, and the owner there is still read from the chain
    asked = [];
    walk = await walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, { known: [id(c.transferred)] });
    expect(asked).toEqual([id(c.transferred)]);
    expect(walk.owners).toEqual([c.owners[2]]);
    // an id that is not on the path stops nothing; nor does an empty list
    for (const known of [["ab".repeat(32)], []] as readonly (readonly string[])[]) {
      asked = [];
      walk = await walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, { known });
      expect(asked).toEqual([id(c.transferred), id(c.sealed), id(c.genesis)]);
      expect(walk.owners).toEqual(c.owners);
    }
    // not asked for, so a chain that lacks what is older is no refusal here
    const holding = whole();
    holding.delete(id(c.genesis));
    asked = [];
    walk = await walkBoxOutput(id(c.transferred), 0, source(holding, asked), template, { known: [id(c.sealed)] });
    expect(asked).toEqual([id(c.transferred), id(c.sealed)]);
    expect(walk.owners).toEqual(c.owners.slice(1));
  });

  test("the walk's options are checked before anything is asked: CHAIN", async () => {
    const asked: string[] = [];
    const notAnObject = await refusal(() => walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, [] as unknown as { known?: readonly string[] }));
    expect(notAnObject.code).toBe("CHAIN");
    expect(notAnObject.message).toBe("the walk's options must be an object, or nothing");
    const stranger = await refusal(() => walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, { stranger: true } as unknown as { known?: readonly string[] }));
    expect(stranger.message).toBe("the walk's options name known only, not stranger");
    const notAList = await refusal(() => walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, { known: id(c.sealed) as unknown as readonly string[] }));
    expect(notAList.message).toBe("known must be a list of transaction ids");
    const notAnId = await refusal(() => walkBoxOutput(id(c.transferred), 0, source(whole(), asked), template, { known: [id(c.sealed), "0".repeat(32)] }));
    expect(notAnId.message).toBe("known[1] is not a transaction id: 64 lowercase hex characters");
    expect(asked).toEqual([]);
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

  test("another transaction than the one asked for: CHAIN, none of its owners is returned, and nothing older is asked for", async () => {
    // a real transaction of the Box, answered for the id of the one before it
    const holding = whole();
    holding.set(id(c.sealed), c.transferred);
    const asked: string[] = [];
    const error = await refusal(() => walkBoxOutput(id(c.transferred), 0, source(holding, asked), template));
    expect(error.code).toBe("CHAIN");
    expect(error.message).toBe(`the chain returned bytes that are not the transaction ${id(c.sealed)} (the bytes hash to ${id(c.transferred)}, not to ${id(c.sealed)})`);
    expect(asked).toEqual([id(c.transferred), id(c.sealed)]);
    // a real transaction of ANOTHER Box, answered for the id the walk asked for
    const other = await chain("impostor");
    const swapped = whole();
    swapped.set(id(c.genesis), other.genesis);
    const otherError = await code(swapped, "CHAIN");
    expect(otherError.message).toBe(`the chain returned bytes that are not the transaction ${id(c.genesis)} (the bytes hash to ${id(other.genesis)}, not to ${id(c.genesis)})`);
    // the right bytes with something appended are not the transaction either: a canonical answer only
    const padded = whole();
    padded.set(id(c.genesis), c.genesis + "00");
    const paddedError = await code(padded, "CHAIN");
    expect(paddedError.code).toBe("CHAIN");
  });

  test("the same Box one generation back, in another transaction than the one asked for: refused, so the owner it names reaches no forbidden set", async () => {
    // a second seal of the same genesis, to another key: for a walk that did not prove the id, this would pass as the Box's history
    expect(c.resealed).not.toBe(c.sealed);
    expect(c.fourth).not.toBe(c.owners[1]);
    const holding = whole();
    holding.set(id(c.sealed), c.resealed);
    const asked: string[] = [];
    const error = await refusal(() => walkBoxOutput(id(c.transferred), 0, source(holding, asked), template));
    expect(error.code).toBe("CHAIN");
    expect(error.message).toBe(`the chain returned bytes that are not the transaction ${id(c.sealed)} (the bytes hash to ${id(c.resealed)}, not to ${id(c.sealed)})`);
    expect(asked).toEqual([id(c.transferred), id(c.sealed)]);
  });

  test("an output the transaction does not have: CHAIN", async () => {
    const error = await code(whole(), "CHAIN", id(c.transferred), 5);
    expect(error.message).toMatch(/^transaction [0-9a-f]{64} has no output 5$/);
  });

  test("an output that is not a Box script this wallet understands: SCRIPT", async () => {
    const plain = feeUtxo(20_000, feeN++).source.toHex();
    const txid = id(plain);
    const holding = new Map([[txid, plain]]);
    const error = await code(holding, "SCRIPT", txid, 0);
    expect(error.message).toMatch(/^the output [0-9a-f]{64}:0 is not a Box script this wallet understands \(.+\)$/);
  });

  test("a predecessor that is not exactly one generation earlier: MISMATCH, nothing guessed", async () => {
    // the last transaction of the Box, naming the genesis as the output it spends: two generations, not one
    const jump = relinked(c.transferred, { txid: id(c.genesis), vout: 0 });
    const holding = whole();
    holding.set(jump.txid, jump.txHex);
    const error = await code(holding, "MISMATCH", jump.txid);
    expect(error.message).toMatch(/^the output [0-9a-f]{64}:0 is at generation 0 and the output that spends it at 2: they are not one Box transaction apart, so that chain answer is not trusted$/);
  });

  test("another Box in the history: MISMATCH", async () => {
    const other = await chain("other");
    // the middle transaction of the first Box, naming the genesis of the other as the output it spends
    const crossed = relinked(c.sealed, { txid: id(other.genesis), vout: 0 });
    const holding = whole();
    holding.set(id(other.genesis), other.genesis);
    holding.set(crossed.txid, crossed.txHex);
    const error = await code(holding, "MISMATCH", crossed.txid);
    expect(error.message).toBe(`the output ${id(other.genesis)}:0 the chain shows before the Box's is another Box (${other.boxId}): that chain answer is not trusted`);
  });

  test("a Box transaction that names no transaction before it: CHAIN", async () => {
    const loose = relinked(c.sealed, "none");
    const holding = whole();
    holding.set(loose.txid, loose.txHex);
    const error = await code(holding, "CHAIN", loose.txid);
    expect(error.message).toBe(`transaction ${loose.txid} is at generation 1 and names no transaction before it: the Box's history is not complete on the chain`);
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

  test("the limit of one walk: one thousand transactions, each one chain request, far beyond any Box's real history", () => {
    expect(MAX_WALK_STEPS).toBe(1_000);
  });
});
