// TEST SUPPORT ONLY. A scripted WhatsOnChain (test): no socket, no real chain, a fake clock.
//
// It answers the five routes the harness uses, in the shapes the adapter reads, and nothing else. It
// keeps transactions in a mempool and mines them into a block every `blockMs` of fake time, so a
// transaction gathers confirmations as the harness sleeps between its polls. It does NOT run scripts:
// the Script VM is a separate step of the harness (test-support/chain.ts verifyInVm). A POST is only
// accepted when every input is a confirmed, unspent output it knows, as a node would refuse the rest.
import { createHash, randomBytes } from "node:crypto";
import { LockingScript, Transaction, UnlockingScript, Utils } from "@bsv/sdk";
import { toHex } from "../../../../src/boxsv/core/bytes";
import { p2pkhLock } from "../../../../src/boxsv/core/build";
import { TX_VERSION } from "../../../../src/boxsv/core/message";

export const BASE = "https://api.whatsonchain.com/v1/bsv/test";

export class FakeClock {
  constructor(private at: number) {}
  now = (): number => this.at;
  sleep = async (ms: number): Promise<void> => {
    this.at += ms;
  };
}

/**
 * How the node answers the unspent route. "legacy" is what it answered to `/address/<address>/unspent`
 * when this was written (a bare array, `height` included); "all" is the documented `/unspent/all`.
 */
export type UnspentShape = "legacy" | "plain" | "result" | "all" | "unspent_outputs";

export class FakeNode {
  readonly clock = new FakeClock(1_700_000_000_000);
  readonly requests: { method: string; url: string; body?: string; at: number }[] = [];
  /** Every raw transaction POSTed to /tx/raw, in order, whether or not the node took it. */
  readonly broadcasts: string[] = [];
  /** Scripted answers, consulted in order before the node's own. Return a Response to override. */
  readonly overrides: ((method: string, url: string, body?: string) => Response | undefined)[] = [];
  /** Rows added to the unspent answer of an address (decoys), in front of the node's own rows. */
  readonly extraUnspent = new Map<string, unknown[]>();
  unspentShape: UnspentShape = "legacy";
  /** A transaction in the mempool is left without its confirmation count (the other documented shape). */
  omitConfirmationsWhenUnconfirmed = false;
  blockMs = 60_000;
  /** False: no block is mined as time passes; a test mines explicitly and decides what is in a block. */
  autoMine = true;
  height = 0;
  private nextBlockAt: number;
  private readonly txs = new Map<string, { hex: string; block: number | null }>();
  /** "txid:vout" -> the transaction that spent it. */
  private readonly spentBy = new Map<string, string>();
  private parents = 0;

  constructor() {
    this.nextBlockAt = this.clock.now();
  }

  now(): number {
    return this.clock.now();
  }

  /** The `fetch` the harness is given. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    return this.route(method, url, body);
  };

  fetchLike(): typeof fetch {
    return this.fetch as unknown as typeof fetch;
  }

  posts(): number {
    return this.requests.filter((request) => request.method === "POST").length;
  }

  gets(path: string): number {
    return this.requests.filter((request) => request.method === "GET" && request.url === `${BASE}${path}`).length;
  }

  blockHash(height: number): string {
    return createHash("sha256").update(`g3-fake-block-${height}`).digest("hex");
  }

  txHex(txid: string): string {
    return this.txs.get(txid)?.hex ?? "";
  }

  confirmations(txid: string): number {
    const entry = this.txs.get(txid);
    return entry?.block === undefined || entry.block === null ? 0 : this.height - entry.block + 1;
  }

  blockOf(txid: string): number | null {
    return this.txs.get(txid)?.block ?? null;
  }

  hash160Of(address: string): string {
    const decoded = Utils.fromBase58Check(address) as { data: unknown };
    return toHex(Uint8Array.from(decoded.data as number[]));
  }

  /** A mined parent transaction paying `sats` to a P2PKH output of `hash160`. */
  fundHash160(hash160: string, satoshis: number): { txid: string; vout: number } {
    const tx = new Transaction(TX_VERSION, [{
      sourceTXID: createHash("sha256").update(`g3-fake-parent-${this.parents++}`).digest("hex"), sourceOutputIndex: 0,
      unlockingScript: new UnlockingScript(), sequence: 0xffffffff,
    }], [], 0);
    tx.addOutput({ satoshis, lockingScript: p2pkhLock(hash160), change: false });
    const hex = tx.toHex();
    this.mine(hex);
    return { txid: tx.id("hex"), vout: 0 };
  }

