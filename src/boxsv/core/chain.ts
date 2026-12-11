import { Transaction } from "@bsv/sdk";
import { isHex32, toHex, ZERO32 } from "./bytes";
import { INT64_MAX, parseBoxScript, recogniseBox, type BoxState, type BoxTemplate } from "./state";

// The chain layer of the BoxSV wallet (bsv-vault-box #42, G3 preparation): a PURE watch state machine
// over a `ChainReader`. Nothing here opens a socket, reads a clock or touches a file: the reader is
// the only way out and a test hands in a scripted one, the time is an argument and every transition
// is a function of (previous state, what the reader answered, now).
//
//   pending ---- the outpoint is spent by the signed transaction ----> seen
//   seen ---- the signed transaction has minConfirmations ----> confirmed
//   confirmed ---- the successor output is located ----> applied
//
// Terminal failures: raced (another transaction spent the Box), evicted (the signed transaction was
// not found for longer than the configured window while the outpoint stayed unspent), malformed (the
// reader returned something that violates what it claims), wrong-successor (the confirmed transaction
// does not carry the planned successor, or carries it ambiguously).
//
// How it fails closed:
//   - a reader that THROWS decides nothing: the state is returned unchanged (kind "unreadable"), so a
//     network blip can never end a watch and can never advance one;
//   - two well-formed answers that contradict each other decide nothing either;
//   - an answer that is well-formed but impossible (an unconfirmed confirmation, bytes that are not
//     the transaction they claim) ends the watch as "malformed": that reader is not trusted again;
//   - "raced" is a terminal verdict, so it is verified: the reported spender must be a transaction
//     whose bytes hash to its id and that spends this very outpoint;
//   - an eviction is declared only while the outpoint is answered UNSPENT, never on an unanswered lookup;
//   - "applied" needs a transaction in a block with minConfirmations. A transaction in a block spent
//     its inputs by consensus, so that step does not depend on the outpoint index having caught up.
//
// Nothing here signs, broadcasts or stores. `broadcast` is on the reader for the shell that the owner
// switched on; the watch never calls it.

/**
 * How a chain request failed. "BROADCAST_REJECTED" is a PROVEN refusal: nothing was sent, or the server
 * refused the request itself. "BROADCAST_UNCLEAR" is every other outcome of a send: the transaction may
 * or may not have been accepted, so it is never sent again.
 */
export type ChainErrorCode = "ARGUMENT" | "READ" | "BROADCAST_REJECTED" | "BROADCAST_UNCLEAR";

export class ChainError extends Error {
  readonly code: ChainErrorCode;
  constructor(code: ChainErrorCode, message: string) {
    super(message);
    this.name = "ChainError";
    this.code = code;
  }
}

/** Chain data that was returned as an answer but is not what it claims to be. Ends a watch. */
class Malformed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedChainData";
  }
}

export interface TxStatus {
  /** The chain knows the transaction (in a block or in the mempool). */
  exists: boolean;
  /** The transaction is in a block. */
  confirmed: boolean;
  height?: number | null;
  /** Present, and at least 1, when confirmed. */
  confirmations?: number;
}

export interface SpentStatus {
  spent: boolean;
  /** The transaction that spent the outpoint when the chain names it: null when unspent, and null when spent by a transaction the chain does not name. */
  spendingTxid: string | null;
}

export interface ChainReader {
  /** The raw transaction as lowercase hex. Throws when it is unknown or unreadable. */
  fetchTxHex(txid: string): Promise<string>;
  txStatus(txid: string): Promise<TxStatus>;
  outpointSpent(txid: string, vout: number): Promise<SpentStatus>;
  /** Sends a signed transaction. An implementation never retries it; an unclear outcome throws ChainError. */
  broadcast(txHex: string): Promise<{ txid: string }>;
}

export type WatchStatus = "pending" | "seen" | "confirmed" | "applied" | "raced" | "evicted" | "malformed" | "wrong-successor";
export type WatchFailure = "raced" | "evicted" | "malformed" | "wrong-successor";
export type StepKind = "waiting" | "advanced" | "applied" | "failed" | "unreadable";

