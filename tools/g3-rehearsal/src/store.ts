// What a command leaves in the workdir: the state file, the evidence and the human summary.
//
//   issuer.g3bak, amy.g3bak, ben.g3bak   the sealed wallets (backup.ts) - the only secret files
//   password file                        wherever the owner put it (never written here except by init)
//   state.json                           PUBLIC FACTS ONLY: transaction ids, step numbers, outpoints.
//                                        No key, no seed, no password. Its rule is the wallet's rule for
//                                        state: the next state is written BEFORE the bytes leave, so a
//                                        process that dies at any point leaves a state the next command
//                                        can continue from, and nothing is ever signed twice.
//   evidence.json                        one row per recorded attempt (public facts, for the G3 record)
//   summary.md                           the same rows as a table
//   keys/                                the wallet core's own one-time-key ledger (ledger.ts), untouched here
//
// A damaged state file is refused, never read as "nothing recorded yet": not knowing where a Box is
// must stop a move, not restart one. `--genesis` rebuilds it from the chain (the lost-device drill).
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { isHex32 } from "../../../src/boxsv/core/bytes";
import type { WatchState } from "../../../src/boxsv/core/chain";
import type { WalletName } from "./backup";
import { HarnessRefused, refuse } from "./node";

export const STATE_FILE = "state.json";
export const EVIDENCE_FILE = "evidence.json";
export const SUMMARY_FILE = "summary.md";
export const LEDGER_DIR = "keys";

/** Every transition one `step` performs. */
export const STEP_ACTIONS = ["deposit", "seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist", "claim"] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];
/** The 8 actions signed with a derived one-time key. */
export const OWNER_ACTIONS: readonly StepAction[] = ["seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist"];

export interface Outpoint {
  txid: string;
  vout: number;
}

export interface RecordedTx {
  step: number;
  wallet: WalletName;
  action: string;
  txid: string;
}

/**
 * The watch of a deposit. `startWatch`/`watchSpend` follow a SPEND of a Box output and refuse a
 * generation-0 successor, so the genesis transaction gets its own small record with the same shape:
 * pending until the transaction is in a block with the needed confirmations, then the Box output is
 * located in it and the record is applied.
 */
export interface DepositWatch {
  version: 1;
  status: "pending" | "applied";
  seenAt: number | null;
  confirmedAt: number | null;
  height: number | null;
  confirmations: number | null;
  located: { txid: string; vout: number; satoshis: string; scriptHex: string } | null;
  steps: number;
  lastStepAt: number | null;
  note: string;
}

/** A move that was signed and handed to broadcast, and is not applied yet. */
export interface PendingMove {
  kind: "move";
  step: number;
  wallet: WalletName;
  action: StepAction;
  txid: string;
  /** What the node answered to the one and only broadcast. */
  broadcast: "accepted" | "unclear";
  spent: Outpoint;
  successor: { gen: string; owner: string };
  broadcastAt: number;
  watch: WatchState;
}

export interface PendingDeposit {
  kind: "deposit";
  step: number;
  txid: string;
  broadcast: "accepted" | "unclear";
  broadcastAt: number;
  /** The key the Box is deposited to: amy's first key. */
  owner: string;
  /** Confirmations the deposit needs before the Box it creates is applied. */
  minConfirmations: number;
  watch: DepositWatch;
}

export type Pending = PendingMove | PendingDeposit;

export interface StateFile {
  format: "g3-rehearsal-state";
  version: 1;
  genesisTxid: string | null;
  box: Outpoint | null;
  /** For amy and ben: the generation at which the Box arrived on the wallet's line of keys. */
  lines: { amy: { startGen: string } | null; ben: { startGen: string } | null };
  nextStep: number;
  pending: Pending | null;
  transactions: RecordedTx[];
}

export function freshState(): StateFile {
  return { format: "g3-rehearsal-state", version: 1, genesisTxid: null, box: null, lines: { amy: null, ben: null }, nextStep: 1, pending: null, transactions: [] };
}

// ---- the state file ----------------------------------------------------------------------------------------

const GEN = /^[0-9]{1,19}$/;
type Bad = (message: string) => never;

function readOutpoint(value: unknown, bad: Bad): Outpoint | null {
  if (value === null || value === undefined) return null;
  const outpoint = value as Partial<Outpoint> | null;
  if (!outpoint || typeof outpoint !== "object" || !isHex32(outpoint.txid) || !Number.isSafeInteger(outpoint.vout) || outpoint.vout! < 0) bad("an outpoint of the state file is not valid");
  return { txid: outpoint.txid, vout: outpoint.vout! };
}

