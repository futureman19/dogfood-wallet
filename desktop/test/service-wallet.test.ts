import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { executeGenesis, executeOwnerMove } from "../../src/boxsv/core/build";
import { fromHex, randomBytes, toHex } from "../../src/boxsv/core/bytes";
import { deriveBoxKey, deriveKeyId } from "../../src/boxsv/core/derive";
import { KeyLedger, type LedgerRecord } from "../../src/boxsv/core/ledger";
import { parseBoxScript, successorScript, successorState } from "../../src/boxsv/core/state";
import { planMove, verifyPlan } from "../../src/boxsv/core/plan";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { ABSENT, MEMPOOL, UNSPENT, ScriptedReader, inBlock, spentBy } from "../../src/boxsv/core/test-support/scripted-reader";
import { sealDeterministically } from "../../src/boxsv/core/test-support/wallet-container";
import { MIN_SCRYPT_N, openWalletContainer, WalletContainerError, type ArchiveEntry, type WalletBoxRecord, type WalletPayload } from "../../src/boxsv/core/wallet-container";
import { BoxsvRefused, BoxsvService, type FeeInputRequest, type WalletBoxDto } from "../src/main/service";
import { workerThreadsFreshContext, type FreshContext } from "../src/main/fresh-context";
import { WalletStore, type WalletSealer } from "../src/main/wallet-store";
import type { BoxDto } from "../src/shared/types";

// The desktop service in WALLET MODE (design/issue42/derived-keys-spec.md; owner decision D20), under
// plain Bun, with a real WalletStore and a SCRIPTED chain reader. Nothing here opens a socket, nothing
// is broadcast, no blockchain API is called, and every directory is temporary: no test touches a real
// data directory, wallet or vault. No key in this file is ever funded.
//
// No test prints a seed, a private key or a WIF. Secrets are held in a variable for one comparison and
// zeroed: they are compared as booleans and never put into an expectation's printed value.
//
// The wallets run the container's floor scrypt cost through the store's test option, as
// wallet-store.test.ts does; the gate test there fails if anything but a test can reach that option.
//
// RECEIVE IDs are the service's to issue in wallet mode (prepareReceive). The store makes the check
// of specification 5.3 from the wallet's own payload, and the service hands it what only it knows:
// the current owner of every Box record, and, with a reader configured, the owners of every Box's
// history as the chain shows it (chain-walk.ts). A reader that cannot answer refuses the ID.
//
// A CLAIM in wallet mode is made for a Box someone else holds: no owner key is derived and the chain
// check does not run for it; the line it puts the Box on is bound when it is made.

const ARTIFACT = artifactText();
const template = loadPinnedTemplate();
const QUOTE = { rateSats: "1", rateBytes: "200", maxFeeSats: "2000" };
const MANIFEST = fixtureHash("boxsv-desktop-wallet-manifest-1");
const MIN_CONFIRMATIONS = 6;
/** Disposable test passwords, like every wallet here. */
const PASSWORD = "a disposable wallet password";
const WRONG = "this is not the wallet password";
/** An idle interval no test waits out. */
const FAR_MS = 3_600_000;
const CLOCK = () => new Date("2026-12-09T12:00:00.000Z");

/** Disposable deterministic test keys. NEVER FUND. */
const foreign = testKey("desktop-wallet-foreign-owner");
const buyer = testKey("desktop-wallet-buyer");
/** The seller's later keys in the claim tests: a seller's every move rotates the key (design), so the listed Box sits on the last one. NEVER FUND. */
const sellerNext = testKey("desktop-wallet-seller-next");
const sellerLast = testKey("desktop-wallet-seller-last");
/** The buyer's next key: when the buyer offers a Box again, the listing rotates the key to it. NEVER FUND. */
const buyerNext = testKey("desktop-wallet-buyer-next");

const WORKER = new URL("../src/main/fresh-context-worker.ts", import.meta.url);
const freshContext: FreshContext = workerThreadsFreshContext(WORKER, { timeoutMs: 60_000 });

const made: string[] = [];
// Avoid cpSync's 259-character Windows path limit: a ledger file name alone is 139 characters.
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else writeFileSync(target, readFileSync(source));
  }
}

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** The production seal's shape at the floor of the allowed scrypt cost, with random material each time. */
const floorSeal: WalletSealer = (payload, password, fileId) =>
  sealDeterministically(
    payload,
    password,
    { fileId, dataKey: randomBytes(32), kdfSalt: randomBytes(16), wrapNonce: randomBytes(12), payloadNonce: randomBytes(12) },
    { scryptN: MIN_SCRYPT_N },
  );

/** A Box output as the chain holds it. */
interface Held {
  txid: string;
  txHex: string;
  vout: number;
  scriptHex: string;
  satoshis: bigint;
}

/** One data directory with its wallet store, its service and its scripted reader. */
interface World {
  name: string;
  dataDir: string;
  files: string;
  store: WalletStore;
  service: BoxsvService;
  reader: ScriptedReader;
}

const worlds: World[] = [];

/** The store of a world: the container's floor scrypt cost and the idle interval the test names (an hour unless it does), through the store's test-only option. */
function openStore(dataDir: string, idleMs?: () => number): WalletStore {
  return WalletStore.open({ dataDir, now: CLOCK, testOnly: { seal: floorSeal, idleMs: idleMs ?? (() => FAR_MS) } });
}

function world(name: string, idleMs?: () => number): World {
  const dataDir = temp(`boxsv-desktop-wallet-${name}-data-`);
  const files = temp(`boxsv-desktop-wallet-${name}-files-`);
  const reader = new WalletSendReader();
  const store = openStore(dataDir, idleMs);
  const service = open(name, dataDir, store, reader);
  const made_: World = { name, dataDir, files, store, service, reader };
  worlds.push(made_);
  return made_;
}

/** The scripted reader with the one read a send makes before the bytes leave (the wallet file tests never touch a chain). */
class WalletSendReader extends ScriptedReader {
  coinId = "";
  statusOverride?: 'spent' | 'unknown';
  private coins = new Map<string,string>();
  async unspent(address: string) {
    const decoy = feeUtxo(500_000, feeN++).source;
    const own = feeUtxo(400_000, feeN++).source;
    own.outputs[0]!.lockingScript = new P2PKH().lock(address);
    this.coinId = own.id('hex');
    return [decoy, own].map(tx => {
      const txid = tx.id('hex');
      this.coins.set(txid, tx.toHex());
      fixtureFees.add(`${txid}:0`);
      return {txid, vout:0, height:10, satoshis:tx.outputs[0]!.satoshis!};
    });
  }
  override async fetchTxHex(id: string) {
    return this.coins.get(id) ?? super.fetchTxHex(id);
  }

  async outpointSpendStatus(txid: string, vout: number) {
    if (fixtureFees.has(`${txid}:${vout}`)) return this.statusOverride ?? 'unspent';
    const result = await this.outpointSpent(txid, vout);
    return result.spent ? "spent" as const : "unspent" as const;
  }
}

function open(name: string, dataDir: string, store: WalletStore, reader: ScriptedReader | undefined): BoxsvService {
  return BoxsvService.open({ dataDir, artifactText: ARTIFACT, freshContext, now: CLOCK, scriptedExampleSend: true, ...(reader ? { chainReader: reader } : {}), wallet: { openStore: () => store } });
}

let feeN = 500;
const fixtureFees = new Set<string>();
/** The fee input of a move: a never-funded P2PKH output of a disposable test key, with the quote. */
function fee(): FeeInputRequest {
  const utxo = feeUtxo(20_000, feeN++);
    fixtureFees.add(`${utxo.source.id('hex')}:0`);
  return { fundingTxHex: utxo.source.toHex(), outputIndex: 0, wif: utxo.key.toWif(), ...QUOTE };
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

function held(txHex: string, vout: number): Held {
  const tx = Transaction.fromHex(txHex);
  const output = tx.outputs[vout]!;
  return { txid: tx.id("hex"), txHex, vout, scriptHex: toHex(Uint8Array.from(output.lockingScript.toBinary())), satoshis: BigInt(output.satoshis ?? 0) };
}

/** A deposit of 1000 sats to `ownerKeyId`, built by the core: the transaction a Box arrives in. */
async function mint(boxId: string, ownerKeyId: string): Promise<Held> {
  const funding = feeUtxo(20_000, feeN++);
  const receipt = await executeGenesis({
    request: { action: "deposit", boxId, ownerKeyId, satoshis: 1000n }, template, policy: { network: 0 }, parent: null,
    funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
  });
  return held(receipt.txHex, 0);
}

/** A chain that shows `box` as a clean Box: its transaction known, in a block, its output unspent. */
function onChain(reader: ScriptedReader, box: Held, confirmations: number = MIN_CONFIRMATIONS): void {
  reader.hex.set(box.txid, box.txHex);
  reader.status.set(box.txid, inBlock(confirmations));
  reader.spent.set(`${box.txid}:${box.vout}`, UNSPENT);
}

/** A writer that puts the export in the test's file area and returns the path (what a save dialog does). */
function exporter(files: string, name: string) {
  return (bytes: Uint8Array, fileName: string): string => {
    const path = join(files, `${name}-${fileName}`);
    writeFileSync(path, bytes);
    return path;
  };
}

/** K(line, keyIndex) of a world's wallet, by compare only, through the store's withSeed. Nothing is printed. */
function keyIdOf(w: World, line: number, keyIndex: number): string {
  return w.store.withSeed((seed) => deriveKeyId(seed, line, keyIndex));
}

// ---- what the device holds, read from its files (the mirror is checked against this) --------------------------------

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...allFiles(path));
    else out.push(path);
  }
  return out;
}

const keysDir = (w: World): string => join(w.dataDir, "keys");
const deviceBytes = (w: World): Uint8Array => new Uint8Array(readFileSync(join(w.dataDir, "wallet.boxw")));

/** The device's Box records as the wallet carries them: without the holding transaction, without the signed bytes of the history, without the key line, and without `lost`/`watch` while they are null (the wallet's record has them only when there is one). */
function deviceRegistry(w: World): WalletBoxRecord[] {
  const path = join(w.dataDir, "registry.json");
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { boxes: unknown[] };
  return parsed.boxes
    .map((box) => JSON.parse(JSON.stringify(box, (key, value) => {
      if (key === "parentTxHex" || key === "binding" || key === "signedHex") return undefined;
      if ((key === "lost" || key === "watch") && value === null) return undefined;
      return value;
    })) as WalletBoxRecord)
    .sort((a, b) => (a.boxId < b.boxId ? -1 : a.boxId > b.boxId ? 1 : 0));
}

/** The device's ledger records, as the ledger wrote them. */
function deviceLedger(w: World): LedgerRecord[] {
  if (!existsSync(keysDir(w))) return [];
  return readdirSync(keysDir(w))
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(keysDir(w), name), "utf8")) as LedgerRecord)
    .sort((a, b) => (a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0));
}

