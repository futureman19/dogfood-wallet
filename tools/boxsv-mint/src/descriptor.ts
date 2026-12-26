// The collection descriptor: the file bsv-vault-box `vault/qps2/collection.js` writes
// (`boxsv-qps2-collection` v1; design/issue42/collection-identity.md). This module reads one, checks
// every field against the rules the protocol defines, derives `boxId(n)` the way the protocol does, and
// hands the wallet core the pin (`loadTemplate`) so the compiled artifact is checked byte for byte.
//
// Nothing here is a network read or a key. A descriptor names PUBLIC facts only: the issuer identity
// (a public key's hash, or a test label), the collection's name and size, the ids and the template hash.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, concat, fromHex, isHex32, sha256, toHex, utf8, writeLe } from "../../../src/boxsv/core/bytes";
import { loadTemplate, type BoxTemplate, type TemplatePin } from "../../../src/boxsv/core/state";

export const DESCRIPTOR_FORMAT = "boxsv-qps2-collection";
export const DESCRIPTOR_VERSION = 1;
/** The compiled contract inside this repository: read from disk, never from a network. */
export const ARTIFACT_FILE = "testdata/boxsv/qps2box.json";

const TAG_ISSUER = utf8("BoxSV/issuer/v1");
const TAG_TEST_ISSUER = utf8("BoxSV/test-issuer/v1");
const TAG_COLLECTION = utf8("BoxSV/collection/v1");
const TAG_BOX = utf8("BoxSV/box/v1");

/** The release layout the protocol established from the artifact bytes (collection.js OFFSETS). */
export const RELEASE_OFFSETS = { network: 117, issuerId: 119, collectionId: 152, boxId: 185, genesisState: 217, codeRegionBytes: 36992 } as const;
const MAX_SIZE = 0xffffffff;
const MAX_TEXT = 256;
const NETWORK_NUMBER: Record<string, number> = { "00": 0, "01": 1, "02": 2 };
export const NETWORK_NAME: Record<number, string> = { 0: "fixture", 1: "testnet", 2: "mainnet" };

/**
 * The launch collection as the owner decided it (D7/D8; launch terms of 2026-12-23): 201 Boxes, mainnet,
 * named `BoxSV Country`. Its descriptor CANNOT exist before the owner creates the BoxSV issuer identity
 * key, so this tool never invents its ids: it only knows what is decided, to say plainly what is missing.
 */
export const LAUNCH_COLLECTION = { name: "BoxSV Country", size: 201, network: "02" } as const;
export const NO_DESCRIPTOR_MESSAGE =
  `a collection descriptor is required (--descriptor <file>). The launch collection "${LAUNCH_COLLECTION.name}" (${LAUNCH_COLLECTION.size} Boxes, mainnet) ` +
  "has NO descriptor yet: its issuerId derives from the owner's BoxSV issuer identity key, which does not exist " +
  "(dogfood-wallet tools/issuer-key creates it; the owner runs it himself). This tool does not guess an id.";

export type DescriptorCode =
  | "DESCRIPTOR_FORMAT" | "DESCRIPTOR_FIELD" | "DESCRIPTOR_IDENTITY" | "DESCRIPTOR_NETWORK" | "DESCRIPTOR_TEMPLATE" | "DESCRIPTOR_BOX";

export class DescriptorRefused extends Error {
  readonly code: DescriptorCode;
  constructor(code: DescriptorCode, message: string) {
    super(message);
    this.name = "DescriptorRefused";
    this.code = code;
  }
}

function refuse(code: DescriptorCode, message: string): never {
  throw new DescriptorRefused(code, message);
}

export interface DescriptorIssuerKey { kind: "key"; publicKey: string }
export interface DescriptorIssuerTest { kind: "test"; label: string }
export interface DescriptorIssuerFixture { kind: "fixture"; issuerId: string; collectionId: string }
export type DescriptorIssuer = DescriptorIssuerKey | DescriptorIssuerTest | DescriptorIssuerFixture;

export interface CollectionDescriptor {
  format: typeof DESCRIPTOR_FORMAT;
  version: typeof DESCRIPTOR_VERSION;
  label: string;
  network: string;
  issuer: DescriptorIssuer;
  issuerId: string;
  collectionId: string;
  name: string;
  size: number;
  maskedTemplateHash: string;
  classicPin: string;
  artifactMd5: string;
  offsets: { network: number; issuerId: number; collectionId: number; boxId: number; genesisState: number; codeRegionBytes: number };
  sampleBoxIds: { n: number; boxId: string }[];
}

