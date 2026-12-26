import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { chooseFeeInput, InsufficientFunds, type FeeReader } from "../../../src/boxsv/core/fund";
import { verifyInVm } from "../../../src/boxsv/core/vm";
import { MIN_CHANGE_SATS } from "../../../src/boxsv/core/build";
import { backupText as backupFileText, createBackup, createSharedBackup, restoreFromText, shareText, type RestoreProof } from "../../../src/boxsv/core/backup";
import { fromHex, isHex32, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { BuildRefused, executeClaim, executeOwnerMove, quoteMove, type Funding, type SettledFunding } from "../../../src/boxsv/core/build";
import { LamportPrivateKey } from "../../../src/boxsv/core/lamport";
import { KeyLedger, LedgerHeldError, LedgerRefused, type LedgerRecord, type LedgerState, type OpenOptions } from "../../../src/boxsv/core/ledger";
import { feeQuoteDecision, planMove, verifyPlan, type BoxPlan, type MoveRequest, type WalletPolicy } from "../../../src/boxsv/core/plan";
import { parseBoxScript, recogniseBox, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";
import { ChainError, checkWatchState, isWatchTerminal, startWatch, watchSpend, type ChainReader, type WatchState, type WatchStep } from "../../../src/boxsv/core/chain";
import { deriveBoxKey, deriveKeyId, type BoxLineMatch, type BoxOwnerOutput } from "../../../src/boxsv/core/derive";
import type { ArchiveEntry, LineRecord, WalletBoxRecord, WalletPayload } from "../../../src/boxsv/core/wallet-container";
import type {
  BackupDto, BackupVariantName, BoxAction, BoxDto, BoxStateDto, BroadcastDto, ExportedDto, FeeQuoteDto, HistoryEntry,
  ImportBoxFromChainRequest, ImportBoxRequest, KeyDto, LedgerEntryDto, LedgerStatusDto, LineBindingDto, PendingMoveDto, PhaseName, PlanDto, PlanRequest as BridgePlanRequest, SettingsDto, SignRequest as BridgeSignRequest,
  SignedDto, AppInfoDto, WatchDto,
} from "../shared/types";

export type { LineBindingDto };

// ---- the no-wallet mode's request shapes ------------------------------------------------------------------
//
// The service's no-wallet mode (every Box key a key of its own, with a backup of its own and a fee
// input the caller pastes) is kept for the tests and the tools that open the service without the
// wallet option. The app never runs it: its bridge (shared/api.ts) carries none of these shapes, and
// test/per-key-path.test.ts fails if any production file outside this one names them.

/** No-wallet mode: the fee input the caller pastes for one move. In wallet mode a request that brings one is refused. */
export interface FeeInputRequest {
  /** The transaction holding the P2PKH output that pays the miner fee, as hex. */
  fundingTxHex: string;
  outputIndex: number;
  /** The WIF private key of that P2PKH output. Used for this call only; never stored. */
  wif: string;
  /** The miner-fee quote the owner approved: `rateSats` per `rateBytes` transaction bytes. */
  rateSats: string;
  rateBytes: string;
  /** The highest fee this move may pay. */
  maxFeeSats: string;
}

/** No-wallet mode: where the key's backup files are written. */
export interface BackupTargets {
  backupPath: string;
  /** Exactly three paths for the share variants: one file per custodian. */
  sharePaths?: string[];
}

/** No-wallet mode: a receive key made here, with the backup the caller names. */
export interface ReceiveRequest extends BackupTargets {
  label?: string;
  variant: BackupVariantName;
  password?: string;
}

export interface BackupSource {
  backupPath: string;
  password?: string;
  sharePaths?: string[];
}

/** No-wallet mode: a new backup of a Box's current key, made from the backup that already restores it. */
export interface BackupBoxRequest extends BackupTargets {
  boxId: string;
  /** Where the current key is recovered from: the backup that already restores it. */
  source: BackupSource;
  variant: BackupVariantName;
  password?: string;
}

/** The service's plan request: the bridge's, and the pasted fee of the no-wallet mode. */
export interface PlanRequest extends BridgePlanRequest {
  fee?: FeeInputRequest;
}

/** The service's sign request: the bridge's, and the pasted fee and the key-backup password of the no-wallet mode. */
export interface SignRequest extends BridgeSignRequest {
  fee?: FeeInputRequest;
  /** The password of the current key's backup, when that backup is password-sealed. */
  password?: string;
}
import { COLLECTION, loadCollectionTemplate } from "./collection";
import { checkBeforeSign,feeRefusal } from "./chain-gate";
import { walkBoxHistory, type ChainWalk } from "./chain-walk";
import type { FreshContext } from "./fresh-context";
import { bindBoxToLine } from "./line-bind";
import { WalletStore, WalletStoreError, type WalletBackupStatus, type WalletStatus } from "./wallet-store";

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
//   - buyer-held keys: under the derived-key scheme (design/issue42/derived-keys-spec.md, section 3)
//     every Box key is recomputed from the wallet's boxSeed by the one audited entry point deriveBoxKey
//     (core/derive.ts), so LamportPrivateKey.generate() is for tests and another party's key only, and
//     the per-Box generate() still made in prepareReceive is the pre-scheme path that section 8 removes;
//     no server, no account;
//   - a key ID is shown for receiving only after the key's backup was restored in a fresh context
//     from the files on disk (prepareReceive does generate + backup + proof in ONE call);
//   - a Box signs nothing until its CURRENT key has such a verified backup; every owner action that
//     keeps the Box (all but transfer) must rotate to a key this wallet backed up and verified;
//   - one-time discipline comes from the core's ledger: reserve before the secret is opened, archive
//     the exact bytes before release, retrieve never re-sign, a reservation without bytes is burned
//     and quarantined. This service surfaces those states and offers no retry;
//   - nothing is broadcast unless the owner turns that on (Settings, off by default, BSV mainnet
//     only): sendNow hands over archived bytes. Only a verified file export releases the key;
//   - the chain is asked only by an explicit owner action (import a Box by transaction id, broadcast,
//     check a broadcast move): nothing polls in the background. A reader is injected; without one every
//     chain action is refused. What the chain says is decided by the core's pure watch (core/chain.ts):
//     a move is applied only from a confirmed transaction that carries the planned successor, and a
//     move the chain shows spent by ANOTHER transaction marks the Box lost - no retry, nothing re-signed.
//   - wallet mode (design/issue42/derived-keys-spec.md; owner decision D20: ONE backup for everything)
//     is opt-in per run, through the `wallet` option, and nothing of it is active without it. With it
//     every Box key is DERIVED from the wallet's seed: a receive ID is the wallet's next line,
//     issued by the store under the check of specification 5.3 (prepareReceive), a Box is bound to
//     one of the wallet's key lines when it is imported, nothing is signed before the chain check
//     passed (chain-gate.ts), and every change of the registry, the ledger or the archive is
//     mirrored into the wallet (wallet-store.ts), the copy that travels inside the owner's backup.
//     The files of the data directory stay the working copies; the service keeps no seed and no key
//     material beyond one call.

export type RefusalCode =
  | "ARGUMENT" | "NOT_FOUND" | "SCRIPT" | "UNOFFICIAL" | "NETWORK" | "PENDING" | "STATE" | "HOLDER"
  | "NO_BACKUP" | "KEY_USED" | "QUARANTINED" | "LEDGER_HELD" | "EXTERNAL_TARGET" | "PLAN" | "BUILD" | "FEE_QUOTE"
  | "BACKUP" | "BACKUP_PROOF" | "IO" | "CHAIN" | "BROADCAST" | "LOST"
  | "WALLET_LOCKED" | "CHAIN_GATE" | "WALLET";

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
  /**
   * The chain reader (src/boxsv/woc.ts in the app, a scripted one in tests). Without it every chain
   * action is refused and the wallet signs and exports only.
   */
  chainReader?: ChainReader;
  scriptedExampleSend?: boolean;
  /** The chain the reader speaks to, named in messages and in the UI. This build: the BSV mainnet. */
  chainNetwork?: "main";
  now?: () => Date;
  /**
   * WALLET MODE (design/issue42/derived-keys-spec.md; owner decision D20: one backup for everything).
   * Without this option the service behaves exactly as before: every Box key is a key of its own with
   * a backup of its own. With it the service works on the wallet store of the same data directory
   * (wallet.boxw and its public record) and every Box key is DERIVED from the wallet's seed: receive
   * IDs are the store's to issue, under the check of specification 5.3 (prepareReceive), a Box is
   * bound to one of the wallet's key lines when it is imported, nothing is signed before the chain
   * check passed, and every change of the registry, the ledger or the archive is mirrored into the
   * wallet.
   */
  wallet?: WalletMode;
}

export interface WalletMode {
  /**
   * Opens the wallet store on the service's data directory. Default: the production store, with the
   * service's clock. The tests pass one that runs the container's floor scrypt cost.
   */
  openStore?: (dataDir: string) => WalletStore;
}

export interface ExportWriter {
  /** Writes the exact signed bytes to a file the owner chose and returns its path. */
  (bytes: Uint8Array, fileName: string): string | Promise<string>;
}

/**
 * A key of wallet mode: derived from the wallet's seed and covered by the ONE wallet backup. It
 * appears in listKeys() once the wallet issued its line as a receive ID (prepareReceive), or once
 * the wallet is restored (the service lists the wallet's lines as keys).
 */
export interface DerivedKeyDto extends KeyDto {
  origin: "derived";
  /** The key line the key belongs to. */
  line: number;
  /** K(line, keyIndex). */
  keyIndex: number;
  /** Fixed: what covers a derived key (it has no backup of its own). */
  backupNote: "covered by the wallet backup";
}

/**
 * Wallet mode's receive request. A receive ID is derived and covered by the ONE wallet backup, so
 * no variant, password, backup path or share path is taken: a request that brings one is refused.
 */
export interface WalletReceiveRequest {
  /** A name for the line; kept with the key and the line record. */
  label?: string;
}

/**
 * Wallet mode: every Box the service returns carries, besides BoxDto, where it sits on this wallet's
 * key lines (BoxDto.line, declared in shared/types.ts; required here, where wallet mode always sets it).
 */
export interface WalletBoxDto extends BoxDto {
  line: LineBindingDto | null;
}

/**
 * Wallet mode: the store's status, and whether this device is ahead of the wallet because the last
 * mirror failed. It answers without waiting for a mirror: `mirrorBehind` is true from the moment a
 * mirror fails until a later one succeeds (the next unlock tries again).
 */
export interface ServiceWalletStatus extends WalletStatus {
  /** True while the device holds a change the wallet does not: the last mirror failed, and none has succeeded since. */
  mirrorBehind: boolean;
  /** The sentence said about it, the one the next call that can throw refuses with; null while the wallet is level with the device. */
  mirrorMessage: string | null;
}

/**
 * Wallet mode: where a Box sits on this wallet's key lines. A Box is `held` only while its current
 * key is K(line, keyIndex) of a line it arrived on; everything else is locked here.
 */
/** What wallet mode says of a Box that was not located on this device (no `line`): it cannot be moved until it is imported again at its outpoint. */
export const BOX_NOT_LOCATED = "it was not located on one of this wallet's key lines on this device: import the Box at its outpoint first";

/** The one sentence of wallet mode for a Box this wallet cannot sign for (design/issue42/derived-keys-spec.md, 7.7). */
const LOCKED = "locked — this wallet cannot sign for it";

const PHASE_NAMES: PhaseName[] = ["PACKED", "SEALED", "OPENED"];

const EXPLANATIONS: Record<LedgerState | "unresolved", string> = {
  reserved: "Reserved for one signing intent; no signed bytes are archived yet. If the app stopped here, the key is treated as burned on the next start.",
  signed: "Signed. The exact bytes are archived. Send the move or save the file. This key cannot sign again.",
  released: "The archived signed bytes were written to a file. Export is not confirmation. This key cannot sign again.",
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
  /** Wallet mode only: the key is derived from the wallet's seed, K(line, keyIndex), and covered by the ONE wallet backup. */
  origin?: "derived";
  line?: number;
  keyIndex?: number;
}

/**
 * Wallet mode: where a Box sits on this wallet's key lines (design/issue42/derived-keys-spec.md,
 * section 3.5). Absent for a record made before, or outside, wallet mode, and for one that comes
 * from a backup: the line is found again by importing the Box at its outpoint.
 */
type StoredBinding =
  | {
      /** The Box sits on `line` since generation `startGen`; its current key is K(line, keyIndex). */
      kind: "held";
      line: number;
      /** The on-chain generation at which the Box arrived on the line, as decimal digits. */
      startGen: string;
      /** on-chain generation − start generation. */
      keyIndex: number;
      /** The on-chain generation of the output the Box was bound at, as decimal digits. */
      gen: string;
      reason: "";
      /** What the bind found, in one sentence. */
      detail: string;
      boundAt: string;
    }
  | {
      /** The Box was on `line` and left it (someone else's key, or one this wallet cannot account for). */
      kind: "left";
      line: number;
      startGen: string;
      keyIndex: null;
      gen: string;
      /** `LOCKED`: this wallet cannot sign for the Box. */
      reason: string;
      detail: string;
      boundAt: string;
    }
  | {
      /** The receive key of `line` occurs more than once in the Box's history: that key was consumed by its first stay. */
      kind: "conflict";
      line: number;
      startGen: null;
      keyIndex: null;
      gen: string;
      reason: string;
      detail: string;
      boundAt: string;
    }
  | {
      /** No receive key of this wallet is in the Box's history. */
      kind: "none";
      line: null;
      startGen: null;
      keyIndex: null;
      gen: string;
      reason: string;
      detail: string;
      boundAt: string;
    };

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
  /** Set once the bytes were handed to the chain by this app: the core's watch record (public). */
  watch?: WatchState | null;
  handoffOutcome?: "accepted" | "unclear";
  broadcastAt: string | null;
}

/** A Box the chain shows spent by a transaction this wallet did not sign. It is no longer where this wallet recorded it. */
interface StoredLost {
  kind: "raced";
  reason: string;
  at: string;
  /** The outpoint that was spent from under this wallet. Importing the same outpoint again stays refused. */
  outpoint: { txid: string; vout: number };
  /** The move this wallet signed, which can never confirm. */
  byTxid: string;
  /** The transaction that spent the Box, when the chain named it. */
  spentBy: string | null;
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
  /** Set when the chain proved the Box was raced away. Nothing can be planned, signed or applied for it. */
  lost?: StoredLost | null;
  /** Wallet mode: the Box's place on this wallet's key lines. Not mirrored into the wallet: it is found again by a new import. */
  binding?: StoredBinding | null;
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
  /** The ONE switch for broadcasting. True only when the owner turned it on; anything else reads as off. */
  allowBroadcast: boolean;
  allowBroadcastAt: string | null;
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
  private readonly policy: WalletPolicy & { fee: Funding["quote"] };
  private readonly freshContext: FreshContext;
  /** Reopened when a restore materialises the wallet's ledger into the data directory. */
  private ledger: KeyLedger;
  private readonly ledgerOptions: OpenOptions;
  private readonly now: () => Date;
  private readonly chainReader: ChainReader | undefined;
  private readonly scriptedExampleSend: boolean;
  private readonly chainNetwork: "main";
  /** The store of wallet mode; null outside it. */
  private readonly wallet: WalletStore | null;
  private registry: RegistryFile;
  private settingsFile: SettingsFile;
  private readonly plans = new Map<string, StoredPlan>();
  private closed = false;
  /** Wallet mode: the mirror the last registry write started. It never rejects; a failure is kept in `mirrorFailure`. */
  private mirror: Promise<void> = Promise.resolve();
  /** Wallet mode: the failure of a mirror that was not RECORD_BEHIND, thrown by the next call that can throw it. */
  private mirrorFailure: BoxsvRefused | null = null;
  /**
   * Wallet mode: the sentence of the last mirror that failed, shown by walletStatus from the moment
   * of the failure (it does not wait); cleared only when a later mirror succeeds. It stays while a
   * new try is running: the device is ahead until that try is done.
   */
  private mirrorBehind: string | null = null;
  /** Wallet mode: why the service itself is locking the wallet while it does; null when the store locks on its own (the idle lock). */
  private lockCause: string | null = null;

