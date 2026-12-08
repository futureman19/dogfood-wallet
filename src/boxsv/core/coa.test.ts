import { describe, expect, test } from "bun:test";
import { LockingScript, P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { hash160Of, p2pkhLock } from "./build";
import { canonicalJson, concat, fromHex, pushData, sha256, toHex, utf8 } from "./bytes";
import {
  COA_ALG, MAP_PREFIX, CoaError, coaDigest, coaMapScript, coaMessage, coaMessageHex, coaOrdinalScript, coaOutputs, issueCoa, isCoaValid,
  issuerIdOf, readCoaMap, readCoaOrdinal, validateCoa, verifyCoa, verifyCoaInscription,
  type CertificateOfAuthenticity, type CoaDocument,
} from "./coa";
import { feeUtxo, verifyInVm } from "./test-support/chain";
import { FIXTURE_BOX_ID, FIXTURE_IDENTITY, fixtureHash } from "./test-support/fixtures";

// Certificate of Authenticity: canonical JSON, issuer signature pinned to the compiled identity, and the
// 1Sat ordinal inscription. Build and verify only: nothing here broadcasts.

const ISSUER = new PrivateKey(0x2a19);
const ISSUER_PUBKEY = ISSUER.toPublicKey().toString();
const IDENTITY = { issuerId: issuerIdOf(ISSUER_PUBKEY), collectionId: FIXTURE_IDENTITY.collectionId };
const DESTINATION = hash160Of(new PrivateKey(0x77));

function document(): CoaDocument {
  return {
    app: "boxsv", type: "coa", v: 1,
    collection: { id: IDENTITY.collectionId, name: "G2 fixture collection", size: 100 },
    number: 7,
    box: { id: FIXTURE_BOX_ID, genesis: fixtureHash("genesis"), page: "https://boxsv.example/collections/g2/7", check: fixtureHash("manifest") },
  };
}

function issued(): CertificateOfAuthenticity {
  return issueCoa(document(), ISSUER, IDENTITY);
}

function codeOf(action: () => unknown): string {
  try { action(); return "NO ERROR"; } catch (error) { return error instanceof CoaError ? error.code : `OTHER: ${String(error)}`; }
}

function withField(target: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  return { ...target, [key]: value };
}

describe("certificate of authenticity: canonical JSON and the issuer signature", () => {
  test("issue, verify, and the stable digest a receipt may quote", () => {
    const cert = issued();
    expect(cert).toMatchObject({ app: "boxsv", type: "coa", v: 1, number: 7 });
    expect(cert.issuer.alg).toBe(COA_ALG);
    expect(cert.issuer.pubkey).toBe(ISSUER_PUBKEY);
    // a BSM signature: 65 bytes (recovery header, r, s), base64
    expect(cert.issuer.sig).toMatch(/^[A-Za-z0-9+/]{87}=$/);
    expect(verifyCoa(cert, IDENTITY)).toEqual(cert);
    expect(verifyCoa(JSON.parse(canonicalJson(cert)), IDENTITY)).toEqual(cert);
    expect(isCoaValid(cert, IDENTITY)).toBe(true);
    const { issuer, ...body } = cert;
    const signed = utf8(canonicalJson({ ...body, issuer: { alg: issuer.alg, pubkey: issuer.pubkey } }));
    expect(coaMessageHex(cert)).toBe(toHex(signed));
    expect(canonicalJson(JSON.parse(Buffer.from(coaMessage(cert)).toString("utf8")))).toBe(Buffer.from(signed).toString("utf8"));
    expect(coaDigest(cert)).toBe(toHex(sha256(signed)));
    expect(coaDigest(cert)).toHaveLength(64);
    expect(validateCoa(cert)).toEqual(cert);
  });

  test("every signed field is bound: changing any of them fails the signature", () => {
    const cert = issued();
    const mutations: [string, (c: Record<string, unknown>) => Record<string, unknown>][] = [
      ["number", (c) => withField(c, "number", 8)],
      ["collection.name", (c) => ({ ...c, collection: { ...(c.collection as object), name: "Another collection" } })],
      ["collection.size", (c) => ({ ...c, collection: { ...(c.collection as object), size: 101 } })],
      ["box.id", (c) => ({ ...c, box: { ...(c.box as object), id: fixtureHash("other-box") } })],
      ["box.genesis", (c) => ({ ...c, box: { ...(c.box as object), genesis: fixtureHash("other-genesis") } })],
      ["box.page", (c) => ({ ...c, box: { ...(c.box as object), page: "https://elsewhere.example/7" } })],
      ["box.check", (c) => ({ ...c, box: { ...(c.box as object), check: fixtureHash("other-manifest") } })],
      ["issuer.sig (a signature of another certificate)", (c) => ({ ...c, issuer: { ...(c.issuer as object), sig: issueCoa({ ...document(), number: 8 }, ISSUER, IDENTITY).issuer.sig } })],
    ];
    for (const [name, mutate] of mutations) {
      expect(codeOf(() => verifyCoa(mutate(cert as unknown as Record<string, unknown>), IDENTITY))).toBe("COA_SIGNATURE");
      expect(isCoaValid(mutate(cert as unknown as Record<string, unknown>), IDENTITY)).toBe(false);
      void name;
    }
    // a second issuance of the same document produces the same signed bytes and digest
    expect(coaDigest(issued())).toBe(coaDigest(cert));
    // (the SDK signs with a deterministic nonce: re-issuing yields the very same signature)
    expect(issued().issuer.sig).toBe(cert.issuer.sig);
  });

  test("the signer is pinned by the compiled identity, not by the certificate", () => {
    const cert = issued();
    // another key cannot issue for this identity
    expect(codeOf(() => issueCoa(document(), new PrivateKey(0x2a1a), IDENTITY))).toBe("COA_IDENTITY");
    // the compiled issuer id of the fixture is not this test key's
    expect(codeOf(() => issueCoa(document(), ISSUER, FIXTURE_IDENTITY))).toBe("COA_IDENTITY");
    // a certificate for another collection cannot be issued under this identity
    expect(codeOf(() => issueCoa({ ...document(), collection: { ...document().collection, id: fixtureHash("collection-2") } }, ISSUER, IDENTITY))).toBe("COA_IDENTITY");
    // verification pins collection, Box and issuer
    expect(codeOf(() => verifyCoa(cert, { ...IDENTITY, collectionId: fixtureHash("collection-2") }))).toBe("COA_IDENTITY");
    expect(codeOf(() => verifyCoa(cert, { ...IDENTITY, issuerId: fixtureHash("issuer-2") }))).toBe("COA_IDENTITY");
    expect(codeOf(() => verifyCoa(cert, { ...IDENTITY, boxId: fixtureHash("box-2") }))).toBe("COA_IDENTITY");
    expect(verifyCoa(cert, { ...IDENTITY, boxId: FIXTURE_BOX_ID })).toEqual(cert);
    // a self-consistent certificate signed by another key is a valid document of another issuer
    const stranger = new PrivateKey(0x2a1b).toPublicKey().toString();
    expect(issuerIdOf(stranger)).not.toBe(IDENTITY.issuerId);
    expect(() => issuerIdOf("00")).toThrow(/33 bytes of hex/);
  });

  test("fail closed on malformed documents", () => {
    const cert = issued() as unknown as Record<string, any>;
    const cases: [string, unknown][] = [
      ["not an object", null], ["an array", []],
      ["unknown field", { ...cert, extra: 1 }], ["unknown nested field", { ...cert, box: { ...cert.box, note: "x" } }],
      ["missing field", (({ check: _drop, ...box }: Record<string, any>) => ({ ...cert, box }))(cert.box as Record<string, any>)],
      ["unknown issuer field", { ...cert, issuer: { ...cert.issuer, kid: 1 } }],
      ["wrong app", { ...cert, app: "BoxSV" }], ["wrong type", { ...cert, type: "COA" }], ["wrong version", { ...cert, v: 2 }],
      ["number 0", { ...cert, number: 0 }], ["number above size", { ...cert, number: 101 }], ["fractional number", { ...cert, number: 7.5 }],
      ["size 0", { ...cert, collection: { ...cert.collection, size: 0 } }],
      ["collection id", { ...cert, collection: { ...cert.collection, id: "00" } }],
      ["decomposed name", { ...cert, collection: { ...cert.collection, name: "cafe\u0301 collection" } }],
      ["control character", { ...cert, collection: { ...cert.collection, name: "line\u000abreak" } }],
      ["empty name", { ...cert, collection: { ...cert.collection, name: "" } }],
      ["page too long", { ...cert, box: { ...cert.box, page: "x".repeat(257) } }],
      ["page empty", { ...cert, box: { ...cert.box, page: "" } }],
      ["check", { ...cert, box: { ...cert.box, check: "00" } }],
      ["genesis", { ...cert, box: { ...cert.box, genesis: "zz" } }],
      ["upgradedFrom", { ...cert, box: { ...cert.box, upgradedFrom: "1234" } }],
      ["alg", { ...cert, issuer: { ...cert.issuer, alg: "Schnorr" } }],
      ["pubkey length", { ...cert, issuer: { ...cert.issuer, pubkey: ISSUER_PUBKEY.slice(2) } }],
      ["pubkey case", { ...cert, issuer: { ...cert.issuer, pubkey: ISSUER_PUBKEY.toUpperCase() } }],
      ["sig not base64", { ...cert, issuer: { ...cert.issuer, sig: "not base64!" } }],
      ["sig empty", { ...cert, issuer: { ...cert.issuer, sig: "" } }],
    ];
    for (const [name, value] of cases) {
      expect(codeOf(() => verifyCoa(value, IDENTITY))).toBe("COA_DOCUMENT");
      expect(isCoaValid(value, IDENTITY)).toBe(false);
      void name;
    }
    // the optional field is accepted when it is a transaction id
    const upgraded = issueCoa({ ...document(), box: { ...document().box, upgradedFrom: fixtureHash("classic-tx") } }, ISSUER, IDENTITY);
    expect(verifyCoa(upgraded, IDENTITY).box.upgradedFrom).toBe(fixtureHash("classic-tx"));
    expect(codeOf(() => issueCoa({ ...document(), box: { ...document().box, genesis: "nope" } }, ISSUER, IDENTITY))).toBe("COA_DOCUMENT");
  });
});

describe("certificate of authenticity: the 1Sat ordinal inscription", () => {
  test("ordinal output: exact envelope bytes, a P2PKH lock, 1 sat; MAP OP_RETURN: 0 sats", () => {
    const cert = issued();
    const json = canonicalJson(cert);
    const ordinal = coaOrdinalScript(cert, DESTINATION);
    expect(toHex(ordinal.subarray(0, 6))).toBe("0063036f7264");
    expect(ordinal[6]).toBe(0x51);
    expect(ordinal[7]).toBe(16);
    expect(Buffer.from(ordinal.subarray(8, 24)).toString("utf8")).toBe("application/json");
    expect(ordinal[24]).toBe(0x00);
    expect(ordinal[25]).toBe(0x4d); // OP_PUSHDATA2: a certificate is longer than 255 bytes
    expect(ordinal[26]! | (ordinal[27]! << 8)).toBe(Buffer.byteLength(json));
    expect(Buffer.from(ordinal.subarray(28, 28 + Buffer.byteLength(json))).toString("utf8")).toBe(json);
    const tail = ordinal.subarray(28 + Buffer.byteLength(json));
    expect(toHex(tail)).toBe(`6876a914${DESTINATION}88ac`);
    expect(ordinal.length).toBe(28 + Buffer.byteLength(json) + 26);
    const map = coaMapScript(cert);
    expect(map[0]).toBe(0x6a);
    expect(readCoaMap(map)).toEqual({ app: "boxsv", type: "coa", v: "1", collection: IDENTITY.collectionId, number: "7", box: FIXTURE_BOX_ID, genesis: cert.box.genesis, issuer: ISSUER_PUBKEY });
    expect(map.length).toBeLessThan(1000);
    const outputs = coaOutputs(cert, DESTINATION);
    expect(outputs.map((output) => output.satoshis)).toEqual([1, 0]);
    expect(outputs[0]!.script).toEqual(ordinal);
    expect(outputs[1]!.script).toEqual(map);
    // the MAP prefix is a push, not a literal OP_RETURN script
    expect(MAP_PREFIX).toHaveLength(34);
    expect(toHex(map.subarray(1, 36))).toBe(`22${toHex(utf8(MAP_PREFIX))}`);
    expect(map[36]).toBe(0x03); // "SET"
  });

  test("read back and verified from the two output scripts alone", () => {
    const cert = issued();
    const ordinal = coaOrdinalScript(cert, DESTINATION);
    const envelope = readCoaOrdinal(ordinal);
    expect(envelope.contentType).toBe("application/json");
    expect(Buffer.from(envelope.data).toString("utf8")).toBe(canonicalJson(cert));
    expect(envelope.destinationHash160).toBe(DESTINATION);
    expect(verifyCoaInscription(ordinal, coaMapScript(cert), IDENTITY)).toEqual(cert);
    expect(verifyCoaInscription(ordinal, coaMapScript(cert), { ...IDENTITY, boxId: FIXTURE_BOX_ID })).toEqual(cert);
  });

  test("tampered inscriptions are refused: non-canonical JSON, altered MAP, wrong lock, truncated script", () => {
    const cert = issued();
    const ordinal = coaOrdinalScript(cert, DESTINATION);
    const map = coaMapScript(cert);
    const json = Buffer.from(readCoaOrdinal(ordinal).data).toString("utf8");
    const envelope = (data: Uint8Array, lock = DESTINATION): Uint8Array => concat(Uint8Array.of(0x00, 0x63, 0x03, 0x6f, 0x72, 0x64, 0x51), pushData(utf8("application/json")), Uint8Array.of(0x00), pushData(data), Uint8Array.of(0x68, 0x76, 0xa9, 0x14), fromHex(lock), Uint8Array.of(0x88, 0xac));
    const spaced = JSON.stringify({ ...cert, collection: { ...cert.collection } }, null, 1);
    expect(spaced).not.toBe(json);
    expect(codeOf(() => verifyCoaInscription(envelope(utf8(spaced)), map, IDENTITY))).toBe("COA_SCRIPT");
    // same fields, same signature, but the keys in another order: not canonical
    const reordered = JSON.stringify({ issuer: cert.issuer, box: cert.box, number: cert.number, collection: cert.collection, v: cert.v, type: cert.type, app: cert.app });
    expect(codeOf(() => verifyCoaInscription(envelope(utf8(reordered)), map, IDENTITY))).toBe("COA_SCRIPT");
    expect(codeOf(() => verifyCoaInscription(envelope(utf8(json)), map, IDENTITY))).toBe("NO ERROR");
    // the MAP output must agree field by field
    // same issuer and collection, another number: the MAP output belongs to another certificate
    const other = issueCoa({ ...document(), number: 8 }, ISSUER, IDENTITY);
    expect(readCoaMap(coaMapScript(other)).number).toBe("8");
    expect(codeOf(() => verifyCoaInscription(ordinal, coaMapScript(other), IDENTITY))).toBe("COA_SCRIPT");
    expect(codeOf(() => verifyCoaInscription(ordinal, concat(coaMapScript(cert), pushData(utf8("note")), pushData(utf8("x"))), IDENTITY))).toBe("COA_SCRIPT");
    expect(codeOf(() => verifyCoaInscription(ordinal, concat(coaMapScript(cert).subarray(0, coaMapScript(cert).length - 34), pushData(utf8("issuer")), pushData(utf8(fixtureHash("not-a-pubkey")))), IDENTITY))).toBe("COA_SCRIPT");
    // the lock must be P2PKH and the envelope exact
    expect(codeOf(() => readCoaOrdinal(concat(ordinal.subarray(0, ordinal.length - 25), Uint8Array.of(0x6a), new Uint8Array(24))))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaOrdinal(ordinal.subarray(0, ordinal.length - 1)))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaOrdinal(concat(ordinal, new Uint8Array(1))))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaOrdinal(concat(Uint8Array.of(0x00, 0x63, 0x04, 0x6f, 0x72, 0x64, 0x00), ordinal.subarray(7))))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaOrdinal(concat(Uint8Array.of(0x00, 0x63), ordinal.subarray(3))))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaOrdinal(envelope(utf8(json), "00")))).toBe("COA_SCRIPT");
    expect(codeOf(() => coaOrdinalScript(cert, "00"))).toBe("COA_SCRIPT");
    // the MAP reader accepts only pushes
    expect(codeOf(() => readCoaMap(concat(Uint8Array.of(0x6a), map.subarray(1), Uint8Array.of(0x93))))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaMap(concat(Uint8Array.of(0x6a), map.subarray(1, 10))))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaMap(ordinal))).toBe("COA_SCRIPT");
    expect(codeOf(() => readCoaMap(concat(pushData(utf8(MAP_PREFIX)), map.subarray(1))))).toBe("COA_SCRIPT");
    const odd = concat(map, pushData(utf8("lonely")));
    expect(codeOf(() => readCoaMap(odd))).toBe("COA_SCRIPT");
  });

  test("an inscription transaction can be assembled with the SDK and its fee input evaluates; nothing is broadcast", async () => {
    const cert = issued();
    const utxo = feeUtxo(20_000, 31);
    const tx = new Transaction(2, [], [], 0);
    tx.addInput({ sourceTransaction: utxo.source, sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
    for (const output of coaOutputs(cert, DESTINATION)) tx.addOutput({ satoshis: output.satoshis, lockingScript: LockingScript.fromBinary(Array.from(output.script)), change: false });
    tx.addOutput({ satoshis: 18_000, lockingScript: p2pkhLock(hash160Of(utxo.key)), change: true });
    const source = utxo.source.toHex();
    const parent = Transaction.fromHex(source);
    const unlocking = await new P2PKH().unlock(utxo.key, "all", false, 20_000, parent.outputs[0]!.lockingScript).sign(tx, 0);
    tx.inputs[0]!.unlockingScript = unlocking;
    const txHex = tx.toHex();
    expect(txHex.startsWith("02000000")).toBe(true);
    // the scripts the chain would see are the ones this module built
    const sent = Transaction.fromHex(txHex);
    expect(verifyCoaInscription(Uint8Array.from(sent.outputs[0]!.lockingScript.toBinary()), Uint8Array.from(sent.outputs[1]!.lockingScript.toBinary()), IDENTITY)).toEqual(cert);
    expect(sent.outputs.map((output) => output.satoshis)).toEqual([1, 0, 18_000]);
    const vm = verifyInVm(txHex, [source]);
    expect(vm.success).toBe(true);
    expect(vm.inputs[0]).toMatchObject({ lockBytes: 25 });
  });
});
