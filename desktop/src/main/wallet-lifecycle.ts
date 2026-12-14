import { appendFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { WalletStore, WalletStoreError } from './wallet-store';
import { walletActivity } from './wallet-activity';
import { setupProofFailure } from './setup-proof-failure';
import { BoxsvRefused } from './service';
import type { ApiMethod } from '../shared/api';

export const LOCKED_METHODS = ['walletStatus', 'unlockWallet', 'info', 'settings'] as const satisfies readonly ApiMethod[];
export function requireWalletAccess(state: {exists:boolean; unlocked:boolean}, method: ApiMethod) {
  if (state.exists && !state.unlocked && !LOCKED_METHODS.some(name => name === method))
    throw new BoxsvRefused('WALLET_LOCKED', 'The wallet is locked. Unlock it first; nothing was read or written.');
}

/** Wallet lifecycle only: Box records, receiving and signing remain with the existing service. */
export function openWalletLifecycle(dataDir: string, didLock: () => void, idleSeconds: () => number) {
  const store = WalletStore.open({dataDir});
  const initial = store.status();
  const state = {exists:initial.exists, unlocked:initial.unlocked};
  const activity = walletActivity(store, idleSeconds);
  function event(name: 'wallet.setup' | 'wallet.locked' | 'wallet.unlocked' | 'wallet.backup-saved' | 'wallet.restored', detail: {path?:string; boxes?:number} = {}) {
    try { appendFileSync(join(dataDir, 'events.jsonl'), JSON.stringify({at: new Date().toISOString(), event: name, ...detail}) + '\n'); } catch { /* auditing must not prevent lock */ }
  }
  store.setLockListener(() => { state.unlocked=false; activity.stop(); event('wallet.locked'); didLock(); });
  function status() {
    const {exists, unlocked, address, backup} = store.status();
    return {exists, unlocked, address, backup: backup && {...backup, folder: dirname(backup.path)}};
  }
  return {status, requireWalletAccess:(method:ApiMethod)=>requireWalletAccess(state,method), bridgeCall:()=>{if(state.unlocked) activity.bridgeCall();}, async setup(password: string, folder: string) {
    if (!isAbsolute(folder)) throw Error('Choose a folder for the backup.');
    const now = new Date();
    const date = [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('');
    try { await store.create(password, join(folder, `dogfood-wallet-backup-${date}.boxw`)); }
    catch (error) { const failure = setupProofFailure(error); if (failure) return {failure} as const; throw error; }
    state.exists=true; store.lock(); event('wallet.setup'); return {status:status()} as const;
  }, async unlock(password: string) { await store.unlock(password); state.unlocked=true; activity.start(); event('wallet.unlocked'); return status(); },
  async backupAgain(path:string) {
    const result = await store.backupAgain(path);
    event('wallet.backup-saved', {path:result.path});
    return result;
  },
  async restore(path:string, password:string, counts:{boxes:number; records:number}, selected=true) {
    const {boxes, records} = counts;
    if (state.exists || boxes > 0 || records > 0) return {refusal:`a backup is restored onto an empty data directory, and this one already holds ${boxes} Box record(s) and ${records} ledger record(s). Nothing was changed: restore into a new data directory.`} as const;
    if (!selected) return {refusal:'Choose a file to restore.'} as const;
    try { await store.restoreFrom(path, password); }
    catch (error) {
      if (error instanceof WalletStoreError && error.code === 'WRONG_PASSWORD') return {wrongPassword:true} as const;
      if (error instanceof Error) return {refusal:error.message} as const;
      throw error;
    }
    const restoredBoxes = store.records().registry.length;
    state.exists=true; state.unlocked=true; activity.start();
    event('wallet.restored', {boxes:restoredBoxes});
    return {status:status(), boxes:restoredBoxes} as const;
  },
  lock() { store.lock(); return status(); },
  withBsvKey<T>(fn: (key: Uint8Array) => T): T { return store.withBsvKey(fn); },
  close() { activity.stop(); store.close(); }};
}
