// What the commands share: one command's view of the chain, the template and the workdir; the wallets
// a command opened; and the follow-up of a move that was signed and sent but is not applied yet.
import { existsSync } from "node:fs";
import { Transaction } from "@bsv/sdk";
import { isHex32 } from "../../../src/boxsv/core/bytes";
import { parseChainTransaction, shortId, startWatch, watchSpend, type TxStatus, type WatchState } from "../../../src/boxsv/core/chain";
import { matchBoxLine, type BoxOwnerOutput } from "../../../src/boxsv/core/derive";
import { type BoxTemplate } from "../../../src/boxsv/core/state";
import { type VmResult } from "../../../src/boxsv/core/test-support/chain";
import { openWallet, type OpenedWallet, type WalletName } from "./backup";
import { boxOutputsOf, walkBox } from "./chain";
import { BOX_ID, loadRehearsalTemplate } from "./collection";
import { HarnessRefused, openNode, type Deps, type Node } from "./node";
import { Store, type Pending, type PendingDeposit, type PendingMove } from "./store";

/** Step (g): a built transaction run against the pinned contract. Tests hand in a scripted one. */
export type VmChecker = (txHex: string, parentsHex: string[]) => VmResult;

export interface Io {
  deps: Deps;
  out: (line: string) => void;
  err: (line: string) => void;
  vm?: VmChecker;
  /** The chain network. `test` only; anything else is refused before a single request is made. */
  network?: string;
}

export interface Result {
  exit: number;
  ok: boolean;
}

export interface CommonArgs {
  workdir: string;
  passwordFile: string;
}

/** The letters of a step's order; a refusal says where it stopped. */
export const STAGES = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] as const;

/** A step that stopped before the next letter of its order. Nothing was sent unless the message says so. */
export class Stopped extends Error {
  constructor(readonly at: string, message: string) {
    super(message);
    this.name = "Stopped";
  }
}

export function stop(at: string, message: string): never {
  throw new Stopped(at, message);
}

export function refuseArgument(message: string): never {
  throw new HarnessRefused("ARGUMENT", message);
}

export function iso(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString();
}

/** One command's view of the chain, the template and the workdir. */
export class Session {
  readonly node: Node;
  readonly template: BoxTemplate;
  readonly store: Store;

  /** `recover`: the command rebuilds the state file from the chain (--genesis), so a damaged one is set aside. */
  constructor(readonly io: Io, workdir: string, recover = false) {
    // The network is refused first: nothing is read, opened or written on any other chain.
    this.node = openNode(io.deps, { network: io.network });
    this.template = loadRehearsalTemplate();
    if (!existsSync(workdir)) refuseArgument(`there is no workdir at ${workdir}: run init first`);
    this.store = Store.open(workdir, { recover });
  }

  say(line: string): void {
    this.io.out(line);
  }
}

/** The wallets one command opened. All are destroyed (seeds zeroed) when the command ends. */
export class Wallets {
  password = "";
  private readonly opened: OpenedWallet[] = [];

  constructor(private readonly workdir: string) {}

  async open(wallet: WalletName): Promise<OpenedWallet> {
    const opened = await openWallet(this.workdir, wallet, this.password);
    this.opened.push(opened);
    return opened;
  }

  destroy(): void {
    for (const wallet of this.opened) wallet.destroy();
  }
}

// ---- following a move that was sent and is not applied yet --------------------------------------------------

export type PendingStep =
  | { kind: "applied"; note: string; height: number | null; confirmations: number | null }
  | { kind: "waiting"; note: string }
  | { kind: "failed"; note: string };

/** An applied move: the Box is where the chain located its successor. */
function applyMove(session: Session, pending: PendingMove, watch: WatchState): void {
  const located = watch.located!;
  const state = session.store.state;
  state.box = { txid: located.txid, vout: located.vout };
  // A claim moves the Box onto the claimant's line of keys: from here on its key index counts from this generation.
  if (pending.action === "claim" && (pending.wallet === "amy" || pending.wallet === "ben")) {
    state.lines[pending.wallet] = { startGen: pending.successor.gen };
  }
  state.nextStep = pending.step + 1;
  state.pending = null;
  session.store.save();
}

function applyDeposit(session: Session, pending: PendingDeposit, watch: PendingDeposit["watch"]): void {
  const state = session.store.state;
  state.genesisTxid = pending.txid;
  state.box = { txid: pending.txid, vout: watch.located!.vout };
  state.lines.amy = { startGen: "0" };
  state.nextStep = pending.step + 1;
  state.pending = null;
  session.store.save();
}

