import { describe, expect, test } from "bun:test";
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { buildAndSendOrdinaryBsv, fetchWalletBalance } from "../src/main/ordinary-bsv";

const SENDER = PrivateKey.fromHex("1111111111111111111111111111111111111111111111111111111111111111");
const SENDER_ADDR = SENDER.toAddress();
const RECIPIENT = PrivateKey.fromHex("2222222222222222222222222222222222222222222222222222222222222222").toAddress();

function makeFundingTx(satoshis: number): { txid: string; hex: string } {
  const tx = new Transaction();
  tx.addOutput({ satoshis, lockingScript: new P2PKH().lock(SENDER_ADDR) });
  return { txid: tx.id("hex"), hex: tx.toHex() };
}

function withBsvKey<T>(fn: (key: Uint8Array) => T): T {
  const bytes = new Uint8Array(SENDER.toArray());
  try {
    return fn(bytes);
  } finally {
    bytes.fill(0);
  }
}

describe("ordinary BSV balance and send", () => {
  test("fetchWalletBalance parses confirmed + unconfirmed balance from WoC", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ confirmed: 12500, unconfirmed: 500 }), { status: 200 })) as unknown as typeof fetch;

    const bal = await fetchWalletBalance(SENDER_ADDR, fakeFetch);
    expect(bal.address).toBe(SENDER_ADDR);
    expect(bal.confirmed).toBe(12500);
    expect(bal.unconfirmed).toBe(500);
    expect(bal.total).toBe(13000);
  });

  test("buildAndSendOrdinaryBsv signs a dry-run tx without broadcasting", async () => {
    const funding = makeFundingTx(10_000);
    let broadcastCalled = false;

    const res = await buildAndSendOrdinaryBsv({
      address: SENDER_ADDR,
      withBsvKey,
      to: RECIPIENT,
      amountSats: 2_000,
      broadcast: false,
      allowBroadcast: false,
      fetchUtxos: async () => [{ tx_hash: funding.txid, tx_pos: 0, value: 10_000 }],
      fetchTxHex: async () => funding.hex,
      broadcastTx: async () => {
        broadcastCalled = true;
        return { txid: "should-not-run" };
      },
    });

    expect(broadcastCalled).toBe(false);
    expect(res.broadcast).toBe(false);
    expect(res.to).toBe(RECIPIENT);
    expect(res.amountSats).toBe(2_000);
    expect(res.changeSats).toBeGreaterThan(0);
    expect(res.feeSats).toBeGreaterThan(0);
    expect(res.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(res.rawTxHex.length).toBeGreaterThan(100);
  });

  test("buildAndSendOrdinaryBsv refuses broadcast when allowBroadcast is false", async () => {
    await expect(
      buildAndSendOrdinaryBsv({
        address: SENDER_ADDR,
        withBsvKey,
        to: RECIPIENT,
        amountSats: 2_000,
        broadcast: true,
        allowBroadcast: false,
      }),
    ).rejects.toThrow("Broadcasting is off in Settings");
  });

  test("buildAndSendOrdinaryBsv broadcasts when allowBroadcast is true", async () => {
    const funding = makeFundingTx(10_000);
    let broadcastHex = "";

    const res = await buildAndSendOrdinaryBsv({
      address: SENDER_ADDR,
      withBsvKey,
      to: RECIPIENT,
      amountSats: 2_000,
      broadcast: true,
      allowBroadcast: true,
      fetchUtxos: async () => [{ tx_hash: funding.txid, tx_pos: 0, value: 10_000 }],
      fetchTxHex: async () => funding.hex,
      broadcastTx: async (rawHex) => {
        broadcastHex = rawHex;
        return { txid: Transaction.fromHex(rawHex).id("hex") };
      },
    });

    expect(res.broadcast).toBe(true);
    expect(broadcastHex).toBe(res.rawTxHex);
  });
});