/** The archived bytes of the device, by the record that names each. */
function deviceArchive(w: World): ArchiveEntry[] {
  return deviceLedger(w)
    .filter((record) => record.bytes)
    .map((record) => ({ id: `${record.keyId}.${record.intentId}`, tx: toHex(new Uint8Array(readFileSync(join(keysDir(w), record.bytes!.file)))) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Every file in the device's ledger directory. */
const ledgerFiles = (w: World): string[] => (existsSync(keysDir(w)) ? readdirSync(keysDir(w)).sort() : []);

/**
 * The mirror: what the wallet holds equals what the device holds. The ledger and the archive are read
 * back THROUGH THE STORE after a lock and an unlock; the registry is read from the wallet file by the
 * container itself, given only the file and the password. Returns the payload: it holds the seed, so
 * a caller never puts it into an expectation.
 */
async function expectMirror(w: World): Promise<WalletPayload> {
  w.service.lockWallet();
  expect(w.service.walletStatus().unlocked).toBe(false);
  await w.service.unlockWallet(PASSWORD);
  const records = w.store.records();
  expect(records.ledger).toEqual(deviceLedger(w));
  expect(records.archive).toEqual(deviceArchive(w));
  const payload = await openWalletContainer(deviceBytes(w), PASSWORD);
  expect(payload.registry).toEqual(deviceRegistry(w));
  return payload;
}

/** Nothing was signed and nothing reserved: the ledger directory holds no record and no bytes, and the Box has no pending move. */
function expectNothingSigned(w: World, boxId: string): void {
  expect(ledgerFiles(w)).toEqual([]);
  expect(w.service.boxDetail(boxId).pending).toBeNull();
  expect(w.service.archivedBytes(boxId)).toBeNull();
}

/** The service's own record of a Box, to corrupt on purpose (as a stale restore or a bad edit would leave it). */
interface RecordView {
  boxId: string;
  scriptHex: string;
  binding: { kind: string; line: number; keyIndex: number } | null | undefined;
}
function recordView(service: BoxsvService, boxId: string): RecordView {
  const boxes = (service as unknown as { registry: { boxes: RecordView[] } }).registry.boxes;
  return boxes.find((box) => box.boxId === boxId)!;
}

afterAll(() => {
  for (const w of worlds) w.service.close();
  for (const key of [foreign, buyer, sellerNext, sellerLast, buyerNext]) key.destroy();
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

// ---- the journey --------------------------------------------------------------------------------------

const J = { name: "journey", boxId: fixtureHash("boxsv-desktop-wallet-journey-box") } as const;
let journey: World;
/** The receive ID of the journey's wallet, issued by the service. */
let receive: { keyId: string; line: number } | null = null;
let genesis: Held;
let applied: Held;
let journeyBackup = "";
let exportedSecond = "";

describe("wallet mode: the journey (setup, lock, unlock, receive, locate, plan, sign, export, apply)", () => {
  test("without the wallet option nothing of wallet mode exists: no wallet file is made and the wallet methods refuse", async () => {
    const dataDir = temp("boxsv-desktop-wallet-plain-data-");
    const plain = BoxsvService.open({ dataDir, artifactText: ARTIFACT, freshContext, now: CLOCK });
    const refused = await refusal(() => plain.walletStatus());
    expect(refused?.code).toBe("STATE");
    expect((await refusal(() => plain.unlockWallet(PASSWORD)))?.code).toBe("STATE");
    expect((await refusal(() => plain.setupWallet(PASSWORD, join(dataDir, "never.boxw"))))?.code).toBe("STATE");
    plain.close();
    expect(readdirSync(dataDir).sort()).toEqual(["keys"]);
  });

  test("setup makes the wallet on this device and its first backup, and leaves it LOCKED: the status says so, and unlock works (specification 7.1 step 5)", async () => {
    journey = world(J.name);
    expect(journey.service.walletStatus()).toMatchObject({ exists: false, unlocked: false, address: null, backup: null, publicRecordExists: false, mirrorBehind: false, mirrorMessage: null });
    const status = await journey.service.setupWallet(PASSWORD, join(journey.files, "first-backup.boxw"));
    expect(status).toMatchObject({ exists: true, unlocked: false, address: null, backup: { path: join(journey.files, "first-backup.boxw"), changesBehind: 0 }, mirrorBehind: false, mirrorMessage: null });
    expect(journey.service.walletStatus()).toEqual(status);
    expect(readdirSync(journey.dataDir).sort()).toEqual(["events.jsonl", "keys", "wallet-store.json", "wallet.boxw"]);
    // locked: nothing that needs the seed is done before the owner unlocks
    expect((await refusal(() => journey.service.importBox({ parentTxHex: "00", vout: 0 })))?.code).toBe("WALLET_LOCKED");
    expect(journey.reader.calls).toEqual([]);
    const events = readFileSync(join(journey.dataDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; cause?: string });
    expect(events.at(-1)).toMatchObject({ event: "wallet.locked", cause: "setup" });
    // and unlock works: the address is shown, and the wallet is empty
    expect(await journey.service.unlockWallet(PASSWORD)).toMatchObject({ exists: true, unlocked: true, mirrorBehind: false });
    expect(journey.service.walletStatus().address).toMatch(/^1[a-km-zA-HJ-NP-Z1-9]{25,34}$/);
    expect(journey.store.records()).toEqual({ nextLine: 0, lines: [], registry: [], ledger: [], archive: [] });
  });

  test("lock: while the wallet is locked nothing that needs the seed is done (WALLET_LOCKED), and the chain is not asked", async () => {
    const w = journey;
    w.service.lockWallet();
    expect(w.service.walletStatus()).toMatchObject({ exists: true, unlocked: false, address: null, publicRecordExists: true });
    const targets = { variant: "password" as const, backupPath: join(w.files, "never-a-key-backup.json"), password: "not-used-for-anything" };
    const attempts = [
      () => w.service.importBox({ parentTxHex: "00", vout: 0 }),
      () => w.service.importBoxFromChain({ txid: "ab".repeat(32), vout: 0 }),
      () => w.service.signAction({ planId: "none" }),
      () => w.service.exportSigned(J.boxId, exporter(w.files, "never")),
      () => w.service.applyConfirmedMove(J.boxId),
      () => w.service.applyAfterConfirmation(J.boxId),
      () => w.service.backupWallet(join(w.files, "never.boxw")),
      () => w.service.prepareReceive({ ...targets, label: "never" }),
      () => w.service.setBoxLabel(J.boxId, "x"),
      () => w.service.forgetBox(J.boxId),
    ];
    for (const attempt of attempts) {
      const refused = await refusal(attempt);
      expect(refused?.code).toBe("WALLET_LOCKED");
    }
    expect(w.reader.calls).toEqual([]);
    expect(existsSync(join(w.files, "never.boxw"))).toBe(false);
    expect(existsSync(join(w.files, "never-a-key-backup.json"))).toBe(false);
    expect((await refusal(() => w.service.unlockWallet(WRONG)))?.code).toBe("WALLET");
    expect(w.service.walletStatus().unlocked).toBe(false);
    expect((await w.service.unlockWallet(PASSWORD)).unlocked).toBe(true);
  });

  test("receive IDs: the wallet must be unlocked (WALLET_LOCKED otherwise); the service issues the wallet's next line under the check of specification 5.3, and the key is listed as derived", async () => {
    const w = journey;
    // locked: refused before anything is asked or issued
    w.service.lockWallet();
    const locked = await refusal(() => w.service.prepareReceive({ label: "first" }));
    expect(locked?.code).toBe("WALLET_LOCKED");
    expect(w.service.listKeys()).toEqual([]);
    expect(w.store.status().unlocked).toBe(false);
    await w.service.unlockWallet(PASSWORD);
    expect(w.store.records()).toEqual({ nextLine: 0, lines: [], registry: [], ledger: [], archive: [] });
    // wallet mode takes no backup of its own: a request that brings one is refused, and issues nothing
    const targets = { variant: "password" as const, password: "not-used-for-anything", backupPath: join(w.files, "never-a-key-backup.json") };
    const stray = await refusal(() => w.service.prepareReceive({ ...targets, label: "first" }));
    expect(stray?.code).toBe("ARGUMENT");
    expect(stray?.message).toMatch(/it has no backup of its own, so "variant" is not taken here/);
    expect(w.store.records().nextLine).toBe(0);
    expect(existsSync(targets.backupPath)).toBe(false);
    expect(readdirSync(join(w.dataDir, "keys"))).toEqual([]);
    // no Box is known yet: the chain is not asked, and no file is written for the key
    w.reader.calls.length = 0;
    const key = await w.service.prepareReceive({ label: "first" });
    expect(key).toMatchObject({
      keyId: keyIdOf(w, 0, 0), label: "first", origin: "derived", line: 0, keyIndex: 0,
      backupVerified: true, backup: null, backupNote: "covered by the wallet backup", ledgerState: null, usedBy: [],
    });
    expect(w.reader.calls).toEqual([]);
    expect(readdirSync(join(w.dataDir, "keys"))).toEqual([]);
    receive = { keyId: key.keyId, line: key.line };
    expect(w.store.records().lines).toEqual([{ boxId: null, index: 0, keyIds: [], label: "first", receiveKeyId: key.keyId, startGen: null, state: "issued" }]);
    expect(w.service.listKeys()).toEqual([key]);
    await expectMirror(w);
    expect(w.service.listKeys()).toEqual([key]);
  });

  test("a Box arrives at that ID and is located, bound and held: key line 0, key index 0, this wallet's to move", async () => {
    const w = journey;
    genesis = await mint(J.boxId, receive!.keyId);
    onChain(w.reader, genesis);
    const box = w.service.importBox({ parentTxHex: genesis.txHex, vout: 0, label: "mine" }) as WalletBoxDto;
    expect(box).toMatchObject({ boxId: J.boxId, label: "mine", holder: "self", backupVerified: true, currentKeyId: receive!.keyId, pending: null, lost: null, history: [] });
    expect(box.state).toMatchObject({ owner: receive!.keyId, phase: "PACKED", gen: "0" });
    expect(box.line).toEqual({ kind: "held", line: 0, keyIndex: 0, startGen: "0", reason: null, detail: expect.stringMatching(/on key line 0 of this wallet/) });
    expect(w.service.lineBinding(J.boxId)).toEqual(box.line);
    expect(w.service.listBoxes()).toHaveLength(1);
    expect(deviceRegistry(w)).toEqual([expect.objectContaining({ boxId: J.boxId, holder: "self" })]);
    await expectMirror(w);
  });

  test("plan: the next owner is the next key of the line, computed from the seed and not chosen; there is no backup step", async () => {
    const w = journey;
    const next = keyIdOf(w, 0, 1);
    expect(next).not.toBe(receive!.keyId);
    const plan = await w.service.planAction({ boxId: J.boxId, action: "seal", manifestHash: MANIFEST });
    expect(plan).toMatchObject({ boxId: J.boxId, action: "seal", targetKeyId: next, targetIsOurs: true, canSign: true, blockers: [] });
    // the next owner is not the owner's to choose
    const chosen = await refusal(() => w.service.planAction({ boxId: J.boxId, action: "seal", targetKeyId: buyer.keyId, manifestHash: MANIFEST }));
    expect(chosen?.code).toBe("ARGUMENT");
    expect(chosen?.message).toMatch(/it is not chosen/);
    // a transfer to a key that is not this wallet's still needs the owner's confirmation, as today
    const unconfirmed = await refusal(() => w.service.planAction({ boxId: J.boxId, action: "transfer", targetKeyId: buyer.keyId }));
    expect(unconfirmed?.code).toBe("EXTERNAL_TARGET");
    // the line the Box arrived on is the Box's in the wallet's line map too (specification 7.3 step 3)
    expect(w.store.records().lines).toEqual([{ boxId: J.boxId, index: 0, keyIds: [], label: "first", receiveKeyId: receive!.keyId, startGen: 0, state: "bound" }]);
  });

  test("sign: the chain check passes (three questions, in order), the key is derived inside the store, and the ledger says signed; no password is taken", async () => {
    const w = journey;
    const plan = await w.service.planAction({ boxId: J.boxId, action: "seal", manifestHash: MANIFEST });
    w.reader.calls.length = 0;
    const signed = await w.service.signAction({ planId: plan.planId });
    expect(signed).toMatchObject({ boxId: J.boxId, action: "seal", ledgerState: "signed", broadcast: "never" });
    expect(Transaction.fromHex(signed.txHex).inputs[1]!.sourceTXID).toBe((w.reader as WalletSendReader).coinId);
    expect(signed.bytes).toBeGreaterThan(99_000);
    expect(w.reader.calls).toEqual([`hex ${genesis.txid}`, `status ${genesis.txid}`, `spent ${genesis.txid}:0`]);
    const box = w.service.boxDetail(J.boxId);
    expect(box.pending).toMatchObject({ action: "seal", keyId: receive!.keyId, targetKeyId: plan.targetKeyId, exportedTo: null, broadcastAt: null });
    expect(deviceLedger(w)).toEqual([expect.objectContaining({ keyId: receive!.keyId, state: "signed" })]);
    await expectMirror(w);
  });

  test("export writes the archived bytes and releases the key; the pending move's next key is the next of the line", async () => {
    const w = journey;
    const exported = await w.service.exportSigned(J.boxId, exporter(w.files, "seal"));
    expect(exported).toMatchObject({ boxId: J.boxId, ledgerState: "released", broadcast: "never" });
    expect(exported.txHex.startsWith("02000000")).toBe(true);
    expect(deviceLedger(w)[0]).toMatchObject({ keyId: receive!.keyId, state: "released" });
    expect(deviceArchive(w)).toEqual([{ id: `${receive!.keyId}.${deviceLedger(w)[0]!.intentId}`, tx: exported.txHex }]);
    const box = w.service.boxDetail(J.boxId);
    expect(box.pending!.targetKeyId).toBe(keyIdOf(w, 0, 1));
    expect(box.pending!.exportedTo).toBe(exported.path);
    await expectMirror(w);
    applied = held(exported.txHex, 0);
  });

  test("applied: the record advances to the next key of its line (key index 1, the start generation stays) and the mirror follows", async () => {
    const w = journey;
    onChain(w.reader, applied);
    const box = w.service.applyConfirmedMove(J.boxId) as WalletBoxDto;
    expect(box).toMatchObject({ holder: "self", backupVerified: true, currentKeyId: keyIdOf(w, 0, 1), pending: null });
    expect(box.state).toMatchObject({ phase: "SEALED", gen: "1" });
    expect(box.line).toEqual({ kind: "held", line: 0, keyIndex: 1, startGen: "0", reason: null, detail: expect.any(String) });
    expect(box.outpoint).toEqual({ txid: applied.txid, vout: 0, satoshis: "1000" });
    expect(box.history).toHaveLength(1);
    expect(box.history[0]).toMatchObject({ action: "seal", toKeyId: keyIdOf(w, 0, 1), signingKey: receive!.keyId, via: "owner" });
    await expectMirror(w);
    // imported again where it is now, the record is bound to the same place: the device's history accounts for it
    const again = w.service.importBox({ parentTxHex: applied.txHex, vout: 0 }) as WalletBoxDto;
    expect(again.line).toMatchObject({ kind: "held", line: 0, keyIndex: 1, startGen: "0" });
  });

  test("a second move (open): planned, signed behind the chain check, exported, and left pending; the wallet is backed up with all of it", async () => {
    const w = journey;
    const plan = await w.service.planAction({ boxId: J.boxId, action: "open" });
    expect(plan.targetKeyId).toBe(keyIdOf(w, 0, 2));
    expect(plan.canSign).toBe(true);
    w.reader.calls.length = 0;
    const signed = await w.service.signAction({ planId: plan.planId });
    expect(w.reader.calls).toEqual([`hex ${applied.txid}`, `status ${applied.txid}`, `spent ${applied.txid}:0`]);
    const exported = await w.service.exportSigned(J.boxId, exporter(w.files, "open"));
    expect(exported.ledgerState).toBe("released");
    exportedSecond = exported.txHex;
    expect(deviceLedger(w).map((record) => [record.keyId, record.state])).toEqual([[keyIdOf(w, 0, 0), "released"], [keyIdOf(w, 0, 1), "released"]].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    await expectMirror(w);
    journeyBackup = join(w.files, "dogfood-wallet-backup.boxw");
    const saved = await w.service.backupWallet(journeyBackup);
    expect(saved).toEqual({ path: journeyBackup, changesBehind: 0, savedAt: expect.any(String) });
    expect(existsSync(journeyBackup)).toBe(true);
  });

  test("the mirror: after each changing operation the wallet's payload equals the device's registry, ledger and archive, read back after a lock and an unlock", async () => {
    const w = journey;
    const payload = await expectMirror(w);
    expect(payload.registry).toHaveLength(1);
    expect(payload.ledger).toHaveLength(2);
    expect(payload.archive).toHaveLength(2);
    // a change that touches only the registry is mirrored too
    w.service.setBoxLabel(J.boxId, "renamed");
    await w.service.backupWallet(join(w.files, "after-rename.boxw"));
    const renamed = await expectMirror(w);
    expect(renamed.registry[0]!.label).toBe("renamed");
    expect(renamed.lines).toEqual(w.store.records().lines);
    // an unlock with nothing to adopt changes nothing: the wallet file is not even written again
    const before = toHex(deviceBytes(w));
    w.service.lockWallet();
    await w.service.unlockWallet(PASSWORD);
    expect(toHex(deviceBytes(w))).toBe(before);
    // the backup the restore test restores from: everything above, as the wallet holds it now
    journeyBackup = join(w.files, "dogfood-wallet-backup-final.boxw");
    await w.service.backupWallet(journeyBackup);
    // the record's moves are what lets the Box be found on its line again: a Box this wallet can still move is not forgotten
    const forgotten = await refusal(() => w.service.forgetBox(J.boxId));
    expect(forgotten?.code).toBe("STATE");
    expect(w.service.listBoxes()).toHaveLength(1);
  });

  test("the seed never reaches the disk in clear, and the wallet file opens only with the password", async () => {
    const w = journey;
    const payload = await openWalletContainer(deviceBytes(w), PASSWORD);
    const seed = fromHex(payload.boxSeed);
    const wif = payload.bsv.wif;
    const key = deriveBoxKey(seed, 0, 0);
    const secretHead = key.reveal().subarray(0, 64);
    const files = allFiles(w.dataDir).concat(allFiles(w.files));
    expect(files.length).toBeGreaterThan(8);
    for (const path of files) {
      const bytes = new Uint8Array(readFileSync(path));
      const text = Buffer.from(bytes).toString("latin1").toLowerCase();
      expect(contains(bytes, seed)).toBe(false);
      expect(contains(bytes, secretHead)).toBe(false);
      expect(text.includes(payload.boxSeed)).toBe(false);
      expect(text.includes(wif.toLowerCase())).toBe(false);
      expect(text.includes(wif)).toBe(false);
    }
    seed.fill(0);
    secretHead.fill(0);
    key.destroy();
    let wrong: unknown;
    try { await openWalletContainer(deviceBytes(w), WRONG); } catch (error) { wrong = error; }
    expect(wrong).toBeInstanceOf(WalletContainerError);
  });
});

/** True where `needle` stands in `haystack` somewhere. Compared as a boolean; never printed. */
function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let i = 0; i < needle.length; i++) {
      if (haystack[at + i] !== needle[i]) continue outer;
    }
    return true;
  }
  return false;
}

// ---- nothing is signed when the chain does not prove the record -------------------------------------------------

describe("wallet mode: nothing is signed when the chain does not prove the record (no reservation either)", () => {
  const N = { name: "gate", boxId: fixtureHash("boxsv-desktop-wallet-gate-box") } as const;
  let w: World;
  let outpoint: Held;
  let plan: Awaited<ReturnType<BoxsvService["planAction"]>>;
  let record: RecordView;
  const CHAIN_GATE = /^Chain check failed \(([a-z-]+)\): /;

  async function freshPlan(): Promise<void> {
    plan = await w.service.planAction({ boxId: N.boxId, action: "seal", manifestHash: MANIFEST });
    expect(plan.canSign).toBe(true);
    w.reader.calls.length = 0;
  }

  test("the fixtures: a wallet, a receive ID from the store, a Box at that ID, bound and held", async () => {
    w = world(N.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    const issued = await w.service.prepareReceive({ label: "gate" });
    outpoint = await mint(N.boxId, issued.keyId);
    onChain(w.reader, outpoint);
    const box = w.service.importBox({ parentTxHex: outpoint.txHex, vout: 0 }) as WalletBoxDto;
    expect(box).toMatchObject({ holder: "self", currentKeyId: issued.keyId });
    expect(box.line).toMatchObject({ kind: "held", line: 0, keyIndex: 0 });
    record = recordView(w.service, N.boxId);
    await freshPlan();
  });

  test("wallet locked: WALLET_LOCKED, and the chain is not asked", async () => {
    w.service.lockWallet();
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    expect(refused?.code).toBe("WALLET_LOCKED");
    expect(w.reader.calls).toEqual([]);
    expectNothingSigned(w, N.boxId);
    await w.service.unlockWallet(PASSWORD);
  });

  test("no reader configured: CHAIN_GATE naming the reader, and nothing is asked", async () => {
    const blind = open("gate-blind", w.dataDir, w.store, undefined);
    const refused = await refusal(() => blind.planAction({ boxId: N.boxId, action: "seal", manifestHash: MANIFEST }));
    // without a reader a receive ID is issued on what the wallet and this device hold: nothing is asked
    const blindKey = await blind.prepareReceive({ label: "blind" });
    expect(blindKey.line).toBe(1);
    expect(blindKey.keyId).toBe(keyIdOf(w, 1, 0));
    blind.close();
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(/^Chain check failed \(reader\): /);
    expect(w.reader.calls).toEqual([]);
    expectNothingSigned(w, N.boxId);
    // closing a service locks its wallet: opened again for the tests that follow
    await w.service.unlockWallet(PASSWORD);
  });

  test("a reader that throws: CHAIN_GATE naming the check that was in progress", async () => {
    w.reader.hex.set(outpoint.txid, new Error("the node is down for maintenance"));
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(/^Chain check failed \(outpoint-known\): /);
    onChain(w.reader, outpoint);
    expectNothingSigned(w, N.boxId);
  });

  test("the parent transaction is unknown to the chain: CHAIN_GATE (outpoint-known)", async () => {
    w.reader.hex.delete(outpoint.txid);
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(/Chain check failed \(outpoint-known\): .*not known to the chain/);
    onChain(w.reader, outpoint);
    expectNothingSigned(w, N.boxId);
  });

  test("fewer than 6 confirmations: CHAIN_GATE (confirmations)", async () => {
    w.reader.status.set(outpoint.txid, inBlock(MIN_CONFIRMATIONS - 1));
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(new RegExp(`Chain check failed \\(confirmations\\): .*has ${MIN_CONFIRMATIONS - 1} confirmations`));
    onChain(w.reader, outpoint);
    expectNothingSigned(w, N.boxId);
  });

  test("the output's script is not the recorded one: CHAIN_GATE (output-matches)", async () => {
    const state = parseBoxScript(fromHex(record.scriptHex), template).state;
    const other = toHex(successorScript(record.scriptHex, template, successorState(state, "seal", { target: foreign.keyId, manifest: MANIFEST })));
    record.scriptHex = other;
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    record.scriptHex = outpoint.scriptHex;
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(/Chain check failed \(output-matches\): .*does not carry the Box script this wallet recorded/);
    expectNothingSigned(w, N.boxId);
  });

  test("the outpoint is spent: CHAIN_GATE (unspent)", async () => {
    // A spent Box refuses independently of the fee.
    const racer = fixtureHash("boxsv-desktop-wallet-racer");
    w.reader.spent.set(`${outpoint.txid}:0`, spentBy(racer));
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    onChain(w.reader, outpoint);
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(new RegExp(`Chain check failed \\(unspent\\): .*spent by transaction ${racer}`));
    expectNothingSigned(w, N.boxId);
  });

  for(const status of ['spent','unknown'] as const) test(`fee output ${status}: no key access, signature or ledger reservation`,async()=>{
    (w.reader as WalletSendReader).statusOverride = status;
    const seed=spyOn(w.store,'withSeed'),wif=spyOn(PrivateKey,'fromWif');
    let error:BoxsvRefused|undefined,seedCalls=0,wifCalls=0;
    try{error=await refusal(()=>w.service.signAction({planId:plan.planId}));seedCalls=seed.mock.calls.length;wifCalls=wif.mock.calls.length;}
    finally{seed.mockRestore();wif.mockRestore();delete (w.reader as WalletSendReader).statusOverride;}
    expect(error?.code).toBe('CHAIN_GATE');
    expect(error?.message).toBe('Not enough confirmed BSV in this wallet to pay the network fee.');
    expect(seedCalls).toBe(0);
    expect(wifCalls).toBe(0);
    expectNothingSigned(w,N.boxId);
  });

  test("another owner: a record whose key index is stale derives a key that does not own the Box: CHAIN_GATE (owner)", async () => {
    // the record says key index 1 while the Box sits on key index 0: the plan follows the record, the chain does not
    record.binding!.keyIndex = 1;
    const stalePlan = await w.service.planAction({ boxId: N.boxId, action: "seal", manifestHash: MANIFEST });
    expect(stalePlan.targetKeyId).toBe(keyIdOf(w, 0, 2));
    const refused = await refusal(() => w.service.signAction({ planId: stalePlan.planId }));
    record.binding!.keyIndex = 0;
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(/Chain check failed \(owner\): /);
    expectNothingSigned(w, N.boxId);
    await freshPlan();
  });

  test("another generation: a plan whose spent generation is not the one the chain shows: CHAIN_GATE (generation)", async () => {
    // a record whose script disagrees with the transaction that holds the Box is refused before any plan
    // exists: the plan is quoted against that transaction
    const state = parseBoxScript(fromHex(outpoint.scriptHex), template).state;
    const other = toHex(successorScript(outpoint.scriptHex, template, successorState(state, "seal", { target: foreign.keyId, manifest: MANIFEST })));
    record.scriptHex = other;
    const inconsistent = await refusal(() => w.service.planAction({ boxId: N.boxId, action: "open" }));
    record.scriptHex = outpoint.scriptHex;
    expect(inconsistent?.code).toBe("BUILD");
    expect(inconsistent?.message).toMatch(/does not match the plan/);
    expectNothingSigned(w, N.boxId);
    // so a plan for another generation cannot be had from the service's own record. One is put in the
    // service's place here instead, whole and verifying: for the output the record names, but one
    // generation on, as a plan made from a stale record would be. Everything the service checks
    // before the chain check passes for it: the plan verifies, and it names the record's outpoint.
    const next = keyIdOf(w, 0, 1);
    const forged = planMove({ action: "open", box: { txid: outpoint.txid, vout: outpoint.vout, satoshis: outpoint.satoshis, scriptHex: other }, targetKeyId: next }, template, { network: 0 });
    if (!forged.ok) throw new Error(`the forged plan does not plan: ${forged.message}`);
    verifyPlan(forged.plan, template);
    expect(forged.plan.spent!.state.gen).toBe(1n);
    const plans = (w.service as unknown as { plans: Map<string, object> }).plans;
    plans.set(forged.plan.digest, { ...plans.get(plan.planId)!, plan: forged.plan, targetKeyId: next });
    w.reader.calls.length = 0;
    const refused = await refusal(() => w.service.signAction({ planId: forged.plan.digest }));
    plans.delete(forged.plan.digest);
    // the chain is asked its three questions and says the Box is at generation 0
    expect(w.reader.calls).toEqual([`hex ${outpoint.txid}`, `status ${outpoint.txid}`, `spent ${outpoint.txid}:0`]);
    expect(refused?.code).toBe("CHAIN_GATE");
    expect(refused?.message).toMatch(/Chain check failed \(generation\): .*not at generation 1 as this wallet recorded/);
    expectNothingSigned(w, N.boxId);
  });

  test("every chain refusal above carried the name of the check that failed, in one sentence that says nothing is signed", () => {
    for (const check of ["reader", "outpoint-known", "confirmations", "output-matches", "unspent", "owner", "generation"]) {
      expect(CHAIN_GATE.test(`Chain check failed (${check}): nothing is signed`)).toBe(true);
    }
  });

  test("a pending record already on the Box: nothing is planned or signed again (PENDING, as today), and the one signature is the only record", async () => {
    const signed = await w.service.signAction({ planId: plan.planId });
    expect(signed.ledgerState).toBe("signed");
    const again = await refusal(() => w.service.planAction({ boxId: N.boxId, action: "seal", manifestHash: MANIFEST }));
    expect(again?.code).toBe("PENDING");
    expect((await refusal(() => w.service.signAction({ planId: plan.planId })))?.code).toBe("PLAN");
    expect(deviceLedger(w)).toHaveLength(1);
    // the one record, and the one archive of its bytes: nothing else is in the ledger
    expect(ledgerFiles(w).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(ledgerFiles(w).filter((name) => name.endsWith(".tx"))).toHaveLength(1);
    await expectMirror(w);
  });
});

// ---- a Box this wallet cannot sign for ---------------------------------------------------------------------

describe("wallet mode: a Box this wallet cannot sign for is locked, and is never signed", () => {
  const B = { name: "locked", ours: fixtureHash("boxsv-desktop-wallet-locked-ours"), theirs: fixtureHash("boxsv-desktop-wallet-locked-theirs") } as const;
  let w: World;
  let issued: { keyId: string; line: number };
  let ours: Held;
  /** The Box after it left this wallet's line: where the new holder's transaction put it. */
  let gone: Held;

  test("a Box on no key of this seed (imported by transaction id, the second import path): holder external, on no line", async () => {
    w = world(B.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    issued = await w.service.prepareReceive({ label: "locked" });
    const theirs = await mint(B.theirs, foreign.keyId);
    onChain(w.reader, theirs);
    const box = await w.service.importBoxFromChain({ txid: theirs.txid, vout: 0, label: "theirs" }) as WalletBoxDto;
    expect(box).toMatchObject({ holder: "external", backupVerified: false, currentKeyId: foreign.keyId });
    expect(box.line).toMatchObject({ kind: "none", line: null, keyIndex: null, startGen: null });
    expect(box.line!.reason).toBe("locked — this wallet cannot sign for it");
    const refused = await refusal(() => w.service.planAction({ boxId: B.theirs, action: "seal", manifestHash: MANIFEST }));
    expect(refused?.code).toBe("HOLDER");
    expect(refused?.message).toMatch(/is locked — this wallet cannot sign for it: no receive key of this wallet/);
    expectNothingSigned(w, B.theirs);
  }, 60_000);

  test("one key line holds one Box: a second Box on the same receive key is shown as locked (specification 7.7), and is never signed", async () => {
    ours = await mint(B.ours, issued.keyId);
    onChain(w.reader, ours);
    expect(w.service.importBox({ parentTxHex: ours.txHex, vout: 0, label: "ours" })).toMatchObject({ holder: "self", currentKeyId: issued.keyId });
    const twinId = fixtureHash("boxsv-desktop-wallet-locked-twin");
    const twin = await mint(twinId, issued.keyId);
    onChain(w.reader, twin);
    const second = w.service.importBox({ parentTxHex: twin.txHex, vout: 0 }) as WalletBoxDto;
    // it is the owner's to see, and not this wallet's to sign: the line is the first Box's
    expect(second).toMatchObject({ boxId: twinId, holder: "external", backupVerified: false, currentKeyId: issued.keyId });
    expect(second.line).toMatchObject({ kind: "conflict", line: 0, keyIndex: null, startGen: null, reason: "locked — this wallet cannot sign for it" });
    expect(second.line!.detail).toMatch(/key line 0 of this wallet is bound to another Box of this wallet \(ours\)/);
    const refused = await refusal(() => w.service.planAction({ boxId: twinId, action: "seal", manifestHash: MANIFEST }));
    expect(refused?.code).toBe("HOLDER");
    expect(refused?.message).toMatch(/is locked — this wallet cannot sign for it: key line 0 of this wallet is bound to another Box of this wallet/);
    expectNothingSigned(w, twinId);
    // the first Box keeps its line
    expect(w.service.lineBinding(B.ours)).toMatchObject({ kind: "held", line: 0, keyIndex: 0 });
    expect(w.service.listBoxes().map((box) => box.boxId).sort()).toEqual([B.ours, B.theirs, twinId].sort());
    await expectMirror(w);
  }, 60_000);

  test("a Box that leaves the line (a transfer to another key, confirmed): locked from then on; backing up a Box key has no place in wallet mode", async () => {
    const seal = await w.service.planAction({ boxId: B.ours, action: "seal", manifestHash: MANIFEST });
    await w.service.signAction({ planId: seal.planId });
    const sealed = held((await w.service.exportSigned(B.ours, exporter(w.files, "seal"))).txHex, 0);
    onChain(w.reader, sealed);
    expect(w.service.applyConfirmedMove(B.ours)).toMatchObject({ holder: "self", state: { phase: "SEALED" } });
    const transfer = await w.service.planAction({ boxId: B.ours, action: "transfer", targetKeyId: buyer.keyId, acknowledgeExternalTarget: true });
    expect(transfer).toMatchObject({ targetKeyId: buyer.keyId, targetIsOurs: false, canSign: true });
    await w.service.signAction({ planId: transfer.planId });
    gone = held((await w.service.exportSigned(B.ours, exporter(w.files, "transfer"))).txHex, 0);
    onChain(w.reader, gone);
    const box = w.service.applyConfirmedMove(B.ours) as WalletBoxDto;
    expect(box).toMatchObject({ holder: "external", backupVerified: false, currentKeyId: buyer.keyId });
    expect(box.line).toMatchObject({ kind: "left", line: 0, keyIndex: null, reason: "locked — this wallet cannot sign for it" });
    const refused = await refusal(() => w.service.planAction({ boxId: B.ours, action: "transfer", targetKeyId: issued.keyId, acknowledgeExternalTarget: true }));
    expect(refused?.code).toBe("HOLDER");
    expect(refused?.message).toMatch(/is locked — this wallet cannot sign for it: it was on key line 0/);
    // one backup for everything: a Box key has no backup of its own in wallet mode
    const noBackup = await refusal(() => w.service.backupBox({ boxId: B.theirs, source: { backupPath: join(w.files, "source.json") }, variant: "password", backupPath: join(w.files, "never.json") }));
    expect(noBackup?.code).toBe("STATE");
    expect(noBackup?.message).toMatch(/one backup for everything/);
    expect(existsSync(join(w.files, "never.json"))).toBe(false);
    await expectMirror(w);
  }, 60_000);

  test("a Box that comes back to the receive key it already left (its receive key occurs twice): conflict, locked, never signed", async () => {
    // the new holder (a disposable test key, never funded) moves the Box back to this wallet's receive key, with the core
    const utxo = feeUtxo(20_000, feeN++);
    fixtureFees.add(`${utxo.source.id('hex')}:0`);
    const back = await executeOwnerMove({
      request: { action: "transfer", box: { txid: gone.txid, vout: gone.vout, satoshis: gone.satoshis, scriptHex: gone.scriptHex }, targetKeyId: issued.keyId },
      template, policy: { network: 0 }, parent: Transaction.fromHex(gone.txHex),
      funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: utxo.input, key: utxo.key },
      ledger: KeyLedger.open(temp("boxsv-desktop-wallet-foreign-ledger-")), intentId: "intent-foreign-return-1", owner: buyer,
    });
    const returned = held(back.receipt.txHex, 0);
    onChain(w.reader, returned);
    const box = w.service.importBox({ parentTxHex: returned.txHex, vout: 0 }) as WalletBoxDto;
    // the owner is this wallet's receive key again, and that key already signed once: it is not holdable
    expect(box).toMatchObject({ holder: "external", backupVerified: false, currentKeyId: issued.keyId });
    expect(box.state).toMatchObject({ gen: "3" });
    expect(box.line).toMatchObject({ kind: "conflict", line: 0, keyIndex: null, startGen: null, reason: "locked — this wallet cannot sign for it" });
    const refused = await refusal(() => w.service.planAction({ boxId: B.ours, action: "seal", manifestHash: MANIFEST }));
    expect(refused?.code).toBe("HOLDER");
    expect(refused?.message).toMatch(/is locked — this wallet cannot sign for it: the receive key of key line 0 occurs twice/);
    expect(deviceLedger(w)).toHaveLength(2);
    await expectMirror(w);
  }, 60_000);
});

// ---- a transfer to another line of this wallet ------------------------------------------------------------

describe("wallet mode: a transfer whose next owner is another receive key this wallet issued", () => {
  const H = { name: "hop", boxId: fixtureHash("boxsv-desktop-wallet-hop-box") } as const;
  test("the Box changes lines: it is held on the new line from key index 0, and the new line's start generation is the on-chain generation", async () => {
    const w = world(H.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    const first = await w.service.prepareReceive({ label: "first" });
    const second = await w.service.prepareReceive({ label: "second" });
    expect([first.line, second.line]).toEqual([0, 1]);
    // the Box arrives on the second line
    const arrival = await mint(H.boxId, second.keyId);
    onChain(w.reader, arrival);
    const box = w.service.importBox({ parentTxHex: arrival.txHex, vout: 0 }) as WalletBoxDto;
    expect(box.line).toMatchObject({ kind: "held", line: 1, keyIndex: 0, startGen: "0" });
    // a PACKED Box cannot be transferred: sealed first, with the next key of its line
    const seal = await w.service.planAction({ boxId: H.boxId, action: "seal", manifestHash: MANIFEST });
    expect(seal.targetKeyId).toBe(keyIdOf(w, 1, 1));
    await w.service.signAction({ planId: seal.planId });
    const sealed = held((await w.service.exportSigned(H.boxId, exporter(w.files, "seal"))).txHex, 0);
    onChain(w.reader, sealed);
    w.service.applyConfirmedMove(H.boxId);
    expect(w.service.lineBinding(H.boxId)).toMatchObject({ kind: "held", line: 1, keyIndex: 1, startGen: "0" });
    // the transfer goes to the receive key of the first line: this wallet's key, so nothing outside confirms it
    const transfer = await w.service.planAction({ boxId: H.boxId, action: "transfer", targetKeyId: first.keyId });
    expect(transfer).toMatchObject({ targetKeyId: first.keyId, targetIsOurs: true, canSign: true, blockers: [] });
    await w.service.signAction({ planId: transfer.planId });
    const hopped = held((await w.service.exportSigned(H.boxId, exporter(w.files, "transfer"))).txHex, 0);
    onChain(w.reader, hopped);
    const moved = w.service.applyConfirmedMove(H.boxId) as WalletBoxDto;
    expect(moved).toMatchObject({ holder: "self", backupVerified: true, currentKeyId: first.keyId, pending: null });
    expect(moved.state).toMatchObject({ gen: "2" });
    expect(moved.line).toMatchObject({ kind: "held", line: 0, keyIndex: 0, startGen: "2" });
    expect(w.service.lineBinding(H.boxId)).toEqual(moved.line);
    // from there the Box moves on along the first line
    const next = await w.service.planAction({ boxId: H.boxId, action: "open" });
    expect(next.targetKeyId).toBe(keyIdOf(w, 0, 1));
    await expectMirror(w);
  });

  test("not to the receive key of the Box's own line, and not to a line that holds another Box already", async () => {
    const w = worlds.find((one) => one.name === H.name)!;
    const own = keyIdOf(w, 0, 0);
    const back = await refusal(() => w.service.planAction({ boxId: H.boxId, action: "open", targetKeyId: own }));
    // an action that keeps the Box never takes a next owner at all
    expect(back?.code).toBe("ARGUMENT");
    const third = await w.service.prepareReceive({ label: "third" });
    const otherId = fixtureHash("boxsv-desktop-wallet-hop-other");
    const otherArrival = await mint(otherId, third.keyId);
    onChain(w.reader, otherArrival);
    expect(w.service.importBox({ parentTxHex: otherArrival.txHex, vout: 0 })).toMatchObject({ holder: "self", line: { kind: "held", line: 2 } });
    // the second Box sits on line 2; it cannot be transferred onto line 0, which holds the first
    const seal = await w.service.planAction({ boxId: otherId, action: "seal", manifestHash: MANIFEST });
    await w.service.signAction({ planId: seal.planId });
    const sealed = held((await w.service.exportSigned(otherId, exporter(w.files, "seal"))).txHex, 0);
    onChain(w.reader, sealed);
    w.service.applyConfirmedMove(otherId);
    const refused = await refusal(() => w.service.planAction({ boxId: otherId, action: "transfer", targetKeyId: keyIdOf(w, 0, 0) }));
    expect(refused?.code).toBe("STATE");
    expect(refused?.message).toMatch(/key line 0, which already holds another Box of this wallet/);
    // three signatures in all so far, each with the next key of its line, all exported; nothing was signed for the refused transfer
    expect(deviceLedger(w).map((record) => record.state).sort()).toEqual(["released", "released", "released"]);
    await expectMirror(w);
  });
});

// ---- a key line beyond the wallet's counter -------------------------------------------------------------

describe("wallet mode: a Box on a key line the wallet has not issued yet (a backup older than that line, a second device)", () => {
  const F = { name: "beyond", boxId: fixtureHash("boxsv-desktop-wallet-beyond-box") };

  test("it is located and held through the search window, moves with the keys of that line, and binds nothing into a line map that holds no such line", async () => {
    const w = world(F.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    await w.service.prepareReceive({ label: "issued" });
    expect(w.store.records().nextLine).toBe(1);
    // a Box on the receive key of line 1: a line this device's wallet never issued (a device with a later counter did)
    const arrival = keyIdOf(w, 1, 0);
    const genesis = await mint(F.boxId, arrival);
    onChain(w.reader, genesis);
    const box = w.service.importBox({ parentTxHex: genesis.txHex, vout: 0 }) as WalletBoxDto;
    expect(box).toMatchObject({ holder: "self", currentKeyId: arrival, line: { kind: "held", line: 1, keyIndex: 0, startGen: "0" } });
    // the line map holds no line 1, so nothing was bound there; the counter did not move either
    expect(w.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "issued"]]);
    expect(w.store.records().nextLine).toBe(1);
    // one key line holds one Box: a second Box on that receive key is locked, by this device's records
    const twin = await mint(fixtureHash("boxsv-desktop-wallet-beyond-twin"), arrival);
    onChain(w.reader, twin);
    expect(w.service.importBox({ parentTxHex: twin.txHex, vout: 0 })).toMatchObject({ holder: "external", line: { kind: "conflict", line: 1 } });
    // it moves with the keys of line 1, behind the chain check
    const plan = await w.service.planAction({ boxId: F.boxId, action: "seal", manifestHash: MANIFEST });
    expect(plan.targetKeyId).toBe(keyIdOf(w, 1, 1));
    const signed = await w.service.signAction({ planId: plan.planId });
    expect(signed.lamport).toMatchObject({ keyId: arrival });
    const exported = await w.service.exportSigned(F.boxId, exporter(w.files, "seal"));
    await expectMirror(w);
    const sealed = held(exported.txHex, 0);
    onChain(w.reader, sealed);
    expect(w.service.applyConfirmedMove(F.boxId)).toMatchObject({ holder: "self", currentKeyId: keyIdOf(w, 1, 1), line: { kind: "held", line: 1, keyIndex: 1, startGen: "0" } });
    expect(w.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "issued"]]);
    // the next receive ID does not become line 1: its key is in the Box's history, as the chain shows it
    const next = await w.service.prepareReceive({ label: "next" });
    expect(next.line).toBe(2);
    expect(w.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "issued"], [1, "excluded"], [2, "issued"]]);
    await expectMirror(w);
  }, 60_000);
});

// ---- the wallet's line map outlives this device's records -----------------------------------------------

describe("wallet mode: the wallet's line map outlives this device's Box records", () => {
  const R = { name: "rebound", boxId: fixtureHash("boxsv-desktop-wallet-rebound-box") };

  test("a held Box that was forgotten is located again on the line the map still binds to it; another Box on that line is locked", async () => {
    const w = world(R.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    const receive = await w.service.prepareReceive({ label: "again" });
    const genesis = await mint(R.boxId, receive.keyId);
    onChain(w.reader, genesis);
    expect(w.service.importBox({ parentTxHex: genesis.txHex, vout: 0 })).toMatchObject({ holder: "self" });
    expect(w.store.records().lines[0]).toMatchObject({ boxId: R.boxId, startGen: 0, state: "bound" });
    // forgotten: nothing was recorded for it on this device. The map is not unbound: the Box still sits on that line
    w.service.forgetBox(R.boxId);
    expect(w.service.listBoxes()).toEqual([]);
    expect(w.store.records().lines[0]).toMatchObject({ boxId: R.boxId, startGen: 0, state: "bound" });
    // imported again where it sits: the line is THIS Box's, so the Box is held again, not locked as a line of another Box
    expect(w.service.importBox({ parentTxHex: genesis.txHex, vout: 0 })).toMatchObject({ holder: "self", line: { kind: "held", line: 0, keyIndex: 0, startGen: "0" } });
    expect(w.store.records().lines[0]).toMatchObject({ boxId: R.boxId, startGen: 0, state: "bound" });
    // a different Box on the same receive key is locked: the line is bound to the first
    const twin = await mint(fixtureHash("boxsv-desktop-wallet-rebound-twin"), receive.keyId);
    onChain(w.reader, twin);
    expect(w.service.importBox({ parentTxHex: twin.txHex, vout: 0 })).toMatchObject({ holder: "external", line: { kind: "conflict", line: 0 } });
    await expectMirror(w);
  }, 60_000);
});

const rejection = "The Box's own contract refused the move this wallet built, before anything left. Nothing was sent.";
function rejectContract(service: BoxsvService) {
  return spyOn(service as unknown as { checkContract(hex:string, parents:string[]): string | null }, 'checkContract').mockReturnValue('fixture failure');
}

test('wallet funding refuses pasted coins and quarantines a contract rejection', async () => {
  const w = world('contract-rejection');
  await w.service.setupWallet(PASSWORD, join(w.files, 'backup.boxw'));
  await w.service.unlockWallet(PASSWORD);
  const issued = await w.service.prepareReceive({label:'reject'});
  const boxId = fixtureHash('contract-rejection');
  const parent = await mint(boxId, issued.keyId);
  onChain(w.reader, parent);
  w.service.importBox({parentTxHex:parent.txHex, vout:0});
  const request = {boxId, action:'seal' as const, manifestHash:MANIFEST};
  const pasted = "In this wallet the network fee is paid from the wallet's own BSV. Nothing was signed.";
  expect((await refusal(() => w.service.planAction({...request, fee:fee()})))?.message).toBe(pasted);
  const {planId, quote} = await w.service.planAction(request);
  expect(quote).toMatchObject({rateSats:'1', rateBytes:'1', maxFeeSats:'250000'});
  expect(BigInt(quote.changeSats)).toBeGreaterThanOrEqual(1000n);
  expect((await refusal(() => w.service.signAction({planId, fee:fee()})))?.message).toBe(pasted);
  expectNothingSigned(w, boxId);
  const vm = rejectContract(w.service);
  const err = await refusal(() => w.service.signAction({planId}));
  expect(err?.message).toBe(rejection + ' The key that signed is used and will not sign again.');
  const [hex, parents] = vm.mock.calls[0]!;
  expect(parents[0]).toBe(parent.txHex);
  expect(Transaction.fromHex(parents[1]!).id('hex')).toBe((w.reader as WalletSendReader).coinId);
  expect(deviceLedger(w)).toEqual([expect.objectContaining({keyId:issued.keyId,state:'signed'})]);
  expect(w.service.archivedBytes(boxId)).toBeNull();
  expect((await refusal(() => w.service.exportSigned(boxId, exporter(w.files,'never'))))?.code).toBe('STATE');
  w.service.setAllowBroadcast(true);
  expect(await refusal(() => w.service.sendNow(boxId))).toBeDefined();
  expect((await refusal(() => w.service.signAction({planId})))?.code).toBe('PLAN');
  const events = readFileSync(join(w.dataDir,'events.jsonl'),'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(events).toContainEqual(expect.objectContaining({event:'move.rejected',error:'fixture failure',txid:Transaction.fromHex(hex).id('hex')}));
  await expectMirror(w);
});

// ---- claims in wallet mode --------------------------------------------------------------------------------

describe("wallet mode: a claim puts a listed Box on a receive key of this wallet (specification 3.5 and 7.3 step 4)", () => {
  const C = { name: "claim", boxId: fixtureHash("boxsv-desktop-wallet-claim-box"), price: 300n, payHash160: fixtureHash("boxsv-desktop-wallet-claim-seller").slice(0, 40) } as const;
  let w: World;
  let mine: { keyId: string; line: number };
  /** The claim the first test makes: its bytes and the generation it puts the Box at. */
  let claimHex: string;
  let claimGen: string;

  /** The fee input of a move the tests build with the core: a never-funded output of a disposable test key. */
  const funds = () => {
    const utxo = feeUtxo(20_000, feeN++);
    fixtureFees.add(`${utxo.source.id('hex')}:0`);
    return { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: utxo.input, key: utxo.key };
  };

  /** A Box of the seller, with the core: sealed, then listed at a price for the seller's payout hash160. What a seller offers. */
  async function offeredBox(boxId: string, into: World = w): Promise<Held> {
    const ledger = KeyLedger.open(temp("boxsv-desktop-wallet-claim-seller-ledger-"));
    const genesis = await mint(boxId, foreign.keyId);
    const sealed = await executeOwnerMove({
      request: { action: "seal", box: { txid: genesis.txid, vout: 0, satoshis: genesis.satoshis, scriptHex: genesis.scriptHex }, targetKeyId: sellerNext.keyId, manifestHash: MANIFEST },
      template, policy: { network: 0 }, parent: Transaction.fromHex(genesis.txHex), funding: funds(), ledger, intentId: `intent-seller-seal-${boxId.slice(0, 8)}`, owner: foreign,
    });
    const sealedBox = held(sealed.receipt.txHex, 0);
    const listing = await executeOwnerMove({
      request: { action: "list", box: { txid: sealedBox.txid, vout: 0, satoshis: sealedBox.satoshis, scriptHex: sealedBox.scriptHex }, targetKeyId: sellerLast.keyId, amount: C.price, payHash160: C.payHash160 },
      template, policy: { network: 0 }, parent: Transaction.fromHex(sealed.receipt.txHex), funding: funds(), ledger, intentId: `intent-seller-list-${boxId.slice(0, 8)}`, owner: sellerNext,
    });
    const listed = held(listing.receipt.txHex, 0);
    // the chain knows the Box's whole history: a receive ID is issued only where every Box's history can be walked
    for (const output of [genesis, sealedBox, listed]) into.reader.hex.set(output.txid, output.txHex);
    return listed;
  }

  test("a claim to this wallet's issued key is planned, made and exported: no owner key is derived, only the fee coin is checked, the line is bound; applied, the Box is held on that line's receive key", async () => {
    w = world(C.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    mine = await w.service.prepareReceive({ label: "for the claim" });
    const offered = await offeredBox(C.boxId);
    const box = w.service.importBox({ parentTxHex: offered.txHex, vout: 0, label: "offered" }) as WalletBoxDto;
    // the seller's Box, as this wallet sees it: not this wallet's to sign for
    expect(box).toMatchObject({ holder: "external", backupVerified: false, currentKeyId: sellerLast.keyId, state: { phase: "SEALED", price: "300", sellerHash: C.payHash160 } });
    expect(box.line).toMatchObject({ kind: "none" });
    w.reader.calls.length = 0;
    const rejectedPlan = await w.service.planAction({ boxId: C.boxId, action: "claim", targetKeyId: mine.keyId });
    const check = rejectContract(w.service);
    try {
      expect((await refusal(() => w.service.signAction({planId:rejectedPlan.planId})))?.message).toBe(rejection);
      expect(w.service.archivedBytes(C.boxId)).toBeNull();
      expect(ledgerFiles(w)).toEqual([]);
    } finally { check.mockRestore(); }
    const plan = await w.service.planAction({ boxId: C.boxId, action: "claim", targetKeyId: mine.keyId });
    expect(plan).toMatchObject({ action: "claim", method: "claim", targetKeyId: mine.keyId, targetIsOurs: true, canSign: true, blockers: [], successor: { owner: mine.keyId, price: "0" } });
    const signed = await w.service.signAction({ planId: plan.planId });
    expect(signed).toMatchObject({ boxId: C.boxId, action: "claim", ledgerState: null, lamport: null, broadcast: "never" });
    // no owner key was derived: the ledger holds nothing. Only fee reads occur; the Box is not queried
    expect(ledgerFiles(w)).toEqual([]);
    expect(w.reader.calls).toEqual([]);
    // the line is the Box's from the successor generation, and the claim's bytes are the Box's pending move
    expect(w.store.records().lines).toEqual([{ boxId: C.boxId, index: 0, keyIds: [], label: "for the claim", receiveKeyId: mine.keyId, startGen: Number(plan.successor.gen), state: "bound" }]);
    expect(w.service.boxDetail(C.boxId).pending).toMatchObject({ action: "claim", keyId: null, targetKeyId: mine.keyId, exportedTo: null });
    // while the claim waits, the line is taken: another listed Box cannot be claimed onto it
    const otherId = fixtureHash("boxsv-desktop-wallet-claim-other");
    const otherOffered = await offeredBox(otherId);
    w.service.importBox({ parentTxHex: otherOffered.txHex, vout: 0 });
    const ontoTaken = await refusal(() => w.service.planAction({ boxId: otherId, action: "claim", targetKeyId: mine.keyId }));
    expect(ontoTaken?.code).toBe("STATE");
    expect(ontoTaken?.message).toMatch(/key line 0, which already holds another Box of this wallet \(offered\)/);
    // exported: the file holds the claim's bytes
    const exported = await w.service.exportSigned(C.boxId, exporter(w.files, "claim"));
    expect(exported.ledgerState).toBeNull();
    expect(exported.txHex.startsWith("02000000")).toBe(true);
    expect(readFileSync(exported.path, "utf8").trim()).toBe(exported.txHex);
    expect(w.service.boxDetail(C.boxId).pending!.exportedTo).toBe(exported.path);
    claimHex = exported.txHex;
    claimGen = plan.successor.gen;
    // applied on the owner's word: the Box sits on the line's receive key, held from key index 0
    const applied = w.service.applyConfirmedMove(C.boxId) as WalletBoxDto;
    expect(applied).toMatchObject({ holder: "self", backupVerified: true, currentKeyId: mine.keyId, pending: null });
    expect(applied.state).toMatchObject({ owner: mine.keyId, phase: "SEALED", price: "0", gen: plan.successor.gen });
    expect(applied.line).toMatchObject({ kind: "held", line: 0, keyIndex: 0, startGen: plan.successor.gen });
    expect(applied.history).toHaveLength(1);
    expect(applied.history[0]).toMatchObject({ action: "claim", toKeyId: mine.keyId, via: "owner", signingKey: null });
    expect(w.reader.calls).toEqual([]);
    expect(ledgerFiles(w)).toEqual([]);
    // the chain comes to know the claim, as it would once it is broadcast and confirmed: its output is the Box's now
    w.reader.hex.set(applied.outpoint.txid, exported.txHex);
    // and it moves on from there, with the next key of the line
    const open = await w.service.planAction({ boxId: C.boxId, action: "open" });
    expect(open.targetKeyId).toBe(keyIdOf(w, 0, 1));
    expect(open.canSign).toBe(true);
    await expectMirror(w);
  }, 60_000);

  test("a claim to a line that is bound already, or to a key of another wallet, is refused with nothing made", async () => {
    const otherId = fixtureHash("boxsv-desktop-wallet-claim-other");
    const bound = await refusal(() => w.service.planAction({ boxId: otherId, action: "claim", targetKeyId: mine.keyId }));
    expect(bound?.code).toBe("STATE");
    expect(bound?.message).toMatch(/key line 0, which already holds another Box of this wallet \(offered\): one key line holds one Box\./);
    // a key of another wallet, with or without the owner's word: a claim goes to a receive key of this wallet only, as outside wallet mode
    const stranger = await refusal(() => w.service.planAction({ boxId: otherId, action: "claim", targetKeyId: buyer.keyId }));
    expect(stranger?.code).toBe("EXTERNAL_TARGET");
    const confirmed = await refusal(() => w.service.planAction({ boxId: otherId, action: "claim", targetKeyId: buyer.keyId, acknowledgeExternalTarget: true }));
    expect(confirmed?.code).toBe("EXTERNAL_TARGET");
    // the seller's own key, the owner the Box has now
    const own = await refusal(() => w.service.planAction({ boxId: otherId, action: "claim", targetKeyId: sellerLast.keyId }));
    expect(own?.code).toBe("EXTERNAL_TARGET");
    expectNothingSigned(w, otherId);
    expect(w.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "bound"]]);
    expect(w.service.listBoxes().map((box) => box.boxId).sort()).toEqual([C.boxId, otherId].sort());
  }, 60_000);

  test("a claim planned for a free line that another Box took before it was made: refused when signed, and nothing is made", async () => {
    const otherId = fixtureHash("boxsv-desktop-wallet-claim-other");
    const second = await w.service.prepareReceive({ label: "second" });
    expect(second.line).toBe(1);
    const plan = await w.service.planAction({ boxId: otherId, action: "claim", targetKeyId: second.keyId });
    expect(plan).toMatchObject({ action: "claim", targetKeyId: second.keyId, canSign: true });
    // a Box arrives on that line's receive key before the claim is made
    const arrivalId = fixtureHash("boxsv-desktop-wallet-claim-arrival");
    const arrival = await mint(arrivalId, second.keyId);
    onChain(w.reader, arrival);
    expect(w.service.importBox({ parentTxHex: arrival.txHex, vout: 0, label: "arrival" })).toMatchObject({ holder: "self" });
    expect(w.store.records().lines[1]).toMatchObject({ boxId: arrivalId, state: "bound" });
    const refused = await refusal(() => w.service.signAction({ planId: plan.planId }));
    expect(refused?.code).toBe("STATE");
    expect(refused?.message).toMatch(/key line 1, which already holds another Box of this wallet \(arrival\)/);
    expectNothingSigned(w, otherId);
    expect(w.store.records().lines[1]).toMatchObject({ boxId: arrivalId, startGen: 0, state: "bound" });
  }, 60_000);

  test("a line the wallet's map still binds to a Box that left it does not take that Box back: refused at plan, and nothing is made", async () => {
    // the claimed Box leaves its line for a key of another wallet (the owner confirms it), and its new holder offers it again
    onChain(w.reader, held(claimHex, 0));
    const away = await w.service.planAction({ boxId: C.boxId, action: "transfer", targetKeyId: buyer.keyId, acknowledgeExternalTarget: true });
    await w.service.signAction({ planId: away.planId });
    const sent = await w.service.exportSigned(C.boxId, exporter(w.files, "away"));
    onChain(w.reader, held(sent.txHex, 0));
    expect(w.service.applyConfirmedMove(C.boxId)).toMatchObject({ holder: "external", line: { kind: "left", line: 0 } });
    // the map keeps what the chain shows: line 0 held this Box from the generation the claim put it there
    expect(w.store.records().lines[0]).toMatchObject({ boxId: C.boxId, startGen: Number(claimGen), state: "bound" });
    const awayBox = held(sent.txHex, 0);
    const listing = await executeOwnerMove({
      request: { action: "list", box: { txid: awayBox.txid, vout: 0, satoshis: awayBox.satoshis, scriptHex: awayBox.scriptHex }, targetKeyId: buyerNext.keyId, amount: C.price, payHash160: C.payHash160 },
      template, policy: { network: 0 }, parent: Transaction.fromHex(sent.txHex), funding: funds(), ledger: KeyLedger.open(temp("boxsv-desktop-wallet-claim-buyer-ledger-")), intentId: "intent-buyer-list-1", owner: buyer,
    });
    const offeredAgain = held(listing.receipt.txHex, 0);
    expect(w.service.importBox({ parentTxHex: offeredAgain.txHex, vout: 0 })).toMatchObject({ holder: "external", line: { kind: "left", line: 0 } });
    // claimed again onto that line's receive key: that line held this Box already, so it is not free for it
    const back = await refusal(() => w.service.planAction({ boxId: C.boxId, action: "claim", targetKeyId: mine.keyId }));
    expect(back?.code).toBe("STATE");
    expect(back?.message).toMatch(/held this Box already, from generation \d+: a Box that leaves its line comes back on a new one/);
    // nothing is made: the only ledger record is the transfer's, and no move waits
    expect(w.service.boxDetail(C.boxId).pending).toBeNull();
    expect(deviceLedger(w).map((record) => record.keyId)).toEqual([mine.keyId]);
    expect(w.store.records().lines[0]).toMatchObject({ boxId: C.boxId, startGen: Number(claimGen), state: "bound" });
  }, 60_000);

  test("the registry file lost while a claim waits: unlock brings the Box and the claim's bytes back from the wallet, and the claim is applied from there", async () => {
    const kept = fixtureHash("boxsv-desktop-wallet-claim-kept");
    const lost = world("claim-registry-lost");
    await lost.service.setupWallet(PASSWORD, join(lost.files, "first-backup.boxw"));
    await lost.service.unlockWallet(PASSWORD);
    const mineKept = await lost.service.prepareReceive({ label: "kept" });
    const offered = await offeredBox(kept, lost);
    lost.service.importBox({ parentTxHex: offered.txHex, vout: 0, label: "kept" });
    const plan = await lost.service.planAction({ boxId: kept, action: "claim", targetKeyId: mineKept.keyId });
    await lost.service.signAction({ planId: plan.planId });
    const exported = await lost.service.exportSigned(kept, exporter(lost.files, "claim"));
    await expectMirror(lost);
    // the registry file is gone: when the app starts again this device holds no Box record at all
    lost.service.close();
    unlinkSync(join(lost.dataDir, "registry.json"));
    const store = openStore(lost.dataDir);
    const again: World = { ...lost, store, service: open("claim-registry-lost-again", lost.dataDir, store, lost.reader) };
    worlds.splice(worlds.indexOf(lost), 1, again);
    expect(again.service.listBoxes()).toEqual([]);
    expect((await again.service.unlockWallet(PASSWORD)).unlocked).toBe(true);
    // back from the wallet: the listed Box with the claim that waits for it, and the line the map still binds
    expect(again.service.listBoxes()).toMatchObject([{ label: "kept", currentKeyId: sellerLast.keyId }]);
    expect(again.service.boxDetail(kept).pending).toMatchObject({ action: "claim", targetKeyId: mineKept.keyId, exportedTo: exported.path });
    expect(again.store.records().lines).toEqual([{ boxId: kept, index: 0, keyIds: [], label: "kept", receiveKeyId: mineKept.keyId, startGen: Number(plan.successor.gen), state: "bound" }]);
    // the claim's bytes are in the record that came back: the Box is applied from them on the owner's word
    expect(again.service.applyConfirmedMove(kept)).toMatchObject({ currentKeyId: mineKept.keyId, pending: null });
    await expectMirror(again);
  }, 60_000);
});

// ---- a move this app sent: the watch --------------------------------------------------------------------

describe("wallet mode: a move this app sent is followed one owner-requested step at a time (applyAfterConfirmation)", () => {
  const W = { name: "watch", boxId: fixtureHash("boxsv-desktop-wallet-watch-box") };
  let w: World;
  let receive: { keyId: string };
  let genesis: Held;
  let signed: { txid: string; txHex: string };

  /** A held Box with a signed, exported seal, sent by this app to the SCRIPTED chain (nothing leaves the process): from here the move can be followed. */
  async function sentWorld(): Promise<void> {
    w = world(W.name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    receive = await w.service.prepareReceive({ label: "watched" });
    genesis = await mint(W.boxId, receive.keyId);
    onChain(w.reader, genesis);
    expect(w.service.importBox({ parentTxHex: genesis.txHex, vout: 0 })).toMatchObject({ holder: "self" });
    const plan = await w.service.planAction({ boxId: W.boxId, action: "seal", manifestHash: MANIFEST });
    signed = await w.service.signAction({ planId: plan.planId });
    await w.service.exportSigned(W.boxId, exporter(w.files, "seal"));
    w.service.setAllowBroadcast(true);
    w.reader.broadcastAnswer = { txid: signed.txid };
    // the one read before the bytes leave: the Box has not moved
    w.reader.spent.set(`${genesis.txid}:0`, UNSPENT);
    const sent = await w.service.sendNow(W.boxId);
    expect(sent).toMatchObject({ outcome: "accepted", broadcastAt: CLOCK().toISOString() });
    // the call returned with the wallet holding the watch record already
    expect(w.service.walletStatus()).toMatchObject({ unlocked: true, mirrorBehind: false, mirrorMessage: null });
    expect((await openWalletContainer(deviceBytes(w), PASSWORD)).registry).toEqual(deviceRegistry(w));
    expect(w.reader.broadcasts).toEqual([signed.txHex]);
    w.reader.calls.length = 0;
  }

  test("the wallet is checked at the start: locked, WALLET_LOCKED, and the chain is not asked", async () => {
    await sentWorld();
    w.service.lockWallet();
    const locked = await refusal(() => w.service.applyAfterConfirmation(W.boxId));
    expect(locked?.code).toBe("WALLET_LOCKED");
    expect(w.reader.calls).toEqual([]);
    // the record is where it was
    expect(w.service.boxDetail(W.boxId)).toMatchObject({
      outpoint: { txid: genesis.txid, vout: 0 }, currentKeyId: receive.keyId,
      line: { kind: "held", line: 0, keyIndex: 0, startGen: "0" }, pending: { watch: { status: "pending", steps: 0 } },
    });
    await w.service.unlockWallet(PASSWORD);
  }, 60_000);

  test("waiting, seen, short of the confirmations, then applied: the record advances to the next key of its line, and the wallet carries it when the call returns", async () => {
    const outpoint = `${genesis.txid}:0`;
    // nothing on the chain yet
    w.reader.status.set(signed.txid, ABSENT);
    let box = await w.service.applyAfterConfirmation(W.boxId) as WalletBoxDto;
    expect(box.pending!.watch).toMatchObject({ status: "pending", terminal: false, steps: 1 });
    expect(box.line).toMatchObject({ kind: "held", keyIndex: 0 });
    // seen: the outpoint is spent by the signed transaction, not in a block yet
    w.reader.spent.set(outpoint, spentBy(signed.txid));
    w.reader.status.set(signed.txid, MEMPOOL);
    box = await w.service.applyAfterConfirmation(W.boxId) as WalletBoxDto;
    expect(box.pending!.watch).toMatchObject({ status: "seen", terminal: false, steps: 2 });
    expect(box.outpoint.txid).toBe(genesis.txid);
    // in a block, short of the confirmations needed
    w.reader.status.set(signed.txid, inBlock(MIN_CONFIRMATIONS - 1));
    box = await w.service.applyAfterConfirmation(W.boxId) as WalletBoxDto;
    expect(box.pending!.watch).toMatchObject({ status: "seen", terminal: false, steps: 3, confirmations: MIN_CONFIRMATIONS - 1 });
    expect(box.outpoint.txid).toBe(genesis.txid);
    // enough confirmations, and the transaction carries the planned successor: applied
    w.reader.status.set(signed.txid, inBlock(MIN_CONFIRMATIONS));
    w.reader.hex.set(signed.txid, signed.txHex);
    const before = w.reader.calls.length;
    box = await w.service.applyAfterConfirmation(W.boxId) as WalletBoxDto;
    expect(w.reader.calls.slice(before)).toEqual([`spent ${outpoint}`, `status ${signed.txid}`, `hex ${signed.txid}`]);
    expect(box.pending).toBeNull();
    // the record is on the next key of its line: key index 1, the start generation stays
    const next = keyIdOf(w, 0, 1);
    expect(box).toMatchObject({ holder: "self", backupVerified: true, currentKeyId: next, outpoint: { txid: signed.txid, vout: 0 } });
    expect(box.line).toMatchObject({ kind: "held", line: 0, keyIndex: 1, startGen: "0" });
    expect(box.state).toMatchObject({ phase: "SEALED", sealNo: "1", gen: "1", owner: next });
    expect(box.history).toHaveLength(1);
    expect(box.history[0]).toMatchObject({ action: "seal", txid: signed.txid, fromTxid: genesis.txid, fromVout: 0, toKeyId: next, via: "chain", signingKey: receive.keyId });
    // the call returns with the wallet level with the device, and the wallet FILE carries the advanced record
    // (read straight from the file: an unlock would mirror first and prove nothing)
    expect(w.service.walletStatus()).toMatchObject({ unlocked: true, mirrorBehind: false, mirrorMessage: null });
    const carried = await openWalletContainer(deviceBytes(w), PASSWORD);
    expect(carried.registry).toEqual(deviceRegistry(w));
    expect(carried.ledger).toEqual(deviceLedger(w));
    expect(carried.archive).toEqual(deviceArchive(w));
    expect(carried.lines).toEqual([{ boxId: W.boxId, index: 0, keyIds: [], label: "watched", receiveKeyId: receive.keyId, startGen: 0, state: "bound" }]);
    // nothing left to follow
    expect((await refusal(() => w.service.applyAfterConfirmation(W.boxId)))?.code).toBe("STATE");
    expect((await refusal(() => w.service.applyConfirmedMove(W.boxId)))?.code).toBe("STATE");
    await expectMirror(w);
  }, 60_000);

  test("the mirror is AWAITED: a record that cannot be mirrored is said by the call that moved it, after the record moved", async () => {
    // a second move (open), signed behind the chain check, exported and sent
    w.reader.spent.set(`${signed.txid}:0`, UNSPENT);
    const plan = await w.service.planAction({ boxId: W.boxId, action: "open" });
    expect(plan.targetKeyId).toBe(keyIdOf(w, 0, 2));
    const second = await w.service.signAction({ planId: plan.planId });
    await w.service.exportSigned(W.boxId, exporter(w.files, "open"));
    w.reader.broadcastAnswer = { txid: second.txid };
    expect((await w.service.sendNow(W.boxId)).outcome).toBe("accepted");
    // the chain confirms it
    w.reader.spent.set(`${signed.txid}:0`, spentBy(second.txid));
    w.reader.status.set(second.txid, inBlock(MIN_CONFIRMATIONS));
    w.reader.hex.set(second.txid, second.txHex);
    // the archived bytes of the first move's key are damaged on this device: the record's mirror cannot be made
    const record = deviceLedger(w).find((one) => one.keyId === receive.keyId)!;
    const bytesPath = join(keysDir(w), record.bytes!.file);
    const good = new Uint8Array(readFileSync(bytesPath));
    const damaged = new Uint8Array(good);
    damaged[damaged.length - 1] ^= 0xff;
    writeFileSync(bytesPath, damaged);
    expect(w.service.walletStatus()).toMatchObject({ mirrorBehind: false, mirrorMessage: null });
    // the call moved the record on the device and waited for the mirror: the mirror failed, and the call says so
    const refused = await refusal(() => w.service.applyAfterConfirmation(W.boxId));
    expect(refused?.code).toBe("WALLET");
    expect(refused?.message).toMatch(/do not match the ledger.*This device is ahead of the wallet\./);
    expect(w.service.walletStatus()).toMatchObject({ unlocked: true, mirrorBehind: true, mirrorMessage: refused?.message });
    const last = keyIdOf(w, 0, 2);
    expect(w.service.boxDetail(W.boxId)).toMatchObject({ pending: null, currentKeyId: last, line: { kind: "held", keyIndex: 2, startGen: "0" } });
    expect(w.service.boxDetail(W.boxId).history).toHaveLength(2);
    // the device moved, the wallet did not: it still shows the move as waiting
    const carried = await openWalletContainer(deviceBytes(w), PASSWORD);
    expect(carried.registry[0]!.pending).not.toBeNull();
    expect(deviceRegistry(w)[0]!.pending).toBeNull();
    // the cause gone: the next unlock adopts what the device holds, and the wallet is as the device is
    writeFileSync(bytesPath, good);
    expect(await w.service.unlockWallet(PASSWORD)).toMatchObject({ unlocked: true, mirrorBehind: false, mirrorMessage: null });
    const payload = await expectMirror(w);
    expect(payload.registry[0]!.pending).toBeNull();
  }, 60_000);
});

// ---- receive IDs under the check of specification 5.3 ------------------------------------------------------

describe("wallet mode: a receive ID never equals a key that is already in a Box history (specification 5.3)", () => {
  /**
   * A wallet whose Box arrived on line 0, was sealed there with the line's next key, and left for a
   * key that is not this wallet's: three owners in its history, as the chain shows it.
   */
  async function travelledWorld(name: string): Promise<{ w: World; boxId: string; first: { keyId: string; line: number }; chain: string[] }> {
    const w = world(name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    const first = await w.service.prepareReceive({ label: "first" });
    const boxId = fixtureHash(`boxsv-desktop-wallet-${name}-box`);
    const genesis = await mint(boxId, first.keyId);
    onChain(w.reader, genesis);
    w.service.importBox({ parentTxHex: genesis.txHex, vout: 0 });
    const seal = await w.service.planAction({ boxId, action: "seal", manifestHash: MANIFEST });
    await w.service.signAction({ planId: seal.planId });
    const sealed = held((await w.service.exportSigned(boxId, exporter(w.files, "seal"))).txHex, 0);
    onChain(w.reader, sealed);
    w.service.applyConfirmedMove(boxId);
    const transfer = await w.service.planAction({ boxId, action: "transfer", targetKeyId: buyer.keyId, acknowledgeExternalTarget: true });
    await w.service.signAction({ planId: transfer.planId });
    const gone = held((await w.service.exportSigned(boxId, exporter(w.files, "transfer"))).txHex, 0);
    onChain(w.reader, gone);
    w.service.applyConfirmedMove(boxId);
    await expectMirror(w);
    return { w, boxId, first, chain: [genesis.txHex, sealed.txHex, gone.txHex] };
  }

  test("an owner in a Box's history on the chain excludes the index: also on a device that holds no record of the Box's moves", async () => {
    const { w, first, chain } = await travelledWorld("receive-chain");
    // a device restored from the wallet's FIRST backup: its counter stands on 0 again, and it records no Box
    const stale = world("receive-stale");
    expect(await stale.service.restoreWallet(join(w.files, "first-backup.boxw"), PASSWORD)).toMatchObject({ unlocked: true });
    expect(stale.store.records()).toEqual({ nextLine: 0, lines: [], registry: [], ledger: [], archive: [] });
    // the chain as this device reads it: the Box's three transactions
    const [genesis, sealed, gone] = chain.map((hex) => held(hex, 0));
    for (const output of [genesis!, sealed!]) stale.reader.hex.set(output.txid, output.txHex);
    onChain(stale.reader, gone!);
    // imported where it is now: this device cannot place it on a line (it recorded none of its moves), so it is locked here
    const box = stale.service.importBox({ parentTxHex: gone!.txHex, vout: 0, label: "travelled" }) as WalletBoxDto;
    expect(box).toMatchObject({ holder: "external" });
    expect(box.line).toMatchObject({ kind: "none" });
    stale.reader.calls.length = 0;
    const key = await stale.service.prepareReceive({ label: "fresh" });
    // line 0's receive key is the key the Box started on: it is never issued again
    expect(key.line).toBe(1);
    expect(key.keyId).toBe(keyIdOf(stale, 1, 0));
    expect(stale.store.records().lines).toEqual([
      { boxId: null, index: 0, keyIds: [], label: "", receiveKeyId: first.keyId, startGen: null, state: "excluded" },
      { boxId: null, index: 1, keyIds: [], label: "fresh", receiveKeyId: key.keyId, startGen: null, state: "issued" },
    ]);
    // the chain was asked for the Box's history, newest first, and for nothing else
    expect(stale.reader.calls).toEqual([gone!, sealed!, genesis!].map((output) => `hex ${output.txid}`));
    await expectMirror(stale);
  }, 60_000);

  test("a reader that cannot answer: nothing is issued and nothing advances (CHAIN), and the ID comes once the chain answers again", async () => {
    const { w, chain } = await travelledWorld("receive-failure");
    const [genesis, sealed, gone] = chain.map((hex) => held(hex, 0));
    // a device that recorded none of the Box's moves (restored from the first backup), the Box imported where it is now: its walk reads the whole history
    const stale = world("receive-failure-stale");
    expect(await stale.service.restoreWallet(join(w.files, "first-backup.boxw"), PASSWORD)).toMatchObject({ unlocked: true });
    for (const output of [genesis!, sealed!]) stale.reader.hex.set(output.txid, output.txHex);
    onChain(stale.reader, gone!);
    stale.service.importBox({ parentTxHex: gone!.txHex, vout: 0 });
    await expectMirror(stale);
    const before = stale.store.records();
    const keys = stale.service.listKeys();
    const never = () => stale.service.prepareReceive({ label: "never" });
    // the node is down for the transaction in the middle of the Box's history
    stale.reader.hex.set(sealed!.txid, new Error("the node is down for maintenance"));
    const down = await refusal(never);
    expect(down?.code).toBe("CHAIN");
    expect(down?.message).toMatch(/^receive IDs are not issued while the history of Box [0-9a-f]{64} cannot be read from the chain \(the node is down for maintenance\)\. Nothing was issued\.$/);
    expect(stale.store.records()).toEqual(before);
    expect(stale.service.listKeys()).toEqual(keys);
    // a transaction the chain does not have
    stale.reader.hex.set(sealed!.txid, sealed!.txHex);
    stale.reader.hex.delete(genesis!.txid);
    const missing = await refusal(never);
    expect(missing?.code).toBe("CHAIN");
    expect(missing?.message).toMatch(/^receive IDs are not issued while the history of Box [0-9a-f]{64} cannot be read from the chain \(.*is not known to the chain\)\. Nothing was issued\.$/);
    expect(stale.store.records()).toEqual(before);
    // another transaction than the one asked for: the first transaction's id answered with the second's bytes. None of its owners counts
    stale.reader.hex.set(genesis!.txid, chain[1]!);
    const other = await refusal(never);
    expect(other?.code).toBe("CHAIN");
    expect(other?.message).toMatch(
      /^receive IDs are not issued while the history of Box [0-9a-f]{64} cannot be read from the chain \(the chain returned bytes that are not the transaction [0-9a-f]{64} \(the bytes hash to [0-9a-f]{64}, not to [0-9a-f]{64}\)\)\. Nothing was issued\.$/,
    );
    // bytes that are not a transaction at all
    stale.reader.hex.set(genesis!.txid, "not a transaction");
    const garbage = await refusal(never);
    expect(garbage?.code).toBe("CHAIN");
    expect(garbage?.message).toMatch(/cannot be read from the chain \(the chain returned bytes that are not a transaction for [0-9a-f]{64}\)\. Nothing was issued\.$/);
    expect(stale.store.records()).toEqual(before);
    expect(stale.service.listKeys()).toEqual(keys);
    expect(existsSync(join(stale.files, "never-a-key-backup.json"))).toBe(false);
    // the chain whole again: the next line is issued
    stale.reader.hex.set(genesis!.txid, chain[0]!);
    const key = await stale.service.prepareReceive({ label: "second" });
    expect(key.line).toBe(1);
    expect(key.keyId).toBe(keyIdOf(stale, 1, 0));
    expect(stale.store.records().nextLine).toBe(2);
  }, 60_000);

  test("a Box that has not moved since this device recorded its whole history costs one chain request: the walk stops where the record accounts for everything older", async () => {
    const { w, chain } = await travelledWorld("receive-rest");
    const [genesis, sealed, gone] = chain.map((hex) => held(hex, 0));
    w.reader.calls.length = 0;
    const key = await w.service.prepareReceive({ label: "second" });
    // the output the Box is at, and nothing older: this device recorded the Box from its genesis on, and the store checks the record
    expect(w.reader.calls).toEqual([`hex ${gone!.txid}`]);
    expect(key.line).toBe(1);
    expect(w.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "bound"], [1, "issued"]]);
    // the chain cannot answer for the transactions this device recorded, and is not asked to: the Box is still where the record says
    w.reader.hex.delete(genesis!.txid);
    w.reader.hex.set(sealed!.txid, new Error("the node is down for maintenance"));
    w.reader.calls.length = 0;
    const next = await w.service.prepareReceive({ label: "third" });
    expect(next.line).toBe(2);
    expect(w.reader.calls).toEqual([`hex ${gone!.txid}`]);
    await expectMirror(w);
  }, 60_000);

  test("a Box on a line the wallet has not issued yet: the receive key it arrived on is never issued, from the record where the record is whole, from the chain where it is not", async () => {
    // received on the receive key of line 1 (a line another copy of the wallet issued) and not moved before this device saw it
    const whole = world("receive-beyond-whole");
    await whole.service.setupWallet(PASSWORD, join(whole.files, "first-backup.boxw"));
    await whole.service.unlockWallet(PASSWORD);
    await whole.service.prepareReceive({ label: "first" });
    expect(whole.store.records().lines.map((line) => line.index)).toEqual([0]);
    const arrival = keyIdOf(whole, 1, 0);
    const wholeId = fixtureHash("boxsv-desktop-wallet-receive-beyond-whole-box");
    const wholeGenesis = await mint(wholeId, arrival);
    onChain(whole.reader, wholeGenesis);
    expect(whole.service.importBox({ parentTxHex: wholeGenesis.txHex, vout: 0 })).toMatchObject({ holder: "self", line: { kind: "held", line: 1, keyIndex: 0 } });
    const wholePlan = await whole.service.planAction({ boxId: wholeId, action: "seal", manifestHash: MANIFEST });
    await whole.service.signAction({ planId: wholePlan.planId });
    const wholeSealed = held((await whole.service.exportSigned(wholeId, exporter(whole.files, "seal"))).txHex, 0);
    onChain(whole.reader, wholeSealed);
    whole.service.applyConfirmedMove(wholeId);
    // one request: the output the Box is at. The key it arrived on signed the move this device recorded: it is in the record, and the wallet's own check excludes it
    whole.reader.calls.length = 0;
    const fromRecord = await whole.service.prepareReceive({ label: "second" });
    expect(whole.reader.calls).toEqual([`hex ${wholeSealed.txid}`]);
    expect(fromRecord.line).toBe(2);
    expect(whole.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "issued"], [1, "excluded"], [2, "issued"]]);
    await expectMirror(whole);

    // it sat on line 2 before the other copy sent it to line 1 (sealed there, then transferred): line 2's keys are in no record of this device
    const part = world("receive-beyond-part");
    await part.service.setupWallet(PASSWORD, join(part.files, "first-backup.boxw"));
    await part.service.unlockWallet(PASSWORD);
    await part.service.prepareReceive({ label: "first" });
    const partId = fixtureHash("boxsv-desktop-wallet-receive-beyond-part-box");
    const start = await mint(partId, keyIdOf(part, 2, 0));
    const seed = fromHex((await openWalletContainer(deviceBytes(part), PASSWORD)).boxSeed);
    const first = deriveBoxKey(seed, 2, 0);
    const second = deriveBoxKey(seed, 2, 1);
    seed.fill(0);
    const otherLedger = KeyLedger.open(temp("boxsv-desktop-wallet-receive-beyond-ledger-"));
    const funding = () => {
      const utxo = feeUtxo(20_000, feeN++);
    fixtureFees.add(`${utxo.source.id('hex')}:0`);
      return { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: utxo.input, key: utxo.key };
    };
    const sealedAway = await executeOwnerMove({
      request: { action: "seal", box: { txid: start.txid, vout: 0, satoshis: start.satoshis, scriptHex: start.scriptHex }, targetKeyId: keyIdOf(part, 2, 1), manifestHash: MANIFEST },
      template, policy: { network: 0 }, parent: Transaction.fromHex(start.txHex), funding: funding(), ledger: otherLedger, intentId: "intent-receive-beyond-seal-1", owner: first,
    });
    first.destroy();
    const sealedBox = held(sealedAway.receipt.txHex, 0);
    const sent = await executeOwnerMove({
      request: { action: "transfer", box: { txid: sealedBox.txid, vout: 0, satoshis: sealedBox.satoshis, scriptHex: sealedBox.scriptHex }, targetKeyId: keyIdOf(part, 1, 0) },
      template, policy: { network: 0 }, parent: Transaction.fromHex(sealedBox.txHex), funding: funding(), ledger: otherLedger, intentId: "intent-receive-beyond-transfer-1", owner: second,
    });
    second.destroy();
    const moved = held(sent.receipt.txHex, 0);
    for (const output of [start, sealedBox, moved]) onChain(part.reader, output);
    // located where it sits on line 1: this device can account for that key, and for nothing before it
    expect(part.service.importBox({ parentTxHex: moved.txHex, vout: 0 })).toMatchObject({ holder: "self", line: { kind: "held", line: 1, keyIndex: 0 } });
    const partPlan = await part.service.planAction({ boxId: partId, action: "open" });
    await part.service.signAction({ planId: partPlan.planId });
    const partSealed = held((await part.service.exportSigned(partId, exporter(part.files, "open"))).txHex, 0);
    onChain(part.reader, partSealed);
    part.service.applyConfirmedMove(partId);
    // the whole history is read, newest first: the receive key of line 2 is the chain's to tell
    part.reader.calls.length = 0;
    const fromChain = await part.service.prepareReceive({ label: "second" });
    expect(part.reader.calls).toEqual([partSealed, moved, sealedBox, start].map((output) => `hex ${output.txid}`));
    expect(fromChain.line).toBe(3);
    expect(part.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "issued"], [1, "excluded"], [2, "excluded"], [3, "issued"]]);
    await expectMirror(part);
  }, 60_000);

  test("the chain showing another Box at the outpoint the record names: refused, and nothing is issued", async () => {
    const { w, boxId, chain } = await travelledWorld("receive-other-box");
    const [genesis, sealed, gone] = chain.map((hex) => held(hex, 0));
    const before = w.store.records();
    const keys = w.service.listKeys();
    // the record made to name another Box, as a record that is wrong would: the outpoint is still the first Box's
    const record = recordView(w.service, boxId);
    record.boxId = fixtureHash("boxsv-desktop-wallet-receive-other-impostor");
    w.reader.calls.length = 0;
    const other = await refusal(() => w.service.prepareReceive({ label: "never" }));
    expect(other?.code).toBe("CHAIN");
    expect(other?.message).toMatch(
      /^receive IDs are not issued while the chain shows another Box than this device recorded for Box [0-9a-f]{64} at its outpoint \(the chain shows [0-9a-f]{64}\)\. Nothing was issued\.$/,
    );
    expect(w.reader.calls).toEqual([`hex ${gone!.txid}`]);
    expect(w.store.records()).toEqual(before);
    expect(w.service.listKeys()).toEqual(keys);
    // the record right again: the same chain answer issues the next line
    record.boxId = boxId;
    expect((await w.service.prepareReceive({ label: "again" })).line).toBe(1);
    await expectMirror(w);
  }, 60_000);
});

