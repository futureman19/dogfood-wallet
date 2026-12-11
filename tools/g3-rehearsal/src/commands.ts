// init, addresses and fund-split: the commands before the Box exists.
//
// One command is one process; nothing secret is kept in memory across commands. Only public facts are
// printed: addresses, key IDs, transaction ids. A password is read from the owner's file and never shown.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { zero } from "../../../src/boxsv/core/bytes";
import { ChainError, shortId } from "../../../src/boxsv/core/chain";
import { deriveKeyId } from "../../../src/boxsv/core/derive";
import { verifyInVm } from "../../../src/boxsv/core/test-support/chain";
import { WALLET_NAMES, backupPath, newPrivateKeyBytes, openWallet, sealBackup } from "./backup";
import { explorerTx } from "./collection";
import { buildPayment, chooseFeeInput } from "./fund";
import { HarnessRefused, describeError } from "./node";
import { Session, Wallets, iso, refuseArgument, type CommonArgs, type Io, type Result } from "./session";
import { EVIDENCE_FILE, LEDGER_DIR, STATE_FILE, SUMMARY_FILE, Store, blankRow, feeRateText, readPasswordFile, writeAtomic } from "./store";

export interface InitArgs extends CommonArgs {}
export interface AddressesArgs extends CommonArgs {}
export interface FundSplitArgs extends CommonArgs {
  amy: bigint;
  ben: bigint;
}

/**
 * Creates the three sealed wallets and the state file in the workdir. Prints only public facts: the
 * three testnet addresses and amy's and ben's first key IDs. An existing wallet is never replaced.
 */
export async function initCommand(args: InitArgs, io: Io): Promise<Result> {
  const say = io.out;
  const dir = args.workdir;
  mkdirSync(dir, { recursive: true });
  const present = WALLET_NAMES.map((wallet) => backupPath(dir, wallet)).filter((path) => existsSync(path));
  if (present.length > 0) {
    refuseArgument(`a harness backup already exists in ${dir} (${present.map((path) => basename(path)).join(", ")}): init never replaces a wallet. Use a new workdir`);
  }
  for (const name of [STATE_FILE, EVIDENCE_FILE, SUMMARY_FILE, LEDGER_DIR]) {
    if (existsSync(join(dir, name))) refuseArgument(`${join(dir, name)} already exists: init never replaces a rehearsal. Use a new workdir`);
  }
  const { password, created } = readPasswordFile(args.passwordFile, true);
  const createdAt = iso(io.deps.now())!;
  for (const wallet of WALLET_NAMES) {
    const payKey = newPrivateKeyBytes();
    const boxSeed = wallet === "issuer" ? null : new Uint8Array(randomBytes(32));
    try {
      const sealed = await sealBackup(wallet, { payKey, boxSeed }, password, createdAt);
      writeAtomic(backupPath(dir, wallet), sealed);
    } finally {
      zero(payKey);
      if (boxSeed) zero(boxSeed);
    }
    // A backup is only a backup if it restores: read back what was just written.
    const opened = await openWallet(dir, wallet, password);
    try {
      const firstKeyId = opened.boxSeed ? deriveKeyId(opened.boxSeed, 0, 0) : null;
      say(`${wallet}: ${opened.address}${firstKeyId ? `   first key id ${firstKeyId}` : ""}`);
    } finally {
      opened.destroy();
    }
  }
  Store.open(dir).save();
  if (created) say(`password file created at ${args.passwordFile} (the passphrase is in that file, not in this output)`);
  say(`workdir: ${dir}`);
  return { exit: 0, ok: true };
}

/** The three testnet addresses, for the faucet request. */
export async function addressesCommand(args: AddressesArgs, io: Io): Promise<Result> {
  if (!existsSync(args.workdir)) refuseArgument(`there is no workdir at ${args.workdir}: run init first`);
  const wallets = new Wallets(args.workdir);
  wallets.password = readPasswordFile(args.passwordFile, false).password;
  try {
    for (const wallet of WALLET_NAMES) {
      const opened = await wallets.open(wallet);
      io.out(`${wallet}: ${opened.address}`);
    }
  } finally {
    wallets.destroy();
  }
  return { exit: 0, ok: true };
}

/**
 * The first, small, ordinary transaction of the rehearsal: the issuer pays amy and ben with plain
 * P2PKH outputs. Built with @bsv/sdk (no Box input, no one-time key), checked in the Script VM, and sent
 * exactly once through `WocReader.broadcast`.
 */
