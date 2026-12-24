import { Transaction } from "@bsv/sdk";
import type { WocReader } from "../woc";
import { isP2pkh } from "./build";

export type FeeReader = Pick<WocReader, "unspent" | "fetchTxHex" | "outpointSpendStatus">;

export class InsufficientFunds extends Error {
  constructor(readonly counts: Record<string, number>) {
    super("Not enough confirmed BSV in this wallet to pay the network fee.");
  }
}

/** The address index is a hint. Use only a verified parent and a fresh explicit unspent answer. */
export async function chooseFeeInput(reader: FeeReader, address: string, hash160: string, need: bigint) {
  const rows = [...await reader.unspent(address)].sort((a, b) => b.satoshis - a.satoshis ||
    (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : a.vout - b.vout));
  const counts: Record<string, number> = {};
  const skip = (why: string) => { counts[why] = (counts[why] ?? 0) + 1; };
  for (const { txid, vout, satoshis, height } of rows) {
    if (satoshis <= 1) { skip("one sat or less"); continue; }
    if (!Number.isSafeInteger(height) || height < 1) { skip("not in a block"); continue; }
    try {
      const hex = await reader.fetchTxHex(txid);
      const source = Transaction.fromHex(hex);
      if (source.toHex() !== hex || source.id("hex") !== txid) { skip("wrong transaction"); continue; }
      const output = source.outputs[vout];
      if (!output || !isP2pkh(Uint8Array.from(output.lockingScript.toBinary()), hash160)) { skip("not wallet P2PKH"); continue; }
      if (output.satoshis !== satoshis) { skip("wrong value"); continue; }
      if (BigInt(satoshis) < need) { skip("too small"); continue; }
      const status = await reader.outpointSpendStatus(txid, vout);
      if (status === "unspent") return { source, outputIndex: vout };
      skip(status === "spent" ? "already spent" : "status unknown");
    } catch { skip("unverifiable"); }
  }
  throw new InsufficientFunds(counts);
}
