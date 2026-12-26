import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockingScript, Transaction } from "@bsv/sdk";
import { backupText, createBackup, parseBackup, parsePlainShare, restoreFromText } from "../../src/boxsv/core/backup";
import { toHex, zero } from "../../src/boxsv/core/bytes";
import { executeGenesis } from "../../src/boxsv/core/build";
import { LedgerCrash } from "../../src/boxsv/core/ledger";
import type { WalletPolicy } from "../../src/boxsv/core/plan";
import { feeUtxo, verifyInVm } from "../../src/boxsv/core/test-support/chain";
import { FIXTURE_BOX_ID, artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { BoxsvRefused, BoxsvService, type FeeInputRequest, type PlanRequest, type ServiceOptions } from "../src/main/service";
import { workerThreadsFreshContext, type FreshContext } from "../src/main/fresh-context";

// G2 slice 4: the desktop service under plain Bun (no electron import anywhere in the tested code).
//
// The Box under test is a real fixture Box: a deposit built by the core (executeGenesis) with a
// disposable deterministic key, imported from its genesis transaction the way an owner would import
// one from an explorer export. Every directory is temporary; nothing here touches a vault or a real
// userData directory; no key in this file is ever funded.

const ARTIFACT = artifactText();
const template = loadPinnedTemplate();
const policy: WalletPolicy = { network: 0 };
const QUOTE = { rateSats: "1", rateBytes: "200", maxFeeSats: "2000" };
const V = 1000n;
const MANIFEST = fixtureHash("boxsv42-g2-slice4-manifest-1");
const SELLER = fixtureHash("boxsv42-g2-slice4-seller").slice(0, 40);

/** Disposable deterministic test keys. NEVER FUND. */
const owner0 = testKey("desktop-owner-0");
const buyer = testKey("desktop-buyer");
const SOURCE_PASSWORD = "the-source-password-1";
const NEW_PASSWORD = "the-new-password-2";
const RECEIVE_PASSWORD = "the-receive-password-3";
const SEALED_PASSWORD = "the-sealed-password-4";
const CLAIM_PASSWORD = "the-claim-password-5";
const AFTER_PASSWORD = "the-after-password-6";

const WORKER = new URL("../src/main/fresh-context-worker.ts", import.meta.url);
import {ScriptedReader} from '../../src/boxsv/core/test-support/scripted-reader';
const fixtureFees = new Set<string>();
const chainReader = Object.assign(new ScriptedReader(),{async outpointSpendStatus(txid:string,vout:number){return fixtureFees.has(`${txid}:${vout}`)?'unspent' as const:'unknown' as const;}});
const freshContext: FreshContext = workerThreadsFreshContext(WORKER, { timeoutMs: 60_000 });

let dataDir = "";
let files = "";
let service: BoxsvService;
let genesisHex = "";
let genesisTxid = "";

/** The fee input of a move: a never-funded P2PKH output of a disposable test key, with the quote. */
function feeInput(n: number): FeeInputRequest {
  const utxo = feeUtxo(20_000, n);
  fixtureFees.add(`${utxo.source.id('hex')}:0`);
  return { fundingTxHex: utxo.source.toHex(), outputIndex: 0, wif: utxo.key.toWif(), ...QUOTE };
}
function feeParent(n: number): string {
  return feeUtxo(20_000, n).source.toHex();
}

function open(over: Partial<ServiceOptions> = {}): BoxsvService {
  return BoxsvService.open({ dataDir, artifactText: ARTIFACT, freshContext, chainReader, ...over });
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

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...allFiles(path));
    else out.push(path);
  }
  return out;
}

/** A writer that puts the export in the test's file area and returns the path (what a save dialog does). */
function exporter(name: string) {
  return (bytes: Uint8Array, fileName: string): string => {
    const path = join(files, `${name}-${fileName}`);
    writeFileSync(path, bytes);
    return path;
  };
}

const key = (label: string) => service.listKeys().find((k) => k.label === label)!;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "boxsv-desktop-data-"));
  files = mkdtempSync(join(tmpdir(), "boxsv-desktop-files-"));
  // the fixture Box: a deposit of 1000 sats to the first owner's key, built by the core
  const funding = feeUtxo(20_000, 900);
  const receipt = await executeGenesis({ request: { action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: owner0.keyId, satoshis: V }, template, policy, parent: null, funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key } });
  genesisHex = receipt.txHex;
  fixtureFees.add(`${receipt.txid}:0`);
  genesisTxid = receipt.txid;
  // the backup the owner already holds for that key (made before this wallet saw the Box)
  writeFileSync(join(files, "source-backup.json"), backupText(createBackup(owner0, SOURCE_PASSWORD)));
  service = open();
});

