import { randomBytes } from "node:crypto";
import { canonicalJson, fromHex, isHex32, sha256, toHex, utf8, zero } from "./bytes";
import { BackupError, KDF_ITERATIONS, KDF_NAME, checkIterations, deriveKey, destroyKey, newSalt, open, seal, type Sealed } from "./kdf";
import { LamportPrivateKey, publicElements } from "./lamport";
import { SHARE_THRESHOLD, SHARE_TOTAL, combineKey, splitKey, type Share } from "./shares";

// Encrypted backup of a Box's current Lamport private key (design/issue42/G2.md "the verified backup a
// sale requires").
//
// A backup file never holds a secret in the clear. Inside its AES-256-GCM ciphertext is the canonical
// JSON of the 16,384 secret bytes. The sealing key is
//   mode "password": PBKDF2-HMAC-SHA-256(password, salt, 600,000 iterations), or
//   mode "shares":   a random key split 2-of-3 by Shamir (shares.ts); any 2 custodians restore it.
//                    By default a share travels in the clear (one share reveals nothing), so the
//                    custodians recover a Box whose password was forgotten. With a password the
//                    shares are sealed too (the strict variant): restoring then needs the password
//                    AND any 2 custodians. A password backup and a shared backup of the same key can
//                    coexist: the key ID is public and names the key both of them restore.
// The file carries the key ID in the clear (it is public) so a wallet can pick the right backup unopened.
//
// restoreKey proves its own result: the restored public elements must hash to the file's key ID, else
// the key is destroyed and nothing is returned. proveBackupInFreshContext goes further: the restore
// runs in a Worker that holds nothing of the wallet's, and returns only the key ID it computed there.

export const BACKUP_FORMAT = "boxsv-lamport-backup";
export const SHARE_FORMAT = "boxsv-lamport-backup-sealed-share";
/** A share that travels in the clear: one share reveals nothing, any 2 rebuild the backup key. */
export const PLAIN_SHARE_FORMAT = "boxsv-lamport-backup-share";
const PAYLOAD_FORMAT = "boxsv-lamport-private-key";

export interface KdfParams {
  name: typeof KDF_NAME;
  iterations: number;
  salt: string;
}

export interface LamportBackupFile {
  format: typeof BACKUP_FORMAT;
  version: 1;
  /** Public: the key this backup restores. */
  keyId: string;
  mode: "password" | "shares";
  /** The password KDF of this file; null when the key is a Shamir secret (each share has its own KDF). */
  kdf: KdfParams | null;
  cipher: "aes-256-gcm";
  /** The private key payload, sealed under the backup key. */
  sealed: Sealed;
  threshold?: 2;
  total?: 3;
  /** Mode "shares" only: how the shares travel, so the app knows whether to ask for a password. */
  shareKind?: "plain" | "sealed";
  created: string;
}

export interface SealedShareFile {
  format: typeof SHARE_FORMAT;
  version: 1;
  keyId: string;
  index: number;
  kdf: KdfParams;
  cipher: "aes-256-gcm";
  /** The 32-byte share, sealed under the password with its own salt (the strict variant). */
  sealed: Sealed;
}

export interface PlainShareFile {
  format: typeof PLAIN_SHARE_FORMAT;
  version: 1;
  keyId: string;
  index: number;
  /** The 32-byte Shamir share in the clear. */
  value: string;
}

export type ShareFile = PlainShareFile | SealedShareFile;

export function isPlainShare(share: ShareFile): share is PlainShareFile {
  return share.format === PLAIN_SHARE_FORMAT;
}

export interface BackupOptions {
  /** Lower only for tests; a real backup uses the default. */
  iterations?: number;
  now?: () => string;
}

export interface SharedBackup {
  backup: LamportBackupFile;
  shares: ShareFile[];
}

/** The slice of Bun's Worker this module uses (the DOM-flavoured global type has no event emitter). */
interface FreshWorker {
  postMessage(data: unknown): void;
  terminate(): number;
  addEventListener(type: string, listener: (event: never) => void): void;
}

export interface RestoreProof {
  keyId: string;
  expectedKeyId: string;
  verified: true;
  /** "fresh": restored in a separate context that never held a wallet secret. "same": this context. */
  context: "fresh" | "same";
  restoredAt: string;
}

