// S8 — Negotiation: typed offers. RED suite first (repo TDD gate).
// Wire format pinned by the S1 codec: typed bodies are JSON OBJECTS —
// offer {offerId, doorGenesisTxid, doorOwnerAddress, scope, expiryHeight,
// maxEgressBytes?, reason}; accept {offerId, doorGenesisTxid, scopeHash,
// sessionPubHex, reason?}; decline {offerId, doorGenesisTxid, scopeHash,
// reason?}. Doctrine (mirrors S4): bodies validated with the SAME rules
// requests.ts applies at filing, before any key or chain access; scope
// travels byte-pinned; expiryHeight REQUIRED on offers (filable as a grant);
// the accept->filing bridge never auto-files; offers/accepts are hints — the
// chain is the truth. Zero broadcasts: every transport intercepted.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P2PKH, PrivateKey, Script, Transaction } from "@bsv/sdk";
import { initVault, loadVault, vaultPaths } from "./vault";
import { doorInit, loadOspDoor } from "./osp";
import { approveRequest, fileRequest, listRequests } from "./requests";
import { sendAgentMessage } from "./agent-message-send";
import { scanInbox } from "./agent-message-inbox";
import { jcs, scopeHashHex } from "./osp-scope";
import { ospAddress, ospTipScriptHex } from "./osp-address";
import { mockFetch } from "./test-support/fetch";
import {
  parseOfferBody,
  parseOfferAcceptBody,
  parseOfferDeclineBody,
  offerScopeHash,
  matchOffer,
  matchOfferAccept,
  offerAcceptToFilingInput,
} from "./agent-message-offer";

const ONE = PrivateKey.fromString("1".padStart(64, "0"), 16);
const TWO = PrivateKey.fromString("2".padStart(64, "0"), 16);
const ADDR_ONE = ONE.toAddress();
const ADDR_TWO = TWO.toAddress();
const TXID_A = "ab".repeat(32);
const TXID_B = "cd".repeat(32);
const OFFER_ID = "11".repeat(32);
const SESSION_PUB = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const UNPAID_SCOPE = '{"allow":["read:users"],"rate":"60/min","salt":"00112233445566778899aabbccddeeff"}';
const SCOPE_HASH = scopeHashHex(UNPAID_SCOPE);
const WOC = "https://api.whatsonchain.com/v1/bsv/main";
const ARC = "https://arc.gorillapool.io/v1/tx";

const scratch = () => mkdtempSync(join(tmpdir(), "dogfood-msg-offer-"));

function paidScope(script: string, sats = 10): string {
  return jcs({ allow: ["read:users"], payment: { amount_sats: sats, script }, salt: "ff".repeat(16) });
}

function offerBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    offerId: OFFER_ID,
    doorGenesisTxid: TXID_A,
    doorOwnerAddress: ADDR_TWO,
    scope: UNPAID_SCOPE,
    expiryHeight: 950000,
    reason: "read access on terms",
    ...over,
  });
}

function acceptBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    offerId: OFFER_ID,
    doorGenesisTxid: TXID_A,
    scopeHash: SCOPE_HASH,
    sessionPubHex: SESSION_PUB,
    ...over,
  });
}

function declineBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ offerId: OFFER_ID, doorGenesisTxid: TXID_A, scopeHash: SCOPE_HASH, ...over });
}

function enableMessages(root: string, block: Record<string, unknown> = { maxPerDay: 10, maxBodyBytes: 8192 }): void {
  const path = vaultPaths(root).policy;
  const policy = JSON.parse(readFileSync(path, "utf8"));
  policy.messages = block;
  writeFileSync(path, JSON.stringify(policy, null, 2));
}

function funding(root: string, value = 100_000) {
  const v = loadVault(root);
  const src = new Transaction();
  src.addOutput({ satoshis: value, lockingScript: new P2PKH().lock(v.address) });
  const hex = src.toHex();
  const coin = { tx_hash: src.id("hex"), tx_pos: 0, value };
  return { coin, fetchUtxos: async () => [coin], fetchTxHex: async () => hex };
}