  private constructor(options: ServiceOptions, ledger: KeyLedger, wallet: WalletStore | null) {
    this.dataDir = options.dataDir;
    this.template = loadCollectionTemplate(options.artifactText);
    // Service-owned policy: G3 rehearsal rate and cap. Never accept these from wallet-mode IPC.
    this.policy = { network: COLLECTION.network, fee: { rate: { sats: 1n, bytes: 1n }, maxFeeSats: 250_000n } };
    this.freshContext = options.freshContext;
    this.now = options.now ?? (() => new Date());
    this.ledger = ledger;
    this.ledgerOptions = options.ledgerOptions ?? {};
    this.wallet = wallet;
    if (wallet !== null) {
      // every lock of the store is written to the audit trail as it happens, the idle lock included
      wallet.setLockListener(() => this.event("wallet.locked", { cause: this.lockCause ?? "idle" }));
    }
    this.chainReader = options.chainReader;
    this.scriptedExampleSend = options.scriptedExampleSend === true;
    this.chainNetwork = options.chainNetwork ?? "main";
    mkdirSync(this.dataDir, { recursive: true });
    const registry = readJson<Partial<RegistryFile>>(join(this.dataDir, "registry.json"), { version: 1, boxes: [], keys: [] });
    this.registry = {
      version: 1,
      boxes: Array.isArray(registry.boxes) ? registry.boxes.filter((b) => b && typeof b.boxId === "string") : [],
      keys: Array.isArray(registry.keys) ? registry.keys.filter((k) => k && typeof k.keyId === "string") : [],
    };
    const settings = readJson<Partial<SettingsFile>>(join(this.dataDir, "settings.json"), { version: 1, firstRunAcknowledgedAt: null });
    // fail closed: the broadcast switch reads as ON only when the file says exactly true
    this.settingsFile = {
      version: 1,
      firstRunAcknowledgedAt: typeof settings.firstRunAcknowledgedAt === "string" ? settings.firstRunAcknowledgedAt : null,
      allowBroadcast: settings.allowBroadcast === true,
      allowBroadcastAt: typeof settings.allowBroadcastAt === "string" ? settings.allowBroadcastAt : null,
    };
  }

  /**
   * Opens the wallet on `dataDir`. Opening the ledger reconciles what a crash left behind (a
   * reservation without bytes is burned and quarantined by the core). A lock a crashed process left
   * inside a critical section is refused (LEDGER_HELD) unless a human passes takeOverAbandonedLock.
   */
  static open(options: ServiceOptions): BoxsvService {
    let wallet: WalletStore | null = null;
    if (options.wallet !== undefined) {
      // the store reads its public record and writes nothing; it is opened first, so a refusal leaves nothing behind
      const openStore = options.wallet.openStore ?? ((dataDir: string) => WalletStore.open({ dataDir, now: options.now ?? (() => new Date()) }));
      try {
        wallet = openStore(options.dataDir);
      } catch (error) {
        throw walletRefusal(error);
      }
    }
    try {
      const ledger = KeyLedger.open(options.dataDir, options.ledgerOptions ?? {});
      return new BoxsvService(options, ledger, wallet);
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
    this.startMirror();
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
    // wallet mode: a Box is held only while it is bound, held, to one of the wallet's key lines (its key is derived and has no backup of its own)
    const backupVerified = this.wallet !== null ? this.heldOnLine(box) : current?.backup != null;
    const walletLine = this.wallet !== null ? { line: lineBindingDto(box) } : {};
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
      lost: box.lost ? { ...box.lost } : null,
      history: box.history.map((h) => ({ ...h })),
      importedAt: box.importedAt,
      updatedAt: box.updatedAt,
      ...walletLine,
    };
  }

  private pendingDto(box: StoredBox): PendingMoveDto | null {
    const pending = box.pending;
    if (!pending) return null;
    return {
      action: pending.action, planDigest: pending.planDigest, keyId: pending.keyId, intentId: pending.intentId, txid: pending.txid, bytes: pending.bytes,
      feeSats: pending.feeSats, targetKeyId: pending.targetKeyId, successor: { ...pending.successor }, signedAt: pending.signedAt, exportedTo: pending.exportedTo,
      exportedAt: pending.exportedAt, ledgerState: pending.keyId ? this.ledgerStateOf(pending.keyId) : null,
      watch: pending.watch ? watchDto(pending.watch) : null, broadcastAt: pending.broadcastAt ?? null,
    };
  }

  private toKeyDto(key: StoredKey): KeyDto {
    // a derived key is covered by the wallet backup: it reads as verified, and the Boxes it owns are its uses
    const covered = key.backup != null || key.origin === "derived";
    const usedBy = this.registry.boxes.filter((b) => covered && this.stateOf(b).owner === key.keyId).map((b) => b.boxId);
    return {
      keyId: key.keyId, label: key.label, backupVerified: covered, backup: key.backup ? variantOf(key.backup) : null,
      createdAt: key.createdAt, ledgerState: this.ledgerStateOf(key.keyId), usedBy,
      ...(key.origin === "derived" ? { origin: "derived", line: key.line, keyIndex: key.keyIndex, backupNote: "covered by the wallet backup" } : {}),
    };
  }

  // ---- settings and info ----------------------------------------------------------------------

  info(): AppInfoDto {
    return {
      version: "0.1.0",
      dataDir: this.dataDir,
      // "never" while the switch is off (the default); "owner-enabled" only after the owner turned it on
      broadcast: this.settingsFile.allowBroadcast === true ? "owner-enabled" : "never",
      chain: { reader: this.chainReader ? "whatsonchain" : "none", network: this.chainNetwork, contact: "only on an explicit owner action" },
      collection: { network: COLLECTION.network, issuerId: COLLECTION.issuerId, collectionId: COLLECTION.collectionId, artifactMd5: COLLECTION.artifactMd5, maskedTemplateHash: COLLECTION.maskedTemplateHash, kind: "fixture" },
    };
  }

  settings(): SettingsDto {
    return {
      firstRunAcknowledgedAt: this.settingsFile.firstRunAcknowledgedAt,
      allowBroadcast: this.settingsFile.allowBroadcast === true,
      allowBroadcastAt: this.settingsFile.allowBroadcastAt,
      broadcastNetwork: this.chainNetwork,
    };
  }

  /**
   * The owner acknowledged the first-run warning. Recorded, never assumed.
   */
  acknowledgeFirstRun(): SettingsDto {
    this.live();
    if (!this.settingsFile.firstRunAcknowledgedAt) {
      this.settingsFile.firstRunAcknowledgedAt = this.now().toISOString();
      atomicWrite(this.settingsPath(), JSON.stringify(this.settingsFile, null, 2) + "\n");
      this.event("first-run.acknowledged", {});
    }
    return this.settings();
  }

  /**
   * The ONE switch for broadcasting, off until the owner turns it on. It is persisted in the data
   * directory (settings.json) and read back as ON only when the file says exactly true. Turning it on
   * sends nothing: each broadcast stays a separate, explicit owner action.
   */
  setAllowBroadcast(enabled: boolean): SettingsDto {
    this.live();
    const on = enabled === true;
    if (on === this.settingsFile.allowBroadcast) return this.settings();
    this.settingsFile.allowBroadcast = on;
    this.settingsFile.allowBroadcastAt = on ? this.now().toISOString() : null;
    atomicWrite(this.settingsPath(), JSON.stringify(this.settingsFile, null, 2) + "\n");
    this.event(on ? "broadcast.enabled" : "broadcast.disabled", { network: this.chainNetwork });
    return this.settings();
  }

  /** The chain reader, or a refusal: without one nothing is asked of any network. */
  private reader(): ChainReader {
    if (!this.chainReader) refuse("CHAIN", "this run has no chain reader: nothing was asked of any network. Import the Box from its transaction (hex) instead.");
    return this.chainReader;
  }

  // ---- Boxes ----------------------------------------------------------------------------------

  /**
   * Registers a Box from the transaction that holds its output. The script is parsed with the core's
   * state parser and must be an official script of the pinned collection (G2 section 7): the code
   * region with the boxId slot zeroed must hash to the published template and the constructor's
   * genesis-state literals must be the canonical zeros. A tampered or foreign script is refused.
   */
  importBox(req: ImportBoxRequest, expected?: { txid: string }, preview = false): BoxDto {
    this.live();
    // ---- wallet mode: binding the Box needs the wallet's seed, so the wallet must be unlocked before anything is read ----
    if (this.wallet !== null) this.needWallet();
    if (typeof req?.parentTxHex !== "string" || req.parentTxHex.length < 2) refuse("ARGUMENT", "the parent transaction (hex) is required");
    let parent: Transaction;
    const parentTxHex = req.parentTxHex.trim();
    try { parent = Transaction.fromHex(parentTxHex); } catch { return refuse("ARGUMENT", "the parent transaction is not a transaction in hex"); }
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
    if (expected && (txid !== expected.txid || parent.toHex() !== parentTxHex)) {
      refuse("CHAIN", `the chain returned bytes that are not transaction ${expected.txid} (they hash to ${txid}): nothing was imported. That answer is not trusted; check the id and try again.`);
    }
    const label = typeof req.label === "string" && req.label.trim() ? req.label.trim().slice(0, 80) : "";
    const existing = this.registry.boxes.find((b) => b.boxId === parsed.identity.boxId);
    if (existing?.pending) refuse("PENDING", `${parsed.identity.boxId} has a signed move that was not applied yet; export it and apply the confirmed move first`);
    if (existing?.lost && existing.lost.outpoint.txid === txid && existing.lost.outpoint.vout === req.vout) {
      refuse("LOST", `that outpoint was raced away: ${existing.lost.reason}`);
    }
    // a lost Box imported again at ANOTHER outpoint was found where the chain shows it now: no longer lost
    const at = this.now().toISOString();
    const stored: StoredBox = existing ? {
      ...existing, label: label || existing.label, outpoint: { txid, vout: req.vout, satoshis: satoshis.toString() }, scriptHex, parentTxHex: parent.toHex(),
      official: true, officialReasons: [], holder: "unverified", lost: null, updatedAt: at,
    } : {
      boxId: parsed.identity.boxId, label, network: parsed.identity.network, issuerId: parsed.identity.issuerId, collectionId: parsed.identity.collectionId,
      outpoint: { txid, vout: req.vout, satoshis: satoshis.toString() }, scriptHex, parentTxHex: parent.toHex(),
      official: true, officialReasons: [], holder: "unverified", pending: null, history: [], importedAt: at, updatedAt: at,
    };
    // ---- wallet mode: the Box is bound to one of the wallet's key lines, which decides whether this wallet can sign for it; a preview binds nothing ----
    if (this.wallet !== null) this.bindToLine(stored, existing, parsed.state, !preview);
    if (preview) return this.toBoxDto(stored);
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
    // ---- wallet mode: the change is mirrored into the wallet, which must be unlocked ----
    if (this.wallet !== null) this.needWallet();
    const box = this.box(boxId);
    box.label = String(label ?? "").trim().slice(0, 80);
    box.updatedAt = this.now().toISOString();
    this.save();
    return this.toBoxDto(box);
  }

