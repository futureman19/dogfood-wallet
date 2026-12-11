// step and status: the commands that move the Box and read where it is.
//
// A step never leaves this order (README.md has the same letters):
//
//   a  open the backup file with the password
//   b  read the Box's current outpoint: from the state file, or by walking the chain from the deposit
//      transaction id with the spent lookup (--genesis: the lost-device drill)
//   c  fetch the transaction that holds the Box, check that it hashes to its id, parse the Box output
//      with parseBoxScript + recogniseBox (an official Box of the pinned collection) and read its state
//   d  chain gate: the outpoint is answered UNSPENT and the transaction holding it has the needed
//      confirmations; for an owner action the on-chain owner must be the key this wallet derives
//   e  fee input: the largest confirmed P2PKH output of the wallet's own key (never a 1-sat output,
//      never a Box-shaped output, never one the chain does not answer `unspent`); 1 sat per byte; at
//      least 1,000 sats of change
//   f  build with the wallet core's own executors (executeGenesis / executeOwnerMove / executeClaim)
//   g  run the built transaction against the pinned contract in the Script VM; not ACCEPTED: stop
//   h  read the outpoint once more, broadcast exactly once, then release the ledger grant
//   i  watch (startWatch + watchSpend) until applied, a terminal failure, or the timeout
//   j  append one evidence row
//
// Nothing here can send a transaction twice: the pending record is written BEFORE the bytes leave, a
// later command finds it and only ever follows it, and a one-time key is signed under the core's ledger.
import { Transaction } from "@bsv/sdk";
import { isHex20, ZERO20 } from "../../../src/boxsv/core/bytes";
import { executeClaim, executeGenesis, executeOwnerMove, MIN_CHANGE_SATS, quoteMove, type BoxReceipt, type Funding, type SettledFunding } from "../../../src/boxsv/core/build";
import { ChainError, shortId } from "../../../src/boxsv/core/chain";
import { deriveBoxKey, deriveKeyId } from "../../../src/boxsv/core/derive";
import { KeyLedger, type LedgerGrant } from "../../../src/boxsv/core/ledger";
import { planMove, type GenesisRequest, type MoveRequest, type WalletPolicy } from "../../../src/boxsv/core/plan";
import { verifyInVm } from "../../../src/boxsv/core/test-support/chain";
import type { WalletName } from "./backup";
import { describeBox, readBox, walkBox, type ChainBox } from "./chain";
import {
  ADD_VALUE_SATS, BOX_ID, DEPOSIT_SATS, FEE_RATE, LIST_PRICE_SATS, MAX_FEE_SATS, POLICY_NETWORK, RESEAL_MANIFEST_TEXT,
  SEAL_MANIFEST_TEXT, WATCH_POLL_MS, WITHDRAW_SATS, explorerTx, manifestOf,
} from "./collection";
import { chooseFeeInput } from "./fund";
import { HarnessRefused, describeError } from "./node";
import {
  STAGES, Session, Stopped, Wallets, iso, pendingStep, recoverFromGenesis, settlePending, stop, watchOf,
  type CommonArgs, type Io, type PendingStep, type Result,
} from "./session";
import { OWNER_ACTIONS, blankRow, feeRateText, readPasswordFile, type PendingDeposit, type PendingMove, type StepAction } from "./store";

export interface StepArgs extends CommonArgs {
  wallet: WalletName;
  action: StepAction;
  amount?: bigint;
  toHash160?: string;
  genesis?: string;
  minConfirmations: number;
  watchTimeoutMs: number;
}

export interface StatusArgs extends CommonArgs {
  genesis?: string;
}

const AMOUNT_ACTIONS: readonly StepAction[] = ["list", "withdraw", "addValue"];
const PAYEE_ACTIONS: readonly StepAction[] = ["list", "withdraw"];