afterAll(() => {
  service?.close();
  owner0.destroy();
  buyer.destroy();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(files, { recursive: true, force: true });
});

const boxId = () => service.listBoxes()[0]!.boxId;

describe("import: the official-Box check against the pinned template", () => {
  test("a fixture Box is imported from its genesis transaction: parsed state, official, PACKED, no backup yet", () => {
    const box = service.importBox({ parentTxHex: genesisHex, vout: 0, label: "fixture 1" });
    expect(box.boxId).toBe(FIXTURE_BOX_ID);
    expect(box.label).toBe("fixture 1");
    expect(box.official).toBe(true);
    expect(box.outpoint).toEqual({ txid: genesisTxid, vout: 0, satoshis: "1000" });
    expect(box.state).toMatchObject({ owner: owner0.keyId, phase: "PACKED", phaseCode: 0, sealNo: "0", gen: "0", price: "0" });
    expect(box.issuerId).toBe(template.identity.issuerId);
    expect(box.collectionId).toBe(template.identity.collectionId);
    expect(box.network).toBe(0);
    expect(box.backupVerified).toBe(false);
    expect(box.currentKeyId).toBe(owner0.keyId);
    expect(box.holder).toBe("external");
    expect(box.pending).toBeNull();
    expect(service.listBoxes()).toHaveLength(1);
  });

  test("a tampered script is not official and is refused; a foreign script is not a QPS2 Box", () => {
    const parent = Transaction.fromHex(genesisHex);
    const script = Uint8Array.from(parent.outputs[0]!.lockingScript.toBinary());
    const tampered = new Uint8Array(script);
    tampered[1000]! ^= 0x01;
    parent.outputs[0]!.lockingScript = LockingScript.fromBinary(Array.from(tampered));
    let tamperedError: unknown;
    try { service.importBox({ parentTxHex: parent.toHex(), vout: 0 }); } catch (error) { tamperedError = error; }
    expect(tamperedError).toBeInstanceOf(BoxsvRefused);
    expect((tamperedError as BoxsvRefused).code).toBe("UNOFFICIAL");
    expect((tamperedError as BoxsvRefused).message).toMatch(/masked template hash/);
    const foreign = new Transaction(0x02000000, [], [], 0);
    foreign.addOutput({ satoshis: 1000, lockingScript: LockingScript.fromBinary([0x6a, 0x04, 1, 2, 3, 4]), change: false });
    let foreignError: unknown;
    try { service.importBox({ parentTxHex: foreign.toHex(), vout: 0 }); } catch (error) { foreignError = error; }
    expect((foreignError as BoxsvRefused).code).toBe("SCRIPT");
    expect(service.listBoxes()).toHaveLength(1);
  });

  test("re-importing the same Box at its outpoint is a re-sync, not a duplicate", () => {
    const again = service.importBox({ parentTxHex: genesisHex, vout: 0 });
    expect(again.boxId).toBe(FIXTURE_BOX_ID);
    expect(service.listBoxes()).toHaveLength(1);
  });
});

describe("plan: a human-readable plan with the fee quote, no signing", () => {
  test("seal is planned against a verified receive key; the quote is in bytes and sats; the ledger is untouched", async () => {
    const receive = await service.prepareReceive({ variant: "password", password: RECEIVE_PASSWORD, backupPath: join(files, "receive-1.json"), label: "next key" });
    expect(receive.backupVerified).toBe(true);
    expect(receive.ledgerState).toBeNull();
    const plan = await service.planAction({ boxId: boxId(), action: "seal", targetKeyId: receive.keyId, manifestHash: MANIFEST, fee: feeInput(901) });
    expect(plan.method).toBe("move");
    expect(plan.quote.budgetBytes).toBeGreaterThan(90_000);
    expect(BigInt(plan.quote.feeSats)).toBeGreaterThan(0n);
    expect(BigInt(plan.quote.feeSats)).toBeLessThanOrEqual(BigInt(QUOTE.maxFeeSats));
    expect(plan.spent.phase).toBe("PACKED");
    expect(plan.successor).toMatchObject({ phase: "SEALED", sealNo: "1", gen: "1", owner: receive.keyId });
    expect(plan.targetIsOurs).toBe(true);
    expect(plan.human.join("\n")).toMatch(/Miner fee \d+ sats/);
    expect(plan.human.join("\n")).toContain('only when you allow it in Settings and press Send now');
    // no verified backup of the CURRENT key yet: the plan is shown, signing is blocked
    expect(plan.canSign).toBe(false);
    expect(plan.blockers.join("\n")).toMatch(/no verified backup/);
    expect(service.ledgerStatus().entries).toHaveLength(0);
  });

  test("sign is REFUSED without a verified backup; nothing is reserved, the secret is never opened", async () => {
    const plan = await service.planAction({ boxId: boxId(), action: "seal", targetKeyId: key("next key").keyId, manifestHash: MANIFEST, fee: feeInput(902) });
    expect(plan.canSign).toBe(false);
    const error = await refusal(() => service.signAction({ planId: plan.planId, fee: feeInput(902), password: "anything" }));
    expect(error?.code).toBe("NO_BACKUP");
    expect(service.ledgerStatus().entries).toHaveLength(0);
    expect(service.boxDetail(boxId()).pending).toBeNull();
  });
});