/**
 * The deposit's watch, ONE poll. `startWatch`/`watchSpend` follow a SPEND of a Box output and refuse a
 * generation-0 successor, so the transaction that creates the Box is followed by its own standing, with
 * the same rule: applied only when it is in a block with the needed confirmations and carries the Box
 * exactly as planned (generation 0, at amy's first key), read from bytes proven to hash to its id.
 */
async function depositWatchStep(session: Session, pending: PendingDeposit): Promise<{ record: PendingDeposit["watch"]; applied: boolean }> {
  const now = session.io.deps.now();
  const before = pending.watch;
  const waiting = (patch: Partial<PendingDeposit["watch"]>, note: string): { record: PendingDeposit["watch"]; applied: false } => (
    { record: { ...before, ...patch, steps: before.steps + 1, lastStepAt: now, note }, applied: false }
  );
  let status: TxStatus;
  try {
    status = await session.node.reader.txStatus(pending.txid);
  } catch (error) {
    // For a transaction that is not in a block the node's detail answer carries no confirmation count,
    // which the adapter cannot read. The observer saw whether the node knows the transaction at all.
    if (session.node.log.firstSeenOf(pending.txid) !== null) {
      return waiting({ seenAt: before.seenAt ?? now }, "Seen: the node knows the deposit, which is not in a block yet.");
    }
    throw error;
  }
  if (!status.confirmed) {
    if (status.exists) return waiting({ seenAt: before.seenAt ?? now }, "Seen: the node knows the deposit, which is not in a block yet.");
    return waiting({}, "Not seen yet: the node does not know the deposit.");
  }
  const confirmations = status.confirmations ?? 0;
  if (confirmations < pending.minConfirmations) {
    return waiting(
      { seenAt: before.seenAt ?? now, confirmedAt: before.confirmedAt ?? now, height: status.height ?? null, confirmations },
      `Seen, and in a block at height ${status.height}: ${confirmations} of the ${pending.minConfirmations} confirmations needed.`,
    );
  }
  let tx: Transaction;
  try {
    tx = parseChainTransaction(await session.node.reader.fetchTxHex(pending.txid), pending.txid);
  } catch (error) {
    if (error instanceof HarnessRefused) throw error;
    return waiting({ seenAt: before.seenAt ?? now, confirmedAt: before.confirmedAt ?? now, height: status.height ?? null, confirmations },
      `The deposit is confirmed (${confirmations} confirmations) but could not be read to locate the Box. Nothing was applied; check again.`);
  }
  const found = boxOutputsOf(tx, pending.txid, session.template, BOX_ID);
  if (found.length !== 1) {
    throw new HarnessRefused("PENDING", `the confirmed deposit ${pending.txid} carries ${found.length} outputs that are Box 1 of the pinned collection: the Box is not where the deposit said it would be. Nothing was applied`);
  }
  const box = found[0]!;
  if (box.state.gen !== 0n || box.state.owner !== pending.owner) {
    throw new HarnessRefused("PENDING", `output ${box.vout} of the confirmed deposit ${pending.txid} is the Box at generation ${box.state.gen}, owner ${shortId(box.state.owner)}, where generation 0 at owner ${shortId(pending.owner)} was planned. Nothing was applied`);
  }
  const satoshis = box.satoshis.toString();
  return {
    applied: true,
    record: {
      ...before, status: "applied", seenAt: before.seenAt ?? now, confirmedAt: before.confirmedAt ?? now, height: status.height ?? null, confirmations,
      located: { txid: pending.txid, vout: box.vout, satoshis, scriptHex: box.scriptHex }, steps: before.steps + 1, lastStepAt: now,
      note: `Applied: Box 1 is at ${pending.txid}:${box.vout}, ${satoshis} sats, generation 0, in block ${status.height} with ${confirmations} confirmations.`,
    },
  };
}

/**
 * ONE step of the watch of a move or a deposit that was sent and is not applied yet. The record in the
 * state file is replaced by whatever this step found. A reader that throws decides nothing: the error
 * is passed on and the record stays as it was.
 */
export async function pendingStep(session: Session, pending: Pending): Promise<PendingStep> {
  if (pending.kind === "move") {
    const step = await watchSpend(session.node.reader, pending.watch, { now: session.io.deps.now(), template: session.template });
    pending.watch = step.state;
    session.store.save();
    if (step.kind === "applied") {
      applyMove(session, pending, step.state);
      return { kind: "applied", note: step.reason, height: step.state.height, confirmations: step.state.confirmations };
    }
    if (step.kind === "failed") return { kind: "failed", note: `${step.state.status}: ${step.reason}` };
    return { kind: "waiting", note: `${step.state.status}: ${step.state.note}` };
  }
  const watch = await depositWatchStep(session, pending);
  pending.watch = watch.record;
  session.store.save();
  if (watch.applied) {
    applyDeposit(session, pending, watch.record);
    return { kind: "applied", note: watch.record.note, height: watch.record.height, confirmations: watch.record.confirmations };
  }
  return { kind: "waiting", note: `${watch.record.status}: ${watch.record.note}` };
}