function intercepted() {
  const sent: string[] = [];
  return {
    sent,
    broadcast: async (rawTx: string) => {
      sent.push(rawTx);
      return { txid: Transaction.fromHex(rawTx).id("hex") };
    },
  };
}

function ospVault(root: string) {
  initVault(root);
  const raw = JSON.parse(readFileSync(vaultPaths(root).policy, "utf8"));
  raw.osp = { maxSatsPerTx: 1000, maxSatsPerDay: 5000 };
  writeFileSync(vaultPaths(root).policy, JSON.stringify(raw, null, 2) + "\n");
  const vault = loadVault(root);
  const vaultScript = new P2PKH().lock(vault.address).toHex();
  const tipScript = ospTipScriptHex(vault.key);
  const owner = ospAddress(vault.key);
  const seed = new Transaction();
  seed.addInput({ sourceTXID: "00".repeat(32), sourceOutputIndex: 0xffffffff, unlockingScript: Script.fromASM("OP_0") });
  seed.addOutput({ satoshis: 100_000, lockingScript: Script.fromHex(vaultScript) });
  const state = {
    tip: null as { txid: string; vout: number } | null,
    txs: new Map<string, string>([[seed.id("hex"), seed.toHex()]]),
    broadcasts: [] as Transaction[],
  };
  const fetchFn = mockFetch(async (input, init) => {
    const u = String(input);
    if (u === `${WOC}/address/${vault.address}/unspent`)
      return Response.json([{ tx_hash: seed.id("hex"), tx_pos: 0, value: 100_000 }]);
    if (u === `${WOC}/address/${owner}/unspent`)
      return Response.json(state.tip ? [{ tx_hash: state.tip.txid, tx_pos: state.tip.vout, value: 1 }] : []);
    const hexMatch = u.match(new RegExp(`^${WOC}/tx/([0-9a-f]{64})/hex$`));
    if (hexMatch) {
      const hex = state.txs.get(hexMatch[1]!);
      if (!hex) throw new Error("Unexpected network: unknown tx " + hexMatch[1]);
      return new Response(hex);
    }
    if (u === ARC && init?.method === "POST") {
      const rawTx = (JSON.parse(String(init.body)) as { rawTx: string }).rawTx;
      const tx = Transaction.fromHex(rawTx);
      const txid = tx.id("hex");
      state.txs.set(txid, rawTx);
      state.broadcasts.push(tx);
      state.tip = null;
      tx.outputs.forEach((o, i) => {
        if (o.satoshis === 1 && o.lockingScript.toHex() === tipScript) state.tip = { txid, vout: i };
      });
      return Response.json({ txid, txStatus: "SEEN_ON_NETWORK" });
    }
    throw new Error(`Unexpected network: ${u}`);
  });
  return { vault, vaultScript, tipScript, owner, state, fetchFn };
}