  /** Removes a Box from this wallet's list. Ledger records stay (they are the durable history). */
  forgetBox(boxId: string): void {
    this.live();
    if (this.wallet !== null) this.needWallet();
    const box = this.box(boxId);
    // ---- wallet mode: the recorded moves are what lets a Box be found on its key line again; a Box this wallet can still move is not forgotten here ----
    if (this.wallet !== null && box.history.length > 0 && !(box.binding && box.binding.kind !== "held")) {
      refuse("STATE", "in this wallet the record of a Box's moves is what lets the Box be found on its key line again: forgetting a Box this wallet can still move would leave it locked the next time it is imported. Nothing was removed.");
    }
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
   *
   * Wallet mode (receiveFromWallet): nothing is generated and no file is written. The wallet must be
   * unlocked (WALLET_LOCKED otherwise), and the ID is the wallet's next line, issued by the store
   * under the check of specification 5.3 with what only this service knows handed to it. Wallet
   * mode's request is a WalletReceiveRequest (a label, or nothing).
   */
  async prepareReceive(req: ReceiveRequest): Promise<KeyDto>;
  async prepareReceive(req: WalletReceiveRequest): Promise<DerivedKeyDto>;
  async prepareReceive(req: ReceiveRequest | WalletReceiveRequest): Promise<KeyDto> {
    this.live();
    // ---- wallet mode: the wallet first, unlocked; nothing is issued before it, and no key is made here ----
    if (this.wallet !== null) return this.receiveFromWallet(req);
    const ask = req as ReceiveRequest;
    if (!ask || typeof ask !== "object") refuse("ARGUMENT", "a receive request is required");
    const targets = this.backupTargets(ask);
    const label = typeof ask.label === "string" ? ask.label.trim().slice(0, 80) : "";
    const key = LamportPrivateKey.generate();
    try {
      const made = this.writeBackupFiles(key, ask.variant, ask.password, targets);
      const proof = await this.proveMade(ask.variant, made, key.keyId);
      const at = this.now().toISOString();
      const stored: StoredKey = {
        keyId: key.keyId, label: label || `receive ${this.registry.keys.length + 1}`,
        backup: { variant: ask.variant, backupFile: targets.backupPath, shareFiles: targets.sharePaths ?? [], createdAt: at, verifiedAt: proof.restoredAt },
        createdAt: at,
      };
      this.registry.keys = this.registry.keys.filter((k) => k.keyId !== key.keyId).concat(stored);
      this.save();
      this.event("key.created", { keyId: key.keyId, variant: ask.variant, backupFile: targets.backupPath, proof: proof.context });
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
    // ---- wallet mode: there is ONE backup for everything; a Box key has no backup of its own ----
    if (this.wallet !== null) refuse("STATE", "this wallet keeps one backup for everything: a Box key is covered by the wallet backup and has no backup of its own. Back the wallet up instead.");
    const box = this.box(req.boxId);
    if (box.lost) refuse("LOST", `this Box was raced away and is no longer where this wallet recorded it: ${box.lost.reason}`);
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

  private parseFeeOutpoint(fee: FeeInputRequest | undefined): { source: Transaction; outputIndex: number } {
    if (!fee || typeof fee !== "object") refuse("FEE_QUOTE", "a miner-fee quote and a fee input are required before anything is planned or signed");
    if (typeof fee.fundingTxHex !== "string" || !fee.fundingTxHex.trim()) refuse("ARGUMENT", "the funding transaction (hex) is required");
    let source: Transaction;
    try { source = Transaction.fromHex(fee.fundingTxHex.trim()); } catch { return refuse("ARGUMENT", "the funding transaction is not a transaction in hex"); }
    if (!Number.isSafeInteger(fee.outputIndex) || fee.outputIndex < 0) refuse("ARGUMENT", "the fee output index must be a non-negative integer");
    return { source, outputIndex: fee.outputIndex };
  }

  private rejectPastedFee(fee: FeeInputRequest | undefined): void {
    if (this.wallet && fee !== undefined) refuse("ARGUMENT", "In this wallet the network fee is paid from the wallet's own BSV. Nothing was signed.");
  }

  private async walletCoin(plan: BoxPlan, quotedFee = 0n) {
    const reader = this.chainReader as FeeReader | undefined;
    if (!reader?.unspent || !reader.outpointSpendStatus) return refuse("CHAIN_GATE", "Chain check failed (reader): This run cannot read the wallet's coins. Nothing was signed.");
    const address = this.withWallet(store => store.status().address);
    if (!address) return refuse("WALLET_LOCKED", "Unlock this wallet first.");
    const hash = new P2PKH().lock(address).toHex().slice(6, 46);
    // During planning size against the largest proven input, not a fabricated parent. If that
    // cannot leave change, no smaller coin can. Signing selects afresh with the quoted fee.
    const extra = plan.successorValue + (plan.payout?.satoshis ?? 0n) - plan.spent!.satoshis;
    const minimum = MIN_CHANGE_SATS + (extra > 0n ? extra : 0n);
    try {
      const input = await chooseFeeInput(reader, address, hash, minimum + quotedFee);
      return { address, input, minimum };
    } catch (error) {
      if (error instanceof InsufficientFunds) return refuse("CHAIN_GATE", error.message);
      return refuse("CHAIN_GATE", "Chain check failed (reader): Cannot check the wallet's coins. Nothing was signed.");
    }
  }

  private walletFunding({address, input}: {address: string; input: Funding["input"]}): Funding {
    const key = this.withWallet(store => store.withBsvKey(bytes => new PrivateKey(Array.from(bytes))));
    if (key.toAddress() !== address) return refuse("WALLET", "The wallet address changed. Nothing was signed.");
    return { key, input, quote: this.policy.fee };
  }

  private checkContract(hex: string, parents: string[]): string | null {
    const result = verifyInVm(hex, parents);
    return result.success ? null : result.error || "Script failed";
  }

  private async requireContract(plan: BoxPlan, receipt: {txid: string; txHex: string}, parent: Transaction, funding: Funding): Promise<void> {
    let error: string | null;
    try { error = this.checkContract(receipt.txHex, [parent.toHex(), funding.input.source.toHex()]); }
    catch { error = "Script verifier failed"; }
    if (error === null) return;
    this.plans.delete(plan.digest);
    this.event("move.rejected", { txid: receipt.txid, error });
    // Ledger consumption survives even though no pending (exportable) move is installed.
    this.startMirror();
    await this.mirrorSettled();
    refuse("BUILD", "The Box's own contract refused the move this wallet built, before anything left. Nothing was sent." +
      (plan.method === "claim" ? "" : " The key that signed is used and will not sign again."));
  }

  private parseFeeInput(fee: FeeInputRequest | undefined, outpoint?: { source: Transaction; outputIndex: number }): { funding: Funding; rateSats: bigint; rateBytes: bigint; maxFeeSats: bigint } {
    const { source, outputIndex } = outpoint ?? this.parseFeeOutpoint(fee);
    if (!fee || typeof fee.wif !== "string" || !/^[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(fee.wif.trim())) refuse("ARGUMENT", "the fee key must be a WIF private key");
    let key: PrivateKey;
    try { key = PrivateKey.fromWif(fee.wif.trim()); } catch { return refuse("ARGUMENT", "the fee key is not a valid WIF private key"); }
    const rateSats = parseAmount(String(fee.rateSats), "the fee rate (sats)");
    const rateBytes = parseAmount(String(fee.rateBytes), "the fee rate (bytes)");
    const maxFeeSats = parseAmount(String(fee.maxFeeSats), "the fee cap");
    const decision = feeQuoteDecision({ rate: { sats: rateSats, bytes: rateBytes }, maxFeeSats });
    if (!decision.ok) refuse("FEE_QUOTE", decision.message.replace(/^REJECTED: /, ""));
    return { funding: { quote: decision.plan, input: { source, outputIndex }, key }, rateSats, rateBytes, maxFeeSats };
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

  private targetPolicy(action: BoxAction, targetKeyId: string, acknowledge: boolean | undefined, walletOurs?: boolean): { ours: boolean } {
    // a one-time key that already signed (any ledger record) can never become an owner key again
    const used = this.ledgerStateOf(targetKeyId);
    if (used) refuse("KEY_USED", `the target key already has a ledger record (${used}). A one-time Lamport key signs once: half of it is public after one signature, so it can never be an owner key again. Choose a fresh receive key.`);
    // wallet mode: the caller says whether the next owner is a key of this wallet (it is computed there, from the seed)
    const ours = walletOurs ?? (this.key(targetKeyId)?.backup != null);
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
    // wallet mode: a claim is made for a Box someone else holds (no key of this wallet signs it), so a Box this wallet cannot sign for is no blocker for a claim
    if ((this.wallet === null || plan.method !== "claim") && box.holder !== "self" && box.holder !== "unverified") blockers.push("this Box was moved to a key this wallet does not hold");
    if (plan.method === "claim") return blockers;
    const ledgerState = this.ledgerStateOf(state.owner);
    if (ledgerState) blockers.push(ledgerBlocker(ledgerState));
    if (this.wallet === null && !this.key(state.owner)?.backup) blockers.push("the current key has no verified backup. The Box cannot be moved until its key's backup is verified.");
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
    if (box.lost) refuse("LOST", `this Box was raced away and is no longer where this wallet recorded it: ${box.lost.reason}`);
    if (box.pending) refuse("PENDING", `${box.boxId} has a signed move that was not applied yet; export it and apply the confirmed move before planning another`);
    // ---- wallet mode: the wallet must be unlocked, and the next owner is computed there, not chosen ----
    this.rejectPastedFee(req.fee);
    const walletTarget = this.wallet !== null ? await this.walletPlan(box, req) : null;
    // wallet mode: a claim is made for a Box someone else holds (no key of this wallet signs it), so the Box need not be held here
    const claiming = this.wallet !== null && (req.action as BoxAction) === "claim";
    if (!claiming && box.holder !== "self" && box.holder !== "unverified") refuse("HOLDER", `${box.boxId} was moved to a key this wallet does not hold`);
    const state = this.stateOf(box);
    const action = req.action as BoxAction;
    const targetKeyId = walletTarget?.targetKeyId ?? (typeof req.targetKeyId === "string" ? req.targetKeyId.trim().toLowerCase() : "");
    if (!isHex32(targetKeyId)) refuse("ARGUMENT", "the next owner's key ID (32 bytes of hex) is required");
    if (targetKeyId === "00".repeat(32)) refuse("ARGUMENT", "the next owner's key ID must be non-zero: every Box transaction rotates the key");
    const target = this.targetPolicy(action, targetKeyId, req.acknowledgeExternalTarget, walletTarget?.ours);
    const pasted = this.wallet ? null : this.parseFeeInput(req.fee);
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
    const coin = pasted ? null : await this.walletCoin(plan);
    const funding = pasted?.funding ?? this.walletFunding(coin!);
    try { verifyPlan(plan, this.template); } catch (error) { return refuse("PLAN", `the plan does not verify (${(error as Error).message})`); }
    let settled: SettledFunding;
    try {
      settled = quoteMove(plan, this.template, Transaction.fromHex(box.parentTxHex), funding);
    } catch (error) {
      if (coin && error instanceof BuildRefused && error.code === "UNDERFUNDED") return refuse("CHAIN_GATE", new InsufficientFunds({}).message);
      const code = error instanceof BuildRefused ? error.code : "BUILD";
      return refuse(code === "FEE_QUOTE" ? "FEE_QUOTE" : "BUILD", (error as Error).message.replace(/^REJECTED: /, ""));
    }
    if (coin && (!settled.changeOutput || BigInt(coin.input.source.outputs[coin.input.outputIndex]!.satoshis!) < coin.minimum + settled.feeSats)) {
      refuse("CHAIN_GATE", new InsufficientFunds({}).message);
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
   *
   * Wallet mode: there is no backup step for a derived key. After the checks above, and before
   * anything is reserved, the chain check (chain-gate.ts) must prove the Box is where the record says,
   * on the key of its line and at the plan's generation; a refusal is CHAIN_GATE and leaves the ledger
   * and the wallet untouched. The key is then DERIVED from the seed for this call only, inside the
   * store's withSeed. If the mirror into the wallet fails after the signature (anything but
   * RECORD_BEHIND), the call throws the plain sentence of a device ahead of its wallet: the signature
   * exists, is archived and is the Box's pending move.
   */
  async signAction(req: SignRequest): Promise<SignedDto> {
    this.live();
    // ---- wallet mode: the wallet first, unlocked; nothing of the plan is read before it ----
    if (this.wallet !== null) await this.walletReady();
    this.rejectPastedFee(req?.fee);
    const entry = this.plans.get(req?.planId ?? "");
    if (!entry) refuse("PLAN", "unknown plan: plan the action again before signing");
    const plan = entry.plan;
    try { verifyPlan(plan, this.template); } catch (error) { return refuse("PLAN", `the plan does not verify (${(error as Error).message})`); }
    const box = this.box(entry.boxId);
    if (box.lost) refuse("LOST", `this Box was raced away and is no longer where this wallet recorded it: ${box.lost.reason}`);
    if (box.pending) refuse("PENDING", "a signed move is already waiting; this app never signs a Box twice");
    // wallet mode: a claim is made for a Box someone else holds (no key of this wallet signs it), so the Box need not be held here
    const claiming = this.wallet !== null && plan.method === "claim";
    if (!claiming && box.holder !== "self" && box.holder !== "unverified") refuse("HOLDER", "this Box was moved to a key this wallet does not hold");
    const spent = plan.spent;
    if (!spent || spent.txid !== box.outpoint.txid || spent.vout !== box.outpoint.vout) refuse("STATE", "the Box's outpoint changed since this plan was made: plan again");
    const state = this.stateOf(box);
    const isClaim = plan.method === "claim";
    // The public fee outpoint and its chain answer are checked before either the wallet seed or the
    // fee WIF is opened. Only an explicit unspent answer passes; an absent or unclear reader refuses.
    const ownFunding = this.wallet ? await this.walletCoin(plan, entry.quote.feeSats) : null;
    const feeOutpoint = ownFunding?.input ?? this.parseFeeOutpoint(req.fee);
    if (!isClaim && !ownFunding) {
      const reader = this.chainReader as Partial<import('../../../src/boxsv/woc').PreSendReader> | undefined;
      if (!reader) refuse('CHAIN_GATE', 'Chain check failed (reader): This run has no chain reader, so the Box cannot be checked against the chain and nothing is signed.');
      const why = await feeRefusal(reader, feeOutpoint.source.id('hex'), feeOutpoint.outputIndex);
      if (why) refuse('CHAIN_GATE', `${why} Nothing was signed. Choose another output for the fee or wait for a block, then plan again.`);
    }
    // ---- wallet mode: the record's key must be the key of its line, the plan must move the Box to the next key of that line, and the chain must prove the record. Nothing is reserved before that. A claim derives no key and is not signed by an owner, so the chain check does not run for it: its target is checked instead (walletClaimGate) ----
    let claimLine: number | null = null;
    let walletKey: { line: number; keyIndex: number; ours: boolean } | null = null;
    if (this.wallet !== null) {
      if (plan.method === "claim") claimLine = this.walletClaimGate(box, plan);
      else walletKey = await this.walletGate(box, plan);
    }
    const walletOurs = this.wallet === null ? undefined : plan.method === "claim" ? claimLine !== null : walletKey?.ours === true;
    this.targetPolicy(plan.action as BoxAction, plan.successor.owner, entry.acknowledgeExternal, walletOurs);
    if (!isClaim) {
      const used = this.ledgerStateOf(state.owner);
      if (used) refuse(codeForLedger(used), ledgerBlocker(used));
      if (this.wallet === null && !this.key(state.owner)?.backup) refuse("NO_BACKUP", "the Box's current key has no verified backup: nothing is signed until it does");
    }
    const funding = ownFunding ? this.walletFunding(ownFunding) : this.parseFeeInput(req.fee, feeOutpoint).funding;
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
    if (!isClaim) {
      const reader = this.chainReader as Partial<import('../../../src/boxsv/woc').PreSendReader> | undefined;
      // Derived keys already passed the full Box gate; imported keys need an explicit Box read too.
      if (!walletKey) {
        let status;
        try {status = await reader?.outpointSpendStatus?.(box.outpoint.txid,box.outpoint.vout);} catch { /* fail closed */ }
        if(status!=='unspent') refuse('CHAIN_GATE', 'The Box output was not answered unspent. Nothing was signed. Locate the Box and plan again.');
      }
    }
    let owner: LamportPrivateKey | null = null;
    try {
      let lamport: SignedDto["lamport"] = null;
      let pending: StoredPending;
      const signedAt = this.now().toISOString();
      if (isClaim) {
        const receipt = await executeClaim({ request: request as MoveRequest & { action: "claim" }, template: this.template, policy: this.policy, parent, funding });
        if (this.wallet) await this.requireContract(plan, receipt, parent, funding);
        pending = {
          action: "claim", planDigest: plan.digest, keyId: null, intentId: null, txid: receipt.txid, bytes: receipt.bytes, feeSats: receipt.feeSats.toString(),
          targetKeyId: plan.successor.owner, successor, claimTxHex: receipt.txHex, signedAt, exportedTo: null, exportedAt: null, watch: null, broadcastAt: null,
        };
        this.event("claim.signed", { boxId: box.boxId, txid: receipt.txid, bytes: receipt.bytes, feeSats: pending.feeSats, targetKeyId: pending.targetKeyId });
        // ---- wallet mode: the claim puts the Box on the receive key of one of this wallet's lines: that line is the Box's from the successor generation (specification 7.3 step 4), written into the wallet before the claim is kept ----
        if (this.wallet !== null && claimLine !== null) this.bindLineOf(box.boxId, claimLine, plan.successor.gen);
      } else {
        // the key is restored for this call only; the core reserves it BEFORE the secret is opened
        // wallet mode: pass a deriver so the key is derived ONLY AFTER ledger.reserve succeeds (and destroyed immediately after signing)
        let ownerArg: LamportPrivateKey | (() => LamportPrivateKey);
        if (this.wallet !== null) {
          ownerArg = () => this.withWallet((store) => store.withSeed((seed) => deriveBoxKey(seed, walletKey!.line, walletKey!.keyIndex)));
        } else {
          owner = this.restoreRegisteredKey(this.key(state.owner)!, req.password);
          if (owner.keyId !== state.owner) {
            refuse("BACKUP", "the backup restores another key than the Box's current owner key");
          }
          ownerArg = owner;
        }
        const { receipt, grant } = await executeOwnerMove({ request, template: this.template, policy: this.policy, parent, funding, ledger: this.ledger, intentId, owner: ownerArg });
        if (this.wallet) await this.requireContract(plan, receipt, parent, funding);
        lamport = receipt.lamport;
        pending = {
          action: receipt.action as BoxAction, planDigest: plan.digest, keyId: grant.keyId, intentId: grant.intentId, txid: receipt.txid, bytes: receipt.bytes, feeSats: receipt.feeSats.toString(),
          targetKeyId: plan.successor.owner, successor, claimTxHex: null, signedAt, exportedTo: null, exportedAt: null, watch: null, broadcastAt: null,
        };
        this.event("move.signed", { boxId: box.boxId, action: pending.action, txid: receipt.txid, bytes: receipt.bytes, feeSats: pending.feeSats, keyId: grant.keyId, intentId, targetKeyId: pending.targetKeyId, messageDigest: receipt.lamport?.messageDigest ?? null });
      }
      box.pending = pending;
      box.updatedAt = signedAt;
      this.plans.delete(plan.digest);
      this.save();
      if (this.wallet !== null) await this.mirrorSettled();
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
    // ---- wallet mode: the release changes the ledger, which is mirrored: the wallet must be unlocked ----
    if (this.wallet !== null) await this.walletReady();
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
      if (this.wallet !== null) await this.mirrorSettled();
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
    if (this.wallet !== null) await this.mirrorSettled();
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
   * The signed bytes of a pending move, read from the ledger archive (never re-signed). With
   * `requireExport` they must also have been written to the owner's file for outside confirmation.
   */
  private signedBytesOf(box: StoredBox, requireExport: boolean): { pending: StoredPending; txHex: string } {
    const pending = box.pending;
    if (!pending) refuse("STATE", "nothing is signed for this Box");
    let txHex: string;
    if (pending.keyId) {
      const retrieval = this.ledger.retrieve(pending.keyId);
      if (!retrieval) refuse("STATE", "the ledger holds no record of the signing key");
      if (retrieval.record.state !== "released" && retrieval.record.state !== "signed") refuse("STATE", "the signing key has no usable archive");
      if (requireExport && retrieval.record.state !== "released") refuse("STATE", "export the signed bytes to a file first");
      if (!retrieval.bytes) refuse("STATE", "the ledger record holds no archived bytes; nothing can leave this wallet");
      txHex = toHex(retrieval.bytes);
    } else {
      txHex = pending.claimTxHex ?? "";
      if (!txHex) refuse("STATE", "the signed claim's bytes are missing; nothing can leave this wallet");
    }
    if (requireExport && pending.exportedTo === null) refuse("STATE", "export the signed bytes to a file first");
    if (Transaction.fromHex(txHex).id("hex") !== pending.txid) refuse("STATE", "the archive does not match the recorded transaction");
    return { pending, txHex };
  }

  /**
   * The Box moves to the successor output of the archived transaction: the outpoint, the script, the
   * parent every later spend needs, and the key (a target this wallet did not back up marks the Box
   * as external). Signs nothing; used by the owner's own confirmation and by the chain watch.
   */
  private moveForward(box: StoredBox, pending: StoredPending, vout: number, scriptHex: string, satoshis: bigint, txHex: string, via: "owner" | "chain"): void {
    const target = parseBoxScript(fromHex(scriptHex), this.template).state.owner;
    if (target !== pending.targetKeyId) refuse("STATE", "the archived transaction does not move the Box to the planned key");
    const txid = Transaction.fromHex(txHex).id("hex");
    if (txid !== pending.txid) refuse("STATE", "the archived bytes are not the transaction that was signed; nothing is applied");
    const ours = this.key(target)?.backup != null;
    const at = this.now().toISOString();
    box.history.push({ action: pending.action, txid, fromTxid: box.outpoint.txid, fromVout: box.outpoint.vout, toKeyId: target, at, via, signingKey: pending.keyId, signedHex: txHex });
    box.outpoint = { txid, vout, satoshis: satoshis.toString() };
    box.scriptHex = scriptHex;
    box.parentTxHex = txHex;
    box.holder = ours ? "self" : "external";
    // ---- wallet mode: the record follows the Box along its key line ----
    if (this.wallet !== null) this.advanceLine(box, pending, target, scriptHex);
    box.pending = null;
    box.updatedAt = at;
    this.save();
    this.event("move.applied", { boxId: box.boxId, action: pending.action, txid, vout, fromKeyId: pending.keyId, toKeyId: target, holder: box.holder, via });
  }

  /**
   * The owner confirms the exported transaction was broadcast and confirmed ELSEWHERE. The Box's
   * outpoint moves to the successor (output 0 of the archived transaction, never a rebuilt one), the
   * key becomes the target key, and a target this wallet did not back up marks the Box as external.
   */
  applyConfirmedMove(boxId: string): BoxDto {
    this.live();
    // ---- wallet mode: the record's key line advances with the move, which needs the wallet's seed ----
    if (this.wallet !== null) this.needWallet();
    const box = this.box(boxId);
    if (box.lost) refuse("LOST", `this Box was raced away and is no longer where this wallet recorded it: ${box.lost.reason}`);
    if (box.pending?.watch || box.pending?.broadcastAt || this.sending.has(boxId)) refuse('STATE', 'This wallet is tracking the move. Check the chain.');
    const { pending, txHex } = this.signedBytesOf(box, true);
    const output = Transaction.fromHex(txHex).outputs[0];
    if (!output) refuse("STATE", "the archived transaction has no Box output");
    const scriptHex = toHex(Uint8Array.from(output.lockingScript.toBinary()));
    // ---- wallet mode: a move that puts the Box on a line of this wallet binds that line in the wallet first, before the record is touched (bindArrival) ----
    if (this.wallet !== null) this.bindArrival(box, pending, scriptHex);
    this.moveForward(box, pending, 0, scriptHex, BigInt(output.satoshis ?? 0), txHex, "owner");
    return this.toBoxDto(box);
  }

  // ---- chain: import by id, broadcast, follow -------------------------------------------------

  /**
   * Registers a Box by the id of the transaction that holds its output: ONE read-only lookup through
   * the chain reader, then exactly the import path of the hex import (parsed with the core's state
   * parser, official check against the pinned collection). The bytes must hash to the given id.
   */
  async importBoxFromChain(req: ImportBoxFromChainRequest, preview = false): Promise<BoxDto> {
    this.live();
    // ---- wallet mode: the Box is bound when the record is built, which needs the seed: refused before the chain is asked ----
    if (this.wallet !== null) this.needWallet();
    if (!req || typeof req !== "object" || !isHex32(req.txid)) refuse("ARGUMENT", "the transaction id must be 64 hex characters");
    if (!Number.isSafeInteger(req.vout) || req.vout < 0) refuse("ARGUMENT", "the output index must be a non-negative integer");
    const reader = this.reader();
    let parentTxHex: string;
    try {
      parentTxHex = await reader.fetchTxHex(req.txid);
    } catch (error) {
      return refuse("CHAIN", chainMessage(error));
    }
    const label = typeof req.label === "string" ? req.label : undefined;
    return this.importBox({ parentTxHex, vout: req.vout, ...(label !== undefined ? { label } : {}) }, { txid: req.txid }, preview);
  }

  /**
   * Sends the archived signed bytes. Refused while the broadcast switch
   * is off (the default), refused for an unusable archive, refused for a move that
   * was already handed to the chain. An accepted send starts the watch; an unclear outcome starts it
   * too, because only the chain can say from there - and nothing is ever sent twice by this app.
   */
  private readonly sending = new Set<string>();
  async sendNow(boxId: string): Promise<BroadcastDto> {
    if (this.sending.has(boxId)) refuse('BROADCAST', 'A submission is in progress.');
    this.sending.add(boxId);
    try { return await this.submitArchived(boxId); } finally { this.sending.delete(boxId); }
  }
  private async submitArchived(boxId: string): Promise<BroadcastDto> {
    this.live();
    // the switch comes first: while it is off this method refuses everything and reveals nothing
    if (this.settingsFile.allowBroadcast !== true) {
      refuse("BROADCAST", "Nothing was sent. Broadcasting is switched off. This app sends nothing until you turn on 'Allow this app to send signed transactions (real BSV)' in Settings; the signed file is yours to broadcast with a tool you trust.");
    }
    // ---- wallet mode: the watch record this starts is mirrored into the wallet, which must be unlocked ----
    if (this.wallet !== null) await this.walletReady();
    const box = this.box(boxId);
    if (box.lost) refuse("LOST", `this Box was raced away and is no longer where this wallet recorded it: ${box.lost.reason}`);
    const { pending, txHex } = this.signedBytesOf(box, false);
    if (pending.watch || pending.broadcastAt) {
      if (!pending.watch) refuse("BROADCAST", "this move already has a send time; nothing is sent again");
      refuse("BROADCAST", isWatchTerminal(pending.watch.status)
        ? `this move was already handed to the chain and its watch ended (${pending.watch.status}); nothing is sent again. ${pending.watch.note}`
        : "this signed move was already handed to the chain by this app; the same bytes are never sent twice. Check the chain instead.");
    }
    if (box.collectionId !== COLLECTION.collectionId) {
      refuse('BROADCAST', 'Nothing was sent. This wallet cannot tell which collection this Box belongs to, so it did not send.');
    }
    if (!this.scriptedExampleSend) {
      refuse('BROADCAST', 'Nothing was sent. This is an example Box: it is not on a chain, so there is nothing to send.');
    }
    const reader = this.reader() as ReturnType<typeof this.reader> & Partial<import("../../../src/boxsv/woc").PreSendReader>;
    let spent;
    try { spent = await reader.outpointSpendStatus?.(box.outpoint.txid, box.outpoint.vout); }
    catch { return refuse("CHAIN", "Nothing was sent. This wallet could not read the chain, so it did not send."); }
    if (spent === "spent") return refuse("CHAIN", "Nothing was sent. This Box has already moved.");
    if (spent !== "unspent") {
      return refuse("CHAIN", "Nothing was sent. The chain's answer was not clear, so this wallet did not send.");
    }
    const feeInput = Transaction.fromHex(txHex).inputs[1];
    if (!feeInput?.sourceTXID) return refuse('CHAIN','Nothing was sent. The signed move does not identify its fee output.');
    const why = await feeRefusal(reader, feeInput.sourceTXID, feeInput.sourceOutputIndex);
    if (why) return refuse('CHAIN', `${why} Nothing was sent. Keep the signed move and check the chain before continuing.`);
    const at = this.now();
      pending.watch = startWatch({
        boxId: box.boxId, spent: { txid: box.outpoint.txid, vout: box.outpoint.vout }, txid: pending.txid,
        successor: { gen: pending.successor.gen, owner: pending.targetKeyId }, broadcastAt: at.getTime(),
      });
      pending.broadcastAt = at.toISOString();
      box.updatedAt = pending.broadcastAt;
      this.save();
    const started = (outcome: "accepted" | "unclear", note: string): BroadcastDto => {
      pending.handoffOutcome = outcome;
      this.save();
      return { boxId: box.boxId, txid: pending.txid, outcome, note, broadcastAt: at.toISOString(), watch: watchDto(pending.watch!) };
    };
    // wallet mode: the watch record is a change on this device; the call returns once the wallet holds it
    const settled = async (result: BroadcastDto): Promise<BroadcastDto> => {
      if (this.wallet !== null) await this.mirrorSettled();
      return result;
    };
    let answer: { txid: string } | undefined;
    try {
      answer = await reader.broadcast(txHex);
    } catch (error) {
      const detail = chainMessage(error);
      if (error instanceof ChainError && error.code === "BROADCAST_REJECTED") {
        pending.watch = null;
        pending.broadcastAt = null;
        delete pending.handoffOutcome;
        this.save();
        this.event("move.broadcast-refused", { boxId, txid: pending.txid, network: this.chainNetwork });
        // wallet mode: the watch record was taken back on this device; the wallet must hold that too
        if (this.wallet !== null) await this.mirrorSettled();
        refuse("BROADCAST", `${detail} Nothing was accepted. The signed bytes stay archived.`);
      }
      const result = started("unclear", `The outcome is unclear (${detail}). The transaction may or may not have been accepted. This wallet will not send it again: use "Check the chain" to see whether it arrives.`);
      this.event("move.broadcast-unclear", { boxId, txid: pending.txid, network: this.chainNetwork });
      return settled(result);
    }
    if (typeof answer?.txid !== "string" || answer.txid !== pending.txid) {
      const result = started("unclear", `The outcome is unclear: the node did not name the transaction that was sent. The transaction may or may not have been accepted. This wallet will not send it again: use "Check the chain" to see whether it arrives.`);
      this.event("move.broadcast-unclear", { boxId, txid: pending.txid, network: this.chainNetwork });
      return settled(result);
    }
    this.event("move.broadcast", { boxId, txid: pending.txid, network: this.chainNetwork });
    return settled(started("accepted", `The node accepted the transaction (${pending.txid}). It is NOT confirmed yet: use "Check the chain" to follow it until it is applied.`));
  }

  /**
   * ONE step of the watch of a move this app broadcast, on the owner's request (nothing polls). The
   * core's watch decides: applied moves the Box to the successor output the chain shows; a race marks
   * the Box lost, with the sentence that explains it, and nothing can be planned, signed, broadcast or
   * applied for it again; the other failures keep the move, with their explanation, for a human.
   */
  async applyAfterConfirmation(boxId: string): Promise<BoxDto> {
    this.live();
    if (this.wallet !== null) this.needWallet();
    const box = this.box(boxId);
    const pending = box.pending;
    if (!pending) refuse("STATE", "no signed move to follow");
    if (!pending.watch) {
      refuse("STATE", "this signed move was not sent by this app, so there is nothing to follow here. If you broadcast the exported file with another tool and it confirmed, use 'it confirmed - apply'.");
    }
    const at = this.now();
    let step: WatchStep;
    if (isWatchTerminal(pending.watch.status)) {
      // the watch already ended: its record is final and nothing is asked of the chain
      step = { kind: pending.watch.status === "applied" ? "applied" : "failed", state: pending.watch, reason: pending.watch.note };
    } else {
      try {
        step = await watchSpend(this.reader(), pending.watch, { now: at.getTime(), template: this.template });
      } catch (error) {
        return refuse("CHAIN", chainMessage(error));
      }
    }
    const before = pending.watch.status;
    pending.watch = step.state;
    box.updatedAt = at.toISOString();
    if (step.state.status === "applied") {
      const located = step.state.located!;
      const { txHex } = this.signedBytesOf(box, false);
      const output = Transaction.fromHex(txHex).outputs[located.vout];
      if (!output || toHex(Uint8Array.from(output.lockingScript.toBinary())) !== located.scriptHex) {
        refuse("STATE", "the archived transaction does not carry, at the output the chain shows, what the watch located; nothing was applied");
      }
      // ---- wallet mode: the wallet can have locked while the chain was asked; the record is not touched before it is checked again. A move that puts the Box on a line of this wallet binds that line in the wallet first (bindArrival) ----
      if (this.wallet !== null) {
        this.needWallet();
        this.bindArrival(box, pending, located.scriptHex);
      }
      this.moveForward(box, pending, located.vout, located.scriptHex, BigInt(output.satoshis ?? 0), txHex, "chain");
      if (this.wallet !== null) await this.mirrorSettled();
      return this.toBoxDto(box);
    }
    if (step.state.status === "raced") {
      const lost: StoredLost = {
        kind: "raced", reason: step.reason, at: at.toISOString(), outpoint: { txid: box.outpoint.txid, vout: box.outpoint.vout },
        byTxid: pending.txid, spentBy: step.state.failure?.spentBy ?? null,
      };
      box.lost = lost;
      box.pending = null;
      this.save();
      this.event("box.lost", { boxId, byTxid: pending.txid, spentBy: lost.spentBy, fromTxid: lost.outpoint.txid, fromVout: lost.outpoint.vout });
      return this.toBoxDto(box);
    }
    this.save();
    if (step.state.status !== before) this.event(`move.watch.${step.state.status}`, { boxId, txid: pending.txid });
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
          txid: this.registry.boxes.find(b => b.pending?.keyId === keyId)?.pending?.txid ?? this.registry.boxes.flatMap(b => b.history).find(h => h.signingKey === keyId)?.txid,
          keyId, intentId: record.intentId, state: record.state, reason: record.reason ?? null,
          bytes: record.bytes ? { file: record.bytes.file, sha256: record.bytes.sha256, length: record.bytes.length } : null,
          created: record.created, updated: record.updated, boxIds, explanation: this.registry.boxes.some(b => b.history.some(h => h.via === 'owner' && h.signingKey === keyId)) ? 'Applied on your word · not checked by this wallet' : EXPLANATIONS[record.state],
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

  // ---- wallet mode -------------------------------------------------------------------------------------
  //
  // Active only when the service was opened with the `wallet` option (design/issue42/derived-keys-
  // spec.md; owner decision D20: one backup for everything). The files of the data directory stay the
  // working copies. The wallet's payload is the durable mirror that travels inside the owner's
  // backup: every registry write starts ONE wallet.update carrying the device's registry, ledger
  // records and archive (the ledger change of the same operation always comes before that write).
  // The service keeps no seed and no key beyond one call: both live in the store's session and reach
  // this code inside withSeed, as a copy that is zeroed when the callback returns.

  /** Wallet mode: whether a wallet is here and open, its address while open, the backup on record and the idle lock; and whether this device is ahead of the wallet (the last mirror failed). Answered without waiting for a mirror. */
  walletStatus(): ServiceWalletStatus {
    this.live();
    return { ...this.withWallet((store) => store.status()), mirrorBehind: this.mirrorBehind !== null, mirrorMessage: this.mirrorBehind };
  }

  /**
   * Wallet mode: sets the wallet up and leaves it LOCKED (specification 7.1 step 5). The store makes
   * the keys, writes the device copy and the first backup, and proves that backup in this process;
   * the wallet is locked right after that succeeds. The owner unlocks it for a session: nothing is
   * issued, located or signed before.
   */
  async setupWallet(password: string, backupPath: string): Promise<ServiceWalletStatus> {
    this.live();
    const wallet = this.needWalletMode();
    const status = await this.fromWallet((store) => store.create(password, backupPath));
    this.event("wallet.setup", { backup: status.backup?.path ?? "" });
    this.lockFor("setup", wallet);
    return this.walletStatus();
  }

  /**
   * Wallet mode: opens the wallet for this session, then brings the device and the wallet to agree
   * (specification 7.2 step 3) before anything else. Where they cannot be brought to agree, the
   * wallet is locked again and the refusal says why.
   */
  async unlockWallet(password: string): Promise<ServiceWalletStatus> {
    this.live();
    await this.fromWallet((store) => store.unlock(password));
    await this.walletUnlocked();
    this.event("wallet.unlocked", {});
    return this.walletStatus();
  }

  /**
   * Wallet mode, after the store is unlocked by the app's own wallet step (wallet-lifecycle.ts opens
   * the same store): the unlock reconcile of unlockWallet (specification 7.2 step 3), with its
   * refusal. The device's records and the wallet's are brought to agree before anything else; where
   * they cannot be, the wallet is locked again and the refusal says why.
   */
  async walletUnlocked(): Promise<void> {
    this.live();
    const wallet = this.needWalletMode();
    try {
      await this.reconcileWithWallet();
    } catch (error) {
      this.lockFor("unlock-refused", wallet);
      throw error;
    }
  }

  /** Wallet mode: locks now (the store zeroes the seed, the key and the data key). The store's idle lock needs no call here: every call that needs the seed is refused while the wallet is locked. `cause` is what the audit trail says: the owner's lock, or the lock at the end of a setup. */
  lockWallet(cause: "owner" | "setup" = "owner"): void {
    this.live();
    const wallet = this.needWalletMode();
    // the store tells the listener once when the wallet was open; a wallet that is locked already is only logged here
    const wasOpen = this.withWallet((store) => store.status()).unlocked;
    this.lockFor(cause, wallet);
    if (!wasOpen) this.event("wallet.locked", { cause });
  }

  /** Wallet mode: a lock the service asks for, told apart from the store's idle lock in the audit trail. */
  private lockFor(cause: string, wallet: WalletStore): void {
    this.lockCause = cause;
    try {
      wallet.lock();
    } finally {
      this.lockCause = null;
    }
  }

  /** Wallet mode: writes the current wallet to `path` as a backup. The store proves the new file before it takes the target's name. */
  async backupWallet(path: string): Promise<WalletBackupStatus> {
    this.live();
    await this.walletReady();
    const saved = await this.fromWallet((store) => store.backupAgain(path));
    this.event("wallet.backup-saved", { path: saved.path });
    return saved;
  }

  /**
   * Wallet mode: restores the wallet from the owner's backup file onto a data directory that holds no
   * wallet and no records, and leaves it unlocked. The wallet's registry, ledger records and archived
   * bytes are materialised into the data directory's files, and the ledger is opened with its
   * existing crash reconcile. The transaction that holds a Box is not in the wallet: a Box is located
   * again, and bound to its key line again, by importing it at its outpoint.
   */
  async restoreWallet(backupPath: string, password: string): Promise<ServiceWalletStatus> {
    this.live();
    const wallet = this.needWalletMode();
    const boxes = this.registry.boxes.length;
    const records = this.deviceLedger().length;
    if (boxes > 0 || records > 0) {
      refuse("STATE", `a backup is restored onto an empty data directory, and this one already holds ${boxes} Box record(s) and ${records} ledger record(s). Nothing was changed: restore into a new data directory.`);
    }
    const payload = await this.fromWallet((store) => store.restoreFrom(backupPath, password));
    this.writeRestoredWallet(wallet, payload);
    await this.settleRestoredWallet(payload);
    return this.walletStatus();
  }

  /**
   * Wallet mode, after the app's own restore (wallet-lifecycle.ts opened the same store from the
   * owner's backup): what restoreWallet does after the store's restore, on what the store holds now.
   * The wallet's Box records, ledger records and archived bytes are materialised into the data
   * directory's files, the ledger is opened with its existing crash reconcile, and a record that
   * reconcile changed is mirrored. Without this the device would hold no copy of the wallet's records,
   * and its first mirror would write that emptiness into the wallet.
   */
  async walletRestored(): Promise<void> {
    this.live();
    const wallet = this.needWalletMode();
    const payload = this.withWallet((store) => store.records());
    this.writeRestoredWallet(wallet, payload);
    await this.settleRestoredWallet(payload);
  }

  /** Wallet mode, at restore: the wallet's records into this data directory, then the ledger opened with its crash reconcile. Never a half-restored wallet: on a failure what was written goes, and so does the device copy the store just made. */
  private writeRestoredWallet(wallet: WalletStore, payload: Pick<WalletPayload, "registry" | "lines" | "ledger" | "archive">): void {
    const written: string[] = [];
    try {
      this.materialiseWallet(payload, written);
      try {
        this.ledger = KeyLedger.open(this.dataDir, this.ledgerOptions);
      } catch (error) {
        if (error instanceof LedgerHeldError) refuse("LEDGER_HELD", `${error.message} The lock is left behind only by a process that died inside a critical section; a human decides whether to take it over. Never an automatic retry.`);
        throw error;
      }
    } catch (error) {
      // never a half-restored wallet: what this call wrote goes, and so does the device copy the store just made
      for (const path of written) { try { unlinkSync(path); } catch { /* not written */ } }
      let left: string[] = [];
      try { left = wallet.erase(); } catch (eraseError) { left = [(eraseError as Error).message]; }
      this.close();
      const reason = error instanceof BoxsvRefused ? error.message : `the wallet's files could not be written (${(error as Error).message})`;
      refuse(error instanceof BoxsvRefused ? error.code : "IO", `${reason} The wallet file was ${left.length === 0 ? "removed again: no wallet is on this computer" : `NOT removed (${left.join(" ")}): ask for help before restoring again`}.`);
    }
  }

  /** Wallet mode, at restore: the audit line, and a record the ledger's crash reconcile changed is mirrored into the wallet. */
  private async settleRestoredWallet(payload: Pick<WalletPayload, "ledger" | "archive">): Promise<void> {
    this.plans.clear();
    this.event("wallet.restored", { boxes: this.registry.boxes.length, ledger: payload.ledger.length, archive: payload.archive.length });
    // the crash reconcile may have changed a record: then the wallet takes what the device holds now
    const device = this.deviceLedger();
    if (!(device.length === payload.ledger.length && device.every((record, i) => sameLedgerRecord(record, payload.ledger[i]!)))) {
      this.startMirror();
      await this.mirrorSettled();
    }
  }

  /** Wallet mode: where a Box sits on this wallet's key lines; null where it was not located on this device. */
  lineBinding(boxId: string): LineBindingDto | null {
    this.live();
    this.needWalletMode();
    return lineBindingDto(this.box(boxId));
  }

  /** Wallet mode: the store. Outside wallet mode every wallet method refuses with STATE. */
  private needWalletMode(): WalletStore {
    if (this.wallet === null) refuse("STATE", "this run is not in wallet mode: the service was opened without the wallet option");
    return this.wallet;
  }

  /** Wallet mode, before a synchronous call that needs the seed or changes what the wallet mirrors: the wallet must be unlocked, and a mirror that failed earlier is thrown (after one more try is started, so that the next call finds it done when the cause is gone). */
  private needWallet(): WalletStore {
    const wallet = this.needWalletMode();
    this.requireUnlocked();
    this.raiseMirrorFailure();
    return wallet;
  }

  /** Wallet mode: WALLET_LOCKED while the wallet is locked (or when there is none yet), with a sentence that says nothing was read or written. */
  private requireUnlocked(): void {
    const status = this.withWallet((store) => store.status());
    if (!status.unlocked) {
      refuse("WALLET_LOCKED", status.exists
        ? "The wallet is locked. Unlock it first; nothing was read or written."
        : "There is no wallet on this computer yet. Set one up, or restore it from your backup.");
    }
  }

  /**
   * The same for a call that awaits: the mirror an earlier call left running is waited for first,
   * so its failure is this call's refusal and not a later one's; and a mirror that failed is tried
   * once more here, because this call can wait for it.
   */
  private async walletReady(): Promise<void> {
    if (this.wallet === null) return;
    await this.mirror;
    this.requireUnlocked();
    // a mirror that failed is tried once more here, because this call can wait for it
    if (this.mirrorFailure !== null || this.mirrorBehind !== null) {
      this.mirrorFailure = null;
      this.startMirror();
      await this.mirrorSettled();
    }
  }

  /** Runs `run` with the store. A refusal of the store comes out as one of the service's: LOCKED as WALLET_LOCKED, anything else as WALLET with the store's own sentence and code. */
  private withWallet<T>(run: (store: WalletStore) => T): T {
    const wallet = this.needWalletMode();
    try {
      return run(wallet);
    } catch (error) {
      throw walletRefusal(error);
    }
  }

  private async fromWallet<T>(run: (store: WalletStore) => Promise<T>): Promise<T> {
    const wallet = this.needWalletMode();
    try {
      return await run(wallet);
    } catch (error) {
      throw walletRefusal(error);
    }
  }

  /**
   * Wallet mode: the mirror. ONE wallet.update carrying the device's registry, ledger records and
   * archive, started by every registry write. RECORD_BEHIND is not a failure (the wallet is saved;
   * only its note file is behind). Any other failure is kept and thrown by the next call that can
   * throw it: the device is then ahead of the wallet, and the next unlock adopts its records. From
   * the moment of the failure walletStatus says so (`mirrorBehind`), until a later mirror succeeds.
   */
  private startMirror(): void {
    if (this.wallet === null) return;
    const store = this.wallet;
    let update: { registry: WalletBoxRecord[]; ledger: LedgerRecord[]; archive: ArchiveEntry[] };
    try {
      update = this.walletMirror();
    } catch (error) {
      // what the device holds cannot be written into the wallet as it is: the operation that changed it is complete, the next call that can throw says this
      const failure = mirrorRefusal(error);
      this.mirrorFailure = failure;
      this.mirrorBehind = failure.message;
      this.mirror = Promise.resolve();
      this.event("wallet.mirror-failed", { code: failure.code });
      return;
    }
    const run: Promise<void> = store.update(update).then(
      () => { if (this.mirror === run) { this.mirrorFailure = null; this.mirrorBehind = null; } },
      (error: unknown) => {
        if (this.mirror !== run) return;
        // the wallet is saved, only its note file is behind: the device is not ahead of the wallet
        if (error instanceof WalletStoreError && error.code === "RECORD_BEHIND") { this.mirrorFailure = null; this.mirrorBehind = null; return; }
        const failure = mirrorRefusal(error);
        this.mirrorFailure = failure;
        this.mirrorBehind = failure.message;
        this.event("wallet.mirror-failed", { code: failure.code });
      },
    );
    this.mirror = run;
  }

  /** Wallet mode: waits for the mirror of the changes a call made. A failure that is not RECORD_BEHIND is thrown. */
  private async mirrorSettled(): Promise<void> {
    await this.mirror;
    this.raiseMirrorFailure();
  }

  private raiseMirrorFailure(): void {
    const failure = this.mirrorFailure;
    if (failure === null) return;
    this.mirrorFailure = null;
    // the device is ahead of the wallet: one more try is started, so that the next call finds it done when the cause is gone
    this.startMirror();
    throw failure;
  }

  /** What the wallet mirrors, in the order it holds it: the registry without what the wallet does not carry, the ledger records, and the archived bytes each record names. */
  private walletMirror(): { registry: WalletBoxRecord[]; ledger: LedgerRecord[]; archive: ArchiveEntry[] } {
    const ledger = this.deviceLedger();
    const archive: ArchiveEntry[] = [];
    for (const record of ledger) {
      if (!record.bytes) continue;
      let bytes: Uint8Array | null;
      try {
        bytes = this.ledger.retrieve(record.keyId)?.bytes ?? null;
      } catch (error) {
        // the ledger refuses the key: a record it could not read, or bytes that are not the ones it archived
        refuse("IO", `the archived bytes of key ${record.keyId} cannot be read from this device's ledger (${(error as Error).message}): the wallet was not updated`);
      }
      if (!bytes) refuse("IO", `the archived bytes of key ${record.keyId} (${record.bytes.file}) are missing: the wallet was not updated`);
      archive.push({ id: `${record.keyId}.${record.intentId}`, tx: toHex(bytes) });
    }
    const ascending = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return {
      registry: this.registry.boxes.map(walletBoxRecord).sort((a, b) => ascending({ id: a.boxId }, { id: b.boxId })),
      ledger,
      archive: archive.sort(ascending),
    };
  }

  /**
   * The ledger records on this device (keys/<keyId>.json), ascending by key ID. A record that cannot
   * be read, or is not one this version understands, is a refusal: a wallet mirrored without it
   * would be a wallet that forgot a used key.
   */
  private deviceLedger(): LedgerRecord[] {
    const dir = this.ledgerDir();
    const records: LedgerRecord[] = [];
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        const keyId = name.length === 69 && name.endsWith(".json") ? name.slice(0, 64) : "";
        if (!isHex32(keyId)) continue;
        let record: LedgerRecord;
        try {
          record = JSON.parse(readFileSync(join(dir, name), "utf8")) as LedgerRecord;
        } catch {
          refuse("IO", `the ledger record of key ${keyId} cannot be read: the wallet was not updated`);
        }
        const bytes = record?.bytes;
        if (!record || record.version !== 1 || record.keyId !== keyId || typeof record.intentId !== "string" || record.intentId.length === 0 || record.intentId.length > 128
          || !["reserved", "signed", "released", "quarantined"].includes(record.state) || typeof record.created !== "string" || typeof record.updated !== "string"
          || ((record.state === "signed" || record.state === "released") && (typeof bytes?.sha256 !== "string" || !Number.isSafeInteger(bytes.length)))) {
          refuse("IO", `the ledger record of key ${keyId} is not a record this version understands: the wallet was not updated`);
        }
        records.push(record);
      }
    }
    return records.sort((a, b) => (a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0));
  }

  /**
   * Wallet mode, at unlock: the device and the wallet are brought to agree (specification 7.2 step 3).
   * A ledger record the device holds and the wallet lacks is adopted by the wallet, and re-sealed:
   * the device is ahead, as after a crash between a ledger write and the wallet's rewrite. A record
   * the wallet holds and the device lacks is written to the device. With no public record at all and
   * a ledger that is not empty, the origin of that ledger is unknown: refused.
   *
   * Where the device is ahead in any other way, it is adopted here too, with one mirror: a registry
   * change the wallet does not hold yet (a mirror that failed or never finished before the last
   * lock), or a mirror this process knows it could not make. The device's files are the working
   * copies; the wallet is their mirror.
   *
   * Box records are a union, as the ledger is. A Box record the wallet holds and this device lacks
   * is written to this device FIRST (adoptBoxes): so a device whose registry file is missing or
   * damaged, and therefore holds no Box record, never mirrors an empty or a smaller Box list over
   * the wallet's, and the pending moves and claim bytes in the wallet's records are not lost. A
   * record this device holds for the same Box stays the device's, and is mirrored as before.
   */
  private async reconcileWithWallet(): Promise<void> {
    const status = this.withWallet((store) => store.status());
    let device: LedgerRecord[];
    try {
      device = this.deviceLedger();
    } catch (error) {
      // a ledger record this device holds cannot be read: whether the device is ahead cannot even be told
      if (error instanceof BoxsvRefused) throw mirrorRefusal(error);
      throw error;
    }
    if (!status.publicRecordExists && device.length > 0) {
      refuse("STATE", `provenance unknown: this computer holds ${device.length} key ledger record${device.length === 1 ? "" : "s"} but no public record of the wallet, so it cannot be told whether the wallet file is older than its own ledger. Nothing was changed and the wallet stays locked. Restore from your newest backup, or ask for help.`);
    }
    const mirrored = this.withWallet((store) => store.records());
    const onDevice = new Set(device.map((record) => record.keyId));
    const missing = mirrored.ledger.filter((record) => !onDevice.has(record.keyId));
    if (missing.length > 0) this.materialiseLedger(missing, mirrored.archive);
    // before any mirror: what only the wallet holds of the Box records is written to this device
    const unheld = mirrored.registry.filter((record) => !this.registry.boxes.some((box) => box.boxId === record.boxId));
    if (unheld.length > 0) this.adoptBoxes(unheld, mirrored.lines);
    const now = this.deviceLedger();
    const ledgerDiffers = !(now.length === mirrored.ledger.length && now.every((record, i) => sameLedgerRecord(record, mirrored.ledger[i]!)));
    const registryDiffers = !sameRegistry(this.registry.boxes, mirrored.registry);
    if (ledgerDiffers || registryDiffers || this.mirrorFailure !== null || this.mirrorBehind !== null) {
      this.mirrorFailure = null;
      this.startMirror();
      await this.mirrorSettled();
    }
  }

  /**
   * Writes ledger records, and the archived bytes each of them names, into this device's ledger
   * directory. The bytes come first: a crash never leaves a record that claims bytes it does not
   * have. Returns what was written; on a failure everything written is removed again.
   */
  private materialiseLedger(records: readonly LedgerRecord[], archive: readonly ArchiveEntry[]): string[] {
    const dir = this.ledgerDir();
    const bytesOf = new Map(archive.map((entry) => [entry.id, entry.tx]));
    const written: string[] = [];
    try {
      mkdirSync(dir, { recursive: true });
      for (const record of records) {
        if (!record.bytes) continue;
        const tx = bytesOf.get(`${record.keyId}.${record.intentId}`);
        if (tx === undefined) refuse("STATE", `the wallet's ledger names archived bytes the wallet does not carry (key ${record.keyId})`);
        const path = join(dir, `${record.keyId}.${record.intentId}.tx`);
        atomicWrite(path, fromHex(tx));
        written.push(path);
      }
      for (const record of records) {
        const path = join(dir, `${record.keyId}.json`);
        atomicWrite(path, JSON.stringify(record) + "\n");
        written.push(path);
      }
      return written;
    } catch (error) {
      for (const path of written) { try { unlinkSync(path); } catch { /* not written */ } }
      if (error instanceof BoxsvRefused) throw error;
      return refuse("IO", `a ledger record could not be written to this device (${(error as Error).message}). Nothing of it was kept.`);
    }
  }

  /** Wallet mode, at restore: writes what the wallet holds into the data directory's files: registry.json with the Box records and the wallet's keys, then the ledger with its archived bytes. */
  private materialiseWallet(payload: Pick<WalletPayload, "registry" | "lines" | "ledger" | "archive">, written: string[]): void {
    // the wallet's key list is rebuilt from its line map (lineKeysOf): a line record carries no time, so a restored key's createdAt is the time of the restore
    const registry: RegistryFile = { version: 1, boxes: payload.registry.map(storedBoxFromRecord), keys: lineKeysOf(payload.lines, this.now().toISOString()) };
    const registryPath = this.registryPath();
    // the file first: what this process holds is replaced only once it is on the disk
    atomicWrite(registryPath, JSON.stringify(registry, null, 2) + "\n");
    this.registry = registry;
    written.push(registryPath);
    written.push(...this.materialiseLedger(payload.ledger, payload.archive));
  }

  /**
   * Wallet mode, at unlock: Box records the wallet holds and this device lacks are written to this
   * device, before any mirror (reconcileWithWallet). The registry takes them, and the key list
   * takes every key of the wallet's line map it does not list yet, as the restore rebuilds it. The
   * file is written first; what this process holds follows only once it is on the disk. Nothing is
   * mirrored here, and a Box this device holds a record of is not touched: that record is the
   * working copy.
   */
  private adoptBoxes(records: readonly WalletBoxRecord[], lines: readonly LineRecord[]): void {
    const keys = [...this.registry.keys];
    for (const key of lineKeysOf(lines, this.now().toISOString())) {
      if (!keys.some((held) => held.keyId === key.keyId)) keys.push(key);
    }
    const registry: RegistryFile = { version: 1, boxes: [...this.registry.boxes, ...records.map(storedBoxFromRecord)], keys };
    const path = this.registryPath();
    atomicWrite(path, JSON.stringify(registry, null, 2) + "\n");
    this.registry = registry;
    this.event("wallet.boxes-adopted", { boxes: records.map((record) => record.boxId).join(",") });
  }

  /**
   * Wallet mode: issues the next receive ID (specification 5.3). The check is the store's, made
   * from what the wallet itself holds; what only this service knows is handed to it as
   * `extraForbidden` (forbiddenOwners): the current owner of every Box record, and, with a reader
   * configured, the owner of every output of every Box's history as the chain shows it.
   *
   * The chain is asked here because the owner asked for a receive ID (the app's standing posture:
   * chain reads happen only on an explicit owner action). A reader that cannot answer is a refusal
   * (CHAIN) and nothing is issued: the check is never skipped for a Box that could not be walked.
   * Without a reader the ID is issued on what the wallet and this device hold.
   *
   * The key is listed as derived, with its line; it is covered by the wallet backup.
   */
  private async receiveFromWallet(req: WalletReceiveRequest): Promise<DerivedKeyDto> {
    await this.walletReady();
    if (req !== undefined && req !== null && (typeof req !== "object" || Array.isArray(req))) refuse("ARGUMENT", "a receive request is an object with a label, or nothing");
    const brought = (["variant", "password", "backupPath", "sharePaths"] as const).find((name) => req !== undefined && req !== null && (req as Record<string, unknown>)[name] !== undefined);
    if (brought !== undefined) {
      refuse("ARGUMENT", `in this wallet a receive ID is derived and covered by the wallet backup: it has no backup of its own, so "${brought}" is not taken here. Ask for the ID with a label only. Nothing was issued.`);
    }
    const label = typeof req?.label === "string" ? req.label.trim().slice(0, 80) : "";
    const extraForbidden = await this.forbiddenOwners();
    const issued = await this.fromWallet((store) => store.receiveId(label, { extraForbidden }));
    const at = this.now().toISOString();
    const stored: StoredKey & { origin: "derived"; line: number; keyIndex: number } = { keyId: issued.keyId, label: label || `line ${issued.line}`, backup: null, createdAt: at, origin: "derived", line: issued.line, keyIndex: 0 };
    // the ID is the wallet's before it is listed: the line is spent and on the disk
    this.registry.keys = this.registry.keys.filter((k) => k.keyId !== issued.keyId).concat(stored);
    this.save();
    await this.mirrorSettled();
    this.event("key.created", { keyId: issued.keyId, variant: "derived", backupFile: "", proof: "wallet" });
    return this.toDerivedKeyDto(stored);
  }

  /**
   * Wallet mode: the owner key IDs a receive ID must never equal, beyond what the wallet itself
   * holds (the store adds the key IDs of its line map and of the Box records it mirrors): the current
   * owner of every Box record, and, where a reader is configured, the owner of every output of every
   * Box's history as the chain shows it (chain-walk.ts). A history that cannot be walked is a
   * refusal: the check is not skipped for a Box that could not be read.
   *
   * The walk is cut short only where this device's record accounts for the whole history of the Box
   * back to its genesis (recordAccountsForWholeHistory): then every owner before the output the Box
   * is at is in the record the store checks, and the walk reads that one output and stops. So a Box
   * this wallet received and has not lost sight of costs one chain request. Any other Box is walked
   * to its genesis: what this device never recorded is known only to the chain. And the chain must
   * show, at the outpoint the record names, the Box the record names: another Box is a refusal, and
   * nothing is issued.
   */
  private async forbiddenOwners(): Promise<string[]> {
    const forbidden = new Set<string>();
    for (const box of this.registry.boxes) {
      const owner = this.safeOwner(box);
      if (isHex32(owner)) forbidden.add(owner);
    }
    if (this.chainReader === undefined) return [...forbidden];
    for (const box of this.registry.boxes) {
      let walk: ChainWalk;
      try {
        walk = await walkBoxHistory(this.chainReader, { txid: box.outpoint.txid, vout: box.outpoint.vout }, this.template, this.recordAccountsForWholeHistory(box) ? { known: [box.outpoint.txid] } : undefined);
      } catch (error) {
        refuse("CHAIN", `receive IDs are not issued while the history of Box ${box.label || box.boxId} cannot be read from the chain (${chainMessage(error)}). Nothing was issued.`);
      }
      if (walk.boxId !== box.boxId) {
        refuse("CHAIN", `receive IDs are not issued while the chain shows another Box than this device recorded for Box ${box.label || box.boxId} at its outpoint (the chain shows ${walk.boxId}). Nothing was issued.`);
      }
      for (const owner of walk.owners) forbidden.add(owner);
    }
    return [...forbidden];
  }

  /**
   * Wallet mode: whether this device's record of the Box accounts for every output the Box had,
   * back to its genesis. It does when the owner sequence the record can build (ownerSequenceOf, the
   * sequence locate binds by) holds one owner for every generation before the output the Box is at.
   * Only then may the walk for a receive ID stop at that output. A record that begins after the
   * genesis, or that is wrong, leaves the walk whole: the owners this device never recorded are
   * known to the chain alone.
   */
  private recordAccountsForWholeHistory(box: StoredBox): boolean {
    try {
      return ownerSequenceOf(box, this.stateOf(box), box.outpoint.txid)[0]?.gen === 0n;
    } catch {
      return false;
    }
  }

  /** Wallet mode: a derived key as the service hands it out: origin "derived", its line, and covered by the wallet backup. */
  private toDerivedKeyDto(key: StoredKey & { origin: "derived"; line: number; keyIndex: number }): DerivedKeyDto {
    return { ...this.toKeyDto(key), origin: "derived", line: key.line, keyIndex: key.keyIndex, backupNote: "covered by the wallet backup" };
  }

  /** Wallet mode: whether the Box is bound, held, to one of the wallet's key lines. */
  private heldOnLine(box: StoredBox): boolean {
    return box.holder === "self" && box.binding?.kind === "held";
  }

  /** Wallet mode: where a Box this wallet holds sits on its key line; for any other Box HOLDER, with the one sentence of a Box this wallet cannot sign for. */
  private heldBinding(box: StoredBox): { line: number; keyIndex: number; startGen: string; detail: string } {
    const binding = box.binding;
    if (box.holder === "self" && binding?.kind === "held") {
      return { line: binding.line, keyIndex: binding.keyIndex, startGen: binding.startGen, detail: binding.detail };
    }
    refuse("HOLDER", `${box.boxId} is ${LOCKED}: ${binding && binding.kind !== "held" ? binding.detail : BOX_NOT_LOCATED}.`);
  }

  /**
   * Wallet mode, when a Box record is built (both import paths): binds the Box to one of the
   * wallet's key lines (specification 3.5, line-bind.ts) over every line the wallet issued and the
   * 1,024 lines beyond its counter. The owner sequence is the one this device can account for
   * (ownerSequenceOf), not the chain walk of specification 3.6.
   *
   * `held` makes the Box this wallet's to move: the record carries its line, its start generation
   * and its key index, and, where the wallet's line map holds that line, the line is marked bound to
   * the Box from that generation (specification 7.3 step 3; wallet-store.ts bindLine). A preview
   * (`record` false) binds nothing into the wallet. `left`, `none` and `conflict` make it a Box this
   * wallet cannot sign for: `holder: "external"`, with the reason "locked — this wallet cannot sign
   * for it". A `held` Box whose line another Box of this wallet holds already is such a Box too
   * (specification 7.7): one key line holds one Box, and the second is never signed.
   */
  private bindToLine(box: StoredBox, existing: StoredBox | undefined, state: BoxState, record: boolean): void {
    this.needWallet();
    const history = ownerSequenceOf(existing, state, box.outpoint.txid);
    let verdict: BoxLineMatch;
    try {
      verdict = this.withWallet((store) => {
        const { lines, nextLine } = store.records();
        return bindBoxToLine((fn) => store.withSeed(fn), history, lines.map((line) => line.index), nextLine);
      });
    } catch (error) {
      if (error instanceof BoxsvRefused) throw error;
      refuse("STATE", `the Box could not be bound to a key line of this wallet (${(error as Error).message}). Nothing was imported`);
    }
    const at = this.now().toISOString();
    const gen = state.gen.toString();
    if (verdict.kind === "held") {
      // one key line holds one Box (specification 7.7): a line that another Box of this wallet holds already is not this Box's
      const taken = this.lineTakenBy(verdict.lineIndex, existing ?? box);
      if (taken !== null) {
        box.holder = "external";
        box.binding = { kind: "conflict", line: verdict.lineIndex, startGen: null, keyIndex: null, gen, reason: LOCKED, detail: `key line ${verdict.lineIndex} of this wallet is bound to another Box of this wallet (${taken}): one key line holds one Box`, boundAt: at };
        return;
      }
      // by compare only: the key of the line at the key index is the owner the Box has on chain
      const ownerKeyId = this.withWallet((store) => store.withSeed((seed) => deriveKeyId(seed, verdict.lineIndex, verdict.keyIndex)));
      if (ownerKeyId === state.owner) {
        // the line is the Box's from the generation it arrived at: written into the wallet before the record is kept
        if (record) this.bindLineOf(box.boxId, verdict.lineIndex, verdict.startGen);
        box.holder = "self";
        box.binding = {
          kind: "held", line: verdict.lineIndex, startGen: verdict.startGen.toString(), keyIndex: verdict.keyIndex, gen, reason: "",
          detail: `on key line ${verdict.lineIndex} of this wallet: it arrived there at generation ${verdict.startGen} and now sits on key index ${verdict.keyIndex}`, boundAt: at,
        };
        return;
      }
      box.holder = "external";
      box.binding = { kind: "none", line: null, startGen: null, keyIndex: null, gen, reason: LOCKED, detail: "the Box's owner is not the key of the key line its record names", boundAt: at };
      return;
    }
    box.holder = "external";
    if (verdict.kind === "left") {
      box.binding = { kind: "left", line: verdict.lineIndex, startGen: verdict.startGen.toString(), keyIndex: null, gen, reason: LOCKED, detail: `it was on key line ${verdict.lineIndex} of this wallet and is no longer on the keys of that line (it left the line, or its history on this device is incomplete)`, boundAt: at };
    } else if (verdict.kind === "conflict") {
      const taken = this.lineTakenBy(verdict.lineIndex, existing ?? box);
      box.binding = { kind: "conflict", line: verdict.lineIndex, startGen: null, keyIndex: null, gen, reason: LOCKED, boundAt: at, detail: taken !== null
        ? `key line ${verdict.lineIndex} of this wallet is bound to another Box of this wallet (${taken}): one key line holds one Box`
        : `the receive key of key line ${verdict.lineIndex} occurs twice in the Box's history as this device recorded it, so that key was consumed by its first stay` };
    } else {
      box.binding = { kind: "none", line: null, startGen: null, keyIndex: null, gen, reason: LOCKED, detail: "no receive key of this wallet is in the Box's history as this device knows it", boundAt: at };
    }
  }

  /**
   * Wallet mode, at plan: the next owner of an action that keeps the Box is the next key of the Box's
   * line, deriveKeyId(seed, line, keyIndex + 1); a request that names another one is refused. For a
   * transfer, and for a claim (specification 3.5 and 7.3 step 4), it is a receive key of this wallet
   * whose line is free; for a transfer it may also be an external key the owner confirms (targetPolicy
   * refuses that without the confirmation). A claim buys a Box from someone else: no key of this
   * wallet signs it, so the Box need not be held here; the line the claim puts the Box on is bound to
   * it when the claim is made.
   */
  private async walletPlan(box: StoredBox, req: PlanRequest): Promise<{ targetKeyId: string; ours: boolean }> {
    await this.walletReady();
    const action = req.action as BoxAction;
    if (action === "claim") {
      const targetKeyId = typeof req.targetKeyId === "string" ? req.targetKeyId.trim().toLowerCase() : "";
      if (!isHex32(targetKeyId)) refuse("ARGUMENT", "the next owner's key ID (32 bytes of hex) is required");
      if (targetKeyId === "00".repeat(32)) refuse("ARGUMENT", "the next owner's key ID must be non-zero: every Box transaction rotates the key");
      return { targetKeyId, ours: this.freeLine(targetKeyId, box) };
    }
    const binding = this.heldBinding(box);
    if (action !== "transfer") {
      const next = this.nextKeyOf(binding);
      const asked = typeof req.targetKeyId === "string" ? req.targetKeyId.trim().toLowerCase() : "";
      if (asked !== "" && asked !== next) refuse("ARGUMENT", `in this wallet the next owner of ${action} is the next key of the Box's line (${next}); it is not chosen. Leave the next owner to the wallet.`);
      return { targetKeyId: next, ours: true };
    }
    const targetKeyId = typeof req.targetKeyId === "string" ? req.targetKeyId.trim().toLowerCase() : "";
    if (!isHex32(targetKeyId)) refuse("ARGUMENT", "the next owner's key ID (32 bytes of hex) is required");
    if (targetKeyId === "00".repeat(32)) refuse("ARGUMENT", "the next owner's key ID must be non-zero: every Box transaction rotates the key");
    const line = this.withWallet((store) => store.records().lines.find((issued) => issued.receiveKeyId === targetKeyId) ?? null);
    if (line === null) return { targetKeyId, ours: false };
    if (line.index === binding.line) refuse("ARGUMENT", "that key is the receive key of the Box's own line: a Box that leaves its line comes back on a new one. Choose another receive key of this wallet, or the buyer's key.");
    return { targetKeyId, ours: this.freeLine(targetKeyId, box) };
  }

  /**
   * Wallet mode: whether `keyId` is the receive key of an issued line of this wallet, for a move that
   * puts a Box on it (a transfer from another line, or a claim). Only while that line is free
   * (requireLineFree); where it is not, the call refuses. A key that is no receive key of this wallet
   * is another's: false, and the owner confirms it (targetPolicy).
   */
  private freeLine(keyId: string, box: StoredBox): boolean {
    const line = this.withWallet((store) => store.records().lines.find((issued) => issued.receiveKeyId === keyId) ?? null);
    if (line === null) return false;
    this.requireLineFree(line, box, keyId);
    return true;
  }

  /**
   * Wallet mode: a line of this wallet may receive a Box only while it is free (specification 7.7: one
   * key line holds one Box): no Box of this wallet holds it, no other Box is bound to it in the wallet's
   * line map, the map does not bind it to this same Box already (a line is bound once), and no signed
   * move is waiting to put a Box on it. An excluded line was never issued.
   */
  private requireLineFree(line: LineRecord, box: StoredBox, keyId: string): void {
    if (line.state === "excluded") {
      refuse("ARGUMENT", `that key is the receive key of key line ${line.index}, which this wallet excluded: it was never issued for receiving. Choose a receive key of this wallet.`);
    }
    const taken = this.lineTakenBy(line.index, box);
    if (taken !== null) refuse("STATE", `that receive key belongs to key line ${line.index}, which already holds another Box of this wallet (${taken}): one key line holds one Box.`);
    // the map binds a line once, to one generation: a line that held this Box already does not take it back
    if (line.state === "bound" && line.boxId === box.boxId) {
      refuse("STATE", `that receive key's line (key line ${line.index}) held this Box already, from generation ${line.startGen}: a Box that leaves its line comes back on a new one. Choose another receive key of this wallet.`);
    }
    const waiting = this.registry.boxes.find((b) => b !== box && b.pending?.targetKeyId === keyId);
    if (waiting) refuse("STATE", `a signed move of Box ${waiting.label || waiting.boxId} is waiting to put a Box on that receive key: one key line holds one Box.`);
  }

  /**
   * Wallet mode: the Box a line is taken by, or null while the line is free: a Box of this device's
   * records that is held on it, or the Box the wallet's line map is bound to (also on a device that
   * was restored). `except` is the Box being placed or located, which does not take its own line
   * from itself.
   */
  private lineTakenBy(line: number, except: StoredBox | undefined): string | null {
    const holder = this.registry.boxes.find((b) => b !== except && this.heldOnLine(b) && b.binding?.kind === "held" && b.binding.line === line);
    if (holder) return holder.label || holder.boxId;
    const boundTo = this.withWallet((store) => store.records().lines.find((issued) => issued.index === line) ?? null);
    if (boundTo === null || boundTo.state !== "bound" || boundTo.boxId === null || boundTo.boxId === except?.boxId) return null;
    const known = this.registry.boxes.find((b) => b.boxId === boundTo.boxId);
    return known ? known.label || known.boxId : boundTo.boxId;
  }

  /**
   * Wallet mode: the wallet's line map says the line is the Box's, from the generation the Box arrived
   * at (specification 7.3 steps 3 and 4). Written before anything that depends on it is kept.
   *
   * Only a line the map holds is written. A Box can sit on a line beyond the wallet's key counter (a
   * backup older than that line, a second device: found through the search window of specification
   * 3.5); that line has no record to bind, and the binding lives in the Box's record alone.
   */
  private bindLineOf(boxId: string, line: number, startGen: bigint | number): void {
    if (!this.withWallet((store) => store.records().lines.some((issued) => issued.index === line))) return;
    const generation = BigInt(startGen);
    if (generation > BigInt(Number.MAX_SAFE_INTEGER)) {
      refuse("STATE", `the Box arrived on key line ${line} at generation ${generation}, which is beyond what this wallet records. Nothing was written.`);
    }
    this.withWallet((store) => store.bindLine(line, boxId, Number(generation)));
  }

  /** Wallet mode: K(line, keyIndex + 1) by compare only; refused where the line has no key left. */
  private nextKeyOf(binding: { line: number; keyIndex: number }): string {
    if (binding.keyIndex >= 0xffff_ffff) refuse("STATE", "every key index of this Box's line is used: this wallet cannot move the Box on. Ask for help.");
    return this.withWallet((store) => store.withSeed((seed) => deriveKeyId(seed, binding.line, binding.keyIndex + 1)));
  }

  /**
   * Wallet mode, before a signature: the chain check of chain-gate.ts over the Box record, which must
   * pass. `ownerKeyId` is the record's key, keyId(line, keyIndex) of the line the Box is bound to;
   * `generation` is the plan's spent generation. A refusal is CHAIN_GATE: it names the check that
   * failed and carries the gate's own sentence, and the ledger and the wallet are untouched, because
   * the reservation comes after this. No reader configured is CHAIN_GATE too.
   */
  private async walletGate(box: StoredBox, plan: BoxPlan): Promise<{ line: number; keyIndex: number; ours: boolean }> {
    this.needWallet();
    const binding = this.heldBinding(box);
    const action = plan.action as BoxAction;
    const target = plan.successor.owner;
    const ownerKeyId = this.withWallet((store) => store.withSeed((seed) => deriveKeyId(seed, binding.line, binding.keyIndex)));
    // the next owner is checked again from the record and the seed: the next key of the line, or (a transfer) a free receive key of another line, or an external key the owner confirms
    let ours: boolean;
    if (action === "transfer") {
      const line = this.withWallet((store) => store.records().lines.find((issued) => issued.receiveKeyId === target) ?? null);
      if (line === null) ours = false;
      else {
        if (line.index === binding.line) refuse("PLAN", "this plan moves the Box to the receive key of its own line: plan the action again");
        this.requireLineFree(line, box, target);
        ours = true;
      }
    } else {
      ours = plan.method !== "claim" && target === this.nextKeyOf(binding);
      if (!ours) refuse("PLAN", "this plan does not move the Box to the next key of its line: plan the action again");
    }
    const verdict = await checkBeforeSign(
      this.chainReader,
      { outpoint: { txid: box.outpoint.txid, vout: box.outpoint.vout, satoshis: box.outpoint.satoshis }, scriptHex: box.scriptHex },
      { ownerKeyId, generation: plan.spent!.state.gen },
      this.template,
    );
    if (!verdict.ok) refuse("CHAIN_GATE", `Chain check failed (${verdict.refusal.check}): ${verdict.refusal.message}`);
    return { line: binding.line, keyIndex: binding.keyIndex, ours };
  }

  /**
   * Wallet mode, before a claim is made (specification 3.5 and 7.3 step 4): a claim carries no owner
   * signature, so no key of this wallet is derived for it and the chain check does not run for it.
   * What is checked is its target: a receive key of this wallet whose line is free, which this claim
   * binds to the Box. A key of another wallet is refused by targetPolicy, as it is outside wallet
   * mode. Returns the line that will be bound.
   */
  private walletClaimGate(box: StoredBox, plan: BoxPlan): number {
    this.needWallet();
    const target = plan.successor.owner;
    const line = this.withWallet((store) => store.records().lines.find((issued) => issued.receiveKeyId === target) ?? null);
    if (line === null) refuse("EXTERNAL_TARGET", `claim rotates the Box to a receive key of this wallet; ${target} is not one. Ask for a receive ID first.`);
    this.requireLineFree(line, box, target);
    return line.index;
  }

  /**
   * Wallet mode: the line a move with `target` as the next owner puts the Box on, when that is the
   * receive key of a line of this wallet other than the Box's own (a claim, or a transfer from
   * another line); null otherwise. `taken` names the Box that holds that line already, or null.
   */
  private arrivalLine(box: StoredBox, target: string): { line: number; taken: string | null } | null {
    const line = this.withWallet((store) => store.records().lines.find((issued) => issued.receiveKeyId === target) ?? null);
    if (line === null) return null;
    if (box.binding?.kind === "held" && line.index === box.binding.line) return null;
    return { line: line.index, taken: this.lineTakenBy(line.index, box) };
  }

  /**
   * Wallet mode, before a confirmed move is written into the record (both apply paths): a move that
   * puts the Box on the receive key of a line of this wallet makes that line the Box's, from the
   * generation it arrives at (specification 7.3 step 3). The wallet is written here, before the
   * record is touched, so a wallet that cannot be written leaves the record as it was. A line that
   * another Box holds is not written: the record then shows the Box as locked on it.
   */
  private bindArrival(box: StoredBox, pending: StoredPending, scriptHex: string): void {
    const state = parseBoxScript(fromHex(scriptHex), this.template).state;
    if (state.owner !== pending.targetKeyId) refuse("STATE", "the archived transaction does not move the Box to the planned key");
    const arrival = this.arrivalLine(box, state.owner);
    if (arrival === null || arrival.taken !== null) return;
    this.bindLineOf(box.boxId, arrival.line, state.gen);
  }

  /**
   * Wallet mode, after a move was applied: the record follows the Box along its line. An action that
   * keeps the Box moves it to key index + 1 of the same line (the start generation stays, because the
   * key index is on-chain generation − start generation); a move that puts the Box on the receive key
   * of another line of this wallet (a claim, or a transfer from another line) puts it on that line at
   * key index 0, from the generation it arrives at, unless another Box holds that line; anything
   * else leaves the line, and the Box is locked here from then on.
   *
   * The wallet's line map for an arrival was written before this (bindArrival): nothing here writes
   * the wallet, so nothing here can fail after the record began to change.
   */
  private advanceLine(box: StoredBox, pending: StoredPending, target: string, scriptHex: string): void {
    this.needWallet();
    const binding = box.binding;
    const gen = parseBoxScript(fromHex(scriptHex), this.template).state.gen.toString();
    const at = this.now().toISOString();
    const arrival = this.arrivalLine(box, target);
    if (arrival !== null) {
      if (arrival.taken !== null) {
        box.holder = "external";
        box.binding = { kind: "conflict", line: arrival.line, startGen: null, keyIndex: null, gen, reason: LOCKED, detail: `key line ${arrival.line} of this wallet is bound to another Box of this wallet (${arrival.taken}): one key line holds one Box`, boundAt: at };
        return;
      }
      box.binding = { kind: "held", line: arrival.line, startGen: gen, keyIndex: 0, gen, reason: "", detail: `on key line ${arrival.line} of this wallet: this wallet moved the Box there at generation ${gen}`, boundAt: at };
      box.holder = "self";
      return;
    }
    if (binding?.kind !== "held") {
      // not located on a key line of this wallet before the move (a record restored from a backup): an import at the new outpoint locates it again
      box.holder = "external";
      return;
    }
    this.withWallet((store) => {
      if (pending.action !== "transfer" && target === (binding.keyIndex < 0xffff_ffff ? store.withSeed((seed) => deriveKeyId(seed, binding.line, binding.keyIndex + 1)) : "")) {
        box.binding = { kind: "held", line: binding.line, startGen: binding.startGen, keyIndex: binding.keyIndex + 1, gen, reason: "", detail: binding.detail, boundAt: at };
        box.holder = "self";
        return;
      }
      box.binding = { kind: "left", line: binding.line, startGen: binding.startGen, keyIndex: null, gen, reason: LOCKED, detail: `it was on key line ${binding.line} of this wallet and left it at generation ${gen}, moved to a key that is not one of this wallet's`, boundAt: at };
      box.holder = "external";
    });
  }

  close(): void {
    this.closed = true;
    this.plans.clear();
    this.lockCause = "close";
    this.wallet?.close();
    this.lockCause = null;
  }
}

// ---- wallet mode: the mirror, the owner sequence, the line binding ------------------------------------------------

/** A refusal of the wallet store as one of the service's: LOCKED is WALLET_LOCKED, every other code is WALLET, with the store's own sentence and its code. Anything else passes unchanged. */
function walletRefusal(error: unknown): unknown {
  if (!(error instanceof WalletStoreError)) return error;
  if (error.code === "LOCKED") return new BoxsvRefused("WALLET_LOCKED", error.message);
  return new BoxsvRefused("WALLET", `${error.message} [${error.code}]`);
}

/**
 * The failure of a mirror that is not RECORD_BEHIND, as one plain sentence (specification 5.2 and
 * 7.2 step 3): the device is ahead of the wallet, and the next unlock adopts its records and seals
 * the wallet again.
 */
function mirrorRefusal(error: unknown): BoxsvRefused {
  const store = error instanceof WalletStoreError ? error : null;
  const cause = store
    ? `${store.message} [${store.code}]`
    : error instanceof BoxsvRefused
      ? error.message
      : error instanceof Error ? error.message : String(error);
  return new BoxsvRefused(
    store?.code === "LOCKED" ? "WALLET_LOCKED" : "WALLET",
    `The wallet could not be updated after a change on this device: ${cause} This device is ahead of the wallet. The next unlock tries again: it adopts this device's records and seals the wallet again. Until that succeeds nothing is signed, exported or backed up here.`,
  );
}

/**
 * What the wallet mirrors of a Box record (core/wallet-container.ts, WalletBoxRecord): the record
 * without the transaction that holds the Box and without the signed bytes of its history. Both are
 * read again, from the chain or from the archive, and the container refuses them as unknown fields.
 */
function walletBoxRecord(box: StoredBox): WalletBoxRecord {
  const pending = box.pending;
  return {
    boxId: box.boxId, label: box.label, network: box.network, issuerId: box.issuerId, collectionId: box.collectionId,
    outpoint: { txid: box.outpoint.txid, vout: box.outpoint.vout, satoshis: box.outpoint.satoshis },
    scriptHex: box.scriptHex, official: box.official, officialReasons: [...box.officialReasons], holder: box.holder,
    pending: pending ? {
      action: pending.action, planDigest: pending.planDigest, keyId: pending.keyId, intentId: pending.intentId, txid: pending.txid, bytes: pending.bytes,
      feeSats: pending.feeSats, targetKeyId: pending.targetKeyId, successor: { ...pending.successor }, claimTxHex: pending.claimTxHex, signedAt: pending.signedAt,
      exportedTo: pending.exportedTo, exportedAt: pending.exportedAt, broadcastAt: pending.broadcastAt,
      ...(pending.watch ? { watch: pending.watch } : {}),
      ...(pending.handoffOutcome ? { handoffOutcome: pending.handoffOutcome } : {}),
    } : null,
    ...(box.lost ? { lost: { kind: "raced" as const, reason: box.lost.reason, at: box.lost.at, outpoint: { txid: box.lost.outpoint.txid, vout: box.lost.outpoint.vout }, byTxid: box.lost.byTxid, spentBy: box.lost.spentBy } } : {}),
    history: box.history.map((entry) => ({
      action: entry.action, txid: entry.txid, fromTxid: entry.fromTxid, fromVout: entry.fromVout, toKeyId: entry.toKeyId, at: entry.at,
      ...(entry.via !== undefined ? { via: entry.via } : {}), ...(entry.signingKey !== undefined ? { signingKey: entry.signingKey } : {}),
    })),
    importedAt: box.importedAt, updatedAt: box.updatedAt,
  };
}

/**
 * A Box record as the wallet carries it, back into the service's shape. The transaction that holds
 * the Box is not in the wallet (the record gets it when the Box is imported at its outpoint), and
 * neither is the key line: a restored Box is not located until it is imported again.
 */
function storedBoxFromRecord(record: WalletBoxRecord): StoredBox {
  const pending = record.pending;
  return {
    boxId: record.boxId, label: record.label, network: record.network, issuerId: record.issuerId, collectionId: record.collectionId,
    outpoint: { txid: record.outpoint.txid, vout: record.outpoint.vout, satoshis: record.outpoint.satoshis }, scriptHex: record.scriptHex,
    parentTxHex: "", official: record.official, officialReasons: [...record.officialReasons], holder: record.holder,
    pending: pending ? {
      action: pending.action, planDigest: pending.planDigest, keyId: pending.keyId, intentId: pending.intentId, txid: pending.txid, bytes: pending.bytes,
      feeSats: pending.feeSats, targetKeyId: pending.targetKeyId, successor: { ...pending.successor }, claimTxHex: pending.claimTxHex, signedAt: pending.signedAt,
      exportedTo: pending.exportedTo, exportedAt: pending.exportedAt, broadcastAt: pending.broadcastAt,
      ...(pending.watch ? { watch: pending.watch } : {}),
      ...(pending.handoffOutcome ? { handoffOutcome: pending.handoffOutcome } : {}),
    } : null,
    ...(record.lost ? { lost: { ...record.lost, outpoint: { ...record.lost.outpoint } } } : {}),
    binding: null,
    history: record.history.map((entry) => ({ ...entry })),
    importedAt: record.importedAt, updatedAt: record.updatedAt,
  };
}

/** Wallet mode: where a Box sits on this wallet's key lines, as the service hands it out; null where the Box was never bound on this device. */
function lineBindingDto(box: StoredBox): LineBindingDto | null {
  const binding = box.binding;
  if (!binding) return null;
  return { kind: binding.kind, line: binding.line, startGen: binding.startGen, keyIndex: binding.keyIndex, reason: binding.kind === "held" ? null : binding.reason, detail: binding.detail };
}

/**
 * The owner sequence of a Box as this device can account for it (specification 3.5 step 1): the
 * owner of every output the device recorded, oldest first, then the output the Box is at now.
 *
 * A recorded move spent the output owned by its signing key and made the output owned by its target,
 * so the first record's signing key opens the sequence and every record's target follows it. A record
 * whose transaction is the one holding the Box now made the current output: records after it cannot
 * be before it and are left out. Where the record names another owner for that output than the
 * output carries, or lists more outputs before it than the generation allows, the record disagrees
 * with the chain and is refused: nothing is bound on a record that is known to be wrong.
 *
 * Every Box transaction raises the generation by exactly one (G2.md section 4), so the output at
 * generation g has exactly g outputs before it: that fixes the generation of each output of the
 * sequence. What the device never recorded is not in the sequence; a Box whose arrival, or later
 * owners, the device cannot account for is therefore not held here (never signed), never held on a
 * guess.
 */
function ownerSequenceOf(existing: StoredBox | undefined, state: BoxState, txid: string): BoxOwnerOutput[] {
  const recorded = existing?.history ?? [];
  // the record that made the output the Box is at now (when the device made it), and everything before it
  const made = recorded.findIndex((entry) => entry.txid === txid);
  const known = made >= 0 ? recorded.slice(0, made + 1) : recorded;
  if (made >= 0 && recorded[made]!.toKeyId !== state.owner) {
    refuse("STATE", "this device's record of the Box names another owner for the output it is at than the output carries: the record is wrong. Forget the Box and import it again");
  }
  const owners: string[] = [];
  const first = known[0]?.signingKey;
  if (typeof first === "string" && isHex32(first)) owners.push(first);
  for (const entry of known) owners.push(entry.toKeyId);
  if (made < 0) owners.push(state.owner);
  if (BigInt(owners.length - 1) > state.gen) {
    refuse("STATE", `this device's record of the Box lists ${owners.length - 1} output(s) before the one it is at, which is at generation ${state.gen}: the record disagrees with the chain. Forget the Box and import it again`);
  }
  const last = owners.length - 1;
  return owners.map((keyId, p) => ({ keyId, gen: state.gen - BigInt(last - p) }));
}

/** Whether two ledger records say the same thing, field for field (the order of the fields in their files does not count). */
function sameLedgerRecord(a: LedgerRecord, b: LedgerRecord | undefined): boolean {
  if (!b || a.keyId !== b.keyId || a.intentId !== b.intentId || a.state !== b.state || a.version !== b.version) return false;
  if (a.created !== b.created || a.updated !== b.updated || (a.reason ?? null) !== (b.reason ?? null)) return false;
  const x = a.bytes ?? null;
  const y = b.bytes ?? null;
  if (x === null || y === null) return x === y;
  return x.file === y.file && x.sha256 === y.sha256 && x.length === y.length;
}

/**
 * The same text for the same content, whatever the order of an object's fields and of a list given
 * sorted: two values make the same text only when they hold the same fields with the same values.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Whether the wallet holds exactly the Box records the device holds, as the wallet mirrors them (ascending by Box id). */
function sameRegistry(device: readonly StoredBox[], wallet: readonly WalletBoxRecord[]): boolean {
  const ascending = (a: { boxId: string }, b: { boxId: string }): number => (a.boxId < b.boxId ? -1 : a.boxId > b.boxId ? 1 : 0);
  return canonical([...device].map(walletBoxRecord).sort(ascending)) === canonical([...wallet].sort(ascending));
}

/**
 * Wallet mode: the wallet's keys as a device lists them, one for every key of the line map that was
 * issued (at restore and when Box records are adopted at unlock). An excluded line was never issued
 * by this wallet: its key is not a receive key, and is listed nowhere. A line record carries no time,
 * so the keys take the time of the restore or of the unlock that wrote them.
 */
function lineKeysOf(lines: readonly LineRecord[], at: string): StoredKey[] {
  const keys: StoredKey[] = [];
  for (const line of lines) {
    if (line.state === "excluded") continue;
    const keyOf = (keyId: string, keyIndex: number): StoredKey => ({ keyId, label: line.label || `line ${line.index}`, backup: null, createdAt: at, origin: "derived", line: line.index, keyIndex });
    keys.push(keyOf(line.receiveKeyId, 0));
    line.keyIds.forEach((keyId, k) => keys.push(keyOf(keyId, k + 1)));
  }
  return keys;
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

/**
 * The public face of a stored watch record. A record that cannot be read is shown as what it is - a
 * record this wallet cannot act on - instead of being guessed at.
 */
function watchDto(stored: unknown): WatchDto {
  const unreadable = "The stored watch record cannot be read. Nothing was decided by it; check the chain by hand.";
  let watch: WatchState;
  try {
    watch = checkWatchState(stored);
  } catch {
    return { status: "malformed", terminal: true, confirmations: null, height: null, broadcastAt: "", lastStepAt: null, steps: 0, note: unreadable, failure: { code: "malformed", reason: unreadable, spentBy: null } };
  }
  return {
    status: watch.status,
    terminal: isWatchTerminal(watch.status),
    confirmations: watch.confirmations,
    height: watch.height,
    broadcastAt: new Date(watch.broadcastAt).toISOString(),
    lastStepAt: watch.lastStepAt === null ? null : new Date(watch.lastStepAt).toISOString(),
    steps: watch.steps,
    note: watch.note,
    failure: watch.failure ? { code: watch.failure.code, reason: watch.failure.reason, spentBy: watch.failure.spentBy } : null,
  };
}

/** A chain failure as one short, printable sentence: node text is shown, but trimmed and never trusted as markup. */
function chainMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[^\x20-\x7e]/g, "?").slice(0, 400) || "no detail from the chain reader";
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
  lines.push(
    `Size: up to ${quote.budgetBytes} bytes. Miner fee ${quote.feeSats} sats at ${quote.rateSats} sat per ${quote.rateBytes} byte(s), cap ${quote.maxFeeSats} sats${BigInt(quote.changeSats) > 0n ? `, change ${quote.changeSats} sats` : ""}.`,
    who,
    "This app sends only the archived signed bytes, only to the BSV mainnet, and only when you allow it in Settings and press Send now.",
  );
  return lines;
}

export { EXPLANATIONS };