function checkFlags(args: StepArgs): void {
  if (args.amount !== undefined && !AMOUNT_ACTIONS.includes(args.action)) stop("a", `--amount is not an argument of ${args.action}`);
  if (args.amount !== undefined && args.amount < 1n) stop("a", "--amount must be a whole number of sats, at least 1");
  if (args.toHash160 !== undefined && !PAYEE_ACTIONS.includes(args.action)) stop("a", `--to-hash160 is not an argument of ${args.action}`);
  if (args.toHash160 !== undefined && (!isHex20(args.toHash160) || args.toHash160 === "00".repeat(20))) stop("a", "--to-hash160 must be 20 bytes of hex, not zero");
}

/** The journey values of the rehearsal. `--amount` and `--to-hash160` override list, withdraw and addValue. */
function journeyParams(args: StepArgs, ownHash160: string): Partial<MoveRequest> {
  const payHash160 = args.toHash160 ?? ownHash160;
  switch (args.action) {
    case "seal":
      return { manifestHash: manifestOf(SEAL_MANIFEST_TEXT) };
    case "reseal":
      return { manifestHash: manifestOf(RESEAL_MANIFEST_TEXT) };
    case "list":
      return { amount: args.amount ?? LIST_PRICE_SATS, payHash160 };
    case "withdraw":
      return { amount: args.amount ?? WITHDRAW_SATS, payHash160 };
    case "addValue":
      return { amount: args.amount ?? ADD_VALUE_SATS };
    default:
      return {};
  }
}

function outpointOf(box: ChainBox): { txid: string; vout: number; satoshis: bigint; scriptHex: string } {
  return { txid: box.txid, vout: box.vout, satoshis: box.satoshis, scriptHex: box.scriptHex };
}

