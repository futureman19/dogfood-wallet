import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { PrivateKey, Transaction } from "@bsv/sdk";
import { backupText as backupFileText, createBackup, createSharedBackup, restoreFromText, shareText, type RestoreProof } from "../../../src/boxsv/core/backup";
import { fromHex, isHex32, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { BuildRefused, executeClaim, executeOwnerMove, quoteMove, type Funding, type SettledFunding } from "../../../src/boxsv/core/build";
import { LamportPrivateKey } from "../../../src/boxsv/core/lamport";
import { KeyLedger, LedgerHeldError, LedgerRefused, type LedgerRecord, type LedgerState, type OpenOptions } from "../../../src/boxsv/core/ledger";
import { feeQuoteDecision, planMove, verifyPlan, type BoxPlan, type MoveRequest, type WalletPolicy } from "../../../src/boxsv/core/plan";
import { parseBoxScript, recogniseBox, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";
import type {
  BackupBoxRequest, BackupDto, BackupVariantName, BoxAction, BoxDto, BoxStateDto, ExportedDto, FeeInputRequest, FeeQuoteDto, HistoryEntry,
  ImportBoxRequest, KeyDto, LedgerEntryDto, LedgerStatusDto, PendingMoveDto, PhaseName, PlanDto, PlanRequest, ReceiveRequest, SettingsDto, SignRequest,
  SignedDto, AppInfoDto,
} from "../shared/types";
import { COLLECTION, loadCollectionTemplate } from "./collection";
import type { FreshContext } from "./fresh-context";

// The desktop service (G2 slice 4): an electron-free wrapper around the BoxSV wallet core.
//
// It owns a data directory (registry.json, settings.json, events.jsonl and the key ledger under
// keys/) and nothing else. NO electron import: it runs under plain Bun in the tests and under
// Electron's main process in the app. Everything it returns is public data; every secret (a password,
// a Lamport key, a fee key) lives in this process's memory for the duration of ONE call and is
// destroyed at its end. A private key is never written by this module: the only durable form of a
// Lamport key is the encrypted backup the owner wrote to a path they chose.
//
// Owner rules embedded here (design/issue42/G2.md and the #42 decisions):
//   - buyer-held keys: fresh one-time keys are generated locally (LamportPrivateKey.generate), no
//     server, no account;
//   - a key ID is shown for receiving only after the key's backup was restored in a fresh context
//     from the files on disk (prepareReceive does generate + backup + proof in ONE call);
//   - a Box signs nothing until its CURRENT key has such a verified backup; every owner action that
//     keeps the Box (all but transfer) must rotate to a key this wallet backed up and verified;
//   - one-time discipline comes from the core's ledger: reserve before the secret is opened, archive
//     the exact bytes before release, retrieve never re-sign, a reservation without bytes is burned
//     and quarantined. This service surfaces those states and offers no retry;
//   - nothing is broadcast: signed bytes are exported to a file the owner chose (release follows the
//     write), and broadcast is a later owner-approved step outside this app.

export type RefusalCode =
  | "ARGUMENT" | "NOT_FOUND" | "SCRIPT" | "UNOFFICIAL" | "NETWORK" | "PENDING" | "STATE" | "HOLDER"
  | "NO_BACKUP" | "KEY_USED" | "QUARANTINED" | "LEDGER_HELD" | "EXTERNAL_TARGET" | "PLAN" | "BUILD" | "FEE_QUOTE"
  | "BACKUP" | "BACKUP_PROOF" | "IO";

export class BoxsvRefused extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.name = "BoxsvRefused";
    this.code = code;
  }
}

function refuse(code: RefusalCode, message: string): never {
  throw new BoxsvRefused(code, message);
}

export interface ServiceOptions {
  /** The wallet's data directory. Tests pass a temp dir; the app passes its userData dir. */
  dataDir: string;
  /** The pinned compiled artifact (testdata/boxsv/qps2box.json). Never fetched. */
  artifactText: string;
  /** The restore proof of a backup in a fresh context (fresh-context.ts). */
  freshContext: FreshContext;
  /** Ledger open options: the forensic lock take-over, and the crash seams for tests. */
  ledgerOptions?: OpenOptions;
  now?: () => Date;
}

export interface ExportWriter {
  /** Writes the exact signed bytes to a file the owner chose and returns its path. */
  (bytes: Uint8Array, fileName: string): string | Promise<string>;
}

const PHASE_NAMES: PhaseName[] = ["PACKED", "SEALED", "OPENED"];

const EXPLANATIONS: Record<LedgerState | "unresolved", string> = {
  reserved: "Reserved for one signing intent; no signed bytes are archived yet. If the app stopped here, the key is treated as burned on the next start.",
  signed: "Signed. The exact signed bytes are archived; export them to a file. A one-time key signs once: this key is never used again.",
  released: "The archived signed bytes were written to a file. Broadcast happens outside this app. This key is used and will never sign again.",
  quarantined: "Quarantined: this one-time key is burned and will never be used again. A key that was opened without a clean, archived result cannot be reused. There is no retry and no reset.",
  unresolved: "The ledger record of this key cannot be read. Every operation on the key is refused until a human reviews it. Nothing is retried.",
};

interface StoredBackup {
  variant: BackupVariantName;
  backupFile: string;
  shareFiles: string[];
  createdAt: string;
  verifiedAt: string;
}

interface StoredKey {
  keyId: string;
  label: string;
  backup: StoredBackup | null;
  createdAt: string;
}

interface StoredPending {
  action: BoxAction;
  planDigest: string;
  keyId: string | null;
  intentId: string | null;
  txid: string;
  bytes: number;
  feeSats: string;
  targetKeyId: string;
  /** The state the Box will have once the exported transaction confirms (public). */
  successor: BoxStateDto;
  /** claim only: a claim has no ledger archive, so its bytes live here (public: a signed claim). */
  claimTxHex: string | null;
  signedAt: string;
  exportedTo: string | null;
  exportedAt: string | null;
}

interface StoredBox {
  boxId: string;
  label: string;
  network: number;
  issuerId: string;
  collectionId: string;
  outpoint: { txid: string; vout: number; satoshis: string };
  scriptHex: string;
  /** The transaction holding the Box output: the parent every spend needs. Public chain data. */
  parentTxHex: string;
  official: boolean;
  officialReasons: string[];
  // Legacy self values are ignored. External marks a recorded outbound transfer, not proof of custody.
  holder: "self" | "external" | "unverified";
  pending: StoredPending | null;
  history: HistoryEntry[];
  importedAt: string;
  updatedAt: string;
}

interface RegistryFile {
  version: 1;
  boxes: StoredBox[];
  keys: StoredKey[];
}

interface SettingsFile {
  version: 1;
  firstRunAcknowledgedAt: string | null;
}