// ---- restore ---------------------------------------------------------------------------------------------

describe("wallet mode: restore on a new device from the backup file", () => {
  test("a new data directory restored from the backup shows the same address, lines, Box list, ledger and archived bytes; a spent key offers its bytes and never signs again", async () => {
    const w = world("restored");
    expect(w.service.walletStatus()).toMatchObject({ exists: false, unlocked: false });
    const status = await w.service.restoreWallet(journeyBackup, PASSWORD);
    const before = journey.service;
    expect(status).toMatchObject({ exists: true, unlocked: true, address: before.walletStatus().address });
    expect(w.store.records().lines).toEqual(journey.store.records().lines);
    expect(w.store.records().nextLine).toBe(journey.store.records().nextLine);
    // what the wallet carries is compared; the signed bytes of the history stay on their device (they are read again from the chain or the archive)
    const view = (box: BoxDto) => ({
      boxId: box.boxId, label: box.label, outpoint: box.outpoint, scriptHex: box.scriptHex, state: box.state, currentKeyId: box.currentKeyId,
      pending: box.pending && { action: box.pending.action, planDigest: box.pending.planDigest, keyId: box.pending.keyId, intentId: box.pending.intentId, txid: box.pending.txid, bytes: box.pending.bytes, feeSats: box.pending.feeSats, targetKeyId: box.pending.targetKeyId, successor: box.pending.successor, signedAt: box.pending.signedAt, exportedTo: box.pending.exportedTo, exportedAt: box.pending.exportedAt, broadcastAt: box.pending.broadcastAt, ledgerState: box.pending.ledgerState },
      history: box.history.map(({ signedHex: _signed, ...entry }) => entry), importedAt: box.importedAt, updatedAt: box.updatedAt,
    });
    expect(w.service.listBoxes().map(view)).toEqual(before.listBoxes().map(view));
    expect(deviceLedger(w)).toEqual(deviceLedger(journey));
    expect(deviceArchive(w)).toEqual(deviceArchive(journey));
    expect(w.service.archivedBytes(J.boxId)!.txHex).toBe(exportedSecond);
    // the keys of the wallet are listed as derived, covered by the wallet backup
    expect(w.service.listKeys()).toMatchObject([{ keyId: receive!.keyId, origin: "derived", line: 0, keyIndex: 0, backupVerified: true, backup: null, backupNote: "covered by the wallet backup", ledgerState: "released" }]);
    // a Box with a spent key and archived bytes: the bytes are offered, and the spent key never signs again
    expect(w.service.archivedBytes(J.boxId)).toMatchObject({ txid: journey.service.boxDetail(J.boxId).pending!.txid, txHex: exportedSecond, ledgerState: "released" });
    const notAgain = await refusal(() => w.service.planAction({ boxId: J.boxId, action: "open" }));
    expect(notAgain?.code).toBe("PENDING");
    expect((await refusal(() => w.service.signAction({ planId: "none" })))?.code).toBe("PLAN");
    expect(deviceLedger(w)).toEqual(deviceLedger(journey));
    // applied on the owner's word, as on the first device: still not located here, so nothing is planned for it
    const moved = w.service.applyConfirmedMove(J.boxId) as WalletBoxDto;
    expect(moved).toMatchObject({ holder: "external", backupVerified: false, currentKeyId: keyIdOf(w, 0, 2), pending: null });
    expect(moved.line).toBeNull();
    expect(w.service.lineBinding(J.boxId)).toBeNull();
    const notLocated = await refusal(() => w.service.planAction({ boxId: J.boxId, action: "reseal", manifestHash: MANIFEST }));
    expect(notLocated?.code).toBe("HOLDER");
    expect(notLocated?.message).toMatch(/is locked — this wallet cannot sign for it: it was not located on one of this wallet's key lines on this device/);
    // located again where it is now (imported at its outpoint): the same line, two keys on, and the next key is free to sign
    const second = held(exportedSecond, 0);
    onChain(w.reader, second);
    const located = w.service.importBox({ parentTxHex: second.txHex, vout: 0 }) as WalletBoxDto;
    expect(located.line).toMatchObject({ kind: "held", line: 0, keyIndex: 2, startGen: "0" });
    const plan = await w.service.planAction({ boxId: J.boxId, action: "reseal", manifestHash: MANIFEST });
    expect(plan).toMatchObject({ targetKeyId: keyIdOf(w, 0, 3), canSign: true, blockers: [] });
    expect(deviceLedger(w)).toEqual(deviceLedger(journey));
    // the two keys that already signed are spent for good: nothing plans with them, and no third record appears before a signature
    expect(deviceLedger(w).map((record) => record.state)).toEqual(["released", "released"]);
    await expectMirror(w);
  });

  test("a line this wallet excluded is not a receive key: a device restored from the backup does not list its key", async () => {
    const w = world("restore-excluded");
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    // a Box that sits on the receive key of line 0: when the counter reaches line 0 it is excluded, that key being in a Box history
    const onLineZero = await mint(fixtureHash("boxsv-desktop-wallet-restore-excluded-box"), keyIdOf(w, 0, 0));
    onChain(w.reader, onLineZero);
    w.service.importBox({ parentTxHex: onLineZero.txHex, vout: 0 });
    const issued = await w.service.prepareReceive({ label: "first" });
    expect(issued.line).toBe(1);
    expect(w.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "excluded"], [1, "issued"]]);
    expect(w.service.listKeys().map((key) => key.keyId)).toEqual([issued.keyId]);
    const backup = join(w.files, "excluded-backup.boxw");
    await w.service.backupWallet(backup);
    const restored = world("restore-excluded-new");
    expect(await restored.service.restoreWallet(backup, PASSWORD)).toMatchObject({ unlocked: true });
    // the line map is the wallet's, the excluded line in it; the key of that line was never issued, so it is listed nowhere
    expect(restored.store.records().lines.map((line) => [line.index, line.state])).toEqual([[0, "excluded"], [1, "issued"]]);
    expect(restored.service.listKeys().map((key) => key.keyId)).toEqual([keyIdOf(restored, 1, 0)]);
    expect(restored.service.listKeys().some((key) => key.keyId === keyIdOf(restored, 0, 0))).toBe(false);
  }, 60_000);

  test("a backup is restored onto a data directory that holds no wallet and no records; a wrong password restores nothing", async () => {
    const used = world("restore-used");
    await used.service.setupWallet(PASSWORD, join(used.files, "first-backup.boxw"));
    const hasWallet = await refusal(() => used.service.restoreWallet(journeyBackup, PASSWORD));
    expect(hasWallet?.code).toBe("WALLET");
    const withRecords = worlds.find((one) => one.name === "gate")!;
    const notEmpty = await refusal(() => withRecords.service.restoreWallet(journeyBackup, PASSWORD));
    expect(notEmpty?.code).toBe("STATE");
    expect(notEmpty?.message).toMatch(/already holds 1 Box record\(s\) and 1 ledger record\(s\)/);
    // the refusal changed nothing on that device: its wallet and its Box list are as they were
    expect(withRecords.service.listBoxes()).toHaveLength(1);
    expect(withRecords.service.walletStatus().exists).toBe(true);
    expect(deviceLedger(withRecords)).toHaveLength(1);
    const plain = world("restore-plain");
    const wrong = await refusal(() => plain.service.restoreWallet(journeyBackup, WRONG));
    expect(wrong?.code).toBe("WALLET");
    expect(plain.service.walletStatus()).toMatchObject({ exists: false, unlocked: false });
    expect(readdirSync(join(plain.dataDir, "keys"))).toEqual([]);
    expect(existsSync(join(plain.dataDir, "registry.json"))).toBe(false);
  });
});