function readLine(value: unknown, bad: Bad, wallet: string): { startGen: string } | null {
  if (value === null || value === undefined) return null;
  const line = value as { startGen?: unknown } | null;
  if (!line || typeof line !== "object" || typeof line.startGen !== "string" || !GEN.test(line.startGen) || BigInt(line.startGen) > 2n ** 63n - 1n) bad(`the ${wallet} line of the state file is not valid`);
  return { startGen: line.startGen };
}

function readRecorded(value: unknown, bad: Bad): RecordedTx[] {
  if (!Array.isArray(value)) bad("the transactions of the state file are not a list");
  return value.map((row) => {
    const record = row as Partial<RecordedTx> | null;
    if (!record || typeof record !== "object" || !Number.isSafeInteger(record.step) || record.step! < 0
      || !(["issuer", "amy", "ben"] as const).includes(record.wallet as WalletName) || typeof record.action !== "string"
      || !isHex32(record.txid)) bad("a recorded transaction of the state file is not valid");
    return { step: record.step!, wallet: record.wallet as WalletName, action: record.action, txid: record.txid };
  });
}

function readPending(value: unknown, bad: Bad): Pending | null {
  if (value === null || value === undefined) return null;
  const pending = value as Record<string, unknown> | null;
  if (!pending || typeof pending !== "object") bad("the pending record of the state file is not valid");
  const common = (): void => {
    if (!Number.isSafeInteger(pending.step) || (pending.step as number) < 1 || !isHex32(pending.txid) || !Number.isSafeInteger(pending.broadcastAt)
      || (pending.broadcast !== "accepted" && pending.broadcast !== "unclear")) bad("the pending record of the state file is not valid");
  };
  if (pending.kind === "move") {
    common();
    if (!(["issuer", "amy", "ben"] as const).includes(pending.wallet as WalletName) || typeof pending.action !== "string" || !STEP_ACTIONS.includes(pending.action as StepAction)) bad("the pending move names no known wallet and action");
    const successor = pending.successor as { gen?: unknown; owner?: unknown } | undefined;
    if (!successor || typeof successor.gen !== "string" || !GEN.test(successor.gen) || !isHex32(successor.owner)) bad("the pending move does not record its planned successor");
    return {
      kind: "move", step: pending.step as number, wallet: pending.wallet as WalletName, action: pending.action as StepAction, txid: pending.txid as string,
      broadcast: pending.broadcast as "accepted" | "unclear", spent: readOutpoint(pending.spent, bad)!, broadcastAt: pending.broadcastAt as number,
      successor: { gen: successor.gen, owner: successor.owner }, watch: pending.watch as WatchState,
    };
  }
  if (pending.kind === "deposit") {
    common();
    const watch = pending.watch as Partial<DepositWatch> | undefined;
    if (!isHex32(pending.owner) || !Number.isSafeInteger(pending.minConfirmations) || (pending.minConfirmations as number) < 1
      || !watch || watch.version !== 1 || (watch.status !== "pending" && watch.status !== "applied")) bad("the pending deposit does not record its watch");
    return {
      kind: "deposit", step: pending.step as number, txid: pending.txid as string, broadcast: pending.broadcast as "accepted" | "unclear", broadcastAt: pending.broadcastAt as number,
      owner: pending.owner as string, minConfirmations: pending.minConfirmations as number, watch: watch as DepositWatch,
    };
  }
  return bad("the pending record of the state file names no known kind");
}

/** The state file, read strictly. Anything that is not exactly a version-1 state file is refused. */
export function parseState(text: string): StateFile {
  function bad(message: string): never {
    return refuse("STATE", `${message}; the state file is refused, not read as empty. Recover from the chain with --genesis <deposit txid>`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    bad("the state file is not JSON");
  }
  const state = value as Partial<StateFile> | null;
  if (!state || typeof state !== "object" || Array.isArray(state) || state.format !== "g3-rehearsal-state" || state.version !== 1) bad("the file is not a version-1 G3 rehearsal state file");
  if (state.genesisTxid !== null && !isHex32(state.genesisTxid)) bad("the genesis transaction id of the state file is not valid");
  if (!Number.isSafeInteger(state.nextStep) || state.nextStep! < 1) bad("the step counter of the state file is not valid");
  const lines = state.lines as Partial<StateFile["lines"]> | undefined;
  if (!lines) bad("the state file has no line bindings");
  return {
    format: "g3-rehearsal-state", version: 1, genesisTxid: state.genesisTxid ?? null, box: readOutpoint(state.box, bad),
    lines: { amy: readLine(lines.amy, bad, "amy"), ben: readLine(lines.ben, bad, "ben") },
    nextStep: state.nextStep!, pending: readPending(state.pending, bad), transactions: readRecorded(state.transactions, bad),
  };
}

// ---- writes -------------------------------------------------------------------------------------------------

/** A file is replaced whole or not at all: written beside, flushed, then renamed over. */
export function writeAtomic(path: string, data: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    if (typeof data === "string") writeSync(fd, data, null, "utf8");
    else writeSync(fd, data);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      /* nothing to clean */
    }
    throw error;
  }
  closeSync(fd);
  renameSync(temp, path);
}

