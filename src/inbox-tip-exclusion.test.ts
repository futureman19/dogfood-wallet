// S9 — Received inbox-tip coin-selection exclusion (TDD RED first).
// Two halves: (1) inbox scan MARKS received message-tip outpoints into the
// S2 inbox-tips store; (2) every vault-rooted funding rail EXCLUDES marked
// tips from coin selection. Explicit sweep still transfers them by design.
// Stubbed transport only — zero broadcasts, no funding, no key decryption.
import { describe, expect, test, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P2PKH, PrivateKey, Script, Transaction, UnlockingScript, Utils, BSM } from "@bsv/sdk";
import {
  buildMessageScript, buildLocusMessagePayload, signEnvelope, parseMessageScript, aipPreimage,
  type Envelope,
} from "./agent-message";
import { scanInbox, loadInboxStore, type InboxEntry } from "./agent-message-inbox";
import { loadInboxTips, markInboxTip } from "./inbox-tips";
import { initVault, allowDestination, loadVault, vaultPaths } from "./vault";
import { sendPayment, sweepPayment, splitPayment, sendRaw } from "./send";
import { fundAllowance } from "./allowance";
import { settleBsvX402 } from "./bsv-x402";
import { payX402 } from "./x402-pay";
import { mintAgent } from "./gryd-mint";
import { inspectPaymentHold } from "./payment-guard";
import * as funded from "./bridge-funded";
import { deriveEvmAddress } from "./evm";
import type { Policy } from "./policy";

const ONE = new PrivateKey(1);
const TWO = new PrivateKey(2);
const THREE = new PrivateKey(3);
const ADDR_ONE = ONE.toAddress().toString();
const ADDR_TWO = TWO.toAddress().toString();
const ADDR_THREE = THREE.toAddress().toString();
const NONCE = "000102030405060708090a0b0c0d0e0f";
const TS = 1763000000;
const BODY = "handoff: build the inbox";
const TO = "1GjcRUKdwqsnrxCHiDoHtF57rKqDd8oibT";

type TestEnv = {
  app: string; v: number; from: string; to: string; type: string; nonce: string; ts: number; body: string;
};
const baseEnv = (over: Partial<TestEnv> = {}): TestEnv => ({
  app: "dogfood", v: 1, from: ADDR_ONE, to: ADDR_TWO, type: "handoff", nonce: NONCE, ts: TS, body: BODY, ...over,
});

