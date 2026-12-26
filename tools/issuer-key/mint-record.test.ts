import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECORD_FORMAT, certificateDocuments, collectionIdOf, boxIdOf, loadMintRecord, parseMintRecord, RecordError } from "./mint-record";
import { fixtureJson, fixtureRecord, hash } from "./test/record";

// The public mint record and the two derivations the tool needs. The expected values are the ones
// published in bsv-vault-box design/issue42/collection-identity.md section 7 (computed there with
// Python's hashlib from the rules, not ported from any tool), and the sample Box IDs of the committed
// descriptor vault/qps2/artifacts/collections/g3-testnet.json.

function sentence(action: () => unknown): string {
  try { action(); return "NO ERROR"; } catch (error) { return error instanceof RecordError ? error.message : `OTHER: ${String(error)}`; }
}

describe("collection identity derivations (collection-identity.md sections 2.3 and 2.4)", () => {
  const G3_TEST_ISSUER = "c588e9c3efbea7445e8a72908670506aeb7d3c4f35a409ce9396f17e1c93980a";
  const G3_TESTNET_COLLECTION = "47981964fd629511d9bec0b66dcaf6b80ae57119455e75526e778c8007c0f64b";

  test("reproduce the published worked examples", () => {
    // the test identity of the rehearsal collection (section 2.2), written out from the rule
    expect(hash("BoxSV/test-issuer/v1g3-test")).toBe(G3_TEST_ISSUER);
    expect(collectionIdOf(G3_TEST_ISSUER, "Genesis (testnet rehearsal)", 201)).toBe(G3_TESTNET_COLLECTION);
    expect(boxIdOf(G3_TESTNET_COLLECTION, 1)).toBe("a569bb06ccfad7c08d34ff84edc690ba187524c41226ad491d037fe179315550");
    expect(boxIdOf(G3_TESTNET_COLLECTION, 201)).toBe("f22de376d9e3902405c390ef25a5b46083de3c9c25e88ae6494f591cce3727b2");
    // the generator key's issuer ID with "example", 7, and its Box #7
    const issuer = "42549e7ddbc7385f576011cf867bc044510804268116ef37a6b84c5385810b4f";
    const collection = collectionIdOf(issuer, "example", 7);
    expect(collection).toBe("c231595442c1866b1747c74e3caf2a616900be1a97be7d8f6417171c4d1b3c67");
    expect(boxIdOf(collection, 7)).toBe("60bf974c2cbe4d0b94bef4f58107dafa7dcee07361b619625ed89ec9b02afa90");
  });

  test("the size is part of the collection identity and n = 0 is never a Box", () => {
    const issuer = hash("BoxSV/issuer/v1disposable");
    // "...rehearsal" ‖ 201 is not "...rehearsal0" ‖ 20 (section 2)
    expect(collectionIdOf(issuer, "Genesis (testnet rehearsal)", 201)).not.toBe(collectionIdOf(issuer, "Genesis (testnet rehearsal)0", 20));
    const collection = collectionIdOf(issuer, "BoxSV Country", 201);
    const ids = new Set(Array.from({ length: 201 }, (_, i) => boxIdOf(collection, i + 1)));
    expect(ids.size).toBe(201);
    expect(ids.has(boxIdOf(collection, 0))).toBe(false);
    expect(boxIdOf(collection, 0x7fffffff)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the public mint record (boxsv-mint-record/v1)", () => {
  const issuer = hash("BoxSV/issuer/v1disposable");

  test("a consistent record parses, and its certificate documents are in Box order", () => {
    const record = fixtureRecord(issuer, { size: 3 });
    const parsed = parseMintRecord(fixtureJson(record));
    expect(parsed).toEqual(record);
    expect(parsed.format).toBe(RECORD_FORMAT);
    const documents = certificateDocuments({ ...parsed, boxes: [...parsed.boxes].reverse() });
    expect(documents.map(document => document.number)).toEqual([1, 2, 3]);
    for (const document of documents) {
      expect(document).toMatchObject({ app: "boxsv", type: "coa", v: 1, collection: { id: parsed.collection.collectionId, name: "BoxSV Country", size: 3 } });
      const box = parsed.boxes[document.number - 1]!;
      expect(document.box).toEqual({ id: box.boxId, genesis: box.genesis, page: box.page, check: box.manifest });
    }
    // an imported Classic Box carries its provenance; a plain Box has no such field at all
    const imported = { ...record, boxes: [{ ...record.boxes[0]!, upgradedFrom: hash("classic") }, ...record.boxes.slice(1)] };
    const [first, second] = certificateDocuments(parseMintRecord(fixtureJson(imported)));
    expect(first!.box.upgradedFrom).toBe(hash("classic"));
    expect("upgradedFrom" in second!.box).toBe(false);
    // the entries may be listed in any order: the record keeps the file's order, the documents are sorted
    const reversed = parseMintRecord(fixtureJson({ ...record, boxes: [...record.boxes].reverse() }));
    expect(reversed.boxes).toEqual([...record.boxes].reverse());
    expect(certificateDocuments(reversed).map(document => document.number)).toEqual([1, 2, 3]);
  });

  test("every inconsistency is refused with one plain sentence", () => {
    const good = fixtureRecord(issuer, { size: 3 });
    const withBox = (index: number, patch: Record<string, unknown>): unknown => ({ ...good, boxes: good.boxes.map((box, i) => (i === index ? { ...box, ...patch } : box)) });
    const cases: [string, () => unknown, RegExp][] = [
      ["not JSON", () => parseMintRecord("{"), /is not valid: it is not JSON/],
      ["not an object", () => parseMintRecord("[]"), /the record must be an object/],
      ["another format", () => parseMintRecord(fixtureJson({ ...good, format: "boxsv-mint-record/v2" })), /format must be boxsv-mint-record\/v1/],
      ["an unknown field", () => parseMintRecord(fixtureJson({ ...good, note: "x" })), /the record has an unknown field note\.$/],
      ["an unknown field carrying an escape sequence", () => parseMintRecord(fixtureJson({ ...good, "\u001b[31mred": "x" })), /the record has an unknown field \(\d+ characters\)\.$/],
      ["an unknown field that is not an identifier", () => parseMintRecord(fixtureJson({ ...good, "a note!": "x" })), /the record has an unknown field \(7 characters\)\.$/],
      ["a name with a bidirectional override", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, name: "BoxSV\u202ECountry" } })), /collection\.name must be/],
      ["a missing field", () => { const { boxes: _drop, ...rest } = good; return parseMintRecord(fixtureJson(rest)); }, /the record is missing boxes/],
      ["an unknown network", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, network: "03" } })), /collection.network must be 00, 01 or 02/],
      ["a short issuer ID", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, issuerId: "00" } })), /collection.issuerId must be 32 bytes/],
      ["a short template hash", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, maskedTemplateHash: "abc" } })), /maskedTemplateHash must be 32 bytes/],
      ["size zero", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, size: 0 }, boxes: [] })), /collection.size must be an integer from 1 to/],
      ["an empty name", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, name: "" } })), /collection.name must be/],
      ["a decomposed name", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, name: "Cafe\u0301" } })), /collection.name must be/],
      ["a name with edge whitespace", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, name: " BoxSV Country" } })), /collection.name must be/],
      ["a collection ID that does not recompute", () => parseMintRecord(fixtureJson({ ...good, collection: { ...good.collection, collectionId: hash("another") } })), /collectionId is not the one derived/],
      ["a Box missing (fewer entries than the size)", () => parseMintRecord(fixtureJson({ ...good, boxes: good.boxes.slice(1) })), /size is 3 but the record lists 2/],
      ["a Box listed twice", () => parseMintRecord(fixtureJson({ ...good, boxes: [good.boxes[0]!, good.boxes[0]!, good.boxes[2]!] })), /Box #1 is listed twice/],
      ["a Box number out of range", () => parseMintRecord(fixtureJson(withBox(1, { n: 4 }))), /n must be an integer from 1 to 3/],
      ["a boxId that is not the derivation", () => parseMintRecord(fixtureJson(withBox(1, { boxId: hash("not derived") }))), /Box #2: boxId is not the one derived/],
      ["a swapped boxId", () => parseMintRecord(fixtureJson(withBox(1, { boxId: good.boxes[2]!.boxId }))), /Box #2: boxId is not the one derived/],
      ["a genesis that is not a transaction id", () => parseMintRecord(fixtureJson(withBox(0, { genesis: "zz" }))), /Box #1: genesis must be 32 bytes/],
      ["a manifest that is not 32 bytes", () => parseMintRecord(fixtureJson(withBox(0, { manifest: "00" }))), /Box #1: manifest must be 32 bytes/],
      ["a seal that is neither null nor a transaction id", () => parseMintRecord(fixtureJson(withBox(0, { seal: "pending" }))), /Box #1: seal \(null when unknown\) must be 32 bytes/],
      ["an empty page", () => parseMintRecord(fixtureJson(withBox(0, { page: "" }))), /Box #1: page must be 1..256 characters/],
      ["an unknown Box field", () => parseMintRecord(fixtureJson(withBox(0, { note: 1 }))), /a Box entry has an unknown field note/],
      ["a missing Box field", () => { const { manifest: _drop, ...box } = good.boxes[0]!; return parseMintRecord(fixtureJson({ ...good, boxes: [box, ...good.boxes.slice(1)] })); }, /a Box entry is missing manifest/],
      ["an upgradedFrom that is not a transaction id", () => parseMintRecord(fixtureJson(withBox(0, { upgradedFrom: "1234" }))), /Box #1: upgradedFrom must be 32 bytes/],
    ];
    for (const [label, action, expected] of cases) {
      const actual = sentence(action);
      expect(actual).toMatch(expected);
      expect(actual.startsWith("Refused: ")).toBe(true);
      // a sentence carries public data from the file only as numbers or the tool's own words: nothing that acts on a terminal
      expect(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/.test(actual)).toBe(false);
      void label;
    }
  });

  test("the file is read only; a missing or oversized path is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "mint-record-"));
    try {
      const path = join(dir, "record.json");
      const record = fixtureRecord(issuer, { size: 2 });
      writeFileSync(path, fixtureJson(record));
      const before = readFileSync(path);
      expect(loadMintRecord(path)).toEqual(record);
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(sentence(() => loadMintRecord(join(dir, "missing.json")))).toBe("Refused: the mint record file cannot be read.");
      expect(sentence(() => loadMintRecord(dir))).toBe("Refused: the mint record file cannot be read.");
      writeFileSync(join(dir, "huge.json"), "x".repeat(8 * 1024 * 1024 + 1));
      expect(sentence(() => loadMintRecord(join(dir, "huge.json")))).toBe("Refused: the mint record file cannot be read.");
      expect(readdirSync(dir).sort()).toEqual(["huge.json", "record.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