/** For a command that would sign next: the previous move must be applied. Anything else stops here. */
export async function settlePending(session: Session): Promise<void> {
  const pending = session.store.state.pending;
  if (!pending) return;
  const one = await pendingStep(session, pending);
  const action = pending.kind === "deposit" ? "deposit" : pending.action;
  if (one.kind === "applied") {
    session.say(`the previous step (${pending.step}, ${action}, ${shortId(pending.txid)}) is now applied: ${one.note}`);
    return;
  }
  if (one.kind === "failed") {
    stop("b", `the previous move (step ${pending.step}, ${action}, ${pending.txid}) ended as ${one.note} Nothing is signed for this Box again by this harness. Where the Box is on the chain is read independently of this record with: status --genesis <deposit txid>`);
  }
  stop("b", `the previous step (step ${pending.step}, ${action}, ${pending.txid}) is not applied yet (${one.note}). Nothing is signed until it is: run this command again later, or read status.`);
}

/**
 * The lost-device drill: with the three backups and the password, everything is recovered from the
 * chain. Walks the Box from the deposit transaction, binds amy's and ben's key lines by compare only
 * (`matchBoxLine`: never reveal, never sign) and rebuilds the state file. A pending record is dropped:
 * the chain says where the Box is, and the key ledger still keeps a key from being signed twice.
 */
export async function recoverFromGenesis(session: Session, genesis: string, wallets: Wallets): Promise<void> {
  if (!isHex32(genesis)) refuseArgument("--genesis must be the deposit transaction id (64 hex characters)");
  const state = session.store.state;
  if (state.genesisTxid !== null && state.genesisTxid !== genesis) {
    refuseArgument(`the state file records ${state.genesisTxid} as the deposit; ${genesis} is another transaction`);
  }
  const walk = await walkBox(session.node.reader, { txid: genesis, vout: 0 }, session.template, BOX_ID);
  const first = walk.outputs[0]!;
  if (first.state.gen !== 0n) {
    refuseArgument(`output 0 of ${genesis} is the Box at generation ${first.state.gen}, not a deposit (generation 0)`);
  }
  const current = walk.current;
  const history: BoxOwnerOutput[] = walk.outputs.map((output) => ({ keyId: output.state.owner, gen: output.state.gen }));
  const amy = await wallets.open("amy");
  const ben = await wallets.open("ben");
  const bind = (wallet: string, boxSeed: Uint8Array): { startGen: string } | null => {
    const match = matchBoxLine(boxSeed, history, [0]);
    if (match.kind === "conflict") refuseArgument(`the Box's history shows ${wallet}'s receive key more than once: the key was consumed by its first stay`);
    return match.kind === "held" ? { startGen: match.startGen.toString() } : null;
  };
  const lines = { amy: bind("amy", amy.boxSeed!), ben: bind("ben", ben.boxSeed!) };
  Object.assign(state, {
    genesisTxid: genesis,
    box: { txid: current.txid, vout: current.vout },
    lines,
    nextStep: Number(current.state.gen) + 2,
    pending: null,
    transactions: walk.outputs.map((output, index) => ({
      step: index + 1,
      wallet: (index === 0 ? "issuer" : lines.ben !== null && BigInt(lines.ben.startGen) <= BigInt(index) ? "ben" : "amy") as WalletName,
      action: index === 0 ? "deposit" : "(recovered)",
      txid: output.txid,
    })),
  });
  session.store.save();
  if (session.store.discarded) session.say("the state file was damaged and could not be read: it is replaced by what the chain shows");
  session.say(`recovered from the chain: ${walk.outputs.length} output(s) of Box 1 since the deposit; the Box is at ${shortId(current.txid)}:${current.vout}, generation ${current.state.gen}`);
  session.say(`key lines: amy ${lines.amy ? `holds the Box since generation ${lines.amy.startGen}` : "does not hold the Box"}; ben ${lines.ben ? `holds the Box since generation ${lines.ben.startGen}` : "does not hold the Box"}`);
}

/** Starts the watch of an owner move or a claim: the record every later step is checked against. */
export function watchOf(pending: { boxId: string; spent: { txid: string; vout: number }; txid: string; successor: { gen: bigint; owner: string }; broadcastAt: number; minConfirmations: number }): WatchState {
  return startWatch({
    boxId: pending.boxId, spent: pending.spent, txid: pending.txid,
    successor: { gen: pending.successor.gen, owner: pending.successor.owner }, broadcastAt: pending.broadcastAt,
    config: { minConfirmations: pending.minConfirmations },
  });
}
