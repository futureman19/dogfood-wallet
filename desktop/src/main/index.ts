import { app, BrowserWindow, clipboard, dialog, ipcMain, powerMonitor, session, shell } from "electron";
import { onScreenLock } from './wallet-activity';
import { openWalletLifecycle } from './wallet-lifecycle';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { API_METHODS, type ApiMap, type ApiMethod } from "../shared/api";
import { WocReader, type WocNetwork } from "../../../src/boxsv/woc";
import { buildAndSendOrdinaryBsv, fetchWalletBalance } from "./ordinary-bsv";
import { ChainError } from '../../../src/boxsv/core/chain';
import { Transaction } from '@bsv/sdk';
import { ARTIFACT_FILE } from "./collection";
import { workerThreadsFreshContext } from "./fresh-context";
import { BoxsvRefused, BoxsvService, type ExportWriter } from "./service";
import { drive, type DriveStep } from "./smoke-drive";
import { offlineFetchFor } from "./smoke-chain";
import { initialRules, applyRule } from '../shared/safety';
import { renameSync } from 'node:fs';

// Electron main process (G2 slice 4): lifecycle, ONE window, the IPC whitelist, the dialogs.
//
// Hardening that is not negotiable here: contextIsolation on, nodeIntegration off, sandbox on, no
// remote content (a strict CSP, navigation and new windows denied, every permission denied), and a
// single-instance lock (one process per ledger directory). Everything the renderer can do goes
// through the preload's one `invoke` function and the whitelist below.
//
// The chain (WhatsOnChain, BSV mainnet) is reached only in this process, only through the
// service's injected reader, and only inside the four explicit owner actions (import by transaction
// id, switch broadcasting on or off, broadcast, check a broadcast move). Nothing polls, and the
// renderer cannot reach any network itself.
//
// The app's ONE wallet store (wallet-lifecycle.ts) is the BoxSV service's too: the service is opened
// in WALLET MODE on it (owner decision D20). Box keys are derived from the wallet's seed, a Box move's
// fee is paid from the wallet's own confirmed BSV (the chain is asked for its coins when a move is
// planned), and the chain is checked before every owner signature. The wallet's own steps (unlock,
// restore, lock) call the service's part of them, so the device's records and the wallet's are
// brought to agree at every unlock and every restore.
//
// The data directory is never assumed: BOXSV_DATA_DIR wins; a packaged app uses Electron's userData;
// a development run uses desktop/.data-dev; the --smoke run REFUSES to start without BOXSV_DATA_DIR
// so a smoke test can never touch a real wallet directory.

const SMOKE = process.argv.includes("--smoke");
const CHANNEL = "boxsv:invoke";

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
].join("; ");
/** Development only: Vite's dev server injects an inline refresh preamble and talks over WebSocket. */
const DEV_CSP = CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'").replace("connect-src 'self'", "connect-src 'self' ws://localhost:* http://localhost:*");

function isDev(): boolean {
  return !SMOKE && !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL);
}

/** desktop/ itself: the build output is desktop/out/main, so two levels up from this file. */
const DESKTOP_ROOT = resolve(__dirname, "..", "..");

/**
 * The wallet's data directory: registry, settings, events and the key ledger. BOXSV_DATA_DIR wins
 * (tests, smoke, an owner who wants it elsewhere); a packaged app uses Electron's userData; a
 * development run uses desktop/.data-dev. The --smoke run refuses to start without BOXSV_DATA_DIR
 * so it can never touch a real wallet directory.
 */
function dataDirectory(): string {
  const explicit = process.env.BOXSV_DATA_DIR;
  if (explicit) return resolve(explicit);
  if (SMOKE) throw new Error("the --smoke run needs BOXSV_DATA_DIR pointing at a temporary directory; it never opens a real wallet directory");
  if (!app.isPackaged) return join(DESKTOP_ROOT, ".data-dev");
  return app.getPath("userData");
}

/**
 * Chromium's own profile (cache, GPU shaders, local storage) is kept apart from the user's real
 * Electron profile by every run that is not the real thing: development uses desktop/.data-dev/electron,
 * the smoke run a sibling of its temporary data directory (packaged or not).
 */