describe("backup: one flow, restore proof in a fresh context, verified only on success", () => {
  test("backupBox recovers the current key from the owner's existing backup, writes a new one, proves it, marks the Box verified", async () => {
    const backupPath = join(files, "owner0-new-backup.json");
    const box = await service.backupBox({
      boxId: boxId(), source: { backupPath: join(files, "source-backup.json"), password: SOURCE_PASSWORD },
      variant: "password", password: NEW_PASSWORD, backupPath,
    });
    expect(box.backupVerified).toBe(true);
    expect(box.currentKeyId).toBe(owner0.keyId);
    const record = key("key of fixture 1");
    expect(service.listBoxes()[0]!.holder).toBe("self");
    expect(record.keyId).toBe(owner0.keyId);
    expect(record.backupVerified).toBe(true);
    expect(record.backup).toMatchObject({ variant: "password", mode: "password", shareKind: null, backupFile: backupPath, shareFiles: [] });
    expect(record.backup!.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // the file on disk is a password backup of the right key and holds no secret in the clear
    const file = parseBackup(readFileSync(backupPath, "utf8"));
    expect(file.mode).toBe("password");
    expect(file.keyId).toBe(owner0.keyId);
    const text = readFileSync(backupPath, "utf8");
    expect(text).not.toMatch(/"secrets"/);
    expect(text).not.toContain(NEW_PASSWORD);
  });

  test("a backup of another key does not verify the Box; a wrong password restores nothing; nothing is written", async () => {
    writeFileSync(join(files, "other-backup.json"), backupText(createBackup(buyer, "other-pw")));
    const other = await refusal(() => service.backupBox({ boxId: boxId(), source: { backupPath: join(files, "other-backup.json"), password: "other-pw" }, variant: "password", password: "x", backupPath: join(files, "never-1.json") }));
    expect(other?.code).toBe("BACKUP");
    expect(existsSync(join(files, "never-1.json"))).toBe(false);
    const wrong = await refusal(() => service.backupBox({ boxId: boxId(), source: { backupPath: join(files, "owner0-new-backup.json"), password: "wrong" }, variant: "password", password: "x", backupPath: join(files, "never-2.json") }));
    expect(wrong?.code).toBe("BACKUP_PROOF");
    expect(existsSync(join(files, "never-2.json"))).toBe(false);
  });

  test("an existing file is never overwritten, and each variant's inputs are enforced", async () => {
    const source = { backupPath: join(files, "owner0-new-backup.json"), password: NEW_PASSWORD };
    expect((await refusal(() => service.backupBox({ boxId: boxId(), source, variant: "password", password: "p", backupPath: join(files, "owner0-new-backup.json") })))?.code).toBe("ARGUMENT");
    expect((await refusal(() => service.backupBox({ boxId: boxId(), source, variant: "plain-shares", backupPath: join(files, "n3.json") })))?.code).toBe("ARGUMENT");
    expect((await refusal(() => service.backupBox({ boxId: boxId(), source, variant: "sealed-shares", backupPath: join(files, "n4.json"), sharePaths: [join(files, "s1"), join(files, "s2"), join(files, "s3")] })))?.code).toBe("ARGUMENT");
    expect((await refusal(() => service.backupBox({ boxId: boxId(), source, variant: "plain-shares", password: "p", backupPath: join(files, "n5.json"), sharePaths: [join(files, "s1"), join(files, "s2"), join(files, "s3")] })))?.code).toBe("ARGUMENT");
    expect(existsSync(join(files, "n3.json"))).toBe(false);
    expect(existsSync(join(files, "n4.json"))).toBe(false);
    expect(key("key of fixture 1").backup!.variant).toBe("password");
  });

  test("the shares variants: plain restores WITHOUT the password (any 2 of 3); sealed needs the password AND 2 shares", async () => {
    const plain = await service.prepareReceive({ variant: "plain-shares", backupPath: join(files, "plain-backup.json"), sharePaths: [join(files, "plain-1.json"), join(files, "plain-2.json"), join(files, "plain-3.json")], label: "plain" });
    expect(plain.backupVerified).toBe(true);
    expect(plain.backup!.shareKind).toBe("plain");
    expect(plain.backup!.shareFiles).toHaveLength(3);
    const plainBackup = readFileSync(join(files, "plain-backup.json"), "utf8");
    const shares = [readFileSync(join(files, "plain-1.json"), "utf8"), readFileSync(join(files, "plain-3.json"), "utf8")];
    const restored = restoreFromText(plainBackup, null, shares);
    expect(restored.keyId).toBe(plain.keyId);
    restored.destroy();
    expect(() => restoreFromText(plainBackup, "a password", shares)).toThrow();
    expect(parsePlainShare(readFileSync(join(files, "plain-2.json"), "utf8")).keyId).toBe(plain.keyId);

    const sealed = await service.prepareReceive({ variant: "sealed-shares", password: SEALED_PASSWORD, backupPath: join(files, "sealed-backup.json"), sharePaths: [join(files, "sealed-1.json"), join(files, "sealed-2.json"), join(files, "sealed-3.json")], label: "strict" });
    expect(sealed.backupVerified).toBe(true);
    expect(sealed.backup!.shareKind).toBe("sealed");
    const sealedBackup = readFileSync(join(files, "sealed-backup.json"), "utf8");
    const sealedShares = [readFileSync(join(files, "sealed-2.json"), "utf8"), readFileSync(join(files, "sealed-1.json"), "utf8")];
    expect(() => restoreFromText(sealedBackup, null, sealedShares)).toThrow();
    expect(() => restoreFromText(sealedBackup, SEALED_PASSWORD, [sealedShares[0]!])).toThrow();
    const ok = restoreFromText(sealedBackup, SEALED_PASSWORD, sealedShares);
    expect(ok.keyId).toBe(sealed.keyId);
    ok.destroy();
  });

  test("a key ID is shown for receiving only after the fresh-context proof: a failing or same-context proof registers nothing", async () => {
    const failing: FreshContext = { prove: async () => { throw new Error("worker unavailable"); } };
    const same: FreshContext = { prove: async (_backupText, _password, expectedKeyId) => ({ keyId: expectedKeyId, expectedKeyId, verified: true, context: "same", restoredAt: new Date().toISOString() }) };
    const before = service.listKeys().length;
    for (const [context, name] of [[failing, "failing"], [same, "same"]] as const) {
      const other = open({ freshContext: context });
      const error = await refusal(() => other.prepareReceive({ variant: "password", password: "p", backupPath: join(files, `unproven-${name}.json`) }));
      expect(error?.code).toBe("BACKUP_PROOF");
      expect(other.listKeys()).toHaveLength(before);
      other.close();
    }
    expect(service.listKeys()).toHaveLength(before);
    expect(readFileSync(join(dataDir, "events.jsonl"), "utf8")).not.toContain("unproven");
  });
});

describe("sign and export: reserve before the secret, archive before release, never re-sign, never broadcast", () => {
  let planId = "";
  let signedTxHex = "";
  let signedTxid = "";

  test("with a verified backup the plan is signable; signing reserves, archives and reports 'signed'", async () => {
    const plan = await service.planAction({ boxId: boxId(), action: "seal", targetKeyId: key("next key").keyId, manifestHash: MANIFEST, fee: feeInput(903) });
    expect(plan.canSign).toBe(true);
    expect(plan.blockers).toEqual([]);
    planId = plan.planId;
    const signed = await service.signAction({ planId, fee: feeInput(903), password: NEW_PASSWORD });
    expect(signed.action).toBe("seal");
    expect(signed.broadcast).toBe("never");
    expect(signed.ledgerState).toBe("signed");
    expect(signed.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(signed.txHex.length).toBeGreaterThan(180_000);
    expect(signed.lamport).toEqual({ keyId: owner0.keyId, messageDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(signed.feeSats).toBe(plan.quote.feeSats);
    signedTxHex = signed.txHex;
    signedTxid = signed.txid;
    // the ledger: reserved then archived, with the exact bytes and their digest
    const entries = service.ledgerStatus().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ keyId: owner0.keyId, state: "signed", intentId: `intent-${planId}` });
    expect(entries[0]!.bytes!.length).toBe(signed.bytes);
    expect(existsSync(join(dataDir, "keys", entries[0]!.bytes!.file))).toBe(true);
    const box = service.boxDetail(boxId());
    expect(box.pending).toMatchObject({ action: "seal", txid: signedTxid, keyId: owner0.keyId, ledgerState: "signed", exportedTo: null });
    expect(box.currentKeyLedgerState).toBe("signed");
  });

  test("the signed transaction is ACCEPTED by the pinned compiled contract in the Script VM", () => {
    const result = verifyInVm(signedTxHex, [genesisHex, feeParent(903)]);
    if (!result.success) throw new Error(`seal was REJECTED: ${result.error} at input ${result.input}, pc ${result.pc}`);
    expect(result.inputs[0]!.unlockChunks).toBe(778);
  }, 240_000);

  test("never re-sign: a second plan is refused while a signed move waits; the used plan is gone; a bad export does not release", async () => {
    expect((await refusal(() => service.planAction({ boxId: boxId(), action: "seal", targetKeyId: key("next key").keyId, manifestHash: MANIFEST, fee: feeInput(904) })))?.code).toBe("PENDING");
    expect((await refusal(() => service.signAction({ planId, fee: feeInput(904), password: NEW_PASSWORD })))?.code).toBe("PLAN");
    // a writer that does not put the bytes on disk: the key stays signed, nothing is released
    const bad = await refusal(() => service.exportSigned(boxId(), (_bytes, fileName) => { writeFileSync(join(files, `bad-${fileName}`), "not the bytes"); return join(files, `bad-${fileName}`); }));
    expect(bad?.code).toBe("IO");
    expect(service.ledgerStatus().entries).toHaveLength(1);
    expect(service.ledgerStatus().entries[0]!.state).toBe("signed");
    expect(service.boxDetail(boxId()).pending!.exportedTo).toBeNull();
  });

  test("export writes the archived bytes to the chosen file, then releases; re-export serves the same bytes", async () => {
    const exported = await service.exportSigned(boxId(), exporter("seal"));
    expect(exported.txHex).toBe(signedTxHex);
    expect(exported.txid).toBe(signedTxid);
    expect(exported.broadcast).toBe("never");
    expect(exported.ledgerState).toBe("released");
    expect(readFileSync(exported.path, "utf8")).toBe(signedTxHex);
    expect(service.ledgerStatus().entries[0]!.state).toBe("released");
    expect(service.boxDetail(boxId()).pending).toMatchObject({ ledgerState: "released", exportedTo: exported.path });
    const again = await service.exportSigned(boxId(), exporter("seal-again"));
    expect(again.txHex).toBe(signedTxHex);
    expect(again.ledgerState).toBe("released");
    expect(service.ledgerStatus().entries).toHaveLength(1);
  });

  test("applyConfirmedMove: the Box moves to the successor outpoint and the verified target key becomes current", () => {
    const box = service.applyConfirmedMove(boxId());
    fixtureFees.add(`${box.outpoint.txid}:${box.outpoint.vout}`);
    expect(box.outpoint).toEqual({ txid: signedTxid, vout: 0, satoshis: "1000" });
    expect(box.state).toMatchObject({ phase: "SEALED", phaseCode: 1, sealNo: "1", gen: "1", contentRef: MANIFEST });
    expect(box.currentKeyId).toBe(key("next key").keyId);
    expect(box.backupVerified).toBe(true);
    expect(box.currentKeyLedgerState).toBeNull();
    expect(box.pending).toBeNull();
    expect(box.history).toHaveLength(1);
    expect(box.history[0]).toMatchObject({ action: "seal", txid: signedTxid, fromTxid: genesisTxid, fromVout: 0 });
    // the spent key is released: it can never sign again
    expect(service.ledgerStatus().entries[0]).toMatchObject({ keyId: owner0.keyId, state: "released" });
  });
});

describe("the target-key rule: a Box only rotates to a key with a verified backup, unless it is a transfer the owner acknowledged", () => {
  test("a transfer to an unknown key needs the acknowledgement; every other action to an unknown key is refused", async () => {
    const unacknowledged = await refusal(() => service.planAction({ boxId: boxId(), action: "transfer", targetKeyId: buyer.keyId, fee: feeInput(905) }));
    expect(unacknowledged?.code).toBe("EXTERNAL_TARGET");
    const acknowledged = await service.planAction({ boxId: boxId(), action: "transfer", targetKeyId: buyer.keyId, acknowledgeExternalTarget: true, fee: feeInput(906) });
    expect(acknowledged.targetIsOurs).toBe(false);
    expect(acknowledged.canSign).toBe(true);
    expect(acknowledged.human.join("\n")).toMatch(/NOT backed up by this wallet/);
    const open = await refusal(() => service.planAction({ boxId: boxId(), action: "open", targetKeyId: buyer.keyId, acknowledgeExternalTarget: true, fee: feeInput(907) }));
    expect(open?.code).toBe("EXTERNAL_TARGET");
    expect(open?.message).toMatch(/verified backup/);
  });

  test("a plan the core refuses is refused with its message: wrong phase, same key, zero target", async () => {
    const current = service.boxDetail(boxId()).currentKeyId;
    const next = key("plain").keyId;
    const cases: [Omit<PlanRequest, "boxId" | "fee">, RegExp][] = [
      [{ action: "seal", targetKeyId: next }, /seal is not allowed while the Box is SEALED/],
      [{ action: "open", targetKeyId: current }, /rotates the key/],
      [{ action: "withdraw", targetKeyId: next, amount: "100", payHash160: SELLER }, /withdraw is not allowed while the Box is SEALED/],
      [{ action: "list", targetKeyId: next }, /list needs a price above zero/],
    ];
    for (const [request, pattern] of cases) {
      const error = await refusal(() => service.planAction({ boxId: boxId(), ...request, fee: feeInput(908) }));
      expect(error?.code).toBe("PLAN");
      expect(error?.message).toMatch(pattern);
    }
    const zero = await refusal(() => service.planAction({ boxId: boxId(), action: "open", targetKeyId: "00".repeat(32), fee: feeInput(908) }));
    expect(zero?.code).toBe("ARGUMENT");
    expect(zero?.message).toMatch(/non-zero/);
  });

  test("a fee input that is not the fee key's own P2PKH output, or a cap below the fee, is refused before anything is signed", async () => {
    const next = key("plain").keyId;
    const other = feeInput(950);
    const wrongKey = await refusal(() => service.planAction({ boxId: boxId(), action: "open", targetKeyId: next, fee: { ...feeInput(909), wif: other.wif } }));
    expect(wrongKey?.code).toBe("BUILD");
    expect(wrongKey?.message).toMatch(/fee input/);
    const lowCap = await refusal(() => service.planAction({ boxId: boxId(), action: "open", targetKeyId: next, fee: { ...feeInput(910), maxFeeSats: "100" } }));
    expect(lowCap?.code).toBe("BUILD");
    expect(lowCap?.message).toMatch(/approved cap/);
    expect((await refusal(() => service.planAction({ boxId: boxId(), action: "open", targetKeyId: next, fee: { ...feeInput(911), rateBytes: "0" } })))?.code).toBe("FEE_QUOTE");
    expect(service.ledgerStatus().entries).toHaveLength(1);
  });
});

describe("open -> list -> claim -> withdraw: more rotations, the claim path, the ledger", () => {
  const exported: Record<string, string> = {};
  test("each move is planned, signed, exported and applied; a claim carries no owner key", async () => {
    const run = async (request: Omit<PlanRequest, "boxId" | "fee">, n: number, password: string | undefined, name: string) => {
      const plan = await service.planAction({ boxId: boxId(), ...request, fee: feeInput(n) });
      expect(plan.canSign).toBe(true);
      const signed = await service.signAction({ planId: plan.planId, fee: feeInput(n), password });
      const out = await service.exportSigned(boxId(), exporter(name));
      expect(plan.method).toBe(request.action === 'claim' ? 'claim' : 'move');
      expect(service.boxDetail(boxId()).pending?.action).toBe(request.action);
      exported[name] = out.txHex;
      expect(readFileSync(out.path, "utf8")).toBe(signed.txHex);
      const box = service.applyConfirmedMove(boxId());
      fixtureFees.add(`${box.outpoint.txid}:${box.outpoint.vout}`);
      return { signed, box };
    };
    const opened = await run({ action: "open", targetKeyId: key("plain").keyId }, 920, RECEIVE_PASSWORD, "open");
    expect(opened.box.state.phase).toBe("OPENED");
    // the plain-shares key restores without a password
    const listed = await run({ action: "list", targetKeyId: key("strict").keyId, amount: "700", payHash160: SELLER }, 921, undefined, "list");
    expect(listed.box.state).toMatchObject({ price: "700", sellerHash: SELLER });
    expect(listed.box.pending).toBeNull();
    const claimant = await service.prepareReceive({ variant: "password", password: CLAIM_PASSWORD, backupPath: join(files, "claim-key.json"), label: "claimant" });
    const claim = await run({ action: "claim", targetKeyId: claimant.keyId }, 922, undefined, "claim");
    expect(claim.signed.lamport).toBeNull();
    expect(claim.signed.ledgerState).toBeNull();
    expect(claim.box.state).toMatchObject({ price: "0", sellerHash: "00".repeat(20), owner: claimant.keyId, phase: "OPENED", gen: "4" });
    // withdraw is OPENED-only; its target is a FRESH key (a key that already signed can never be an owner again)
    const after = await service.prepareReceive({ variant: "password", password: AFTER_PASSWORD, backupPath: join(files, "after-key.json"), label: "after" });
    const withdrawn = await run({ action: "withdraw", targetKeyId: after.keyId, amount: "250", payHash160: SELLER }, 924, CLAIM_PASSWORD, "withdraw");
    expect(withdrawn.box.outpoint.satoshis).toBe("750");
    expect(withdrawn.box.state.gen).toBe("5");
    const ledger = service.ledgerStatus().entries;
    expect(ledger.filter((e) => e.state === "released")).toHaveLength(4);
    expect(ledger.every((e) => e.explanation.length > 20)).toBe(true);
    expect(service.boxDetail(boxId()).history).toHaveLength(5);
    expect(service.boxDetail(boxId()).currentKeyId).toBe(after.keyId);
    expect(service.boxDetail(boxId()).currentKeyLedgerState).toBeNull();
    // a key that already signed is refused as a target, whoever asks
    const reuse = await refusal(() => service.planAction({ boxId: boxId(), action: "open", targetKeyId: key("plain").keyId, acknowledgeExternalTarget: true, fee: feeInput(925) }));
    expect(reuse?.code).toBe("KEY_USED");
    expect(reuse?.message).toMatch(/signs once/);
  }, 240_000);

  test("the exported withdraw is what a broadcaster would send: nVersion 2, Box output first, exact exit output, ACCEPTED by the contract", () => {
    const tx = Transaction.fromHex(exported["withdraw"]!);
    expect(toHex(Uint8Array.from(tx.toBinary()).subarray(0, 4))).toBe("02000000");
    expect(tx.outputs[0]!.satoshis).toBe(750);
    expect(tx.outputs[1]!.satoshis).toBe(250);
    const result = verifyInVm(exported["withdraw"]!, [exported["claim"]!, feeParent(924)]);
    if (!result.success) throw new Error(`withdraw was REJECTED: ${result.error} at input ${result.input}, pc ${result.pc}`);
    expect(result.success).toBe(true);
  }, 240_000);
});

describe("crash discipline: a reservation without bytes is burned and quarantined; nothing retries", () => {
  test("crash afterReserve -> the lock is held until a human takes it over -> quarantined -> sign refused, no retry anywhere", async () => {
    const current = key("after").keyId;
    const strictKey = key("strict").keyId;
    const id = boxId();
    service.close();
    // a service whose ledger dies right after the reservation (the core's crash seam)
    const crashing = open({ ledgerOptions: { crash: { afterReserve: true } } });
    const plan = await crashing.planAction({ boxId: id, action: "delist", targetKeyId: strictKey, fee: feeInput(930) });
    expect(plan.canSign).toBe(true);
    let error: unknown;
    try { await crashing.signAction({ planId: plan.planId, fee: feeInput(930), password: AFTER_PASSWORD }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LedgerCrash);
    crashing.close();
    // the lock the crash left behind is refused until a human takes it over
    expect((await refusal(() => open()))?.code).toBe("LEDGER_HELD");
    service = open({ ledgerOptions: { takeOverAbandonedLock: true } });
    const status = service.ledgerStatus();
    expect(status.lockPresent).toBe(false);
    expect(status.recovery).toMatchObject({ lockTakenOver: true, burned: [current], promoted: [], unresolved: [] });
    const entry = status.entries.find((e) => e.keyId === current)!;
    expect(entry.state).toBe("quarantined");
    expect(entry.reason).toMatch(/reservation without archived bytes: key burned, never used again/);
    expect(entry.explanation).toMatch(/no retry and no reset/);
    const box = service.boxDetail(id);
    expect(box.currentKeyLedgerState).toBe("quarantined");
    expect(box.pending).toBeNull();
    expect(box.backupVerified).toBe(true);
    // no retry: the plan shows the blocker, signing is refused, nothing can be exported
    const again = await service.planAction({ boxId: id, action: "delist", targetKeyId: key("strict").keyId, fee: feeInput(931) });
    expect(again.canSign).toBe(false);
    expect(again.blockers.join("\n")).toMatch(/quarantined/);
    expect((await refusal(() => service.signAction({ planId: again.planId, fee: feeInput(931), password: AFTER_PASSWORD })))?.code).toBe("QUARANTINED");
    expect((await refusal(() => service.exportSigned(id, exporter("never"))))?.code).toBe("STATE");
    expect(service.ledgerStatus().entries.find((e) => e.keyId === current)!.state).toBe("quarantined");
  }, 120_000);
});

describe("settings and info", () => {
  test("the first-run warning is acknowledged explicitly and recorded; the app says it never broadcasts", () => {
    expect(service.settings().firstRunAcknowledgedAt).toBeNull();
    const after = service.acknowledgeFirstRun();
    expect(after.firstRunAcknowledgedAt).toMatch(/^\d{4}-/);
    expect(service.settings().firstRunAcknowledgedAt).toBe(after.firstRunAcknowledgedAt);
    // the settings carry no counter of per-key backups any more: the app runs in wallet mode, where a key has no backup of its own
    expect(Object.keys(after).sort()).toEqual(["allowBroadcast", "allowBroadcastAt", "broadcastNetwork", "firstRunAcknowledgedAt"]);
    const info = service.info();
    expect(info.broadcast).toBe("never");
    expect(info.collection.kind).toBe("fixture");
    expect(info.collection.network).toBe(0);
    expect(info.collection.maskedTemplateHash).toBe(template.maskedTemplateHash);
  });
});

describe("no secret on disk", () => {
  test("no password, Lamport secret, share value, sealed ciphertext or fee key appears in any registry, ledger or log file", () => {
    const secretBytes = owner0.reveal();
    const ownerSecretHex = toHex(secretBytes);
    zero(secretBytes);
    const needles = [SOURCE_PASSWORD, NEW_PASSWORD, RECEIVE_PASSWORD, SEALED_PASSWORD, CLAIM_PASSWORD, AFTER_PASSWORD, "other-pw", ownerSecretHex, feeInput(1).wif];
    for (const name of readdirSync(files)) {
      let parsed: { sealed?: { ciphertext?: string; tag?: string }; value?: string } | null = null;
      try { parsed = JSON.parse(readFileSync(join(files, name), "utf8")); } catch { parsed = null; }
      if (parsed?.sealed?.ciphertext) needles.push(parsed.sealed.ciphertext, parsed.sealed.tag!);
      if (parsed?.value) needles.push(parsed.value);
    }
    const dataFiles = allFiles(dataDir).map((path) => path.slice(dataDir.length + 1).replaceAll("\\", "/")).sort();
    // the data directory holds exactly: the registry, the settings, the event log and the ledger
    expect(dataFiles.filter((path) => !path.startsWith("keys/"))).toEqual(["events.jsonl", "registry.json", "settings.json"]);
    for (const path of dataFiles.filter((path) => path.startsWith("keys/"))) expect(path).toMatch(/^keys\/[0-9a-f]{64}(\.json|\.intent-[0-9a-f]{64}\.tx)$/);
    const leaks: string[] = [];
    for (const path of dataFiles) {
      const text = readFileSync(join(dataDir, path), "utf8");
      for (const needle of needles) if (needle.length >= 8 && text.includes(needle)) leaks.push(`${path}: ${needle === ownerSecretHex ? "the Lamport secret" : "a secret"}`);
    }
    expect(leaks).toEqual([]);
    const registry = readFileSync(join(dataDir, "registry.json"), "utf8");
    expect(registry).not.toMatch(/"(secrets|password|wif|cipher|ciphertext|sealed|privateKey|shareValue)":/);
    const events = readFileSync(join(dataDir, "events.jsonl"), "utf8");
    expect(events).not.toMatch(/wif|secret|ciphertext|"tag"/i);
    expect(events.split("\n").filter(Boolean).every((line) => line.startsWith("{\"at\":\""))).toBe(true);
  });
});

