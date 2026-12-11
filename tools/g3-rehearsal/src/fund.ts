// The fee input: the largest CONFIRMED P2PKH output of the wallet's own key, and the one plain
// transaction of the rehearsal (the fund-split payment).
//
// The unspent list may mix outputs that are in a block with ones that are not (the node's `/unspent/all`
// says it does; `/address/{address}/unspent` answered with block heights when this was written). So
// the list alone is never trusted to spend from. Every candidate is read back from its transaction
// before it is used, and skipped, with the reason printed, when it is
//   - a 1-sat output (never a fee input),
//   - not a P2PKH output of this very key: the output's script is checked byte for byte against the
//     key's hash160 with `isP2pkh`, so a Box-shaped output (the Box itself is an output of this
//     address's history) or another key's output is never chosen, however large it is,
//   - not in a block with the needed confirmations,
//   - spent: the list can still name an output that another transaction already spends (the live
//     testnet index did, 2026-12-10), so the outpoint itself is asked and must be answered `unspent`,
//   - or not the value the list claimed.
// Nothing here signs a Box: the payment built at the end is an ordinary P2PKH transaction, shaped like
// the wallet core's own transactions (nVersion 02000000, a 107-byte P2PKH unlock, change to the key).
import { P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { isHex20 } from "../../../src/boxsv/core/bytes";
import { hash160Of, isP2pkh, MIN_CHANGE_SATS, p2pkhLock, P2PKH_UNLOCK_BYTES } from "../../../src/boxsv/core/build";
import { type WocReader } from "../../../src/boxsv/woc";
import { TX_VERSION } from "../../../src/boxsv/core/message";
import { FEE_RATE } from "./collection";
import { fetchProven } from "./chain";
import { describeError, fetchUnspent, parseUnspentRows, refuse, type FetchLike } from "./node";

/** A P2PKH output of a key, read back from its proven transaction. */
export interface Coin {
  txid: string;
  vout: number;
  value: bigint;
  /** The parent transaction exactly as the chain returned it. */
  hex: string;
  tx: Transaction;
}

export interface FeeChoice {
  coin: Coin;
  /** Why each larger candidate was passed over, largest first. */
  skipped: string[];
}

/** How many candidates one command reads back before it stops: each is a network request. */
const MAX_CANDIDATES_READ = 16;
const SHORT = (hex: string): string => `${hex.slice(0, 8)}…${hex.slice(-4)}`;

/**
 * Chooses the fee input of a wallet: the largest confirmed P2PKH output of its key.
 */
export async function chooseFeeInput(reader: WocReader, fetch: FetchLike, key: PrivateKey, address: string): Promise<FeeChoice> {
  const hash160 = hash160Of(key);
  const rows = parseUnspentRows(await fetchUnspent(fetch, address));
  const candidates = [...rows].sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : a.vout - b.vout));
  const skipped: string[] = [];
  let read = 0;
  for (const row of candidates) {
    const outpoint = `${SHORT(row.txid)}:${row.vout} (${row.value} sats)`;
    if (row.value <= 1n) {
      skipped.push(`${outpoint}: a 1-sat output is never a fee input`);
      continue;
    }
    if (row.spentInMempool) {
      skipped.push(`${outpoint}: a transaction that is not in a block already spends it`);
      continue;
    }
    if (row.confirmed === false) {
      skipped.push(`${outpoint}: not in a block yet`);
      continue;
    }
    if (read >= MAX_CANDIDATES_READ) break;
    read++;
    let tx: Transaction;
    try {
      tx = await fetchProven(reader, row.txid, "the transaction holding a fee candidate");
    } catch (error) {
      skipped.push(`${outpoint}: its transaction could not be read (${describeError(error)})`);
      continue;
    }
    const output = tx.outputs[row.vout];
    if (!output) {
      skipped.push(`${outpoint}: its transaction has no such output`);
      continue;
    }
    const satoshis = BigInt(output.satoshis ?? 0);
    if (satoshis !== row.value) {
      skipped.push(`${outpoint}: the output carries ${satoshis} sats`);
      continue;
    }
    if (!isP2pkh(Uint8Array.from(output.lockingScript.toBinary()), hash160)) {
      skipped.push(`${outpoint}: not a P2PKH output of this key (a Box-shaped output or another key's output is never a fee input)`);
      continue;
    }
    if (row.confirmed !== true) {
      // The row does not say whether its transaction is in a block: ask.
      const status = await reader.txStatus(row.txid);
      if (!status.confirmed) {
        skipped.push(`${outpoint}: ${status.exists?'known to the node, not in a block yet':'not known to the node'}`);
        continue;
      }
    }
    // The list is not believed about spentness: on the real testnet it kept naming an output that
    // another transaction had already spent. A spent fee input would make a signed move invalid for
    // good, and a one-time key must never sign such a move, so the outpoint is asked before it is used.
    const spent = await reader.outpointSpendStatus(row.txid, row.vout);
    if (spent !== "unspent") {
      skipped.push(`${outpoint}: the chain does not answer that it is unspent (${spent})`);
      continue;
    }
    return { coin: { txid: row.txid, vout: row.vout, value: satoshis, hex: tx.toHex(), tx }, skipped };
  }
  return refuse("FEE_INPUT", `no confirmed P2PKH output of ${address} can pay a fee${skipped.length === 0 ? "" : `: ${skipped.join("; ")}`}. Send testnet satoshis to the address and wait for a block`);
}