// ---- unlock: the device and the wallet agree --------------------------------------------------------------

describe("wallet mode: unlock brings the device and the wallet to agree", () => {
  const X = fixtureHash("boxsv-desktop-wallet-adopted-key");
  const burned: LedgerRecord = { version: 1, keyId: X, intentId: "intent-left-by-a-crash", state: "quarantined", reason: "reservation without archived bytes: key burned, never used again", created: "2026-12-09T12:00:00.000Z", updated: "2026-12-09T12:00:01.000Z" };

  test("a ledger record the device holds and the wallet lacks is adopted at unlock and sealed into the wallet", async () => {
    const w = world("adopt");
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    w.service.lockWallet();
    // what a crash between a ledger write and the wallet's rewrite leaves: a record on the device only
    writeFileSync(join(keysDir(w), `${X}.json`), JSON.stringify(burned) + "\n");
    expect(w.store.status().unlocked).toBe(false);
    const status = await w.service.unlockWallet(PASSWORD);
    expect(status.unlocked).toBe(true);
    expect(w.store.records().ledger).toEqual([burned]);
    expect(JSON.parse(readFileSync(join(keysDir(w), `${X}.json`), "utf8"))).toEqual(burned);
    expect(deviceRegistry(w)).toEqual([]);
  });

  test("a ledger record the wallet holds and the device lacks is written back to the device", async () => {
    const w = worlds.find((one) => one.name === "adopt")!;
    w.service.lockWallet();
    unlinkSync(join(keysDir(w), `${X}.json`));
    expect(deviceLedger(w)).toEqual([]);
    await w.service.unlockWallet(PASSWORD);
    expect(deviceLedger(w)).toEqual([burned]);
    await expectMirror(w);
  });

  test("no public record and a ledger that is not empty: provenance unknown, refused, and the wallet stays locked", async () => {
    const w = world("unknown");
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    writeFileSync(join(keysDir(w), `${X}.json`), JSON.stringify(burned) + "\n");
    w.service.close();
    worlds.splice(worlds.indexOf(w), 1);
    // the public record is gone when the service is next opened: nothing then says how old the wallet file is against this ledger
    unlinkSync(join(w.dataDir, "wallet-store.json"));
    const store = openStore(w.dataDir);
    const again: World = { ...w, store, service: open("unknown-again", w.dataDir, store, undefined) };
    worlds.push(again);
    expect(again.service.walletStatus()).toMatchObject({ exists: true, unlocked: false, publicRecordExists: false });
    const refused = await refusal(() => again.service.unlockWallet(PASSWORD));
    expect(refused?.code).toBe("STATE");
    expect(refused?.message).toMatch(/provenance unknown: this computer holds 1 key ledger record but no public record/);
    expect(again.service.walletStatus().unlocked).toBe(false);
    expect(JSON.parse(readFileSync(join(keysDir(w), `${X}.json`), "utf8"))).toEqual(burned);
    expect(existsSync(join(w.dataDir, "wallet.boxw"))).toBe(true);
    expect(existsSync(join(w.dataDir, "wallet-store.json"))).toBe(false);
  });

  test("no public record and an empty ledger: nothing is unknown, and the wallet opens", async () => {
    const w = world("no-record");
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    w.service.close();
    worlds.splice(worlds.indexOf(w), 1);
    unlinkSync(join(w.dataDir, "wallet-store.json"));
    const store = openStore(w.dataDir);
    const service = open("no-record-again", w.dataDir, store, undefined);
    const again: World = { ...w, store, service };
    worlds.push(again);
    expect(service.walletStatus()).toMatchObject({ exists: true, publicRecordExists: false });
    expect((await service.unlockWallet(PASSWORD)).unlocked).toBe(true);
  });

  test("the store's idle lock is followed: after it no call that needs the seed is done (WALLET_LOCKED), and the audit trail says so", async () => {
    const w = world("idle", () => 40);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    expect(w.service.walletStatus().unlocked).toBe(true);
    await Bun.sleep(500);
    expect(w.service.walletStatus()).toMatchObject({ exists: true, unlocked: false, address: null });
    const refused = await refusal(() => w.service.importBox({ parentTxHex: "00", vout: 0 }));
    expect(refused?.code).toBe("WALLET_LOCKED");
    expect(w.reader.calls).toEqual([]);
    const events = readFileSync(join(w.dataDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; cause?: string });
    expect(events.at(-1)).toMatchObject({ event: "wallet.locked", cause: "idle" });
    // the owner's own lock is told apart from the idle one
    await w.service.unlockWallet(PASSWORD);
    w.service.lockWallet();
    const again = readFileSync(join(w.dataDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; cause?: string });
    expect(again.at(-1)).toMatchObject({ event: "wallet.locked", cause: "owner" });
  });
});

