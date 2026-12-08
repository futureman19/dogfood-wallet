import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isHex32, sha256, toHex } from "./bytes";

// Durable one-time-key ledger (design/issue42/G1.md "Replacement, rollback and crashes").
//
// A Lamport key is used at most once, and using it reveals half of it. The rule the ledger enforces:
//   1. reserve(keyId, intentId) durably BEFORE the secret is opened. No partial grants, no retries:
//      a second reservation of the same key is refused even for the identical intent.
//   2. archive the exact signed transaction bytes durably BEFORE they are released (delivered).
//   3. from then on those bytes are retrieved, never re-signed.
//   4. a reservation that survives a crash WITHOUT bytes means the key was opened and may exist
//      somewhere: the key is burned and quarantined, never used again. If bytes survived, they are
//      kept and the key is still never used again.
//
// Same discipline as the repo's payment.lock / payment.pending.json: exclusive creation, write + fsync
// before anything depends on it, an abandoned lock is never auto-recovered, unknown state fails closed.
// Every transition happens inside one synchronous critical section under `ledger.lock`, so no two
// writers (threads or processes) interleave; the lock lives only for microseconds. A crash inside a
// critical section leaves it behind and blocks the ledger until a human takes it over explicitly.

export type LedgerState = "reserved" | "signed" | "released" | "quarantined";

export interface LedgerRecord {
  version: 1;
  keyId: string;
  intentId: string;
  state: LedgerState;
  /** Why the key can never be used again when it was burned before a clean release. */
  reason?: string;
  bytes?: { file: string; sha256: string; length: number };
  created: string;
  updated: string;
}

export interface LedgerGrant {
  readonly keyId: string;
  readonly intentId: string;
}

export interface Retrieval {
  record: LedgerRecord;
  /** The exact archived transaction bytes, when they exist and match the recorded digest. */
  bytes: Uint8Array | null;
}

export interface Recovery {
  promoted: string[];
  burned: string[];
  unresolved: string[];
  lockTakenOver: boolean;
}

export type CrashPoint = "afterReserve" | "afterBytes" | "afterSigned" | "afterRelease";
export interface LedgerOptions {
  /** Test seams: simulate process death at a transition point, leaving files exactly as a crash would. */
  crash?: Partial<Record<CrashPoint, boolean>>;
}
export interface OpenOptions extends LedgerOptions {
  /** Forensic step: take over a lock a crashed process left inside a critical section. */
  takeOverAbandonedLock?: boolean;
}

/** The simulated crash of this process. The instance is dead afterwards; open a new ledger. */
export class LedgerCrash extends Error {
  readonly point: CrashPoint;
  constructor(point: CrashPoint) {
    super(`ledger: simulated crash ${point}`);
    this.point = point;
  }
}

export class LedgerHeldError extends Error {
  readonly code = "LEDGER_HELD";
  constructor(message: string) {
    super(`REJECTED: ${message} Human forensic recovery required; never automatically retry.`);
  }
}

export class LedgerRefused extends Error {
  readonly code = "LEDGER_REFUSED";
  readonly reason: string;
  constructor(reason: string) {
    super(`REJECTED: key ledger refused: ${reason}`);
    this.reason = reason;
  }
}

