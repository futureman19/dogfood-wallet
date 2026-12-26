import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, chmodSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PrivateKey, Utils } from "@bsv/sdk";
import { canonicalJson } from "../../src/boxsv/core/bytes";
import { issueCoa, verifyCoa } from "../../src/boxsv/core/coa";
import { createIdentity, withIdentity } from "./identity";
import { type MintRecord } from "./mint-record";
import { BUNDLE_FORMAT, prepareSigning, signAndWrite, type CertificateBundle, type Issue } from "./sign-coa";
import { hash, fixtureJson, fixtureRecord } from "./test/record";

// sign-coa against a DISPOSABLE identity in a temporary folder. Nothing here is a real identity, a real
// collection or a real transaction; nothing is sent anywhere. The password below is test data.
// Every test removes what it created, so each one starts from exactly identity.json and record.json.

const password = "test-only-passphrase";
const USAGE = "Usage: sign-coa RECORD --identity FILE --out FILE [--allow-non-mainnet]";
const BASELINE = ["identity.json", "record.json"];

let dir: string;
let identityPath: string;
let recordPath: string;
let pubkey: string;
let issuerId: string;
let identityBytes: Buffer;
let record: MintRecord;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sign-coa-"));
  identityPath = join(dir, "identity.json");
  ({ pubkey, issuerId } = createIdentity(identityPath, Buffer.from(password), Buffer.from(password)));
  identityBytes = readFileSync(identityPath);
  record = fixtureRecord(issuerId, { size: 3 });
  // Box #3 came from a Classic upgrade: the optional provenance field is carried into its certificate
  record.boxes[2]!.upgradedFrom = hash("classic-transaction");
  recordPath = join(dir, "record.json");
  writeFileSync(recordPath, fixtureJson(record));
}, 20000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));
// Whatever a test left behind goes before the next one: every test starts from the baseline.
afterEach(() => {
  for (const name of readdirSync(dir)) if (!BASELINE.includes(name)) rmSync(join(dir, name), { recursive: true, force: true });
});

async function cli(args: string[], answer = password) {
  const { run } = await import("./issuer-key");
  const lines: string[] = [];
  const prompts: string[] = [];
  // lines and prompts in the order they happened, so a test can prove what the owner saw before typing
  const events: { kind: "line" | "prompt"; text: string }[] = [];
  const status = await run(args, async prompt => {
    prompts.push(prompt);
    events.push({ kind: "prompt", text: prompt });
    return Buffer.from(answer);
  }, line => {
    lines.push(line);
    events.push({ kind: "line", text: line });
  });
  return { status, lines, prompts, events };
}

/** The one line the owner reads before he types his password. */
const summary = (out: string, count = 3, name = "BoxSV Country", network = "mainnet") =>
  `About to sign ${count} certificate${count === 1 ? "" : "s"} for "${name}" (${network}, issuer ID ${issuerId.slice(0, 8)}...) into ${resolve(out)}`;

/** A scratch path inside the temporary folder. */
const scratch = (name: string) => join(dir, name);
const sign = (out: string, record = recordPath, ...flags: string[]) => ["sign-coa", record, "--identity", identityPath, "--out", out, ...flags];
const pin = () => ({ issuerId, collectionId: record.collection.collectionId });

/** The folder holds exactly the baseline (plus what a test says it created) and the identity file is byte-identical. */
function expectFolder(...created: string[]) {
  expect(readdirSync(dir).sort()).toEqual([...BASELINE, ...created].sort());
  expect(readFileSync(identityPath).equals(identityBytes)).toBe(true);
}

/** A refused run: status 1, the password never asked, exactly one sentence, nothing at the output path. */
async function expectRefused(args: string[], sentence: RegExp, out: string, ...created: string[]) {
  const result = await cli(args);
  expect(result.status).toBe(1);
  expect(result.prompts).toEqual([]);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).toMatch(sentence);
  expect(result.lines[0]).not.toContain(password);
  expect(existsSync(out)).toBe(false);
  expectFolder(...created);
  return result.lines[0]!;
}