/** The workdir of a command: its state, its evidence and the files the commands share. */
export class Store {
  state: StateFile;
  /** True when a damaged state file was set aside because the command rebuilds it from the chain. */
  readonly discarded: boolean;

  private constructor(readonly dir: string, state: StateFile, private evidence: EvidenceRow[], discarded: boolean) {
    this.state = state;
    this.discarded = discarded;
  }

  /**
   * Opens the workdir. A missing state file is a rehearsal that has not started; a damaged one is
   * refused, so that "not knowing where the Box is" stops a move instead of restarting one. Only a
   * command that rebuilds the state from the chain (`--genesis`) may set a damaged file aside.
   */
  static open(dir: string, options: { recover?: boolean } = {}): Store {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, STATE_FILE);
    if (!existsSync(path)) return new Store(dir, freshState(), readEvidence(dir), false);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (!options.recover) return refuse("STATE", `the state file at ${path} could not be read (${(error as Error).message})`);
      return new Store(dir, freshState(), readEvidence(dir), true);
    }
    try {
      return new Store(dir, parseState(text), readEvidence(dir), false);
    } catch (error) {
      if (!options.recover || !(error instanceof HarnessRefused)) throw error;
      return new Store(dir, freshState(), readEvidence(dir), true);
    }
  }

  save(): void {
    writeAtomic(join(this.dir, STATE_FILE), `${JSON.stringify(this.state, null, 2)}\n`);
  }

  /** Adds one evidence row (and rewrites the summary from all rows). Returns the row's index. */
  addRow(row: EvidenceRow): number {
    this.evidence.push(row);
    this.writeEvidence();
    return this.evidence.length - 1;
  }

  /** Replaces a row that a later moment of the same command completed. Unknown index: ignored. */
  updateRow(index: number | null, row: EvidenceRow): void {
    if (index === null || !this.evidence[index]) return;
    this.evidence[index] = row;
    this.writeEvidence();
  }

  private writeEvidence(): void {
    writeAtomic(join(this.dir, EVIDENCE_FILE), `${JSON.stringify(this.evidence, null, 2)}\n`);
    writeAtomic(join(this.dir, SUMMARY_FILE), renderSummary(this.evidence));
  }
}

function readEvidence(dir: string): EvidenceRow[] {
  const path = join(dir, EVIDENCE_FILE);
  if (!existsSync(path)) return [];
  try {
    const rows: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(rows)) throw new Error("not a list");
    return rows as EvidenceRow[];
  } catch {
    return refuse("EVIDENCE", `the evidence file at ${path} could not be read; it is not overwritten`);
  }
}

// ---- evidence ------------------------------------------------------------------------------------------------

/** One recorded attempt: public facts only. Big numbers are decimal strings. */
export interface EvidenceRow {
  /** 1, 2, 3 ... in the order the steps were signed; 0 for the fund-split payment. */
  step: number;
  wallet: WalletName;
  action: string;
  /** When this command started. */
  startedAt: string;
  /** The generation the Box had before, and has after, this step. */
  generationBefore: string | null;
  generationAfter: string | null;
  txid: string | null;
  bytes: number | null;
  feeSats: string | null;
  /** The fee in sats per transaction byte, to three decimals. */
  satsPerByte: string | null;
  /** The Box output this step spent. */
  spentOutpoint: string | null;
  /** The P2PKH output that paid the fee. */
  feeOutpoint: string | null;
  /** The derived one-time key that signed (owner moves), and the message digest it signed. */
  signingKeyId: string | null;
  messageDigest: string | null;
  /** "ACCEPTED", "REJECTED <error>", or "not run" (nothing was built to check). */
  vm: string;
  /** accepted / rejected / unclear: what the one and only broadcast came to; null: nothing was sent. */
  broadcastOutcome: "accepted" | "rejected" | "unclear" | null;
  /** The adapter's own text about the broadcast. */
  broadcastText: string | null;
  /** When the node first showed the transaction. */
  firstSeenAt: string | null;
  blockHeight: number | null;
  blockHash: string | null;
  confirmations: number | null;
  watchStatus: string | null;
  watchNote: string | null;
  /** Rule D22 (a move ends the listing): the successor's price and seller hash, read from the chain after `applied`. */
  d22: null | { wasListed: boolean; priceAfter: string; sellerHashAfter: string; listingEnded: boolean };
  /** The key ledger's state for the signing key when this command ended. */
  ledgerState: string | null;
  /** "applied", or where the step stopped (the lettered step of README.md). */
  outcome: string;
  reason: string | null;
  explorerUrl: string | null;
}