interface StoredPlan {
  plan: BoxPlan;
  boxId: string;
  targetKeyId: string;
  acknowledgeExternal: boolean;
  quote: SettledFunding;
  createdAt: string;
}

const INTENT_PREFIX = "intent-";

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Write to a temp file, fsync, rename over the target: the target name only ever names a complete file. */
function atomicWrite(path: string, data: string | Uint8Array): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.tmp-${randomUUID()}`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dir);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* nothing to clean */ }
    throw error;
  }
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function parseAmount(value: string, what: string): bigint {
  if (!/^\d{1,20}$/.test(value)) refuse("ARGUMENT", `${what} must be a whole number of sats`);
  return BigInt(value);
}

function stateDto(state: BoxState): BoxStateDto {
  return {
    owner: state.owner,
    phase: PHASE_NAMES[Number(state.phase)] ?? "PACKED",
    phaseCode: Number(state.phase),
    sealNo: state.sealNo.toString(),
    gen: state.gen.toString(),
    contentRef: state.contentRef,
    price: state.price.toString(),
    sellerHash: state.sellerHash,
  };
}

function variantOf(backup: StoredBackup): BackupDto {
  const shares = backup.variant !== "password";
  return {
    variant: backup.variant,
    mode: shares ? "shares" : "password",
    shareKind: shares ? (backup.variant === "plain-shares" ? "plain" : "sealed") : null,
    backupFile: backup.backupFile,
    shareFiles: [...backup.shareFiles],
    createdAt: backup.createdAt,
    verifiedAt: backup.verifiedAt,
  };
}

export class BoxsvService {
  readonly dataDir: string;
  private readonly template: BoxTemplate;
  private readonly policy: WalletPolicy;
  private readonly freshContext: FreshContext;
  private readonly ledger: KeyLedger;
  private readonly now: () => Date;
  private registry: RegistryFile;
  private settingsFile: SettingsFile;
  private readonly plans = new Map<string, StoredPlan>();
  private closed = false;

  private constructor(options: ServiceOptions, ledger: KeyLedger) {
    this.dataDir = options.dataDir;
    this.template = loadCollectionTemplate(options.artifactText);
    this.policy = { network: COLLECTION.network };
    this.freshContext = options.freshContext;
    this.now = options.now ?? (() => new Date());
    this.ledger = ledger;
    mkdirSync(this.dataDir, { recursive: true });
    const registry = readJson<Partial<RegistryFile>>(join(this.dataDir, "registry.json"), { version: 1, boxes: [], keys: [] });
    this.registry = {
      version: 1,
      boxes: Array.isArray(registry.boxes) ? registry.boxes.filter((b) => b && typeof b.boxId === "string") : [],
      keys: Array.isArray(registry.keys) ? registry.keys.filter((k) => k && typeof k.keyId === "string") : [],
    };
    this.settingsFile = readJson<Partial<SettingsFile>>(join(this.dataDir, "settings.json"), { version: 1, firstRunAcknowledgedAt: null }) as SettingsFile;
    this.settingsFile.version = 1;
    if (typeof this.settingsFile.firstRunAcknowledgedAt !== "string") this.settingsFile.firstRunAcknowledgedAt = null;
  }

  /**
   * Opens the wallet on `dataDir`. Opening the ledger reconciles what a crash left behind (a
   * reservation without bytes is burned and quarantined by the core). A lock a crashed process left
   * inside a critical section is refused (LEDGER_HELD) unless a human passes takeOverAbandonedLock.
   */
  static open(options: ServiceOptions): BoxsvService {
    try {
      const ledger = KeyLedger.open(options.dataDir, options.ledgerOptions ?? {});
      return new BoxsvService(options, ledger);
    } catch (error) {
      if (error instanceof LedgerHeldError) return refuse("LEDGER_HELD", `${error.message} The lock is left behind only by a process that died inside a critical section; a human decides whether to take it over. Never an automatic retry.`);
      throw error;
    }
  }

  // ---- infrastructure -------------------------------------------------------------------------

  private registryPath(): string { return join(this.dataDir, "registry.json"); }
  private settingsPath(): string { return join(this.dataDir, "settings.json"); }
  private eventsPath(): string { return join(this.dataDir, "events.jsonl"); }
  private ledgerDir(): string { return join(this.dataDir, "keys"); }

  private save(): void {
    atomicWrite(this.registryPath(), JSON.stringify(this.registry, null, 2) + "\n");
  }

  /** Append-only public audit trail. The caller passes public fields only. */
  private event(event: string, data: Record<string, string | number | boolean | null>): void {
    try {
      appendFileSync(this.eventsPath(), JSON.stringify({ at: this.now().toISOString(), event, ...data }) + "\n");
    } catch { /* an audit line never blocks an owner action */ }
  }

  private live(): void {
    if (this.closed) refuse("STATE", "the service is closed");
  }

  private box(boxId: string): StoredBox {
    const box = this.registry.boxes.find((b) => b.boxId === boxId);
    if (!box) refuse("NOT_FOUND", `no Box ${boxId} in this wallet`);
    return box;
  }

  private key(keyId: string): StoredKey | undefined {
    return this.registry.keys.find((k) => k.keyId === keyId);
  }

  private stateOf(box: StoredBox): BoxState {
    try {
      return parseBoxScript(fromHex(box.scriptHex), this.template).state;
    } catch {
      return refuse("SCRIPT", `the stored script of ${box.boxId} no longer parses`);
    }
  }

  /** The ledger state of a key, null when the ledger has no record. An unreadable record counts as quarantined. */
  private ledgerStateOf(keyId: string): LedgerState | null {
    try {
      return this.ledger.retrieve(keyId)?.record.state ?? null;
    } catch (error) {
      if (error instanceof LedgerRefused) return "quarantined";
      throw error;
    }
  }

  private toBoxDto(box: StoredBox): BoxDto {
    const state = this.stateOf(box);
    const current = this.key(state.owner);
    const backupVerified = current?.backup != null;
    const currentKeyLedgerState = this.ledgerStateOf(state.owner);
    return {
      boxId: box.boxId,
      label: box.label,
      network: box.network,
      issuerId: box.issuerId,
      collectionId: box.collectionId,
      outpoint: { ...box.outpoint },
      scriptHex: box.scriptHex,
      state: stateDto(state),
      official: box.official,
      officialReasons: [...box.officialReasons],
      currentKeyId: state.owner,
      holder: backupVerified ? "self" : "external",
      backupVerified,
      currentKeyLedgerState,
      pending: this.pendingDto(box),
      history: box.history.map((h) => ({ ...h })),
      importedAt: box.importedAt,
      updatedAt: box.updatedAt,
    };
  }

  private pendingDto(box: StoredBox): PendingMoveDto | null {
    const pending = box.pending;
    if (!pending) return null;
    return {
      action: pending.action, planDigest: pending.planDigest, keyId: pending.keyId, intentId: pending.intentId, txid: pending.txid, bytes: pending.bytes,
      feeSats: pending.feeSats, targetKeyId: pending.targetKeyId, successor: { ...pending.successor }, signedAt: pending.signedAt, exportedTo: pending.exportedTo,
      exportedAt: pending.exportedAt, ledgerState: pending.keyId ? this.ledgerStateOf(pending.keyId) : null,
    };
  }

  private toKeyDto(key: StoredKey): KeyDto {
    const usedBy = this.registry.boxes.filter((b) => key.backup != null && this.stateOf(b).owner === key.keyId).map((b) => b.boxId);
    return {
      keyId: key.keyId, label: key.label, backupVerified: key.backup != null, backup: key.backup ? variantOf(key.backup) : null,
      createdAt: key.createdAt, ledgerState: this.ledgerStateOf(key.keyId), usedBy,
    };
  }

  // ---- settings and info ----------------------------------------------------------------------

  info(): AppInfoDto {
    return {
      version: "0.1.0",
      broadcast: "never",
      collection: { network: COLLECTION.network, issuerId: COLLECTION.issuerId, collectionId: COLLECTION.collectionId, artifactMd5: COLLECTION.artifactMd5, maskedTemplateHash: COLLECTION.maskedTemplateHash, kind: "fixture" },
    };
  }

  settings(): SettingsDto {
    return { firstRunAcknowledgedAt: this.settingsFile.firstRunAcknowledgedAt, backupsCreated: this.registry.keys.filter((k) => k.backup).length };
  }

  /** The owner acknowledged the first-run warning. Recorded, never assumed. */
  acknowledgeFirstRun(): SettingsDto {
    this.live();
    if (!this.settingsFile.firstRunAcknowledgedAt) {
      this.settingsFile.firstRunAcknowledgedAt = this.now().toISOString();
      atomicWrite(this.settingsPath(), JSON.stringify(this.settingsFile, null, 2) + "\n");
      this.event("first-run.acknowledged", {});
    }
    return this.settings();
  }

  // ---- Boxes ----------------------------------------------------------------------------------

  /**
   * Registers a Box from the transaction that holds its output. The script is parsed with the core's
   * state parser and must be an official script of the pinned collection (G2 section 7): the code
   * region with the boxId slot zeroed must hash to the published template and the constructor's
   * genesis-state literals must be the canonical zeros. A tampered or foreign script is refused.
   */
  importBox(req: ImportBoxRequest): BoxDto {
    this.live();
    if (typeof req?.parentTxHex !== "string" || req.parentTxHex.length < 2) refuse("ARGUMENT", "the parent transaction (hex) is required");
    let parent: Transaction;
    try { parent = Transaction.fromHex(req.parentTxHex.trim()); } catch { return refuse("ARGUMENT", "the parent transaction is not a transaction in hex"); }
    if (!Number.isSafeInteger(req.vout) || req.vout < 0) refuse("ARGUMENT", "the output index must be a non-negative integer");
    const output = parent.outputs[req.vout];
    if (!output) refuse("ARGUMENT", `the parent transaction has no output ${req.vout}`);
    const satoshis = BigInt(output.satoshis ?? 0);
    if (satoshis < 1n) refuse("ARGUMENT", "that output carries no satoshis: it is not a Box");
    const scriptHex = toHex(Uint8Array.from(output.lockingScript.toBinary()));
    let parsed: ReturnType<typeof parseBoxScript>;
    try { parsed = parseBoxScript(fromHex(scriptHex), this.template); } catch (error) {
      return refuse("SCRIPT", `not a QPS2 lock script this wallet understands (${(error as Error).message})`);
    }
    if (parsed.identity.network !== COLLECTION.network) refuse("NETWORK", `the Box is compiled for network ${parsed.identity.network}; this wallet recognises network ${COLLECTION.network} (the fixture) only`);
    const recognition = recogniseBox(parsed, this.template);
    if (!recognition.official) refuse("UNOFFICIAL", `not an official Box of the pinned collection: ${recognition.reasons.join("; ")}`);
    const txid = parent.id("hex");
    const label = typeof req.label === "string" && req.label.trim() ? req.label.trim().slice(0, 80) : "";
    const existing = this.registry.boxes.find((b) => b.boxId === parsed.identity.boxId);
    if (existing?.pending) refuse("PENDING", `${parsed.identity.boxId} has a signed move that was not applied yet; export it and apply the confirmed move first`);
    const at = this.now().toISOString();
    const stored: StoredBox = existing ? {
      ...existing, label: label || existing.label, outpoint: { txid, vout: req.vout, satoshis: satoshis.toString() }, scriptHex, parentTxHex: parent.toHex(),
      official: true, officialReasons: [], holder: "unverified", updatedAt: at,
    } : {
      boxId: parsed.identity.boxId, label, network: parsed.identity.network, issuerId: parsed.identity.issuerId, collectionId: parsed.identity.collectionId,
      outpoint: { txid, vout: req.vout, satoshis: satoshis.toString() }, scriptHex, parentTxHex: parent.toHex(),
      official: true, officialReasons: [], holder: "unverified", pending: null, history: [], importedAt: at, updatedAt: at,
    };
    if (existing) this.registry.boxes[this.registry.boxes.indexOf(existing)] = stored;
    else this.registry.boxes.push(stored);
    this.save();
    this.event(existing ? "box.resynced" : "box.imported", { boxId: stored.boxId, txid, vout: req.vout, satoshis: satoshis.toString(), phase: PHASE_NAMES[Number(parsed.state.phase)] ?? "PACKED" });
    return this.toBoxDto(stored);
  }

  listBoxes(): BoxDto[] {
    this.live();
    return this.registry.boxes.map((b) => this.toBoxDto(b));
  }

  boxDetail(boxId: string): BoxDto {
    this.live();
    return this.toBoxDto(this.box(boxId));
  }

  setBoxLabel(boxId: string, label: string): BoxDto {
    this.live();
    const box = this.box(boxId);
    box.label = String(label ?? "").trim().slice(0, 80);
    box.updatedAt = this.now().toISOString();
    this.save();
    return this.toBoxDto(box);
  }

  /** Removes a Box from this wallet's list. Ledger records stay (they are the durable history). */
  forgetBox(boxId: string): void {
    this.live();
    const box = this.box(boxId);
    if (box.pending?.keyId && this.ledgerStateOf(box.pending.keyId) === "signed") refuse("PENDING", "a signed move was not exported yet; export the archived bytes before forgetting this Box");
    this.registry.boxes = this.registry.boxes.filter((b) => b !== box);
    this.save();
    this.event("box.forgotten", { boxId });
  }

  // ---- Keys, receiving, backups ---------------------------------------------------------------

  listKeys(): KeyDto[] {
    this.live();
    return this.registry.keys.map((k) => this.toKeyDto(k));
  }

  /**
   * ONE flow: generate a fresh one-time key, write its backup to the paths the caller chose, prove
   * the backup by restoring it in a fresh context FROM THE FILES ON DISK, and only then register the
   * key. The key ID is returned only after that proof; on any failure the key is destroyed and
   * nothing is registered, so an unbacked key ID can never be handed out for receiving.
   */
  async prepareReceive(req: ReceiveRequest): Promise<KeyDto> {
    this.live();
    if (!req || typeof req !== "object") refuse("ARGUMENT", "a receive request is required");
    const targets = this.backupTargets(req);
    const label = typeof req.label === "string" ? req.label.trim().slice(0, 80) : "";
    const key = LamportPrivateKey.generate();
    try {
      const made = this.writeBackupFiles(key, req.variant, req.password, targets);
      const proof = await this.proveMade(req.variant, made, key.keyId);
      const at = this.now().toISOString();
      const stored: StoredKey = {
        keyId: key.keyId, label: label || `receive ${this.registry.keys.length + 1}`,
        backup: { variant: req.variant, backupFile: targets.backupPath, shareFiles: targets.sharePaths ?? [], createdAt: at, verifiedAt: proof.restoredAt },
        createdAt: at,
      };
      this.registry.keys = this.registry.keys.filter((k) => k.keyId !== key.keyId).concat(stored);
      this.save();
      this.event("key.created", { keyId: key.keyId, variant: req.variant, backupFile: targets.backupPath, proof: proof.context });
      return this.toKeyDto(stored);
    } finally {
      key.destroy();
    }
  }

  private backupTargets(req: { backupPath?: string; sharePaths?: string[] }): { backupPath: string; sharePaths: string[] } {
    const backupPath = typeof req.backupPath === "string" ? req.backupPath.trim() : "";
    if (!backupPath) refuse("ARGUMENT", "choose where the backup file is written");
    const sharePaths = Array.isArray(req.sharePaths) ? req.sharePaths.map((p) => String(p).trim()) : [];
    const targets = [backupPath, ...sharePaths];
    if (new Set(targets).size !== targets.length) refuse("ARGUMENT", "the backup and each share need their own file");
    for (const path of targets) if (existsSync(path)) refuse("ARGUMENT", `${path} already exists; choose a new file (an existing backup is never overwritten)`);
    return { backupPath, sharePaths };
  }

  private validateVariant(variant: BackupVariantName, password: string | undefined, targets: { backupPath: string; sharePaths: string[] }): void {
    if (variant === "password") {
      if (!password) refuse("ARGUMENT", "the password variant needs a password");
      if (targets.sharePaths.length) refuse("ARGUMENT", "the password variant writes one file; no share files");
      return;
    }
    if (variant !== "plain-shares" && variant !== "sealed-shares") refuse("ARGUMENT", "unknown backup variant");
    if (targets.sharePaths.length !== 3) refuse("ARGUMENT", "a 2-of-3 shared backup writes three share files, one per custodian");
    if (variant === "sealed-shares" && !password) refuse("ARGUMENT", "the strict variant needs the password AND the shares");
    if (variant === "plain-shares" && password) refuse("ARGUMENT", "plain shares restore WITHOUT a password; do not pass one");
  }

  /** Writes the backup files and reads them back: the proof is made against the bytes that reached the disk. */
  private writeBackupFiles(key: LamportPrivateKey, variant: BackupVariantName, password: string | undefined, targets: { backupPath: string; sharePaths: string[] }): { backupText: string; shareTexts: string[]; proofPassword: string | null } {
    this.validateVariant(variant, password, targets);
    let files: { backup: string; shares: string[] };
    if (variant === "password") {
      files = { backup: backupFileText(createBackup(key, password!)), shares: [] };
    } else {
      const shared = createSharedBackup(key, variant === "sealed-shares" ? password! : null);
      files = { backup: backupFileText(shared.backup), shares: shared.shares.map(shareText) };
    }
    try {
      atomicWrite(targets.backupPath, files.backup);
      targets.sharePaths.forEach((path, i) => atomicWrite(path, files.shares[i]!));
    } catch (error) {
      // A half-written backup is no backup: remove what was written so nobody mistakes it for one.
      for (const path of [targets.backupPath, ...targets.sharePaths]) { try { unlinkSync(path); } catch { /* not written */ } }
      return refuse("IO", `the backup files could not be written (${(error as Error).message})`);
    }
    return {
      backupText: readFileSync(targets.backupPath, "utf8"),
      shareTexts: targets.sharePaths.map((path) => readFileSync(path, "utf8")),
      proofPassword: variant === "plain-shares" ? null : (password ?? null),
    };
  }

  private async proveMade(variant: BackupVariantName, made: { backupText: string; shareTexts: string[]; proofPassword: string | null }, expectedKeyId: string): Promise<RestoreProof> {
    let proof: RestoreProof;
    try {
      proof = await this.freshContext.prove(made.backupText, made.proofPassword, expectedKeyId, made.shareTexts);
    } catch (error) {
      return refuse("BACKUP_PROOF", `the backup was written but did not restore in a fresh context (${(error as Error).message}). The key is NOT registered; nothing was shown for receiving.`);
    }
    if (!proof.verified || proof.context !== "fresh" || proof.keyId !== expectedKeyId) {
      return refuse("BACKUP_PROOF", `the restore proof did not verify the key in a fresh context (${variant}); the key is NOT registered`);
    }
    return proof;
  }

  /** Reads a source backup from disk. The texts and the password are used in this call only. */
  private readBackupSource(source: { backupPath?: string; password?: string; sharePaths?: string[] }, what: string): { backupText: string; shareTexts: string[]; password: string | null } {
    if (typeof source?.backupPath !== "string" || !source.backupPath) refuse("ARGUMENT", `${what}: the backup file is required`);
    let backupText: string;
    try { backupText = readFileSync(source.backupPath, "utf8"); } catch { return refuse("BACKUP", `${what}: the backup file cannot be read`); }
    const shareTexts = (Array.isArray(source.sharePaths) ? source.sharePaths : []).map((path) => {
      try { return readFileSync(path, "utf8"); } catch { return refuse("BACKUP", `${what}: a share file cannot be read (${path})`); }
    });
    return { backupText, shareTexts, password: source.password ? source.password : null };
  }

  /**
   * Makes and verifies a backup of a Box's CURRENT key. The key is recovered from the backup material
   * the caller supplies (the backup that already restores it), written again in the chosen variant to
   * the chosen paths, proven in a fresh context against the files on disk, and only then is the Box
   * marked backup-verified. The secret never outlives this call.
   */
  async backupBox(req: BackupBoxRequest): Promise<BoxDto> {
    this.live();
    const box = this.box(req.boxId);
    if (box.holder !== "self" && box.holder !== "unverified") refuse("HOLDER", `${box.boxId} was moved to a key this wallet does not hold`);
    const targets = this.backupTargets(req);
    const state = this.stateOf(box);
    const source = this.readBackupSource(req.source, "the current key's backup");
    let key: LamportPrivateKey;
    try {
      key = restoreFromText(source.backupText, source.password, source.shareTexts);
    } catch (error) {
      return refuse("BACKUP_PROOF", `the existing backup did not restore the current key (${(error as Error).message})`);
    }
    try {
      if (key.keyId !== state.owner) refuse("BACKUP", "that backup restores another key than the Box's current owner key");
      const made = this.writeBackupFiles(key, req.variant, req.password, targets);
      const proof = await this.proveMade(req.variant, made, state.owner);
      const at = this.now().toISOString();
      const previous = this.key(state.owner);
      const stored: StoredKey = {
        keyId: state.owner, label: previous?.label ?? `key of ${box.label || box.boxId.slice(0, 8)}`,
        backup: { variant: req.variant, backupFile: targets.backupPath, shareFiles: targets.sharePaths ?? [], createdAt: at, verifiedAt: proof.restoredAt },
        createdAt: previous?.createdAt ?? at,
      };
      this.registry.keys = this.registry.keys.filter((k) => k.keyId !== state.owner).concat(stored);
      box.updatedAt = at;
      this.save();
      this.event("box.backup-verified", { boxId: box.boxId, keyId: state.owner, variant: req.variant, backupFile: targets.backupPath, proof: proof.context });
      return this.toBoxDto(box);
    } finally {
      key.destroy();
    }
  }

  // ---- planning -------------------------------------------------------------------------------

  private parseFeeInput(fee: FeeInputRequest | undefined): { funding: Funding; rateSats: bigint; rateBytes: bigint; maxFeeSats: bigint } {
    if (!fee || typeof fee !== "object") refuse("FEE_QUOTE", "a miner-fee quote and a fee input are required before anything is planned or signed");
    if (typeof fee.fundingTxHex !== "string" || !fee.fundingTxHex.trim()) refuse("ARGUMENT", "the funding transaction (hex) is required");
    let source: Transaction;
    try { source = Transaction.fromHex(fee.fundingTxHex.trim()); } catch { return refuse("ARGUMENT", "the funding transaction is not a transaction in hex"); }
    if (!Number.isSafeInteger(fee.outputIndex) || fee.outputIndex < 0) refuse("ARGUMENT", "the fee output index must be a non-negative integer");
    if (typeof fee.wif !== "string" || !/^[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(fee.wif.trim())) refuse("ARGUMENT", "the fee key must be a WIF private key");
    let key: PrivateKey;
    try { key = PrivateKey.fromWif(fee.wif.trim()); } catch { return refuse("ARGUMENT", "the fee key is not a valid WIF private key"); }
    const rateSats = parseAmount(String(fee.rateSats), "the fee rate (sats)");
    const rateBytes = parseAmount(String(fee.rateBytes), "the fee rate (bytes)");
    const maxFeeSats = parseAmount(String(fee.maxFeeSats), "the fee cap");
    const decision = feeQuoteDecision({ rate: { sats: rateSats, bytes: rateBytes }, maxFeeSats });
    if (!decision.ok) refuse("FEE_QUOTE", decision.message.replace(/^REJECTED: /, ""));
    return { funding: { quote: decision.plan, input: { source, outputIndex: fee.outputIndex }, key }, rateSats, rateBytes, maxFeeSats };
  }

  private outpointOf(box: StoredBox): MoveRequest["box"] {
    return { txid: box.outpoint.txid, vout: box.outpoint.vout, satoshis: BigInt(box.outpoint.satoshis), scriptHex: box.scriptHex };
  }

  private buildRequest(plan: BoxPlan): MoveRequest {
    const params = plan.params ?? { manifestHash: "00".repeat(32), amount: 0n, payHash160: "00".repeat(20) };
    const spent = plan.spent!;
    return {
      action: plan.action as BoxAction, box: { txid: spent.txid, vout: spent.vout, satoshis: spent.satoshis, scriptHex: spent.scriptHex },
      targetKeyId: plan.successor.owner, manifestHash: params.manifestHash, amount: params.amount, payHash160: params.payHash160,
    };
  }

  private targetPolicy(action: BoxAction, targetKeyId: string, acknowledge: boolean | undefined): { ours: boolean } {
    // a one-time key that already signed (any ledger record) can never become an owner key again
    const used = this.ledgerStateOf(targetKeyId);
    if (used) refuse("KEY_USED", `the target key already has a ledger record (${used}). A one-time Lamport key signs once: half of it is public after one signature, so it can never be an owner key again. Choose a fresh receive key.`);
    const ours = this.key(targetKeyId)?.backup != null;
    if (ours) return { ours: true };
    const rule = action === "transfer"
      ? "transfer moves the Box to a key this wallet did not back up (a buyer's key). The holder of that key must have their own verified backup: lost key = Box locked, there is no reset."
      : `${action} rotates the Box to a new key of yours; that key must have a verified backup first (create a receive key: backup included).`;
    if (action === "transfer" && acknowledge) return { ours: false };
    refuse("EXTERNAL_TARGET", rule);
  }

  private blockersFor(box: StoredBox, plan: BoxPlan): string[] {
    const state = this.stateOf(box);
    const blockers: string[] = [];
    if (box.holder !== "self" && box.holder !== "unverified") blockers.push("this Box was moved to a key this wallet does not hold");
    if (plan.method === "claim") return blockers;
    const ledgerState = this.ledgerStateOf(state.owner);
    if (ledgerState) blockers.push(ledgerBlocker(ledgerState));
    if (!this.key(state.owner)?.backup) blockers.push("the current key has no verified backup. The Box cannot be moved until its key's backup is verified.");
    return blockers;
  }

  /**
   * Plans one action (plan.ts) and quotes its fee (bytes and sats) WITHOUT signing anything. The
   * spent state is read from the stored script, never from the request. The plan is kept by its
   * digest and must be confirmed by the owner before signAction uses it.
   */
  async planAction(req: PlanRequest): Promise<PlanDto> {
    this.live();
    if (!req || typeof req !== "object") refuse("ARGUMENT", "a plan request is required");
    const box = this.box(req.boxId);
    if (box.pending) refuse("PENDING", `${box.boxId} has a signed move that was not applied yet; export it and apply the confirmed move before planning another`);
    if (box.holder !== "self" && box.holder !== "unverified") refuse("HOLDER", `${box.boxId} was moved to a key this wallet does not hold`);
    const state = this.stateOf(box);
    const action = req.action as BoxAction;
    const targetKeyId = typeof req.targetKeyId === "string" ? req.targetKeyId.trim().toLowerCase() : "";
    if (!isHex32(targetKeyId)) refuse("ARGUMENT", "the next owner's key ID (32 bytes of hex) is required");
    if (targetKeyId === "00".repeat(32)) refuse("ARGUMENT", "the next owner's key ID must be non-zero: every Box transaction rotates the key");
    const target = this.targetPolicy(action, targetKeyId, req.acknowledgeExternalTarget);
    const { funding } = this.parseFeeInput(req.fee);
    const amount = req.amount === undefined ? undefined : parseAmount(String(req.amount), "the amount");
    const request: MoveRequest = {
      action, box: this.outpointOf(box), targetKeyId,
      ...(req.manifestHash !== undefined ? { manifestHash: String(req.manifestHash).trim().toLowerCase() } : {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(req.payHash160 !== undefined ? { payHash160: String(req.payHash160).trim().toLowerCase() } : {}),
    };
    const decision = planMove(request, this.template, this.policy);
    if (!decision.ok) refuse("PLAN", `${decision.message} [${decision.code}]`);
    const plan = decision.plan;
    try { verifyPlan(plan, this.template); } catch (error) { return refuse("PLAN", `the plan does not verify (${(error as Error).message})`); }
    let settled: SettledFunding;
    try {
      settled = quoteMove(plan, this.template, Transaction.fromHex(box.parentTxHex), funding);
    } catch (error) {
      const code = error instanceof BuildRefused ? error.code : "BUILD";
      return refuse(code === "FEE_QUOTE" ? "FEE_QUOTE" : "BUILD", (error as Error).message.replace(/^REJECTED: /, ""));
    }
    const blockers = this.blockersFor(box, plan);
    const quote: FeeQuoteDto = {
      rateSats: funding.quote.rate.sats.toString(), rateBytes: funding.quote.rate.bytes.toString(), maxFeeSats: funding.quote.maxFeeSats.toString(),
      budgetBytes: settled.budgetBytes, feeSats: settled.feeSats.toString(), changeSats: settled.changeSats.toString(),
    };
    const human = describePlan(box, plan, target.ours, quote);
    const entry: StoredPlan = { plan, boxId: box.boxId, targetKeyId, acknowledgeExternal: target.ours ? false : req.acknowledgeExternalTarget === true, quote: settled, createdAt: this.now().toISOString() };
    this.plans.set(plan.digest, entry);
    this.event("plan.made", { boxId: box.boxId, action, planId: plan.digest, targetKeyId, feeSats: quote.feeSats, bytes: settled.budgetBytes });
    return {
      planId: plan.digest, boxId: box.boxId, action, method: plan.method === "claim" ? "claim" : "move", human,
      spent: stateDto(plan.spent!.state), successor: stateDto(plan.successor), targetKeyId, targetIsOurs: target.ours,
      params: { manifestHash: plan.params?.manifestHash ?? "00".repeat(32), amount: (plan.params?.amount ?? 0n).toString(), payHash160: plan.params?.payHash160 ?? "00".repeat(20) },
      payout: plan.payout ? { satoshis: plan.payout.satoshis.toString(), hash160: plan.payout.hash160 } : null,
      quote, canSign: blockers.length === 0, blockers, createdAt: entry.createdAt,
    };
  }

  // ---- signing and export ---------------------------------------------------------------------

  /**
   * Signs a confirmed plan. Refused without a verified backup of the Box's current key, refused when
   * the ledger holds any record of that key (never re-sign), refused for a stale plan. The owner key
   * is restored from the backup material for this call only; the core reserves it before the secret
   * is opened and archives the exact signed bytes before they are released. Nothing is broadcast.
   */
  async signAction(req: SignRequest): Promise<SignedDto> {
    this.live();
    const entry = this.plans.get(req?.planId ?? "");
    if (!entry) refuse("PLAN", "unknown plan: plan the action again before signing");
    const plan = entry.plan;
    try { verifyPlan(plan, this.template); } catch (error) { return refuse("PLAN", `the plan does not verify (${(error as Error).message})`); }
    const box = this.box(entry.boxId);
    if (box.pending) refuse("PENDING", "a signed move is already waiting; this app never signs a Box twice");
    if (box.holder !== "self" && box.holder !== "unverified") refuse("HOLDER", "this Box was moved to a key this wallet does not hold");
    const spent = plan.spent;
    if (!spent || spent.txid !== box.outpoint.txid || spent.vout !== box.outpoint.vout) refuse("STATE", "the Box's outpoint changed since this plan was made: plan again");
    const state = this.stateOf(box);
    this.targetPolicy(plan.action as BoxAction, plan.successor.owner, entry.acknowledgeExternal);
    const isClaim = plan.method === "claim";
    if (!isClaim) {
      const used = this.ledgerStateOf(state.owner);
      if (used) refuse(codeForLedger(used), ledgerBlocker(used));
      if (!this.key(state.owner)?.backup) refuse("NO_BACKUP", "the Box's current key has no verified backup: nothing is signed until it does");
    }
    const { funding } = this.parseFeeInput(req.fee);
    const parent = Transaction.fromHex(box.parentTxHex);
    let settled: SettledFunding;
    try {
      settled = quoteMove(plan, this.template, parent, funding);
    } catch (error) {
      return refuse("BUILD", (error as Error).message.replace(/^REJECTED: /, ""));
    }
    if (settled.feeSats > entry.quote.feeSats) refuse("BUILD", `the fee is now ${settled.feeSats} sats, above the ${entry.quote.feeSats} sats quoted when you confirmed the plan: plan again`);
    const request = this.buildRequest(plan);
    const intentId = `${INTENT_PREFIX}${plan.digest}`;
    const successor = stateDto(plan.successor);
    let owner: LamportPrivateKey | null = null;
    try {
      let lamport: SignedDto["lamport"] = null;
      let pending: StoredPending;
      const signedAt = this.now().toISOString();
      if (isClaim) {
        const receipt = await executeClaim({ request: request as MoveRequest & { action: "claim" }, template: this.template, policy: this.policy, parent, funding });
        pending = {
          action: "claim", planDigest: plan.digest, keyId: null, intentId: null, txid: receipt.txid, bytes: receipt.bytes, feeSats: receipt.feeSats.toString(),
          targetKeyId: plan.successor.owner, successor, claimTxHex: receipt.txHex, signedAt, exportedTo: null, exportedAt: null,
        };
        this.event("claim.signed", { boxId: box.boxId, txid: receipt.txid, bytes: receipt.bytes, feeSats: pending.feeSats, targetKeyId: pending.targetKeyId });
      } else {
        // the key is restored for this call only; the core reserves it BEFORE the secret is opened
        owner = this.restoreRegisteredKey(this.key(state.owner)!, req.password);
        if (owner.keyId !== state.owner) refuse("BACKUP", "the backup restores another key than the Box's current owner key");
        const { receipt, grant } = await executeOwnerMove({ request, template: this.template, policy: this.policy, parent, funding, ledger: this.ledger, intentId, owner });
        lamport = receipt.lamport;
        pending = {
          action: receipt.action as BoxAction, planDigest: plan.digest, keyId: grant.keyId, intentId: grant.intentId, txid: receipt.txid, bytes: receipt.bytes, feeSats: receipt.feeSats.toString(),
          targetKeyId: plan.successor.owner, successor, claimTxHex: null, signedAt, exportedTo: null, exportedAt: null,
        };
        this.event("move.signed", { boxId: box.boxId, action: pending.action, txid: receipt.txid, bytes: receipt.bytes, feeSats: pending.feeSats, keyId: grant.keyId, intentId, targetKeyId: pending.targetKeyId, messageDigest: receipt.lamport?.messageDigest ?? null });
      }
      box.pending = pending;
      box.updatedAt = signedAt;
      this.plans.delete(plan.digest);
      this.save();
      const archived = this.archivedBytes(box.boxId);
      return {
        boxId: box.boxId, action: pending.action, planId: plan.digest, txid: pending.txid, txHex: archived?.txHex ?? "", bytes: pending.bytes, feeSats: pending.feeSats,
        lamport, ledgerState: pending.keyId ? this.ledgerStateOf(pending.keyId) : null, broadcast: "never",
      };
    } finally {
      owner?.destroy();
    }
  }

  /** Restores a registered key from its recorded backup files plus the password of this call. */
  private restoreRegisteredKey(current: StoredKey, password: string | undefined): LamportPrivateKey {
    const backup = current.backup;
    if (!backup) refuse("NO_BACKUP", "this key has no verified backup");
    const source = this.readBackupSource({ backupPath: backup.backupFile, password, sharePaths: backup.shareFiles }, "the current key's backup");
    let key: LamportPrivateKey;
    try {
      // plain shares restore WITHOUT the password; password mode and sealed shares need it
      key = restoreFromText(source.backupText, backup.variant === "plain-shares" ? null : (source.password ?? null), source.shareTexts);
    } catch (error) {
      return refuse("BACKUP_PROOF", `the current key could not be restored from its backup (${(error as Error).message}). Nothing was signed.`);
    }
    return key;
  }

  /**
   * Writes the archived signed bytes to a file the owner chose, then releases the key in the ledger.
   * The bytes come from the ledger archive (never re-signed). Exporting again after a release hands
   * out the same archived bytes; a quarantined key exports nothing.
   */
  async exportSigned(boxId: string, write: ExportWriter): Promise<ExportedDto> {
    this.live();
    const box = this.box(boxId);
    const pending = box.pending;
    if (!pending) refuse("STATE", "nothing is signed for this Box");
    const fileName = `${pending.action}-${pending.txid}.tx.hex`;
    const hexOf = (bytes: Uint8Array): string => toHex(bytes);
    if (!pending.keyId) {
      // a claim carries no owner signature and no ledger record; its bytes are public
      const txHex = pending.claimTxHex ?? "";
      const path = await write(utf8(txHex), fileName);
      pending.exportedTo = path;
      pending.exportedAt = this.now().toISOString();
      this.save();
      this.event("claim.exported", { boxId, txid: pending.txid, path });
      return { boxId, txid: pending.txid, txHex, bytes: pending.bytes, path, ledgerState: null, broadcast: "never" };
    }
    const retrieval = this.ledger.retrieve(pending.keyId);
    if (!retrieval) refuse("STATE", "the ledger holds no record of the signing key; nothing can be exported");
    const record = retrieval.record;
    if (record.state === "reserved") refuse("STATE", "the reservation has no archived bytes yet");
    if (record.state === "quarantined") refuse("QUARANTINED", `${record.reason ?? "the key is quarantined"}. The archived bytes, if any, are not released; this key is never used again and nothing is re-signed.`);
    const bytes = retrieval.bytes;
    if (!bytes) refuse("STATE", "the archived bytes do not match the ledger; nothing is exported");
    const txHex = hexOf(bytes);
    const path = await write(utf8(txHex), fileName);
    // release only once the file on disk holds the exact archived bytes
    let written = "";
    try { written = readFileSync(path, "utf8"); } catch { written = ""; }
    if (written.trim() !== txHex) refuse("IO", `the exported file ${path} does not hold the signed bytes; the key stays ${record.state} and nothing was released`);
    if (record.state === "signed") {
      this.ledger.release({ keyId: pending.keyId, intentId: pending.intentId! });
      this.event("move.exported", { boxId, txid: pending.txid, path, keyId: pending.keyId });
    } else {
      this.event("move.re-exported", { boxId, txid: pending.txid, path, keyId: pending.keyId });
    }
    pending.exportedTo = path;
    pending.exportedAt = this.now().toISOString();
    this.save();
    return { boxId, txid: pending.txid, txHex, bytes: bytes.length, path, ledgerState: this.ledgerStateOf(pending.keyId), broadcast: "never" };
  }

  archivedBytes(boxId: string): { txid: string; txHex: string; ledgerState: LedgerState | null } | null {
    this.live();
    const box = this.box(boxId);
    const pending = box.pending;
    if (!pending) return null;
    if (!pending.keyId) return { txid: pending.txid, txHex: pending.claimTxHex!, ledgerState: null };
    const retrieval = this.ledger.retrieve(pending.keyId);
    if (!retrieval?.bytes) return { txid: pending.txid, txHex: "", ledgerState: retrieval?.record.state ?? null };
    return { txid: pending.txid, txHex: toHex(retrieval.bytes), ledgerState: retrieval.record.state };
  }

  /**
   * The owner confirms the exported transaction was broadcast and confirmed ELSEWHERE. The Box's
   * outpoint moves to the successor (output 0 of the archived transaction, never a rebuilt one), the
   * key becomes the target key, and a target this wallet did not back up marks the Box as external.
   */
  applyConfirmedMove(boxId: string): BoxDto {
    this.live();
    const box = this.box(boxId);
    const pending = box.pending;
    if (!pending) refuse("STATE", "no signed move to apply");
    let txHex: string;
    if (pending.keyId) {
      const retrieval = this.ledger.retrieve(pending.keyId);
      if (!retrieval) refuse("STATE", "the ledger holds no record of the signing key");
      if (retrieval.record.state !== "released") refuse("STATE", "export the signed bytes to a file first: the ledger releases the key only after the file was written");
      txHex = toHex(retrieval.bytes!);
    } else txHex = pending.claimTxHex!;
    const tx = Transaction.fromHex(txHex);
    const output = tx.outputs[0];
    if (!output) refuse("STATE", "the archived transaction has no Box output");
    const scriptHex = toHex(Uint8Array.from(output.lockingScript.toBinary()));
    const satoshis = BigInt(output.satoshis ?? 0);
    const parsed = parseBoxScript(fromHex(scriptHex), this.template);
    const target = parsed.state.owner;
    if (target !== pending.targetKeyId) refuse("STATE", "the archived transaction does not move the Box to the planned key");
    const ours = this.key(target)?.backup != null;
    const at = this.now().toISOString();
    box.history.push({ action: pending.action, txid: tx.id("hex"), fromTxid: box.outpoint.txid, fromVout: box.outpoint.vout, toKeyId: target, at });
    box.outpoint = { txid: tx.id("hex"), vout: 0, satoshis: satoshis.toString() };
    box.scriptHex = scriptHex;
    box.parentTxHex = txHex;
    box.holder = ours ? "self" : "external";
    box.pending = null;
    box.updatedAt = at;
    this.save();
    this.event("move.applied", { boxId, action: pending.action, txid: box.outpoint.txid, fromKeyId: pending.keyId, toKeyId: target, holder: box.holder });
    return this.toBoxDto(box);
  }

  // ---- ledger ---------------------------------------------------------------------------------

  /** Every key the ledger knows, with the plain meaning of its state. There is never a retry. */
  ledgerStatus(): LedgerStatusDto {
    this.live();
    const dir = this.ledgerDir();
    const entries: LedgerEntryDto[] = [];
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).sort()) {
        const keyId = name.length === 69 && name.endsWith(".json") ? name.slice(0, 64) : "";
        if (!isHex32(keyId)) continue;
        let record: LedgerRecord | null = null;
        try {
          const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as LedgerRecord;
          if (parsed && parsed.keyId === keyId && typeof parsed.intentId === "string" && ["reserved", "signed", "released", "quarantined"].includes(parsed.state)) record = parsed;
        } catch { record = null; }
        const boxIds = this.registry.boxes.filter((b) => this.safeOwner(b) === keyId || b.pending?.keyId === keyId).map((b) => b.boxId);
        if (!record) {
          entries.push({ keyId, intentId: "", state: "unresolved", reason: "the ledger record cannot be read", bytes: null, created: "", updated: "", boxIds, explanation: EXPLANATIONS.unresolved });
          continue;
        }
        entries.push({
          keyId, intentId: record.intentId, state: record.state, reason: record.reason ?? null,
          bytes: record.bytes ? { file: record.bytes.file, sha256: record.bytes.sha256, length: record.bytes.length } : null,
          created: record.created, updated: record.updated, boxIds, explanation: EXPLANATIONS[record.state],
        });
      }
    }
    const recovery = this.ledger.recovery;
    return {
      dataDir: this.dataDir, ledgerDir: dir, lockPresent: existsSync(join(dir, "ledger.lock")), entries,
      recovery: { lockTakenOver: recovery.lockTakenOver, promoted: [...recovery.promoted], burned: [...recovery.burned], unresolved: [...recovery.unresolved] },
    };
  }

  private safeOwner(box: StoredBox): string {
    try { return this.stateOf(box).owner; } catch { return ""; }
  }

  close(): void {
    this.closed = true;
    this.plans.clear();
  }
}

function ledgerBlocker(state: LedgerState): string {
  switch (state) {
    case "reserved": return "the current key is reserved for a signing intent that did not finish. It will be treated as burned; it cannot sign again.";
    case "signed": return "the current key already signed a move (bytes archived, not yet exported). Export it; this app never signs twice.";
    case "released": return "the current key already signed and its bytes were exported. It is used: apply the confirmed move, or nothing more can be done with this key.";
    case "quarantined": return "the current key is quarantined (burned). It will never sign again. There is no retry and no reset.";
  }
}

function codeForLedger(state: LedgerState): RefusalCode {
  return state === "quarantined" ? "QUARANTINED" : "KEY_USED";
}

function short(hex: string): string {
  return `${hex.slice(0, 8)}…${hex.slice(-4)}`;
}

function describePlan(box: StoredBox, plan: BoxPlan, targetIsOurs: boolean, quote: FeeQuoteDto): string[] {
  const spent = plan.spent!.state;
  const next = plan.successor;
  const who = plan.method === "claim" ? "no owner signature: the claimant pays the price inside the transaction" : `owner signature with key ${short(spent.owner)} (one-time: it signs once and is never used again)`;
  const lines = [
    `${plan.method === "claim" ? "Claim" : `Action ${plan.action}`} on Box ${box.label || short(box.boxId)} (${short(box.boxId)})`,
    `Now: ${PHASE_NAMES[Number(spent.phase)]}, seal #${spent.sealNo}, generation ${spent.gen}, ${plan.spent!.satoshis} sats, owner ${short(spent.owner)}`,
    `After: ${PHASE_NAMES[Number(next.phase)]}, seal #${next.sealNo}, generation ${next.gen}, ${plan.successorValue} sats, owner ${short(next.owner)}`,
    `Next owner key: ${next.owner}${targetIsOurs ? " (created and backup-verified in this wallet)" : " (NOT backed up by this wallet: its holder needs their own verified backup)"}`,
  ];
  if (plan.method === "genesis") lines.push("Genesis: no Lamport key is used.");
  const params = plan.params;
  if (params && params.manifestHash !== "00".repeat(32)) lines.push(`Manifest hash (the seal's contents): ${params.manifestHash}`);
  if (params && params.amount > 0n) lines.push(`${plan.action === "withdraw" ? "Withdraw" : plan.action === "addValue" ? "Add" : "Price"}: ${params.amount} sats`);
  if (params && params.payHash160 !== "00".repeat(20)) lines.push(`${plan.action === "list" ? "Seller payout" : "Exit"} hash160: ${params.payHash160}`);
  if (plan.payout) lines.push(`Payout output: exactly ${plan.payout.satoshis} sats to ${plan.payout.hash160}`);
  lines.push(`Size: up to ${quote.budgetBytes} bytes. Miner fee ${quote.feeSats} sats at ${quote.rateSats} sat per ${quote.rateBytes} byte(s), cap ${quote.maxFeeSats} sats${BigInt(quote.changeSats) > 0n ? `, change ${quote.changeSats} sats` : ""}.`,
    who,
    "This app signs and exports the bytes to a file. It does NOT broadcast; broadcast is your separate, later step.");
  return lines;
}

export { EXPLANATIONS };
