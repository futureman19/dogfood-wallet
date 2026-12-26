// The public content-manifest file of the Boxes, format `boxsv-mint-content/v1` (defined by this tool).
//
// WHAT THE PROTOCOL DEFINES: a sealed Box carries `contentRef` = SHA-256 of the canonical manifest of
// what is inside this seal, and `contentRef` must be non-zero (G2.md section 2 and section 4; VAULT-0005
// `seal`). WHAT IT DOES NOT DEFINE: which files a Box lists, and how the manifest is canonicalised. The
// earlier ordinary-seal line has its own manifest (VAULT-0003 draw-at-open pack tables, `manifest.js` in
// bsv-vault-box) and it is NOT reused here. The format below is this tool's definition, an engineering
// decision the owner may overrule; WHAT goes into a launch Box's manifest is an open product question.
//
//   manifest(n) = canonicalJson({ "collectionId": <hex32>, "number": n,
//                                 "files": [ { "bytes": B, "path": P, "sha256": H }, ... sorted by path ] })
//   contentRef(n) = SHA-256(utf8(manifest(n)))
//
// `canonicalJson` is the wallet core's (bytes.ts): no whitespace, keys sorted, integers only. The
// collectionId and the Box number are inside the hashed manifest, so the same files committed for
// another Box or another collection can never share a contentRef. The file holds sha256 VALUES: the
// tool does not read the art files.
import { readFileSync } from "node:fs";
import { canonicalJson, isHex32, sha256, toHex, utf8 } from "../../../src/boxsv/core/bytes";

export const CONTENT_FORMAT = "boxsv-mint-content";
export const CONTENT_VERSION = 1;

export type ContentCode = "CONTENT_FORMAT" | "CONTENT_FIELD" | "CONTENT_BOX";

export class ContentRefused extends Error {
  readonly code: ContentCode;
  constructor(code: ContentCode, message: string) {
    super(message);
    this.name = "ContentRefused";
    this.code = code;
  }
}

function refuse(code: ContentCode, message: string): never {
  throw new ContentRefused(code, message);
}

export interface ContentFile {
  /** POSIX relative path inside the Box, no `..`, no leading slash, no duplicate. */
  path: string;
  /** SHA-256 of the file's bytes, 64 lowercase hex digits. */
  sha256: string;
  bytes: number;
}

export interface ContentEntry {
  n: number;
  /** A human name for the Box (metadata: NOT inside the hashed manifest). */
  label: string;
  files: ContentFile[];
  note?: string;
}

export interface ContentDocument {
  format: typeof CONTENT_FORMAT;
  version: typeof CONTENT_VERSION;
  collection: { collectionId: string; label?: string; name?: string };
  /** Ascending by n, no duplicate. */
  boxes: ContentEntry[];
  note?: string;
}

export interface LoadedContent {
  readonly document: ContentDocument;
  /** SHA-256 of the file's exact bytes: recorded in the plan, so the plan names the content it was built from. */
  readonly fileSha256: string;
  readonly entries: ReadonlyMap<number, ContentEntry>;
  /** The entry of Box n, or a refusal that names the Box. */
  entryOf(n: number): ContentEntry;
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], what: string): void {
  for (const key of required) if (!(key in value)) refuse("CONTENT_FIELD", `${what} is missing the field "${key}"`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) refuse("CONTENT_FIELD", `${what} has an unknown field "${key}"`);
}

function checkPath(path: unknown): string {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) refuse("CONTENT_FIELD", "every file needs a path of 1..512 characters");
  if (path.includes("\\") || path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..") || /[\u0000-\u001f\u007f]/.test(path)) {
    refuse("CONTENT_FIELD", `the path ${JSON.stringify(path)} must be a clean POSIX relative path (no backslash, no leading slash, no empty, "." or ".. segment)`);
  }
  return path;
}

/** The hashed manifest of one Box, as the rule at the top of this file defines it. */
export function manifestJson(collectionId: string, entry: ContentEntry): string {
  const files = [...entry.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => ({ bytes: file.bytes, path: file.path, sha256: file.sha256 }));
  return canonicalJson({ collectionId, files, number: entry.n });
}

/** contentRef of Box n: SHA-256 of the canonical manifest. */
export function contentRefOf(collectionId: string, entry: ContentEntry): string {
  return toHex(sha256(utf8(manifestJson(collectionId, entry))));
}

