import { test, expect } from "bun:test";
import { LockingScript } from "@bsv/sdk";
import { feeUtxo } from "./test-support/chain";
import { hash160Of, p2pkhLock } from "./build";
import { chooseFeeInput, InsufficientFunds } from "./fund";

test("only the largest proven confirmed plain output wins; decoys are counted", async () => {
  const { key } = feeUtxo(1, 42);
  const hash = hash160Of(key);
  const coins = [1, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000].map((satoshis, i) => {
    const { source } = feeUtxo(satoshis, 60 + i);
    if (i !== 4) source.outputs[0]!.lockingScript = p2pkhLock(hash);
    if (i === 5) source.outputs[0]!.lockingScript = LockingScript.fromHex("51" + p2pkhLock(hash).toHex());
    return { txid: source.id("hex"), vout: 0, satoshis: satoshis + Number(i === 6), height: i === 7 ? 0 : 7, hex: source.toHex() };
  });
  const reader = {
    async unspent() { return coins; },
    async fetchTxHex(id: string) { return id === coins[8]!.txid ? coins[0]!.hex : coins.find(c => c.txid === id)!.hex; },
    async outpointSpendStatus(id: string) { return id === coins[9]!.txid ? "spent" as const : id === coins[10]!.txid ? "unknown" as const : "unspent" as const; },
  };
  const pick = (need: bigint) => chooseFeeInput(reader, key.toAddress(), hash, need);
  expect((await pick(5000n)).source.id("hex")).toBe(coins[3]!.txid);
  const error = await pick(5001n).catch(e => e);
  expect(error).toBeInstanceOf(InsufficientFunds);
  expect(error.message).toBe("Not enough confirmed BSV in this wallet to pay the network fee.");
  expect(error.counts).toEqual({ "not in a block": 1, "already spent": 1, "status unknown": 1, "wrong transaction": 1, "wrong value": 1, "not wallet P2PKH": 2, "too small": 3, "one sat or less": 1 });
});
