// The owner sequence of a Box as the CHAIN shows it (design/issue42/derived-keys-spec.md, section
// 3.6): the owner value of every output the Box had, oldest first.
//
// It is what the service hands the wallet store before a receive ID is issued (specification 5.3: a
// receive ID never equals a key ID already in a Box history). The device's own records know only
// what it recorded; the chain knows the whole history, also on a device that was restored.
//
// This module is ELECTRON-FREE: it imports @bsv/sdk and the core modules only. It asks the chain
// nothing by itself: the caller hands in where a transaction's bytes come from, and the service
// calls this only on an explicit owner action. Nothing here signs, broadcasts or touches a network.
//
// How a Box is walked: every Box transaction the core builds (core/build.ts) has the spent Box
// output as its FIRST input and the successor Box output as its FIRST output, and raises the
// generation by exactly one (G2.md section 4). So the walk starts at the output the Box is at,
// reads its owner, and follows input 0 back one output at a time until an output at generation 0
// (a genesis). Anything that does not fit that shape is refused, never guessed at:
//   - a transaction the source has no bytes for, or bytes that are not a transaction (CHAIN);
//   - an output that is not a Box script this wallet understands (SCRIPT);
//   - an output that belongs to another Box, or a predecessor that is not exactly one generation
//     earlier (MISMATCH): the answer is not this Box's history and is not trusted;
//   - a transaction named twice in one walk (LOOP), a history past the limit (LONG).

import { Transaction } from "@bsv/sdk";
import { fromHex, toHex } from "../../../src/boxsv/core/bytes";
import type { ChainReader } from "../../../src/boxsv/core/chain";
import { parseBoxScript, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";

/** How far one walk may go. No Box has a history this long; a chain answer that says so is not trusted. */
export const MAX_WALK_STEPS = 100_000;

export type ChainWalkCode = "CHAIN" | "SCRIPT" | "MISMATCH" | "LOOP" | "LONG";

export class ChainWalkError extends Error {
  readonly code: ChainWalkCode;
  constructor(code: ChainWalkCode, message: string) {
    super(message);
    this.name = "ChainWalkError";
    this.code = code;
  }
}

/** One output of a Box on the chain: where it is, who owns it, at which generation. */
export interface ChainOutput {
  txid: string;
  vout: number;
  /** The owner value the output's script carries: the key ID of the key that owns the Box there. */
  owner: string;
  gen: bigint;
}

/** What a walk found. Everything here is public chain data. */
export interface ChainWalk {
  boxId: string;
  /** Oldest first. The last entry is the output the walk started from. */
  outputs: ChainOutput[];
  /** The owner of every output, oldest first: what specification 5.3 compares a receive ID with. */
  owners: string[];
}

/** Where a walk asks for the bytes of a transaction. Whatever it throws passes out of the walk unchanged. */
export type HexSource = (txid: string) => Promise<string>;

function fail(code: ChainWalkCode, message: string): never {
  throw new ChainWalkError(code, message);
}

/** The owner sequence of the Box at `outpoint`, as the chain shows it, through the reader. */
export async function walkBoxHistory(reader: ChainReader, outpoint: { txid: string; vout: number }, template: BoxTemplate): Promise<ChainWalk> {
  return walkBoxOutput(outpoint.txid, outpoint.vout, (txid) => reader.fetchTxHex(txid), template);
}

/**
 * The walk itself, over `hexOf`. Nothing is cached: one walk asks for each transaction it names
 * once, and the next walk asks again.
 */
export async function walkBoxOutput(txid: string, vout: number, hexOf: HexSource, template: BoxTemplate): Promise<ChainWalk> {
  if (!/^[0-9a-f]{64}$/.test(txid)) fail("CHAIN", "the output's transaction id must be 64 lowercase hex characters");
  if (!Number.isSafeInteger(vout) || vout < 0) fail("CHAIN", "the output index must be a non-negative integer");
  const asked = new Set<string>();
  const fetch = async (id: string): Promise<string> => {
    if (asked.has(id)) fail("LOOP", `transaction ${id} is named twice in one walk: that chain answer is not trusted`);
    asked.add(id);
    const hex = await hexOf(id);
    if (typeof hex !== "string" || hex.trim().length === 0) fail("CHAIN", `the chain returned no transaction for ${id}`);
    return hex.trim();
  };
  const outputs: ChainOutput[] = [];
  let boxId: string | null = null;
  let at = { txid, vout };
  for (let steps = 0; ; steps++) {
    if (steps > MAX_WALK_STEPS) fail("LONG", `the Box's history is longer than ${MAX_WALK_STEPS} transactions: it is not walked to its start`);
    const hex = await fetch(at.txid);
    let tx: Transaction;
    try {
      tx = Transaction.fromHex(hex);
    } catch {
      fail("CHAIN", `the chain returned bytes that are not a transaction for ${at.txid}`);
    }
    const output = tx.outputs[at.vout];
    if (!output) fail("CHAIN", `transaction ${at.txid} has no output ${at.vout}`);
    let state: BoxState;
    let identity: { boxId: string };
    try {
      const parsed = parseBoxScript(fromHex(toHex(Uint8Array.from(output.lockingScript.toBinary()))), template);
      state = parsed.state;
      identity = parsed.identity;
    } catch (error) {
      fail("SCRIPT", `the output ${at.txid}:${at.vout} is not a Box script this wallet understands (${(error as Error).message})`);
    }
    if (boxId === null) boxId = identity.boxId;
    else if (identity.boxId !== boxId) fail("MISMATCH", `the output ${at.txid}:${at.vout} the chain shows before the Box's is another Box (${identity.boxId}): that chain answer is not trusted`);
    // every Box transaction raises the generation by exactly one: the output before this one is exactly one generation earlier
    const later = outputs.at(-1);
    if (later && later.gen !== state.gen + 1n) {
      fail("MISMATCH", `the output ${at.txid}:${at.vout} is at generation ${state.gen} and the output that spends it at ${later.gen}: they are not one Box transaction apart, so that chain answer is not trusted`);
    }
    outputs.push({ txid: at.txid, vout: at.vout, owner: state.owner, gen: state.gen });
    if (state.gen === 0n) break;
    const spent = tx.inputs[0];
    if (!spent || typeof spent.sourceTXID !== "string" || !/^[0-9a-f]{64}$/.test(spent.sourceTXID)) {
      fail("CHAIN", `transaction ${at.txid} is at generation ${state.gen} and names no transaction before it: the Box's history is not complete on the chain`);
    }
    const index = Number(spent.sourceOutputIndex);
    if (!Number.isSafeInteger(index) || index < 0) fail("CHAIN", `transaction ${at.txid} names no output of the transaction before it`);
    at = { txid: spent.sourceTXID, vout: index };
  }
  // walked from the output the Box is at back to its genesis; said oldest first
  const outputsOldestFirst = outputs.reverse();
  return { boxId: boxId!, outputs: outputsOldestFirst, owners: outputsOldestFirst.map((output) => output.owner) };
}
