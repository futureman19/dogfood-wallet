import type { Transaction } from "@bsv/sdk";
import type {PreSendReader} from '../../../src/boxsv/woc';

export async function feeRefusal(reader:Partial<PreSendReader>|null|undefined, txid:string, vout:number):Promise<string|null> {
  try {
    const status=await reader?.outpointSpendStatus?.(txid,vout);
    if(status==='unspent') return null;
    if(status==='spent') return 'The coin that pays the fee was already spent.';
  } catch { /* An unavailable reader is not proof. */ }
  return 'The chain could not say whether the coin that pays the fee is unspent.';
}
import { isHex32, toHex } from "../../../src/boxsv/core/bytes";
import { DEFAULT_MIN_CONFIRMATIONS, parseChainTransaction, shortId, type ChainReader } from "../../../src/boxsv/core/chain";
import { parseBoxScript, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";

// The chain gate: what the chain must show before this wallet signs a Box move with a key derived
// from its seed (design/issue42/derived-keys-spec.md, section 6).
//
// A derived key is recomputed from the seed, so what decides whether signing is safe is whether the
// Box is STILL where the wallet's record says it is, on the key the record names. A Lamport key signs
// once: a signature over the move of a Box that already left spends the key's one signature on
// nothing. So this module asks the chain, and refuses unless every answer proves the record.
//
// One function, checkBeforeSign. It only READS: three questions to a chain reader, in a fixed order,
// and it refuses at the first that fails. It never calls `broadcast`, never signs, never stores.
//
// The order is the rule (each check refuses before the next one is asked):
//   1. reader          No usable reader: nothing is asked, nothing passes.
//   2. outpoint-known  The parent transaction is fetched and parsed with parseChainTransaction (the
//                      bytes must hash to the record's txid) and it must have the record's output
//                      index. This is what keeps an UNKNOWN outpoint from passing as an unspent one:
//                      src/boxsv/woc.ts reads a 404 as "nobody spent that" and answers { spent: false },
//                      so no spent answer is believed before the parent transaction is proven to exist.
//   3. confirmations   That transaction is in a block with at least the required confirmations
//                      (DEFAULT_MIN_CONFIRMATIONS).
//   4. output-matches  That output's script is the recorded one byte for byte, and so are its
//                      satoshis when the record carries them.
//   5. unspent         The chain answers { spent: false }. Spent means the Box already moved.
//   6. owner           parseBoxScript reads that output's owner: it is the expected key.
//   7. generation      And its on-chain generation is the expected one.
//
// It never throws and never passes on an error: a refusal is a verdict, and anything else that goes
// wrong (a ChainError, a network failure, something thrown that is not an Error, an answer that is not
// an answer, a record or an option that cannot be read) is the refusal of the check that was in
// progress, with the error's text in the message. An unclear answer is never a pass.
//
// What this gate does NOT see:
//   - a conflicting unconfirmed spend cannot be seen without a mempool source and is not checked
//     here (it is listed as open item Q5 of the specification);
//   - the answers are three separate reads. The chain can change between them and after the last one:
//     a pass says the record was true when the reads were answered, and no read can close that window.
//     What a broadcast transaction confirms to is decided by the chain, as it is today.
//
// The script is compared with the stored one and not re-checked against the pinned collection: the
// record's script was proved official when the Box was imported (service.ts, importBox). The rest of
// section 6 (the ledger, a pending move, the line binding) is the caller's and is not in this file.

/** The checks, in the order they run. `check` in a refusal is one of these. */
export type GateCheck =
  | "reader"
  | "outpoint-known"
  | "confirmations"
  | "output-matches"
  | "unspent"
  | "owner"
  | "generation";

/** The three reads the gate needs. `broadcast` is deliberately not among them. */
export type GateReader = Pick<ChainReader, "fetchTxHex" | "txStatus" | "outpointSpent">;

/** Where the wallet's record says the Box is. The stored Box record carries exactly these fields. */
export interface GateRecord {
  /** The output this wallet recorded as holding the Box. */
  outpoint: {
    /** Lowercase hex, 32 bytes: the transaction that holds the Box. */
    txid: string;
    /** The output of that transaction. */
    vout: number;
    /** The satoshis of that output as a decimal string, when the record carries them. */
    satoshis?: string;
  };
  /** The locking script of that output as the wallet stored it (lowercase hex). */
  scriptHex: string;
}

/** What the wallet is about to sign with, and where it believes the Box is on its line. */
export interface GateExpectation {
  /** The key ID of the derived key that would sign: keyId(N, j) of the line the Box is bound to. */
  ownerKeyId: string;
  /** The on-chain generation that key owns the Box at: startGen + j, as the record holds it. */
  generation: bigint | string;
}

export interface GateOptions {
  /**
   * Confirmations the transaction that holds the Box must have. Default: DEFAULT_MIN_CONFIRMATIONS.
   * The default is the protocol's number; lowering it is the caller's decision to make.
   */
  minConfirmations?: number;
}

export interface GateRefusal {
  /** The check that failed. */
  check: GateCheck;
  /** One plain sentence for the owner. */
  message: string;
}

/** `ok` only when every check passed. `confirmations` is what the chain reported for the parent transaction. */
export type GateVerdict = { ok: true; confirmations: number } | { ok: false; refusal: GateRefusal };

/** Thrown by `refuse`, and caught by checkBeforeSign itself: a refusal never leaves this module as an error. */
class Refused extends Error {
  constructor(readonly check: GateCheck, message: string) {
    super(message);
    this.name = "GateRefused";
  }
}

const NO_READER = "This run has no chain reader, so the Box cannot be checked against the chain and nothing is signed.";

function refuse(check: GateCheck, message: string): never {
  throw new Refused(check, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The reader's own words when it left any: printable, short, one line. Shown to the owner, never trusted as markup. */
function detail(error: unknown): string {
  try {
    const text = error instanceof Error ? String(error.message) : String(error);
    return text.replace(/[^\x20-\x7e]/g, "?").slice(0, 200) || "no detail";
  } catch {
    return "no detail";
  }
}

/** The sentence for an error nobody scripted, naming the check that was in progress. */
function unreadable(step: Exclude<GateCheck, "reader">, error: unknown): string {
  const why = `(${detail(error)})`;
  switch (step) {
    case "outpoint-known":
      return `The transaction that holds the Box could not be read from the chain ${why}, so the Box is not proven to be where this wallet recorded it and nothing is signed.`;
    case "confirmations":
      return `The chain could not say how many confirmations the transaction that holds the Box has ${why}, so nothing is signed.`;
    case "output-matches":
      return `The chain's output could not be compared with what this wallet recorded ${why}, so nothing is signed.`;
    case "unspent":
      return `The chain could not say whether the output that holds the Box is still unspent ${why}, so nothing is signed.`;
    case "owner":
      return `The owner of the Box's output could not be read from the chain's script ${why}, so nothing is signed.`;
    case "generation":
      return `The generation of the Box's output could not be compared with what this wallet recorded ${why}, so nothing is signed.`;
  }
}

/** The record's outpoint: a lowercase-hex32 transaction id and a non-negative safe-integer output index. */
function outpointOf(record: GateRecord): { txid: string; vout: number } {
  const outpoint = (record as { outpoint?: unknown } | null | undefined)?.outpoint;
  const txid = isObject(outpoint) ? outpoint.txid : undefined;
  const vout = isObject(outpoint) ? outpoint.vout : undefined;
  if (!isHex32(txid)) {
    refuse("outpoint-known", "The wallet's record of the Box does not name the transaction that holds it, so the Box cannot be found on the chain and nothing is signed: locate the Box again.");
  }
  if (typeof vout !== "number" || !Number.isSafeInteger(vout) || vout < 0) {
    refuse("outpoint-known", "The wallet's record of the Box does not name the output that holds it, so the Box cannot be found on the chain and nothing is signed: locate the Box again.");
  }
  return { txid, vout };
}

/** The record's script: non-empty lowercase hex with whole bytes. Only an equal script is compared, so nothing is parsed here. */
function scriptHexOf(record: GateRecord): string {
  const value = (record as { scriptHex?: unknown } | null | undefined)?.scriptHex;
  if (typeof value === "string" && value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value)) return value;
  return refuse("output-matches", "The wallet's record of the Box's script cannot be read, so the chain's output cannot be matched to it and nothing is signed: locate the Box again.");
}

/** The record's satoshis as a bigint, or null when the record carries none. A field that is there but not a decimal count is not a record to trust. */
function satoshisOf(record: GateRecord): bigint | null {
  const value = (record as { outpoint?: { satoshis?: unknown } }).outpoint?.satoshis;
  if (value === undefined) return null;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  return refuse("output-matches", "The wallet's record of the Box's satoshis cannot be read, so the chain's output cannot be matched to it and nothing is signed: locate the Box again.");
}

/** The confirmations the parent transaction must have: the option, or DEFAULT_MIN_CONFIRMATIONS. */
function minConfirmationsOf(options: GateOptions | null | undefined): number {
  const value = (options as { minConfirmations?: unknown } | null | undefined)?.minConfirmations;
  const min = value === undefined ? DEFAULT_MIN_CONFIRMATIONS : value;
  if (typeof min !== "number" || !Number.isSafeInteger(min) || min < 1) throw new Error("the confirmation requirement is not a whole number of at least 1");
  return min;
}

/**
 * How many confirmations the chain says the transaction has. 0 for a transaction that is not in a
 * block. Anything that is not a well-formed answer (the rules of the core's watch, core/chain.ts
 * checkTxStatus) throws: it is refused as unreadable, never read as a number.
 */
function confirmationsOf(status: unknown): number {
  if (!isObject(status) || typeof status.exists !== "boolean" || typeof status.confirmed !== "boolean") throw new Error("the chain's answer is not a transaction status");
  if (status.confirmed !== true) return 0;
  const { height, confirmations } = status;
  if (status.exists !== true) throw new Error("the chain says a transaction that does not exist is confirmed");
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0
    || typeof confirmations !== "number" || !Number.isSafeInteger(confirmations) || confirmations < 1) {
    throw new Error("the chain's answer does not say in which block the transaction is and how many confirmations it has");
  }
  return confirmations;
}

/** "1 confirmation", "6 confirmations": for the sentences an owner reads. */
function count(confirmations: number): string {
  return `${confirmations} confirmation${confirmations === 1 ? "" : "s"}`;
}

/** `spent: false` and no spender named is the only answer that passes; its refusal says what was answered instead. */
function spentRefusal(spent: unknown): string {
  if (isObject(spent) && spent.spent === true) {
    return isHex32(spent.spendingTxid)
      ? `The Box has already moved (its output was spent by transaction ${spent.spendingTxid}), so nothing is signed: locate the Box again.`
      : "The Box has already moved (its output is spent), so nothing is signed: locate the Box again.";
  }
  return "The chain did not clearly say that the output that holds the Box is still unspent, so nothing is signed.";
}

/** The key the caller says is about to sign. */
function expectedOwnerOf(expected: GateExpectation): string {
  const value = (expected as { ownerKeyId?: unknown } | null | undefined)?.ownerKeyId;
  if (isHex32(value)) return value;
  return refuse("owner", "This wallet does not name the key it expects to own the Box, so nothing is signed: plan the move again.");
}

/** The generation the caller says the Box is at: a non-negative bigint, or a decimal string of one. */
function expectedGenerationOf(expected: GateExpectation): bigint {
  const value = (expected as { generation?: unknown } | null | undefined)?.generation;
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  return refuse("generation", "This wallet does not record a valid generation for the Box, so nothing is signed: plan the move again.");
}

/**
 * The chain gate before an owner signature (spec section 6): proves, from the chain, that the Box is
 * still where `record` says it is, on the key `expected` names, and only then returns ok.
 *
 * The checks run in a fixed order and each refuses before the next is asked: reader, outpoint-known,
 * confirmations, output-matches, unspent, owner, generation (the module comment lists what each one
 * proves). A verdict is returned for every outcome: this function never throws, and it never returns
 * ok when anything went wrong. When a check fails because the reader threw or answered something that
 * is not an answer, `check` is the check that was in progress and `message` carries the error's text.
 *
 * It asks the reader exactly three questions (fetchTxHex, txStatus, outpointSpent) and nothing else:
 * `broadcast` is never called. It signs nothing, stores nothing, and caches nothing between calls.
 *
 * NOT CHECKED HERE: a conflicting unconfirmed spend cannot be seen without a mempool source and is not
 * checked here (it is listed as open item Q5 of the specification).
 *
 * @param reader   The chain reader. Without a usable one the verdict is the `reader` refusal.
 * @param record   What the wallet recorded: the outpoint, the script, and the satoshis when it has them.
 * @param expected The key that is about to sign, and the generation the wallet believes the Box is at.
 * @param template The pinned collection template, to read the owner and the generation from the script.
 * @param options  `minConfirmations`, default DEFAULT_MIN_CONFIRMATIONS.
 */
export async function checkBeforeSign(
  reader: GateReader | null | undefined,
  record: GateRecord,
  expected: GateExpectation,
  template: BoxTemplate,
  options: GateOptions | null | undefined = {},
): Promise<GateVerdict> {
  let step: GateCheck = "reader";
  try {
    // 1. A reader that cannot answer all three questions is no reader.
    if (!isObject(reader) || typeof reader.fetchTxHex !== "function" || typeof reader.txStatus !== "function" || typeof reader.outpointSpent !== "function") {
      refuse("reader", NO_READER);
    }
    const chain = reader as GateReader;

    // 2. The parent transaction is known to the chain, is the transaction the record names, and has that output.
    step = "outpoint-known";
    const { txid, vout } = outpointOf(record);
    const tx: Transaction = parseChainTransaction(await chain.fetchTxHex(txid), txid);
    const output = tx.outputs[vout];
    if (!output) {
      refuse("outpoint-known", `Transaction ${shortId(txid)}, which this wallet recorded as holding the Box, has no output ${vout}, so nothing is signed: locate the Box again.`);
    }
    // The script as the chain has it: the bytes every later check reads.
    const script = Uint8Array.from(output.lockingScript.toBinary());

    // 3. It is in a block, with enough confirmations.
    step = "confirmations";
    const min = minConfirmationsOf(options);
    const status = await chain.txStatus(txid);
    const confirmations = confirmationsOf(status);
    if (confirmations < min) {
      refuse("confirmations", confirmations === 0
        ? `The transaction that holds the Box (${shortId(txid)}) ${status.exists?'is known to the node, not in a block yet':'is not in a block yet'}, and ${count(min)} are needed: nothing is signed until then.`
        : `The transaction that holds the Box (${shortId(txid)}) has ${count(confirmations)}, and ${min} are needed: nothing is signed until then.`);
    }

    // 4. That output is exactly the one the wallet recorded.
    step = "output-matches";
    if (toHex(script) !== scriptHexOf(record)) {
      refuse("output-matches", `Output ${vout} of transaction ${shortId(txid)} does not carry the Box script this wallet recorded, so the record is out of date and nothing is signed: locate the Box again.`);
    }
    const recordedSatoshis = satoshisOf(record);
    const chainSatoshis = BigInt(output.satoshis ?? 0);
    if (recordedSatoshis !== null && chainSatoshis !== recordedSatoshis) {
      refuse("output-matches", `Output ${vout} of transaction ${shortId(txid)} carries ${chainSatoshis} satoshis, not the ${recordedSatoshis} this wallet recorded, so the record is out of date and nothing is signed: locate the Box again.`);
    }

    // 5. Nobody has spent it: spent means the Box already moved.
    step = "unspent";
    const spent = await chain.outpointSpent(txid, vout);
    if (!isObject(spent) || spent.spent !== false || spent.spendingTxid != null) {
      refuse("unspent", spentRefusal(spent));
    }

    // 6. The key that is about to sign is the key that owns the Box on the chain.
    step = "owner";
    const ownerKeyId = expectedOwnerOf(expected);
    if (!isObject(template) || !isObject(template.offsets)) {
      refuse("owner", "The collection template is missing, so the owner of the Box's output cannot be read and nothing is signed.");
    }
    const state: BoxState = parseBoxScript(script, template).state;
    if (state.owner !== ownerKeyId) {
      refuse("owner", `The Box's output belongs to key ${shortId(state.owner)}, not to the key ${shortId(ownerKeyId)} this wallet was about to sign with, so nothing is signed.`);
    }

    // 7. At the generation the wallet recorded.
    step = "generation";
    const generation = expectedGenerationOf(expected);
    if (state.gen !== generation) {
      refuse("generation", `The Box is at generation ${state.gen}, not at generation ${generation} as this wallet recorded, so nothing is signed: plan the move again.`);
    }
    return { ok: true, confirmations };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: { check: error.check, message: error.message } };
    return { ok: false, refusal: { check: step, message: step === "reader" ? NO_READER : unreadable(step, error) } };
  }
}
