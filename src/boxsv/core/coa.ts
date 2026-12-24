import { BSM, PrivateKey, PublicKey, Signature, Utils } from "@bsv/sdk";
import { canonicalJson, canonicalSha256, concat, fromHex, isHex32, pushData, sha256, toHex, utf8 } from "./bytes";

// Certificate of Authenticity (design/issue42/G2.md section 7): a standard 1Sat ordinal (pointer) plus a
// MAP OP_RETURN. Build and verify only: nothing here broadcasts, and no network is touched.
//
//   ordinal output (1 sat): OP_0 OP_IF "ord" OP_1 "application/json" OP_0 <canonical JSON> OP_ENDIF <P2PKH lock>
//   MAP output (0 sat):     OP_RETURN <MAP prefix> "SET" app boxsv type coa v 1 collection <id> number <n>
//                                  box <boxId> genesis <txid> issuer <pubkey>
//
// The signed message is the canonical JSON (bytes.ts canonicalJson) of the certificate WITHOUT the
// signature: { app, type, v, collection, number, box, issuer: { alg, pubkey } }. The signature is a
// Bitcoin Signed Message (BSM) signature by the issuer's key, and SHA-256(BoxSV/issuer/v1 || public key) must equal the
// issuerId compiled into the collection's contract, so the signer is pinned by the template, not by
// the certificate. The card is a reference: selling it does not sell the Box.
//
// The design names the JSON fields; their sub-formats below are this wallet's reading and are not
// part of the compiled contract (no cross-language gate exists for the CoA yet).

export const COA_APP = "boxsv";
export const COA_TYPE = "coa";
export const COA_VERSION = 1;
export const COA_ALG = "BSM";
export const MAP_PREFIX = "1PuTtyMgzazYtGnHrFvfVjCB9yRCZr4kh1";
export const COA_CONTENT_TYPE = "application/json";

export class CoaError extends Error {
  readonly code: "COA_DOCUMENT" | "COA_IDENTITY" | "COA_SIGNATURE" | "COA_SCRIPT";
  constructor(code: "COA_DOCUMENT" | "COA_IDENTITY" | "COA_SIGNATURE" | "COA_SCRIPT", message: string) {
    super(`CoA: ${message}`);
    this.code = code;
  }
}

export interface CoaCollection {
  /** The collection's id as compiled into the contract. */
  id: string;
  name: string;
  size: number;
}

export interface CoaBox {
  id: string;
  /** The transaction that created the Box (deposit or import). */
  genesis: string;
  /** Where the certificate page lives. A pointer, never the content itself. */
  page: string;
  /** SHA-256 of the canonical content manifest this certificate attests. */
  check: string;
  /** An imported Classic Box only: the Classic transaction it was upgraded from. */
  upgradedFrom?: string;
}

export interface CoaDocument {
  app: typeof COA_APP;
  type: typeof COA_TYPE;
  v: typeof COA_VERSION;
  collection: CoaCollection;
  number: number;
  box: CoaBox;
}

export interface CoaIssuer {
  alg: typeof COA_ALG;
  /** Compressed public key, 33 bytes of hex. */
  pubkey: string;
  /** BSM signature over the signed message, base64. */
  sig: string;
}

export interface CertificateOfAuthenticity extends CoaDocument {
  issuer: CoaIssuer;
}

/** What a verifier pins per collection: the compiled identity (state.ts TemplatePin). */
export interface CoaIdentity {
  issuerId: string;
  collectionId: string;
}

function isHex(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value);
}

function exactKeys(value: Record<string, unknown>, allowed: string[], what: string): void {
  const keys = Object.keys(value).sort();
  const wanted = [...allowed].sort();
  const required = wanted.filter((key) => !key.endsWith("?")).map((key) => key.replace(/\?$/, ""));
  const optional = wanted.filter((key) => key.endsWith("?")).map((key) => key.replace(/\?$/, ""));
  for (const key of keys) if (!required.includes(key) && !optional.includes(key)) throw new CoaError("COA_DOCUMENT", `${what} has an unknown field ${key}`);
  for (const key of required) if (!keys.includes(key)) throw new CoaError("COA_DOCUMENT", `${what} is missing ${key}`);
}