function chromiumProfileDirectory(dataDir: string): string {
  // The smoke run comes first on purpose: in a packaged build too, `--smoke` keeps Chromium's
  // profile next to its temporary data directory and never touches the owner's real profile.
  if (SMOKE) return `${dataDir}-chromium`;
  if (app.isPackaged) return app.getPath("userData");
  return join(DESKTOP_ROOT, ".data-dev", "electron");
}

function artifactText(): string {
  // The pinned compiled artifact of the fixture collection travels next to the repository's testdata
  // in development and as an extra resource in a packaged build. Never fetched, never guessed.
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, "qps2box.json")]
    : [resolve(DESKTOP_ROOT, "..", ARTIFACT_FILE), ARTIFACT_FILE];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  }
  throw new Error(`the pinned compiled artifact (${ARTIFACT_FILE}) was not found`);
}

/**
 * Smoke only (BOXSV_SMOKE_PATHS, a JSON array): the dialogs answer from a scripted queue instead of
 * opening, so the UI drive can run unattended. undefined = no queue, open the real dialog.
 */
function scriptedPath(): { path: string } | null | undefined {
  if (!SMOKE || !process.env.BOXSV_SMOKE_PATHS) return undefined;
  const queue = JSON.parse(readFileSync(process.env.BOXSV_SMOKE_PATHS, "utf8")) as string[];
  const next = queue.shift();
  writeFileSync(process.env.BOXSV_SMOKE_PATHS, JSON.stringify(queue));
  return next ? { path: next } : null;
}

function publicError(error: unknown): { code: string; message: string } {
  if (error instanceof BoxsvRefused) return { code: error.code, message: error.message };
  const message = error instanceof Error ? error.message : String(error);
  return { code: "INTERNAL", message: message.replace(/[^\x20-\x7e]/g, "?").slice(0, 400) };
}

let service: BoxsvService | null = null;
let lifecycle: ReturnType<typeof openWalletLifecycle>;
/** The service for the wallet's own steps (wallet-lifecycle.ts hooks). It is opened right after the lifecycle, before any step can run. */
const boxService = (): BoxsvService => {
  if (!service) throw new BoxsvRefused("STATE", "the wallet is not open");
  return service;
};
let chosenFolder: string | null = null;
let backupDestination:string|null=null, restoreSource:string|null=null;
let mainWindow: BrowserWindow | null = null;
let writer: ExportWriter = () => {
  throw new BoxsvRefused("IO", "no export destination was chosen");
};