export async function fundSplitCommand(args: FundSplitArgs, io: Io): Promise<Result> {
  const session = new Session(io, args.workdir);
  const say = session.say.bind(session);
  const row = blankRow("issuer", "fund-split", iso(io.deps.now())!);
  const wallets = new Wallets(args.workdir);
  let attempted = false;
  try {
    wallets.password = readPasswordFile(args.passwordFile, false).password;
    const issuer = await wallets.open("issuer");
    const amy = await wallets.open("amy");
    const ben = await wallets.open("ben");
    const choice = await chooseFeeInput(session.node.reader, session.node.fetch, issuer.key, issuer.address);
    for (const line of choice.skipped) say(`fee input skipped: ${line}`);
    // From here on this is a recorded attempt: one row says how it ended.
    attempted = true;
    const { coin } = choice;
    say(`fee input: ${shortId(coin.txid)}:${coin.vout} (${coin.value} sats, a confirmed P2PKH output of the issuer)`);
    row.feeOutpoint = `${coin.txid}:${coin.vout}`;
    const built = await buildPayment(coin, issuer.key, [
      { satoshis: args.amy, hash160: amy.hash160 },
      { satoshis: args.ben, hash160: ben.hash160 },
    ]);
    Object.assign(row, { txid: built.txid, bytes: built.bytes, feeSats: built.feeSats.toString(), satsPerByte: feeRateText(built.feeSats, built.bytes) });
    say(`built: ${built.txid}, ${built.bytes} bytes, fee ${built.feeSats} sats (${row.satsPerByte} sat/byte), change ${built.changeSats} sats to the issuer`);
    const vm = (io.vm ?? verifyInVm)(built.txHex, [coin.hex]);
    row.vm = vm.success ? "ACCEPTED" : `REJECTED: ${vm.error ?? "script failed"}`;
    if (!vm.success) throw new HarnessRefused("VM", `the Script VM rejected the payment (${vm.error ?? "script failed"}). Nothing was broadcast`);
    say("script VM: ACCEPTED");
    const again = await session.node.reader.outpointSpendStatus(coin.txid, coin.vout);
    if (again !== "unspent") {
      throw new HarnessRefused("SEND", `right before the bytes left, the chain did not answer that the fee input ${shortId(coin.txid)}:${coin.vout} is unspent (${again}). Nothing was sent`);
    }
    const state = session.store.state;
    // Recorded before the bytes leave: a process that dies here leaves a transaction id to look up.
    state.transactions.push({ step: 0, wallet: "issuer", action: "fund-split", txid: built.txid });
    session.store.save();
    say(`broadcast: sending ${built.bytes} bytes to WhatsOnChain (test), exactly once`);
    let outcome: "accepted" | "rejected" | "unclear";
    let text: string;
    try {
      const answer = await session.node.reader.broadcast(built.txHex);
      outcome = "accepted";
      text = `The node accepted the transaction and acknowledged it as ${answer.txid}. It is not confirmed yet.`;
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
    }
    row.broadcastOutcome = outcome;
    row.broadcastText = text;
    row.firstSeenAt = iso(session.node.log.firstSeenOf(built.txid));
    row.explorerUrl = explorerTx(built.txid);
    say(`broadcast: ${outcome} - ${text}`);
    say(`explorer: ${row.explorerUrl}`);
    if (outcome === "rejected") {
      // A proven refusal: nothing was accepted, so the payment is simply not recorded.
      state.transactions = state.transactions.filter((tx) => tx.txid !== built.txid);
      session.store.save();
      row.outcome = "stopped";
      row.reason = "WhatsOnChain refused the payment, so nothing was sent; it can be built again once the cause is fixed";
    } else {
      row.outcome = "sent";
      row.reason = outcome === "unclear" ? "The outcome is unclear: the payment may or may not have been accepted. It is not sent again; status shows whether it arrives" : null;
    }
    return { exit: outcome === "accepted" ? 0 : 1, ok: outcome === "accepted" };
  } catch (error) {
    row.outcome = "stopped";
    row.reason = error instanceof HarnessRefused ? error.message : describeError(error);
    io.err(row.reason);
    return { exit: 1, ok: false };
  } finally {
    if (attempted) session.store.addRow(row);
    wallets.destroy();
  }
}
