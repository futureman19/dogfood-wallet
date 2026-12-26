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
  /** True only after a restore proof in a fresh context succeeded against the files on disk; in wallet mode true for every key the wallet issued (its backup is the wallet's, proven at setup). */
  backupVerified: boolean;
  /** A key of the per-key path this device still lists (a receive key made before wallet mode, or by the no-wallet mode the tests and tools run): its backup as public data. A key of wallet mode has none. */
  backup: BackupDto | null;
  createdAt: string;
  ledgerState: LedgerState | null;
  /** Boxes whose current on-chain key this is. */
  usedBy: string[];
  /** Wallet mode: the key is derived from the wallet's seed and covered by the ONE wallet backup. */
  origin?: "derived";
  /** Wallet mode: the key line the key belongs to. */
  line?: number;
  /** Wallet mode: K(line, keyIndex). */
  keyIndex?: number;
  /** Wallet mode: fixed. */
  backupNote?: "covered by the wallet backup";
}

export type WatchStatusDto = "pending" | "seen" | "confirmed" | "applied" | "raced" | "evicted" | "malformed" | "wrong-successor";

/** How far the chain has taken a move this app broadcast. Public data only; decided by the core's watch. */
export interface WatchDto {
  status: WatchStatusDto;
  /** True once the watch ended (applied, or one of the four failures): it is not run again. */
  terminal: boolean;
  confirmations: number | null;
  height: number | null;
  broadcastAt: string;
  lastStepAt: string | null;
  steps: number;
  /** The sentence of the last step. Safe to show; it says what was decided and what was not. */
  note: string;
  failure: { code: WatchStatusDto; reason: string; spentBy: string | null } | null;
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
  /** null while the move was not broadcast by this app. */
  watch: WatchDto | null;
  broadcastAt: string | null;
}

export interface HistoryEntry {
  via?: 'owner' | 'chain';
  signingKey?: string | null;
  signedHex?: string;
  action: BoxAction;
  txid: string;
  fromTxid: string;
  fromVout: number;
  toKeyId: string;
  at: string;
}

/** The chain showed this Box spent by a transaction this wallet did not sign. It is gone from this wallet's view; nothing can be done for it here. */
export interface LostDto {
  kind: "raced";
  /** The sentence that explains it. Safe to show. */
  reason: string;
  at: string;
  /** The outpoint that was spent from under this wallet. */
  outpoint: { txid: string; vout: number };
  /** The move this wallet signed, which can never confirm. */
  byTxid: string;
  /** The transaction that spent the Box, when the chain named it. */
  spentBy: string | null;
}

/** Wallet mode: where a Box sits on this wallet's key lines (design/issue42/derived-keys-spec.md, 7.7). Absent outside wallet mode. */
export interface LineBindingDto {
  kind: "held" | "left" | "none" | "conflict";
  /** The key line the Box is on, was on, or whose receive key occurs twice in its history; null for `none`. */
  line: number | null;
  /** The on-chain generation at which the Box arrived on that line, as decimal digits; null for `none`. */
  startGen: string | null;
  /** held only: on-chain generation − start generation, the key index of the Box's current key. */
  keyIndex: number | null;
  /** `locked — this wallet cannot sign for it` while the Box is not held; null while it is. */
  reason: string | null;
  /** What the bind found, in one sentence. */
  detail: string;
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
  /** "self": the current key is one this wallet holds (wallet mode: a key derived from its seed). "external": the key is not one of this wallet's. */
  holder: "self" | "external";
  /** True while the current key is covered by a backup this device proved: the wallet's (wallet mode), or the key's own (a key of the per-key path this device still lists). */
  backupVerified: boolean;
  currentKeyLedgerState: LedgerState | null;
  /** Wallet mode: where the Box sits on this wallet's key lines; null where it was not located on this device. */
  line?: LineBindingDto | null;
  pending: PendingMoveDto | null;
  lost: LostDto | null;
  history: HistoryEntry[];
  importedAt: string;
  updatedAt: string;
}

export interface LedgerEntryDto {
  txid?: string;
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
  /** Fixed: signing never broadcasts. Sending is a separate, explicit owner action (BroadcastDto). */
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
  /** The ONE switch for broadcasting. False until the owner turns it on; then BSV mainnet only. */
  allowBroadcast: boolean;
  allowBroadcastAt: string | null;
  broadcastNetwork: "main";
}

export interface AppInfoDto {
  dataDir: string;
  version: string;
  /** "never" while the broadcast switch is off (the default); "owner-enabled" only after the owner turned it on. */
  broadcast: "never" | "owner-enabled";
  /** The chain reader of this build and when it is contacted. */
  chain: { reader: "whatsonchain" | "none"; network: "main"; contact: string };
  /** The pinned collection: the network-0 fixture until a real collection is pinned. */
  collection: { network: number; issuerId: string; collectionId: string; artifactMd5: string; maskedTemplateHash: string; kind: "fixture" };
}

export interface ImportBoxRequest {
  /** The transaction that holds the Box output, as hex (from a block explorer export or your other wallet). */
  parentTxHex: string;
  vout: number;
  label?: string;
}

/** Import by transaction id: the transaction is read from the chain (one lookup, nothing else). */
export interface ImportBoxFromChainRequest {
  /** 64 hex characters. */
  txid: string;
  vout: number;
  label?: string;
}

export interface BroadcastDto {
  boxId: string;
  /** The id of the exact archived bytes that were sent. */
  txid: string;
  /** "accepted": the node named that transaction. "unclear": no answer, or another name: the chain decides from here. */
  outcome: "accepted" | "unclear";
  /** What happened, in one sentence. Safe to show. */
  note: string;
  broadcastAt: string;
  watch: WatchDto;
}

export interface PlanRequest {
  boxId: string;
  action: BoxAction;
  /** transfer: the recipient's key ID (one of this wallet's receive IDs, or a key the owner confirms). claim: one of this wallet's receive IDs. Every other move: the wallet derives the next key of the Box's line and a request that names one is refused. */
  targetKeyId?: string;
  manifestHash?: string;
  amount?: string;
  payHash160?: string;
  /** transfer only: the target is a key this wallet did not issue (a buyer's key). */
  acknowledgeExternalTarget?: boolean;
}

export interface SignRequest {
  planId: string;
}

export interface RefusalDto {
  code: string;
  message: string;
}

export interface WalletBalanceDto {
  address: string;
  confirmed: number;
  unconfirmed: number;
  total: number;
  fetchedAt: string;
}

export interface SendBsvRequest {
  to: string;
  amountSats: number;
  broadcast?: boolean;
}

export interface SendBsvResultDto {
  txid: string;
  to: string;
  amountSats: number;
  feeSats: number;
  changeSats: number;
  rawTxHex: string;
  broadcast: boolean;
}
