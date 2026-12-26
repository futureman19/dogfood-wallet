import { accessSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import type { PrivateKey } from "@bsv/sdk";
import { canonicalJson } from "../../src/boxsv/core/bytes";
import { COA_ALG, CoaError, issueCoa, validateCoa, verifyCoa, type CertificateOfAuthenticity, type CoaDocument, type CoaIdentity } from "../../src/boxsv/core/coa";
import { loadIdentity, withIdentity } from "./identity";
import { certificateDocuments, loadMintRecord, MAINNET, RecordError, type MintRecord } from "./mint-record";

// `sign-coa`: the owner signs the Certificates of Authenticity of one collection with his issuer identity.
// The public mint record is checked completely BEFORE the password is asked; the key exists only inside
// the withIdentity callback of identity.ts, which is the only place that opens the identity file, and it
// opens it read-only; every certificate is verified by the core's verifyCoa before anything is written;
// the bundle is created exclusively and never overwrites. Nothing here touches the network.

export const BUNDLE_FORMAT = "boxsv-coa-bundle/v1";

/** A refusal: one plain sentence that carries public data only. Nothing was written when it is thrown. */
export class Refusal extends Error {}

export interface CertificateBundle {
  format: typeof BUNDLE_FORMAT;
  /** The signer's compressed public key (33 bytes of hex). */
  issuerPubkey: string;
  issuerId: string;
  collectionId: string;
  createdAt: string;
  /** In Box order, 1 to size. */
  certificates: CertificateOfAuthenticity[];
}

export interface Signed {
  count: number;
  issuerId: string;
  collectionId: string;
  path: string;
  sha256: string;
}

/** Everything prepareSigning decided without the password. */
export interface Prepared {
  record: MintRecord;
  identityPath: string;
  pubkey: string;
  issuerId: string;
  documents: CoaDocument[];
  outPath: string;
  /** One public line, printed before the password prompt: what the owner is about to sign. */
  summary: string;
}

/** Record text on its way to a terminal: no control character (C0, DEL, C1) can act on the screen. */
export function plain(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** The line the owner reads before he types his password: the collection, the count, the network, the issuer ID (short) and the output path. */
export function aboutToSign(record: MintRecord, count: number, issuerId: string, outPath: string): string {
  const network = record.collection.network === MAINNET ? "mainnet" : `network ${record.collection.network}`;
  return `About to sign ${count} certificate${count === 1 ? "" : "s"} for "${plain(record.collection.name)}" (${network}, issuer ID ${issuerId.slice(0, 8)}...) into ${outPath}`;
}

export type Issue = (document: CoaDocument, key: PrivateKey, identity: CoaIdentity) => CertificateOfAuthenticity;

export interface SignOptions {
  /** The core's issueCoa unless a test substitutes it. */
  issue?: Issue;
  now?: () => Date;
  /** Writes the bundle into the freshly created file; a test may fail it on purpose. */
  write?: (fd: number, bytes: Buffer) => void;
  /** Removes the file this run created after a failed write; a test may make it fail on purpose. */
  unlink?: (path: string) => void;
}

// Passes the core's signature SHAPE check only (validateCoa with a real signature would verify nothing
// either: the signature is checked by BSM.verify in verifyCoa). It lets every document be validated by
// the core's own rules before the password is asked.
const PLACEHOLDER_SIGNATURE = `${"A".repeat(87)}=`;

/**
 * Reads the record and the public part of the identity and refuses, with nothing signed, when the record
 * is not mainnet (unless allowed), when its issuer ID is not the identity's, or when a Box could not be a
 * certificate. Also refuses an output path whose folder does not exist or is not writable, and one that
 * exists already, so the password is never asked for a run that cannot succeed. `summary` is the one line
 * to print before the password prompt.
 */
export function prepareSigning(recordPath: string, identityPath: string, outPath: string, allowNonMainnet = false): Prepared {
  let record: MintRecord;
  try {
    record = loadMintRecord(recordPath);
  } catch (error) {
    if (error instanceof RecordError) throw new Refusal(error.message);
    throw error;
  }
  let identity: ReturnType<typeof loadIdentity>;
  try {
    identity = loadIdentity(identityPath);
  } catch {
    throw new Refusal("Refused: the identity file cannot be read as a boxsv-issuer-identity/v1 file. Nothing was signed.");
  }
  if (record.collection.network !== MAINNET && !allowNonMainnet) {
    throw new Refusal(`Refused: the record is for network ${record.collection.network}, not mainnet (${MAINNET}). --allow-non-mainnet is for a disposable test run only. Nothing was signed.`);
  }
  if (record.collection.issuerId !== identity.issuerId) throw new Refusal("Refused: the record's issuer ID is not this identity's. Nothing was signed.");
  const documents = certificateDocuments(record);
  for (const document of documents) {
    try {
      validateCoa({ ...document, issuer: { alg: COA_ALG, pubkey: identity.pubkey, sig: PLACEHOLDER_SIGNATURE } });
    } catch (error) {
      throw new Refusal(`Refused: Box #${document.number} cannot be a certificate: ${error instanceof CoaError ? error.message : "it does not validate"}. Nothing was signed.`);
    }
  }
  const target = resolve(outPath);
  // The folder must exist and take a file, so the password is never asked for a run that cannot write.
  if (!isUsableFolder(dirname(target))) throw new Refusal(`Refused: the folder of the output file does not exist or is not writable: ${dirname(target)}. Nothing was signed.`);
  if (existsSync(target)) throw new Refusal(`Refused: ${target} already exists. Nothing was signed, nothing was overwritten.`);
  return { record, identityPath, pubkey: identity.pubkey, issuerId: identity.issuerId, documents, outPath: target, summary: aboutToSign(record, documents.length, identity.issuerId, target) };
}

/** An existing folder the process may write to. */
function isUsableFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory() && (accessSync(path, constants.W_OK), true);
  } catch {
    return false;
  }
}