function text(value: unknown, what: string, min: number, max: number): string {
  if (typeof value !== "string" || value.length < min || value.length > max || value.normalize("NFKC") !== value || /[\u0000-\u001f]/.test(value)) {
    throw new CoaError("COA_DOCUMENT", `${what} must be ${min}..${max} characters, composed form, no control characters`);
  }
  return value;
}

/** Validates a certificate's document fields; throws on anything unknown or malformed. */
export function validateCoa(value: unknown): CertificateOfAuthenticity {
  return validate(value, true);
}

/** validateCoa with the signature check switched off: the shape an issuer validates before it signs. */
function validate(value: unknown, signed: boolean): CertificateOfAuthenticity {
  const cert = value as Partial<CertificateOfAuthenticity> | null;
  if (!cert || typeof cert !== "object" || Array.isArray(cert)) throw new CoaError("COA_DOCUMENT", "a certificate is a JSON object");
  exactKeys(cert as unknown as Record<string, unknown>, ["app", "type", "v", "collection", "number", "box", "issuer"], "the certificate");
  if (cert.app !== COA_APP || cert.type !== COA_TYPE || cert.v !== COA_VERSION) throw new CoaError("COA_DOCUMENT", `app, type and version must be ${COA_APP}, ${COA_TYPE}, ${COA_VERSION}`);
  const collection = cert.collection as Partial<CoaCollection> | undefined;
  if (!collection || typeof collection !== "object") throw new CoaError("COA_DOCUMENT", "collection is required");
  exactKeys(collection as unknown as Record<string, unknown>, ["id", "name", "size"], "collection");
  if (!isHex(collection.id, 32)) throw new CoaError("COA_DOCUMENT", "collection.id must be 32 bytes of hex");
  if (!Number.isSafeInteger(collection.size) || (collection.size as number) < 1) throw new CoaError("COA_DOCUMENT", "collection.size must be a positive integer");
  text(collection.name, "collection.name", 1, 64);
  if (!Number.isSafeInteger(cert.number) || (cert.number as number) < 1 || (cert.number as number) > (collection.size as number)) {
    throw new CoaError("COA_DOCUMENT", "number must be 1..collection.size");
  }
  const box = cert.box as Partial<CoaBox> | undefined;
  if (!box || typeof box !== "object") throw new CoaError("COA_DOCUMENT", "box is required");
  exactKeys(box as unknown as Record<string, unknown>, ["id", "genesis", "page", "check", "upgradedFrom?"], "box");
  if (!isHex(box.id, 32)) throw new CoaError("COA_DOCUMENT", "box.id must be 32 bytes of hex");
  if (!isHex(box.genesis, 32)) throw new CoaError("COA_DOCUMENT", "box.genesis must be a transaction id");
  text(box.page, "box.page", 1, 256);
  if (!isHex(box.check, 32)) throw new CoaError("COA_DOCUMENT", "box.check must be 32 bytes of hex");
  if (box.upgradedFrom !== undefined && !isHex(box.upgradedFrom, 32)) throw new CoaError("COA_DOCUMENT", "box.upgradedFrom must be a transaction id");
  const issuer = cert.issuer as Partial<CoaIssuer> | undefined;
  if (!issuer || typeof issuer !== "object") throw new CoaError("COA_DOCUMENT", "issuer is required");
  exactKeys(issuer as unknown as Record<string, unknown>, ["alg", "pubkey", "sig"], "issuer");
  if (issuer.alg !== COA_ALG) throw new CoaError("COA_DOCUMENT", `issuer.alg must be ${COA_ALG}`);
  if (!isHex(issuer.pubkey, 33)) throw new CoaError("COA_DOCUMENT", "issuer.pubkey must be a 33-byte compressed public key");
  if (signed && (typeof issuer.sig !== "string" || !/^[A-Za-z0-9+/]{87,88}={0,2}$/.test(issuer.sig))) throw new CoaError("COA_DOCUMENT", "issuer.sig must be a base64 BSM signature");
  return cert as CertificateOfAuthenticity;
}