// ---- a mirror that fails -----------------------------------------------------------------------------------

describe("wallet mode: a mirror that fails for another reason than RECORD_BEHIND", () => {
  /** A world with a wallet, one Box held on its line, and one signed and exported move (so that the ledger holds a record and archived bytes). */
  async function signedWorld(name: string): Promise<{ w: World; boxId: string; issued: { keyId: string; line: number } }> {
    const w = world(name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    const issued = await w.service.prepareReceive({ label: name });
    const boxId = fixtureHash(`boxsv-desktop-wallet-${name}-box`);
    const outpoint = await mint(boxId, issued.keyId);
    onChain(w.reader, outpoint);
    w.service.importBox({ parentTxHex: outpoint.txHex, vout: 0 });
    const plan = await w.service.planAction({ boxId, action: "seal", manifestHash: MANIFEST });
    await w.service.signAction({ planId: plan.planId });
    await w.service.exportSigned(boxId, exporter(w.files, "seal"));
    await expectMirror(w);
    expect(w.service.walletStatus()).toMatchObject({ mirrorBehind: false, mirrorMessage: null });
    return { w, boxId, issued };
  }

  /** What every call that can throw says while the device is ahead of the wallet. */
  async function expectDeviceAhead(w: World, boxId: string, cause: RegExp): Promise<void> {
    const late = join(w.files, "late-backup.boxw");
    const refused = await refusal(() => w.service.backupWallet(late));
    expect(refused?.code).toBe("WALLET");
    expect(refused?.message).toMatch(new RegExp(`The wallet could not be updated after a change on this device: .*(${cause.source}).*This device is ahead of the wallet\\..*`));
    expect(existsSync(late)).toBe(false);
    // nothing is exported, nothing is applied on the owner's word, and nothing is imported
    expect((await refusal(() => w.service.exportSigned(boxId, exporter(w.files, "again"))))?.code).toBe("WALLET");
    expect((await refusal(() => w.service.applyConfirmedMove(boxId)))?.code).toBe("WALLET");
    expect((await refusal(() => w.service.importBox({ parentTxHex: "00", vout: 0 })))?.code).toBe("WALLET");
    // what only reads still answers
    expect(w.service.listBoxes()).toHaveLength(1);
    expect(w.service.walletStatus().unlocked).toBe(true);
    // the status says the device is ahead, and why, in the sentence the calls above refused with
    expect(w.service.walletStatus()).toMatchObject({ mirrorBehind: true, mirrorMessage: expect.stringMatching(/This device is ahead of the wallet\./) });
    expect(w.service.walletStatus().mirrorMessage).toMatch(cause);
    // while the cause is there the wallet does not unlock: it would be a wallet known to be behind its device
    w.service.lockWallet();
    const noUnlock = await refusal(() => w.service.unlockWallet(PASSWORD));
    expect(noUnlock?.code).toBe("WALLET");
    expect(w.service.walletStatus().unlocked).toBe(false);
    expect(w.service.listBoxes()).toHaveLength(1);
  }

  test("archived bytes that are not the ones the ledger archived: the device is ahead; with the bytes back, the unlock adopts the change and the backup goes through", async () => {
    const { w, boxId } = await signedWorld("mirror-bytes");
    const record = deviceLedger(w)[0]!;
    const bytesPath = join(keysDir(w), record.bytes!.file);
    const good = new Uint8Array(readFileSync(bytesPath));
    const damaged = new Uint8Array(good);
    damaged[damaged.length - 1] ^= 0xff;
    writeFileSync(bytesPath, damaged);
    // a synchronous change completes on the device; its mirror cannot be made
    w.service.setBoxLabel(boxId, "renamed");
    expect(w.service.boxDetail(boxId).label).toBe("renamed");
    // the status says so at once: nothing is waited for
    expect(w.service.walletStatus()).toMatchObject({ mirrorBehind: true, mirrorMessage: expect.stringMatching(/do not match the ledger.*This device is ahead of the wallet\./) });
    await expectDeviceAhead(w, boxId, /do not match the ledger/);
    // the cause gone: the next unlock adopts what the device holds, and the wallet is as the device is
    writeFileSync(bytesPath, good);
    const status = await w.service.unlockWallet(PASSWORD);
    expect(status).toMatchObject({ unlocked: true, mirrorBehind: false, mirrorMessage: null });
    const payload = await expectMirror(w);
    expect(payload.registry[0]!.label).toBe("renamed");
    const saved = await w.service.backupWallet(join(w.files, "late-backup.boxw"));
    expect(saved.changesBehind).toBe(0);
    // and the Box can be moved on: the record follows its line
    const sealed = held(good ? toHex(good) : "", 0);
    onChain(w.reader, sealed);
    expect(w.service.applyConfirmedMove(boxId)).toMatchObject({ holder: "self" });
    await expectMirror(w);
  });

  test("a ledger record that cannot be read: the device is ahead, and it stays ahead until the app is started again with the record whole", async () => {
    const { w, boxId, issued } = await signedWorld("mirror-record");
    const recordPath = join(keysDir(w), `${issued.keyId}.json`);
    const good = readFileSync(recordPath, "utf8");
    writeFileSync(recordPath, "{not json");
    w.service.setBoxLabel(boxId, "renamed");
    expect(w.service.boxDetail(boxId).label).toBe("renamed");
    expect(w.service.walletStatus()).toMatchObject({ mirrorBehind: true, mirrorMessage: expect.stringMatching(/cannot be read.*This device is ahead of the wallet\./) });
    await expectDeviceAhead(w, boxId, /cannot be read/);
    // the record whole again: this process's ledger keeps refusing a key whose record it could not read (a key it cannot account for is never used again), so the wallet still does not unlock here
    writeFileSync(recordPath, good);
    const still = await refusal(() => w.service.unlockWallet(PASSWORD));
    expect(still?.code).toBe("WALLET");
    expect(still?.message).toMatch(/cannot be read from this device's ledger \(.*record of [0-9a-f]{64} is unreadable\)/);
    expect(w.service.walletStatus().unlocked).toBe(false);
    // the app started again: the ledger reads the whole record, the unlock adopts the change, and the backup goes through
    w.service.close();
    const store = openStore(w.dataDir);
    const again: World = { ...w, store, service: open("mirror-record-again", w.dataDir, store, w.reader) };
    worlds.splice(worlds.indexOf(w), 1, again);
    expect((await again.service.unlockWallet(PASSWORD)).unlocked).toBe(true);
    const payload = await expectMirror(again);
    expect(payload.registry[0]!.label).toBe("renamed");
    const saved = await again.service.backupWallet(join(again.files, "late-backup.boxw"));
    expect(saved.changesBehind).toBe(0);
    expect(again.service.listBoxes()).toHaveLength(1);
    // the mirror that succeeded cleared it
    expect(again.service.walletStatus()).toMatchObject({ mirrorBehind: false, mirrorMessage: null });
  });

  test("the wallet status says the device is ahead from the moment a mirror fails, and stops saying it when a later mirror succeeds", async () => {
    const { w, boxId } = await signedWorld("mirror-behind");
    const record = deviceLedger(w)[0]!;
    const bytesPath = join(keysDir(w), record.bytes!.file);
    const good = new Uint8Array(readFileSync(bytesPath));
    const damaged = new Uint8Array(good);
    damaged[damaged.length - 1] ^= 0xff;
    writeFileSync(bytesPath, damaged);
    // level until the change that cannot be mirrored
    expect(w.service.walletStatus()).toMatchObject({ mirrorBehind: false, mirrorMessage: null });
    w.service.setBoxLabel(boxId, "first");
    // seen at once, before anything waited for a mirror; it is the sentence the next call refuses with
    const status = w.service.walletStatus();
    const sentence = status.mirrorMessage ?? "";
    expect(status).toMatchObject({ unlocked: true, mirrorBehind: true });
    expect(sentence).toMatch(/do not match the ledger.*This device is ahead of the wallet\./);
    const next = await refusal(() => w.service.backupWallet(join(w.files, "late-backup.boxw")));
    expect(next?.code).toBe("WALLET");
    expect(next?.message).toBe(sentence);
    // the cause gone and the mirror made (the unlock tries again): cleared
    writeFileSync(bytesPath, good);
    w.service.lockWallet();
    expect(await w.service.unlockWallet(PASSWORD)).toMatchObject({ unlocked: true, mirrorBehind: false, mirrorMessage: null });
    const payload = await expectMirror(w);
    expect(payload.registry[0]!.label).toBe("first");
  });
});

// ---- Box records are a union -------------------------------------------------------------------------------

describe("wallet mode: Box records are a union: a device that lost its registry file never clears the wallet's", () => {
  /** A world with a wallet, one Box held on its line, and one signed and exported move waiting (a pending move, with its ledger record and archived bytes). */
  async function pendingWorld(name: string): Promise<{ w: World; boxId: string }> {
    const w = world(name);
    await w.service.setupWallet(PASSWORD, join(w.files, "first-backup.boxw"));
    await w.service.unlockWallet(PASSWORD);
    const issued = await w.service.prepareReceive({ label: name });
    const boxId = fixtureHash(`boxsv-desktop-wallet-${name}-box`);
    const genesis = await mint(boxId, issued.keyId);
    onChain(w.reader, genesis);
    w.service.importBox({ parentTxHex: genesis.txHex, vout: 0 });
    const plan = await w.service.planAction({ boxId, action: "seal", manifestHash: MANIFEST });
    await w.service.signAction({ planId: plan.planId });
    await w.service.exportSigned(boxId, exporter(w.files, "seal"));
    await expectMirror(w);
    return { w, boxId };
  }

  /** The app started again on the same data directory. `leaveBehind` runs after the service closed: what the crash, or the damage, left. */
  function restarted(w: World, name: string, leaveBehind: () => void): World {
    w.service.close();
    leaveBehind();
    const store = openStore(w.dataDir);
    const again: World = { ...w, store, service: open(name, w.dataDir, store, w.reader) };
    worlds.splice(worlds.indexOf(w), 1, again);
    return again;
  }

  /**
   * The Box list without what depends on the Box being located on this device, and without the signed bytes of
   * the history (they stay on the device that signed): the line, the holder and the backup mark. A Box that
   * comes back from the wallet was not located here, so it has none until it is imported again.
   */
  const carried = (boxes: BoxDto[]): unknown[] => JSON.parse(JSON.stringify(boxes, (key, value) => (["line", "holder", "backupVerified", "signedHex"].includes(key) ? undefined : value)));

  test("registry.json deleted or damaged: unlock writes the Box list, the pending move and the keys back from the wallet, and the wallet still holds them", async () => {
    const { w, boxId } = await pendingWorld("registry-gone");
    const listed = w.service.listBoxes();
    const pending = w.service.boxDetail(boxId).pending;
    const keys = w.service.listKeys();
    expect(listed).toHaveLength(1);
    expect(pending).toMatchObject({ action: "seal", exportedTo: expect.any(String) });
    // the registry file is gone: when the app starts again this device holds no Box record at all
    let again = restarted(w, "registry-gone-again", () => unlinkSync(join(w.dataDir, "registry.json")));
    expect(again.service.listBoxes()).toEqual([]);
    expect((await again.service.unlockWallet(PASSWORD)).unlocked).toBe(true);
    // back from the wallet: the Box with its pending move and the export, and the wallet's keys. The Box is not located on this device, as after a restore
    expect(carried(again.service.listBoxes())).toEqual(carried(listed));
    expect(again.service.listBoxes()[0]).toMatchObject({ holder: "external", backupVerified: false, line: null });
    expect(again.service.boxDetail(boxId).pending).toEqual(pending);
    expect(again.service.listKeys().map((key) => key.keyId)).toEqual(keys.map((key) => key.keyId));
    // the wallet was not cleared: it still holds the record, and it is what the device now holds
    const payload = await openWalletContainer(deviceBytes(again), PASSWORD);
    expect(payload.registry).toHaveLength(1);
    expect(payload.registry[0]!.pending).toMatchObject({ action: "seal" });
    expect(payload.registry).toEqual(deviceRegistry(again));
    await expectMirror(again);
    const events = readFileSync(join(again.dataDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; boxes?: string });
    expect(events.some((entry) => entry.event === "wallet.boxes-adopted" && entry.boxes === boxId)).toBe(true);
    // the Box moves on from the record that came back: the move is applied on the owner's word, and the record's history is written
    const record = deviceLedger(again)[0]!;
    const sealed = held(toHex(new Uint8Array(readFileSync(join(keysDir(again), record.bytes!.file)))), 0);
    onChain(again.reader, sealed);
    expect(again.service.applyConfirmedMove(boxId)).toMatchObject({ pending: null });
    expect(again.service.boxDetail(boxId).history).toHaveLength(1);
    await expectMirror(again);
    // the same with a registry file that is damaged, which is read as no record at all
    const later = again;
    const listedLater = later.service.listBoxes();
    const keysLater = later.service.listKeys();
    again = restarted(later, "registry-damaged-again", () => writeFileSync(join(later.dataDir, "registry.json"), "{not json"));
    expect(again.service.listBoxes()).toEqual([]);
    expect((await again.service.unlockWallet(PASSWORD)).unlocked).toBe(true);
    expect(carried(again.service.listBoxes())).toEqual(carried(listedLater));
    expect((again.service.listBoxes()[0]! as WalletBoxDto).line).toBeNull();
    expect(again.service.listBoxes()[0]!.history).toHaveLength(1);
    expect(again.service.listKeys().map((key) => key.keyId)).toEqual(keysLater.map((key) => key.keyId));
    await expectMirror(again);
  }, 60_000);

  test("a Box record that is newer on this device (a crash between the registry write and the mirror) stays the device's, and the wallet takes it", async () => {
    const { w, boxId } = await pendingWorld("registry-newer");
    // a copy of the device as it holds the pending move: the wallet holds the same
    const before = temp("boxsv-desktop-wallet-registry-newer-before-");
    copyTree(w.dataDir, before);
    // the move is applied on the owner's word: the device's record and the wallet's record move on together
    const record = deviceLedger(w)[0]!;
    const sealed = held(toHex(new Uint8Array(readFileSync(join(keysDir(w), record.bytes!.file)))), 0);
    onChain(w.reader, sealed);
    expect(w.service.applyConfirmedMove(boxId)).toMatchObject({ pending: null });
    await expectMirror(w);
    const newer = readFileSync(join(w.dataDir, "registry.json"), "utf8");
    // the crash put in place: the device as it was, wallet file and all, with the newer registry file its write had already made
    const again = restarted(w, "registry-newer-again", () => {
      rmSync(w.dataDir, { recursive: true, force: true });
      copyTree(before, w.dataDir);
      writeFileSync(join(w.dataDir, "registry.json"), newer);
    });
    expect(again.service.listBoxes()[0]!.pending).toBeNull();
    expect((await openWalletContainer(deviceBytes(again), PASSWORD)).registry[0]!.pending).not.toBeNull();
    // unlock: the device's record is the newer one. It is not replaced by the wallet's older one; the wallet takes it
    expect((await again.service.unlockWallet(PASSWORD)).unlocked).toBe(true);
    expect(again.service.boxDetail(boxId).pending).toBeNull();
    expect(again.store.records().registry).toHaveLength(1);
    expect(again.store.records().registry[0]!.pending).toBeNull();
    const payload = await expectMirror(again);
    expect(payload.registry).toHaveLength(1);
    expect(payload.registry[0]!.pending).toBeNull();
  }, 60_000);
});
