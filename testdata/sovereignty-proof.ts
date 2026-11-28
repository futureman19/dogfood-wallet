import { Beef, MerklePath, Transaction, type ChainTracker } from "@bsv/sdk";

// Synthetic two-leaf block; no provider, wallet, signatures or live inputs.
export function fixture(height = 101, sibling = "22".repeat(32)) {
  const rawTxHex =
    "0100000001" +
    "11".repeat(32) +
    "0000000000ffffffff02" +
    "01000000000000000151" +
    "2a00000000000000015200000000";
  const tx = Transaction.fromHex(rawTxHex),
    txid = tx.id("hex");
  const bump = new MerklePath(height, [
    [
      { offset: 0, hash: txid, txid: true },
      { offset: 1, hash: sibling },
    ],
  ]);
  const beef = new Beef(0xefbe0001);
  beef.mergeRawTx(tx.toBinary(), beef.mergeBump(bump));
  const payload = beef.toUint8ArrayAtomic(txid),
    root = bump.computeRoot(txid);
  const tracker: ChainTracker = {
    currentHeight: async () => height,
    isValidRootForHeight: async (r, h) => r === root && h === height,
  };
  return {
    rawTxHex,
    root,
    tracker,
    input: { payload, txid, outputIndex: 1, satoshis: 42, lockingScriptHex: "52" },
  };
}
