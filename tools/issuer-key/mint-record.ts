import { readFileSync, statSync } from "node:fs";
import { fromHex, isHex32, sha256, toHex, utf8, writeLe } from "../../src/boxsv/core/bytes";
import { COA_APP, COA_TYPE, COA_VERSION, type CoaDocument } from "../../src/boxsv/core/coa";

// The public mint record of a collection: `boxsv-mint-record/v1`. Nothing here is secret, nothing here
// signs, and nothing here touches the network: this file reads a public JSON document, refuses anything
// it does not understand, and recomputes the collection's identities from the published rules
// (bsv-vault-box design/issue42/collection-identity.md, sections 2.3 and 2.4). The wallet core has no
// collectionId or boxId derivation, so both live here and are tested against the published vectors.

export const RECORD_FORMAT = "boxsv-mint-record/v1";
/** `network` is `00` fixture, `01` testnet, `02` mainnet (collection identity §2.5). */
export const MAINNET = "02";
const NETWORKS = ["00", "01", "02"];
/** A record carries one entry per Box; even a large collection stays far below this. */
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;

/** A refusal of a public input: one plain sentence that carries public data only. */
export class RecordError extends Error {}

export interface MintCollection {
  network: string;
  issuerId: string;
  collectionId: string;
  name: string;
  size: number;
  maskedTemplateHash: string;
}

export interface MintBox {
  n: number;
  boxId: string;
  /** The transaction that created the Box (deposit or import genesis): the certificate's `box.genesis`. */
  genesis: string;
  /** The seal transaction, or null when the Box is not sealed yet. Record only: the certificate has no field for it. */
  seal: string | null;
  /** SHA-256 of the canonical content manifest: the certificate's `box.check`. */
  manifest: string;
  /** Where the certificate page lives: the certificate's `box.page`. */
  page: string;
  /** An imported Classic Box only: the Classic transaction it was upgraded from. */
  upgradedFrom?: string;
}

export interface MintRecord {
  format: typeof RECORD_FORMAT;
  collection: MintCollection;
  boxes: MintBox[];
}

function fail(detail: string): never {
  throw new RecordError(`Refused: the mint record is not valid: ${detail}.`);
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[], what: string): void {
  const keys = Object.keys(value);
  const unknown = keys.find(key => !required.includes(key) && !optional.includes(key));
  // A key comes from a public file and must never reach the terminal raw (an escape sequence could hide in
  // it): a plain ASCII identifier is named, anything else only by its length.
  if (unknown) fail(`${what} has an unknown field ${/^[A-Za-z0-9_]{1,40}$/.test(unknown) ? unknown : `(${unknown.length} characters)`}`);
  // A missing key is one of the tool's own names, never text from the file.
  const missing = required.find(key => !keys.includes(key));
  if (missing) fail(`${what} is missing ${missing}`);
}

/** The text rule of collection.js (collection identity §2), plus: no bidirectional override, so a name reads the same way everywhere. */
const INVISIBLE = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function hex32(value: unknown, what: string): string {
  if (!isHex32(value)) fail(`${what} must be 32 bytes of lowercase hex`);
  return value;
}

function integer(value: unknown, what: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(`${what} must be an integer from ${min} to ${max}`);
  return value as number;
}

/** The text rule of collection.js (collection identity §2): NFC, no control characters, no edge whitespace, 1..256 UTF-8 bytes; no bidirectional override either. */
function name(value: unknown, what: string): string {
  if (typeof value !== "string") fail(`${what} must be text`);
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < 1 || bytes > 256 || value.normalize("NFC") !== value || value.trim() !== value || INVISIBLE.test(value)) {
    fail(`${what} must be 1..256 bytes of NFC text without control characters, bidirectional overrides or edge whitespace`);
  }
  return value;
}

/** The shape only; the certificate's own stricter rule (coa.ts) is enforced by the core before anything is signed. */
function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 256) fail(`${what} must be 1..256 characters`);
  return value;
}

function u32(n: number): Uint8Array {
  return writeLe(BigInt(n), 4);
}

/** Collection identity §2.3: SHA-256(ascii("BoxSV/collection/v1") ‖ issuerId ‖ utf8(name) ‖ u32le(size)). */
export function collectionIdOf(issuerId: string, name: string, size: number): string {
  return toHex(sha256(utf8("BoxSV/collection/v1"), fromHex(issuerId), utf8(name), u32(size)));
}