/** Collection identity §2.1: ASCII domain followed by the compressed public key. */
export function issuerIdOf(pubkeyHex: string): string {
  if (!isHex(pubkeyHex, 33)) throw new CoaError("COA_IDENTITY", "the issuer public key must be 33 bytes of hex");
  return toHex(sha256(concat(utf8("BoxSV/issuer/v1"), fromHex(pubkeyHex))));
}

/** The signed message: canonical JSON of the certificate with the signature removed. */
export function coaMessage(cert: CertificateOfAuthenticity): Uint8Array {
  const { sig: _sig, ...issuer } = validateCoa(cert).issuer;
  const { issuer: _issuer, ...document } = cert;
  return utf8(canonicalJson({ ...document, issuer }));
}

export function coaMessageHex(cert: CertificateOfAuthenticity): string {
  return toHex(coaMessage(cert));
}

/** Issues a certificate. The key must hash to the given issuer identity, else nothing is signed. */
export function issueCoa(document: CoaDocument, issuerKey: PrivateKey, identity: CoaIdentity): CertificateOfAuthenticity {
  if (!/^[0-9a-f]{64}$/.test(document?.box?.genesis ?? "")) throw new CoaError("COA_DOCUMENT", "box.genesis must be a transaction id");
  const pubkey = issuerKey.toPublicKey().toString();
  if (issuerIdOf(pubkey) !== identity.issuerId) throw new CoaError("COA_IDENTITY", "the issuer key does not hash to the compiled issuer id");
  if (document.collection.id !== identity.collectionId) throw new CoaError("COA_IDENTITY", "the certificate's collection is not the compiled one");
  const cert = validate({ ...document, issuer: { alg: COA_ALG, pubkey, sig: "" } }, false);
  cert.issuer.sig = BSM.sign(Utils.toArray(canonicalJson({ ...document, issuer: { alg: COA_ALG, pubkey } }), "utf8"), issuerKey, "base64") as string;
  return validateCoa(cert);
}

/**
 * Verifies a certificate as received (parsed JSON): shape, the pinned collection identity, that the
 * signer is the compiled issuer, and the signature. Returns the validated certificate.
 */
export function verifyCoa(value: unknown, identity: CoaIdentity & { boxId?: string }): CertificateOfAuthenticity {
  const cert = validateCoa(value);
  if (cert.collection.id !== identity.collectionId) throw new CoaError("COA_IDENTITY", "the certificate's collection is not the compiled one");
  if (identity.boxId !== undefined && cert.box.id !== identity.boxId) throw new CoaError("COA_IDENTITY", "the certificate is for another Box");
  if (issuerIdOf(cert.issuer.pubkey) !== identity.issuerId) throw new CoaError("COA_IDENTITY", "the certificate is not signed by the compiled issuer");
  const message = coaMessage(cert);
  const publicKey = PublicKey.fromString(cert.issuer.pubkey);
  const signature = Signature.fromCompact(cert.issuer.sig, "base64");
  if (!BSM.verify(Array.from(message), signature, publicKey)) throw new CoaError("COA_SIGNATURE", "issuer signature verification failed");
  return cert;
}

/** True when the certificate verifies against the pinned identity; false for anything else. */
export function isCoaValid(value: unknown, identity: CoaIdentity & { boxId?: string }): boolean {
  try { verifyCoa(value, identity); return true; } catch { return false; }
}

/** The digest a receipt or a listing may quote for a certificate: SHA-256 of the signed message. */
export function coaDigest(cert: CertificateOfAuthenticity): string {
  return canonicalSha256(certWithoutSignature(cert));
}