async function dispatch(method: ApiMethod, payload: unknown): Promise<unknown> {
  lifecycle.requireWalletAccess(method);
  if (!service) throw new BoxsvRefused("STATE", "the wallet is not open");
  const win = mainWindow;
  switch (method) {
    case 'walletStatus': return lifecycle.status();
    case 'restoreWallet': {
      const counts = {boxes:service.listBoxes().length, records:service.ledgerStatus().entries.length};
      const p = payload as ApiMap['restoreWallet']['req'];
      return lifecycle.restore(p?.backupPath, p?.password, counts, Boolean(restoreSource && p?.backupPath === restoreSource));
    }
    case 'backupWallet': {
      const p = payload as ApiMap['backupWallet']['req'];
      if (!backupDestination || p?.path !== backupDestination) throw Error('Choose a destination for the backup.');
      backupDestination=null;
      return lifecycle.backupAgain(p?.path);
    }
    case 'lockWallet': return lifecycle.lock();
    case 'unlockWallet': {
      const p = payload as ApiMap['unlockWallet']['req'];
      if (typeof p?.password !== 'string') throw Error('Enter your password.');
      return lifecycle.unlock(p.password);
    }
    case 'setupWallet': {
      const p = payload as ApiMap['setupWallet']['req'];
      if (typeof p?.password !== 'string' || !chosenFolder || p.folder !== chosenFolder) throw Error('Choose a folder for the backup.');
      chosenFolder = null;
      return lifecycle.setup(p.password, p.folder);
    }
    case 'fixtureRules': case 'fixtureDecision': {
      const path=join(dataDirectory(),'offline-training-rules.json');
      const p=existsSync(path)?{...initialRules,...JSON.parse(readFileSync(path,'utf8'))}:initialRules;
      if(method==='fixtureRules') return p;
      const req=payload as ApiMap['fixtureDecision']['req'];
      if(req?.revision!==p.revision) throw Error('Rules changed. Reopen Safety before deciding.');
      const next=applyRule(p,req.action);
      writeFileSync(path+'.tmp',JSON.stringify(next)); renameSync(path+'.tmp',path);return next;
    }
    case "info": return service.info();
    case "walletBalance": {
      const st = lifecycle.status();
      if (!st.unlocked || !st.address) throw new BoxsvRefused("WALLET_LOCKED", "Unlock your wallet to check its live BSV balance.");
      return fetchWalletBalance(st.address);
    }
    case "sendBsv": {
      const st = lifecycle.status();
      if (!st.unlocked || !st.address) throw new BoxsvRefused("WALLET_LOCKED", "Unlock your wallet before sending BSV.");
      const p = payload as ApiMap["sendBsv"]["req"];
      return buildAndSendOrdinaryBsv({
        address: st.address,
        withBsvKey: (fn) => lifecycle.withBsvKey(fn),
        to: p.to,
        amountSats: p.amountSats,
        broadcast: Boolean(p.broadcast),
        allowBroadcast: service.settings().allowBroadcast,
      });
    }
    case "settings": return service.settings();
    case "acknowledgeFirstRun": return service.acknowledgeFirstRun();
    case "setAllowBroadcast": return service.setAllowBroadcast((payload as ApiMap["setAllowBroadcast"]["req"]).enabled);
    case "importBox": return service.importBox(payload as ApiMap["importBox"]["req"]);
    case "previewBoxFromChain": return service.importBoxFromChain(payload as ApiMap["previewBoxFromChain"]["req"], true);
    case "importBoxFromChain": return service.importBoxFromChain(payload as ApiMap["importBoxFromChain"]["req"]);
    case "listBoxes": return service.listBoxes();
    case "boxDetail": return service.boxDetail((payload as ApiMap["boxDetail"]["req"]).boxId);
    case "setBoxLabel": { const p = payload as ApiMap["setBoxLabel"]["req"]; return service.setBoxLabel(p.boxId, p.label); }
    case "forgetBox": service.forgetBox((payload as ApiMap["forgetBox"]["req"]).boxId); return undefined;
    case "listKeys": return service.listKeys();
    case "copyReceivingId": {
      if (!payload || typeof payload !== 'object' || !('keyId' in payload) || typeof payload.keyId !== 'string' || Object.keys(payload).some(k => k !== 'keyId' && k !== 'field')) throw new BoxsvRefused('ARGUMENT', 'Expected one key reference.');
      let value: string | undefined;
      if ('field' in payload) {
        const row = service.ledgerStatus().entries.find(e => e.keyId === payload.keyId);
        switch (payload.field) {
          case 'keyId': value = row?.keyId; break;
          case 'txid': value = row?.txid; break;
          case 'file': value = row?.bytes?.file; break;
          case 'sha256': value = row?.bytes?.sha256; break;
          default: throw new BoxsvRefused('ARGUMENT', 'Not a public ledger field.');
        }
      } else value = service.listKeys().find(k => k.keyId === payload.keyId && k.backupVerified)?.keyId;
      if (!value) throw new BoxsvRefused('STATE', 'field' in payload ? 'No matching public value.' : 'No verified receiving key.');
      try {
        await clipboard.writeText(value);
        if (await clipboard.readText() !== value) throw new Error('clipboard readback did not match');
      } catch { throw new BoxsvRefused('IO', 'Could not copy the public value.'); }
      return;
    }
    case "prepareReceive": return service.prepareReceive(payload as ApiMap["prepareReceive"]["req"]);
    case "planAction": return service.planAction(payload as ApiMap["planAction"]["req"]);
    case "signAction": {
      // wallet mode: the plan carries its funding (the wallet's own coin); a pasted fee or a key-backup password is not a request the bridge can make
      const p = payload as ApiMap["signAction"]["req"];
      return service.signAction({ planId: p.planId });
    }
    case "exportSigned": {
      const box = service.boxDetail((payload as ApiMap["exportSigned"]["req"]).boxId);
      if (!box.pending) throw new BoxsvRefused("STATE", "nothing is signed for this Box");
      return service.exportSigned(box.boxId, writer);
    }
    case "archivedBytes": return service.archivedBytes((payload as ApiMap["archivedBytes"]["req"]).boxId);
    case "applyConfirmedMove": return service.applyConfirmedMove((payload as ApiMap["applyConfirmedMove"]["req"]).boxId);
    case "sendNow": {

      return service.sendNow((payload as ApiMap["sendNow"]["req"]).boxId);
    }
    case "applyAfterConfirmation": return service.applyAfterConfirmation((payload as ApiMap["applyAfterConfirmation"]["req"]).boxId);
    case "ledgerStatus": return service.ledgerStatus();
    case "pickOpenPath": {
      const p = payload as ApiMap["pickOpenPath"]["req"];
      if (!win) return null;
      const scripted = scriptedPath();
      if (scripted !== undefined) { if (p.folder) chosenFolder = scripted?.path ?? null; else restoreSource=scripted?.path??null; return scripted; }
      const picked = await dialog.showOpenDialog(win, { title: p.title, properties: [p.folder ? 'openDirectory' : 'openFile'], filters: p.filters });
      if (p.folder) chosenFolder = picked.canceled ? null : picked.filePaths[0] ?? null;
      else restoreSource=picked.canceled?null:picked.filePaths[0]??null;
      return picked.canceled || !picked.filePaths[0] ? null : { path: picked.filePaths[0] };
    }
    case "pickSavePath": {
      const p = payload as ApiMap["pickSavePath"]["req"];
      if (!win) return null;
      const scripted = scriptedPath();
      if (scripted !== undefined) {backupDestination=scripted?.path??null;return scripted;}
      const picked = await dialog.showSaveDialog(win, { title: p.title, defaultPath: p.defaultName, filters: p.filters });
      backupDestination=picked.canceled?null:picked.filePath??null;
      return picked.canceled || !picked.filePath ? null : { path: picked.filePath };
    }
    case "readTextFile": {
      const p = payload as ApiMap["readTextFile"]["req"];
      let text: string;
      try { text = readFileSync(p.path, "utf8"); } catch { throw new BoxsvRefused("IO", "that file cannot be read"); }
      if (text.length > 8_000_000) throw new BoxsvRefused("ARGUMENT", "that file is too large to be a transaction or a backup");
      return { text };
    }
    default:
      throw new BoxsvRefused("ARGUMENT", `unknown method ${String(method)}`);
  }
}