  /** A mined parent transaction paying `sats` to a testnet address. */
  fund(address: string, satoshis: number): { txid: string; vout: number } {
    return this.fundHash160(this.hash160Of(address), satoshis);
  }

  /** A transaction paying `sats` to a P2PKH output of `hash160` that stays in the mempool. */
  mempoolPay(hash160: string, satoshis: number): { txid: string; vout: number } {
    const tx = new Transaction(TX_VERSION, [{
      sourceTXID: createHash("sha256").update(`g3-fake-parent-${this.parents++}`).digest("hex"), sourceOutputIndex: 0,
      unlockingScript: new UnlockingScript(), sequence: 0xffffffff,
    }], [], 0);
    tx.addOutput({ satoshis, lockingScript: p2pkhLock(hash160), change: false });
    const txid = this.accept(tx.toHex());
    return { txid, vout: 0 };
  }

  /** A mined output with the locking script `scriptHex`: a Box-shaped output, for a list that offers it as a fee input. */
  mineScriptOutput(scriptHex: string, satoshis: number): { txid: string; vout: number } {
    const tx = new Transaction(TX_VERSION, [{
      sourceTXID: createHash("sha256").update(`g3-fake-parent-${this.parents++}`).digest("hex"), sourceOutputIndex: 0,
      unlockingScript: new UnlockingScript(), sequence: 0xffffffff,
    }], [], 0);
    tx.addOutput({ satoshis, lockingScript: LockingScript.fromHex(scriptHex), change: false });
    this.mine(tx.toHex());
    return { txid: tx.id("hex"), vout: 0 };
  }

  /** Another transaction spends the outpoint, and is mined: the Box is gone from where it was. */
  racer(txid: string, vout: number): string {
    const tx = new Transaction(TX_VERSION, [{ sourceTXID: txid, sourceOutputIndex: vout, unlockingScript: new UnlockingScript(), sequence: 0xffffffff }], [], 0);
    const hex = tx.toHex();
    this.mine(hex);
    return tx.id("hex");
  }

  /** Another transaction spends the outpoint and stays in the mempool, as the live index lagged on 2026-12-10. */
  spendInMempool(txid: string, vout: number): string {
    const tx = new Transaction(TX_VERSION, [{ sourceTXID: txid, sourceOutputIndex: vout, unlockingScript: new UnlockingScript(), sequence: 0xffffffff }], [], 0);
    return this.accept(tx.toHex());
  }

  /** Mines a block: every transaction given, and everything waiting in the mempool. */
  mine(...hexes: string[]): void {
    this.height += 1;
    for (const hex of hexes) this.accept(hex);
    for (const entry of this.txs.values()) {
      if (entry.block === null) entry.block = this.height;
    }
  }

  private accept(hex: string): string {
    const tx = Transaction.fromHex(hex);
    const txid = tx.id("hex");
    this.txs.set(txid, { hex: tx.toHex(), block: null });
    tx.inputs.forEach((input) => this.spentBy.set(`${input.sourceTXID}:${input.sourceOutputIndex}`, txid));
    return txid;
  }

  private mineDue(): void {
    if (!this.autoMine) return;
    while (this.clock.now() >= this.nextBlockAt) {
      this.mine();
      this.nextBlockAt += this.blockMs;
    }
  }