function certWithoutSignature(cert: CertificateOfAuthenticity): unknown {
  const { issuer, ...document } = validateCoa(cert);
  return { ...document, issuer: { alg: issuer.alg, pubkey: issuer.pubkey } };
}

/** The exact JSON inscribed: the whole certificate, canonical. */
export function coaInscriptionJson(cert: CertificateOfAuthenticity): string {
  return canonicalJson(validateCoa(cert));
}

function pushText(text: string): Uint8Array {
  return pushData(utf8(text));
}

/** The 1-sat ordinal output script of the design: envelope, then a P2PKH lock. */
export function coaOrdinalScript(cert: CertificateOfAuthenticity, destinationHash160: string): Uint8Array {
  if (!isHex(destinationHash160, 20)) throw new CoaError("COA_SCRIPT", "the destination must be a 20-byte hash160");
  const json = utf8(coaInscriptionJson(cert));
  return concat(
    Uint8Array.of(0x00, 0x63), // OP_0 OP_IF
    Uint8Array.of(0x03, 0x6f, 0x72, 0x64), // "ord"
    Uint8Array.of(0x51), // OP_1
    pushText(COA_CONTENT_TYPE),
    Uint8Array.of(0x00), // OP_0: data follows
    pushData(json),
    Uint8Array.of(0x68), // OP_ENDIF
    Uint8Array.of(0x76, 0xa9, 0x14), fromHex(destinationHash160), Uint8Array.of(0x88, 0xac),
  );
}

/** The MAP OP_RETURN output script that indexes the card (0 sats). */
export function coaMapScript(cert: CertificateOfAuthenticity): Uint8Array {
  const c = validateCoa(cert);
  return concat(
    Uint8Array.of(0x6a), // OP_RETURN
    pushText(MAP_PREFIX), pushText("SET"),
    pushText("app"), pushText(c.app), pushText("type"), pushText(c.type), pushText("v"), pushText(String(c.v)),
    pushText("collection"), pushText(c.collection.id), pushText("number"), pushText(String(c.number)),
    pushText("box"), pushText(c.box.id), pushText("genesis"), pushText(c.box.genesis), pushText("issuer"), pushText(c.issuer.pubkey),
  );
}

export interface CoaOutput {
  satoshis: number;
  script: Uint8Array;
}

/** The two outputs of an inscription transaction, in order: the ordinal (1 sat), then MAP (0 sat). */
export function coaOutputs(cert: CertificateOfAuthenticity, destinationHash160: string): CoaOutput[] {
  return [{ satoshis: 1, script: coaOrdinalScript(cert, destinationHash160) }, { satoshis: 0, script: coaMapScript(cert) }];
}

export interface OrdinalEnvelope {
  contentType: string;
  data: Uint8Array;
  destinationHash160: string;
}

/** Reads an ordinal output script strictly: exactly the envelope above and a 25-byte P2PKH lock. */
export function readCoaOrdinal(script: Uint8Array): OrdinalEnvelope {
  const fail = (why: string): never => { throw new CoaError("COA_SCRIPT", `not a CoA ordinal output: ${why}`); };
  if (script.length < 60 || script[0] !== 0x00 || script[1] !== 0x63 || script[2] !== 0x03 || toHex(script.subarray(3, 6)) !== "6f7264") return fail("missing OP_0 OP_IF \"ord\"");
  let at = 6;
  if (script[at++] !== 0x51) return fail("missing OP_1");
  const typeLength = script[at++];
  if (typeLength !== COA_CONTENT_TYPE.length || Buffer.from(script.subarray(at, at + typeLength)).toString("utf8") !== COA_CONTENT_TYPE) return fail(`content type is not ${COA_CONTENT_TYPE}`);
  at += typeLength;
  if (script[at++] !== 0x00) return fail("missing OP_0 before the data");
  // one push for the JSON: OP_PUSHDATA1 or OP_PUSHDATA2 only (a CoA is never under 256 bytes)
  const opcode = script[at++];
  let length: number;
  if (opcode === 0x4c) { length = script[at++]!; if (length < 76) return fail("non-canonical push"); }
  else if (opcode === 0x4d) { length = script[at]! | (script[at + 1]! << 8); at += 2; if (length < 256) return fail("non-canonical push"); }
  else return fail("the JSON must be one OP_PUSHDATA push");
  if (at + length + 1 + 25 !== script.length) return fail("trailing or missing bytes");
  const data = script.subarray(at, at + length);
  at += length;
  if (script[at++] !== 0x68) return fail("missing OP_ENDIF");
  if (script[at] !== 0x76 || script[at + 1] !== 0xa9 || script[at + 2] !== 0x14 || script[at + 23] !== 0x88 || script[at + 24] !== 0xac) return fail("the lock is not P2PKH");
  return { contentType: COA_CONTENT_TYPE, data: new Uint8Array(data), destinationHash160: toHex(script.subarray(at + 3, at + 23)) };
}

