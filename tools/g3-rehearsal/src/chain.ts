// Reading the Box from the chain, as the chain returned it. Every transaction here is proven to be the
// transaction it is named by (`parseChainTransaction`: canonical bytes that hash to its id) BEFORE its
// output is parsed, and an output counts as the Box only when it is an OFFICIAL Box of the pinned
// collection with the rehearsal Box's id (`parseBoxScript` + `recogniseBox`).
//
// The chain is reached through `ChainReader` only (the `WocReader` the node.ts front door built). The
// forward walk follows the spent lookup from output to output: every step checks that the named spender
// really spends the outpoint and carries exactly one continuation of this Box, one generation on.
import { Transaction } from "@bsv/sdk";
import { toHex } from "../../../src/boxsv/core/bytes";
import { parseChainTransaction, spendingInput, type ChainReader } from "../../../src/boxsv/core/chain";
import { parseBoxScript, recogniseBox, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";
import { MAX_WALK_STEPS } from "./collection";
import { HarnessRefused, describeError, refuse } from "./node";

/** One output of the chain that is the Box. */
export interface ChainBox {
  txid: string;
  vout: number;
  satoshis: bigint;
  scriptHex: string;
  /** The raw transaction exactly as the chain returned it. */
  hex: string;
  tx: Transaction;
  state: BoxState;
}

/** A read of the chain that failed. Nothing is decided on it: the caller stops before signing. */
function unreadable(what: string, error: unknown): never {
  if (error instanceof HarnessRefused) throw error;
  return refuse("READ", `${what}: ${describeError(error)}`);
}

/** A transaction the chain returned, proven to hash to `txid`; refuses on anything else. */
export async function fetchProven(reader: ChainReader, txid: string, what: string): Promise<Transaction> {
  try {
    return parseChainTransaction(await reader.fetchTxHex(txid), txid);
  } catch (error) {
    return unreadable(`${what} (${txid}) could not be read as the transaction it is named by`, error);
  }
}

/** Every output of a proven transaction that is an official Box of the collection with this Box's id. */
export function boxOutputsOf(tx: Transaction, txid: string, template: BoxTemplate, boxId: string): ChainBox[] {
  const found: ChainBox[] = [];
  const hex = tx.toHex();
  tx.outputs.forEach((output, vout) => {
    const script = Uint8Array.from(output.lockingScript.toBinary());
    let parsed: ReturnType<typeof parseBoxScript>;
    try {
      parsed = parseBoxScript(script, template);
    } catch {
      return; // not a Box script of this template family
    }
    if (!recogniseBox(parsed, template).official || parsed.identity.boxId !== boxId) return;
    found.push({ txid, vout, satoshis: BigInt(output.satoshis ?? 0), scriptHex: toHex(script), hex, tx, state: parsed.state });
  });
  return found;
}

/** The Box at one outpoint: an official Box of the pinned collection, with the rehearsal Box's id. */
export async function readBox(reader: ChainReader, outpoint: { txid: string; vout: number }, template: BoxTemplate, boxId: string): Promise<ChainBox> {
  const tx = await fetchProven(reader, outpoint.txid, "the transaction holding the Box");
  const box = boxOutputsOf(tx, outpoint.txid, template, boxId).find((output) => output.vout === outpoint.vout);
  if (!box) {
    refuse("READ", `output ${outpoint.vout} of ${outpoint.txid} is not an official Box of the pinned collection with the rehearsal Box's id. Nothing is signed for it`);
  }
  return box;
}

/**
 * Walks the Box forward from `start` (an outpoint that holds it) to where it is now. Returns every
 * output in order, from `start` to the current one. Refuses on a spender that does not spend the
 * outpoint, on a missing or ambiguous continuation, and on a generation that does not advance by one.
 */
export async function walkBox(
  reader: ChainReader, start: { txid: string; vout: number }, template: BoxTemplate, boxId: string,
): Promise<{ outputs: ChainBox[]; current: ChainBox }> {
  const outputs: ChainBox[] = [];
  const seen = new Set<string>();
  let at = start;
  for (let steps = 0; ; steps++) {
    if (steps > MAX_WALK_STEPS) refuse("WALK", `the chain walk passed ${MAX_WALK_STEPS} outputs: this is not one Box's history`);
    if (seen.has(at.txid)) refuse("WALK", "the chain walk came back to a transaction it already read");
    seen.add(at.txid);
    const box = await readBox(reader, at, template, boxId);
    const previous = outputs.at(-1);
    if (previous && box.state.gen !== previous.state.gen + 1n) {
      refuse("WALK", `the Box's generation does not advance by one: output ${previous.txid}:${previous.vout} is generation ${previous.state.gen}, the next output ${box.txid}:${box.vout} is generation ${box.state.gen}`);
    }
    outputs.push(box);
    let spent: Awaited<ReturnType<ChainReader["outpointSpent"]>>;
    try {
      spent = await reader.outpointSpent(at.txid, at.vout);
    } catch (error) {
      return unreadable(`the chain could not say who spent the Box output ${at.txid}:${at.vout}`, error);
    }
    if (!spent.spent) return { outputs, current: box };
    const spender = spent.spendingTxid;
    if (spender === null) refuse("WALK", `the Box output ${at.txid}:${at.vout} is spent by a transaction the chain does not name`);
    if (seen.has(spender)) refuse("WALK", "the chain walk came back to a transaction it already read");
    const next = await fetchProven(reader, spender, "the transaction that spent the Box output");
    if (spendingInput(next, at) < 0) refuse("WALK", `the chain names ${spender} as the spender of the Box output ${at.txid}:${at.vout}, but that transaction does not spend it`);
    const continuations = boxOutputsOf(next, spender, template, boxId);
    if (continuations.length !== 1) {
      refuse("WALK", `the transaction that spent the Box output carries ${continuations.length} outputs that are this Box; a continuation is only followed when there is exactly one`);
    }
    at = { txid: spender, vout: continuations[0]!.vout };
  }
}

/** The Box as one line of text. */
export function describeBox(box: ChainBox): string {
  const { state } = box;
  const phase = state.phase === 0n ? "PACKED" : state.phase === 1n ? "SEALED" : state.phase === 2n ? "OPENED" : `phase ${state.phase}`;
  const listing = state.price > 0n ? `, listed at ${state.price} sats` : ", not listed";
  return `${phase}, seal ${state.sealNo}, ${box.satoshis} sats${listing}, content ${state.contentRef.slice(0, 8)}…, generation ${state.gen}, owner ${state.owner.slice(0, 8)}…`;
}