describe("parseOfferBody (validation parity with requests.ts)", () => {
  test("valid full body round-trips with every optional field", () => {
    const o = parseOfferBody(offerBody({ maxEgressBytes: 4096 }));
    expect(o.offerId).toBe(OFFER_ID);
    expect(o.doorGenesisTxid).toBe(TXID_A);
    expect(o.doorOwnerAddress).toBe(ADDR_TWO);
    expect(o.scope).toBe(UNPAID_SCOPE);
    expect(o.expiryHeight).toBe(950000);
    expect(o.maxEgressBytes).toBe(4096);
    expect(o.reason).toBe("read access on terms");
  });

  test("valid minimal body: maxEgressBytes absent, required fields pinned", () => {
    const o = parseOfferBody(offerBody());
    expect(o.maxEgressBytes).toBeUndefined();
    expect(o.expiryHeight).toBe(950000);
    expect(o.scope).toBe(UNPAID_SCOPE);
  });

  test("object bodies parse identically to their JSON text (inbox form)", () => {
    const text = offerBody({ maxEgressBytes: 4096 });
    expect(parseOfferBody(JSON.parse(text))).toEqual(parseOfferBody(text));
  });

  test("required fields: offerId, door, scope, expiryHeight, reason", () => {
    for (const k of ["offerId", "doorGenesisTxid", "doorOwnerAddress", "scope", "expiryHeight", "reason"]) {
      const { [k]: _drop, ...rest } = JSON.parse(offerBody());
      expect(() => parseOfferBody(JSON.stringify(rest))).toThrow(/required|missing/i);
    }
  });

  test("expiryHeight is REQUIRED (an offer must be filable as a grant)", () => {
    const { expiryHeight: _drop, ...rest } = JSON.parse(offerBody());
    expect(() => parseOfferBody(JSON.stringify(rest))).toThrow();
  });

  test("non-JSON and non-object bodies reject", () => {
    expect(() => parseOfferBody("not json")).toThrow();
    expect(() => parseOfferBody("[]")).toThrow();
    expect(() => parseOfferBody("null")).toThrow();
    expect(() => parseOfferBody('"str"')).toThrow();
  });

  test("unknown fields reject (never ignored)", () => {
    expect(() => parseOfferBody(offerBody({ extra: 1 }))).toThrow(/unknown/i);
  });

  test("offerId and doorGenesisTxid must be 64 lowercase hex", () => {
    for (const k of ["offerId", "doorGenesisTxid"]) {
      expect(() => parseOfferBody(offerBody({ [k]: TXID_A.toUpperCase() }))).toThrow();
      expect(() => parseOfferBody(offerBody({ [k]: "ab".repeat(31) }))).toThrow();
      expect(() => parseOfferBody(offerBody({ [k]: 42 }))).toThrow();
    }
  });

  test("doorOwnerAddress must be strict mainnet P2PKH (P2SH rejected)", () => {
    const p2sh = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
    expect(() => parseOfferBody(offerBody({ doorOwnerAddress: p2sh }))).toThrow();
    expect(() => parseOfferBody(offerBody({ doorOwnerAddress: "garbage" }))).toThrow();
    expect(() => parseOfferBody(offerBody({ doorOwnerAddress: ADDR_ONE }))).not.toThrow();
  });

  test("scope: empty, oversized and non-canonical reject", () => {
    expect(() => parseOfferBody(offerBody({ scope: "" }))).toThrow();
    const big = jcs({ allow: ["x".repeat(4100)], salt: "00".repeat(16) });
    expect(() => parseOfferBody(offerBody({ scope: big }))).toThrow();
    const nonCanonical = '{"salt":"00112233445566778899aabbccddeeff","allow":["read:users"],"rate":"60/min"}';
    expect(() => parseOfferBody(offerBody({ scope: nonCanonical }))).toThrow();
  });

  test("scope payment must be the wallet's 25-byte P2PKH restriction", () => {
    const payeeScript = new P2PKH().lock(ADDR_ONE).toHex();
    expect(() => parseOfferBody(offerBody({ scope: paidScope(payeeScript) }))).not.toThrow();
    const p2shScript = "a914" + "11".repeat(20) + "87";
    expect(() => parseOfferBody(offerBody({ scope: paidScope(p2shScript) }))).toThrow();
    expect(() => parseOfferBody(offerBody({ scope: jcs({ allow: ["read:users"], payment: { amount_sats: 10, address: ADDR_ONE }, salt: "00".repeat(16) }) }))).toThrow();
  });

  test("expiryHeight bounds: integer [1, 2^32-1], 0 rejects (filing rule)", () => {
    for (const bad of [0, -1, 1.5, 0x100000000, "900000"]) {
      expect(() => parseOfferBody(offerBody({ expiryHeight: bad }))).toThrow();
    }
    expect(() => parseOfferBody(offerBody({ expiryHeight: 1 }))).not.toThrow();
    expect(() => parseOfferBody(offerBody({ expiryHeight: 0xffffffff }))).not.toThrow();
  });

  test("maxEgressBytes must be a positive safe integer", () => {
    for (const bad of [0, -1, 1.5, "65536"]) {
      expect(() => parseOfferBody(offerBody({ maxEgressBytes: bad }))).toThrow();
    }
  });

  test("reason rules match requests.ts (single line, <=280 bytes, no controls)", () => {
    expect(() => parseOfferBody(offerBody({ reason: "x".repeat(281) }))).toThrow();
    expect(() => parseOfferBody(offerBody({ reason: "line\nbreak" }))).toThrow();
    expect(() => parseOfferBody(offerBody({ reason: "ok reason" }))).not.toThrow();
  });
});