export const WATCH_STATUSES: readonly WatchStatus[] = ["pending", "seen", "confirmed", "applied", "raced", "evicted", "malformed", "wrong-successor"];

/** "The Box output unspent at >= 6 confirmations" before any signing (design/issue42/G2.md section 6). */
export const DEFAULT_MIN_CONFIRMATIONS = 6;
/** A transaction the chain has not shown for a day after broadcast left the mempool without mining. */
export const DEFAULT_EVICTION_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Twice the adapter's response limit: no Box transaction is anywhere near this. */
export const MAX_TRANSACTION_HEX = 16_000_000;

export function isWatchFailure(status: WatchStatus): status is WatchFailure {
  return status === "raced" || status === "evicted" || status === "malformed" || status === "wrong-successor";
}

export function isWatchTerminal(status: WatchStatus): boolean {
  return status === "applied" || isWatchFailure(status);
}

export interface WatchConfig {
  /** Confirmations a block needs before the successor is located and applied. */
  minConfirmations: number;
  /** How long after broadcast the signed transaction may stay unseen before the watch gives up. */
  evictionWindowMs: number;
}

export interface WatchState {
  version: 1;
  status: WatchStatus;
  boxId: string;
  /** The Box outpoint the signed transaction spends. */
  spent: { txid: string; vout: number };
  /** The transaction this wallet signed. */
  txid: string;
  /** What the successor must be: the same Box, one generation on, at the planned owner key. */
  successor: { gen: string; owner: string };
  config: WatchConfig;
  /** When the signed transaction was handed to the chain (ms since the epoch). The eviction window counts from here. */
  broadcastAt: number;
  /** The first step that found the transaction absent and the outpoint unspent; null while it is known. */
  missingSince: number | null;
  seenAt: number | null;
  confirmedAt: number | null;
  height: number | null;
  /** 0 while the transaction is not in a block, then its confirmations at the last step. */
  confirmations: number | null;
  /** applied: where the Box lives now. */
  located: { txid: string; vout: number; satoshis: string; scriptHex: string } | null;
  /** A terminal failure, with the sentence that explains it. */
  failure: { code: WatchFailure; reason: string; spentBy: string | null } | null;
  /** Steps run so far, including the ones that decided nothing. */
  steps: number;
  lastStepAt: number | null;
  /** The sentence of the last step. */
  note: string;
}

export interface WatchStart {
  boxId: string;
  spent: { txid: string; vout: number };
  txid: string;
  successor: { gen: bigint | string; owner: string };
  broadcastAt: number;
  config?: Partial<WatchConfig>;
}

export interface StepOptions {
  /** The time of this step, in ms since the epoch. An argument, so a test decides it. */
  now: number;
  /** The pinned collection template the successor must be an official Box of. */
  template: BoxTemplate;
}

/** The next state plus a human-readable reason. `kind` says what the step did to the status. */
export interface WatchStep {
  kind: StepKind;
  state: WatchState;
  reason: string;
}

const TXID_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^[0-9a-f]+$/;
const SATS_RE = /^[1-9][0-9]{0,18}$/;

/** The shape of a record, for the one case where a stored record is too damaged to keep its fields. */
const DEFAULT_RECORD: WatchState = {
  version: 1, status: "pending", boxId: ZERO32, spent: { txid: ZERO32, vout: 0 }, txid: ZERO32, successor: { gen: "1", owner: ZERO32 },
  config: { minConfirmations: DEFAULT_MIN_CONFIRMATIONS, evictionWindowMs: DEFAULT_EVICTION_WINDOW_MS }, broadcastAt: 0,
  missingSince: null, seenAt: null, confirmedAt: null, height: null, confirmations: null, located: null, failure: null, steps: 0, lastStepAt: null, note: "",
};

// ---- arguments and chain bytes ------------------------------------------------------------------

