// The fee coins of the dry run and the split step that makes them. Nothing here is funded: every coin is
// an output of a transaction this tool builds from a never-funded root, so the plan is one self-contained
// graph a verifier can replay in the Script VM without any chain.
//
// The funding rule of the rehearsal is kept: a move's fee input is ONE P2PKH output of the issuer's own
// pay key (never merged, never a Box-shaped output), and it must pay the fee AND leave 1,000 sats of
// change (core/build.ts MIN_CHANGE_SATS). So the split creates one coin per move, of exactly
// fee + 1,000 (+ the Box value for a deposit): the change comes back to the issuer.
import { P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { hash160Of, MIN_CHANGE_SATS, P2PKH_UNLOCK_BYTES, p2pkhLock } from "../../../src/boxsv/core/build";
import { sha256, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { quotedFee, type FeeRate } from "../../../src/boxsv/core/plan";
import { TX_VERSION } from "../../../src/boxsv/core/message";

export type CoinCode = "COIN_ARGUMENT" | "COIN_UNDERFUNDED";
export class CoinRefused extends Error {
  readonly code: CoinCode;
  constructor(code: CoinCode, message: string) {
    super(message);
    this.name = "CoinRefused";
    this.code = code;
  }
}
function refuse(code: CoinCode, message: string): never {
  throw new CoinRefused(code, message);
}

/** One P2PKH output of the issuer's pay key, in a transaction this tool built (or the synthetic root). */
export interface Coin {
  txid: string;
  vout: number;
  satoshis: bigint;
  tx: Transaction;
  /** The parent transaction's hex: what a Script VM check needs. */
  hex: string;
}

/** A coin large enough for any quote: the quote of a move does not depend on which coin pays it. */
export const RICH_SATS = 1_000_000_000_000n;
export const QUOTE_CAP_SATS = 1_000_000_000_000n;

const SEQUENCE = 0xffffffff;
/** One P2PKH output: 8 bytes value, 1 byte script length, 25 bytes script. */
export const P2PKH_OUTPUT_BYTES = 34;

function checkSats(satoshis: bigint): void {
  if (typeof satoshis !== "bigint" || satoshis < 1n || satoshis > 2n ** 53n - 1n) refuse("COIN_ARGUMENT", "a coin's value must be a whole number of sats between 1 and 2^53-1");
}

/**
 * The never-funded root of the dry run: one transaction with ONE P2PKH output of `satoshis` to the
 * issuer's hash160. In the funded run this is the one confirmed coin the issuer wallet must hold.
 * Its id is determined by (label, value, hash160), so `plan`, `build` and `verify` name the same root.
 */
export function syntheticRoot(hash160: string, satoshis: bigint, label: string): Coin {
  checkSats(satoshis);
  const sourceTXID = toHex(sha256(utf8("boxsv-mint-dryrun/root/v1"), utf8(label)));
  const tx = new Transaction(TX_VERSION, [{ sourceTXID, sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: SEQUENCE }], [], 0);
  tx.addOutput({ satoshis: Number(satoshis), lockingScript: p2pkhLock(hash160), change: false });
  const hex = tx.toHex();
  return { txid: tx.id("hex"), vout: 0, satoshis, tx, hex };
}

export function coinOf(tx: Transaction, vout: number): Coin {
  const output = tx.outputs[vout];
  if (!output || output.satoshis === undefined) refuse("COIN_ARGUMENT", `the transaction has no output ${vout}`);
  return { txid: tx.id("hex"), vout, satoshis: BigInt(output.satoshis), tx, hex: tx.toHex() };
}

/** The fee of a split transaction with `coins` coin outputs and a change output, at the rate: an upper bound (widest unlock, change present). */
export function quoteSplit(coins: number, rate: FeeRate): { feeSats: bigint; bytes: number } {
  if (!Number.isInteger(coins) || coins < 1 || coins > 10_000) refuse("COIN_ARGUMENT", "a split carries 1..10,000 coin outputs");
  const probe = new Transaction(TX_VERSION, [{ sourceTXID: "00".repeat(32), sourceOutputIndex: 0, unlockingScript: new UnlockingScript(new Array(P2PKH_UNLOCK_BYTES).fill(0)), sequence: SEQUENCE }], [], 0);
  for (let i = 0; i <= coins; i++) probe.addOutput({ satoshis: 1, lockingScript: p2pkhLock("00".repeat(20)), change: i === 0 });
  const bytes = Uint8Array.from(probe.toBinary()).length;
  return { feeSats: quotedFee(bytes, { rate, maxFeeSats: QUOTE_CAP_SATS }), bytes };
}

/**
 * The split: one ordinary P2PKH transaction from `input` (the root, or the previous split's change) to
 * one coin per value, the change as OUTPUT 0 back to the issuer. The fee is quoted on the longest
 * transaction this shape can have; `feeSats` is what the plan quoted and the signed size must fit it.
 * No Box input and no one-time key: only the ordinary pay key signs.
 */
export async function buildSplit(args: {
  input: Coin; key: PrivateKey; values: readonly bigint[]; feeRate: FeeRate; feeSats: bigint;
}): Promise<{ coin: Coin; txid: string; hex: string; bytes: number; feeSats: bigint; changeSats: bigint; coins: Coin[] }> {
  const { input, key, values } = args;
  if (values.length === 0) refuse("COIN_ARGUMENT", "a split needs at least one coin value");
  let total = 0n;
  for (const value of values) { checkSats(value); total += value; }
  const changeHash160 = hash160Of(key);
  const output = input.tx.outputs[input.vout]!;
  if (output.satoshis === undefined || BigInt(output.satoshis) < 1n) refuse("COIN_ARGUMENT", "the split's input carries no sats");
  const tx = new Transaction(TX_VERSION, [{
    sourceTransaction: input.tx, sourceOutputIndex: input.vout,
    unlockingScript: new UnlockingScript(new Array(P2PKH_UNLOCK_BYTES).fill(0)), sequence: SEQUENCE,
  }], [], 0);
  tx.addOutput({ satoshis: 1, lockingScript: p2pkhLock(changeHash160), change: true });
  for (const value of values) tx.addOutput({ satoshis: Number(value), lockingScript: p2pkhLock(changeHash160), change: false });
  const budget = Uint8Array.from(tx.toBinary()).length;
  const change = BigInt(output.satoshis) - total - args.feeSats;
  if (change < MIN_CHANGE_SATS) {
    refuse("COIN_UNDERFUNDED", `the split's input ${input.txid}:${input.vout} (${output.satoshis} sats) cannot pay ${total} sats of coins and the fee (${args.feeSats} sats) plus ${MIN_CHANGE_SATS} sats change`);
  }
  tx.outputs[0]!.satoshis = Number(change);
  const unlock = await new P2PKH().unlock(key, "all", false, output.satoshis, output.lockingScript).sign(tx, 0);
  if (unlock.toBinary().length > P2PKH_UNLOCK_BYTES) refuse("COIN_ARGUMENT", "the P2PKH unlock is longer than the 107 bytes budgeted");
  tx.inputs[0]!.unlockingScript = unlock;
  const hex = tx.toHex();
  const bytes = hex.length / 2;
  if (bytes > budget) refuse("COIN_ARGUMENT", `the signed split is ${bytes} bytes, over the ${budget} budgeted for its fee`);
  const coin = coinOf(tx, 0);
  return { coin, txid: coin.txid, hex, bytes, feeSats: args.feeSats, changeSats: change, coins: values.map((_, i) => coinOf(tx, i + 1)) };
}

/** The hex of a transaction's output script. */
export function outputScriptHex(tx: Transaction, vout: number): string {
  return toHex(Uint8Array.from(tx.outputs[vout]!.lockingScript.toBinary()));
}