/** One transition of the Box, in the strict order a to j. */
export async function stepCommand(args: StepArgs, io: Io): Promise<Result> {
  const session = new Session(io, args.workdir, args.action !== "deposit" && args.genesis !== undefined);
  const say = session.say.bind(session);
  const row = blankRow(args.wallet, args.action, iso(io.deps.now())!);
  const state = session.store.state;
  const wallets = new Wallets(args.workdir);
  let stage = 0;
  let ledger: KeyLedger | null = null;
  let grant: LedgerGrant | null = null;
  let released = false;
  try {
    // ---- (a) open the backup file with the password
    wallets.password = readPasswordFile(args.passwordFile, false).password;
    checkFlags(args);
    const actor = await wallets.open(args.wallet);
    if (args.wallet === "issuer" ? args.action !== "deposit" : args.action === "deposit") {
      stop("a", args.wallet === "issuer" ? "the issuer wallet only deposits: it holds no Box key" : `deposit is the issuer's action, not ${args.wallet}'s`);
    }
    if (args.action === "deposit" && args.genesis !== undefined) {
      stop("a", "--genesis is not used with deposit: the deposit is the genesis transaction the other steps recover from");
    }
    // ---- (b) where the Box is
    stage = 1;
    await settlePending(session);
    if (args.action !== "deposit" && args.genesis !== undefined) await recoverFromGenesis(session, args.genesis, wallets);
    if (args.action === "deposit") {
      if (state.genesisTxid !== null) stop("b", `Box 1 was already deposited (${state.genesisTxid}). Nothing is deposited twice`);
    } else if (state.box === null) {
      stop("b", "the state file does not record where the Box is. Nothing is signed. Recover from the chain with --genesis <deposit txid>");
    }
    row.step = state.nextStep;
    say(`step ${row.step}: ${args.wallet} ${args.action}`);
    // ---- (c) read the Box from the chain
    stage = 2;
    let box: ChainBox | null = null;
    if (args.action !== "deposit") {
      box = await readBox(session.node.reader, state.box!, session.template, BOX_ID);
      row.generationBefore = box.state.gen.toString();
      say(`box: ${shortId(box.txid)}:${box.vout} - ${describeBox(box)}`);
    }
    // ---- (d) the chain gate
    stage = 3;
    const min = args.minConfirmations;
    if (box) {
      const spend = await session.node.reader.outpointSpendStatus(box.txid, box.vout);
      if (spend !== "unspent") {
        const hint = spend === "spent" ? "; if another transaction already moved the Box, recover with: status --genesis <deposit txid>" : "";
        stop("d", `the chain does not answer that the Box output ${shortId(box.txid)}:${box.vout} is unspent (answer: ${spend})${hint}. Nothing was signed`);
      }
      const status = await session.node.reader.txStatus(box.txid);
      if (!status.confirmed) stop("d", `the transaction holding the Box (${shortId(box.txid)}) is ${status.exists?'known to the node, not in a block yet':'not known to the node'}. Nothing was signed`);
      const confirmations = status.confirmations ?? 0;
      if (confirmations < min) {
        stop("d", `the transaction holding the Box has ${confirmations} confirmation${confirmations === 1 ? "" : "s"}; ${min} are needed before anything is signed. Nothing was signed`);
      }
      say(`chain gate: the Box output is unspent; the transaction holding it has ${confirmations} confirmations, block ${status.height}`);
    }
    // The one-time protection after a device loss: the key this wallet derives for the Box's generation
    // must be the key the chain shows as the owner, or this wallet does not hold the Box.
    let ownerKeyId: string | null = null;
    let keyIndex = 0;
    if (box && OWNER_ACTIONS.includes(args.action)) {
      const line = state.lines[args.wallet as "amy" | "ben"];
      if (line === null) stop("d", `${args.wallet}'s key line does not hold the Box: it never received it, or it no longer holds it. Nothing was signed`);
      if (box.state.gen < BigInt(line.startGen)) stop("d", "the state file's line binding is behind the Box's generation. Recover with --genesis <deposit txid>");
      keyIndex = Number(box.state.gen - BigInt(line.startGen));
      ownerKeyId = deriveKeyId(actor.boxSeed!, 0, keyIndex);
      if (ownerKeyId !== box.state.owner) {
        stop("d", `the key ${args.wallet} derives for generation ${box.state.gen} (key ${keyIndex} of its line, ${shortId(ownerKeyId)}) is not the Box's on-chain owner (${shortId(box.state.owner)}): this wallet does not hold the Box. Nothing was signed`);
      }
      say(`owner key: ${ownerKeyId} (key ${keyIndex} of ${args.wallet}'s line) is the Box's on-chain owner`);
    }
    // ---- (e) the fee input
    stage = 4;
    const choice = await chooseFeeInput(session.node.reader, session.node.fetch, actor.key, actor.address);
    for (const line of choice.skipped) say(`fee input skipped: ${line}`);
    const coin = choice.coin;
    row.feeOutpoint = `${coin.txid}:${coin.vout}`;
    say(`fee input: ${shortId(coin.txid)}:${coin.vout} (${coin.value} sats, a confirmed P2PKH output of ${args.wallet})`);
    // ---- (f) build with the wallet core's own executors
    stage = 5;
    const policy: WalletPolicy = { network: POLICY_NETWORK };
    const funding: Funding = {
      quote: { rate: FEE_RATE, maxFeeSats: MAX_FEE_SATS }, input: { source: coin.tx, outputIndex: coin.vout }, key: actor.key, changeHash160: actor.hash160,
    };
    let request: MoveRequest | GenesisRequest;
    if (args.action === "deposit") {
      const amy = await wallets.open("amy");
      request = { action: "deposit", boxId: BOX_ID, ownerKeyId: deriveKeyId(amy.boxSeed!, 0, 0), satoshis: DEPOSIT_SATS };
    } else if (args.action === "claim") {
      request = { action: "claim", box: outpointOf(box!), targetKeyId: deriveKeyId(actor.boxSeed!, 0, 0) };
    } else {
      // transfer moves the Box to the same wallet's next key; every owner action rotates the key.
      request = { action: args.action, box: outpointOf(box!), targetKeyId: deriveKeyId(actor.boxSeed!, 0, keyIndex + 1), ...journeyParams(args, actor.hash160) };
    }
    const decision = planMove(request, session.template, policy);
    if (!decision.ok) stop("f", `the wallet policy refused the plan: ${decision.message}`);
    const plan = decision.plan;
    let settled: SettledFunding;
    try {
      settled = quoteMove(plan, session.template, box ? box.tx : null, funding);
    } catch (error) {
      stop("e", `${describeError(error)} The fee input ${shortId(coin.txid)}:${coin.vout} carries ${coin.value} sats. Nothing was signed`);
    }
    // The rehearsal keeps its rule where the core is more permissive: the core sends a change-less
    // transaction whose whole input is the fee; here the input must pay the fee AND 1,000 sats of change.
    // What the plan costs with a change output is the core's own quote, on a fee input that leaves one.
    if (!settled.changeOutput) {
      const rich = Transaction.fromHex(coin.hex);
      rich.outputs[coin.vout]!.satoshis = Number(coin.value + 1_000_000n);
      const withChange = quoteMove(plan, session.template, box ? box.tx : null, { ...funding, input: { source: rich, outputIndex: coin.vout } });
      stop("e", `the fee input ${shortId(coin.txid)}:${coin.vout} (${coin.value} sats) cannot pay the fee plus 1,000 sats change: the transaction needs at least ${withChange.feeSats + MIN_CHANGE_SATS} sats. Nothing was signed`);
    }
    if (coin.value < settled.feeSats + MIN_CHANGE_SATS) {
      stop("e", `the fee input ${shortId(coin.txid)}:${coin.vout} (${coin.value} sats) cannot pay the fee plus 1,000 sats change. Nothing was signed`);
    }
    let receipt: BoxReceipt;
    if (args.action === "deposit") {
      receipt = await executeGenesis({ request: request as GenesisRequest, template: session.template, policy, parent: null, funding });
    } else if (args.action === "claim") {
      receipt = await executeClaim({ request: request as MoveRequest & { action: "claim" }, template: session.template, policy, parent: box!.tx, funding });
    } else {
      ledger = KeyLedger.open(args.workdir);
      // The ledger is the record of every key this device signed with, independent of the state file.
      const used = ledger.retrieve(ownerKeyId!);
      if (used !== null || ledger.isConsumed(ownerKeyId!)) {
        const archived = used?.record.bytes ? ` Its signed bytes are archived in the key ledger (${used.record.bytes.file}).` : "";
        stop("f", `this device's key ledger already holds a record for key ${shortId(ownerKeyId!)} (${used?.record.state ?? "unreadable record"}): a one-time key is never signed with twice.${archived} Nothing was signed`);
      }
      const owner = deriveBoxKey(actor.boxSeed!, 0, keyIndex);
      try {
        ({ receipt, grant } = await executeOwnerMove({
          request: request as MoveRequest, template: session.template, policy, parent: box!.tx, funding, ledger,
          intentId: `g3-step-${row.step}-${args.action}`, owner,
        }));
      } finally {
        owner.destroy();
      }
    }
    row.txid = receipt.txid;
    row.bytes = receipt.bytes;
    row.feeSats = receipt.feeSats.toString();
    row.satsPerByte = feeRateText(receipt.feeSats, receipt.bytes);
    row.spentOutpoint = box ? `${box.txid}:${box.vout}` : null;
    row.signingKeyId = receipt.lamport?.keyId ?? null;
    row.messageDigest = receipt.lamport?.messageDigest ?? null;
    say(`built: ${receipt.txid}, ${receipt.bytes} bytes, fee ${receipt.feeSats} sats (${row.satsPerByte} sat/byte)`);
    if (receipt.lamport) say(`signed with the one-time key ${shortId(receipt.lamport.keyId)} over the message digest ${receipt.lamport.messageDigest}`);
    // ---- (g) the pinned contract in the Script VM
    stage = 6;
    const vm = (io.vm ?? verifyInVm)(receipt.txHex, box ? [box.hex, coin.hex] : [coin.hex]);
    row.vm = vm.success ? "ACCEPTED" : `REJECTED: ${vm.error ?? "script failed"}`;
    if (!vm.success) {
      const burned = grant !== null ? "; the key that signed is used and stays archived in the key ledger, never signed again" : "";
      stop("g", `the pinned contract REJECTED the transaction this wallet built (${vm.error ?? "script failed"}${vm.input === null ? "" : `, at input ${vm.input}`}). Nothing was broadcast${burned}`);
    }
    say(`script VM: ACCEPTED by the pinned contract (${vm.inputs.map((input) => `input ${input.input}: ${input.unlockBytes}-byte unlock`).join(", ")})`);
    // ---- (h) read once more, broadcast exactly once, release the grant
    stage = 7;
    const guard = box ? { txid: box.txid, vout: box.vout } : { txid: coin.txid, vout: coin.vout };
    const again = await session.node.reader.outpointSpendStatus(guard.txid, guard.vout);
    if (again !== "unspent") {
      const kept = grant !== null ? "; the key that signed is used and stays archived in the key ledger, never signed again" : "";
      stop("h", `right before the bytes left, the chain did not answer that ${shortId(guard.txid)}:${guard.vout} is unspent (${again}). Nothing was sent${kept}`);
    }
    const broadcastAt = io.deps.now();
    if (box) {
      const spent = { txid: box.txid, vout: box.vout };
      state.pending = {
        kind: "move", step: row.step, wallet: args.wallet, action: args.action, txid: receipt.txid, broadcast: "accepted",
        spent, successor: { gen: plan.successor.gen.toString(), owner: plan.successor.owner }, broadcastAt,
        watch: watchOf({ boxId: BOX_ID, spent, txid: receipt.txid, successor: { gen: plan.successor.gen, owner: plan.successor.owner }, broadcastAt, minConfirmations: min }),
      } satisfies PendingMove;
    } else {
      state.pending = {
        kind: "deposit", step: row.step, txid: receipt.txid, broadcast: "accepted", broadcastAt, owner: plan.successor.owner, minConfirmations: min,
        watch: { version: 1, status: "pending", seenAt: null, confirmedAt: null, height: null, confirmations: null, located: null, steps: 0, lastStepAt: null, note: "Broadcast: waiting for the node to show the deposit." },
      } satisfies PendingDeposit;
    }
    state.transactions.push({ step: row.step, wallet: args.wallet, action: args.action, txid: receipt.txid });
    // The next state is on disk BEFORE the bytes leave.
    session.store.save();
    say(`broadcast: sending ${receipt.bytes} bytes to WhatsOnChain (test), exactly once`);
    let outcome: "accepted" | "unclear" | "rejected";
    let text: string;
    try {
      const answer = await session.node.reader.broadcast(receipt.txHex);
      outcome = answer.txid === receipt.txid ? "accepted" : "unclear";
      text = outcome === "accepted"
        ? `The node accepted the transaction and acknowledged it as ${answer.txid}. It is NOT confirmed yet.`
        : `The node accepted the request but acknowledged ${answer.txid}, not the transaction that was sent. It is not sent again.`;
    } catch (error) {
      if (error instanceof ChainError && error.code === "BROADCAST_REJECTED") {
        outcome = "rejected";
        text = error.message;
      } else if (error instanceof ChainError && error.code === "BROADCAST_UNCLEAR") {
        outcome = "unclear";
        text = error.message;
      } else {
        throw error;
      }
    } finally {
      // The archived bytes were handed to broadcast, whatever the node answered: the grant is released.
      if (grant !== null && ledger !== null) {
        try {
          ledger.release(grant);
          released = true;
        } catch (error) {
          say(`key ledger: release failed (${describeError(error)}); the key stays "signed", which is equally final`);
        }
      }
    }
    row.broadcastOutcome = outcome;
    row.broadcastText = text;
    say(`broadcast: ${outcome} - ${text}`);
    if (outcome === "rejected") {
      // A proven refusal: nothing was accepted. The key that signed stays used.
      state.pending = null;
      state.transactions = state.transactions.filter((tx) => tx.txid !== receipt.txid);
      session.store.save();
      stop("h", `WhatsOnChain refused the transaction, so nothing was sent. Nothing is sent again by this harness${grant !== null ? "; the key that signed is used and stays archived in the key ledger" : ""}`);
    }
    if (outcome === "unclear") {
      state.pending.broadcast = "unclear";
      session.store.save();
    }
    // ---- (i) the watch
    stage = 8;
    const deadline = broadcastAt + args.watchTimeoutMs;
    let applied: Extract<PendingStep, { kind: "applied" }> | null = null;
    let last = "not asked yet";
    while (applied === null) {
      const pending = state.pending;
      if (pending === null) break;
      if (io.deps.now() >= deadline) {
        stop("i", `the watch timeout (--watch-timeout) passed and the transaction ${receipt.txid} is not applied yet (${last}). It is NOT sent again. Run status later, or this command again: the next step waits until it is applied`);
      }
      const one = await pendingStep(session, pending);
      if (one.kind === "applied") {
        applied = one;
        say(`watch: applied - ${one.note}`);
      } else if (one.kind === "failed") {
        stop("i", `the move ended as ${one.note}`);
      } else {
        last = one.note;
        say(`watch: ${one.note}`);
        await io.deps.sleep(WATCH_POLL_MS);
      }
    }
    if (applied === null) stop("i", "the pending record is gone without the move being applied; nothing was decided");
    // ---- (j) the evidence row, with the successor read back from the chain
    stage = 9;
    row.generationAfter = plan.successor.gen.toString();
    row.blockHeight = applied.height;
    row.confirmations = applied.confirmations;
    row.blockHash = session.node.log.blockHashOf(receipt.txid);
    row.firstSeenAt = iso(session.node.log.firstSeenOf(receipt.txid));
    row.watchStatus = "applied";
    row.watchNote = applied.note;
    let readBack: string | null = null;
    try {
      const after = await readBox(session.node.reader, state.box!, session.template, BOX_ID);
      row.generationAfter = after.state.gen.toString();
      say(`box now: ${shortId(after.txid)}:${after.vout} - ${describeBox(after)}`);
      if (box && box.state.price > 0n) {
        // Rule D22: a move ends the listing. Read from the chain, after applied.
        const ended = after.state.price === 0n && after.state.sellerHash === ZERO20;
        row.d22 = { wasListed: true, priceAfter: after.state.price.toString(), sellerHashAfter: after.state.sellerHash, listingEnded: ended };
        say(`D22: the Box was listed at ${box.state.price} sats; after the ${args.action} the chain shows price ${after.state.price} and seller hash ${after.state.sellerHash}: the listing ${ended ? "ENDED" : "DID NOT end"}`);
      }
    } catch (error) {
      readBack = error instanceof HarnessRefused ? error.message : describeError(error);
      row.reason = `applied, but the successor could not be read back from the chain: ${readBack}`;
      say(`the Box's new output could not be read back from the chain (${readBack}); run status to read it`);
    }
    row.outcome = "applied";
    row.explorerUrl = explorerTx(receipt.txid);
    say(`evidence: step ${row.step} written to evidence.json and summary.md`);
    say(`explorer: ${row.explorerUrl}`);
    return { exit: 0, ok: true };
  } catch (error) {
    const at = error instanceof Stopped ? error.at : STAGES[stage];
    const message = error instanceof Stopped || error instanceof HarnessRefused ? error.message : describeError(error);
    row.outcome = `stopped at (${at})`;
    row.reason = message;
    const pending = state.pending;
    if (pending !== null && row.watchStatus === null) {
      row.watchStatus = pending.watch.status;
      row.watchNote = pending.watch.note;
    }
    if (row.txid !== null) {
      row.explorerUrl = explorerTx(row.txid);
      row.firstSeenAt = iso(session.node.log.firstSeenOf(row.txid));
    }
    io.err(`stopped at (${at}): ${message}`);
    return { exit: 1, ok: false };
  } finally {
    if (grant !== null && ledger !== null) {
      try {
        row.ledgerState = ledger.retrieve(grant.keyId)?.record.state ?? "none";
      } catch {
        row.ledgerState = released ? "released" : "unreadable";
      }
    }
    // A refusal from (c) on is a recorded attempt; a wrong password or an unapplied earlier step is not.
    if (stage >= 2) session.store.addRow(row);
    wallets.destroy();
  }
}