function syncDirectory(dir: string): void {
  // Windows does not support fsync on directories; file fsync remains mandatory (as payment-guard.ts).
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function durableWrite(path: string, data: Uint8Array | string): void {
  const fd = openSync(path, "w", 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** Write to a temp file, fsync, rename over the target: the target name only ever names a complete file. */
function atomicWrite(dir: string, path: string, data: Uint8Array | string): void {
  const temp = `${path}.tmp-${randomUUID()}`;
  try {
    durableWrite(temp, data);
    renameSync(temp, path);
    syncDirectory(dir);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* nothing to clean */ }
    throw error;
  }
}

function parseRecord(text: string, keyId: string): LedgerRecord {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("not JSON"); }
  const record = value as Partial<LedgerRecord>;
  if (!record || record.version !== 1 || record.keyId !== keyId || typeof record.intentId !== "string"
    || !["reserved", "signed", "released", "quarantined"].includes(record.state ?? "")) throw new Error("unknown record shape");
  if ((record.state === "signed" || record.state === "released") && (typeof record.bytes?.sha256 !== "string" || !Number.isSafeInteger(record.bytes.length))) {
    throw new Error("signed record without archived bytes");
  }
  return record as LedgerRecord;
}

const INTENT_RE = /^[A-Za-z0-9._-]{8,128}$/;

export class KeyLedger {
  readonly dir: string;
  readonly recovery: Recovery;
  private readonly crash: Partial<Record<CrashPoint, boolean>>;
  private readonly unresolved = new Set<string>();
  private dead = false;
  private deadPoint: CrashPoint = "afterRelease";

  private constructor(root: string, options: OpenOptions, recovery: Recovery) {
    this.dir = join(root, "keys");
    this.crash = options.crash ?? {};
    this.recovery = recovery;
  }

  private recordPath(keyId: string): string {
    return join(this.dir, `${keyId}.json`);
  }

  private bytesPath(keyId: string, intentId: string): string {
    return join(this.dir, `${keyId}.${intentId}.tx`);
  }

  /**
   * Opens the ledger under `root` and reconciles every key a crash may have left behind. Refuses
   * (LEDGER_HELD) while an execution lock exists, unless a human passes takeOverAbandonedLock.
   */
  static open(root: string, options: OpenOptions = {}): KeyLedger {
    const recovery: Recovery = { promoted: [], burned: [], unresolved: [], lockTakenOver: false };
    const ledger = new KeyLedger(root, options, recovery);
    mkdirSync(ledger.dir, { recursive: true });
    syncDirectory(ledger.dir);
    const lock = join(ledger.dir, "ledger.lock");
    if (existsSync(lock)) {
      if (!options.takeOverAbandonedLock) throw new LedgerHeldError(`key ledger lock is present at ${lock}.`);
      unlinkSync(lock);
      syncDirectory(ledger.dir);
      recovery.lockTakenOver = true;
    }
    ledger.critical(() => {
      for (const name of readdirSync(ledger.dir)) {
        if (name === "ledger.lock" || name.includes(".tmp-")) continue;
        const keyId = name.length === 69 && name.endsWith(".json") ? name.slice(0, 64) : "";
        if (!isHex32(keyId)) continue;
        let record: LedgerRecord;
        try { record = parseRecord(readFileSync(ledger.recordPath(keyId), "utf8"), keyId); } catch (error) {
          recovery.unresolved.push(keyId);
          ledger.unresolved.add(keyId);
          continue;
        }
        if (record.state === "reserved") {
          // A reservation with no signed bytes after a restart: the key was opened and is burned.
          const bytes = ledger.readBytesFile(keyId, record.intentId);
          if (bytes) {
            ledger.write({ ...record, state: "signed", bytes: ledger.describe(keyId, record.intentId, bytes) });
            recovery.promoted.push(keyId);
          } else {
            ledger.write({ ...record, state: "quarantined", reason: "reservation without archived bytes: key burned, never used again" });
            recovery.burned.push(keyId);
          }
        } else if (record.state === "signed" || record.state === "released") {
          const bytes = ledger.readBytesFile(keyId, record.intentId);
          if (!bytes || toHex(sha256(bytes)) !== record.bytes?.sha256 || bytes.length !== record.bytes.length) {
            ledger.write({ ...record, state: "quarantined", reason: "archived signed bytes are missing or do not match: check the chain, never re-sign" });
            recovery.burned.push(keyId);
          }
        }
      }
    });
    return ledger;
  }

  private describe(keyId: string, intentId: string, bytes: Uint8Array): NonNullable<LedgerRecord["bytes"]> {
    return { file: `${keyId}.${intentId}.tx`, sha256: toHex(sha256(bytes)), length: bytes.length };
  }

  private readBytesFile(keyId: string, intentId: string): Uint8Array | null {
    try {
      const bytes = new Uint8Array(readFileSync(this.bytesPath(keyId, intentId)));
      // Signed Box transactions start with nVersion 02000000; anything else is not a retrievable transaction.
      return bytes.length > 4 && bytes[0] === 0x02 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x00 ? bytes : null;
    } catch { return null; }
  }

  private maybeCrash(point: CrashPoint): void {
    if (this.crash[point]) {
      this.dead = true;
      this.deadPoint = point;
      throw new LedgerCrash(point);
    }
  }

  private critical<T>(run: () => T): T {
    if (this.dead) throw new LedgerCrash(this.deadPoint);
    const lock = join(this.dir, "ledger.lock");
    let fd: number;
    try { fd = openSync(lock, "wx", 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new LedgerHeldError("key ledger is in use (ledger.lock present).");
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, id: randomUUID(), pid: process.pid, started: new Date().toISOString() }) + "\n");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    syncDirectory(this.dir);
    try {
      return run();
    } finally {
      // A real crash has no finally. The simulated one must not clean up either.
      if (!this.dead) {
        try { unlinkSync(lock); } finally { syncDirectory(this.dir); }
      }
    }
  }

  private read(keyId: string): LedgerRecord | null {
    if (this.unresolved.has(keyId)) throw new LedgerRefused(`record of ${keyId} is unreadable`);
    let text: string;
    try { text = readFileSync(this.recordPath(keyId), "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try { return parseRecord(text, keyId); } catch (error) {
      this.unresolved.add(keyId);
      throw new LedgerRefused(`record of ${keyId} is unreadable (${(error as Error).message})`);
    }
  }

  private write(record: LedgerRecord): void {
    atomicWrite(this.dir, this.recordPath(record.keyId), JSON.stringify({ ...record, updated: new Date().toISOString() }) + "\n");
  }

  private static checkKey(keyId: string): void {
    if (!isHex32(keyId)) throw new LedgerRefused("keyId must be 32 bytes of hex");
  }

  private static checkIntent(intentId: string): void {
    if (typeof intentId !== "string" || !INTENT_RE.test(intentId)) throw new LedgerRefused("intentId must be 8..128 characters [A-Za-z0-9._-]");
  }

  /**
   * Atomically and durably reserves the key for one intent. MUST complete before the secret is opened.
   * Refused for any existing record of the key, whatever its state, and for the identical intent too.
   */
  reserve(keyId: string, intentId: string): LedgerGrant {
    KeyLedger.checkKey(keyId);
    KeyLedger.checkIntent(intentId);
    return this.critical(() => {
      const existing = this.read(keyId);
      if (existing) {
        throw new LedgerRefused(`key ${keyId} is already ${existing.state} for intent ${existing.intentId}; a one-time key is never reserved twice`);
      }
      const record: LedgerRecord = { version: 1, keyId, intentId, state: "reserved", created: new Date().toISOString(), updated: new Date().toISOString() };
      atomicWrite(this.dir, this.recordPath(keyId), JSON.stringify(record) + "\n");
      this.maybeCrash("afterReserve");
      return { keyId, intentId };
    });
  }

  /** Archives the exact signed transaction bytes of a reservation, then marks the key signed. */
  archive(grant: LedgerGrant, txBytes: Uint8Array): void {
    KeyLedger.checkKey(grant.keyId);
    KeyLedger.checkIntent(grant.intentId);
    if (!(txBytes instanceof Uint8Array) || txBytes.length < 10) throw new LedgerRefused("signed transaction bytes are required");
    this.critical(() => {
      const record = this.read(grant.keyId);
      if (!record || record.state !== "reserved" || record.intentId !== grant.intentId) {
        throw new LedgerRefused(`no open reservation of ${grant.keyId} for intent ${grant.intentId}`);
      }
      atomicWrite(this.dir, this.bytesPath(grant.keyId, grant.intentId), txBytes);
      this.maybeCrash("afterBytes");
      this.write({ ...record, state: "signed", bytes: this.describe(grant.keyId, grant.intentId, txBytes) });
      this.maybeCrash("afterSigned");
    });
  }

  /** The archived bytes were delivered (handed to broadcast). Terminal; the bytes stay retrievable. */
  release(grant: LedgerGrant): void {
    this.critical(() => {
      const record = this.read(grant.keyId);
      if (!record || record.state !== "signed" || record.intentId !== grant.intentId) {
        throw new LedgerRefused(`nothing signed for intent ${grant.intentId} of ${grant.keyId}`);
      }
      const bytes = this.readBytesFile(grant.keyId, grant.intentId);
      if (!bytes || toHex(sha256(bytes)) !== record.bytes?.sha256) throw new LedgerRefused("archived bytes are missing or altered");
      this.write({ ...record, state: "released" });
      this.maybeCrash("afterRelease");
    });
  }

  /** Burns a key explicitly (suspected exposure, a failed intent): quarantined, never used again. */
  burn(keyId: string, reason: string): void {
    KeyLedger.checkKey(keyId);
    if (typeof reason !== "string" || reason.length < 4) throw new LedgerRefused("a burn reason is required");
    this.critical(() => {
      const record = this.read(keyId);
      this.write({ version: 1, keyId, intentId: record?.intentId ?? "manual", state: "quarantined", ...(record?.bytes ? { bytes: record.bytes } : {}), reason: reason.slice(0, 200), created: record?.created ?? new Date().toISOString(), updated: "" });
    });
  }

  /** Read-only view. Bytes come back only when they match the recorded digest. */
  retrieve(keyId: string): Retrieval | null {
    KeyLedger.checkKey(keyId);
    const record = this.read(keyId);
    if (!record) return null;
    const bytes = record.state === "signed" || record.state === "released" || (record.state === "quarantined" && record.bytes) ? this.readBytesFile(keyId, record.intentId) : null;
    if (bytes && record.bytes && (toHex(sha256(bytes)) !== record.bytes.sha256 || bytes.length !== record.bytes.length)) {
      throw new LedgerRefused(`archived bytes of ${keyId} do not match the ledger`);
    }
    return { record, bytes: bytes && record.bytes ? bytes : null };
  }

  /** True when the key has any ledger record (reserved, signed, released or quarantined). */
  isConsumed(keyId: string): boolean {
    if (!isHex32(keyId)) return true;
    try { return this.read(keyId) !== null || this.unresolved.has(keyId); } catch { return true; }
  }
}

/** Convenience for evidence and tests: the raw transaction hex of a retrieval. */
export function retrievedHex(retrieval: Retrieval | null): string | null {
  return retrieval?.bytes ? toHex(retrieval.bytes) : null;
}