describe("parseOfferAcceptBody", () => {
  test("valid accept round-trips; reason optional", () => {
    const a = parseOfferAcceptBody(acceptBody());
    expect(a).toEqual({ offerId: OFFER_ID, doorGenesisTxid: TXID_A, scopeHash: SCOPE_HASH, sessionPubHex: SESSION_PUB });
    const withReason = parseOfferAcceptBody(acceptBody({ reason: "accepting terms" }));
    expect(withReason.reason).toBe("accepting terms");
  });

  test("object bodies parse identically to JSON text", () => {
    expect(parseOfferAcceptBody(JSON.parse(acceptBody()))).toEqual(parseOfferAcceptBody(acceptBody()));
  });

  test("required: offerId, doorGenesisTxid, scopeHash, sessionPubHex", () => {
    for (const k of ["offerId", "doorGenesisTxid", "scopeHash", "sessionPubHex"]) {
      const { [k]: _drop, ...rest } = JSON.parse(acceptBody());
      expect(() => parseOfferAcceptBody(JSON.stringify(rest))).toThrow();
    }
  });

  test("unknown fields reject; hex shapes enforced", () => {
    expect(() => parseOfferAcceptBody(acceptBody({ extra: true }))).toThrow(/unknown/i);
    expect(() => parseOfferAcceptBody(acceptBody({ scopeHash: "ef".repeat(31) }))).toThrow();
    expect(() => parseOfferAcceptBody(acceptBody({ offerId: TXID_A.toUpperCase() }))).toThrow();
    expect(() => parseOfferAcceptBody("nope")).toThrow();
    expect(() => parseOfferAcceptBody("[]")).toThrow();
  });

  test("sessionPubHex must be 33-byte compressed lowercase hex (02/03)", () => {
    for (const bad of [SESSION_PUB.toUpperCase(), SESSION_PUB.slice(0, 65), "zz".repeat(33), "04" + SESSION_PUB.slice(2), 42]) {
      expect(() => parseOfferAcceptBody(acceptBody({ sessionPubHex: bad }))).toThrow();
    }
  });

  test("optional reason still obeys the single-line <=280 rule", () => {
    expect(() => parseOfferAcceptBody(acceptBody({ reason: "x".repeat(281) }))).toThrow();
    expect(() => parseOfferAcceptBody(acceptBody({ reason: "a\nb" }))).toThrow();
  });
});

describe("parseOfferDeclineBody", () => {
  test("valid decline round-trips; reason optional", () => {
    const d = parseOfferDeclineBody(declineBody());
    expect(d).toEqual({ offerId: OFFER_ID, doorGenesisTxid: TXID_A, scopeHash: SCOPE_HASH });
    expect(parseOfferDeclineBody(declineBody({ reason: "too expensive" })).reason).toBe("too expensive");
  });

  test("required: offerId, doorGenesisTxid, scopeHash; unknown reject", () => {
    for (const k of ["offerId", "doorGenesisTxid", "scopeHash"]) {
      const { [k]: _drop, ...rest } = JSON.parse(declineBody());
      expect(() => parseOfferDeclineBody(JSON.stringify(rest))).toThrow();
    }
    expect(() => parseOfferDeclineBody(declineBody({ extra: 1 }))).toThrow(/unknown/i);
    expect(() => parseOfferDeclineBody(declineBody({ scopeHash: "zz" }))).toThrow();
    expect(() => parseOfferDeclineBody("[]")).toThrow();
  });
});

