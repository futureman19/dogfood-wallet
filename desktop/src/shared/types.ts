// Public data types shared by the main process, the preload bridge and the renderer.
//
// Everything here is PUBLIC: key IDs, outpoints, scripts, transaction ids, paths, states. Amounts are
// decimal strings (no BigInt over the IPC boundary). A password travels renderer -> main inside a
// request and is never part of any response. Nothing in this file may name a secret field.

export type LedgerState = "reserved" | "signed" | "released" | "quarantined";
export type PhaseName = "PACKED" | "SEALED" | "OPENED";
export type BoxAction = "seal" | "transfer" | "open" | "withdraw" | "reseal" | "addValue" | "list" | "delist" | "claim";
export type BackupVariantName = "password" | "plain-shares" | "sealed-shares";

export const OWNER_ACTIONS: readonly BoxAction[] = ["seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist"];

export interface BoxStateDto {
  owner: string;
  phase: PhaseName;
  phaseCode: number;
  sealNo: string;
  gen: string;
  contentRef: string;
  price: string;
  sellerHash: string;
}

export interface BackupDto {
  variant: BackupVariantName;
  mode: "password" | "shares";
  shareKind: "plain" | "sealed" | null;
  /** The encrypted backup file (never holds a secret in the clear). */
  backupFile: string;
  /** Mode "shares": the three share files. Plain shares travel in the clear: any 2 restore the key. */
  shareFiles: string[];
  createdAt: string;
  /** When the fresh-context restore proof succeeded. */
  verifiedAt: string;
}

export interface KeyDto {
  keyId: string;
  label: string;
  /** True only after a restore proof in a fresh context succeeded against the files on disk. */
  backupVerified: boolean;
  backup: BackupDto | null;
  createdAt: string;
  ledgerState: LedgerState | null;
  /** Boxes whose current on-chain key this is. */
  usedBy: string[];
}

export interface PendingMoveDto {
  action: BoxAction;
  planDigest: string;
  /** null for claim: a claim carries no owner signature and no ledger record. */
  keyId: string | null;
  intentId: string | null;
  txid: string;
  bytes: number;
  feeSats: string;
  targetKeyId: string;
  /** The state the Box will have once the transaction is broadcast and confirmed. */
  successor: BoxStateDto;
  signedAt: string;
  exportedTo: string | null;
  exportedAt: string | null;
  ledgerState: LedgerState | null;
}

export interface HistoryEntry {
  action: BoxAction;
  txid: string;
  fromTxid: string;
  fromVout: number;
  toKeyId: string;
  at: string;
}

export interface BoxDto {
  boxId: string;
  label: string;
  network: number;
  issuerId: string;
  collectionId: string;
  outpoint: { txid: string; vout: number; satoshis: string };
  scriptHex: string;
  state: BoxStateDto;
  official: boolean;
  officialReasons: string[];
  currentKeyId: string;
  /** "self": the current key is one this wallet backed up. "external": moved to a key this wallet does not hold. */
  holder: "self" | "external";
  backupVerified: boolean;
  currentKeyLedgerState: LedgerState | null;
  pending: PendingMoveDto | null;
  history: HistoryEntry[];
  importedAt: string;
  updatedAt: string;
}

export interface LedgerEntryDto {
  keyId: string;
  intentId: string;
  /** "unresolved": the record on disk cannot be read; every operation on the key is refused. */
  state: LedgerState | "unresolved";
  reason: string | null;
  bytes: { file: string; sha256: string; length: number } | null;
  created: string;
  updated: string;
  boxIds: string[];
  /** Plain-language meaning of the state. There is never a retry. */
  explanation: string;
}

export interface RecoveryDto {
  lockTakenOver: boolean;
  promoted: string[];
  burned: string[];
  unresolved: string[];
}

export interface LedgerStatusDto {
  dataDir: string;
  ledgerDir: string;
  lockPresent: boolean;
  entries: LedgerEntryDto[];
  recovery: RecoveryDto;
}

export interface FeeQuoteDto {
  rateSats: string;
  rateBytes: string;
  maxFeeSats: string;
  /** Signed size upper bound the fee was quoted on. */
  budgetBytes: number;
  feeSats: string;
  changeSats: string;
}

export interface PlanDto {
  planId: string;
  boxId: string;
  action: BoxAction;
  method: "move" | "claim";
  /** Human-readable description, one line per fact. */
  human: string[];
  spent: BoxStateDto;
  successor: BoxStateDto;
  targetKeyId: string;
  targetIsOurs: boolean;
  params: { manifestHash: string; amount: string; payHash160: string };
  payout: { satoshis: string; hash160: string } | null;
  quote: FeeQuoteDto;
  /** False when signing would be refused; `blockers` says why. */
  canSign: boolean;
  blockers: string[];
  createdAt: string;
}

export interface SignedDto {
  boxId: string;
  action: BoxAction;
  planId: string;
  txid: string;
  txHex: string;
  bytes: number;
  feeSats: string;
  lamport: { keyId: string; messageDigest: string } | null;
  ledgerState: LedgerState | null;
  /** Fixed: this app never broadcasts. */
  broadcast: "never";
}

export interface ExportedDto {
  boxId: string;
  txid: string;
  txHex: string;
  bytes: number;
  path: string;
  ledgerState: LedgerState | null;
  broadcast: "never";
}

export interface SettingsDto {
  firstRunAcknowledgedAt: string | null;
  backupsCreated: number;
}

export interface AppInfoDto {
  version: string;
  /** This build signs and never broadcasts. */
  broadcast: "never";
  /** The pinned collection: the network-0 fixture until a real collection is pinned. */
  collection: { network: number; issuerId: string; collectionId: string; artifactMd5: string; maskedTemplateHash: string; kind: "fixture" };
}

export interface ImportBoxRequest {
  /** The transaction that holds the Box output, as hex (from a block explorer export or your other wallet). */
  parentTxHex: string;
  vout: number;
  label?: string;
}

export interface BackupTargets {
  backupPath: string;
  /** Exactly three paths for the share variants: one file per custodian. */
  sharePaths?: string[];
}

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

export interface BackupBoxRequest extends BackupTargets {
  boxId: string;
  /** Where the current key is recovered from: the backup that already restores it. */
  source: BackupSource;
  variant: BackupVariantName;
  password?: string;
}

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

export interface PlanRequest {
  boxId: string;
  action: BoxAction;
  targetKeyId?: string;
  manifestHash?: string;
  amount?: string;
  payHash160?: string;
  /** transfer only: the target is a key this wallet did not back up (a buyer's key). */
  acknowledgeExternalTarget?: boolean;
  fee: FeeInputRequest;
}

export interface SignRequest {
  planId: string;
  fee: FeeInputRequest;
  /** The password of the current key's backup, when that backup is password-sealed. */
  password?: string;
}

export interface RefusalDto {
  code: string;
  message: string;
}