const isHex = (value: unknown, length: number): value is string => typeof value === "string" && value.length === length * 2 && /^[0-9a-f]+$/.test(value);

/** A file carries exactly the fields of its format: anything else is refused, not ignored. */
function exactKeys(value: Record<string, unknown>, allowed: string[], what: string): void {
  const keys = Object.keys(value).sort();
  const wanted = [...allowed].sort();
  if (keys.length !== wanted.length || keys.some((key, i) => key !== wanted[i])) {
    throw new BackupError("BACKUP_SEALED", `${what} has ${keys.find((key) => !wanted.includes(key)) ? "an unknown field" : "missing fields"}`);
  }
}

function exactSealed(sealed: unknown): void {
  if (!sealed || typeof sealed !== "object") throw new BackupError("BACKUP_SEALED", "the backup's sealed record is malformed");
  exactKeys(sealed as Record<string, unknown>, ["iv", "ciphertext", "tag"], "the sealed record");
}

function kdfParams(iterations: number): KdfParams {
  checkIterations(iterations);
  return { name: KDF_NAME, iterations, salt: toHex(newSalt()) };
}

/** The plaintext that gets sealed: canonical JSON, so the ciphertext depends on nothing but the key. */
function payload(keyId: string, secrets: Uint8Array): Uint8Array {
  return utf8(canonicalJson({ format: PAYLOAD_FORMAT, keyId, secrets: toHex(secrets), version: 1 }));
}

function checkKdf(kdf: KdfParams): void {
  if (!kdf || typeof kdf !== "object") throw new BackupError("BACKUP_SEALED", "the backup's KDF parameters are malformed");
  exactKeys(kdf as unknown as Record<string, unknown>, ["name", "iterations", "salt"], "the KDF record");
  if (kdf.name !== KDF_NAME || !isHex(kdf.salt, 16)) throw new BackupError("BACKUP_SEALED", "the backup's KDF parameters are malformed");
  checkIterations(kdf.iterations);
}

function checkSealed(sealed: Sealed): void {
  if (!sealed || typeof sealed !== "object") throw new BackupError("BACKUP_SEALED", "the backup's sealed record is malformed");
  exactSealed(sealed);
  if (!isHex(sealed.iv, 12) || !isHex(sealed.tag, 16) || !isHex(sealed.ciphertext, sealed.ciphertext.length / 2) || sealed.ciphertext.length === 0) {
    throw new BackupError("BACKUP_SEALED", "the backup's sealed record is malformed");
  }
}

/** Parses a backup file as it came from disk or a message. Unknown versions and shapes fail closed. */
export function parseBackup(text: string): LamportBackupFile {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new BackupError("BACKUP_SEALED", "the backup is not JSON"); }
  const backup = value as Partial<LamportBackupFile> | null;
  if (!backup || backup.format !== BACKUP_FORMAT || backup.version !== 1) throw new BackupError("BACKUP_SEALED", `not a ${BACKUP_FORMAT} version 1 file`);
  if (!isHex(backup.keyId, 32)) throw new BackupError("BACKUP_SEALED", "the backup's key id is malformed");
  if (backup.cipher !== "aes-256-gcm") throw new BackupError("BACKUP_SEALED", "unknown backup cipher");
  checkSealed(backup.sealed as Sealed);
  if (backup.mode === "password") {
    exactKeys(backup as unknown as Record<string, unknown>, ["format", "version", "keyId", "mode", "kdf", "cipher", "sealed", "created"], "the backup");
    if (backup.kdf === null) throw new BackupError("BACKUP_SEALED", "a password backup names its KDF");
    checkKdf(backup.kdf as KdfParams);
  } else if (backup.mode === "shares") {
    exactKeys(backup as unknown as Record<string, unknown>, ["format", "version", "keyId", "mode", "kdf", "cipher", "sealed", "created", "threshold", "total", "shareKind"], "the backup");
    if (backup.kdf !== null || backup.threshold !== SHARE_THRESHOLD || backup.total !== SHARE_TOTAL) throw new BackupError("BACKUP_SEALED", "a shared backup is 2-of-3 and carries no KDF");
    if (backup.shareKind !== "plain" && backup.shareKind !== "sealed") throw new BackupError("BACKUP_SEALED", "a shared backup says whether its shares are plain or sealed");
  } else {
    throw new BackupError("BACKUP_SEALED", "unknown backup mode");
  }
  return backup as LamportBackupFile;
}