describe("offerScopeHash + matchOffer + matchOfferAccept", () => {
  test("offerScopeHash reproduces from the exact byte-pinned scope", () => {
    const o = parseOfferBody(offerBody());
    expect(offerScopeHash(o)).toBe(SCOPE_HASH);
  });

  test("matchOffer binds genesis txid AND owner address exactly", () => {
    const o = parseOfferBody(offerBody());
    const door = { genesisDisplayTxid: TXID_A, ownerAddress: ADDR_TWO };
    expect(matchOffer(o, door)).toBe(true);
    expect(matchOffer(o, { ...door, genesisDisplayTxid: TXID_B })).toBe(false);
    expect(matchOffer(o, { ...door, ownerAddress: ADDR_ONE })).toBe(false);
  });

  test("matchOfferAccept binds offerId, door AND scopeHash", () => {
    const o = parseOfferBody(offerBody());
    const a = parseOfferAcceptBody(acceptBody());
    expect(matchOfferAccept(a, o)).toBe(true);
    expect(matchOfferAccept(parseOfferAcceptBody(acceptBody({ offerId: TXID_B })), o)).toBe(false);
    expect(matchOfferAccept(parseOfferAcceptBody(acceptBody({ doorGenesisTxid: TXID_B })), o)).toBe(false);
    expect(matchOfferAccept(parseOfferAcceptBody(acceptBody({ scopeHash: "ef".repeat(32) })), o)).toBe(false);
  });
});