function rejected(message: string): never {
  throw new ChainError("ARGUMENT", `REJECTED: ${message}`);
}

function hex32(value: unknown, what: string): string {
  if (typeof value !== "string" || !TXID_RE.test(value)) rejected(`${what} must be 32 bytes of lowercase hex`);
  return value;
}

function count(value: unknown, min: number, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) rejected(`${what} must be an integer of at least ${min}`);
  return value;
}

function generation(value: unknown): string {
  if (typeof value === "bigint") {
    if (value < 1n || value > INT64_MAX) rejected("the successor generation must be between 1 and 2^63-1");
    return value.toString();
  }
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > INT64_MAX) rejected("the successor generation must be a decimal integer between 1 and 2^63-1");
  return value as string;
}

export function resolveWatchConfig(config: Partial<WatchConfig> | undefined): WatchConfig {
  const source = config ?? {};
  if (typeof source !== "object") rejected("the watch configuration must be an object");
  return {
    minConfirmations: count(source.minConfirmations ?? DEFAULT_MIN_CONFIRMATIONS, 1, "minConfirmations"),
    evictionWindowMs: count(source.evictionWindowMs ?? DEFAULT_EVICTION_WINDOW_MS, 0, "evictionWindowMs"),
  };
}

/**
 * A transaction as the chain returned it, proven to be the transaction it is named by: lowercase hex,
 * a canonical serialisation (it reads back to the same bytes) and a double SHA-256 equal to `txid`.
 * Throws a Malformed error for anything else.
 */
export function parseChainTransaction(hex: string, txid: string): Transaction {
  hex32(txid, "txid");
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || hex.length > MAX_TRANSACTION_HEX || !HEX_RE.test(hex)) {
    throw new Malformed("the answer is not transaction hex");
  }
  let tx: Transaction;
  try {
    tx = Transaction.fromHex(hex);
  } catch {
    throw new Malformed("the bytes are not a transaction");
  }
  let id: string;
  try {
    if (tx.toHex() !== hex) throw new Malformed("the bytes are not a canonical transaction (trailing or non-canonical data)");
    id = tx.id("hex");
  } catch (error) {
    if (error instanceof Malformed) throw error;
    throw new Malformed("the transaction could not be read back");
  }
  if (id !== txid) throw new Malformed(`the bytes hash to ${id}, not to ${txid}`);
  return tx;
}

/** The input index of `tx` that spends `outpoint`, or -1. */
export function spendingInput(tx: Transaction, outpoint: { txid: string; vout: number }): number {
  return tx.inputs.findIndex((input) => input.sourceTXID === outpoint.txid && input.sourceOutputIndex === outpoint.vout);
}

function checkSpentStatus(value: unknown): SpentStatus {
  const status = value as Partial<SpentStatus> | null | undefined;
  if (!status || typeof status !== "object" || typeof status.spent !== "boolean") throw new Malformed("not a spend status");
  if (!status.spent) {
    if (status.spendingTxid !== null) throw new Malformed("an unspent outpoint has no spending transaction");
    return { spent: false, spendingTxid: null };
  }
  // spent: the spender is named by its id, or explicitly unknown
  if (status.spendingTxid === null) return { spent: true, spendingTxid: null };
  if (typeof status.spendingTxid !== "string" || !TXID_RE.test(status.spendingTxid)) throw new Malformed("a spent outpoint has no valid spending transaction");
  return { spent: true, spendingTxid: status.spendingTxid };
}