/** A descriptor checked against the protocol's rules, with its Box IDs derivable and its template loaded. */
export interface LoadedCollection {
  readonly descriptor: CollectionDescriptor;
  /** 00 fixture, 01 testnet, 02 mainnet, as the wallet policy's number. */
  readonly network: number;
  readonly label: string;
  readonly name: string;
  readonly size: number;
  readonly issuerId: string;
  readonly collectionId: string;
  readonly maskedTemplateHash: string;
  readonly artifactMd5: string;
  readonly issuerKind: DescriptorIssuer["kind"];
  readonly template: BoxTemplate;
  /** boxId(n) for 1 <= n <= size; refuses any other n. */
  boxId(n: number): string;
}

export const repoRoot = resolveRepoRoot();
function resolveRepoRoot(): string {
  // tools/boxsv-mint/src/descriptor.ts -> the repository root
  return join(import.meta.dir, "..", "..", "..");
}

export function artifactText(): string {
  return readFileSync(join(repoRoot, ARTIFACT_FILE), "utf8");
}

// ---- the derivations (collection-identity.md section 2), as the protocol tool computes them --------------
export const issuerIdOfKey = (publicKey: string): string => toHex(sha256(TAG_ISSUER, fromHex(publicKey)));
export const issuerIdOfTestLabel = (label: string): string => toHex(sha256(TAG_TEST_ISSUER, utf8(label)));
export const collectionIdOf = (issuerId: string, name: string, size: number): string =>
  toHex(sha256(TAG_COLLECTION, fromHex(issuerId), utf8(name), writeLe(BigInt(size), 4)));
export const boxIdOf = (collectionId: string, n: number): string => toHex(sha256(TAG_BOX, fromHex(collectionId), writeLe(BigInt(n), 4)));

/** A 33-byte compressed secp256k1 public key: prefix 02 or 03, and x a point of the curve (collection.js checkPublicKey). */
export function checkPublicKey(publicKey: unknown): string {
  if (typeof publicKey !== "string" || publicKey.length !== 66 || !/^[0-9a-f]+$/.test(publicKey)) refuse("DESCRIPTOR_FIELD", "issuer.publicKey must be a 33-byte compressed public key as 66 lowercase hex digits");
  if (publicKey.slice(0, 2) !== "02" && publicKey.slice(0, 2) !== "03") refuse("DESCRIPTOR_FIELD", "issuer.publicKey must be a COMPRESSED public key: prefix 02 or 03");
  const P = (1n << 256n) - (1n << 32n) - 977n;
  const pow = (a: bigint, e: bigint, m: bigint): bigint => { let r = 1n; for (a %= m; e > 0n; e >>= 1n, a = a * a % m) if (e & 1n) r = r * a % m; return r; };
  const x = BigInt(`0x${publicKey.slice(2)}`);
  const rhs = (x * x % P * x + 7n) % P;
  if (pow(rhs, (P - 1n) / 2n, P) !== 1n) refuse("DESCRIPTOR_FIELD", "issuer.publicKey is not a point of the secp256k1 curve");
  return publicKey;
}