function installIpc(): void {
  ipcMain.handle(CHANNEL, async (event, method: unknown, payload: unknown) => {
    // only our own window's main frame may call in, and only whitelisted methods
    const senderOk = mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame;
    if (!senderOk || typeof method !== "string" || !API_METHODS.includes(method as ApiMethod)) {
      return { ok: false, error: { code: "REFUSED", message: "refused: not a call this window may make" } };
    }
    try {
      lifecycle.bridgeCall();
      return { ok: true, result: await dispatch(method as ApiMethod, payload) };
    } catch (error) {
      return { ok: false, error: publicError(error) };
    }
  });
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1120,
    height: 780,
    show: false,
    autoHideMenuBar: true,
    title: "Dogfood BoxSV Wallet",
    backgroundColor: "#14161a",
    webPreferences: {
      preload: join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
    },
  });
  win.once("ready-to-show", () => { if (!SMOKE || process.env.BOXSV_SMOKE_SHOW) win.show(); });
  // no remote content inside Electron; only shipped https://boxsv.com/ 3D links open in the system browser (never in smoke runs)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!SMOKE && /^https:\/\/boxsv\.com(\/|$)/.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("will-redirect", (event) => event.preventDefault());
  return win;
}

function hardenSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  const csp = isDev() ? DEV_CSP : CSP;
  ses.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [csp] } });
  });
}