describe("sign-coa: the round trip", () => {
  const out = () => scratch("certificates.json");

  test("signs a 3-Box disposable record, verifies every certificate and writes one public bundle", async () => {
    const result = await cli(sign(out()));
    const file = readFileSync(out());
    const digest = createHash("sha256").update(file).digest("hex");
    const printed = [`Signed 3 certificates`, `Issuer ID: ${issuerId}`, `Collection ID: ${record.collection.collectionId}`, `Output: ${resolve(out())}`, `SHA-256: ${digest}`];
    expect(result).toEqual({ status: 0, prompts: ["Password: "], lines: [summary(out()), ...printed], events: expect.any(Array) });
    // what the owner sees, in order: the summary line, then the password prompt, then the five result lines
    expect(result.events).toEqual([
      { kind: "line", text: summary(out()) },
      { kind: "prompt", text: "Password: " },
      ...printed.map((text): { kind: "line"; text: string } => ({ kind: "line", text })),
    ]);
    expect(file.toString("utf8").endsWith("\n")).toBe(true);
    const bundle: CertificateBundle = JSON.parse(file.toString("utf8"));
    expect(Object.keys(bundle)).toEqual(["format", "issuerPubkey", "issuerId", "collectionId", "createdAt", "certificates"]);
    expect(bundle.format).toBe(BUNDLE_FORMAT);
    expect(bundle.issuerPubkey).toBe(pubkey);
    expect(bundle.issuerId).toBe(issuerId);
    expect(bundle.collectionId).toBe(record.collection.collectionId);
    expect(new Date(bundle.createdAt).toISOString()).toBe(bundle.createdAt);
    expect(bundle.certificates).toHaveLength(3);
    for (const [index, certificate] of bundle.certificates.entries()) {
      const box = record.boxes[index]!;
      expect(certificate.number).toBe(index + 1);
      expect(certificate.app).toBe("boxsv");
      expect(certificate.type).toBe("coa");
      expect(certificate.v).toBe(1);
      expect(certificate.collection).toEqual({ id: record.collection.collectionId, name: "BoxSV Country", size: 3 });
      expect(certificate.box).toEqual({ id: box.boxId, genesis: box.genesis, page: box.page, check: box.manifest, ...(box.upgradedFrom ? { upgradedFrom: box.upgradedFrom } : {}) });
      expect(certificate.issuer).toEqual({ alg: "BSM", pubkey, sig: expect.stringMatching(/^[A-Za-z0-9+/]{87,88}={0,2}$/) });
      // the round trip through the core, against the same identity data
      expect(verifyCoa(certificate, { ...pin(), boxId: box.boxId })).toEqual(certificate);
      expect(verifyCoa(JSON.parse(canonicalJson(certificate)), { ...pin(), boxId: box.boxId })).toEqual(certificate);
    }
    expect(bundle.certificates[2]!.box.upgradedFrom).toBe(hash("classic-transaction"));
    expect("upgradedFrom" in bundle.certificates[0]!.box).toBe(false);
    // the certificates are reproducible: the same record signed again gives the same certificates
    const again = scratch("again.json");
    expect((await cli(sign(again))).status).toBe(0);
    expect(JSON.parse(readFileSync(again, "utf8")).certificates).toEqual(bundle.certificates);
    expectFolder("again.json", "certificates.json");
  }, 20000);

  test("the summary line comes before the password prompt and is public data only", async () => {
    const target = scratch("shown.json");
    const result = await cli(sign(target));
    expect(result.events.slice(0, 2)).toEqual([{ kind: "line", text: summary(target) }, { kind: "prompt", text: "Password: " }]);
    // the name, the count, the network, a short issuer ID and the output path: nothing else
    expect(result.lines[0]).toMatch(/^About to sign 3 certificates for "BoxSV Country" \(mainnet, issuer ID [0-9a-f]{8}\.\.\.\) into .*shown\.json$/);
    expect(result.lines[0]).toContain(issuerId.slice(0, 8));
    expect(result.lines[0]).not.toContain(issuerId.slice(8, 16));
    expect(result.lines[0]).not.toContain(pubkey);
    expect(result.lines[0]).not.toContain(password);
    // a non-mainnet record names its network instead of mainnet
    const testnet = scratch("testnet-record.json");
    const other = fixtureRecord(issuerId, { size: 1, network: "01", name: "Genesis (testnet rehearsal)" });
    writeFileSync(testnet, fixtureJson(other));
    const allowed = await cli(sign(scratch("testnet-shown.json"), testnet, "--allow-non-mainnet"));
    expect(allowed.lines[0]).toBe(summary(scratch("testnet-shown.json"), 1, "Genesis (testnet rehearsal)", "network 01"));
    // a refusal never shows the summary: nothing is about to be signed
    const refused = await cli(sign(target));
    expect(refused.events.map(event => event.kind)).toEqual(["line"]);
    expectFolder("shown.json", "testnet-record.json", "testnet-shown.json");
  }, 20000);

  test("the identity file is byte-identical before and after sign-coa", async () => {
    const before = readFileSync(identityPath);
    const statBefore = statSync(identityPath, { bigint: true });
    const target = scratch("fresh.json");
    expect((await cli(sign(target))).status).toBe(0);
    const after = readFileSync(identityPath);
    const statAfter = statSync(identityPath, { bigint: true });
    expect(after.equals(identityBytes)).toBe(true);
    expect(after.equals(before)).toBe(true);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.size).toBe(statBefore.size);
    expect(statAfter.mtimeNs).toBe(statBefore.mtimeNs);
    expectFolder("fresh.json");
  }, 20000);

  test("the bundle and every printed line contain no private key bytes and no WIF form of the key", async () => {
    const target = scratch("public.json");
    const result = await cli(sign(target));
    expect(result.status).toBe(0);
    // the summary line is printed too, so it is searched as well
    expect(result.lines[0]).toBe(summary(target));
    const file = readFileSync(target);
    const text = file.toString("utf8");
    const printed = result.lines.join("\n");
    // the only place the test holds the key: inside the disposable identity's own callback
    withIdentity(identityPath, Buffer.from(password), key => {
      const bytes = key.toArray("be", 32);
      const raw = Buffer.from(bytes);
      const hex = raw.toString("hex");
      // the standard ASN.1 DER encodings of a secp256k1 private key, written out from the rule (the SDK has
      // no toDER for a private key): the scalar alone, then with the compressed and the uncompressed point
      const point = key.toPublicKey();
      const der = (publicKey: string) => `0201010420${hex}a006052b8104000a${publicKey}`;
      const ders = [
        `302d${der("")}`,
        `3065${der(`a136033400${point.toString()}`)}`,
        `3073${der(`a144034200${String(point.encode(false, "hex"))}`)}`,
      ];
      const arrays = [key.toArray("be", 32), key.toArray("le", 32)];
      const secrets = [
        raw, Buffer.from(hex), Buffer.from(hex.toUpperCase()), Buffer.from(raw.toString("base64")),
        // the SDK's number-array forms, as compact and as indented JSON
        ...arrays.flatMap(array => [Buffer.from(JSON.stringify(array)), Buffer.from(JSON.stringify(array, null, 2))]),
        // every DER form, as hex, uppercase hex and bytes
        ...ders.flatMap(encoding => [Buffer.from(encoding), Buffer.from(encoding.toUpperCase()), Buffer.from(Buffer.from(encoding, "hex"))]),
        // the scalar as the SDK prints it, and in decimal
        Buffer.from(key.toHex()), Buffer.from(key.toBigInt().toString()),
        // every WIF encoding: mainnet and testnet, compressed and uncompressed
        Buffer.from(key.toWif()), Buffer.from(key.toWif([239])), Buffer.from(Utils.toBase58Check(bytes, [128])), Buffer.from(Utils.toBase58Check(bytes, [239])),
      ];
      for (const secret of secrets) {
        expect(secret.length).toBeGreaterThan(0);
        expect(file.includes(secret)).toBe(false);
        expect(printed.includes(secret.toString())).toBe(false);
        expect(printed.includes(secret.toString("hex"))).toBe(false);
        expect(printed.includes(secret.toString("base64"))).toBe(false);
      }
      // the public key is public and present
      expect(point.toString()).toBe(pubkey);
      expect(text).toContain(pubkey);
    });
    expect(printed).not.toContain(password);
    expect(text).not.toContain(password);
    expect(JSON.parse(text).issuerPubkey).toBe(pubkey);
    expectFolder("public.json");
  }, 20000);

  test("everything printed is public data: the summary line, then the count, the two IDs, the path and the SHA-256, nothing else", async () => {
    const target = scratch("printed.json");
    const result = await cli(sign(target));
    expect(result.prompts).toEqual(["Password: "]);
    expect(result.lines.map(line => line.replace(/[0-9a-f]{64}/g, "<hex>").replace(/^Output: .*$/, "Output: <path>").replace(/^About to sign .* into .*$/, "About to sign <what> into <path>"))).toEqual([
      "About to sign <what> into <path>", "Signed 3 certificates", "Issuer ID: <hex>", "Collection ID: <hex>", "Output: <path>", "SHA-256: <hex>",
    ]);
    // the SHA-256 printed is the file's
    expect(result.lines[5]).toBe(`SHA-256: ${createHash("sha256").update(readFileSync(target)).digest("hex")}`);
    expect(result.lines.every(line => !line.includes(password))).toBe(true);
    expectFolder("printed.json");
  }, 20000);

  test("--help names the command", () => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "issuer-key.ts"), "--help"]);
    expect(result.stdout.toString()).toMatch(/check[\s\S]*sign-coa RECORD --identity FILE --out FILE \[--allow-non-mainnet\]/);
  });
});