export interface Payment {
  satoshis: bigint;
  hash160: string;
}

export interface BuiltPayment {
  txid: string;
  txHex: string;
  bytes: number;
  feeSats: bigint;
  changeSats: bigint;
}

/** A P2PKH output with its compact size: what one change output adds to a transaction. */
const CHANGE_OUTPUT_BYTES = 35;

/**
 * The fund-split payment: one ordinary P2PKH transaction from the issuer's coin to the given hash160s,
 * change to the issuer, the fee quoted at 1 sat per byte on the signed size. Signs nothing else: this
 * transaction has no Box input and no one-time key.
 */
export async function buildPayment(coin: Coin, key: PrivateKey, payments: readonly Payment[]): Promise<BuiltPayment> {
  if (payments.length === 0) return refuse("ARGUMENT", "a payment needs at least one recipient");
  let total = 0n;
  for (const payment of payments) {
    if (typeof payment.satoshis !== "bigint" || payment.satoshis < MIN_CHANGE_SATS) return refuse("ARGUMENT", "each payment is at least 1,000 sats");
    if (!isHex20(payment.hash160) || payment.hash160 === "00".repeat(20)) return refuse("ARGUMENT", "each payment needs a hash160 to pay to");
    total += payment.satoshis;
  }
  const tx = new Transaction(TX_VERSION, [{
    sourceTransaction: coin.tx, sourceOutputIndex: coin.vout,
    unlockingScript: new UnlockingScript(new Array(P2PKH_UNLOCK_BYTES).fill(0)), sequence: 0xffffffff,
  }], [], 0);
  for (const payment of payments) tx.addOutput({ satoshis: Number(payment.satoshis), lockingScript: p2pkhLock(payment.hash160), change: false });
  // The fee is quoted on the longest transaction this shape can have: the 107-byte unlock and a change output.
  const budget = tx.toHex().length / 2 + CHANGE_OUTPUT_BYTES;
  const feeSats = (BigInt(budget) * FEE_RATE.sats + FEE_RATE.bytes - 1n) / FEE_RATE.bytes;
  const changeSats = coin.value - total - feeSats;
  if (changeSats < MIN_CHANGE_SATS) {
    return refuse("FEE_INPUT", `the fee input ${SHORT(coin.txid)}:${coin.vout} (${coin.value} sats) cannot pay ${total} sats and the fee (${feeSats} sats) plus 1,000 sats change`);
  }
  tx.addOutput({ satoshis: Number(changeSats), lockingScript: p2pkhLock(hash160Of(key)), change: true });
  const input = coin.tx.outputs[coin.vout]!;
  const unlock = await new P2PKH().unlock(key, "all", false, input.satoshis, input.lockingScript).sign(tx, 0);
  if (unlock.toBinary().length > P2PKH_UNLOCK_BYTES) return refuse("SIZE", "the P2PKH unlock is longer than the 107 bytes budgeted");
  tx.inputs[0]!.unlockingScript = unlock;
  const txHex = tx.toHex();
  const bytes = txHex.length / 2;
  if (bytes > budget) return refuse("SIZE", `the signed payment is ${bytes} bytes, over the ${budget} budgeted for its fee`);
  return { txid: tx.id("hex"), txHex, bytes, feeSats, changeSats };
}