/** Any share file: dispatched on its format, so a plain share and a sealed share never swap roles. */
export function parseShare(text: string): ShareFile {
  let format: unknown;
  try { format = (JSON.parse(text) as { format?: unknown } | null)?.format; } catch { format = undefined; }
  return format === PLAIN_SHARE_FORMAT ? parsePlainShare(text) : parseSealedShare(text);
}

/** A share in the clear: index 1..255 and 32 bytes of hex, nothing else. */
export function parsePlainShare(text: string): PlainShareFile {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new BackupError("BACKUP_SEALED", "the share is not JSON"); }
  const share = value as Partial<PlainShareFile> | null;
  if (!share || share.format !== PLAIN_SHARE_FORMAT || share.version !== 1) throw new BackupError("BACKUP_SEALED", `not a ${PLAIN_SHARE_FORMAT} version 1 file`);
  exactKeys(share as unknown as Record<string, unknown>, ["format", "version", "keyId", "index", "value"], "the share");
  if (!isHex(share.keyId, 32) || !Number.isInteger(share.index) || (share.index as number) < 1 || (share.index as number) > 255 || !isHex(share.value, 32)) throw new BackupError("BACKUP_SHARES", "the share is malformed");
  return share as PlainShareFile;
}

export function parseSealedShare(text: string): SealedShareFile {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new BackupError("BACKUP_SEALED", "the share is not JSON"); }
  const share = value as Partial<SealedShareFile> | null;
  if (!share || share.format !== SHARE_FORMAT || share.version !== 1) throw new BackupError("BACKUP_SEALED", `not a ${SHARE_FORMAT} version 1 file`);
  if (!isHex(share.keyId, 32) || !Number.isInteger(share.index) || (share.index as number) < 1 || (share.index as number) > 255) throw new BackupError("BACKUP_SHARES", "the share is malformed");
  if (share.cipher !== "aes-256-gcm") throw new BackupError("BACKUP_SEALED", "unknown share cipher");
  exactKeys(share as unknown as Record<string, unknown>, ["format", "version", "keyId", "index", "kdf", "cipher", "sealed"], "the share");
  checkKdf(share.kdf as KdfParams);
  checkSealed(share.sealed as Sealed);
  return share as SealedShareFile;
}

/** A backup sealed by the password alone. The secret is read once and zeroed. */
export function createBackup(key: LamportPrivateKey, password: string, options: BackupOptions = {}): LamportBackupFile {
  const iterations = options.iterations ?? KDF_ITERATIONS;
  const kdf = kdfParams(iterations);
  const secrets = key.reveal();
  let sealed: Sealed;
  try {
    const backupKey = deriveKey(password, fromHex(kdf.salt), iterations);
    try { sealed = seal(backupKey, payload(key.keyId, secrets)); } finally { destroyKey(backupKey); }
  } finally {
    zero(secrets);
  }
  return { format: BACKUP_FORMAT, version: 1, keyId: key.keyId, mode: "password", kdf, cipher: "aes-256-gcm", sealed, created: (options.now ?? (() => new Date().toISOString()))() };
}

/**
 * A backup whose key exists only as 2-of-3 Shamir shares. Without a password the shares travel in
 * the clear (any 2 custodians restore); with a password each share is sealed under it too (the strict
 * variant: the password AND any 2 custodians).
 */
export function createSharedBackup(key: LamportPrivateKey, password: string | null, options: BackupOptions & { random?: (length: number) => Uint8Array } = {}): SharedBackup {
  const iterations = options.iterations ?? KDF_ITERATIONS;
  const random = options.random ?? ((length: number) => Uint8Array.from(randomBytes(length)));
  const secrets = key.reveal();
  const backupKey = random(32);
  const shares: ShareFile[] = [];
  const shareKind = password ? "sealed" : "plain";
  let sealed: Sealed;
  try {
    sealed = seal(backupKey, payload(key.keyId, secrets));
    for (const share of splitKey(backupKey, { threshold: SHARE_THRESHOLD, total: SHARE_TOTAL, random })) {
      if (!password) {
        shares.push({ format: PLAIN_SHARE_FORMAT, version: 1, keyId: key.keyId, index: share.index, value: share.value });
        continue;
      }
      const shareKdf = kdfParams(iterations);
      const shareKey = deriveKey(password, fromHex(shareKdf.salt), iterations);
      try {
        shares.push({ format: SHARE_FORMAT, version: 1, keyId: key.keyId, index: share.index, kdf: shareKdf, cipher: "aes-256-gcm", sealed: seal(shareKey, fromHex(share.value)) });
      } finally {
        destroyKey(shareKey);
      }
    }
  } finally {
    zero(secrets);
    destroyKey(backupKey);
  }
  return {
    backup: { format: BACKUP_FORMAT, version: 1, keyId: key.keyId, mode: "shares", kdf: null, cipher: "aes-256-gcm", sealed, threshold: SHARE_THRESHOLD, total: SHARE_TOTAL, shareKind, created: (options.now ?? (() => new Date().toISOString()))() },
    shares,
  };
}