/** A name or a test label: NFC, no leading or trailing whitespace, no control characters, 1..256 bytes of UTF-8 (collection.js checkText). */
function checkText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0 || utf8(value).length > MAX_TEXT) refuse("DESCRIPTOR_FIELD", `${what} must be 1 to ${MAX_TEXT} bytes of UTF-8`);
  if (value !== value.normalize("NFC")) refuse("DESCRIPTOR_FIELD", `${what} must be in Unicode NFC: its UTF-8 bytes are hashed`);
  if (value !== value.trim()) refuse("DESCRIPTOR_FIELD", `${what} must not begin or end with whitespace: its UTF-8 bytes are hashed`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) refuse("DESCRIPTOR_FIELD", `${what} must not contain control characters`);
  return value;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], what: string): void {
  const have = Object.keys(value).sort();
  const want = [...keys].sort();
  if (have.length !== want.length || have.some((key, i) => key !== want[i])) {
    const missing = want.filter((key) => !have.includes(key));
    const unknown = have.filter((key) => !want.includes(key));
    refuse("DESCRIPTOR_FORMAT", `${what} must have exactly the fields ${want.join(", ")}${missing.length ? `; missing: ${missing.join(", ")}` : ""}${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}`);
  }
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Checks a descriptor against every rule collection.js derives or asserts, and loads the pinned template.
 * `artifact` is the compiled contract this repository carries; the descriptor must name exactly its md5.
 */
export function loadDescriptor(text: string, artifact: string): LoadedCollection {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return refuse("DESCRIPTOR_FORMAT", "the descriptor is not JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("DESCRIPTOR_FORMAT", "the descriptor is not a JSON object");
  const d = value as Record<string, unknown>;
  exactKeys(d, ["format", "version", "label", "network", "issuer", "issuerId", "collectionId", "name", "size", "maskedTemplateHash", "classicPin", "artifactMd5", "offsets", "sampleBoxIds"], "the descriptor");
  if (d.format !== DESCRIPTOR_FORMAT || d.version !== DESCRIPTOR_VERSION) refuse("DESCRIPTOR_FORMAT", `not a ${DESCRIPTOR_FORMAT} v${DESCRIPTOR_VERSION} descriptor`);
  // a plain object lookup would accept "constructor" or "toString": the network is exactly one of the three codes
  if (typeof d.network !== "string" || !/^(00|01|02)$/.test(d.network)) refuse("DESCRIPTOR_NETWORK", "network must be 00 (fixture), 01 (testnet) or 02 (mainnet)");
  const network = NETWORK_NUMBER[d.network]!;
  if (typeof d.label !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(d.label)) refuse("DESCRIPTOR_FIELD", "label must match /^[a-z0-9][a-z0-9-]{0,39}$/");
  const name = checkText(d.name, "name");
  if (!Number.isInteger(d.size) || (d.size as number) < 1 || (d.size as number) > MAX_SIZE) refuse("DESCRIPTOR_FIELD", `size must be an integer from 1 to 2^32-1 (${MAX_SIZE})`);
  const size = d.size as number;
  if (!isHex32(d.issuerId)) refuse("DESCRIPTOR_FIELD", "issuerId must be 32 bytes of hex");
  if (!isHex32(d.collectionId)) refuse("DESCRIPTOR_FIELD", "collectionId must be 32 bytes of hex");
  if (!isHex32(d.maskedTemplateHash)) refuse("DESCRIPTOR_FIELD", "maskedTemplateHash must be 32 bytes of hex");
  if (d.classicPin !== d.maskedTemplateHash) refuse("DESCRIPTOR_FIELD", "classicPin must equal maskedTemplateHash");
  if (typeof d.artifactMd5 !== "string" || !/^[0-9a-f]{32}$/.test(d.artifactMd5)) refuse("DESCRIPTOR_FIELD", "artifactMd5 must be the md5 of the compiled contract, 32 hex digits");

  // the stored input `issuer`: which identities may exist on which network
  if (!d.issuer || typeof d.issuer !== "object") refuse("DESCRIPTOR_FIELD", "issuer is required: { kind: key | test | fixture, ... }");
  const issuer = d.issuer as Record<string, unknown>;
  let issuerKind: DescriptorIssuer["kind"];
  let expectedIssuerId: string;
  if (issuer.kind === "test") {
    exactKeys(issuer, ["kind", "label"], "issuer");
    if (network === 2) refuse("DESCRIPTOR_NETWORK", "a TEST issuer identity is valid on network 00 and 01 only: network 02 (mainnet) needs the owner's issuer identity key");
    issuerKind = "test";
    expectedIssuerId = issuerIdOfTestLabel(checkText(issuer.label, "issuer.label"));
  } else if (issuer.kind === "key") {
    exactKeys(issuer, ["kind", "publicKey"], "issuer");
    issuerKind = "key";
    expectedIssuerId = issuerIdOfKey(checkPublicKey(issuer.publicKey));
  } else if (issuer.kind === "fixture") {
    exactKeys(issuer, ["kind", "issuerId", "collectionId"], "issuer");
    if (network !== 0) refuse("DESCRIPTOR_NETWORK", "the lib.js fixture constants are accepted on network 00 only");
    if (!isHex32(issuer.issuerId) || !isHex32(issuer.collectionId)) refuse("DESCRIPTOR_FIELD", "issuer.issuerId and issuer.collectionId must be 32 bytes of hex");
    issuerKind = "fixture";
    if (issuer.issuerId !== d.issuerId) refuse("DESCRIPTOR_IDENTITY", "issuerId: the fixture's stored issuerId differs from issuer.issuerId");
    expectedIssuerId = d.issuerId;
  } else {
    return refuse("DESCRIPTOR_FIELD", `issuer.kind must be key, test or fixture, not ${String(issuer.kind)}`);
  }
  if (d.issuerId !== expectedIssuerId) refuse("DESCRIPTOR_IDENTITY", `issuerId ${d.issuerId} is not what the stored issuer input derives (${expectedIssuerId})`);

  // collectionId derives from (issuerId, name, size) for every kind but the fixture
  const expectedCollectionId = issuerKind === "fixture" ? (d.collectionId as string) : collectionIdOf(d.issuerId, name, size);
  if (d.collectionId !== expectedCollectionId) refuse("DESCRIPTOR_IDENTITY", `collectionId ${d.collectionId} is not what (issuerId, name, size) derive (${expectedCollectionId})`);

  // the release layout: offsets as the protocol established them from the bytes
  if (!d.offsets || typeof d.offsets !== "object") refuse("DESCRIPTOR_FIELD", "offsets is required");
  if (!same(d.offsets, RELEASE_OFFSETS)) refuse("DESCRIPTOR_TEMPLATE", `offsets must be the release layout ${JSON.stringify(RELEASE_OFFSETS)}`);

  // the sample Box IDs: derived for key and test issuers, the suite's literal for the fixture
  const deriveBox = (n: number): { n: number; boxId: string } => ({ n, boxId: boxIdOf(d.collectionId as string, n) });
  const expectedSamples = issuerKind === "fixture" ? d.sampleBoxIds : size === 1 ? [deriveBox(1)] : [deriveBox(1), deriveBox(size)];
  if (!Array.isArray(d.sampleBoxIds) || d.sampleBoxIds.length === 0) refuse("DESCRIPTOR_FIELD", "sampleBoxIds must be a non-empty list of { n, boxId }");
  for (const sample of d.sampleBoxIds as { n: unknown; boxId: unknown }[]) {
    if (!Number.isInteger(sample?.n) || !isHex32(sample?.boxId)) refuse("DESCRIPTOR_FIELD", "every sampleBoxIds entry needs an integer n and a 32-byte hex boxId");
  }
  if (!same(d.sampleBoxIds, expectedSamples)) refuse("DESCRIPTOR_IDENTITY", `sampleBoxIds are not what the collection derives: ${JSON.stringify(expectedSamples)}`);

  // the compiled contract: the pin is the descriptor's own (md5, network, ids, masked template hash)
  const pin: TemplatePin = { artifactMd5: d.artifactMd5 as string, network, issuerId: d.issuerId, collectionId: d.collectionId, maskedTemplateHash: d.maskedTemplateHash };
  let template: BoxTemplate;
  try {
    template = loadTemplate(artifact, pin);
  } catch (error) {
    refuse("DESCRIPTOR_TEMPLATE", `the compiled contract this repository carries does not match the descriptor: ${(error as Error).message}. (artifact: ${ARTIFACT_FILE})`);
  }
  if (template.codeRegion.length !== RELEASE_OFFSETS.codeRegionBytes || template.offsets.boxId !== RELEASE_OFFSETS.boxId
    || template.offsets.issuerId !== RELEASE_OFFSETS.issuerId || template.offsets.collectionId !== RELEASE_OFFSETS.collectionId) {
    refuse("DESCRIPTOR_TEMPLATE", "the compiled contract's literal offsets are not the release layout the descriptor names");
  }

  const descriptor: CollectionDescriptor = {
    format: DESCRIPTOR_FORMAT, version: DESCRIPTOR_VERSION, label: d.label as string, network: d.network as string,
    issuer: issuer as unknown as DescriptorIssuer, issuerId: d.issuerId, collectionId: d.collectionId, name, size,
    maskedTemplateHash: d.maskedTemplateHash, classicPin: d.classicPin as string, artifactMd5: d.artifactMd5 as string,
    offsets: RELEASE_OFFSETS, sampleBoxIds: d.sampleBoxIds as CollectionDescriptor["sampleBoxIds"],
  };
  const samples = new Map((d.sampleBoxIds as { n: number; boxId: string }[]).map((sample) => [sample.n, sample.boxId]));
  return {
    ...descriptor, descriptor, network, issuerKind, template,
    boxId(n: number): string {
      if (!Number.isInteger(n) || n < 1 || n > size) refuse("DESCRIPTOR_BOX", `Box #${String(n)} is not a Box of "${name}": the collection has ${size} Box${size === 1 ? "" : "es"} (1..${size})`);
      if (issuerKind === "fixture") {
        const literal = samples.get(n);
        // collection-identity.md 2.6: the fixture's Box IDs are the suite's literals, not derived by the rule
        if (literal === undefined) refuse("DESCRIPTOR_BOX", `Box #${n}: the fixture collection's Box IDs are the lib.js literals (not derived by boxId(n)); only ${[...samples.keys()].map((k) => `#${k}`).join(", ")} ${samples.size === 1 ? "is" : "are"} known`);
        return literal;
      }
      return boxIdOf(descriptor.collectionId, n);
    },
  };
}

export function loadDescriptorFile(path: string): LoadedCollection {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return refuse("DESCRIPTOR_FORMAT", `the descriptor file ${path} cannot be read`); }
  return loadDescriptor(text, artifactText());
}