/**
 * Every recorded transaction with its standing, and the Box's current outpoint and state as the chain
 * shows them. Read-only on the chain; the only writes are following a pending move one step on, and
 * rebuilding the state file from the chain when --genesis is given (the lost-device drill).
 */
export async function statusCommand(args: StatusArgs, io: Io): Promise<Result> {
  const session = new Session(io, args.workdir, args.genesis !== undefined);
  const say = session.say.bind(session);
  const state = session.store.state;
  const wallets = new Wallets(args.workdir);
  try {
    if (args.genesis === undefined && state.pending !== null) {
      const pending = state.pending;
      const action = pending.kind === "deposit" ? "deposit" : pending.action;
      const one = await pendingStep(session, pending);
      if (one.kind === "applied") say(`pending step ${pending.step} (${action}, ${pending.txid}): now applied - ${one.note}`);
      else if (one.kind === "failed") {
        say(`pending step ${pending.step} (${action}, ${pending.txid}): ENDED - ${one.note} Where the Box is on the chain is read independently of this record with: status --genesis <deposit txid>`);
      } else {
        say(`pending step ${pending.step} (${action}, ${pending.txid}): not applied yet - ${one.note}`);
      }
    }
    if (args.genesis !== undefined) {
      wallets.password = readPasswordFile(args.passwordFile, false).password;
      await recoverFromGenesis(session, args.genesis, wallets);
    }
    if (state.transactions.length === 0) say("transactions: none recorded yet");
    for (const tx of state.transactions) {
      let standing: string;
      try {
        const status = await session.node.reader.txStatus(tx.txid);
        standing = status.confirmed
          ? `${status.confirmations} confirmations, block ${status.height}, block hash ${session.node.log.blockHashOf(tx.txid) ?? "not shown by the node"}`
          : status.exists ? "known to the node, not in a block yet" : "not known to the node";
      } catch (error) {
        // Having fetched a transaction's bytes in this process says nothing about a block: the first
        // live run's `status` said "not in a block yet" of the confirmed deposit after one failed read.
        const reason = error instanceof HarnessRefused ? error.message : describeError(error);
        standing = session.node.log.firstSeenOf(tx.txid) !== null
          ? `its standing could not be read (${reason}); the node returned the transaction itself earlier in this run, which says nothing about a block`
          : `its standing could not be read (${reason})`;
      }
      say(`step ${tx.step} ${tx.wallet} ${tx.action}: ${tx.txid} - ${standing} - ${explorerTx(tx.txid)}`);
    }
    if (state.box === null) {
      say("box: not deposited yet");
    } else {
      try {
        const walk = await walkBox(session.node.reader, state.box, session.template, BOX_ID);
        say(`box: ${walk.current.txid}:${walk.current.vout} - ${describeBox(walk.current)}`);
        if (walk.outputs.length > 1) say("the state file is behind the chain: the Box moved on. Rebuild it from the chain with: status --genesis <deposit txid>");
      } catch (error) {
        say(`box: the Box could not be read from the chain at ${shortId(state.box.txid)}:${state.box.vout} (${error instanceof HarnessRefused ? error.message : describeError(error)})`);
      }
    }
    return { exit: 0, ok: true };
  } finally {
    wallets.destroy();
  }
}