/** The backup key: the password-derived key, or the Shamir secret rebuilt from plain or sealed shares. */
function backupKeyOf(backup: LamportBackupFile, password: string | null, shares: ShareFile[]): Uint8Array {
  if (backup.mode === "password") {
    if (shares.length > 0) throw new BackupError("BACKUP_SHARES", "this backup needs the password only; shares were given");
    if (!password) throw new BackupError("BACKUP_ARGUMENT", "this backup needs its password");
    return deriveKey(password, fromHex(backup.kdf!.salt), backup.kdf!.iterations);
  }
  if (shares.length < SHARE_THRESHOLD) throw new BackupError("BACKUP_SHARES", `${SHARE_THRESHOLD} ${backup.shareKind === "sealed" ? "sealed " : ""}shares are required, ${shares.length} given`);
  const chosen = shares.slice(0, SHARE_THRESHOLD);
  if (chosen.some((share) => share.format !== chosen[0]!.format)) throw new BackupError("BACKUP_SHARES", "plain and sealed shares were mixed");
  const plain = isPlainShare(chosen[0]!);
  if (!plain && backup.shareKind !== "sealed") throw new BackupError("BACKUP_SHARES", "this backup's shares are plain; sealed shares were given");
  if (plain && backup.shareKind !== "plain") throw new BackupError("BACKUP_SHARES", "this backup's shares are sealed; plain shares were given");
  if (!plain && !password) throw new BackupError("BACKUP_ARGUMENT", "these shares are sealed and need the password");
  if (plain && password) throw new BackupError("BACKUP_ARGUMENT", "these shares are plain and need no password");
  const opened: Share[] = [];
  for (const file of chosen) {
    if (file.keyId !== backup.keyId) throw new BackupError("BACKUP_SHARES", "a share belongs to another backup");
    if (isPlainShare(file)) {
      opened.push({ index: file.index, value: file.value });
      continue;
    }
    const shareKey = deriveKey(password!, fromHex(file.kdf.salt), file.kdf.iterations);
    let value: Uint8Array;
    try { value = open(shareKey, file.sealed); } finally { destroyKey(shareKey); }
    if (value.length !== 32) {
      destroyKey(value);
      throw new BackupError("BACKUP_SHARES", "a share is not 32 bytes");
    }
    opened.push({ index: file.index, value: toHex(value) });
    destroyKey(value);
  }
  return combineKey(opened, SHARE_THRESHOLD);
}

/**
 * Restores the private key. A wrong password, wrong or missing shares, a damaged file, or a key that
 * does not hash to the backup's key ID: throws and leaves no secret behind.
 */
export function restoreKey(backup: LamportBackupFile, password: string | null, shares: ShareFile[] = []): LamportPrivateKey {
  const backupKey = backupKeyOf(backup, password, shares);
  let plaintext: Uint8Array;
  try { plaintext = open(backupKey, backup.sealed); } finally { destroyKey(backupKey); }
  let secrets: Uint8Array | null = null;
  try {
    let parsed: { format?: unknown; version?: unknown; keyId?: unknown; secrets?: unknown } | null = null;
    try { parsed = JSON.parse(new TextDecoder().decode(plaintext)); } catch { parsed = null; }
    if (!parsed || parsed.format !== PAYLOAD_FORMAT || parsed.version !== 1 || parsed.keyId !== backup.keyId || !isHex(parsed.secrets, 16384)) {
      throw new BackupError("BACKUP_SEALED", "the decrypted payload is not a Lamport private key for this backup");
    }
    secrets = fromHex(parsed.secrets);
    if (toHex(sha256(publicElements(secrets))) !== backup.keyId) throw new BackupError("BACKUP_SEALED", "the restored public key does not hash to the backup's key id");
    const restored = LamportPrivateKey.fromSecrets(secrets);
    secrets = null;
    return restored;
  } finally {
    zero(plaintext);
    if (secrets) zero(secrets);
  }
}

