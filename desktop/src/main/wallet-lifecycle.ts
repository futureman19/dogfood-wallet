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

/**
 * What the BoxSV service does on the wallet's own steps when the app opens it in wallet mode on this
 * module's store (the app's ONE wallet store). Every part is the service's own, built and tested in
 * service.ts; without a hook (the tests of this module open a lifecycle on its own) the step is the
 * store's alone, as it was before wallet mode.
 */
export interface WalletServiceHooks {
  /**
   * After this module unlocked the store: the service's unlock reconcile (specification 7.2 step 3).
   * The device's records and the wallet's are brought to agree before anything else; where they
   * cannot be, the service locks the wallet again and the refusal says why.
   */
  unlocked(): Promise<void>;
  /**
   * After this module restored the store from the owner's backup: the service writes the wallet's Box
   * records, ledger records and archived bytes into this data directory (what its own restore does).
   */
  restored(): Promise<void>;
  /** A lock this module asks for, written to the service's audit trail with its cause. */
  lock(cause: 'owner' | 'setup'): void;
}

/**
 * The app's ONE wallet store as the BoxSV service sees it. The store has ONE lock-listener slot; this
 * module's own listener keeps the app's state (and the renderer) right, and the service's listener
 * (it writes every lock, with its cause, to its audit trail) is told as well instead of replacing
 * it. On this view `setLockListener` only ever replaces what the service set.
 */
function sharedStore(store: WalletStore, own: () => void): WalletStore {
  let service: (() => void) | null = null;
  store.setLockListener(() => { own(); service?.(); });
  return new Proxy(store, {
    get(target, name) {
      if (name === 'setLockListener') return (listener: (() => void) | null) => { service = listener; };
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Wallet lifecycle: setup, lock, unlock, backup, restore and the app's ONE wallet store. Box records, receiving and signing are the BoxSV service's, which it runs on that same store. */
export function openWalletLifecycle(dataDir: string, didLock: () => void, idleSeconds: () => number, hooks?: WalletServiceHooks) {
  const store = WalletStore.open({dataDir});
  const initial = store.status();
  const state = {exists:initial.exists, unlocked:initial.unlocked};
  const activity = walletActivity(store, idleSeconds);
  function event(name: 'wallet.setup' | 'wallet.locked' | 'wallet.unlocked' | 'wallet.backup-saved' | 'wallet.restored' | 'wallet.restore-failed', detail: {path?:string; boxes?:number; code?:string} = {}) {
    try { appendFileSync(join(dataDir, 'events.jsonl'), JSON.stringify({at: new Date().toISOString(), event: name, ...detail}) + '\n'); } catch { /* auditing must not prevent lock */ }
  }
  // with the service attached, every lock's audit line is the service's (it names the cause); this
  // module's own line is written only when it is alone
  const wallet = sharedStore(store, () => { state.unlocked=false; activity.stop(); if (!hooks) event('wallet.locked'); didLock(); });
  // a lock asked for here is the service's when there is one (its audit line names the cause); a
  // service that refuses it is closed, and the wallet is locked regardless
  const lock = (cause: 'owner' | 'setup') => { try { if (hooks) hooks.lock(cause); else store.lock(); } catch { store.lock(); } };
  function status() {
    const {exists, unlocked, address, backup} = store.status();
    return {exists, unlocked, address, backup: backup && {...backup, folder: dirname(backup.path)}};
  }
  return {status, wallet, requireWalletAccess:(method:ApiMethod)=>requireWalletAccess(state,method), bridgeCall:()=>{if(state.unlocked) activity.bridgeCall();}, async setup(password: string, folder: string) {
    if (!isAbsolute(folder)) throw Error('Choose a folder for the backup.');
    const now = new Date();
    const date = [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('');
    try { await store.create(password, join(folder, `dogfood-wallet-backup-${date}.boxw`)); }
    catch (error) { const failure = setupProofFailure(error); if (failure) return {failure} as const; throw error; }
    state.exists=true; lock('setup'); event('wallet.setup'); return {status:status()} as const;
  }, async unlock(password: string) {
    await store.unlock(password);
    // the service's reconcile refuses by locking the wallet again (its own audit line says why); a
    // service that failed before it could is not left behind an open wallet either
    try { if (hooks) await hooks.unlocked(); }
    catch (error) { if (store.status().unlocked) lock('owner'); throw error; }
    state.unlocked=true; activity.start(); event('wallet.unlocked'); return status();
  },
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
    if (hooks) {
      // the service refuses a half-restored wallet by removing the device copy again (its own sentence
      // says so); a service that failed before it could is not left behind a wallet this app does not know of
      try { await hooks.restored(); }
      catch (error) {
        // the audit trail names what happened first; the lock the erasure causes is logged after it
        event('wallet.restore-failed', error instanceof BoxsvRefused ? {code:error.code} : {});
        if (store.status().unlocked) { try { store.erase(); } catch { /* the refusal is reported as it is; nothing more is done here */ } }
        // a service that failed here holds no wallet this app can use: the next attempt is a fresh start of the app
        if (error instanceof Error) return {refusal:`${error.message} Close and reopen the app before trying again.`} as const;
        throw error;
      }
    }
    const restoredBoxes = store.records().registry.length;
    state.exists=true; state.unlocked=true; activity.start();
    event('wallet.restored', {boxes:restoredBoxes});
    return {status:status(), boxes:restoredBoxes} as const;
  },
  lock() { lock('owner'); return status(); },
  withBsvKey<T>(fn: (key: Uint8Array) => T): T { return store.withBsvKey(fn); },
  close() { activity.stop(); store.close(); }};
}