/** Collection identity §2.4: SHA-256(ascii("BoxSV/box/v1") ‖ collectionId ‖ u32le(n)). */
export function boxIdOf(collectionId: string, n: number): string {
  return toHex(sha256(utf8("BoxSV/box/v1"), fromHex(collectionId), u32(n)));
}

/** Parses and checks a mint record from its exact text. Throws RecordError with one sentence; never throws anything else. */
export function parseMintRecord(source: string): MintRecord {
  let value: unknown;
  try { value = JSON.parse(source); } catch { fail("it is not JSON"); }
  const root = object(value, "the record");
  exactKeys(root, ["format", "collection", "boxes"], [], "the record");
  if (root.format !== RECORD_FORMAT) fail(`format must be ${RECORD_FORMAT}`);

  const c = object(root.collection, "collection");
  exactKeys(c, ["network", "issuerId", "collectionId", "name", "size", "maskedTemplateHash"], [], "collection");
  if (typeof c.network !== "string" || !NETWORKS.includes(c.network)) fail("collection.network must be 00, 01 or 02");
  const collection: MintCollection = {
    network: c.network,
    issuerId: hex32(c.issuerId, "collection.issuerId"),
    collectionId: hex32(c.collectionId, "collection.collectionId"),
    name: name(c.name, "collection.name"),
    size: integer(c.size, "collection.size", 1, 0xffffffff),
    maskedTemplateHash: hex32(c.maskedTemplateHash, "collection.maskedTemplateHash"),
  };
  if (collectionIdOf(collection.issuerId, collection.name, collection.size) !== collection.collectionId) {
    fail("collection.collectionId is not the one derived from the issuer ID, the name and the size");
  }

  if (!Array.isArray(root.boxes)) fail("boxes must be a list");
  if (root.boxes.length !== collection.size) fail(`collection.size is ${collection.size} but the record lists ${root.boxes.length} Boxes`);
  const seen = new Set<number>();
  const boxes: MintBox[] = [];
  for (const raw of root.boxes) {
    const b = object(raw, "a Box entry");
    exactKeys(b, ["n", "boxId", "genesis", "seal", "manifest", "page"], ["upgradedFrom"], "a Box entry");
    const n = integer(b.n, "a Box entry's n", 1, collection.size);
    if (seen.has(n)) fail(`Box #${n} is listed twice`);
    seen.add(n);
    const label = `Box #${n}`;
    const box: MintBox = {
      n,
      boxId: hex32(b.boxId, `${label}: boxId`),
      genesis: hex32(b.genesis, `${label}: genesis`),
      seal: b.seal === null ? null : hex32(b.seal, `${label}: seal (null when unknown)`),
      manifest: hex32(b.manifest, `${label}: manifest`),
      page: text(b.page, `${label}: page`),
    };
    if (b.upgradedFrom !== undefined) box.upgradedFrom = hex32(b.upgradedFrom, `${label}: upgradedFrom`);
    if (boxIdOf(collection.collectionId, n) !== box.boxId) fail(`${label}: boxId is not the one derived from the collection ID`);
    boxes.push(box);
  }
  let firstMissing = 1;
  while (seen.has(firstMissing)) firstMissing++;
  if (firstMissing <= collection.size) fail(`Box #${firstMissing} is missing`);
  return { format: RECORD_FORMAT, collection, boxes };
}

/** Reads a mint record file (read-only) and checks it. */
export function loadMintRecord(path: string): MintRecord {
  let source: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) throw new Error("not a record file");
    source = readFileSync(path, "utf8");
  } catch {
    throw new RecordError("Refused: the mint record file cannot be read.");
  }
  return parseMintRecord(source);
}

/** The certificate documents in Box order, exactly as the core's issueCoa signs them. */
export function certificateDocuments(record: MintRecord): CoaDocument[] {
  return [...record.boxes].sort((a, b) => a.n - b.n).map(box => ({
    app: COA_APP,
    type: COA_TYPE,
    v: COA_VERSION,
    collection: { id: record.collection.collectionId, name: record.collection.name, size: record.collection.size },
    number: box.n,
    box: {
      id: box.boxId,
      genesis: box.genesis,
      page: box.page,
      check: box.manifest,
      ...(box.upgradedFrom === undefined ? {} : { upgradedFrom: box.upgradedFrom }),
    },
  }));
}