describe("offerAcceptToFilingInput (negotiation -> pay+unlock bridge)", () => {
  test("accept + matched offer -> filable grant input, scope byte-pinned", () => {
    const root = scratch();
    try {
      initVault(root);
      const o = parseOfferBody(offerBody({ maxEgressBytes: 4096 }));
      const a = parseOfferAcceptBody(acceptBody({ reason: "accepting" }));
      const input = offerAcceptToFilingInput(a, o, "bench");
      expect(input.kind).toBe("osp-grant");
      expect(input.door).toBe("bench");
      expect(input.scopeCanonical).toBe(UNPAID_SCOPE); // byte-pinned from the offer
      expect(input.sessionPubHex).toBe(SESSION_PUB); // from the accept
      expect(input.expiryHeight).toBe(950000); // from the offer
      expect(input.maxEgressBytes).toBe(4096);
      expect(input.reason).toBe("accepting"); // accept reason wins
      const { request, created } = fileRequest(root, input);
      expect(created).toBe(true);
      expect(request.scopeCanonical).toBe(UNPAID_SCOPE);
      expect(request.sessionPubHex).toBe(SESSION_PUB);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("reason falls back to the offer when the accept omits it", () => {
    const o = parseOfferBody(offerBody());
    const a = parseOfferAcceptBody(acceptBody());
    const input = offerAcceptToFilingInput(a, o, "bench");
    expect(input.reason).toBe("read access on terms");
  });

  test("omits absent maxEgressBytes; expiry always carries (required on offer)", () => {
    const o = parseOfferBody(offerBody());
    const a = parseOfferAcceptBody(acceptBody());
    const input = offerAcceptToFilingInput(a, o, "bench");
    expect("maxEgressBytes" in input).toBe(false);
    expect(input.expiryHeight).toBe(950000);
  });

  test("throws on offerId / door / scopeHash mismatch (never files a stray accept)", () => {
    const o = parseOfferBody(offerBody());
    expect(() => offerAcceptToFilingInput(parseOfferAcceptBody(acceptBody({ offerId: TXID_B })), o, "bench")).toThrow(/offer/i);
    expect(() => offerAcceptToFilingInput(parseOfferAcceptBody(acceptBody({ doorGenesisTxid: TXID_B })), o, "bench")).toThrow(/door/i);
    expect(() => offerAcceptToFilingInput(parseOfferAcceptBody(acceptBody({ scopeHash: "ef".repeat(32) })), o, "bench")).toThrow(/scope/i);
  });
});

describe("sendAgentMessage typed offer bodies (S8 extension)", () => {
  test("osp.offer / accept / decline with valid bodies send", async () => {
    const root = scratch();
    try {
      initVault(root);
      enableMessages(root);
      const f = funding(root);
      const wire = intercepted();
      for (const [type, body] of [["osp.offer", offerBody()], ["osp.offer.accept", acceptBody()], ["osp.offer.decline", declineBody()]] as const) {
        const r = await sendAgentMessage({ root, to: ADDR_TWO, body, type, ...f, broadcast: wire.broadcast });
        expect(r.ok).toBe(true);
      }
      expect(wire.sent.length).toBe(3);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("malformed typed body rejects BEFORE any fetch or broadcast", async () => {
    const root = scratch();
    try {
      initVault(root);
      enableMessages(root);
      let fetched = false;
      const wire = intercepted();
      const guard = { fetchUtxos: async () => { fetched = true; return []; }, fetchTxHex: async () => { fetched = true; return ""; }, broadcast: wire.broadcast };
      const badOffer = await sendAgentMessage({ root, to: ADDR_TWO, body: offerBody({ scope: "" }), type: "osp.offer", ...guard });
      expect(badOffer.ok).toBe(false);
      if (!badOffer.ok) expect(badOffer.code).toBe("BAD_BODY");
      const badAccept = await sendAgentMessage({ root, to: ADDR_TWO, body: acceptBody({ scopeHash: "zz" }), type: "osp.offer.accept", ...guard });
      expect(badAccept.ok).toBe(false);
      if (!badAccept.ok) expect(badAccept.code).toBe("BAD_BODY");
      expect(fetched).toBe(false);
      expect(wire.sent.length).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("typed body may arrive as an object; envelope carries the typed OBJECT", async () => {
    const root = scratch();
    try {
      initVault(root);
      enableMessages(root);
      const f = funding(root);
      const wire = intercepted();
      const r = await sendAgentMessage({ root, to: ADDR_TWO, body: JSON.parse(offerBody()), type: "osp.offer", ...f, broadcast: wire.broadcast });
      expect(r.ok).toBe(true);
      const tx = Transaction.fromHex(wire.sent[0]!);
      const opRet = tx.outputs.find((o) => o.satoshis === 0)!;
      const { parseMessageScript } = await import("./agent-message");
      const parsed = parseMessageScript(opRet.lockingScript.toHex());
      expect(parsed.envelope.type).toBe("osp.offer");
      expect(typeof parsed.envelope.body).toBe("object");
      expect((parsed.envelope.body as Record<string, unknown>).scope).toBe(UNPAID_SCOPE);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("unknown types still reject; plain message unchanged", async () => {
    const root = scratch();
    try {
      initVault(root);
      enableMessages(root);
      const f = funding(root);
      const wire = intercepted();
      const unknown = await sendAgentMessage({ root, to: ADDR_TWO, body: "hi", type: "x402.offer", ...f, broadcast: wire.broadcast });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.code).toBe("BAD_TYPE");
      const plain = await sendAgentMessage({ root, to: ADDR_TWO, body: "hi", ...f, broadcast: wire.broadcast });
      expect(plain.ok).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("cross-agent negotiation: offer -> accept -> file -> approve -> grant -> receipt -> verify", () => {
  test("full negotiate-then-settle loop on one shared intercepted chain, zero real network", async () => {
    const rootA = scratch();
    const rootB = scratch();
    try {
      initVault(rootA);
      enableMessages(rootA);
      const B = ospVault(rootB);
      enableMessages(rootB);
      const A = loadVault(rootA);
      const scriptToAddress = new Map<string, string>();
      scriptToAddress.set(new P2PKH().lock(A.address).toHex(), A.address);
      scriptToAddress.set(new P2PKH().lock(B.vault.address).toHex(), B.vault.address);
      scriptToAddress.set(B.tipScript, B.owner);
      const txs = new Map<string, string>(B.state.txs);
      const utxos = new Map<string, Array<{ tx_hash: string; tx_pos: number; value: number }>>();
      const history = new Map<string, Array<{ tx_hash: string; height: number }>>();
      let height = 900000;
      const seedA = new Transaction();
      seedA.addOutput({ satoshis: 100_000, lockingScript: new P2PKH().lock(A.address) });
      txs.set(seedA.id("hex"), seedA.toHex());
      utxos.set(A.address, [{ tx_hash: seedA.id("hex"), tx_pos: 0, value: 100_000 }]);
      utxos.set(B.vault.address, [{ tx_hash: B.state.txs.keys().next().value as string, tx_pos: 0, value: 100_000 }]);
      const broadcasts: Transaction[] = [];
      const chainFetch = mockFetch(async (input, init) => {
        const u = String(input);
        const url = new URL(u);
        let m = url.pathname.match(/\/address\/([^/]+)\/unspent$/);
        if (m) return Response.json(utxos.get(m[1]!) ?? []);
        m = url.pathname.match(/\/address\/([^/]+)\/confirmed\/history$/);
        if (m) {
          const min = Number(url.searchParams.get("height") ?? "0");
          const rows = (history.get(m[1]!) ?? []).filter((r) => r.height >= min);
          if (rows.length === 0) return new Response("Not Found", { status: 404 });
          return Response.json({ address: m[1], result: rows, error: "" });
        }
        m = url.pathname.match(/\/address\/([^/]+)\/unconfirmed\/history$/);
        if (m) return Response.json({ address: m[1], result: [], error: "" });
        m = url.pathname.match(/\/tx\/([0-9a-f]{64})\/hex$/);
        if (m) {
          const hex = txs.get(m[1]!);
          if (!hex) return new Response("not found", { status: 404 });
          return new Response(hex);
        }
        if (u === ARC && init?.method === "POST") {
          const rawTx = (JSON.parse(String(init.body)) as { rawTx: string }).rawTx;
          const tx = Transaction.fromHex(rawTx);
          const txid = tx.id("hex");
          txs.set(txid, rawTx);
          broadcasts.push(tx);
          height += 1;
          for (const inp of tx.inputs) {
            for (const [addr, list] of utxos) {
              utxos.set(addr, list.filter((c) => !(c.tx_hash === inp.sourceTXID && c.tx_pos === inp.sourceOutputIndex)));
            }
          }
          tx.outputs.forEach((o, i) => {
            const addr = scriptToAddress.get(o.lockingScript.toHex());
            if (!addr) return;
            const list = utxos.get(addr) ?? [];
            list.push({ tx_hash: txid, tx_pos: i, value: o.satoshis! });
            utxos.set(addr, list);
            const h = history.get(addr) ?? [];
            h.push({ tx_hash: txid, height });
            history.set(addr, h);
          });
          return Response.json({ txid, txStatus: "SEEN_ON_NETWORK" });
        }
        throw new Error(`Unexpected network: ${u}`);
      });
      const wireFor = (root: string) => ({
        fetchUtxos: async (addr: string) => utxos.get(addr) ?? [],
        fetchTxHex: async (txid: string) => { const h = txs.get(txid); if (!h) throw new Error("unknown tx " + txid); return h; },
        broadcast: async (rawTx: string) => {
          const res = await chainFetch(ARC, { method: "POST", body: JSON.stringify({ rawTx }) });
          return (await res.json()) as { txid: string };
        },
      });

      // --- B opens a door and publishes an OFFER on its exact terms ---
      const init = await doorInit({ root: rootB, name: "bench", fetchFn: chainFetch });
      const door = loadOspDoor(rootB, "bench");
      const scope = UNPAID_SCOPE;
      const offer = offerBody({
        doorGenesisTxid: door.genesisDisplayTxid,
        doorOwnerAddress: door.ownerAddress,
        scope,
        expiryHeight: 950000,
        reason: "read:users on terms",
      });
      const sentOffer = await sendAgentMessage({ root: rootB, to: A.address, body: offer, type: "osp.offer", ...wireFor(rootB) });
      expect(sentOffer.ok).toBe(true);

      // --- A scans its inbox: verified, typed, untrusted; parses the offer ---
      const scanA1 = await scanInbox({ root: rootA, fetchFn: chainFetch, sleep: async () => {} });
      expect(scanA1.entries.length).toBe(1);
      const offerEntry = scanA1.entries[0]!;
      expect(offerEntry.type).toBe("osp.offer");
      expect(offerEntry.verified).toBe(true);
      expect(offerEntry.untrusted).toBe(true);
      const parsedOffer = parseOfferBody(offerEntry.body);
      expect(matchOffer(parsedOffer, door)).toBe(true);

      // --- A ACCEPTS, supplying its session pubkey, binding the offer's terms ---
      const accept = acceptBody({
        offerId: parsedOffer.offerId,
        doorGenesisTxid: parsedOffer.doorGenesisTxid,
        scopeHash: offerScopeHash(parsedOffer),
        reason: "accepting read:users",
      });
      const sentAccept = await sendAgentMessage({ root: rootA, to: B.vault.address, body: accept, type: "osp.offer.accept", ...wireFor(rootA) });
      expect(sentAccept.ok).toBe(true);

      // --- B scans, parses the accept, matches its OWN offer, files explicitly ---
      const scanB = await scanInbox({ root: rootB, fetchFn: chainFetch, sleep: async () => {} });
      const acceptEntry = scanB.entries.find((e) => e.type === "osp.offer.accept")!;
      expect(acceptEntry.verified).toBe(true);
      expect(acceptEntry.from).toBe(A.address);
      const parsedAccept = parseOfferAcceptBody(acceptEntry.body);
      expect(matchOfferAccept(parsedAccept, parsedOffer)).toBe(true);
      const { request, created } = fileRequest(rootB, offerAcceptToFilingInput(parsedAccept, parsedOffer, "bench"));
      expect(created).toBe(true);
      expect(request.status).toBe("pending");
      expect(request.scopeCanonical).toBe(scope); // byte-pinned from the offer

      // --- human approval signs + broadcasts the exact scope bytes ---
      const decided = await approveRequest(rootB, request.id, { fetchFn: chainFetch });
      expect(decided.status).toBe("approved");
      const grantTxid = loadOspDoor(rootB, "bench").tip!.txid;

      // --- B sends the receipt pointer; A verifies ON-CHAIN ---
      const { parseGrantReceiptBody, verifyGrantReceipt } = await import("./agent-message-osp");
      const recBody = JSON.stringify({ grantTxid, scopeHash: scopeHashHex(scope), doorGenesisTxid: door.genesisDisplayTxid });
      const sentRec = await sendAgentMessage({ root: rootB, to: A.address, body: recBody, type: "osp.grant.receipt", ...wireFor(rootB) });
      expect(sentRec.ok).toBe(true);
      const scanA2 = await scanInbox({ root: rootA, fetchFn: chainFetch, sleep: async () => {} });
      const recEntry = scanA2.entries.find((e) => e.type === "osp.grant.receipt")!;
      const receipt = parseGrantReceiptBody(recEntry.body);
      const v = await verifyGrantReceipt({ receipt, fetchTxHex: wireFor(rootA).fetchTxHex, scopeCanonical: scope });
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.txid).toBe(grantTxid);

      // --- durable state: door genesis, offer msg, accept msg, grant, receipt msg = 5 ---
      expect(listRequests(rootB, "approved").length).toBe(1);
      expect(broadcasts.length).toBe(5);
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });
});