/** The export destination: a save dialog, then the exact bytes to that file. Release follows the write. */
function installExportWriter(): void {
  writer = async (bytes: Uint8Array, fileName: string): Promise<string> => {
    const scripted = scriptedPath();
    let target: string | null = null;
    if (scripted !== undefined) target = scripted?.path ?? null;
    else {
      if (!mainWindow) throw new BoxsvRefused("IO", "no window to ask for a destination");
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: "Save the signed transaction (signed, NOT broadcast)",
        defaultPath: fileName,
        filters: [{ name: "Signed transaction (hex)", extensions: ["hex"] }],
      });
      target = picked.canceled ? null : picked.filePath;
    }
    if (!target) throw new BoxsvRefused("IO", "export cancelled: the signed bytes stay archived, nothing was released");
    writeFileSync(target, bytes, { mode: 0o600 });
    return target;
  };
}

/**
 * Opens the wallet. A lock a crashed process left inside the ledger's critical section is never taken
 * over automatically: the owner is told what it means and decides (the core's forensic option).
 */
function openWallet(dataDir: string): BoxsvService {
  // Constructing the reader opens nothing: it sends only when one of the chain actions runs. The
  // --smoke run is offline by construction: its reader answers from one scripted file and has no
  // network at all, so no chain can be reached from it even by mistake.
  // (a plain function is cast: the fetch TYPE also carries a `preconnect` property the stub never uses)
  const APP_NETWORK: WocNetwork = 'main';
  const offlineFetch = offlineFetchFor(dataDir) as unknown as typeof fetch;
  const chainReader = new WocReader({ network: APP_NETWORK, ...(SMOKE ? { fetchFn: offlineFetch } : {}) });
  const rehearsal: Partial<import('./service').ServiceOptions> = {};
  if (SMOKE && process.env.BOXSV_SMOKE_DRIVE && existsSync(join(dataDir,'smoke-chain-answer.json'))) {
    rehearsal.scriptedExampleSend = true;
    const facts = {reads:0,sends:0,feeReads:0};
    const unsavedFixture = 'b54805e44037389f51075851233af54f24ca4f9f114a14cd8afbaaf8f5766534'; // owner-drive-delist
    const record = () => writeFileSync(join(dataDir,'smoke-send-counts.json'),JSON.stringify(facts));
    chainReader.outpointSpendStatus = async (txid, vout) => {
      const target = service?.listBoxes().find(b => b.outpoint.txid === txid && b.outpoint.vout === vout);
      if(!target){facts.feeReads++;record();return 'unspent';} // offline fixture fee input
      if(!target.pending)return 'unspent'; // offline fixture Box before signing
      facts.reads++; record();
      if (facts.reads===1 && target?.boxId !== unsavedFixture) throw new Error('scripted unavailable read');
      // WhatsOnChain main, 2026-12-09, #4 comment 7563482575. Exercise the production response parser offline.
      const offline = new WocReader({network: APP_NETWORK, fetchFn:(async () => new Response('Not Found', {status:404})) as unknown as typeof fetch});
      return offline.outpointSpendStatus(txid, vout);
    };
    chainReader.broadcast = async hex => {
      facts.sends++; record();
      try {
        const txid = Transaction.fromHex(hex).id('hex');
        type DiskBox = {boxId:string; pending:null|{watch:null|{txid:string;boxId:string};broadcastAt:string|null;txid:string;exportedTo:string|null;keyId:string|null;claimTxHex:string|null}};
        const boxes: DiskBox[] = JSON.parse(readFileSync(join(dataDir,'registry.json'),'utf8')).boxes;
        const hits = boxes.filter(b => b.pending?.txid === txid);
        const box = hits[0], p = box?.pending;
        if (hits.length !== 1 || !p?.broadcastAt || p.watch?.txid !== txid || p.watch.boxId !== box.boxId) throw Error();
        const archive = service?.archivedBytes(box.boxId);
        if (archive?.txHex !== hex || (p.keyId ? !['signed','released'].includes(archive.ledgerState ?? '') : p.claimTxHex !== hex)) throw Error();
        if (p.exportedTo === null ? box.boxId !== unsavedFixture : readFileSync(p.exportedTo,'utf8') !== hex) throw Error();
        return {txid};
      } catch { throw new ChainError('BROADCAST_REJECTED','Unexpected smoke handoff'); }
    };
  }
  // WALLET MODE on the app's ONE wallet store (wallet-lifecycle.ts opened it on this data directory
  // before this function ran): both opens below name the same store, the normal one and the reopen
  // after the owner took over an abandoned ledger lock.
  try {
    return BoxsvService.open({ dataDir, artifactText: artifactText(), freshContext: workerThreadsFreshContext(join(__dirname, "fresh-context-worker.js")), wallet: { openStore: () => lifecycle.wallet }, chainReader, ...rehearsal });
  } catch (error) {
    if (!(error instanceof BoxsvRefused) || error.code !== "LEDGER_HELD" || SMOKE) throw error;
    const choice = dialog.showMessageBoxSync({
      type: "warning",
      buttons: ["Quit for now", "I am sure: take over the lock"],
      defaultId: 0,
      cancelId: 0,
      title: "Key ledger is locked",
      message: "The key ledger holds a lock left by a process that died inside a critical section.",
      detail: `${error.message}\n\nTake it over ONLY when no other Dogfood BoxSV Wallet process is open on this data directory. A reservation that was interrupted is burned and quarantined on opening; nothing is re-signed.`,
    });
    if (choice !== 1) throw new BoxsvRefused("LEDGER_HELD", "the owner declined to take over the ledger lock");
    return BoxsvService.open({ dataDir, artifactText: artifactText(), freshContext: workerThreadsFreshContext(join(__dirname, "fresh-context-worker.js")), wallet: { openStore: () => lifecycle.wallet }, chainReader, ...rehearsal, ledgerOptions: { takeOverAbandonedLock: true } });
  }
}

