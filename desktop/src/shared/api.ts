import type {
  AppInfoDto, BackupBoxRequest, BoxDto, BroadcastDto, ExportedDto, ImportBoxFromChainRequest, ImportBoxRequest, KeyDto, LedgerStatusDto, PlanDto, PlanRequest, ReceiveRequest,
  SettingsDto, SignedDto,
} from "./types";

// The narrow, typed bridge between the renderer and the main process. One IPC channel; every method
// is named here and dispatched by main/index.ts against a whitelist. The renderer sends requests
// (a password only inside prepareReceive/backupBox/signAction) and receives public data only.
// The renderer has no network access at all (the CSP is connect-src 'self'): the four chain methods
// below reach the chain only in the main process, and only when the owner presses a button.

export interface ApiMap {
  walletStatus: {req:void;res:WalletView};
  setupWallet: {req:{password:string;folder:string};res:{status:WalletView}|{failure:{heading:string;warning:string;advice:string|null;action:string|null}}};
  unlockWallet: {req:{password:string};res:WalletView};
  backupWallet: {req:{path:string};res:{savedAt:string;path:string;changesBehind:number}};
  restoreWallet: {req:{backupPath:string;password:string};res:{status:WalletView;boxes:number}|{wrongPassword:true}|{refusal:string}};
  lockWallet: {req:void;res:WalletView};
  walletBalance: {req:void;res:import('./types').WalletBalanceDto};
  sendBsv: {req:import('./types').SendBsvRequest;res:import('./types').SendBsvResultDto};
  fixtureRules:{req:void;res:import('./safety').Rules};
  fixtureDecision:{req:{action:import('./safety').RuleAction; revision:number};res:import('./safety').Rules};
  info: { req: void; res: AppInfoDto };
  settings: { req: void; res: SettingsDto };
  acknowledgeFirstRun: { req: void; res: SettingsDto };
  /** The ONE switch for broadcasting. Off by default; on, the BSV test network only. Sends nothing by itself. */
  setAllowBroadcast: { req: { enabled: boolean }; res: SettingsDto };
  importBox: { req: ImportBoxRequest; res: BoxDto };
  /** One read-only chain lookup by transaction id, then the import path of the hex import. */
  previewBoxFromChain: { req: ImportBoxFromChainRequest; res: BoxDto };
  importBoxFromChain: { req: ImportBoxFromChainRequest; res: BoxDto };
  listBoxes: { req: void; res: BoxDto[] };
  boxDetail: { req: { boxId: string }; res: BoxDto };
  setBoxLabel: { req: { boxId: string; label: string }; res: BoxDto };
  forgetBox: { req: { boxId: string }; res: void };
  listKeys: { req: void; res: KeyDto[] };
  copyReceivingId: { req: { keyId: string; field?: 'keyId' | 'txid' | 'file' | 'sha256' }; res: void };
  prepareReceive: { req: ReceiveRequest; res: KeyDto };
  backupBox: { req: BackupBoxRequest; res: BoxDto };
  planAction: { req: PlanRequest; res: PlanDto };
  signAction: { req: { planId: string; fee: PlanRequest["fee"]; password?: string }; res: SignedDto };
  exportSigned: { req: { boxId: string }; res: ExportedDto };
  archivedBytes: { req: { boxId: string }; res: { txid: string; txHex: string; ledgerState: string | null } | null };
  applyConfirmedMove: { req: { boxId: string }; res: BoxDto };
  /** Sends archived signed bytes once; no export required. Refused while the switch is off. */
  sendNow: { req: { boxId: string }; res: BroadcastDto };
  /** ONE step of the watch of a move this app broadcast (nothing polls). */
  applyAfterConfirmation: { req: { boxId: string }; res: BoxDto };
  ledgerStatus: { req: void; res: LedgerStatusDto };
  /** A file the owner picked in an open dialog. Only these paths may be read or handed to the service. */
  pickOpenPath: { req: { folder?: boolean; title?: string; filters?: { name: string; extensions: string[] }[] }; res: { path: string } | null };
  /** A destination the owner picked in a save dialog. */
  pickSavePath: { req: { title?: string; defaultName?: string; filters?: { name: string; extensions: string[] }[] }; res: { path: string } | null };
  /** Reads a UTF-8 text file at a path the owner picked (a funding transaction export). */
  readTextFile: { req: { path: string }; res: { text: string } };
}

export type ApiMethod = keyof ApiMap;
export type WalletView = {exists:boolean;unlocked:boolean;address:string|null;backup:null|{savedAt:string;path:string;folder:string;changesBehind:number}};
export type ApiRequest<M extends ApiMethod> = ApiMap[M]["req"];
export type ApiResponse<M extends ApiMethod> = ApiMap[M]["res"];

export interface BoxsvBridge {
  invoke<M extends ApiMethod>(method: M, payload: ApiRequest<M>): Promise<ApiResponse<M>>;
}

/** A refusal from the main process: `code` is the service's refusal code, `message` is safe to show. */
export interface BridgeError extends Error {
  code: string;
}

export const API_METHODS: readonly ApiMethod[] = [
  'walletStatus','setupWallet','unlockWallet','lockWallet','backupWallet','restoreWallet',
  'walletBalance','sendBsv',
  'fixtureRules','fixtureDecision','previewBoxFromChain',
  "info", "settings", "acknowledgeFirstRun", "setAllowBroadcast", "importBox", "importBoxFromChain", "listBoxes", "boxDetail", "setBoxLabel", "forgetBox", "listKeys",
  "prepareReceive", "backupBox", "planAction", "signAction", "exportSigned", "archivedBytes", "applyConfirmedMove", "sendNow", "applyAfterConfirmation", "ledgerStatus",
  "pickOpenPath", "pickSavePath", "readTextFile", "copyReceivingId",
];
