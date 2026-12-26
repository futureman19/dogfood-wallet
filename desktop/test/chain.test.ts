import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockingScript, Transaction, UnlockingScript } from "@bsv/sdk";
import { backupText, createBackup } from "../../src/boxsv/core/backup";
import { fromHex } from "../../src/boxsv/core/bytes";
import { ChainError } from "../../src/boxsv/core/chain";
import { WocReader } from "../../src/boxsv/woc";
import { executeGenesis } from "../../src/boxsv/core/build";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { ABSENT, MEMPOOL, UNSPENT, ScriptedReader, inBlock, spentBy } from "../../src/boxsv/core/test-support/scripted-reader";
import { artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { BoxsvRefused, BoxsvService, type FeeInputRequest, type PlanRequest, type ServiceOptions } from "../src/main/service";
import { workerThreadsFreshContext, type FreshContext } from "../src/main/fresh-context";
import type { BoxAction } from "../src/shared/types";

// The chain layer inside the desktop service, under plain Bun, with a SCRIPTED reader: nothing here
// opens a socket, nothing is broadcast, no blockchain API is called. Two fixture Boxes are built by
// the core (executeGenesis) with disposable deterministic keys and imported the way an owner would.
// Every directory is temporary; no key in this file is ever funded.

const ARTIFACT = artifactText();
const template = loadPinnedTemplate();
const QUOTE = { rateSats: "1", rateBytes: "200", maxFeeSats: "2000" };
const MIN_CONFIRMATIONS = 6;

/** Disposable deterministic test keys and passwords. NEVER FUND. */
const BOX_A = fixtureHash("desktop-chain-box-a");
const BOX_B = fixtureHash("desktop-chain-box-b");
const ownerA = testKey("desktop-chain-owner-a");
const ownerB = testKey("desktop-chain-owner-b");
const SOURCE_PASSWORD = "the-source-password-1";
const NEXT_PASSWORD = "the-next-password-2";

const WORKER = new URL("../src/main/fresh-context-worker.ts", import.meta.url);
const freshContext: FreshContext = workerThreadsFreshContext(WORKER, { timeoutMs: 60_000 });

let dataDir = "";
let files = "";
let service: BoxsvService;
class SendReader extends ScriptedReader {
  async outpointSpendStatus(txid: string, vout: number) {
    const result = await this.outpointSpent(txid, vout);
    return result.spent ? "spent" as const : "unspent" as const;
  }
}
const reader = new SendReader();
function feePoint(hex:string, sep=':'){const input=Transaction.fromHex(hex).inputs[1]!;return `${input.sourceTXID}${sep}${input.sourceOutputIndex}`;}
let clock = new Date("2026-12-08T00:00:00.000Z");
const genesis = new Map<string, { txid: string; txHex: string }>();

function feeInput(n: number): FeeInputRequest {
  const utxo = feeUtxo(20_000, n);
  reader.spent.set(`${utxo.source.id('hex')}:0`,UNSPENT);
  return { fundingTxHex: utxo.source.toHex(), outputIndex: 0, wif: utxo.key.toWif(), ...QUOTE };
}

function exporter(name: string) {
  return (bytes: Uint8Array, fileName: string): string => {
    const path = join(files, `${name}-${fileName}`);
    writeFileSync(path, bytes);
    return path;
  };
}

function open(over: Partial<ServiceOptions> = {}): BoxsvService {
  return BoxsvService.open({ dataDir, artifactText: ARTIFACT, freshContext, chainReader: reader, scriptedExampleSend:true, now: () => clock, ...over });
}

/** Runs `run` and returns the refusal it threw, or undefined when it did not throw. */
async function refusal(run: () => unknown | Promise<unknown>): Promise<BoxsvRefused | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    if (error instanceof BoxsvRefused) return error;
    throw error;
  }
}

/** A transaction that spends `txid:vout` (nothing to do with this wallet: a racer's transaction). */
function spendingOf(txid: string, vout: number): string {
  const tx = new Transaction(0x02000000);
  tx.addInput({ sourceTXID: txid, sourceOutputIndex: vout, unlockingScript: new UnlockingScript([]) });
  tx.addOutput({ satoshis: 1, lockingScript: LockingScript.fromBinary([0x6a]), change: false });
  return tx.toHex();
}

/** Plan, sign and export one move; returns the archived bytes (what a broadcast would send). */
async function move(boxId: string, action: BoxAction, targetKeyId: string, password: string, n: number, extra: Partial<PlanRequest> = {}) {
  const plan = await service.planAction({ boxId, action, targetKeyId, fee: feeInput(n), ...extra });
  expect(plan.canSign).toBe(true);
  const point=service.boxDetail(boxId).outpoint;reader.spent.set(`${point.txid}:${point.vout}`,UNSPENT);
  const signed = await service.signAction({ planId: plan.planId, fee: feeInput(n), password });
  const exported = await service.exportSigned(boxId, exporter(`${action}-${n}`));
  const archived = service.archivedBytes(boxId)!;
  expect(exported.txid).toBe(signed.txid);
  expect(exported.ledgerState).toBe("released");
  expect(archived.txid).toBe(signed.txid);
  return { plan, signed, txHex: archived.txHex };
}