function checkTxStatus(value: unknown): TxStatus {
  const status = value as Partial<TxStatus> | null | undefined;
  if (!status || typeof status !== "object" || typeof status.exists !== "boolean" || typeof status.confirmed !== "boolean") throw new Malformed("not a transaction status");
  if (status.confirmed && !status.exists) throw new Malformed("a transaction that does not exist cannot be confirmed");
  if (status.exists && !status.confirmed && status.height === null && status.confirmations === 0) return {exists:true, confirmed:false, height:null, confirmations:0};
  if (status.height !== undefined && (typeof status.height !== "number" || !Number.isSafeInteger(status.height) || status.height < 0)) throw new Malformed("the block height is not a non-negative integer");
  if (status.confirmations !== undefined && (typeof status.confirmations !== "number" || !Number.isSafeInteger(status.confirmations) || status.confirmations < 1)) throw new Malformed("the confirmations are not a positive integer");
  if (status.confirmed) {
    if (status.height == null || status.confirmations === undefined) throw new Malformed("a confirmed transaction has a block height and a confirmation count");
    return { exists: true, confirmed: true, height: status.height, confirmations: status.confirmations };
  }
  if (status.height !== undefined || status.confirmations !== undefined) throw new Malformed("an unconfirmed transaction carries block data");
  return { exists: status.exists, confirmed: false };
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[^\x20-\x7e]/g, "?").slice(0, 200) || "no detail";
}

export function shortId(hex: string): string {
  return `${hex.slice(0, 8)}…${hex.slice(-4)}`;
}