/**
 * Signs one certificate per Box inside withIdentity, verifies every one against the same identity data,
 * and only then creates the bundle exclusively. Any failure leaves no file behind.
 */
export function signAndWrite(prepared: Prepared, password: Buffer, options: SignOptions = {}): Signed {
  const { record, documents, outPath } = prepared;
  const pin: CoaIdentity = { issuerId: prepared.issuerId, collectionId: record.collection.collectionId };
  const issue = options.issue ?? issueCoa;
  const certificates: CertificateOfAuthenticity[] = [];
  let opened = false;
  let current = 0;
  try {
    withIdentity(prepared.identityPath, password, key => {
      opened = true;
      for (const document of documents) {
        current = document.number;
        certificates.push(issue(document, key, pin));
      }
    });
  } catch (error) {
    if (!opened) throw new Refusal("Authentication failed: wrong password or damaged identity file. Nothing was signed, nothing was written.");
    throw new Refusal(`Refused: Box #${current} could not be signed${error instanceof CoaError ? `: ${error.message}` : ""}. Nothing was written.`);
  }
  if (certificates.length !== documents.length) throw new Refusal("Refused: not every Box produced a certificate. Nothing was written.");
  for (const [index, certificate] of certificates.entries()) {
    const document = documents[index]!;
    // One clear sentence per cause; each check is inside the try so a malformed certificate cannot escape as another error.
    try {
      const { issuer, ...signed } = certificate;
      // the signed document is exactly the one the record describes, byte for byte (canonical JSON)
      if (canonicalJson(signed) !== canonicalJson(document)) throw new Refusal(`Refused: the certificate of Box #${document.number} is not the one the record describes. Nothing was written.`);
      if (issuer.alg !== COA_ALG || issuer.pubkey !== prepared.pubkey) throw new Refusal(`Refused: the certificate of Box #${document.number} is not signed by this identity. Nothing was written.`);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(`Refused: the certificate of Box #${document.number} is not the one the record describes. Nothing was written.`);
    }
    try {
      verifyCoa(certificate, { ...pin, boxId: document.box.id });
    } catch {
      throw new Refusal(`Refused: the certificate of Box #${document.number} did not verify after signing. Nothing was written.`);
    }
  }
  const bundle: CertificateBundle = {
    format: BUNDLE_FORMAT,
    issuerPubkey: prepared.pubkey,
    issuerId: prepared.issuerId,
    collectionId: pin.collectionId,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
    certificates,
  };
  const bytes = Buffer.from(JSON.stringify(bundle, null, 2) + "\n", "utf8");
  writeExclusive(outPath, bytes, options);
  return { count: certificates.length, issuerId: prepared.issuerId, collectionId: pin.collectionId, path: outPath, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** A synchronous pause between two attempts (Atomics.wait on the main thread is allowed in Bun and node). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** What the path held when the removal stopped. */
type Removal = "removed" | "gone" | "held" | "replaced";

/** How the file this run wrote is recognised afterwards: the inode it got, its change and modification time in nanoseconds, and its size. */
interface Identity {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
}

function identityOf(stat: BigIntStats): Identity {
  return { dev: stat.dev, ino: stat.ino, ctimeNs: stat.ctimeNs, mtimeNs: stat.mtimeNs, size: stat.size };
}

function sameFile(stat: BigIntStats, id: Identity): boolean {
  return stat.dev === id.dev && stat.ino === id.ino && stat.ctimeNs === id.ctimeNs && stat.mtimeNs === id.mtimeNs && stat.size === id.size;
}

/**
 * Whether the file at the path holds the start of this run's bundle. Reading it may fail when a scanner
 * holds it without sharing; then the metadata alone decides, so the answer is "yes".
 */
function prefixOfBundle(path: string, size: bigint, bytes: Buffer): boolean {
  try {
    return readFileSync(path).equals(bytes.subarray(0, Number(size)));
  } catch {
    return true;
  }
}

/**
 * Removes the file this run created. A scanner or indexer may hold a fresh file for a moment on Windows
 * (EPERM or EBUSY), so it tries a few times with short pauses. Before EVERY attempt the path must still
 * hold that file. Device and inode alone do not say so: a replacement created right after the original
 * vanished can take the freed inode back (inode reuse, common on Linux), so the change and modification
 * times (nanoseconds) and the size are compared too, and the content when the file can be read, which
 * must be the start of the bundle. Any difference is a "replaced" file, and it is never touched; a path
 * that vanished is "gone". The check and the unlink are two calls, so a swap in the instant between them
 * is outside what a path-based API can prevent.
 */
function removeCreated(path: string, id: Identity, bytes: Buffer, unlink: SignOptions["unlink"]): Removal {
  const attempt = unlink ?? unlinkSync;
  for (let tries = 0; tries < 4; tries++) {
    const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (now === undefined) return "gone";
    if (!now.isFile() || !sameFile(now, id) || !prefixOfBundle(path, now.size, bytes)) return "replaced";
    try {
      attempt(path);
      return "removed";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
      if (tries === 3) return "held";
      pause(50);
    }
  }
  return "held";
}

/** After a failed write: what the path holds, and whether the file this run created could be removed. */
function cleanup(path: string, created: { dev: bigint; ino: bigint }, bytes: Buffer, unlink: SignOptions["unlink"]): Removal {
  const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (now === undefined) return "gone";
  // A replacement may already sit there (swapped during the write), possibly on the reused inode: the content tells.
  if (!now.isFile() || now.dev !== created.dev || now.ino !== created.ino || !prefixOfBundle(path, now.size, bytes)) return "replaced";
  return removeCreated(path, identityOf(now), bytes, unlink);
}

/** Exclusive creation (never overwrites); a failure after the file exists removes only the file this run created. */
function writeExclusive(path: string, bytes: Buffer, options: SignOptions): void {
  let fd: number | undefined;
  let created: { dev: bigint; ino: bigint } | undefined;
  try {
    try {
      fd = openSync(path, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Refusal(`Refused: ${path} appeared meanwhile. Nothing was written, nothing was overwritten.`);
      throw new Refusal(`Failed: ${path} could not be created. Nothing was written.`);
    }
    try {
      created = fstatSync(fd, { bigint: true });
      (options.write ?? writeFileSync)(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // Only the file this run created is removed, and only while the path still holds it (cleanup checks).
    const removal = created === undefined ? "gone" : cleanup(path, created, bytes, options.unlink);
    if (removal === "held") {
      throw new Refusal(`Failed: ${path} could not be written completely and the partial file could not be removed. Delete ${path} yourself before running again.`);
    }
    if (error instanceof Refusal) throw error;
    throw new Refusal(`Failed: ${path} could not be written completely; ${removal === "replaced" ? "a replacement at the path was left untouched" : "the partial file was removed"}. Nothing usable was written. Run again.`);
  }
}