function locusScript(json: string): string {
  const data = Utils.toArray(json, "utf8");
  const head: number[] = [0x6a];
  if (data.length <= 75) head.push(data.length);
  else if (data.length <= 255) head.push(0x4c, data.length);
  else if (data.length <= 65535) head.push(0x4d, data.length & 0xff, (data.length >> 8) & 0xff);
  else throw new Error("fixture payload too large");
  return Utils.toHex([...head, ...data]);
}
function unsignedTx(outputs: { satoshis: number; lockingScript: Script }[]): Transaction {
  const tx = new Transaction();
  tx.addInput({ sourceTXID: "ab".repeat(32), sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
  for (const o of outputs) tx.addOutput(o);
  return tx;
}
function encodePushes(prefixHex: string, pushes: Buffer[]): string {
  const out: number[] = [...Utils.toArray(prefixHex, "hex")];
  for (const p of pushes) {
    if (p.length <= 75) out.push(p.length);
    else if (p.length <= 255) out.push(0x4c, p.length);
    else if (p.length <= 65535) out.push(0x4d, p.length & 0xff, (p.length >> 8) & 0xff);
    else throw new Error("fixture push too large");
    out.push(...p);
  }
  return Utils.toHex(out);
}
function badAipScript(env: TestEnv): string {
  const good = buildMessageScript(ONE, env);
  const { pushes } = parseMessageScript(good);
  const pre = aipPreimage(pushes.slice(0, 14));
  const sig = Buffer.from(BSM.sign(Array.from(pre), THREE, "base64") as string, "base64");
  return encodePushes("006a", [...pushes.slice(0, 17), sig]);
}
/** out0 = 546-sat tip to recipient, out1 = message, out2 = change to sender. */
function messageTx(opts: { sender?: PrivateKey; env?: Partial<TestEnv>; transport?: "option-a" | "option-b"; tipTo?: string; badAip?: boolean } = {}): Transaction {
  const sender = opts.sender ?? ONE;
  const env = baseEnv(opts.env);
  const tipTo = opts.tipTo ?? env.to;
  let scriptHex: string;
  if ((opts.transport ?? "option-a") === "option-a") {
    scriptHex = opts.badAip ? badAipScript(env) : buildMessageScript(sender, env);
  } else {
    const recipientKey = tipTo === ADDR_TWO ? TWO : tipTo === ADDR_THREE ? THREE : ONE;
    const signed = signEnvelope(sender, env);
    const payload = buildLocusMessagePayload(signed, recipientKey.toPublicKey().toString(), 7);
    scriptHex = locusScript(payload);
  }
  return unsignedTx([
    { satoshis: 546, lockingScript: new P2PKH().lock(tipTo) },
    { satoshis: 0, lockingScript: Script.fromHex(scriptHex) },
    { satoshis: 1000, lockingScript: new P2PKH().lock(sender.toAddress()) },
  ]);
}
type HistoryTable = Record<string, { confirmed: { tx_hash: string; height: number }[]; unconfirmed: string[] }>;
function wocStub(txs: Transaction[], history: HistoryTable) {
  const hexes = new Map(txs.map(t => [t.id("hex"), t.toHex()]));
  const urls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input); urls.push(url);
    const u = new URL(url);
    const hexMatch = u.pathname.match(/\/tx\/([a-f0-9]{64})\/hex$/);
    if (hexMatch) { const hex = hexes.get(hexMatch[1]!); return hex ? new Response(hex) : new Response("not found", { status: 404 }); }
    const addrMatch = u.pathname.match(/\/address\/([^/]+)\/(confirmed|unconfirmed)\/history$/);
    if (addrMatch) {
      const table = history[addrMatch[1]!] ?? { confirmed: [], unconfirmed: [] };
      if (addrMatch[2] === "unconfirmed") return new Response(JSON.stringify({ address: addrMatch[1], result: table.unconfirmed.map(tx_hash => ({ tx_hash })), error: "" }));
      const minHeight = Number(u.searchParams.get("height") ?? "0");
      const limit = Number(u.searchParams.get("limit") ?? "1000");
      const rows = table.confirmed.filter(r => r.height >= minHeight).sort((a, b) => a.height - b.height).slice(0, limit);
      return new Response(JSON.stringify({ address: addrMatch[1], result: rows, error: "" }));
    }
    return new Response("unexpected url", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, urls, hexes };
}
const tmpRoot = () => mkdtempSync(join(tmpdir(), "dogfood-s9-"));
function rootWithAddress(addr = ADDR_TWO): string {
  const root = tmpRoot();
  writeFileSync(join(root, "address.txt"), `${addr}\n`);
  return root;
}
const txidOf = (t: Transaction) => t.id("hex");
const tipsPath = (root: string) => join(root, "inbox-tips.json");

describe("S9 marking — received inbox tips", () => {
  test("rooted scan marks the received tip and records tipOutpoint on the entry", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx();
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900000 }], unconfirmed: [] } });
      const r = await scanInbox({ root, fetchFn, sleep: async () => {} });
      expect(r.entries.length).toBe(1);
      expect(r.entries[0]!.tipOutpoint).toBe(`${txidOf(tx)}.0`);
      expect(loadInboxTips(root).has(`${txidOf(tx)}.0`)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Option B pin tip is marked at its own vout", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx({ transport: "option-b" });
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900000 }], unconfirmed: [] } });
      const r = await scanInbox({ root, fetchFn, sleep: async () => {} });
      expect(r.entries.length).toBe(1);
      expect(r.entries[0]!.tipOutpoint).toBe(`${txidOf(tx)}.0`);
      expect(loadInboxTips(root).has(`${txidOf(tx)}.0`)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("unverified message still marks its tip (the UTXO exists regardless of signature)", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx({ badAip: true });
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900000 }], unconfirmed: [] } });
      const r = await scanInbox({ root, fetchFn, sleep: async () => {} });
      expect(r.entries.length).toBe(1);
      expect(r.entries[0]!.verified).toBe(false);
      expect(loadInboxTips(root).has(`${txidOf(tx)}.0`)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("tip paying a different address is not surfaced or marked for this vault", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx({ tipTo: ADDR_THREE });
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900000 }], unconfirmed: [] } });
      const r = await scanInbox({ root, fetchFn, sleep: async () => {} });
      expect(r.entries.length).toBe(0);
      expect(existsSync(tipsPath(root))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("keyless address-only scan creates no tips store", async () => {
    const root = tmpRoot();
    try {
      const tx = messageTx();
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900000 }], unconfirmed: [] } });
      const r = await scanInbox({ address: ADDR_TWO, fetchFn, sleep: async () => {} });
      expect(r.entries.length).toBe(1);
      expect(existsSync(tipsPath(root))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("mempool->confirmed rescan marks the tip exactly once", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx();
      const h1: HistoryTable = { [ADDR_TWO]: { confirmed: [], unconfirmed: [txidOf(tx)] } };
      const s1 = wocStub([tx], h1);
      await scanInbox({ root, fetchFn: s1.fetchFn, sleep: async () => {} });
      const h2: HistoryTable = { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900001 }], unconfirmed: [] } };
      const s2 = wocStub([tx], h2);
      await scanInbox({ root, fetchFn: s2.fetchFn, sleep: async () => {} });
      const tips = JSON.parse(readFileSync(tipsPath(root), "utf8")) as { tips: string[] };
      expect(tips.tips.filter(o => o === `${txidOf(tx)}.0`).length).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("backfill marks a pre-S9 entry lacking tipOutpoint", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx();
      // Seed a legacy entry (no tipOutpoint) + high-water so the scan won't reprocess it.
      const legacy: InboxEntry = {
        txid: txidOf(tx), height: 900000, confirmed: true, transport: "option-a",
        from: ADDR_ONE, to: ADDR_TWO, type: "handoff", nonce: NONCE, ts: TS, body: BODY,
        verified: true, untrusted: true, firstSeen: TS, bound: false, tipPayee: ADDR_TWO,
      };
      writeFileSync(join(root, "inbox.json"), JSON.stringify({ v: 1, highWater: 900000, seen: {}, entries: [legacy] }));
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [], unconfirmed: [] } });
      const r = await scanInbox({ root, fetchFn, sleep: async () => {} });
      expect(r.entries.length).toBe(1);
      expect(r.entries[0]!.tipOutpoint).toBe(`${txidOf(tx)}.0`);
      expect(loadInboxTips(root).has(`${txidOf(tx)}.0`)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("backfill is bounded by maxBackfillFetches and fail-safe on fetch error", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx();
      const legacy: InboxEntry = {
        txid: txidOf(tx), height: 900000, confirmed: true, transport: "option-a",
        from: ADDR_ONE, to: ADDR_TWO, type: "handoff", nonce: NONCE, ts: TS, body: BODY,
        verified: true, untrusted: true, firstSeen: TS, bound: false, tipPayee: ADDR_TWO,
      };
      writeFileSync(join(root, "inbox.json"), JSON.stringify({ v: 1, highWater: 900000, seen: {}, entries: [legacy] }));
      // Budget 0 -> no backfill fetch, entry stays unmarked.
      const empty = wocStub([tx], { [ADDR_TWO]: { confirmed: [], unconfirmed: [] } });
      const r0 = await scanInbox({ root, fetchFn: empty.fetchFn, sleep: async () => {}, maxBackfillFetches: 0 });
      expect(r0.entries[0]!.tipOutpoint).toBeUndefined();
      expect(existsSync(tipsPath(root))).toBe(false);
      // Fetch fails (tx not in stub) -> fail-safe, no throw, still unmarked.
      const missing = wocStub([], { [ADDR_TWO]: { confirmed: [], unconfirmed: [] } });
      const r1 = await scanInbox({ root, fetchFn: missing.fetchFn, sleep: async () => {} });
      expect(r1.entries[0]!.tipOutpoint).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("corrupt tips store makes the scan fail closed", async () => {
    const root = rootWithAddress();
    try {
      const tx = messageTx();
      writeFileSync(tipsPath(root), "{not json");
      const { fetchFn } = wocStub([tx], { [ADDR_TWO]: { confirmed: [{ tx_hash: txidOf(tx), height: 900000 }], unconfirmed: [] } });
      await expect(scanInbox({ root, fetchFn, sleep: async () => {} })).rejects.toThrow(/REJECTED/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// ---- Funding-rail fixtures -------------------------------------------------
function spendRoot(): { root: string; address: string } {
  const root = tmpRoot();
  initVault(root);
  allowDestination(root, TO);
  return { root, address: loadVault(root).address };
}
/** A normal funding coin + a separate 546-sat received tip, both paying the vault. */
function coins(address: string, normalSats = 5000) {
  const normal = new Transaction(); normal.addOutput({ satoshis: normalSats, lockingScript: new P2PKH().lock(address) });
  const tip = new Transaction(); tip.addOutput({ satoshis: 546, lockingScript: new P2PKH().lock(address) });
  return {
    normal, tip,
    normalId: normal.id("hex"), tipId: tip.id("hex"),
    utxos: [
      { tx_hash: tip.id("hex"), tx_pos: 0, value: 546 },
      { tx_hash: normal.id("hex"), tx_pos: 0, value: normalSats },
    ],
    hexFor: (id: string) => (id === normal.id("hex") ? normal.toHex() : tip.toHex()),
  };
}
const inputsOf = (raw: string) => Transaction.fromHex(raw).inputs.map(i => `${i.sourceTXID}.${i.sourceOutputIndex}`);

describe("S9 exclusion — send rails", () => {
  test("sendPayment never selects a marked received tip", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      let raw = "";
      const r = await sendPayment({
        root, to: TO, amount: 1000,
        fetchUtxos: async () => c.utxos, fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => { raw = x; return { txid: Transaction.fromHex(x).id("hex") }; },
      });
      expect(r.ok).toBe(true);
      expect(inputsOf(raw)).not.toContain(`${c.tipId}.0`);
      expect(inputsOf(raw)).toContain(`${c.normalId}.0`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("sendPayment with only marked tips is INSUFFICIENT and broadcasts nothing", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      let broadcasts = 0;
      const r = await sendPayment({
        root, to: TO, amount: 100,
        fetchUtxos: async () => [c.utxos[0]!], fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => { broadcasts++; return { txid: Transaction.fromHex(x).id("hex") }; },
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("INSUFFICIENT");
      expect(broadcasts).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("splitPayment excludes marked received tips", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address, 50000);
      markInboxTip(root, `${c.tipId}.0`);
      let raw = "";
      const r = await splitPayment({
        root, pieceSats: 10000,
        fetchUtxos: async () => c.utxos, fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => { raw = x; return { txid: Transaction.fromHex(x).id("hex") }; },
      });
      expect(r.ok).toBe(true);
      expect(inputsOf(raw)).not.toContain(`${c.tipId}.0`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("sendRaw excludes marked received tips", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      let raw = "";
      const r = await sendRaw({
        root, to: TO, amount: 1000,
        fetchUtxos: async () => c.utxos, fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => { raw = x; return { txid: Transaction.fromHex(x).id("hex") }; },
      });
      expect(r.ok).toBe(true);
      expect(inputsOf(raw)).not.toContain(`${c.tipId}.0`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("sweep intentionally still spends marked tips (explicit owner drain = pin transfer)", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      let raw = "";
      const r = await sweepPayment({
        root, to: TO,
        fetchUtxos: async () => c.utxos, fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => { raw = x; return { txid: Transaction.fromHex(x).id("hex") }; },
      });
      expect(r.ok).toBe(true);
      expect(inputsOf(raw)).toContain(`${c.tipId}.0`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("corrupt tips store makes sendPayment fail closed", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      writeFileSync(tipsPath(root), "{bad");
      const r = await sendPayment({
        root, to: TO, amount: 1000,
        fetchUtxos: async () => c.utxos, fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => ({ txid: Transaction.fromHex(x).id("hex") }),
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toMatch(/REJECTED/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("S9 exclusion — allowance funding", () => {
  test("fundAllowance with only marked tips is INSUFFICIENT", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      const r = await fundAllowance({
        root, agentPubHex: PrivateKey.fromRandom().toPublicKey().toString(), amount: 100,
        fetchUtxos: async () => [c.utxos[0]!], fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => ({ txid: Transaction.fromHex(x).id("hex") }),
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("INSUFFICIENT");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("fundAllowance selects the non-tip coin when both are present", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address, 50000);
      markInboxTip(root, `${c.tipId}.0`);
      let raw = "";
      const r = await fundAllowance({
        root, agentPubHex: PrivateKey.fromRandom().toPublicKey().toString(), amount: 10000,
        fetchUtxos: async () => c.utxos, fetchTxHex: async id => c.hexFor(id),
        broadcast: async x => { raw = x; return { txid: Transaction.fromHex(x).id("hex") }; },
      });
      expect(r.ok).toBe(true);
      expect(inputsOf(raw)).not.toContain(`${c.tipId}.0`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("S9 exclusion — x402 direct rail", () => {
  test("settleBsvX402 honors an injected inboxTips exclusion set", async () => {
    const key = PrivateKey.fromHex("1".padStart(64, "0"));
    const from = key.toAddress();
    const payTo = PrivateKey.fromHex("2".padStart(64, "0")).toAddress();
    const policy: Policy = { maxSatsPerTx: 1000, maxSatsPerDay: 2000, maxSatsLifetime: null, allowlist: [payTo], killfileOn: false };
    const usage = { spentToday: 0, spentLifetime: 0 };
    const source = new Transaction(); source.addOutput({ satoshis: 2000, lockingScript: new P2PKH().lock(from) });
    const sourceId = source.id("hex");
    const woc = "https://api.whatsonchain.com/v1/bsv/main";
    const fetchFn = (async (input: any) => {
      const u = String(input);
      if (u === "https://merchant.example/v1/fortune") return Response.json({ accepts: [{ scheme: "bsv-direct", network: "bsv-main", satoshis: 500, payTo }] }, { status: 402 });
      if (u === `${woc}/address/${from}/unspent`) return Response.json([{ tx_hash: sourceId, tx_pos: 0, value: 2000 }]);
      if (u === `${woc}/tx/${sourceId}/hex`) return new Response(source.toHex());
      throw new Error(`Unexpected network: ${u}`);
    }) as typeof fetch;
    await expect(settleBsvX402({
      url: "https://merchant.example/v1/fortune", key, from, policy, usage,
      fetchFn, inboxTips: new Set([`${sourceId}.0`]),
    })).rejects.toMatchObject({ code: "INSUFFICIENT" });
  });
});

// ---- Bridge fixture (adapted from bridge-funded.test.ts) ------------------
const deposit = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const payoutHash = "0x" + "b".repeat(64), blockHash = "0x" + "c".repeat(64);
const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
function bridgeSetup(extraTip = false) {
  const root = tmpRoot(); initVault(root);
  const policy = JSON.parse(readFileSync(join(root, "policy.json"), "utf8"));
  policy.bridge = { maxSatsPerSwap: 200000, maxSatsPerDay: 500000 };
  writeFileSync(join(root, "policy.json"), JSON.stringify(policy));
  const vault = loadVault(root), pocket = deriveEvmAddress(vault.key);
  const source = new Transaction(); source.addOutput({ satoshis: 500000, lockingScript: new P2PKH().lock(vault.address) });
  const tip = new Transaction(); tip.addOutput({ satoshis: 546, lockingScript: new P2PKH().lock(vault.address) });
  if (extraTip) markInboxTip(root, `${tip.id("hex")}.0`);
  let raw = "", posts = 0, quotedAmount = 0;
  const provider: any = {
    name: "fixture",
    quote: async ({ fromAmountSats }: any) => { quotedAmount = fromAmountSats; return { provider: "fixture", fromAsset: "bsv", toAsset: "usdc-base", fromAmountSats, toAmount: 1000000 }; },
    create: async ({ quote }: any) => ({ provider: "fixture", id: "synthetic00001", depositAddress: deposit, depositAmountSats: quote.fromAmountSats, payoutAddress: pocket, payoutAmount: 1000000, status: "waiting" }),
    status: async (id: string) => ({ provider: "fixture", id, depositAddress: deposit, depositAmountSats: quotedAmount, payoutAddress: pocket, payoutAmount: 999999, status: "finished", depositHash: Transaction.fromHex(raw).id("hex"), payoutHash }),
  };
  const receipt: any = { status: "0x1", transactionHash: payoutHash, blockNumber: "0x64", blockHash, logs: [{ address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", topics: [transfer, "0x" + "0".repeat(64), "0x" + pocket.slice(2).toLowerCase().padStart(64, "0")], data: "0x" + (999999).toString(16).padStart(64, "0"), transactionHash: payoutHash, blockHash, blockNumber: "0x64", logIndex: "0x0", removed: false }] };
  const unspent = extraTip
    ? [{ tx_hash: tip.id("hex"), tx_pos: 0, value: 546 }, { tx_hash: source.id("hex"), tx_pos: 0, value: 500000 }]
    : [{ tx_hash: source.id("hex"), tx_pos: 0, value: 500000 }];
  const fetchFn = (async (u: any, i: any) => {
    const url = String(u);
    if (url.endsWith("/unspent")) return Response.json(unspent);
    if (url.endsWith("/" + source.id("hex") + "/hex")) return new Response(source.toHex());
    if (url.endsWith("/" + tip.id("hex") + "/hex")) return new Response(tip.toHex());
    if (url === "https://arc.gorillapool.io/v1/tx") { posts++; raw = JSON.parse(i.body).rawTx; return Response.json({ txid: Transaction.fromHex(raw).id("hex"), txStatus: "SEEN_ON_NETWORK" }); }
    if (raw && url.endsWith("/" + Transaction.fromHex(raw).id("hex") + "/hex")) return new Response(raw);
    if (raw && url.endsWith("/tx/hash/" + Transaction.fromHex(raw).id("hex"))) return Response.json({ txid: Transaction.fromHex(raw).id("hex"), confirmations: 2, blockhash: "d".repeat(64) });
    if (url === "https://mainnet.base.org") {
      const q = JSON.parse(i.body);
      const result = q.method === "eth_chainId" ? "0x2105"
        : q.method === "eth_call" ? "0x0"
        : q.method === "eth_getTransactionReceipt" ? receipt
        : q.method === "eth_blockNumber" ? "0x80"
        : q.method === "eth_getBlockByNumber" ? { number: q.params[0] === "finalized" ? "0x70" : q.params[0] === "latest" ? "0x63" : q.params[0], hash: blockHash }
        : undefined;
      if (result === undefined) throw Error("unexpected RPC");
      return Response.json({ jsonrpc: "2.0", id: q.id, result });
    }
    throw Error("Unexpected synthetic network " + url);
  }) as typeof fetch;
  return { root, provider, fetchFn, tipId: tip.id("hex"), get posts() { return posts; }, get raw() { return raw; }, get quotedAmount() { return quotedAmount; } };
}

describe("S9 exclusion — bridge funding", () => {
  test("fundBridge never spends a marked received tip", async () => {
    const f = bridgeSetup(true);
    try {
      const a = await funded.fundBridge({ root: f.root, providers: [f.provider], fromAmountSats: 100000, fetchFn: f.fetchFn });
      expect(a.state).toBe("awaiting-reconciliation");
      expect(f.posts).toBe(1);
      expect(inputsOf(f.raw)).not.toContain(`${f.tipId}.0`);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("fundBridge with only marked tips fails before any broadcast", async () => {
    const root = tmpRoot(); initVault(root);
    const policy = JSON.parse(readFileSync(join(root, "policy.json"), "utf8"));
    policy.bridge = { maxSatsPerSwap: 200000, maxSatsPerDay: 500000 };
    writeFileSync(join(root, "policy.json"), JSON.stringify(policy));
    const vault = loadVault(root);
    const tip = new Transaction(); tip.addOutput({ satoshis: 546, lockingScript: new P2PKH().lock(vault.address) });
    markInboxTip(root, `${tip.id("hex")}.0`);
    let posts = 0;
    const provider: any = { name: "fixture", quote: async ({ fromAmountSats }: any) => ({ provider: "fixture", fromAsset: "bsv", toAsset: "usdc-base", fromAmountSats, toAmount: 1000000 }), create: async () => ({ provider: "fixture", id: "s1", depositAddress: deposit, depositAmountSats: 100000, payoutAddress: deriveEvmAddress(vault.key), payoutAmount: 1000000, status: "waiting" }) };
    const fetchFn = (async (u: any, i: any) => {
      const url = String(u);
      if (url.endsWith("/unspent")) return Response.json([{ tx_hash: tip.id("hex"), tx_pos: 0, value: 546 }]);
      if (url.endsWith("/" + tip.id("hex") + "/hex")) return new Response(tip.toHex());
      if (url === "https://arc.gorillapool.io/v1/tx") { posts++; return Response.json({ txid: "x", txStatus: "SEEN_ON_NETWORK" }); }
      if (url === "https://mainnet.base.org") { const q = JSON.parse(i.body); const result = q.method === "eth_chainId" ? "0x2105" : q.method === "eth_getBlockByNumber" ? { number: "0x63", hash: blockHash } : undefined; if (result === undefined) throw Error("unexpected RPC"); return Response.json({ jsonrpc: "2.0", id: q.id, result }); }
      throw Error("Unexpected synthetic network " + url);
    }) as typeof fetch;
    try {
      await expect(funded.fundBridge({ root, providers: [provider], fromAmountSats: 100000, fetchFn })).rejects.toThrow();
      expect(posts).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("bridge balance probe excludes marked tips from the planned swap amount", async () => {
    // Normal coin 100000 + marked tip 546; auto-amount should plan on 100000 only.
    const root = tmpRoot(); initVault(root);
    const policy = JSON.parse(readFileSync(join(root, "policy.json"), "utf8"));
    policy.bridge = { maxSatsPerSwap: 200000, maxSatsPerDay: 500000 };
    writeFileSync(join(root, "policy.json"), JSON.stringify(policy));
    const vault = loadVault(root), pocket = deriveEvmAddress(vault.key);
    const source = new Transaction(); source.addOutput({ satoshis: 100000, lockingScript: new P2PKH().lock(vault.address) });
    const tip = new Transaction(); tip.addOutput({ satoshis: 546, lockingScript: new P2PKH().lock(vault.address) });
    markInboxTip(root, `${tip.id("hex")}.0`);
    let quoted = 0, raw = "";
    const provider: any = {
      name: "fixture",
      quote: async ({ fromAmountSats }: any) => { quoted = fromAmountSats; return { provider: "fixture", fromAsset: "bsv", toAsset: "usdc-base", fromAmountSats, toAmount: 1000000 }; },
      create: async ({ quote }: any) => ({ provider: "fixture", id: "s1", depositAddress: deposit, depositAmountSats: quote.fromAmountSats, payoutAddress: pocket, payoutAmount: 1000000, status: "waiting" }),
    };
    const fetchFn = (async (u: any, i: any) => {
      const url = String(u);
      if (url.endsWith("/unspent")) return Response.json([{ tx_hash: tip.id("hex"), tx_pos: 0, value: 546 }, { tx_hash: source.id("hex"), tx_pos: 0, value: 100000 }]);
      if (url.endsWith("/" + source.id("hex") + "/hex")) return new Response(source.toHex());
      if (url.endsWith("/" + tip.id("hex") + "/hex")) return new Response(tip.toHex());
      if (url === "https://arc.gorillapool.io/v1/tx") { raw = JSON.parse(i.body).rawTx; return Response.json({ txid: Transaction.fromHex(raw).id("hex"), txStatus: "SEEN_ON_NETWORK" }); }
      if (raw && url.endsWith("/" + Transaction.fromHex(raw).id("hex") + "/hex")) return new Response(raw);
      if (url === "https://mainnet.base.org") { const q = JSON.parse(i.body); const result = q.method === "eth_chainId" ? "0x2105" : q.method === "eth_call" ? "0x" + "0".repeat(64) : q.method === "eth_getBlockByNumber" ? { number: q.params[0] === "latest" ? "0x63" : q.params[0], hash: blockHash } : undefined; if (result === undefined) throw Error("unexpected RPC"); return Response.json({ jsonrpc: "2.0", id: q.id, result }); }
      throw Error("Unexpected synthetic network " + url);
    }) as typeof fetch;
    try {
      await funded.fundBridge({ root, providers: [provider], fetchFn });
      // available = 100000 - BRIDGE_FEE_RESERVE_SATS(1000) = 99000; tip excluded.
      expect(quoted).toBe(99000);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// ---- S9 integration regressions — production payX402 + Gryd mint ----------
// Preflight at 4ec57e3 proved both production paths still selected marked
// tips: payX402 never forwarded the exclusion set to settleBsvX402, and
// mintAgent filtered only value>1 before smallest-first selection. These
// pin the wired production boundaries (CLI/MCP share them); the injected
// low-level controls above stay as the settle-layer oracle.

describe("S9 exclusion — production payX402 orchestration", () => {
  const MERCHANT = "https://merchant.example/v1/fortune";
  function merchantDouble(c: ReturnType<typeof coins>, opts: { onlyTip?: boolean } = {}) {
    const state = { payments: 0, raw: "" };
    const requirement = { scheme: "bsv-direct", network: "bsv-main", satoshis: 100, payTo: TO };
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u === MERCHANT) {
        const hex = new Headers(init?.headers).get("X-BSV-PAYMENT");
        if (!hex) return Response.json({ accepts: [requirement] }, { status: 402 });
        state.payments++; state.raw = hex;
        return new Response("paid", { status: 200, headers: {
          "X-PAYMENT-RESPONSE": Buffer.from(JSON.stringify({ success: true, network: "bsv-main", transaction: Transaction.fromHex(hex).id("hex") })).toString("base64"),
        } });
      }
      if (u.endsWith("/unspent")) return Response.json(opts.onlyTip ? [c.utxos[0]!] : c.utxos);
      const m = u.match(/\/tx\/([a-f0-9]{64})\/hex$/);
      if (m) return new Response(c.hexFor(m[1]!));
      throw new Error(`Unexpected network: ${u}`);
    }) as typeof fetch;
    return { fetchFn, state };
  }

  test("production payX402 selects the ordinary coin, never the marked tip", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      const { fetchFn, state } = merchantDouble(c);
      const mocked = spyOn(globalThis, "fetch").mockImplementation(fetchFn);
      try {
        const r = await payX402(root, MERCHANT);
        if (!("txid" in r)) throw new Error("Expected BSV settlement");
        expect(inputsOf(state.raw)).not.toContain(`${c.tipId}.0`);
        expect(inputsOf(state.raw)).toContain(`${c.normalId}.0`);
        expect(state.payments).toBe(1);
        const rows = readFileSync(vaultPaths(root).log, "utf8").trim().split("\n").map(l => JSON.parse(l));
        expect(rows).toEqual([expect.objectContaining({ asset: "bsv", amount: 100, to: TO, txid: r.txid })]);
        expect(inspectPaymentHold(root).blocked).toBe(false);
      } finally { mocked.mockRestore(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("production payX402 with only marked tips is INSUFFICIENT and submits no payment", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      markInboxTip(root, `${c.tipId}.0`);
      const { fetchFn, state } = merchantDouble(c, { onlyTip: true });
      const mocked = spyOn(globalThis, "fetch").mockImplementation(fetchFn);
      try {
        await expect(payX402(root, MERCHANT)).rejects.toMatchObject({ code: "INSUFFICIENT" });
        expect(state.payments).toBe(0);
        expect(inspectPaymentHold(root).blocked).toBe(false);
      } finally { mocked.mockRestore(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("production payX402 fails closed on a corrupt tips store", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address);
      writeFileSync(tipsPath(root), "{bad");
      const { fetchFn, state } = merchantDouble(c);
      const mocked = spyOn(globalThis, "fetch").mockImplementation(fetchFn);
      try {
        await expect(payX402(root, MERCHANT)).rejects.toThrow(/REJECTED/);
        expect(state.payments).toBe(0);
        expect(inspectPaymentHold(root).blocked).toBe(false);
      } finally { mocked.mockRestore(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("S9 exclusion — Gryd origination mint", () => {
  function mintDouble(c: ReturnType<typeof coins>, opts: { onlyTip?: boolean } = {}) {
    let raw = "", broadcasts = 0;
    const fetchFn = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("/unspent")) return Response.json(opts.onlyTip ? [c.utxos[0]!] : c.utxos);
      const m = u.match(/\/tx\/([a-f0-9]{64})\/hex$/);
      if (m) return new Response(c.hexFor(m[1]!));
      throw new Error(`Unexpected network: ${u}`);
    }) as typeof fetch;
    const broadcast = async (r: string) => { broadcasts++; raw = r; return { txid: Transaction.fromHex(r).id("hex") }; };
    return { fetchFn, broadcast, get raw() { return raw; }, get broadcasts() { return broadcasts; } };
  }
  const mintOpts = (root: string, d: ReturnType<typeof mintDouble>, extra: Record<string, unknown> = {}) =>
    ({ root, name: "Scout", lat: 12.5, lng: -20, fetchFn: d.fetchFn, broadcast: d.broadcast, ...extra });

  test("mint preview excludes the marked tip on the shared selection path", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address, 3000);
      markInboxTip(root, `${c.tipId}.0`);
      const d = mintDouble(c);
      const r = await mintAgent(mintOpts(root, d, { noBroadcast: true }));
      expect(r.mode).toBe("preview");
      if (r.mode !== "preview") throw new Error("mode");
      expect(r.inputs[0]!.outpoint).toBe(`${c.normalId}_0`);
      expect(r.inputs.some(i => i.outpoint === `${c.tipId}.0`)).toBe(false);
      expect(JSON.stringify(r)).not.toMatch(/rawTx|signature/);
      expect(d.broadcasts).toBe(0);
      expect(existsSync(join(root, "gryd-mints"))).toBe(false);
      expect(inspectPaymentHold(root).blocked).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("mint broadcast never spends the marked tip", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address, 3000);
      markInboxTip(root, `${c.tipId}.0`);
      const d = mintDouble(c);
      const r = await mintAgent(mintOpts(root, d));
      expect(r.mode).toBe("broadcast");
      expect(inputsOf(d.raw)).not.toContain(`${c.tipId}.0`);
      expect(inputsOf(d.raw)).toContain(`${c.normalId}.0`);
      expect(d.broadcasts).toBe(1);
      expect(inspectPaymentHold(root).blocked).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("mint with only marked tips is INSUFFICIENT before reservation", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address, 3000);
      markInboxTip(root, `${c.tipId}.0`);
      const d = mintDouble(c, { onlyTip: true });
      await expect(mintAgent(mintOpts(root, d))).rejects.toThrow(/Insufficient main payment coins/);
      expect(d.broadcasts).toBe(0);
      expect(inspectPaymentHold(root).blocked).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("corrupt tips store makes mint fail closed before broadcast", async () => {
    const { root, address } = spendRoot();
    try {
      const c = coins(address, 3000);
      writeFileSync(tipsPath(root), "{bad");
      const d = mintDouble(c);
      await expect(mintAgent(mintOpts(root, d))).rejects.toThrow(/REJECTED/);
      expect(d.broadcasts).toBe(0);
      expect(inspectPaymentHold(root).blocked).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