export function blankRow(wallet: WalletName, action: string, startedAt: string): EvidenceRow {
  return {
    step: 0, wallet, action, startedAt, generationBefore: null, generationAfter: null, txid: null, bytes: null, feeSats: null, satsPerByte: null,
    spentOutpoint: null, feeOutpoint: null, signingKeyId: null, messageDigest: null, vm: "not run", broadcastOutcome: null, broadcastText: null,
    firstSeenAt: null, blockHeight: null, blockHash: null, confirmations: null, watchStatus: null, watchNote: null, d22: null, ledgerState: null,
    outcome: "stopped", reason: null, explorerUrl: null,
  };
}

export function feeRateText(feeSats: bigint, bytes: number): string {
  const thousandths = bytes > 0 ? (feeSats * 1000n) / BigInt(bytes) : 0n;
  return `${thousandths / 1000n}.${(thousandths % 1000n).toString().padStart(3, "0")}`;
}

const COLUMNS: [keyof EvidenceRow, string][] = [
  ["step", "Step"], ["wallet", "Wallet"], ["action", "Action"], ["generationBefore", "Gen before"], ["generationAfter", "Gen after"], ["txid", "txid"],
  ["bytes", "Bytes"], ["feeSats", "Fee (sats)"], ["satsPerByte", "sat/B"], ["spentOutpoint", "Spent outpoint"], ["feeOutpoint", "Fee outpoint"],
  ["signingKeyId", "Signing key ID"], ["messageDigest", "Message digest"], ["vm", "Script VM"], ["broadcastOutcome", "Broadcast"], ["broadcastText", "Broadcast text"],
  ["firstSeenAt", "First seen"], ["blockHeight", "Block height"], ["blockHash", "Block hash"], ["confirmations", "Confirmations"], ["watchStatus", "Watch"],
  ["d22", "D22 (a move ends the listing)"], ["ledgerState", "Key ledger"], ["outcome", "Outcome"], ["reason", "Stopped at / note"], ["explorerUrl", "Explorer"],
];

function cell(row: EvidenceRow, key: keyof EvidenceRow): string {
  const value = row[key];
  const text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

/** The same rows as a table, one line per row. */
export function renderSummary(rows: readonly EvidenceRow[]): string {
  const head = COLUMNS.map(([, title]) => title);
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    "# G3 testnet rehearsal - summary",
    "",
    "The same rows as `evidence.json`. Big numbers are decimal strings; an empty cell is a fact this step did not have.",
    "",
    line(head),
    line(COLUMNS.map(() => "---")),
    ...rows.map((row) => line(COLUMNS.map(([key]) => cell(row, key)))),
    "",
  ].join("\n");
}

// ---- the password file --------------------------------------------------------------------------------------

function generatedPassphrase(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * The password file: one line, read as NFKC. With `create` a missing file gets a random passphrase
 * (written once, never shown); without it a missing or empty file is refused.
 */
export function readPasswordFile(path: string, create: boolean): { password: string; created: boolean } {
  if (!existsSync(path)) {
    if (!create) return refuse("PASSWORD", `there is no password file at ${path}`);
    const password = generatedPassphrase();
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${password}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      return refuse("PASSWORD", `the password file could not be created at ${path} (${(error as Error).message})`);
    }
    return { password, created: true };
  }
  if (!statSync(path).isFile()) return refuse("PASSWORD", `${path} is not a file`);
  const password = readFileSync(path, "utf8").replace(/\r?\n$/, "").normalize("NFKC");
  if (password.length === 0) return refuse("PASSWORD", `the password file at ${path} is empty`);
  return { password, created: false };
}