async function loadRenderer(): Promise<void> {
  if (isDev() && process.env.ELECTRON_RENDERER_URL) await mainWindow!.loadURL(process.env.ELECTRON_RENDERER_URL);
  else await mainWindow!.loadFile(join(__dirname, "..", "renderer", "index.html"));
}

async function smoke(): Promise<void> {
  // The launch smoke test: the real window, the real bridge, the real service wiring, a temporary
  // data directory. Exit 0 only when every check holds.
  const checks: Record<string, boolean | string | number | null> = {};
  try {
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("the renderer did not load in 60 s")), 60_000);
      mainWindow!.webContents.once("did-finish-load", () => { clearTimeout(timer); ok(); });
      mainWindow!.webContents.once("did-fail-load", (_e, code, description) => { clearTimeout(timer); fail(new Error(`renderer failed to load: ${code} ${description}`)); });
      loadRenderer().catch((error: unknown) => { clearTimeout(timer); fail(error instanceof Error ? error : new Error(String(error))); });
    });
    checks.bridgeExposed = await mainWindow!.webContents.executeJavaScript("typeof window.boxsv === 'object' && typeof window.boxsv.invoke === 'function'", true);
    checks.noNodeInRenderer = await mainWindow!.webContents.executeJavaScript("typeof window.require === 'undefined' && typeof window.process === 'undefined'", true);
    checks.bridgeKeys = await mainWindow!.webContents.executeJavaScript("Object.keys(window.boxsv).join(',')", true);
    checks.rendererScreen = await mainWindow!.webContents.executeJavaScript("document.body.innerText.length > 20", true);
    const start = lifecycle.status();
    const locked = start.exists && !start.unlocked;
    const failures: string[] = [];
    async function expectLocked(method: 'listBoxes' | 'listKeys' | 'ledgerStatus') {
      try {
        await dispatch(method, undefined);
        failures.push(`${method}: returned a value`);
      } catch (error) {
        if (error instanceof BoxsvRefused && error.code === 'WALLET_LOCKED' && error.message === 'The wallet is locked. Unlock it first; nothing was read or written.') return 'locked';
        failures.push(`${method}: ${error instanceof BoxsvRefused ? error.code : 'unexpected exception'}; refusal did not match`);
      }
      return 'failed';
    }
    checks.boxes = locked ? await expectLocked('listBoxes') : ((await dispatch("listBoxes", undefined)) as unknown[]).length;
    checks.keys = locked ? await expectLocked('listKeys') : ((await dispatch("listKeys", undefined)) as unknown[]).length;
    const info = await dispatch("info", undefined) as { broadcast: string; chain: { reader: string; network: string } };
    checks.infoBroadcast = info.broadcast;
    checks.chainReader = info.chain.reader;
    checks.chainNetwork = info.chain.network;
    checks.ledgerLock = locked ? await expectLocked('ledgerStatus') : (await dispatch("ledgerStatus", undefined) as { lockPresent: boolean }).lockPresent;
    checks.firstRun = (await dispatch("settings", undefined) as { firstRunAcknowledgedAt: string | null }).firstRunAcknowledgedAt;
    if (failures.length) { checks.lockedStart = failures.join('; '); finish(1, checks); return; }
    const ok = checks.bridgeExposed === true && checks.noNodeInRenderer === true && checks.bridgeKeys === "invoke" && checks.rendererScreen === true
      && checks.boxes === 0 && checks.keys === 0 && checks.infoBroadcast === "never" && checks.chainReader === "whatsonchain" && checks.chainNetwork === "main"
      && checks.ledgerLock === false && checks.firstRun === null;
    if (process.env.BOXSV_SMOKE_DRIVE) {
      // optional UI drive: real screens, real bridge, scripted dialogs (BOXSV_SMOKE_PATHS)
      checks.drive = "running";
      const steps = JSON.parse(readFileSync(process.env.BOXSV_SMOKE_DRIVE, "utf8")) as DriveStep[];
      const failure = await drive(mainWindow!, steps, process.env.BOXSV_SMOKE_SHOT_DIR, (mode) => { checks.clipboard = mode; });
      checks.drive = failure ?? "ok";
      finish(failure ? 1 : 0, checks);
      return;
    }
    if (process.env.BOXSV_SMOKE_SHOT) {
      // optional: a picture of the first screen, for a human to look at (needs BOXSV_SMOKE_SHOW too)
      try {
        await new Promise((resolve) => setTimeout(resolve, 800));
        const image = await mainWindow!.capturePage();
        if (image.isEmpty()) throw new Error("empty");
        writeFileSync(process.env.BOXSV_SMOKE_SHOT, image.toPNG());
      } catch (error) {
        checks.shot = `unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    finish(ok ? 0 : 1, checks);
  } catch (error) {
    checks.error = error instanceof Error ? error.message : String(error);
    finish(1, checks);
  }
}

function finish(code: number, checks: Record<string, boolean | string | number | null>): void {
  const target = process.env.BOXSV_SMOKE_RESULT;
  if (target) { try { writeFileSync(target, JSON.stringify({ code, checks }, null, 2)); } catch { /* reported by exit code */ } }
  lifecycle?.close(); service?.close();
  app.exit(code);
}

// The wallet's data directory and Chromium's own profile are fixed before anything else starts, so
// no unpackaged run (development or smoke) ever touches the user's real Electron profile.
let dataDir = "";
let startupFailed: string | null = null;
try {
  dataDir = dataDirectory();
  mkdirSync(chromiumProfileDirectory(dataDir), { recursive: true });
  app.setPath("userData", chromiumProfileDirectory(dataDir));
  app.setPath("sessionData", chromiumProfileDirectory(dataDir));
} catch (error) {
  startupFailed = publicError(error).message;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => { if (mainWindow && !SMOKE) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("will-quit", () => { lifecycle?.close(); service?.close(); });
  app.whenReady().then(async () => {
    hardenSession();
    installIpc();
    if (startupFailed) throw new BoxsvRefused("STATE", startupFailed);
    // the app's ONE wallet store first (wallet-lifecycle.ts); the BoxSV service is then opened in wallet mode on it.
    // The wallet's own steps call the service's part of them: the unlock reconcile, the restore's
    // materialisation, and the lock's audit line. (openWalletLifecycle's last argument is the hooks.)
    lifecycle = openWalletLifecycle(dataDir, () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('boxsv:locked'); }, () => powerMonitor.getSystemIdleTime(), { unlocked: () => boxService().walletUnlocked(), restored: () => boxService().walletRestored(), lock: (cause) => boxService().lockWallet(cause) });
    onScreenLock(powerMonitor, () => lifecycle.lock());
    service = openWallet(dataDir);
    mainWindow = createWindow();
    installExportWriter();
    if (SMOKE) await smoke();
    else await loadRenderer();
  }).catch((error: unknown) => {
    if (SMOKE) { finish(1, { startup: error instanceof Error ? error.message : String(error) }); return; }
    dialog.showErrorBox("Dogfood BoxSV Wallet - could not open", publicError(error).message);
    app.quit();
  });
}