export function parseContent(text: string): LoadedContent {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return refuse("CONTENT_FORMAT", "the content file is not JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("CONTENT_FORMAT", "the content file is not a JSON object");
  const doc = value as Record<string, unknown>;
  exactKeys(doc, ["format", "version", "collection", "boxes"], ["note"], "the content file");
  if (doc.format !== CONTENT_FORMAT || doc.version !== CONTENT_VERSION) refuse("CONTENT_FORMAT", `not a ${CONTENT_FORMAT} v${CONTENT_VERSION} file`);
  if (!doc.collection || typeof doc.collection !== "object") refuse("CONTENT_FIELD", "collection is required: { collectionId, label?, name? }");
  const collection = doc.collection as Record<string, unknown>;
  exactKeys(collection, ["collectionId"], ["label", "name"], "collection");
  if (!isHex32(collection.collectionId)) refuse("CONTENT_FIELD", "collection.collectionId must be 32 bytes of hex: the content file names the collection it was made for");
  if (collection.label !== undefined && typeof collection.label !== "string") refuse("CONTENT_FIELD", "collection.label must be a string");
  if (collection.name !== undefined && typeof collection.name !== "string") refuse("CONTENT_FIELD", "collection.name must be a string");
  if (!Array.isArray(doc.boxes) || doc.boxes.length === 0) refuse("CONTENT_FIELD", "boxes must be a non-empty list");
  const entries = new Map<number, ContentEntry>();
  for (const raw of doc.boxes as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object") refuse("CONTENT_FIELD", "every boxes entry must be an object");
    exactKeys(raw, ["n", "label", "files"], ["note"], `boxes entry ${JSON.stringify(raw.n ?? "?")}`);
    if (!Number.isInteger(raw.n) || (raw.n as number) < 1) refuse("CONTENT_FIELD", "every boxes entry needs an integer n >= 1");
    const n = raw.n as number;
    if (entries.has(n)) refuse("CONTENT_BOX", `Box #${n} is listed twice in the content file: a Box has one manifest`);
    if (typeof raw.label !== "string" || raw.label.length === 0 || raw.label.length > 256) refuse("CONTENT_BOX", `Box #${n}: label must be 1..256 characters`);
    if (raw.note !== undefined && typeof raw.note !== "string") refuse("CONTENT_BOX", `Box #${n}: note must be a string`);
    if (!Array.isArray(raw.files) || raw.files.length === 0) {
      refuse("CONTENT_BOX", `Box #${n}: a manifest lists at least one file (an empty manifest would seal a Box with nothing committed inside it)`);
    }
    const paths = new Set<string>();
    const files: ContentFile[] = (raw.files as Record<string, unknown>[]).map((file) => {
      if (!file || typeof file !== "object") refuse("CONTENT_BOX", `Box #${n}: every file must be an object { path, sha256, bytes }`);
      exactKeys(file, ["path", "sha256", "bytes"], [], `Box #${n} file ${JSON.stringify(file.path ?? "?")}`);
      const path = checkPath(file.path);
      if (paths.has(path)) refuse("CONTENT_BOX", `Box #${n}: the path ${JSON.stringify(path)} is listed twice`);
      paths.add(path);
      if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) refuse("CONTENT_BOX", `Box #${n}, ${path}: sha256 must be 64 lowercase hex digits`);
      if (!Number.isSafeInteger(file.bytes) || (file.bytes as number) < 0) refuse("CONTENT_BOX", `Box #${n}, ${path}: bytes must be a non-negative safe integer`);
      return { path, sha256: file.sha256, bytes: file.bytes as number };
    });
    entries.set(n, { n, label: raw.label, files, ...(raw.note !== undefined ? { note: raw.note } : {}) });
  }
  const document: ContentDocument = {
    format: CONTENT_FORMAT, version: CONTENT_VERSION,
    collection: { collectionId: collection.collectionId, ...(collection.label !== undefined ? { label: collection.label as string } : {}), ...(collection.name !== undefined ? { name: collection.name as string } : {}) },
    boxes: [...entries.values()].sort((a, b) => a.n - b.n),
    ...(doc.note !== undefined ? { note: doc.note as string } : {}),
  };
  return {
    document, fileSha256: toHex(sha256(utf8(text))), entries,
    entryOf(n: number): ContentEntry {
      const entry = entries.get(n);
      if (!entry) refuse("CONTENT_BOX", `Box #${n}: the content file has no manifest entry for this Box. Nothing is built for it`);
      return entry;
    },
  };
}

export function loadContentFile(path: string): LoadedContent {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return refuse("CONTENT_FORMAT", `the content file ${path} cannot be read`); }
  return parseContent(text);
}