describe("sign-coa: every refusal comes before the password, or leaves nothing behind", () => {
  // describe bodies run before beforeAll: scratch paths are computed when a test uses them
  const other = () => scratch("other.json");
  const never = () => scratch("never.json");

  test("a record for another issuer ID is refused before anything is signed", async () => {
    writeFileSync(other(), fixtureJson(fixtureRecord(hash("BoxSV/issuer/v1another-issuer"), { size: 3 })));
    await expectRefused(sign(never(), other()), /^Refused: the record's issuer ID is not this identity's\. Nothing was signed\.$/, never(), "other.json");
  }, 20000);

  test("a duplicate Box number is refused", async () => {
    const { boxes, ...rest } = record;
    writeFileSync(other(), fixtureJson({ ...rest, boxes: [boxes[0]!, boxes[0]!, boxes[2]!] }));
    await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: Box #1 is listed twice\.$/, never(), "other.json");
  }, 20000);

  test("a missing Box number is refused", async () => {
    const { boxes, ...rest } = record;
    writeFileSync(other(), fixtureJson({ ...rest, boxes: boxes.slice(0, 2) }));
    await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: collection\.size is 3 but the record lists 2 Boxes\.$/, never(), "other.json");
    // a gap hidden behind a duplicate: Box #2 twice, Box #3 never
    writeFileSync(other(), fixtureJson({ ...rest, boxes: [boxes[0]!, { ...boxes[1]!, n: 2 }, boxes[1]!] }));
    await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: Box #2 is listed twice\.$/, never(), "other.json");
  }, 20000);

  test("a boxId that does not match the derivation is refused", async () => {
    const { boxes, ...rest } = record;
    writeFileSync(other(), fixtureJson({ ...rest, boxes: [boxes[0]!, { ...boxes[1]!, boxId: hash("not-derived") }, boxes[2]!] }));
    await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: Box #2: boxId is not the one derived from the collection ID\.$/, never(), "other.json");
    // two Boxes swapping their ids is the same refusal
    writeFileSync(other(), fixtureJson({ ...rest, boxes: [boxes[0]!, { ...boxes[1]!, boxId: boxes[2]!.boxId }, { ...boxes[2]!, boxId: boxes[1]!.boxId }] }));
    await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: Box #2: boxId is not the one derived from the collection ID\.$/, never(), "other.json");
  }, 20000);

  test("a collection ID that does not recompute from the issuer, the name and the size is refused", async () => {
    const { collection, ...rest } = record;
    writeFileSync(other(), fixtureJson({ ...rest, collection: { ...collection, name: "BoxSV Countrie" } }));
    const sentence = /^Refused: the mint record is not valid: collection\.collectionId is not the one derived from the issuer ID, the name and the size\.$/;
    await expectRefused(sign(never(), other()), sentence, never(), "other.json");
    writeFileSync(other(), fixtureJson({ ...rest, collection: { ...collection, size: 4 } }));
    await expectRefused(sign(never(), other()), sentence, never(), "other.json");
  }, 20000);

  test("a non-mainnet record is refused unless --allow-non-mainnet is given", async () => {
    const testnet = fixtureRecord(issuerId, { size: 3, network: "01", name: "Genesis (testnet rehearsal)" });
    writeFileSync(other(), fixtureJson(testnet));
    await expectRefused(sign(never(), other()), /^Refused: the record is for network 01, not mainnet \(02\)\. --allow-non-mainnet is for a disposable test run only\. Nothing was signed\.$/, never(), "other.json");
    // with the flag, the same disposable record signs
    const target = scratch("testnet.json");
    const result = await cli(sign(target, other(), "--allow-non-mainnet"));
    expect(result.status).toBe(0);
    expect(result.lines[0]).toBe(summary(target, 3, "Genesis (testnet rehearsal)", "network 01"));
    expect(result.lines[1]).toBe("Signed 3 certificates");
    expect(result.lines[3]).toBe(`Collection ID: ${testnet.collection.collectionId}`);
    expect(JSON.parse(readFileSync(target, "utf8")).certificates).toHaveLength(3);
    expectFolder("other.json", "testnet.json");
  }, 20000);

  test("a Box that cannot be a certificate is refused before the password", async () => {
    const { boxes, ...rest } = record;
    // the page's shape passes the record's check; the core's own rule (composed form) refuses it
    writeFileSync(other(), fixtureJson({ ...rest, boxes: [{ ...boxes[0]!, page: "https://boxsv.example/cafe\u0301" }, boxes[1]!, boxes[2]!] }));
    await expectRefused(sign(never(), other()), /^Refused: Box #1 cannot be a certificate: CoA: box\.page must be 1\.\.256 characters, composed form, no control characters\. Nothing was signed\.$/, never(), "other.json");
    // and a page the record itself refuses
    writeFileSync(other(), fixtureJson({ ...rest, boxes: [{ ...boxes[0]!, page: "x".repeat(257) }, boxes[1]!, boxes[2]!] }));
    await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: Box #1: page must be 1\.\.256 characters\.$/, never(), "other.json");
  }, 20000);

  test("a field name with an escape sequence never reaches the terminal", async () => {
    const forged = "\u001b[2J\u001b[31m forged";
    writeFileSync(other(), fixtureJson({ ...fixtureRecord(issuerId, { size: 3 }), [forged]: "x" }));
    const line = await expectRefused(sign(never(), other()), /^Refused: the mint record is not valid: the record has an unknown field \(\d+ characters\)\.$/, never(), "other.json");
    expect(line).toBe(`Refused: the mint record is not valid: the record has an unknown field (${forged.length} characters).`);
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(line)).toBe(false);
  }, 20000);

  test("an output folder that does not exist, or cannot take a file, is refused before the password", async () => {
    const sentence = (folder: string) => new RegExp(`^Refused: the folder of the output file does not exist or is not writable: ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. Nothing was signed\\.$`);
    // no such folder
    await expectRefused(["sign-coa", recordPath, "--identity", identityPath, "--out", join(dir, "no-such-folder", "certificates.json")], sentence(resolve(dir, "no-such-folder")), join(dir, "no-such-folder", "certificates.json"));
    // the parent is a file, not a folder
    await expectRefused(["sign-coa", recordPath, "--identity", identityPath, "--out", join(recordPath, "certificates.json")], sentence(recordPath), join(recordPath, "certificates.json"));
    // a folder the process may not write to (where the platform honours the mode: not a Windows directory's read-only bit)
    const locked = scratch("locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      let writable = true;
      try { accessSync(locked, constants.W_OK); } catch { writable = false; }
      const out = join(locked, "certificates.json");
      if (writable) {
        expect((await cli(["sign-coa", recordPath, "--identity", identityPath, "--out", out])).status).toBe(0);
        expectFolder("locked");
      } else {
        await expectRefused(["sign-coa", recordPath, "--identity", identityPath, "--out", out], sentence(locked), out, "locked");
      }
    } finally {
      chmodSync(locked, 0o700);
    }
  }, 20000);

  test("a missing record or an unreadable identity file is refused before the password", async () => {
    await expectRefused(sign(never(), scratch("missing-record.json")), /^Refused: the mint record file cannot be read\.$/, never());
    await expectRefused(["sign-coa", recordPath, "--identity", scratch("missing-identity.json"), "--out", never()], /^Refused: the identity file cannot be read as a boxsv-issuer-identity\/v1 file\. Nothing was signed\.$/, never());
  }, 20000);

  test("a wrong password is an authentication failure: nothing signed, nothing written", async () => {
    const result = await cli(sign(never()), "wrong-password");
    expect(result).toEqual({
      status: 1,
      prompts: ["Password: "],
      lines: [summary(never()), "Authentication failed: wrong password or damaged identity file. Nothing was signed, nothing was written."],
      events: expect.any(Array),
    });
    expect(existsSync(never())).toBe(false);
    // and an empty one
    expect((await cli(sign(never()), "")).lines).toEqual(result.lines);
    expect(existsSync(never())).toBe(false);
    expectFolder();
  }, 20000);

  test("an existing --out is refused and never overwritten, also one that arrives while the password is typed", async () => {
    const existing = scratch("existing.json");
    writeFileSync(existing, "preserve this");
    const result = await cli(sign(existing));
    expect(result).toEqual({ status: 1, prompts: [], lines: [`Refused: ${resolve(existing)} already exists. Nothing was signed, nothing was overwritten.`], events: expect.any(Array) });
    expect(readFileSync(existing, "utf8")).toBe("preserve this");
    rmSync(existing);
    const { run } = await import("./issuer-key");
    const lines: string[] = [];
    const status = await run(sign(existing), async () => {
      writeFileSync(existing, "arrived meanwhile");
      return Buffer.from(password);
    }, line => lines.push(line));
    expect(status).toBe(1);
    // the owner saw the summary line first; then the file that arrived was refused
    expect(lines).toEqual([summary(existing), `Refused: ${resolve(existing)} appeared meanwhile. Nothing was written, nothing was overwritten.`]);
    expect(readFileSync(existing, "utf8")).toBe("arrived meanwhile");
    rmSync(existing);
    expectFolder();
  }, 20000);

  test("a tampered certificate fails verifyCoa, so the tool writes nothing", async () => {
    // a document changed after signing (the page) is not the certificate the record describes
    const tampering: Issue = (document, key, identity) => {
      const certificate = issueCoa(document, key, identity);
      return document.number === 2 ? { ...certificate, box: { ...certificate.box, page: `${certificate.box.page}-tampered` } } : certificate;
    };
    expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { issue: tampering })).toThrow(
      "Refused: the certificate of Box #2 is not the one the record describes. Nothing was written.",
    );
    // the document intact, the signature altered: the core's verifyCoa is what refuses it
    const forged: Issue = (document, key, identity) => {
      const certificate = issueCoa(document, key, identity);
      const sig = certificate.issuer.sig;
      return document.number === 2 ? { ...certificate, issuer: { ...certificate.issuer, sig: (sig[0] === "A" ? "B" : "A") + sig.slice(1) } } : certificate;
    };
    expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { issue: forged })).toThrow(
      "Refused: the certificate of Box #2 did not verify after signing. Nothing was written.",
    );
    // a signer that swaps a number, returns garbage, returns nothing or signs as somebody else is caught the same way
    const swapped: Issue = (document, key, identity) => issueCoa({ ...document, number: document.number === 1 ? 2 : document.number }, key, identity);
    const garbage: Issue = () => ({}) as unknown as ReturnType<Issue>;
    const incomplete: Issue = (document, key, identity) => (document.number === 1 ? issueCoa(document, key, identity) : undefined) as unknown as ReturnType<Issue>;
    const described = "is not the one the record describes. Nothing was written.";
    for (const issue of [swapped, garbage, incomplete]) {
      expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { issue })).toThrow(described);
    }
    const stranger = new PrivateKey(0x5151).toPublicKey().toString();
    const another: Issue = (document, key, identity) => ({ ...issueCoa(document, key, identity), issuer: { ...issueCoa(document, key, identity).issuer, pubkey: stranger } });
    expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { issue: another })).toThrow("is not signed by this identity. Nothing was written.");
    const fewer: Issue = (document, key, identity) => {
      const certificate = issueCoa(document, key, identity);
      if (document.number === 1) throw new Error("stopped after the first Box");
      return certificate;
    };
    expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { issue: fewer })).toThrow(/could not be signed/);
    expect(existsSync(never())).toBe(false);
    expectFolder();
    // and on a real bundle: changing any signed field of a certificate makes the core's verification fail
    const target = scratch("tamper-base.json");
    expect((await cli(sign(target))).status).toBe(0);
    const bundle: CertificateBundle = JSON.parse(readFileSync(target, "utf8"));
    const certificate = bundle.certificates[0]! as unknown as Record<string, any>;
    const mutations = [
      { ...certificate, number: 2 },
      { ...certificate, box: { ...certificate.box, page: "https://elsewhere.example/1" } },
      { ...certificate, box: { ...certificate.box, check: hash("another-manifest") } },
      { ...certificate, box: { ...certificate.box, genesis: hash("another-genesis") } },
      { ...certificate, collection: { ...certificate.collection, name: "Another collection" } },
      { ...certificate, issuer: { ...certificate.issuer, sig: bundle.certificates[1]!.issuer.sig } },
    ];
    for (const mutated of mutations) {
      expect(() => verifyCoa(mutated, { ...pin(), boxId: record.boxes[0]!.boxId })).toThrow();
    }
    expect(verifyCoa(certificate, { ...pin(), boxId: record.boxes[0]!.boxId }).number).toBe(1);
    expectFolder("tamper-base.json");
  }, 20000);

  test("a write that fails after the file exists removes only its own partial file", () => {
    const failing = (fd: number, bytes: Buffer) => {
      writeFileSync(fd, bytes.subarray(0, 64));
      throw new Error("forced write failure");
    };
    const attempt = () => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { write: failing });
    expect(attempt).toThrow(`Failed: ${resolve(never())} could not be written completely; the partial file was removed. Nothing usable was written. Run again.`);
    expect(existsSync(never())).toBe(false);
    expectFolder();
    // the password never appears in a refusal, even when the failure is someone else's
    expect(String((() => { try { attempt(); } catch (error) { return error; } })())).not.toContain(password);
  }, 20000);

  test("a file that replaces the output path after creation is left untouched", () => {
    const replacing = (fd: number, bytes: Buffer) => {
      writeFileSync(fd, bytes.subarray(0, 64));
      // our partial file goes and a different file takes its place before the write fails
      unlinkSync(never());
      writeFileSync(never(), "a replacement that arrived during the write");
      throw new Error("replaced during the write");
    };
    expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { write: replacing })).toThrow(
      `Failed: ${resolve(never())} could not be written completely; a replacement at the path was left untouched. Nothing usable was written. Run again.`,
    );
    expect(readFileSync(never(), "utf8")).toBe("a replacement that arrived during the write");
    expectFolder("never.json");
  }, 20000);

  test("a partial file a scanner holds is removed after a few tries; one that still cannot be removed is named", () => {
    const failing = (fd: number, bytes: Buffer) => {
      writeFileSync(fd, bytes.subarray(0, 64));
      throw new Error("forced write failure");
    };
    const prepared = () => prepareSigning(recordPath, identityPath, never());
    // held twice (EPERM, then EBUSY), free on the third try: removed, and the ordinary sentence is printed
    let tries = 0;
    const heldTwice = (path: string) => {
      if (++tries <= 2) throw Object.assign(new Error("scanner holds the file"), { code: tries === 1 ? "EPERM" : "EBUSY" });
      unlinkSync(path);
    };
    expect(() => signAndWrite(prepared(), Buffer.from(password), { write: failing, unlink: heldTwice })).toThrow(
      `Failed: ${resolve(never())} could not be written completely; the partial file was removed. Nothing usable was written. Run again.`,
    );
    expect(tries).toBe(3);
    expect(existsSync(never())).toBe(false);
    // held for good: the sentence says the partial file is still there and names it
    tries = 0;
    const heldForGood = () => {
      tries++;
      throw Object.assign(new Error("scanner holds the file"), { code: "EPERM" });
    };
    expect(() => signAndWrite(prepared(), Buffer.from(password), { write: failing, unlink: heldForGood })).toThrow(
      `Failed: ${resolve(never())} could not be written completely and the partial file could not be removed. Delete ${resolve(never())} yourself before running again.`,
    );
    expect(tries).toBe(4);
    expect(readFileSync(never()).length).toBe(64);
    rmSync(never());
    expectFolder();
  }, 20000);

  test("a replacement that takes the path during a retry pause is never removed", () => {
    const failing = (fd: number, bytes: Buffer) => {
      writeFileSync(fd, bytes.subarray(0, 64));
      throw new Error("forced write failure");
    };
    let attempts = 0;
    const swappedDuringPause = (path: string) => {
      attempts++;
      if (attempts === 1) {
        // this attempt fails, and while it "waited" the partial file vanished and another file took its place
        unlinkSync(path);
        writeFileSync(path, "a replacement that took the path during the pause");
        throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" });
      }
      // a second attempt would delete whatever is at the path: the identity check before it must stop that
      unlinkSync(path);
    };
    expect(() => signAndWrite(prepareSigning(recordPath, identityPath, never()), Buffer.from(password), { write: failing, unlink: swappedDuringPause })).toThrow(
      `Failed: ${resolve(never())} could not be written completely; a replacement at the path was left untouched. Nothing usable was written. Run again.`,
    );
    expect(attempts).toBe(1);
    expect(readFileSync(never(), "utf8")).toBe("a replacement that took the path during the pause");
    expectFolder("never.json");
  }, 20000);

  test("usage errors name the usage and ask for nothing", async () => {
    const cases = [
      ["sign-coa"],
      ["sign-coa", recordPath, "--out", never()],
      ["sign-coa", recordPath, "--identity", identityPath],
      ["sign-coa", recordPath, recordPath, "--identity", identityPath, "--out", never()],
      ["sign-coa", recordPath, "--identity", identityPath, "--out", never(), "--typo"],
      ["sign-coa", recordPath, "--identity", identityPath, "--out", never(), "--out", never()],
      ["sign-coa", recordPath, "--identity", identityPath, "--out", never(), "--allow-non-mainnet", "--allow-non-mainnet"],
      ["sign-coa", recordPath, "--identity", "--out", never()],
    ];
    for (const args of cases) {
      expect(await cli(args)).toEqual({ status: 1, prompts: [], lines: [USAGE], events: expect.any(Array) });
    }
    expect(existsSync(never())).toBe(false);
    expectFolder();
  });
});