function duration(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 3_600_000)} h`;
}

// ---- the watch record ---------------------------------------------------------------------------

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates a watch record. Throws when it is not a well-formed version-1 record whose fields agree
 * with its status; the step then fails the watch closed as "malformed" instead of acting on it.
 */
export function checkWatchState(value: unknown): WatchState {
  const state = value as WatchState | null | undefined;
  function bad(what: string): never { throw new Error(what); }
  if (!state || typeof state !== "object" || state.version !== 1) bad("not a version-1 watch record");
  if (!WATCH_STATUSES.includes(state.status)) bad("unknown watch status");
  if (!isHex32(state.boxId)) bad("boxId is not 32 bytes of hex");
  if (!state.spent || !isHex32(state.spent.txid) || !isTime(state.spent.vout)) bad("the spent outpoint is not valid");
  if (!isHex32(state.txid)) bad("the signed transaction id is not valid");
  if (state.txid === state.spent.txid) bad("a transaction cannot spend its own output");
  if (!state.successor || typeof state.successor.gen !== "string" || !SATS_RE.test(state.successor.gen) || BigInt(state.successor.gen) > INT64_MAX) bad("the successor generation is not valid");
  if (!isHex32(state.successor?.owner) || state.successor.owner === ZERO32) bad("the planned owner key is not valid");
  if (!state.config || !isTime(state.config.minConfirmations) || state.config.minConfirmations < 1 || !isTime(state.config.evictionWindowMs)) bad("the watch configuration is not valid");
  if (!isTime(state.broadcastAt)) bad("the broadcast time is not valid");
  for (const field of ["missingSince", "seenAt", "confirmedAt", "height", "confirmations", "lastStepAt"] as const) {
    if (state[field] !== null && !isTime(state[field])) bad(`${field} is not a time or a count`);
  }
  if (!isTime(state.steps)) bad("the step count is not valid");
  if (typeof state.note !== "string") bad("the note is not text");
  const failed = isWatchFailure(state.status);
  if (failed) {
    const failure = state.failure;
    if (!failure || failure.code !== state.status || typeof failure.reason !== "string" || !failure.reason.trim() || !(failure.spentBy === null || isHex32(failure.spentBy))) bad("the failure is not recorded");
    if (state.located !== null) bad("a failed watch does not locate the successor");
  } else if (state.failure !== null) {
    bad("a live watch carries no failure");
  }
  const located = state.located;
  if (state.status === "applied") {
    if (!located || located.txid !== state.txid || !isTime(located.vout) || typeof located.satoshis !== "string" || !SATS_RE.test(located.satoshis)
      || typeof located.scriptHex !== "string" || !HEX_RE.test(located.scriptHex)) bad("the located successor is not valid");
    if (state.confirmedAt === null || state.confirmations === null) bad("an applied watch is a confirmed one");
  } else if (located !== null) {
    bad("only an applied watch locates the successor");
  }
  if (state.status === "confirmed" && (state.confirmedAt === null || state.confirmations === null || state.confirmations < state.config.minConfirmations)) bad("a confirmed watch has its confirmations");
  if (state.status === "seen" && state.seenAt === null) bad("a seen watch has been seen");
  if (state.status === "pending" && (state.seenAt !== null || state.confirmedAt !== null)) bad("a pending watch has seen nothing");
  return state;
}

/** The first record of a watch: everything the later steps need, nothing they may change. */
export function startWatch(start: WatchStart): WatchState {
  if (!start || typeof start !== "object") rejected("a watch needs the Box, the spent outpoint, the signed transaction and the planned successor");
  const spent = start.spent ?? ({} as WatchStart["spent"]);
  const successor = start.successor ?? ({} as WatchStart["successor"]);
  const state: WatchState = {
    version: 1,
    status: "pending",
    boxId: hex32(start.boxId, "boxId"),
    spent: { txid: hex32(spent.txid, "the spent outpoint's txid"), vout: count(spent.vout, 0, "the spent output index") },
    txid: hex32(start.txid, "the signed transaction id"),
    successor: { gen: generation(successor.gen), owner: hex32(successor.owner, "the planned owner key") },
    config: resolveWatchConfig(start.config),
    broadcastAt: count(start.broadcastAt, 0, "the broadcast time"),
    missingSince: null, seenAt: null, confirmedAt: null, height: null, confirmations: null, located: null, failure: null,
    steps: 0, lastStepAt: null,
    note: "Broadcast: waiting for the chain to show the transaction that spends the Box.",
  };
  if (state.successor.owner === ZERO32) rejected("the planned owner key must be non-zero");
  try {
    return checkWatchState(state);
  } catch (error) {
    return rejected((error as Error).message);
  }
}

// ---- one step -----------------------------------------------------------------------------------

function stamp(state: WatchState, now: number, note: string): WatchState {
  return { ...state, note, steps: state.steps + 1, lastStepAt: now };
}

function settle(state: WatchState, now: number, result: { kind: StepKind }, note: string): WatchStep {
  return { ...result, state: stamp(state, now, note), reason: note };
}

function fail(state: WatchState, now: number, code: WatchFailure, reason: string, spentBy: string | null = null): WatchStep {
  const next: WatchState = { ...state, status: code, failure: { code, reason, spentBy }, note: reason, steps: state.steps + 1, lastStepAt: now };
  return { kind: "failed", state: next, reason };
}

function readerRefusal(state: WatchState, now: number): WatchStep {
  return fail({ ...state, steps: Number.isSafeInteger(state.steps) && state.steps >= 0 ? state.steps : 0 }, now, "malformed",
    "This run has no usable chain reader. Nothing was read and nothing was decided.");
}

/** The outputs of the confirmed transaction that are the Box as an official continuation. */
function successorsOf(tx: Transaction, state: WatchState, template: BoxTemplate): { vout: number; satoshis: bigint; state: BoxState; scriptHex: string }[] {
  const found: { vout: number; satoshis: bigint; state: BoxState; scriptHex: string }[] = [];
  tx.outputs.forEach((output, vout) => {
    const script = Uint8Array.from(output.lockingScript.toBinary());
    let parsed: ReturnType<typeof parseBoxScript>;
    try {
      parsed = parseBoxScript(script, template);
    } catch {
      return; // not a Box script of this template family
    }
    if (!recogniseBox(parsed, template).official || parsed.identity.boxId !== state.boxId) return;
    found.push({ vout, satoshis: BigInt(output.satoshis ?? 0), state: parsed.state, scriptHex: toHex(script) });
  });
  return found;
}

/** `confirmed -> applied`: read the transaction and locate the successor output in it. */
async function locate(reader: ChainReader, state: WatchState, now: number, template: BoxTemplate): Promise<WatchStep> {
  let tx: Transaction;
  try {
    tx = parseChainTransaction(await reader.fetchTxHex(state.txid), state.txid);
  } catch (error) {
    if (error instanceof Malformed) {
      return fail(state, now, "malformed",
        `The chain returned bytes for the confirmed transaction ${shortId(state.txid)} that are not that transaction (${error.message}). That reader is not trusted again; a human must check the chain by hand. Nothing was applied.`);
    }
    return settle(state, now, { kind: "unreadable" },
      `The signed transaction ${shortId(state.txid)} is confirmed (${state.confirmations} confirmations), but it could not be read to locate the Box's new output (${describe(error)}). Nothing was applied; check again.`);
  }
  const found = successorsOf(tx, state, template);
  const owner = state.successor.owner;
  if (found.length !== 1) {
    return fail(state, now, "wrong-successor", found.length === 0
      ? `The confirmed transaction ${shortId(state.txid)} has no output that is this Box's successor: none is an official Box of the pinned collection with this Box's id. The Box did not arrive where the signed move said it would. Nothing is re-signed and nothing is retried; nothing was applied.`
      : `The confirmed transaction ${shortId(state.txid)} carries ${found.length} outputs that are Box ${shortId(state.boxId)} (outputs ${found.map((f) => f.vout).join(", ")}). Which one is the successor cannot be decided, so nothing was applied.`);
  }
  const successor = found[0]!;
  if (successor.state.gen !== BigInt(state.successor.gen) || successor.state.owner !== owner) {
    return fail(state, now, "wrong-successor",
      `Output ${successor.vout} of the confirmed transaction ${shortId(state.txid)} carries Box ${shortId(state.boxId)}, but not as planned: generation ${successor.state.gen} at owner ${shortId(successor.state.owner)}, where generation ${state.successor.gen} at owner ${shortId(owner)} was signed. Nothing was applied.`);
  }
  if (successor.satoshis < 1n) {
    return fail(state, now, "wrong-successor",
      `Output ${successor.vout} of the confirmed transaction ${shortId(state.txid)} carries Box ${shortId(state.boxId)} with no satoshis. A Box holds at least 1 sat; nothing was applied.`);
  }
  const next: WatchState = {
    ...state, status: "applied",
    located: { txid: state.txid, vout: successor.vout, satoshis: successor.satoshis.toString(), scriptHex: successor.scriptHex },
    steps: state.steps + 1, lastStepAt: now,
    note: `Applied: Box ${shortId(state.boxId)} is at ${shortId(state.txid)}:${successor.vout}, ${successor.satoshis} sats, generation ${state.successor.gen}, owner ${shortId(owner)}, in block ${state.height} with ${state.confirmations} confirmations.`,
  };
  return { kind: "applied", state: next, reason: next.note };
}

