import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { isValidAddress } from "../../../src/policy";
import { defaultBroadcast, defaultFetchTxHex, defaultFetchUtxos, selectUtxos, type Utxo } from "../../../src/send";
import type { SendBsvRequest, SendBsvResultDto, WalletBalanceDto } from "../shared/types";

export type { SendBsvRequest, SendBsvResultDto, WalletBalanceDto };

const WOC_MAIN = "https://api.whatsonchain.com/v1/bsv/main";
const DUST_LIMIT_SATS = 546;

export async function fetchWalletBalance(
  address: string,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<WalletBalanceDto> {
  if (!isValidAddress(address)) {
    throw new Error("Wallet address is not a valid BSV mainnet address.");
  }
  const response = await fetchFn(`${WOC_MAIN}/address/${address}/balance`, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Balance check failed (HTTP ${response.status}).`);
  }
  const data = (await response.json()) as { confirmed?: number; unconfirmed?: number };
  const confirmed = Number.isFinite(data.confirmed) ? Number(data.confirmed) : 0;
  const unconfirmed = Number.isFinite(data.unconfirmed) ? Number(data.unconfirmed) : 0;
  return {
    address,
    confirmed,
    unconfirmed,
    total: confirmed + unconfirmed,
    fetchedAt: new Date().toISOString(),
  };
}

export async function buildAndSendOrdinaryBsv(opts: {
  address: string;
  withBsvKey: <T>(fn: (key: Uint8Array) => T) => T;
  to: string;
  amountSats: number;
  broadcast: boolean;
  allowBroadcast: boolean;
  fetchUtxos?: (address: string) => Promise<Utxo[]>;
  fetchTxHex?: (txid: string) => Promise<string>;
  broadcastTx?: (rawHex: string) => Promise<{ txid: string }>;
}): Promise<SendBsvResultDto> {
  const to = opts.to.trim();
  if (!isValidAddress(to)) {
    throw new Error("Recipient must be a valid BSV mainnet address.");
  }
  if (!Number.isSafeInteger(opts.amountSats) || opts.amountSats < DUST_LIMIT_SATS) {
    throw new Error(`Amount must be an integer of at least ${DUST_LIMIT_SATS} satoshis.`);
  }
  if (opts.broadcast && !opts.allowBroadcast) {
    throw new Error("Broadcasting is off in Settings. Turn it on in Settings or run a sign-only dry run.");
  }

  const fetchUtxos = opts.fetchUtxos ?? defaultFetchUtxos;
  const fetchTxHex = opts.fetchTxHex ?? defaultFetchTxHex;
  const broadcastTx = opts.broadcastTx ?? defaultBroadcast;

  const utxos = await fetchUtxos(opts.address);
  if (utxos.length === 0) {
    throw new Error("No unspent BSV outputs found for this wallet address.");
  }

  const { chosen, fee: estimatedFee, total } = selectUtxos(utxos, opts.amountSats);
  if (total < opts.amountSats + estimatedFee) {
    throw new Error(
      `Insufficient balance: have ${total.toLocaleString("en-US")} sats, need ${(opts.amountSats + estimatedFee).toLocaleString("en-US")} sats (including ${estimatedFee} sat fee).`,
    );
  }

  const rawChange = total - opts.amountSats - estimatedFee;
  const changeSats = rawChange >= DUST_LIMIT_SATS ? rawChange : 0;
  const feeSats = total - opts.amountSats - changeSats;

  const keyCopy = opts.withBsvKey((k) => new Uint8Array(k));
  try {
    const priv = new PrivateKey(Array.from(keyCopy));
    const tx = new Transaction();
    const ownScript = new P2PKH().lock(opts.address).toHex();

    for (const u of chosen) {
      const hex = await fetchTxHex(u.tx_hash);
      const source = Transaction.fromHex(hex);
      const output = source.outputs[u.tx_pos];
      if (
        source.id("hex") !== u.tx_hash ||
        !output ||
        output.satoshis !== u.value ||
        output.lockingScript.toHex() !== ownScript
      ) {
        throw new Error("Source transaction did not match expected UTXO value or locking script.");
      }
      tx.addInput({
        sourceTransaction: source,
        sourceTXID: u.tx_hash,
        sourceOutputIndex: u.tx_pos,
        unlockingScriptTemplate: new P2PKH().unlock(priv),
      });
    }

    tx.addOutput({ satoshis: opts.amountSats, lockingScript: new P2PKH().lock(to) });
    if (changeSats > 0) {
      tx.addOutput({ satoshis: changeSats, lockingScript: new P2PKH().lock(opts.address) });
    }

    await tx.sign();
    const rawTxHex = tx.toHex();
    let txid = tx.id("hex");

    if (opts.broadcast) {
      const sent = await broadcastTx(rawTxHex);
      txid = sent.txid;
    }

    return {
      txid,
      to,
      amountSats: opts.amountSats,
      feeSats,
      changeSats,
      rawTxHex,
      broadcast: opts.broadcast,
    };
  } finally {
    keyCopy.fill(0);
  }
}