/** Restores from file text, as a process that holds nothing else would. */
export function restoreFromText(backupText: string, password: string | null, shareTexts: string[] = []): LamportPrivateKey {
  return restoreKey(parseBackup(backupText), password, shareTexts.map(parseShare));
}

/**
 * The restore check in THIS context: restore, prove the public key hashes to the on-chain key ID,
 * destroy the key, return only the proof.
 */
export function proveBackup(backupText: string, password: string | null, expectedKeyId: string, shareTexts: string[] = [], now: () => string = () => new Date().toISOString()): RestoreProof {
  if (!isHex(expectedKeyId, 32)) throw new BackupError("BACKUP_ARGUMENT", "the on-chain key ID must be 32 bytes of hex");
  const key = restoreFromText(backupText, password, shareTexts);
  const keyId = key.keyId;
  key.destroy();
  if (keyId !== expectedKeyId) throw new BackupError("BACKUP_SEALED", "the backup restores another key than the on-chain owner key id");
  return { keyId, expectedKeyId, verified: true, context: "same", restoredAt: now() };
}

/**
 * The restore check a sale requires, in a FRESH CONTEXT: a Worker (its own JavaScript heap, none of
 * the wallet's state) receives only the backup text, the password and the share texts, restores the
 * key, reports the key ID it computed and exits. The secret is never transferred back.
 */
export async function proveBackupInFreshContext(backupText: string, password: string | null, expectedKeyId: string, shareTexts: string[] = [], options: { timeoutMs?: number; now?: () => string } = {}): Promise<RestoreProof> {
  if (!isHex(expectedKeyId, 32)) throw new BackupError("BACKUP_ARGUMENT", "the on-chain key ID must be 32 bytes of hex");
  if (typeof Worker === "undefined") throw new BackupError("BACKUP_ARGUMENT", "a fresh context needs a Worker runtime (Bun)");
  // The files are validated before anything is sent: a malformed backup never starts a worker.
  parseBackup(backupText);
  shareTexts.forEach(parseShare);
  const keyId = await new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL("./backup-worker.ts", import.meta.url).href, { type: "module" }) as unknown as FreshWorker;
    let settled = false;
    const settle = (action: () => void) => { if (!settled) { settled = true; clearTimeout(timer); worker.terminate(); action(); } };
    const timer = setTimeout(() => settle(() => reject(new BackupError("BACKUP_SEALED", "the fresh-context restore did not finish in time"))), options.timeoutMs ?? 60_000);
    worker.addEventListener("message", (event: { data?: unknown }) => {
      const reply = (event.data ?? {}) as { ok?: boolean; keyId?: unknown; error?: unknown };
      settle(() => {
        if (reply.ok && isHex(reply.keyId, 32)) resolve(reply.keyId);
        else reject(new BackupError("BACKUP_SEALED", `the fresh-context restore failed: ${String(reply.error ?? "no key id reported")}`));
      });
    });
    worker.addEventListener("error", (event: { message?: string; error?: Error }) => {
      settle(() => reject(new BackupError("BACKUP_SEALED", `the fresh-context restore failed: ${event.error?.message ?? event.message ?? "worker error"}`)));
    });
    worker.addEventListener("close", (event: { code?: number }) => {
      settle(() => reject(new BackupError("BACKUP_SEALED", `the fresh-context restore exited with code ${event.code ?? "?"} before reporting`)));
    });
    worker.postMessage({ backupText, password, shareTexts });
  });
  if (keyId !== expectedKeyId) throw new BackupError("BACKUP_SEALED", "the backup restores another key than the on-chain owner key id");
  return { keyId, expectedKeyId, verified: true, context: "fresh", restoredAt: (options.now ?? (() => new Date().toISOString()))() };
}

/** Canonical serialisation for disk or a message: two encoders write the same file. */
export function backupText(backup: LamportBackupFile): string {
  return canonicalJson(backup) + "\n";
}

export function shareText(share: ShareFile): string {
  return canonicalJson(share) + "\n";
}