  private async route(method: string, url: string, body: string | undefined): Promise<Response> {
    this.mineDue();
    this.requests.push({ method, url, body, at: this.clock.now() });
    for (const override of this.overrides) {
      const answer = override(method, url, body);
      if (answer !== undefined) return answer;
    }
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    if (method === "POST") return this.post(path, body);
    if (method !== "GET") return json(405, { error: "method not allowed" });
    let match = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(path);
    if (match) {
      const entry = this.txs.get(match[1]!);
      return entry ? text(entry.hex) : json(404, { error: "transaction not found" });
    }
    match = /^\/tx\/([0-9a-f]{64})\/(\d+)\/spent$/.exec(path);
    if (match) {
      const spentTxid = match[1]!;
      const spentVout = Number(match[2]);
      const spender = this.spentBy.get(`${spentTxid}:${spentVout}`);
      if (spender === undefined) return json(404, { error: "output is unspent" });
      const vin = Transaction.fromHex(this.txs.get(spender)!.hex).inputs.findIndex(
        (input) => input.sourceTXID === spentTxid && input.sourceOutputIndex === spentVout,
      );
      return json(200, { txid: spender, vin, status: this.confirmations(spender) > 0 ? "confirmed" : "unconfirmed" });
    }
    match = /^\/tx\/([0-9a-f]{64})$/.exec(path);
    if (match) {
      const entry = this.txs.get(match[1]!);
      if (!entry) return json(404, { error: "transaction not found" });
      const block = entry.block;
      const unconfirmed = block === null;
      const confirmations = unconfirmed ? 0 : this.height - block + 1;
      return json(200, {
        txid: match[1], hash: match[1], size: entry.hex.length / 2, time: 1_700_000_000,
        ...(block === null ? {} : { blockhash: this.blockHash(block), blockheight: block }),
        ...(unconfirmed && this.omitConfirmationsWhenUnconfirmed ? {} : { confirmations }),
      });
    }
    match = /^\/address\/([13mn][a-km-zA-HJ-NP-Z1-9]{20,60})\/unspent$/.exec(path);
    if (match) return json(200, this.unspent(match[1]!, this.hash160Of(match[1]!)));
    return json(404, { error: "not found" });
  }

  private post(path: string, body: string | undefined): Response {
    if (path !== "/tx/raw") return json(404, { error: "not found" });
    this.broadcasts.push(body ?? "");
    let tx: Transaction;
    try {
      const parsed = JSON.parse(body ?? "{}") as { txhex?: unknown };
      tx = Transaction.fromHex(String(parsed.txhex));
    } catch {
      return json(400, { error: "the request is not a raw transaction" });
    }
    let incoming = 0n;
    for (const input of tx.inputs) {
      const parent = this.txs.get(String(input.sourceTXID));
      const vout = input.sourceOutputIndex;
      if (!parent || parent.block === null || this.spentBy.has(`${input.sourceTXID}:${vout}`)) {
        return json(400, { error: "missing inputs" });
      }
      incoming += BigInt(Transaction.fromHex(parent.hex).outputs[vout]?.satoshis ?? 0);
    }
    const outgoing = tx.outputs.reduce((n, output) => n + BigInt(output.satoshis ?? 0), 0n);
    if (outgoing > incoming) return json(400, { error: "bad-txns-in-belowout" });
    return json(200, this.accept(tx.toHex()));
  }

  private unspent(address: string, hash160: string): unknown {
    const lock = `76a914${hash160}88ac`;
    const own: Record<string, unknown>[] = [];
    for (const [txid, entry] of this.txs) {
      Transaction.fromHex(entry.hex).outputs.forEach((output, vout) => {
        if (this.spentBy.has(`${txid}:${vout}`)) return;
        if (toHex(Uint8Array.from(output.lockingScript.toBinary())) !== lock) return;
        own.push({ tx_hash: txid, tx_pos: vout, value: output.satoshis, height: entry.block ?? -1 });
      });
    }
    // The node's order is its own: the smallest first, so nothing may rely on the order.
    own.reverse();
    const rows = [...(this.extraUnspent.get(address) ?? []), ...own] as Record<string, unknown>[];
    const plain = rows.map((row) => ({ tx_hash: row.tx_hash, tx_pos: row.tx_pos, value: row.value }));
    const withHeight = rows.map((row) => ({ tx_hash: row.tx_hash, tx_pos: row.tx_pos, value: row.value, height: row.height }));
    const confirmed = (row: Record<string, unknown>): boolean => typeof row.height === "number" && row.height >= 1;
    switch (this.unspentShape) {
      case "legacy":
        return withHeight;
      case "plain":
        return plain;
      case "result":
        return { result: plain, error: "" };
      case "all":
        return {
          address, script: `00${hash160}`, error: "",
          result: rows.map((row) => ({ ...row, isSpentInMempoolTx: false, status: confirmed(row) ? "confirmed" : "unconfirmed" })),
        };
      case "unspent_outputs":
        return { unspent_outputs: rows.map((row) => ({ ...row })) };
    }
  }
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function text(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
}

/** A key-shaped id for a decoy output: 32 bytes, never a real transaction of this node. */
export function fakeTxid(label: string): string {
  return createHash("sha256").update(`g3-fake-${label}`).digest("hex");
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}