const events = (): string[] => readFileSync(join(dataDir, "events.jsonl"), "utf8").split("\n").filter(Boolean);

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "boxsv-desktop-chain-data-"));
  files = mkdtempSync(join(tmpdir(), "boxsv-desktop-chain-files-"));
  let n = 910;
  for (const [boxId, owner, label] of [[BOX_A, ownerA, "a"], [BOX_B, ownerB, "b"]] as const) {
    const funding = feeUtxo(20_000, n++);
    const receipt = await executeGenesis({
      request: { action: "deposit", boxId, ownerKeyId: owner.keyId, satoshis: 1000n }, template, policy: { network: 0 }, parent: null,
      funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
    });
    genesis.set(boxId, { txid: receipt.txid, txHex: receipt.txHex });
    writeFileSync(join(files, `source-backup-${label}.json`), backupText(createBackup(owner, SOURCE_PASSWORD)));
  }
  service = open();
});

afterAll(() => {
  service?.close();
  for (const key of [ownerA, ownerB]) key.destroy();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(files, { recursive: true, force: true });
});

describe("the chain layer in the desktop service, over a scripted reader (offline)", () => {
  test("the broadcast switch is OFF by default: info says 'never', the file says so, and turning it on is recorded", () => {
    expect(service.settings().allowBroadcast).toBe(false);
    expect(service.settings().allowBroadcastAt).toBeNull();
    expect(service.info()).toMatchObject({ broadcast: "never", chain: { reader: "whatsonchain", network: "main" } });
    const settingsPath = join(dataDir, "settings.json");
    expect(existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : "").not.toMatch(/"allowBroadcast":\s*true/);
    const on = service.setAllowBroadcast(true);
    expect(on.allowBroadcast).toBe(true);
    expect(on.allowBroadcastAt).toBe(clock.toISOString());
    expect(on.broadcastNetwork).toBe("main");
    expect(service.info().broadcast).toBe("owner-enabled");
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toMatchObject({ allowBroadcast: true, allowBroadcastAt: clock.toISOString() });
    expect(events().some((line) => line.includes('"event":"broadcast.enabled"'))).toBe(true);
    expect(service.setAllowBroadcast(false).allowBroadcast).toBe(false);
    expect(service.info().broadcast).toBe("never");
    expect(events().some((line) => line.includes('"event":"broadcast.disabled"'))).toBe(true);
  });

  test('preview performs one read without adding a record or writing an event', async () => {
    const g = genesis.get(BOX_A)!;
    reader.hex.set(g.txid,g.txHex);
    const reads = reader.calls.length, before = events(), boxes = service.listBoxes();
    expect((await service.importBoxFromChain({txid:g.txid,vout:0},true)).boxId).toBe(BOX_A);
    expect(reader.calls.length).toBe(reads+1);
    expect(service.listBoxes()).toEqual(boxes);
    expect(events()).toEqual(before);
  });
  test("importBoxFromChain: ONE lookup, then exactly the import path (parsed, official, at the given output)", async () => {
    const g = genesis.get(BOX_A)!;
    reader.hex.set(g.txid, g.txHex);
    const before = reader.calls.length;
    const box = await service.importBoxFromChain({ txid: g.txid, vout: 0, label: "from the chain" });
    expect(box.boxId).toBe(BOX_A);
    expect(box.label).toBe("from the chain");
    expect(box.official).toBe(true);
    expect(box.state).toMatchObject({ owner: ownerA.keyId, phase: "PACKED", gen: "0" });
    expect(box.outpoint).toEqual({ txid: g.txid, vout: 0, satoshis: "1000" });
    expect(box.pending).toBeNull();
    expect(box.lost).toBeNull();
    expect(reader.calls.slice(before)).toEqual([`hex ${g.txid}`]);
    // the same Box the hex import registers
    expect(service.listBoxes().map((b) => b.boxId)).toEqual([BOX_A]);
  });

  test("importBoxFromChain refuses: a bad id (before any lookup), a transaction the node does not have, bytes that are not that transaction", async () => {
    const before = reader.calls.length;
    expect((await refusal(() => service.importBoxFromChain({ txid: "xyz", vout: 0 })))?.code).toBe("ARGUMENT");
    expect((await refusal(() => service.importBoxFromChain({ txid: "ab".repeat(32), vout: -1 })))?.code).toBe("ARGUMENT");
    expect(reader.calls.length).toBe(before);
    // not known to the node: the reader's failure is a CHAIN refusal, nothing is imported
    const unknown = "cd".repeat(32);
    expect((await refusal(() => service.importBoxFromChain({ txid: unknown, vout: 0 })))?.code).toBe("CHAIN");
    expect((await refusal(() => service.importBoxFromChain({ txid: unknown, vout: 0 })))?.message).toMatch(/not known to the chain/);
    // the node answers with ANOTHER transaction: the bytes hash to a different id, so nothing is imported
    const other = genesis.get(BOX_B)!;
    reader.hex.set(unknown, other.txHex);
    const wrong = await refusal(() => service.importBoxFromChain({ txid: unknown, vout: 0 }));
    expect(wrong?.code).toBe("CHAIN");
    expect(wrong?.message).toMatch(/not transaction/);
    // a non-canonical rendering of the right transaction is not trusted either
    reader.hex.set(other.txid, other.txHex.toUpperCase());
    expect((await refusal(() => service.importBoxFromChain({ txid: other.txid, vout: 0 })))?.code).toBe("CHAIN");
    // not a Box output, or no such output: the import path's own checks still apply
    reader.hex.set(other.txid, other.txHex);
    expect((await refusal(() => service.importBoxFromChain({ txid: other.txid, vout: 1 })))?.code).toBe("SCRIPT");
    expect((await refusal(() => service.importBoxFromChain({ txid: other.txid, vout: 3 })))?.code).toBe("ARGUMENT");
    expect(service.listBoxes().map((b) => b.boxId)).toEqual([BOX_A]);
  });

  test("Box B is imported from the chain too; both Boxes get a verified current key", async () => {
    const g = genesis.get(BOX_B)!;
    reader.hex.set(g.txid, g.txHex);
    const box = await service.importBoxFromChain({ txid: g.txid, vout: 0 });
    expect(box.boxId).toBe(BOX_B);
    const a = await service.backupBox({ boxId: BOX_A, source: { backupPath: join(files, "source-backup-a.json"), password: SOURCE_PASSWORD }, variant: "password", password: "pw-a", backupPath: join(files, "backup-a.json") });
    const b = await service.backupBox({ boxId: BOX_B, source: { backupPath: join(files, "source-backup-b.json"), password: SOURCE_PASSWORD }, variant: "password", password: "pw-b", backupPath: join(files, "backup-b.json") });
    expect(a.backupVerified).toBe(true);
    expect(b.backupVerified).toBe(true);
  });

  let next1 = "";
  let next2 = "";
  let next3 = "";
  let first = { txHex: "", txid: "" };
  const minConfirmations = MIN_CONFIRMATIONS;

  test("a move is signed and exported; with the switch OFF, sendNow REFUSES and nothing is sent", async () => {
    next1 = (await service.prepareReceive({ variant: "password", password: NEXT_PASSWORD, backupPath: join(files, "next-1.json"), label: "chain next 1" })).keyId;
    next2 = (await service.prepareReceive({ variant: "password", password: NEXT_PASSWORD, backupPath: join(files, "next-2.json"), label: "chain next 2" })).keyId;
    next3 = (await service.prepareReceive({ variant: "password", password: NEXT_PASSWORD, backupPath: join(files, "next-3.json"), label: "chain next 3" })).keyId;
    const m = await move(BOX_A, "seal", next1, "pw-a", 920, { manifestHash: fixtureHash("desktop-chain-manifest") });
    first = { txHex: m.txHex, txid: m.signed.txid };
    const off = await refusal(() => service.sendNow(BOX_A));
    expect(off?.code).toBe("BROADCAST");
    expect(off?.message).toMatch(/switched off/);
    expect(reader.broadcasts).toEqual([]);
    expect(service.boxDetail(BOX_A).pending!.watch).toBeNull();
    expect(service.boxDetail(BOX_A).pending!.broadcastAt).toBeNull();
    expect(service.listBoxes().find((b) => b.boxId === BOX_A)!.pending!.watch).toBeNull();
  });

  test('normal service refuses the example before any read, send or persistent change', async () => {
    service.close();
    service = BoxsvService.open({dataDir,artifactText:ARTIFACT,freshContext,chainReader:reader});
    try {
      service.setAllowBroadcast(true);
      const snapshot = () => [readFileSync(join(dataDir,'registry.json'),'utf8'), events(), service.archivedBytes(BOX_A)];
      const before=snapshot(), calls=reader.calls.length;
      expect(await refusal(() => service.sendNow(BOX_A))).toMatchObject({code:'BROADCAST',message:'Nothing was sent. This is an example Box: it is not on a chain, so there is nothing to send.'});
      expect(reader.calls.slice(calls)).toEqual([]);
      expect(reader.broadcasts).toEqual([]);
      expect(snapshot()).toEqual(before);
    } finally { service.close(); service=open(); }
  });

  for (const scriptedExampleSend of [false, true]) for (const id of [undefined, 'ab'.repeat(32)]) {
    test(`unknown collection (${id ? 'different' : 'missing'}, smoke=${scriptedExampleSend}) refuses without a read, handoff or write`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'boxsv-identity-'));
      let isolated: BoxsvService | undefined;
      try {
        cpSync(dataDir, dir, {recursive:true});
        const path = join(dir,'registry.json'), registry = JSON.parse(readFileSync(path,'utf8'));
        const box = registry.boxes.find((row: {boxId:string}) => row.boxId === BOX_A);
        expect(box.collectionId).not.toBe(id);
        if (id === undefined) delete box.collectionId; else box.collectionId = id;
        writeFileSync(path,JSON.stringify(registry));
        const fake = new SendReader();
        const s = isolated = open({dataDir:dir, chainReader:fake, scriptedExampleSend});
        expect(s.settings().allowBroadcast).toBe(true);
        const snapshot = () => [readFileSync(path),readFileSync(join(dir,'events.jsonl')),s.archivedBytes(BOX_A)];
        const before = snapshot();
        expect(await refusal(() => s.sendNow(BOX_A))).toMatchObject({code:'BROADCAST',message:'Nothing was sent. This wallet cannot tell which collection this Box belongs to, so it did not send.'});
        expect(fake.calls).toEqual([]);
        expect(fake.broadcasts).toEqual([]);
        expect(snapshot()).toEqual(before);
      } finally { isolated?.close(); rmSync(dir,{recursive:true,force:true}); }
    });
  }

  test("a thrown pre-send lookup makes one read, sends nothing and leaves the archive, registry and events unchanged", async () => {
    service.setAllowBroadcast(true);
    const { txid, vout } = service.boxDetail(BOX_A).outpoint;
    const key = `${txid}:${vout}`;
    const registry = () => readFileSync(join(dataDir, "registry.json"), "utf8");
    const before = [registry(), events(), service.archivedBytes(BOX_A)];
    const calls = reader.calls.length;
    reader.spent.set(key, new ChainError("READ", "scripted failure"));
    expect((await refusal(() => service.sendNow(BOX_A)))?.message).toBe("Nothing was sent. This wallet could not read the chain, so it did not send.");
    expect(reader.calls.slice(calls)).toEqual([`spent ${key}`]);
    expect(reader.broadcasts).toEqual([]);
    expect([registry(), events(), service.archivedBytes(BOX_A)]).toEqual(before);
    // A failed lookup did not start a watch. The existing watch action cannot recheck it.
    expect((await refusal(() => service.applyAfterConfirmation(BOX_A)))?.message).toContain("nothing to follow here");
    expect(reader.calls.slice(calls)).toEqual([`spent ${key}`]);
    reader.spent.set(key, UNSPENT);
  });

  test("pre-send HTTP answers gate the archived bytes without retrying; legacy reader cannot send", async () => {
    for (const [status, body, decision] of [
      // WhatsOnChain main, 2026-12-09, #4 comment 7563482575: one existing unspent output.
      [404, 'Not Found', 'unspent'],
      // WhatsOnChain main, 2026-12-09, #4 comment 7563482575: unknown transaction.
      [400, 'Bad Request', 'unknown'],
      // WhatsOnChain main, 2026-12-09, #4 comment 7563482575: missing output on a known transaction.
      [400, 'Bad Request', 'unknown'],
      // WhatsOnChain main, 2026-12-09, #4 comment 7563482575: captured nginx throttle page.
      [429, readFileSync(new URL('./fixtures/woc-main-429.html', import.meta.url), 'utf8'), 'unknown'],
      // WhatsOnChain main, 2026-12-09, #4 comment 7563482575: identified spending input.
      [200, '{"txid":"3f6eb7708619f08ced495e790b9bb343043f5d2f75a56a9098636579c8bd70c1","vin":0,"status":"confirmed"}', 'spent'],
      [503, '', 'unknown'],
      [200, 'broken', 'unknown'], [200, '{"spent":"false"}', 'unknown'], [0, '', 'unknown'],
      [200, JSON.stringify({spent:false,txid:'22'.repeat(32),vin:0}), 'unknown'],
      [200, '{"spent":true}', 'unknown'], [200, '{"spent":false}', 'unknown'], [-1, '', 'unknown'],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'boxsv-pre-send-'));
      try {
        cpSync(dataDir, dir, { recursive: true });
        let waits = 0;
        const calls: string[] = [];
        const sends: string[] = [];
        const legacy = new ScriptedReader();
        let retryPress = false;
        const http = new WocReader({ network: 'main', sleep: async () => { waits++; }, fetchFn: (async (url, init) => {
          calls.push(`${init?.method} ${url}`);
          if (init?.method === 'POST') { sends.push(JSON.parse(String(init.body)).txhex); return Response.json(first.txid); }
          if (retryPress) return new Response('Not Found', {status:404});
          if (!status) throw new Error('offline transport error');
          return new Response(body, { status });
        }) as typeof fetch });
        const instance = open({ dataDir: dir, chainReader: status === -1 ? legacy : http });
        try {
          const {txid, vout} = instance.boxDetail(BOX_A).outpoint;
          const snap = () => [readFileSync(join(dir,'registry.json')),readFileSync(join(dir,'events.jsonl')),instance.archivedBytes(BOX_A)];
          const before = snap();
          const answer = await refusal(() => instance.sendNow(BOX_A));
          const sent = decision === 'unspent';
          expect(answer?.message).toBe(sent ? undefined : decision === 'spent' ? 'Nothing was sent. This Box has already moved.' : "Nothing was sent. The chain's answer was not clear, so this wallet did not send.");
          const feeGet=`GET https://api.whatsonchain.com/v1/bsv/main/tx/${feePoint(first.txHex,'/')}/spent`;
          expect(calls).toEqual(status === -1 ? [] : [`GET https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/${vout}/spent`, ...(sent ? [feeGet,'POST https://api.whatsonchain.com/v1/bsv/main/tx/raw'] : [])]);
          expect(waits, 'no retry or wait timer').toBe(0);
          expect(sends).toEqual(sent ? [first.txHex] : []);
          expect(legacy.calls).toEqual([]);
          if (!sent) expect(snap()).toEqual(before);
          if (decision === 'unknown' && status !== -1) {
            retryPress = true;
            const pre = calls.length;
            expect((await instance.sendNow(BOX_A)).outcome).toBe('accepted');
            expect(calls.slice(pre)).toEqual([`GET https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/${vout}/spent`,feeGet,'POST https://api.whatsonchain.com/v1/bsv/main/tx/raw']);
            expect(sends).toEqual([first.txHex]);
          }
        } finally { instance.close(); }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  test("with the switch ON the EXPORTED bytes are sent once, and the watch starts as pending", async () => {
    service.setAllowBroadcast(true);
    const feeKey = feePoint(first.txHex);
    reader.spent.set(feeKey,spentBy('ef'.repeat(32)));
    const blocked=await refusal(()=>service.sendNow(BOX_A));
    expect(blocked?.message).toContain('coin that pays the fee was already spent');
    expect(reader.broadcasts).toEqual([]);
    expect(service.boxDetail(BOX_A).pending!.watch).toBeNull();
    reader.spent.set(feeKey,UNSPENT);
    const before = reader.calls.length;
    reader.broadcastAnswer = { txid: first.txid };
    const result = await service.sendNow(BOX_A);
    expect(reader.broadcasts).toEqual([first.txHex]);
    const { txid, vout } = service.boxDetail(BOX_A).outpoint;
    expect(reader.calls.slice(before)).toEqual([`spent ${txid}:${vout}`, `spent ${feePoint(first.txHex)}`, "broadcast"]);
    expect(result).toMatchObject({ boxId: BOX_A, txid: first.txid, outcome: "accepted", broadcastAt: clock.toISOString(), watch: { status: "pending", terminal: false, confirmations: null, height: null, steps: 0, failure: null } });
    expect(result.note).toMatch(/NOT confirmed yet/);
    const pending = service.boxDetail(BOX_A).pending!;
    expect(pending.watch!.status).toBe("pending");
    expect(pending.broadcastAt).toBe(clock.toISOString());
    expect(events().some((line) => line.includes('"event":"move.broadcast"'))).toBe(true);
  });

  test("sendNow refuses what the owner rule forbids: nothing exported, nothing twice, nothing after the watch ended", async () => {
    // already handed to the chain: the same bytes are never sent twice
    const again = await refusal(() => service.sendNow(BOX_A));
    expect(again?.code).toBe("BROADCAST");
    expect(again?.message).toMatch(/never sent twice/);
    // an unknown Box
    expect((await refusal(() => service.sendNow("00".repeat(32))))?.code).toBe("NOT_FOUND");
    expect(reader.broadcasts).toHaveLength(1);
  });

  test("the watch, one owner-requested step at a time: waiting -> seen -> waiting for confirmations -> applied", async () => {
    const g = genesis.get(BOX_A)!;
    const outpoint = `${g.txid}:0`;
    // nothing on the chain yet
    reader.spent.set(outpoint, UNSPENT);
    reader.status.set(first.txid, ABSENT);
    let box = await service.applyAfterConfirmation(BOX_A);
    expect(box.pending!.watch).toMatchObject({ status: "pending", terminal: false, steps: 1 });
    expect(box.pending!.watch!.note).toMatch(/Not seen yet/);
    expect(box.outpoint.txid).toBe(g.txid);
    // seen: the outpoint is spent by the signed transaction, not in a block yet
    reader.spent.set(outpoint, spentBy(first.txid));
    reader.status.set(first.txid, MEMPOOL);
    box = await service.applyAfterConfirmation(BOX_A);
    expect(box.pending!.watch).toMatchObject({ status: "seen", terminal: false, steps: 2 });
    expect(box.pending!.watch!.note).toMatch(/not in a block yet/);
    // in a block, but short of the confirmations needed
    reader.status.set(first.txid, inBlock(minConfirmations - 1, 800_000));
    box = await service.applyAfterConfirmation(BOX_A);
    expect(box.pending!.watch).toMatchObject({ status: "seen", terminal: false, steps: 3, confirmations: minConfirmations - 1, height: 800_000 });
    expect(box.pending!.watch!.note).toMatch(new RegExp(`${minConfirmations - 1} of the ${minConfirmations} confirmations needed`));
    expect(box.pending).not.toBeNull();
    // enough confirmations, and the transaction carries the planned successor
    reader.status.set(first.txid, inBlock(minConfirmations, 800_000));
    reader.hex.set(first.txid, first.txHex);
    const before = reader.calls.length;
    box = await service.applyAfterConfirmation(BOX_A);
    expect(reader.calls.slice(before)).toEqual([`spent ${outpoint}`, `status ${first.txid}`, `hex ${first.txid}`]);
    expect(box.pending).toBeNull();
    expect(box.outpoint).toEqual({ txid: first.txid, vout: 0, satoshis: BigInt(Transaction.fromHex(first.txHex).outputs[0]!.satoshis ?? 0).toString() });
    expect(box.state).toMatchObject({ phase: "SEALED", sealNo: "1", gen: "1", owner: next1 });
    expect(box.currentKeyId).toBe(next1);
    expect(box.holder).toBe("self");
    expect(box.history).toHaveLength(1);
    expect(box.history[0]).toMatchObject({ action: "seal", txid: first.txid, fromTxid: g.txid, fromVout: 0, toKeyId: next1, at: clock.toISOString() });
    expect(events().some((line) => line.includes('"event":"move.applied"') && line.includes('"via":"chain"'))).toBe(true);
    // nothing left to follow
    expect((await refusal(() => service.applyAfterConfirmation(BOX_A)))?.code).toBe("STATE");
    expect((await refusal(() => service.sendNow(BOX_A)))?.code).toBe("STATE");
  });

  test("a second move is signed, exported and sent; the chain shows ANOTHER spender: the Box is lost, explained, and nothing is offered again", async () => {
    // the watch is not run for a move this app did not send
    const m = await move(BOX_A, "open", next2, NEXT_PASSWORD, 930);
    const notSent = await refusal(() => service.applyAfterConfirmation(BOX_A));
    expect(notSent?.code).toBe("STATE");
    expect(notSent?.message).toMatch(/not sent by this app/);
    const outpoint = `${first.txid}:0`;
    const snapshot = () => [readFileSync(join(dataDir, 'registry.json'), 'utf8'), events(), service.archivedBytes(BOX_A)];
    const beforeRefusal = snapshot();
    const press = reader.calls.length;
    reader.spent.set(outpoint, spentBy(first.txid));
    expect((await refusal(() => service.sendNow(BOX_A)))?.message).toBe("Nothing was sent. This Box has already moved.");
    expect(reader.calls.slice(press)).toEqual([`spent ${outpoint}`]);
    expect(reader.broadcasts).toEqual([first.txHex]);
    expect(snapshot()).toEqual(beforeRefusal);
    expect(service.boxDetail(BOX_A).pending!.watch).toBeNull();
    reader.spent.set(outpoint, UNSPENT);
    reader.broadcastAnswer = { txid: m.signed.txid };
    const result = await service.sendNow(BOX_A);
    expect(reader.calls.slice(press)).toEqual([`spent ${outpoint}`, `spent ${outpoint}`, `spent ${feePoint(m.txHex)}`, 'broadcast']);
    expect(result.outcome).toBe("accepted");
    expect(reader.broadcasts).toEqual([first.txHex, m.txHex]);
    // a racer's transaction spent the Box first
    const racerHex = spendingOf(first.txid, 0);
    const racerTxid = Transaction.fromHex(racerHex).id("hex");
    reader.spent.set(outpoint, spentBy(racerTxid));
    reader.hex.set(racerTxid, racerHex);
    const before = reader.calls.length;
    const lost = await service.applyAfterConfirmation(BOX_A);
    expect(reader.calls.slice(before)).toEqual([`spent ${outpoint}`, `hex ${racerTxid}`]);
    expect(lost.lost).toMatchObject({ kind: "raced", byTxid: m.signed.txid, spentBy: racerTxid, outpoint: { txid: first.txid, vout: 0 }, at: clock.toISOString() });
    expect(lost.lost!.reason).toMatch(/ANOTHER transaction/);
    expect(lost.pending).toBeNull();
    expect(lost.outpoint.txid).toBe(first.txid);
    const lostEvent = events().find((line) => line.includes('"event":"box.lost"'));
    expect(lostEvent).toContain(`"byTxid":"${m.signed.txid}"`);
    expect(lostEvent).toContain(`"spentBy":"${racerTxid}"`);
    expect(lostEvent).toContain(`"fromVout":0`);
    // nothing can be planned, signed, sent, applied or backed up for it; no retry anywhere
    const plan = await refusal(() => service.planAction({ boxId: BOX_A, action: "open", targetKeyId: next2, fee: feeInput(931) }));
    expect(plan?.code).toBe("LOST");
    expect((await refusal(() => service.signAction({ planId: "no-such-plan", fee: feeInput(931), password: NEXT_PASSWORD })))?.code).toBe("PLAN");
    expect((await refusal(() => service.sendNow(BOX_A)))?.code).toBe("LOST");
    expect((await refusal(() => service.applyAfterConfirmation(BOX_A)))?.code).toBe("STATE");
    expect((await refusal(() => service.applyConfirmedMove(BOX_A)))?.code).toBe("LOST");
    expect((await refusal(() => service.backupBox({ boxId: BOX_A, source: { backupPath: join(files, "next-2.json"), password: NEXT_PASSWORD }, variant: "password", password: "x", backupPath: join(files, "never.json") })))?.code).toBe("LOST");
    expect((await refusal(() => service.importBoxFromChain({ txid: first.txid, vout: 0 })))?.code).toBe("LOST");
    expect(reader.broadcasts).toHaveLength(2);
    expect(service.listBoxes().find((b) => b.boxId === BOX_A)!.lost!.kind).toBe("raced");
  });

  test("a lost Box found again at ANOTHER outpoint is no longer lost; the raced outpoint itself stays refused", async () => {
    // the outpoint that was raced away can never be imported again
    expect((await refusal(() => service.importBox({ parentTxHex: first.txHex, vout: 0 })))?.code).toBe("LOST");
    expect((await refusal(() => service.importBoxFromChain({ txid: first.txid, vout: 0 })))?.code).toBe("LOST");
    expect(service.boxDetail(BOX_A).lost!.kind).toBe("raced");
    // a transaction that holds the Box at another output: the Box was found where it is now
    const held = new Transaction(0x02000000);
    held.addOutput({ satoshis: 1, lockingScript: LockingScript.fromBinary([0x6a]), change: false });
    held.addOutput({ satoshis: 1000, lockingScript: LockingScript.fromBinary(Array.from(fromHex(service.boxDetail(BOX_A).scriptHex))), change: false });
    const found = service.importBox({ parentTxHex: held.toHex(), vout: 1 });
    expect(found.boxId).toBe(BOX_A);
    expect(found.lost).toBeNull();
    expect(found.outpoint).toEqual({ txid: held.id("hex"), vout: 1, satoshis: "1000" });
  });

  test("Box B: signed but NOT exported sends nothing; a REFUSED send leaves the file exported; an UNCLEAR send starts the watch", async () => {
    const plan = await service.planAction({ boxId: BOX_B, action: "seal", targetKeyId: next3, manifestHash: fixtureHash("desktop-chain-manifest"), fee: feeInput(940) });
    reader.spent.set(`${service.boxDetail(BOX_B).outpoint.txid}:0`,UNSPENT);
    const signed = await service.signAction({ planId: plan.planId, fee: feeInput(940), password: "pw-b" });
    // signed but not exported: nothing leaves this wallet before the owner holds a copy
    const notExported = await refusal(() => service.applyConfirmedMove(BOX_B));
    expect(notExported?.code).toBe("STATE");
    expect(notExported?.message).toMatch(/export the signed bytes to a file first/);
    expect(reader.broadcasts).toHaveLength(2);
    await service.exportSigned(BOX_B, exporter("seal-940"));
    const m = { txHex: service.archivedBytes(BOX_B)!.txHex, signed };
    // the node refuses: nothing was accepted, the move stays exported-and-not-sent
    const point = service.boxDetail(BOX_B).outpoint;
    const unspentKey = `${point.txid}:${point.vout}`;
    reader.spent.set(unspentKey, UNSPENT);
    reader.broadcastAnswer = new ChainError("BROADCAST_REJECTED", "WhatsOnChain (main) did not accept the transaction: HTTP 400.");
    const refused = await refusal(() => service.sendNow(BOX_B));
    expect(refused?.code).toBe("BROADCAST");
    expect(refused?.message).toMatch(/HTTP 400/);
    expect(service.boxDetail(BOX_B).pending!.watch).toBeNull();
    expect(events().some((line) => line.includes('"event":"move.broadcast-refused"'))).toBe(true);
    // two sends so far (Box A's two moves) plus this one: the node got it once and refused it
    expect(reader.broadcasts).toHaveLength(3);
    expect(reader.broadcasts[2]).toBe(m.txHex);
    const diskPending = (dir: string) => JSON.parse(readFileSync(join(dir, "registry.json"), "utf8")).boxes.find((b: {boxId: string}) => b.boxId === BOX_B).pending;
    expect(diskPending(dataDir)).toMatchObject({ watch: null, broadcastAt: null });
    // An unexpected reader code after handoff is not a refusal. Fork the disposable
    // fixture so the explicit UNCLEAR case below exercises exactly the same input.
    const fork = mkdtempSync(join(tmpdir(), "boxsv-read-outcome-"));
    try {
      cpSync(dataDir, fork, { recursive: true });
      const other = new SendReader();
      other.spent.set(unspentKey, UNSPENT);
      other.spent.set(feePoint(m.txHex), UNSPENT);
      let atHandoff;
      other.broadcast = async () => {
        atHandoff = diskPending(fork);
        throw new ChainError("READ", "scripted unexpected reader code");
      };
      const instance = open({ dataDir: fork, chainReader: other });
      try {
        expect((await instance.sendNow(BOX_B)).outcome).toBe("unclear");
        expect(atHandoff).toMatchObject({ watch: { status: "pending", txid: signed.txid } });
        expect(diskPending(fork)).toMatchObject({ handoffOutcome: "unclear", watch: { status: "pending" } });
      } finally { instance.close(); }
    } finally { rmSync(fork, { recursive: true, force: true }); }
    // no clear answer: it may or may not have been accepted, so the watch starts and nothing is sent twice
    reader.broadcastAnswer = new ChainError("BROADCAST_UNCLEAR", "WhatsOnChain did not answer.");
    const unclear = await service.sendNow(BOX_B);
    expect(unclear.outcome).toBe("unclear");
    expect(unclear.note).toMatch(/will not send it again/);
    expect(unclear.watch.status).toBe("pending");
    expect(diskPending(dataDir)).toMatchObject({ handoffOutcome: "unclear", watch: { status: "pending" } });
    expect(reader.broadcasts).toHaveLength(4);
    expect(reader.broadcasts.slice(2)).toEqual([m.txHex, m.txHex]);
    const twice = await refusal(() => service.sendNow(BOX_B));
    expect(twice?.code).toBe("BROADCAST");
    expect(twice?.message).toMatch(/never sent twice/);
    expect(reader.broadcasts).toHaveLength(4);
  });

  test("evicted: the signed transaction is not on the chain for longer than the window -> terminal, explained, and nothing is retried", async () => {
    const g = genesis.get(BOX_B)!;
    const pending = service.boxDetail(BOX_B).pending!;
    const outpoint = `${g.txid}:0`;
    reader.spent.set(outpoint, UNSPENT);
    reader.status.set(pending.txid, ABSENT);
    let box = await service.applyAfterConfirmation(BOX_B);
    expect(box.pending!.watch!.status).toBe("pending");
    // 25 hours after the broadcast: longer than the 24 h window
    clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000);
    box = await service.applyAfterConfirmation(BOX_B);
    expect(box.pending!.watch).toMatchObject({ status: "evicted", terminal: true, failure: { code: "evicted", spentBy: null } });
    expect(box.pending!.watch!.failure!.reason).toMatch(/not found on the chain for 25 h after it was broadcast/);
    expect(box.pending!.watch!.failure!.reason).toMatch(/nothing is re-signed and this app does not send it again/);
    expect(box.pending).not.toBeNull();
    expect(box.lost).toBeNull();
    expect(box.outpoint.txid).toBe(g.txid);
    // the record is final: it is returned as it stands, the chain is not asked, nothing is re-signed or re-sent
    const before = reader.calls.length;
    box = await service.applyAfterConfirmation(BOX_B);
    expect(reader.calls.length).toBe(before);
    expect(box.pending!.watch!.status).toBe("evicted");
    expect((await refusal(() => service.sendNow(BOX_B)))?.code).toBe("BROADCAST");
    expect((await refusal(() => service.sendNow(BOX_B)))?.message).toMatch(/watch ended \(evicted\)/);
    expect((await refusal(() => service.planAction({ boxId: BOX_B, action: "open", targetKeyId: next2, fee: feeInput(941) })))?.code).toBe("PENDING");
    expect((await refusal(() => service.signAction({ planId: "none", fee: feeInput(941), password: "pw-b" })))?.code).toBe("PLAN");
    expect(reader.broadcasts).toHaveLength(4);
    expect(service.listBoxes().find((b) => b.boxId === BOX_B)!.pending!.watch!.terminal).toBe(true);
    expect(events().some((line) => line.includes('"event":"move.watch.evicted"'))).toBe(true);
  });

  test("a reader that cannot answer decides nothing: the refusal is CHAIN, the move is exactly as it was", async () => {
    const pending = service.boxDetail(BOX_B).pending!;
    // an unreadable, non-terminal record is needed: Box B's is terminal, so this is covered by the core's
    // own tests; here only the import path is exercised with a reader that throws something odd.
    const odd = "ef".repeat(32);
    reader.hex.set(odd, new Error("socket hang up") as never);
    const error = await refusal(() => service.importBoxFromChain({ txid: odd, vout: 0 }));
    expect(error?.code).toBe("CHAIN");
    expect(error?.message).toBe("socket hang up");
    expect(service.listBoxes().find((b) => b.boxId === BOX_B)!.pending!.txid).toBe(pending.txid);
  });

  test("without a chain reader every chain action is refused and nothing is asked of any network", async () => {
    const other = mkdtempSync(join(tmpdir(), "boxsv-desktop-chain-noreader-"));
    const bare = open({ dataDir: other, chainReader: undefined });
    try {
      expect(bare.info()).toMatchObject({ broadcast: "never", chain: { reader: "none" } });
      const g = genesis.get(BOX_A)!;
      const error = await refusal(() => bare.importBoxFromChain({ txid: g.txid, vout: 0 }));
      expect(error?.code).toBe("CHAIN");
      expect(error?.message).toMatch(/no chain reader/);
      // the switch is off here: broadcasting is refused before anything else, for any Box
      const off = await refusal(() => bare.sendNow(BOX_A));
      expect(off?.code).toBe("BROADCAST");
      expect(off?.message).toMatch(/switched off/);
      expect((await refusal(() => bare.applyAfterConfirmation(BOX_A)))?.code).toBe("NOT_FOUND");
      // the switch is per data directory: this one is still off
      expect(bare.settings().allowBroadcast).toBe(false);
    } finally {
      bare.close();
      rmSync(other, { recursive: true, force: true });
    }
    expect(reader.broadcasts).toHaveLength(4);
  });

  test("a stored watch record that cannot be read is shown as malformed and decides nothing; the switch and the records survive a restart", async () => {
    service.close();
    // tamper with the registry: Box B's watch record is no longer a watch record
    const registryPath = join(dataDir, "registry.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    registry.boxes.find((b: { boxId: string }) => b.boxId === BOX_B).pending.watch = { status: "pending" };
    writeFileSync(registryPath, JSON.stringify(registry, null, 2) + "\n");
    service = open();
    expect(service.settings().allowBroadcast).toBe(true);
    expect(service.info().broadcast).toBe("owner-enabled");
    expect(service.listBoxes().find((b) => b.boxId === BOX_A)!.lost).toBeNull();
    const shown = service.boxDetail(BOX_B).pending!.watch!;
    expect(shown).toMatchObject({ status: "malformed", terminal: true, failure: { code: "malformed", spentBy: null } });
    expect(shown.note).toMatch(/cannot be read/);
    const before = reader.calls.length;
    const box = await service.applyAfterConfirmation(BOX_B);
    expect(box.pending!.watch!.status).toBe("malformed");
    expect(box.pending!.watch!.terminal).toBe(true);
    // the core's check needed nothing from the chain: an unreadable record is refused before any question
    expect(reader.calls.slice(before)).toEqual([]);
    expect((await refusal(() => service.sendNow(BOX_B)))?.code).toBe("BROADCAST");
    // the switch reads as ON only when the file says exactly true
    service.setAllowBroadcast(false);
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"))).toMatchObject({ allowBroadcast: false, allowBroadcastAt: null });
    const settingsPath = join(dataDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, "utf8")), allowBroadcast: "yes" }, null, 2) + "\n");
    service.close();
    service = open();
    expect(service.settings().allowBroadcast).toBe(false);
    expect(service.info().broadcast).toBe("never");
    // the data directory holds public files only: registry, settings, events and the key ledger
    expect(readdirSync(dataDir).sort()).toEqual(["events.jsonl", "keys", "registry.json", "settings.json"]);
    for (const secret of [SOURCE_PASSWORD, NEXT_PASSWORD, "pw-a", "pw-b", '"secrets"']) expect(events().join("\n")).not.toContain(secret);
  });
});