/** Reads the MAP OP_RETURN: OP_RETURN, the MAP prefix, SET, then key/value pairs. */
export function readCoaMap(script: Uint8Array): Record<string, string> {
  const fail = (why: string): never => { throw new CoaError("COA_SCRIPT", `not a CoA MAP output: ${why}`); };
  if (script[0] !== 0x6a) return fail("missing OP_RETURN");
  const pushes: Uint8Array[] = [];
  let at = 1;
  while (at < script.length) {
    const opcode = script[at++]!;
    let length: number;
    if (opcode > 0 && opcode <= 0x4b) length = opcode;
    else if (opcode === 0x4c) length = script[at++]!;
    else if (opcode === 0x4d) { length = script[at]! | (script[at + 1]! << 8); at += 2; }
    else return fail("only push opcodes are allowed");
    if (at + length > script.length) return fail("truncated push");
    pushes.push(script.subarray(at, at + length));
    at += length;
  }
  const text = (push: Uint8Array) => Buffer.from(push).toString("utf8");
  if (pushes.length < 3 || text(pushes[0]!) !== MAP_PREFIX || text(pushes[1]!) !== "SET") return fail("missing the MAP prefix and SET");
  const pairs = pushes.slice(2);
  if (pairs.length % 2 !== 0) return fail("keys without values");
  const fields: Record<string, string> = {};
  for (let i = 0; i < pairs.length; i += 2) fields[text(pairs[i]!)] = text(pairs[i + 1]!);
  return fields;
}

/**
 * Verifies a CoA from the two output scripts alone, as a chain reader would: the ordinal's JSON is
 * canonical, it verifies against the pinned identity, and the MAP fields agree with it.
 */
export function verifyCoaInscription(ordinalScript: Uint8Array, mapScript: Uint8Array, identity: CoaIdentity & { boxId?: string }): CertificateOfAuthenticity {
  const envelope = readCoaOrdinal(ordinalScript);
  const json = Buffer.from(envelope.data).toString("utf8");
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new CoaError("COA_SCRIPT", "the inscribed JSON does not parse"); }
  const cert = verifyCoa(value, identity);
  if (canonicalJson(cert) !== json) throw new CoaError("COA_SCRIPT", "the inscribed JSON is not canonical");
  const map = readCoaMap(mapScript);
  const expected: Record<string, string> = {
    app: cert.app, type: cert.type, v: String(cert.v), collection: cert.collection.id, number: String(cert.number),
    box: cert.box.id, genesis: cert.box.genesis, issuer: cert.issuer.pubkey,
  };
  for (const [key, field] of Object.entries(expected)) {
    if (map[key] !== field) throw new CoaError("COA_SCRIPT", `the MAP field ${key} does not match the certificate`);
  }
  if (Object.keys(map).length !== Object.keys(expected).length) throw new CoaError("COA_SCRIPT", "the MAP output carries fields the certificate does not");
  return cert;
}