/**
 * Runs ONE step of the watch: asks the reader, decides, and returns the next state with the sentence
 * that explains it. A terminal record is returned as it is, without asking the reader anything.
 */
export async function watchSpend(reader: ChainReader, state: WatchState, options: StepOptions): Promise<WatchStep> {
  if (!options || typeof options !== "object" || !isTime(options.now) || !options.template) rejected("a step needs the time (ms since the epoch) and the pinned template");
  const now = options.now;
  let current: WatchState;
  try {
    current = checkWatchState(state);
  } catch (error) {
    return fail({ ...DEFAULT_RECORD, ...(state as Partial<WatchState>), version: 1, steps: 0 }, now, "malformed",
      `The stored watch record is not valid (${describe(error)}). Nothing was read and nothing was decided.`);
  }
  if (current.status === "applied") return { kind: "applied", state: current, reason: current.note };
  if (isWatchFailure(current.status)) return { kind: "failed", state: current, reason: current.note };
  if (!reader || typeof reader.outpointSpent !== "function" || typeof reader.txStatus !== "function" || typeof reader.fetchTxHex !== "function") return readerRefusal(current, now);
  if (current.status === "confirmed") return locate(reader, current, now, options.template);

  // 1. Is the Box outpoint spent, and by whom? A reader that throws here decides nothing yet.
  let spent: SpentStatus | null = null;
  let spentError: string | null = null;
  try {
    spent = checkSpentStatus(await reader.outpointSpent(current.spent.txid, current.spent.vout));
  } catch (error) {
    if (error instanceof Malformed) {
      return fail(current, now, "malformed",
        `The chain answered the question "who spent the Box outpoint?" with something that is not an answer (${error.message}). That reader is not trusted again. Nothing was decided.`);
    }
    spentError = describe(error);
  }

  const outpoint = `${shortId(current.spent.txid)}:${current.spent.vout}`;
  if (spent?.spent && spent.spendingTxid !== null && spent.spendingTxid !== current.txid) {
    // Another transaction is reported to spend the Box. The verdict is terminal, so it is verified.
    const other = spent.spendingTxid;
    try {
      const spender = parseChainTransaction(await reader.fetchTxHex(other), other);
      const input = spendingInput(spender, current.spent);
      if (input < 0) {
        return settle(current, now, { kind: "unreadable" },
          `The chain reports that transaction ${shortId(other)} spends the Box outpoint ${outpoint}, but that transaction does not spend it. The two answers disagree; nothing was decided. Check again.`);
      }
      return fail(current, now, "raced",
        `The Box outpoint ${outpoint} was spent by ANOTHER transaction, ${other} (at its input ${input}), not by the ${current.txid} this wallet signed. The signed move can never confirm, and the Box is no longer where this wallet recorded it. The key that signed is used and will never sign again. There is no retry and no reset.`, other);
    } catch (error) {
      if (error instanceof Malformed) {
        return fail(current, now, "malformed",
          `The chain reports that transaction ${shortId(other)} spent the Box outpoint ${outpoint}, and returned bytes for it that are not that transaction (${error.message}). That reader is not trusted again; nothing was decided.`);
      }
      return settle(current, now, { kind: "unreadable" },
        `The chain reports that another transaction, ${shortId(other)}, spends the Box outpoint ${outpoint}, and that transaction could not be read yet (${describe(error)}). A race is not declared on an unread transaction: nothing was decided. Check again.`);
    }
  }

  // 2. Where does the signed transaction stand?
  let status: TxStatus;
  try {
    status = checkTxStatus(await reader.txStatus(current.txid));
  } catch (error) {
    if (error instanceof Malformed) {
      return fail(current, now, "malformed",
        `The chain answered the question "where does the signed transaction stand?" with something that is not an answer (${error.message}). That reader is not trusted again. Nothing was decided.`);
    }
    return settle(current, now, { kind: "unreadable" },
      `The chain could not say where the signed transaction ${shortId(current.txid)} stands (${describe(error)}). Nothing was decided; check again.`);
  }

  const confirmations = status.confirmed ? status.confirmations! : 0;
  if (status.confirmed && confirmations >= current.config.minConfirmations) {
    // A transaction in a block spent its inputs: that is consensus, not an index.
    const confirmed: WatchState = {
      ...current, status: "confirmed", seenAt: current.seenAt, confirmedAt: current.confirmedAt ?? now, height: status.height ?? null,
      confirmations, missingSince: null,
    };
    const located = await locate(reader, confirmed, now, options.template);
    // From pending or seen this step moved the status; from confirmed (above) only `locate` ran.
    return located.kind === "unreadable" ? { ...located, kind: "advanced" } : located;
  }

  if (spent?.spent && spent.spendingTxid === current.txid) {
    // The outpoint is spent by the signed transaction itself: seen, waiting for a block.
    if (!status.exists) {
      return settle(current, now, { kind: "unreadable" },
        `The chain reports the Box outpoint ${outpoint} as spent by the signed transaction, but does not know that transaction. The two answers disagree; nothing was decided.`);
    }
    const seen: WatchState = { ...current, status: "seen", seenAt: current.seenAt ?? now, missingSince: null, height: status.height ?? null, confirmations };
    const waiting = status.confirmed
      ? `Seen, and in a block at height ${status.height}: ${confirmations} of the ${current.config.minConfirmations} confirmations needed.`
      : "Seen: the Box outpoint is spent by the signed transaction. It is known to the node, not in a block yet.";
    return settle(seen, now, { kind: current.status === "seen" ? "waiting" : "advanced" }, waiting);
  }

  if (spent?.spent) {
    // The outpoint is spent, but the chain does not say by whom. Only the signed transaction's own
    // standing can move this forward: a transaction in a block spent its inputs; an absent one did not.
    if (!status.exists) {
      const missingSince = current.missingSince ?? now;
      const since = now - current.broadcastAt;
      if (since >= current.config.evictionWindowMs) {
        return fail({ ...current, missingSince }, now, "raced",
          `The Box outpoint ${outpoint} is spent and the chain does not name the spender. The signed transaction ${current.txid} was not found on the chain for ${duration(since)} after it was broadcast, so the spend is not this wallet's: the Box is no longer where this wallet recorded it. The key that signed is used and will never sign again. There is no retry and no reset.`);
      }
      return settle({ ...current, missingSince }, now, { kind: "unreadable" },
        `The Box outpoint ${outpoint} is spent, the chain does not say by whom, and the signed transaction ${shortId(current.txid)} is not on the chain. An unanswered question decides nothing; check again.`);
    }
    return settle({ ...current, missingSince: null }, now, { kind: "unreadable" },
      `The Box outpoint ${outpoint} is spent, but the chain does not say by whom, and the signed transaction ${shortId(current.txid)} ${status.confirmed ? `is in a block with ${confirmations} of the ${current.config.minConfirmations} confirmations needed` : "is known to the node, not in a block yet"}. The step is not marked seen until the chain says who spent the Box; nothing changed.`);
  }

  if (spent) {
    // The outpoint is known to be unspent.
    if (status.exists) {
      if (status.confirmed) {
        return settle(current, now, { kind: "unreadable" },
          `The chain reports the signed transaction ${shortId(current.txid)} in a block, and the Box outpoint ${outpoint} as unspent. The two answers disagree; nothing was decided.`);
      }
      return settle({ ...current, missingSince: null }, now, { kind: "waiting" },
        `The signed transaction ${shortId(current.txid)} is known to the node, not in a block yet, and the Box outpoint ${outpoint} is not reported as spent yet (the index lags behind). Nothing changed.`);
    }
    // Known to be absent, and the outpoint known to be unspent.
    const missingSince = current.missingSince ?? now;
    const since = now - current.broadcastAt;
    if (since >= current.config.evictionWindowMs) {
      return fail({ ...current, missingSince }, now, "evicted",
        `The signed transaction ${shortId(current.txid)} was not found on the chain for ${duration(since)} after it was broadcast, and the Box outpoint ${outpoint} is still unspent. It left the mempool without being mined. The key that signed is used and will never sign again; nothing is re-signed and this app does not send it again. The exported file still holds the same signed bytes.`);
    }
    return settle({ ...current, missingSince }, now, { kind: "waiting" },
      `Not seen yet: the signed transaction ${shortId(current.txid)} is not on the chain and the Box outpoint ${outpoint} is unspent (${duration(since)} since broadcast; the watch gives up ${duration(current.config.evictionWindowMs)} after broadcast).`);
  }

  // 3. The outpoint lookup failed, so only the transaction's own status is known.
  const unchecked = `the Box outpoint ${outpoint} could not be checked (${spentError})`;
  if (status.exists) {
    return settle({ ...current, missingSince: null }, now, { kind: "unreadable" },
      `The signed transaction ${shortId(current.txid)} is ${status.confirmed ? `in a block with ${confirmations} of the ${current.config.minConfirmations} confirmations needed` : "known to the node, not in a block yet"}, but ${unchecked}. The step is not marked seen until the chain says who spent the Box; nothing changed.`);
  }
  return settle(current, now, { kind: "unreadable" },
    `The signed transaction ${shortId(current.txid)} was not found, and ${unchecked}. An eviction or a race is not declared on an unanswered question; nothing changed.`);
}
