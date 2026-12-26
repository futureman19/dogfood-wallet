import { spawn, spawnSync } from "node:child_process";
import { expect } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LockingScript, P2PKH, Transaction, UnlockingScript } from "@bsv/sdk";
import { executeGenesis } from "../../src/boxsv/core/build";
import { randomBytes } from "../../src/boxsv/core/bytes";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { FIXTURE_BOX_ID, artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { UNSPENT, ScriptedReader, inBlock, spentBy } from "../../src/boxsv/core/test-support/scripted-reader";
import { sealDeterministically } from "../../src/boxsv/core/test-support/wallet-container";
import { MIN_SCRYPT_N } from "../../src/boxsv/core/wallet-container";
import { BoxsvService } from '../src/main/service';
import { workerThreadsFreshContext } from '../src/main/fresh-context';
import type { SmokeChainAnswer, SmokeChainBox, SmokeChainCoins } from '../src/main/smoke-chain';
import { WalletStore, type WalletSealer } from '../src/main/wallet-store';
import type { DriveStep } from "../src/main/smoke-drive";

// The owner journey the UI drive walks, in one place for both drives: test/drive.test.ts (the
// development build under electron.exe) and test/package.test.ts (the packaged exe). It prepares
// the fixture Boxes and the wallets, writes the scripted dialog answers, launches the app with
// `--smoke` and the drive environment, and checks what each journey must leave on disk.
//
// The app runs in WALLET MODE (owner decision D20): Box keys come from the wallet's seed, a move's
// fee is paid from the wallet's own confirmed BSV, and there is no key backup of a Box's own and
// no pasted fee. So a Box the app can move must have arrived on one of the wallet's receive IDs
// before the launch. Two ways, both walked here: the app makes a wallet and takes a receive ID in
// one launch, and the Box is sent before the next launch restores that wallet's backup; or the
// test makes the wallet itself (the production store at the floor scrypt cost) with the receive
// IDs already issued, and the app restores it.
//
// The chain of a --smoke run is one scripted file (src/main/smoke-chain.ts), written before each
// launch: the transactions that hold the fixture Boxes, and the wallet's one confirmed coin. Send
// now is pressed only inside the smoke run against its scripted reader and sender. Nothing reaches
// a real chain.
//
// Disposable deterministic test keys. NEVER FUND.

const fwd = (path: string): string => path.split("\\").join("/");

function safetyPage(page:string, text:string):DriveStep[]{return [{text},{eval:`(()=>{const root=document.querySelector('[data-safety="${page}"]'),panel=root.querySelector('.panel');panel.scrollIntoView({block:'nearest'});if(root.innerText.includes('Back to spending rules')||root.innerText.includes('Back to your agents'))throw Error('Unexpected back link');if('${page}'==='safety'){const tiles=[...root.querySelectorAll('.rule-grid>article')];const tileHeight=tiles[0]?.getBoundingClientRect().height??0;if(tiles.length!==4||tileHeight<120||tiles.some(t=>Math.abs(t.getBoundingClientRect().height-tileHeight)>1))throw Error('Safety tile heights: '+tiles.map(t=>t.getBoundingClientRect().height));for(const t of tiles.slice(0,3)){const r=document.createRange();r.selectNodeContents(t.querySelector('.limit-value span'));if(r.getClientRects().length!==1)throw Error('Wrapped Safety number: '+r.toString())}const s=getComputedStyle(root.querySelector('.pill'));if(s.height!=='32px'||s.borderRadius!=='999px'||root.querySelectorAll('.rule-grid+.panel button').length!==3||!root.querySelector('.rule-grid article:nth-child(2) a[href="#limit"]')||root.querySelectorAll('.bar i').length!==2||!Array.from(root.querySelectorAll('.bar i')).every(i=>getComputedStyle(i).backgroundImage.includes('gradient')&&!getComputedStyle(i).backgroundImage.includes('153, 200, 255'))||[...root.querySelectorAll('.pill,.rule-grid>.panel,.rule-grid+.panel,.rule-grid+.panel button')].some(el=>{const r=el.getBoundingClientRect();return r.left<0||r.right>innerWidth})||[document.documentElement,document.querySelector('#desk-main')].some(el=>el.scrollWidth>el.clientWidth+1)||!root.lastElementChild.matches('.rule-grid+.panel+.panel'))throw Error('Wrong safety pill, bars or actions');const heading=root.querySelector('.rule-grid+.panel h2');if(heading.getBoundingClientRect().width<Math.min(280,root.clientWidth))throw Error('Squeezed Safety heading')}if('${page}'==='allowlist'&&Array.from(panel.querySelectorAll('button'),b=>b.innerText).join('|')!=='Remove Records Desk|Keep Records Desk')throw Error('Wrong approved-recipient actions');if('${page}'==='stopped'&&!panel.querySelector('button'))throw Error('Notice button outside panel');if('${page}'==='removed'&&Math.round(panel.getBoundingClientRect().bottom-panel.querySelector('p').getBoundingClientRect().bottom)!==85)throw Error('Wrong notice spacing');if(root.matches('.decision')&&innerWidth>980){const st=panel.querySelector('.agent-stub'),ss=getComputedStyle(st);if(ss.borderRightStyle!=='none'||ss.textTransform!=='uppercase'||ss.fontSize!=='10.5px'||Math.round(st.getBoundingClientRect().left-panel.getBoundingClientRect().left)!==31||Math.round(st.getBoundingClientRect().top-panel.getBoundingClientRect().top)!==87)throw Error('Decision ticket name is not the design name')}if(root.matches('.decision')&&(!panel.querySelector('.agent-stamp')||!getComputedStyle(panel).backgroundImage.includes('gradient')||getComputedStyle(panel,'::before').backgroundImage==='none'||getComputedStyle(panel).fontSize!=='15px'))throw Error('Incorrect decision ticket');for(const el of root.querySelectorAll('.btn')){const s=getComputedStyle(el);if(el.matches('.primary')&&s.backgroundColor!=='rgb(221, 181, 100)'||el.matches('.danger')&&s.backgroundColor!=='rgb(240, 116, 79)'||el.matches('.danger-ghost')&&s.color!=='rgb(240, 116, 79)'||el.offsetHeight<40)throw Error('Incorrect action: '+el.textContent)}})()`},{shot:`safety-${page}`},...narrowShot(`safety-${page}`)];}
const rulesBack:DriveStep[]=[{click:'Agents'},{click:'Training rules'}];
export const safetyJourney:DriveStep[]=[{click:'Agents'},{click:'Training rules'},...safetyPage('safety','Agent spending is on'),
  {click:'Review a limit change'},...safetyPage('raise','1,800 to 2,800 sats'),{click:'Set daily limit to 2,800'},...safetyPage('raised','daily limit is now 2,800 sats'),...rulesBack,
  {click:'Lower the daily limit'},...safetyPage('limit','2,800 → 900 sats'),{click:'Set daily limit to 900'},...safetyPage('limited','up to 900 sats per day'),...rulesBack,
  {click:'Inspect approved recipients'},...safetyPage('allowlist','Records Desk is the only approved recipient'),{click:'Remove Records Desk'},...safetyPage('removed','An empty list is not permission to pay anyone'),...rulesBack,
  {click:'Agents'},{click:'See an example recipient request'},...safetyPage('recipient','Let Courier pay Juniper Press again?'),{click:'Add Juniper Press to recipients'},...safetyPage('added','Juniper Press is now an approved recipient'),...rulesBack,
  {click:'Stop spending'},...safetyPage('stop','Stop new spending?'),{click:'Stop new spending now'},...safetyPage('stopped','Already signed payments may still reach the network.'),{click:'Check outstanding payment'},...safetyPage('hold','Courier · 75 sats.'),
  {eval:`(()=>{if([...document.querySelectorAll('[data-safety] button')].some(b=>/retry|clear|release/i.test(b.textContent)))throw Error('Unsafe hold action')})()`}];
const agentPage=(page:string,text:string):DriveStep[]=>[{text},{eval:`document.querySelector('[data-safety="${page}"] .panel').scrollIntoView({block:'nearest'})`},{eval:`(()=>{document.activeElement?.blur();if('${page}'==='agents'&&document.querySelectorAll('[data-safety] .panel p>a').length!==2)throw Error('Expected two example link lines');if('${page}'==='agents'&&[...document.querySelectorAll('[data-safety] .panel p>a')].some(a=>getComputedStyle(a).textDecorationLine!=='none'))throw Error('Underlined example link');if('${page}'==='request'){const rows=[...document.querySelectorAll('.request-body dl>div')];if(rows.length!==2||rows.some(r=>getComputedStyle(r).borderTopStyle!=='dashed'))throw Error('Missing ticket row rule');if(['transparent','rgba(0, 0, 0, 0)'].includes(getComputedStyle(document.querySelector('.request-note')).backgroundColor))throw Error('Transparent request note')}})()`},{shot:`agents-${page}`},...narrowShot(`agents-${page}`)];
const agentBack:DriveStep={click:'Agents'};
export const agentJourney:DriveStep[]=[{click:'Agents'},...agentPage('agents','One request needs your decision.'),{click:'Read Courier'},...agentPage('request','250 sats, once, from Training'),{text:'Juniper Press is not on your list.'},{click:'Decide later'},{click:'Read Courier'},{click:'Allow this payment once'},...agentPage('permit','Nothing has been paid.'),{click:'Withdraw unused permission'},...agentPage('revoked','Courier cannot use this permission.'),agentBack,{notext:'Read Courier'},{click:'See a used permission'},...agentPage('receipt','Network fee: 5 sats'),{text:'This permission cannot be used again.'},agentBack,{click:'See an example limit request'},...agentPage('raise','The single-payment limit stays at 400 sats.'),{click:'Deny request'},{text:'No money moved.'},agentBack,{notext:'See an example limit request'},{click:'See an example recipient request'},...agentPage('recipient','This is not a one-time permission.'),{click:'Deny request'},...agentPage('denied','Courier was not given permission.'),agentBack,{notext:'See an example recipient request'}];
export const restartSafety:DriveStep[]=[{click:'Agents'},{click:'Training rules'},{text:'Spending stopped'},{text:'of 900 sats'},{text:'Juniper Press only'},{notext:'Agent spending is on'},{click:'Agents'},{click:'Read Courier'},{text:'Spending stopped.'},{text:'Permission is not a payment. Stopped spending stays stopped.'},{notext:'Allow this payment once'},{click:'Deny request'},{text:'Request denied'},{text:'No money moved.'},agentBack,{notext:'Read Courier'},{click:'BoxSV'}];

const paperType = {eval:`(()=>{const s=q=>getComputedStyle(document.querySelector('.box-paper '+q));const got=[s('h1').fontSize,s('h1').letterSpacing,s('h1').fontWeight,s('h1').fontVariationSettings,s('.eyebrow').fontSize,s('article').lineHeight,s('button').fontSize,s('button').fontWeight];if(String(got)!==String(['44px','-1.1px','600','"SOFT" 50, "WONK" 1, "opsz" 144','11px','23.25px','14.5px','600']))throw Error('Review typography: '+JSON.stringify(got))})()`};
function narrowShot(name:string):DriveStep[] {
  return [{viewport:'narrow'}, {eval:`(() => {
    if(innerWidth!==420) throw Error('${name}: expected 420px, got '+innerWidth);
    const main=document.querySelector('#desk-main');
    const offenders=[...document.querySelectorAll('body *')].filter(el=>el.getBoundingClientRect().right>document.documentElement.clientWidth+1).slice(0,8).map(el=>({tag:el.tagName,class:String(el.className),right:Math.round(el.getBoundingClientRect().right),width:Math.round(el.getBoundingClientRect().width)}));
    for(const el of [document.documentElement,document.querySelector('.desk'),main])
      if(el.scrollWidth>el.clientWidth+1) throw Error('${name}: overflow at '+el.tagName+'#'+el.id+' '+el.scrollWidth+'/'+el.clientWidth+' offenders='+JSON.stringify(offenders));
    for(const el of main.querySelectorAll('*')) {
      const right=el.getBoundingClientRect().right;
      if(right>innerWidth+1) throw Error('${name}: '+el.tagName+'.'+el.className+' ends at '+right);
    }
    for(const el of main.querySelectorAll('*')) {
      if(el.tagName==='INPUT'||el.tagName==='TEXTAREA') continue;
      if(el.scrollWidth>el.clientWidth+1) throw Error('${name}: clipped or scrolling: '+el.tagName+'.'+el.className+' '+el.scrollWidth+'/'+el.clientWidth);
    }
    for(const pill of main.querySelectorAll('.state')) {
      const box=pill.getBoundingClientRect(), panel=(pill.closest('.panel')||main).getBoundingClientRect();
      const range=document.createRange(); range.selectNodeContents(pill);
      for(const r of range.getClientRects()) if(r.right>box.right+1||r.right>panel.right+1) throw Error('${name}: status pill text cut');
      if(box.right>panel.right+1) throw Error('${name}: status pill ends at '+box.right+' past its panel '+panel.right);
    }
    for(const ey of main.querySelectorAll('.ey')) {
      const range=document.createRange(); range.selectNodeContents(ey);
      const lines=new Set([...range.getClientRects()].map(r=>Math.round(r.top))).size;
      const words=(ey.textContent||'').trim().split(/\\s+/).filter(Boolean).length;
      if(lines>Math.max(words,1)) throw Error('${name}: eyebrow broken inside a word: '+ey.textContent);
    }
  })()`}, {shot:name+'-narrow'}, {viewport:'restore'}];
}

export interface DriveJourney {
  /** what the --smoke chain knows (src/main/smoke-chain.ts); written into the data directory before the launch */
  chainAnswer?: SmokeChainAnswer;
  /** the step list (BOXSV_SMOKE_DRIVE); {{keyId}} is filled in by the drive at run time */
  stepsPath: string;
  /** the dialog answers in order (BOXSV_SMOKE_PATHS) */
  queuePath: string;
  /** where the scripted dialogs write; outside the data directory on purpose */
  files: string;
  destroy(): void;
}

const FAR_MS = 3_600_000;
/** The production seal's shape at the floor of the allowed scrypt cost, with random material each time (the store's test-only option; tests only). */
const floorSeal: WalletSealer = (payload, password, fileId) =>
  sealDeterministically(payload, password, { fileId, dataKey: randomBytes(32), kdfSalt: randomBytes(16), wrapNonce: randomBytes(12), payloadNonce: randomBytes(12) }, { scryptN: MIN_SCRYPT_N });
const freshContext = () => workerThreadsFreshContext(new URL('../src/main/fresh-context-worker.ts', import.meta.url));
/** A store for a data directory this test reads or writes itself: the floor scrypt cost, an idle interval that never fires. */
const testStore = (dataDir: string) => WalletStore.open({ dataDir, testOnly: { seal: floorSeal, idleMs: () => FAR_MS } });

/** A reader with coins: the one read a plan makes in wallet mode (the wallet's unspent coins), each coin's hex, and every spend question answered as the node answers an unspent one. */
class CoinReader extends ScriptedReader {
  private coins = new Map<string, { hex: string; satoshis: number }>();
  private n = 700;
  /** One confirmed coin at `address`: on this reader, and as the --smoke chain's scripted file carries it. */
  coin(address: string, satoshis = 400_000): SmokeChainCoins {
    const source = feeUtxo(satoshis, this.n++).source;
    source.outputs[0]!.lockingScript = new P2PKH().lock(address);
    const txid = source.id('hex'), hex = source.toHex();
    this.coins.set(txid, { hex, satoshis });
    return { address, list: [{ tx_hash: txid, tx_pos: 0, value: satoshis, height: 800_000 }], hex: { [txid]: hex } };
  }
  async unspent(address: string) {
    if (!address) throw Error('an address is required');
    return [...this.coins].map(([txid, coin]) => ({ txid, vout: 0, height: 800_000, satoshis: coin.satoshis }));
  }
  override async fetchTxHex(id: string) {
    return this.coins.get(id)?.hex ?? super.fetchTxHex(id);
  }
  async outpointSpendStatus() {
    return 'unspent' as const;
  }
}

interface Held {
  txid: string;
  txHex: string;
}
function held(txHex: string): Held {
  return { txid: Transaction.fromHex(txHex).id('hex'), txHex };
}
/** A deposit of 1000 sats to `ownerKeyId`, built by the core: the transaction a Box arrives in. */
async function deposit(boxId: string, ownerKeyId: string, n: number): Promise<Held> {
  const funding = feeUtxo(20_000, n);
  const receipt = await executeGenesis({
    request: { action: "deposit", boxId, ownerKeyId, satoshis: 1000n }, template: loadPinnedTemplate(), policy: { network: 0 }, parent: null,
    funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
  });
  return held(receipt.txHex);
}
/** A chain that shows `box` as a clean Box: known, in a block with enough confirmations, its output unspent. */
function onChain(reader: ScriptedReader, box: Held): void {
  reader.hex.set(box.txid, box.txHex);
  reader.status.set(box.txid, inBlock(6));
  reader.spent.set(`${box.txid}:0`, UNSPENT);
}
const chainBox = (box: Held): SmokeChainBox => ({ txid: box.txid, hex: box.txHex });

/**
 * A wallet made here for a journey that must start with receive IDs the chain already knows: the
 * production store at the floor scrypt cost, its lines issued, and a backup made AFTER they were
 * (the one the app restores). The first backup, made at setup, stays beside it.
 */
async function preparedWallet(dir: string, password: string, labels: string[]): Promise<{ backup: string; address: string; receiveIds: string[] }> {
  mkdirSync(dir, { recursive: true });
  const store = testStore(dir);
  try {
    await store.create(password, join(dir, "first-backup.boxw"));
    const receiveIds: string[] = [];
    for (const label of labels) receiveIds.push((await store.receiveId(label)).keyId);
    const backup = join(dir, "prepared.boxw");
    await store.backupAgain(backup);
    const address = store.status().address ?? "";
    store.lock();
    return { backup, address, receiveIds };
  } finally {
    store.close();
  }
}

/**
 * The first launch: a new wallet made in the app (password, first backup, its proof), a receive ID
 * taken from it, and two fresh copies of the backup — the second made after the receive ID, so the
 * wallet the next launch restores knows the line the Box arrives on. Nothing of the chain is needed.
 */
export async function createWalletJourney(base: string): Promise<DriveJourney> {
  const files = join(base, "files");
  mkdirSync(files, { recursive: true });
  mkdirSync(join(base, 'second'), { recursive: true });
  const stepsPath = join(base, "steps.json");
  const queuePath = join(base, "paths.json");
  writeFileSync(stepsPath, JSON.stringify(createWalletSteps()));
  // every dialog in order: the first backup's folder, then the two fresh copies
  writeFileSync(queuePath, JSON.stringify([files, join(base, 'second', 'direct.boxw'), join(base, 'second', 'copy.boxw')].map(fwd)));
  return { stepsPath, queuePath, files, destroy: () => {} };
}

export interface BoxWalk {
  /** the backup the app restores: made after the wallet issued `receiveKey`; its password is the one restoreJourney types */
  backup: string;
  /** the wallet's address (shown on its screens after the restore) */
  address: string;
  /** the receive ID the Box `fixture 1` arrived on */
  receiveKey: string;
  /** where the dialogs write; outside the data directory on purpose */
  files: string;
}

/**
 * The owner's Box walk, in wallet mode: the wallet is restored from its backup; a Box whose key is
 * not in this wallet is found by its chain ID and can only be looked at; the Box that arrived on the
 * wallet's receive ID is imported, sealed, signed (the fee from the wallet's own coin), exported and
 * followed; the ledger shows the key released; the broadcast switch is off by default; a listed Box
 * is bought onto a second receive ID; Send now is pressed against the scripted sender only.
 */
export async function boxWalkJourney(base: string, w: BoxWalk): Promise<DriveJourney> {
  const owner = testKey("desktop-drive-owner");
  let notes: Held;
  try { notes = await deposit(FIXTURE_BOX_ID, owner.keyId, 950); } finally { owner.destroy(); }
  const fee = feeUtxo(20_000, 951);
  const mine = await deposit(fixtureHash('drive-fixture-1'), w.receiveKey, 952);
  const phaseFiles: Record<string, string> = {};
  const known: SmokeChainBox[] = [notes, mine].map(chainBox);
  // the sealed and opened examples, and a seller's listing of the sealed one: a seller's wallet-mode service lists it on a line of its own
  const sellerPassword = 'the-seller-password-1';
  const sellerDir = join(base, 'box-walk-seller');
  const seller = await preparedWallet(sellerDir, sellerPassword, ['listing']);
  const sellerReader = new CoinReader();
  sellerReader.coin(seller.address);
  const sellerService = BoxsvService.open({ chainReader: sellerReader, dataDir: sellerDir, artifactText: artifactText(), freshContext: freshContext(), wallet: { openStore: () => testStore(sellerDir) } });
  try {
    await sellerService.unlockWallet(sellerPassword);
    for (const [name, phase] of [["sealed", 1n], ["opened", 2n]] as const) {
      const boxId = fixtureHash(`slice-1-${name}`);
      const input = feeUtxo(20_000, 960 + Number(phase));
      const receipt = await executeGenesis({
        request: { action: "importGenesis", boxId, ownerKeyId: name === 'sealed' ? seller.receiveIds[0]! : fixtureHash(`slice-1-${name}-owner`), satoshis: 1000n, classic: { boxId, contentRef: fixtureHash(name), sealNo: 1n, phase } },
        template: loadPinnedTemplate(), policy: { network: 0 }, parent: null,
        funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: input.input, key: input.key },
      });
      const built = held(receipt.txHex);
      if (name === 'sealed') {
        onChain(sellerReader, built);
        sellerService.importBox({ parentTxHex: built.txHex, vout: 0 });
        const plan = await sellerService.planAction({ boxId, action: 'list', amount: '500', payHash160: fixtureHash('offline-seller').slice(0, 40) });
        phaseFiles.listed = (await sellerService.signAction({ planId: plan.planId })).txHex;
        known.push(chainBox(built), chainBox(held(phaseFiles.listed)));
      } else known.push(chainBox(built));
      phaseFiles[name] = built.txHex;
    }
  } finally {
    sellerService.close();
  }
  const reader = new CoinReader();
  const v = {
    address: w.address, chainId: `${notes.txid}:0`, feeHex: fee.source.toHex(), genesisHex: mine.txHex,
    manifest: fixtureHash("boxsv42-g2-slice4-drive-manifest"),
  };
  const stepsPath = join(base, "box-walk-steps.json");
  const queuePath = join(base, "box-walk-paths.json");
  mkdirSync(w.files, { recursive: true });
  // the fixture values go into the steps; {{keyId}} and {{keyId2}} stay for the drive to fill in at run time
  writeFileSync(stepsPath, JSON.stringify(boxWalkSteps()).replace(/\{\{(\w+)\}\}/g, (m, name: string) => ({ ...v, ...phaseFiles }[name] ?? m)));
  // every dialog in order: the backup to restore from, then the export
  writeFileSync(queuePath, JSON.stringify([w.backup, join(w.files, "seal.tx.hex")].map(fwd)));
  return { stepsPath, queuePath, files: w.files, chainAnswer: { txid: notes.txid, hex: notes.txHex, boxes: known, coins: reader.coin(w.address) }, destroy: () => {} };
}

/** The first launch's steps, as createWalletJourney describes them. */
function createWalletSteps(): DriveStep[] {
  return [
    { wait: 600 },
    {text:'Set up your wallet'}, ...frames('setup-1'), {click:'BoxSV'},
    { text: "Lost device + lost backup = locked forever" },
    { shot: "01-first-run" },
    { click: "I understand that lost device" },
    { click: "Open my wallet" },
    { text: "A place for your first Box." },
    {click:'Get a receive ID'},{text:'BoxSV needs your wallet first. Set up your wallet here.'},...frames('setup-1-redirect'),{eval:`(async()=>{const [w,k,b]=await Promise.all(['walletStatus','listKeys','listBoxes'].map(m=>window.boxsv.invoke(m)));if(w.exists||k.length||b.length)throw Error('Unexpected records before setup')})()`},
    ...setupJourney(),{click:'BoxSV'},{text:'A place for your first Box.'},
    { shot: "02-boxes-empty" },
    // a receive ID is a key made from the wallet: asked for by a name, issued, copied. Nothing to generate, no file to write, nothing to prove here.
    {click:'Get a receive ID'},{text:'Get a receive ID'},{notext:'Create key and back it up'},{shot:'receive-home'},
    {fill:['Label for this receive ID','rotation 1']},{shot:'receive-form'},
    {click:'Get a receive ID'},{text:'RECEIVE / ISSUED'},{text:'your wallet backup'},{notext:'Save files and check restore'},
    {eval:'window.boxsv.invoke("listKeys", undefined).then((keys) => { if (keys.length !== 1 || keys[0].label !== "rotation 1" || keys[0].origin !== "derived" || keys[0].backup !== null || keys[0].backupVerified !== true) throw Error("Expected one derived receive ID covered by the wallet backup"); return keys[0].keyId; })', as: "keyId"},
    {eval:`(()=>{if(document.querySelector('[data-receiving-id]')?.textContent!=='{{keyId}}')throw Error('The ID on the page is not the one the wallet issued')})()`},
    {click:'Copy receive ID'},{text:'Copied.'},{clipboardEquals:'{{keyId}}'},{shot:'copied'},
{eval:`(async()=>{for(const [payload,message] of [[{keyId:'unknown'},'No verified receiving key'],[{keyId:'{{keyId}}',text:'not copyable'},'Expected one key reference']]) {try {await window.boxsv.invoke('copyReceivingId',payload)} catch(e){if(e.message.includes(message)) continue;throw e}throw Error('Unexpected copy approval')}})()`},
    {click:'Return to BoxSV'},{text:'A place for your first Box.'},
    {click:'Wallet'},{click:'Back up again'},{text:'Save a fresh copy'},{eval:`(()=>{const fields=document.querySelectorAll('.readonly');if(fields[1].title)throw Error('folder already selected');const btn=[...document.querySelectorAll('button')].find(x=>x.textContent==='Save a fresh copy');if(btn.disabled)throw Error('direct save disabled');btn.click()})()`},{text:'direct.boxw.'},{click:'Done'},
    {click:'Back up again'},{click:'Choose a folder…'},{text:'copy.boxw'},...frames('backup-again'),{click:'Save a fresh copy'},{text:'copy.boxw.'},...frames('backup-saved'),{click:'Done'},{text:'Last saved'},{click:'BoxSV'},
    // the second copy was made after the receive ID: the wallet is not ahead of its backup
    {eval:`window.boxsv.invoke('walletStatus').then((w) => { if (!w.exists || !w.unlocked || !w.backup || w.backup.changesBehind !== 0) throw Error('The backup does not hold the receive ID: ' + JSON.stringify(w.backup)); })`},
  ];
}

/** The Box walk's steps (boxWalkJourney), as the drive fills them in. */
function boxWalkSteps(): DriveStep[] {
  return [
    ...restoreJourney('{{address}}'),
    {click:'BoxSV'},{text:'A place for your first Box.'},
    // a Box whose key is not in this wallet: found by its chain ID, added as a record, never moved from here
    {click:'Find by chain ID'},{text:'Find a Box by its chain ID'},{shot:'chainid'},{fill:['0000…','ab']},{click:'Look up this Box'},{text:'This ID is incomplete'},{shot:'shortid'},{click:'← Back'},
    {click:'Find by chain ID'},{fill:['Name on this device','Field Notes']},{fill:['0000…','{{chainId}}']},{click:'Look up this Box'},{text:'Add Field Notes?'},{text:'This does not give you its key.'},{text:'Official fixture collection · Packed · '},paperType,{shot:'found'},...narrowShot('found'),
    {click:'Add to my collection'},{text:'Imported · ownership not verified'},{click:'View certificate'},{text:'No certificate was supplied for this Box.'},paperType,{shot:'certificate'},...narrowShot('certificate'),{click:'Return to collection'},{text:'Your BoxSV collection'},
    {text:'Needs attention · 1'},{click:'Inspect locked Box'},{text:'One Box is waiting'},{text:'The key of this Box is not in this wallet. It belongs to another wallet, or to no wallet yet.'},{notext:'Your BoxSV collection'},{shot:'attention'},{click:'Show the collection'},{text:'Your BoxSV collection'},
    {click:'Inspect locked Box'},{text:'One Box is waiting'},{click:'Inspect Field Notes'},{notext:'Actions'},{text:'The key of this Box is not in this wallet.'},{shot:'03-box-detail-foreign'},{click:'← Back'},{text:'Your BoxSV collection'},
    { click: "Import a Box" },
    { text: 'Box output number' }, { shot: "02b-import" },
    {fill:['02000000','{{feeHex}}']},{click:'Check and import'},{text:'No Box was added.'},{shot:'foreign'},
    // the Box that arrived on the wallet's receive ID
    { fill: [ "02000000", "{{genesisHex}}" ] },
    { fill: [ "Name on this device", "fixture 1" ] },
    { click: "Check and import" },
    { text: "In this wallet" }, { notext: "Imported · ownership not verified" },
    { notext: "Manage backups" },
    { text: "Actions" },
    { text: "official Box" },
    { text: "Keys come from your wallet backup." },
    { shot: "03-box-detail" },
    { click: "css:button[data-action=seal]" },
    { text: "Seal fixture 1" },
    { fill: [ "Manifest hash", "{{manifest}}" ] },
    { notext: 'Funding transaction' }, { notext: 'Private key' }, { notext: 'Network fee (paid by a separate input)' }, { notext: 'Password of the current key' },
    { text: 'This move is signed with a one-time key that will never sign again. The next key is already in your wallet backup.' },
    { text: 'In this wallet the network fee is paid from the wallet’s own BSV, never from the Box.' },
    { shot: "11-action-parameters" },
    { click: "Review fee and plan" },
    { text: "I approve this move" }, {text:'Network fee: '}, {text:'Signing uses the current key once.'}, {notext:'Miner fee'},
    { text: 'The network fee also comes from this wallet.' },
    { shot: "12-action-plan" },
    { click: "I approve this move" },
    { click: "Approve this plan and sign once" },
    { text: "Signed. Send it now?" }, {text:'Send this move…'},
    { shot: "13-action-signed" }, ...narrowShot('13-action-signed'), {shot:'handover'},
    { click: "Save the file instead" },
    { text: "Written to" },
    {text:'File saved. Not broadcast.'},{text:'Send this saved move…'},
    {eval:`(()=>{if(document.querySelector('main .panel .actions button')?.textContent.trim()!=='Send this saved move…') throw Error('Send offer must come first')})()`},
    { shot: "14-action-exported" }, ...narrowShot('14-action-exported'),
    { click: "View move status" },
    { text: "Signed move" },
    {text:'Applying only records; it never signs.'},
    { shot: "detail-pending" },
    {text:'Your signed file is saved.'},{eval:"[...document.querySelectorAll('h3')].find(h=>h.textContent==='Not broadcast').scrollIntoView({block:'center'})"},{shot:'saved'},
    { click: "Where is my move?" }, { text: "Signed and exported, not broadcast by this app." },
    { text: 'I sent the signed file with another tool and it confirmed — apply it here' }, { text: 'This records what you say happened. This wallet did not see it on the chain.' },
    { notext: "Check the chain" }, { shot: "status-exported" }, { click: "Back to the Box" },
    { click: "Ledger" },
    {text:'What the states mean'},{ shot: "15-ledger" }, ...narrowShot('15-ledger'),{click:'Inspect local key records'},
    { text: "released" },
    {eval:`(() => {
      const rows=document.querySelectorAll('.ledger tbody tr:not(.why)');
      if(!rows.length) throw Error('No ledger entries');
      for(const [i,row] of rows.entries()) {
        const state=row.cells[1], badge=state?.querySelector(':scope > .badge'), why=row.nextElementSibling;
        if(row.cells.length!==5 || !badge || state.children.length!==1 || state.textContent.trim()!==badge.textContent.trim()) throw Error('Ledger row '+i+': expected five cells and badge-only State');
        if(!why?.matches('tr.why') || why.cells.length!==1 || why.cells[0].colSpan!==5 || !why.querySelector('td > .small.muted')?.textContent.trim()) throw Error('Ledger row '+i+': missing full-width explanation');
      }
    })()`},
    // the public ledger fields copy as they are read
    ...(['keyId','txid','file','sha256'] as const).flatMap(field => [
      {eval:`window.boxsv.invoke('ledgerStatus').then(({entries:[e]})=>e.${field === 'file' || field === 'sha256' ? 'bytes.' : ''}${field})`,as:'publicValue'},
      {click:`css:summary[data-field="${field}"]`},{click:`Copy ${field === 'keyId' ? 'key ID' : field}`},{text:'Copied.'},{clipboardEquals:'{{publicValue}}'},{click:`css:summary[data-field="${field}"]`}
    ]),
    { click: "Boxes" },
    { shot: "16-boxes-after" },

    ...(["sealed", "opened"] as const).flatMap((phase): DriveStep[] => [
      {click:"Import a Box"},{fill:["02000000",`{{${phase}}}`]},{fill:["Name on this device",`${phase} fixture`]},{click:"Check and import"},
      {text:phase.toUpperCase()},{shot:`detail-${phase}`},
      ...(phase === "sealed" ? [{click:"Why can't I withdraw?"},{text:'Open the Box before withdrawing'},{notext:'Review opening'},{shot:'unavailable'},{click:'Keep seal intact'},{click:'Understand the protection'},{text:'What the seal protects'},{shot:'protection'},{click:'Back to sealed fixture'}] : []),
      {click:"← Back"},{text:`${phase} fixture`},
    ]),

    // the chain layer's screens: the broadcast switch (off by default) and the status line of a signed move
    {click:'Import a Box'},{fill:['02000000','{{listed}}']},{fill:['Name on this device','Marsh Edition']},{click:'Check and import'},
    {text:'listed for 500 sats'},{shot:'listed'},{click:'Buy this Box'},{text:'Buy Marsh Edition'},{text:'Cancel'},{shot:'buy'},
    // the receive ID this wallet issued holds fixture 1 now: a new one is taken first, on the wallet's own screen
    {text:'No unused receive ID'},{click:'Get a receive ID'},{text:'Get a receive ID'},{fill:['Label for this receive ID','rotation 2']},{click:'Get a receive ID'},{text:'RECEIVE / ISSUED'},
    {eval:'window.boxsv.invoke("listKeys", undefined).then((keys) => { const k = keys.find((x) => x.label === "rotation 2"); if (!k || k.line !== 1 || keys.filter((x) => x.label === "rotation 1").length !== 1) throw Error("Expected a second receive ID on line 1"); return k.keyId; })', as: "keyId2"},
    {click:'Return to BoxSV'},{click:'Inspect locked Box: Marsh Edition'},{text:'One Box is waiting'},{click:'Inspect Marsh Edition'},{text:'listed for 500 sats'},{click:'Buy this Box'},
    {fill:['One of your receive IDs','{{keyId2}}']},{notext:'No unused receive ID'},{notext:'Signing uses the current key'},{click:'Review fee and outcome'},
    {text:'Buy Marsh Edition?'},{text:'500 sats to the listed seller.'},{notext:'password is needed to sign'},
{eval:`(()=>{const lines=document.body.innerText.split(String.fromCharCode(10)).filter(x=>x.startsWith('Network fee:'));if(lines.length!==1 || !/^Network fee: [0-9]+ sats[.]$/.test(lines[0])) throw Error('Expected one purchase fee')})()`},
    {shot:'buyquote'},{click:'I approve this move'},{click:'Approve this plan and sign'},{text:'Signed. Send it now?'},{shot:'buydone'},
    // The confirmation below exercises the scripted sender only.
    { click: "Settings" },
    { text: "Allow this app to send signed transactions (real BSV)" },
    { text: "Your installation" }, {text:"Keep the whole folder together, including payment records."},
    { text: "Off (the default): this app signs and exports" },
    { text: "Signs only" },
    { shot: "17-settings-off" },
    { click: "Allow this app to send signed transactions (real BSV)" },
    { text: "Sending is ON: Box moves and BSV payments go to the real BSV network (mainnet)" },
    { text: "On: this app may send a Box move to the real BSV network (mainnet) when you press Send now, and may send a BSV payment on the same network from Wallet Home when you press Sign & broadcast. Nothing is sent without your press, and nothing is signed again." },
    { shot: "18-settings-on" },
{eval:`(()=>{const [ey,tag,edition]=document.querySelector('.installation .tagline').parentElement.children;const gap=(a,b)=>Math.round(b.getBoundingClientRect().top-a.getBoundingClientRect().bottom);const got=[gap(ey,tag),gap(tag,edition),getComputedStyle(edition).color,getComputedStyle(document.querySelector('.settings-grid p.muted')).color];if(String(got)!==String([12,10,'rgb(143, 163, 184)','rgb(143, 163, 184)']))throw Error('Settings About metrics: '+JSON.stringify(got))})()`},
    { click: "Boxes" },
    { click: "fixture 1" },
    { text: "Not broadcast" },
    { text: "Send this saved move…" },
    { notext: "Check the chain" },
    { eval: '(([...document.querySelectorAll("h2")].find((h) => (h.textContent || "").includes("Signed move")) || {}).scrollIntoView(), "scrolled")' },
    { shot: "19-box-move-not-broadcast" },
    { click: "Settings" },
    { click: "Allow this app to send signed transactions (real BSV)" },
    { text: "Signs only" },
    { click: "Boxes" },
    { click: "fixture 1" },
    { text: "Send this saved move…" },
    { text: "Not broadcast" },
    { eval: '(([...document.querySelectorAll("h2")].find((h) => (h.textContent || "").includes("Signed move")) || {}).scrollIntoView(), "scrolled")' },
    { shot: "20-box-move-switch-off" },
    {click:'Send this saved move…'},{text:'Nothing was sent. Broadcasting is switched off.'},{notext:'Send this move?'},{notext:'Check the chain'},{shot:'send-off'},
    {click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Sending is ON: Box moves and BSV payments go to the real BSV network (mainnet)'},
    {click:'Boxes'},{click:'fixture 1'},{click:'Send this saved move…'},{text:'Send this move?'},{text:'BSV mainnet'},{text:'The key cannot sign again.'},
{eval:`(()=>{const t=document.querySelector('.move-ticket'),w=getComputedStyle(t.querySelector('.warning')); const actual=[w.backgroundColor,w.borderLeft,w.borderTopWidth,w.borderRightWidth,w.borderBottomWidth,w.borderRadius,w.padding,w.color,w.fontSize,getComputedStyle(t).boxShadow];const expected=['rgba(11, 16, 13, 0.1)','3px solid rgb(11, 16, 13)','0px','0px','0px','0px 8px 8px 0px','12px 14px','rgb(11, 16, 13)','15px','rgba(0, 0, 0, 0.45) 0px 18px 40px 0px, rgba(255, 255, 255, 0.45) 0px 1px 0px 0px inset'];if(String(actual)!==String(expected))throw Error(JSON.stringify(actual))})()`},
    {shot:'sendconfirm'},...narrowShot('sendconfirm'),{click:'Not yet'},
    {click:'Send this saved move…'},{click:'Send now'},{text:'Nothing was sent. This wallet could not read the chain, so it did not send.'},{text:'Send now'},{text:'Not yet'},{notext:'Check the chain'},{shot:'sendconfirm-refused'},...narrowShot('sendconfirm-refused'),
    {click:'Send now'},{text:'Sent. Waiting for confirmation'},{text:'The key stays marked used: do not sign again.'},{shot:'sent'},...narrowShot('sent'),{click:'View move status'},{text:'Check the chain'},{notext:'Send this saved move…'},
    {click:'Boxes'},{click:'Inspect locked Box: Marsh Edition'},{text:'One Box is waiting'},{click:'Inspect Marsh Edition'},{click:'Send this move…'},{text:'Send this move?'},{notext:'The key cannot sign again.'},{shot:'sendconfirm-claim'},{click:'Not yet'},{text:'Not broadcast'},
    {click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Signs only'},
    ...Object.entries({gryd:'Gryd',access:'Access & payments',makers:'Makers'}).flatMap(([page,title])=>[
      {eval:`(()=>{const button=[...document.querySelectorAll('.rail button.soon')].find(b=>b.textContent.startsWith(${JSON.stringify(title)})); button?.focus(); if(!button || button.disabled || button.tabIndex!==0 || document.activeElement!==button)throw Error('Rail focus failed: ${page}'); button.click()})()`},
      {text:'In the wallet later · Not available in this release'},
      {eval:`(()=>{const main=document.querySelector('main'); if(main.querySelector('h1')?.textContent!==${JSON.stringify(title)} || main.querySelector('button,input,select,textarea,form,a'))throw Error('Wrong page or interactive teaser: ${page}')})()`}, {shot:`soon-${page}`}
    ]),
  ];
}

/** One journey that needs no earlier launch: a wallet made here with a receive ID, and the Box walk on it (the packaged exe's drive). */
export async function prepareDriveJourney(base: string): Promise<DriveJourney> {
  const files = join(base, "files");
  mkdirSync(files, { recursive: true });
  const password = 'disposable journey wallet';
  const prepared = await preparedWallet(join(base, 'prepared'), password, ['rotation 1']);
  return boxWalkJourney(base, { backup: prepared.backup, address: prepared.address, receiveKey: prepared.receiveIds[0]!, files });
}

/**
 * Launches the app with the drive: the given executable and arguments plus `--smoke`, the temporary
 * data directory, the result file and the journey. With `shots` the window is shown and a picture
 * of every screen is kept there. Exit code, or null when it had to be killed after 180 s.
 */
export function launchDrive(exe: string, args: string[], run: { dataDir: string; resultPath: string; journey: DriveJourney; shots?: string }): Promise<number | null> {
  const env = { ...process.env };
  if (run.journey.chainAnswer) writeFileSync(join(run.dataDir,'smoke-chain-answer.json'),JSON.stringify(run.journey.chainAnswer));
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise<number | null>((resolveExit) => {
    const child = spawn(exe, [...args, "--smoke"], {
      env: {
        ...env,
        BOXSV_DATA_DIR: run.dataDir, BOXSV_SMOKE_RESULT: run.resultPath,
        BOXSV_SMOKE_DRIVE: run.journey.stepsPath, BOXSV_SMOKE_PATHS: run.journey.queuePath,
        BOXSV_SMOKE_SHOT_DIR: run.shots ?? "", BOXSV_SMOKE_SHOW: run.shots ? "1" : "",
      },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const timer = setTimeout(() => {
      // the whole tree: a packaged exe (the portable launcher) has a child of its own
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill();
      resolveExit(null);
    }, 180_000);
    child.on("exit", (code) => { clearTimeout(timer); if (code !== 0) console.error(output.slice(-3000)); resolveExit(code); });
  });
}

/**
 * What the Box walk must have left: the drive reports "ok", the export is there, the ledger record
 * is there, the wallet holds what the device holds, and the broadcast switch is off again with one
 * scripted handoff and nothing real sent.
 */
export async function assertDriveJourney(result: { code: number; checks: Record<string, unknown> }, files: string, dataDir: string): Promise<void> {
  // every check runs, so that one run reports everything that is off; the function fails on any of them
  const problems: string[] = [];
  const check = async (name: string, run: () => void | Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      problems.push(`${name}: ${error instanceof Error ? error.message.slice(0, 700) : String(error)}`);
    }
  };
  await check("the app exits 0 and the drive ran every step", () => {
    expect(result.code).toBe(0);
    expect(result.checks.drive).toBe("ok");
    expect(result.checks.clipboard).toMatch(/^(system|memory-fallback \(OS unavailable\))$/);
  });
  // what the journey left on disk, in the temporary file area only
  await check("the export", () => {
    const outputs = readdirSync(files).map(fwd);
    expect(outputs).toEqual(["seal.tx.hex"]);
    expect(readFileSync(join(files, "seal.tx.hex"), "utf8")).toMatch(/^[0-9a-f]+$/);
  });
  // one ledger record (the key that signed the seal) and the archived signed bytes; a purchase signs with no owner key
  await check("the key ledger", () => {
    const ledgerFiles = readdirSync(join(dataDir, "keys"));
    expect(ledgerFiles.filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(ledgerFiles.length).toBe(2);
  });
  const registry = JSON.parse(readFileSync(join(dataDir, "registry.json"), "utf8")) as { boxes: { label: string; pending: unknown }[]; keys: { label: string; origin?: string; backup: unknown; line?: number }[] };
  await check("the device's records", () => {
    // four records, not five: the listed Box is the sealed example at its later outpoint. A Box has one record; importing it again re-syncs that record, in its place, and it takes the new name.
    expect(registry.boxes.map((box) => box.label)).toEqual(["Field Notes", "fixture 1", "Marsh Edition", "opened fixture"]);
  });
  await check("the receive keys: the wallet's lines, covered by the wallet backup, none backed up on its own", () => {
    expect(registry.keys.map((key) => [key.label, key.origin, key.backup, key.line])).toEqual([["rotation 1", "derived", null, 0], ["rotation 2", "derived", null, 1]]);
  });
  // the wallet and the device agree: the wallet's own copy holds every Box record and ledger record the device does
  await check("the wallet's copy of the records", async () => {
    const store = WalletStore.open({ dataDir });
    try {
      await store.unlock(WALLET_FIXTURE);
      const mirrored = store.records();
      store.lock();
      expect(mirrored.registry.length).toBe(registry.boxes.length);
      expect(mirrored.ledger.length).toBe(1);
    } finally {
      store.close();
    }
  });
  // the broadcast switch was turned on and off again through the real screen, and is off on disk;
  // one scripted handoff was accepted and remains watched; no real network was used.
  await check("the broadcast switch is off on disk", () => {
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"))).toMatchObject({ allowBroadcast: false, allowBroadcastAt: null });
  });
  await check("one handoff in the audit trail, the switch on and off through the screen", () => {
    const events = readFileSync(join(dataDir, "events.jsonl"), "utf8");
    expect(events).toContain('"event":"broadcast.enabled"');
    expect(events).toContain('"event":"broadcast.disabled"');
    expect(events.split('"event":"move.broadcast"').length - 1).toBe(1);
  });
  // two moves planned and signed (the seal, the purchase), each asking the chain for the fee coin's standing; the two reads before the two Send now presses
  await check("what the smoke run asked of its chain and its sender", () => {
    // Every read of the chain this launch makes, by the step that makes it. The smoke reader (main/index.ts) counts a
    // read of any outpoint that is not a Box's current one as a fee read; each one here is the wallet's fee coin, read
    // by walletCoin (service.ts) when a plan is made and again when the move is signed: the seal's plan and signature,
    // the purchase's plan and signature, and the fee coin's standing once more before the handoff. That is 5.
    // The two reads of a Box's standing are the two presses of Send now on the sealed Box: the first is scripted as
    // unreadable ("Nothing was sent. This wallet could not read the chain, so it did not send.") and reads nothing
    // more; the second is the handoff. The press with the switch off reads nothing (the switch comes first).
    const counts = JSON.parse(readFileSync(join(dataDir, "smoke-send-counts.json"), "utf8")) as { reads: number; sends: number; feeReads: number };
    expect(counts).toEqual({ reads: 2, sends: 1, feeReads: 5 });
    console.log(`Box walk: ${JSON.stringify(counts)}`);
  });
  await check("the sent move stays watched", () => {
    const fixture = registry.boxes.find((box) => box.label === "fixture 1");
    expect((fixture as { pending: { watch: { status: string }; handoffOutcome: string } } | undefined)?.pending).toMatchObject({ watch: { status: "pending" }, handoffOutcome: "accepted" });
  });
  expect(problems).toEqual([]);
}

/** What the first launch must have left: a wallet with one receive ID, its backup, two fresh copies made through the real screens. */
export async function assertCreateWalletJourney(result: { code: number; checks: Record<string, unknown> }, files: string, dataDir: string, second: string): Promise<void> {
  expect(result.code).toBe(0);
  expect(result.checks.drive).toBe("ok");
  const outputs = readdirSync(files).map(fwd);
  expect(outputs.filter((name) => /^dogfood-wallet-backup-\d{8}\.boxw$/.test(name))).toHaveLength(1);
  expect(readdirSync(second).map(fwd).sort()).toEqual(["copy.boxw", "direct.boxw"]);
  const registry = JSON.parse(readFileSync(join(dataDir, "registry.json"), "utf8")) as { keys: { label: string; origin?: string; backup: unknown; line?: number; keyIndex?: number }[]; boxes: unknown[] };
  expect(registry.boxes).toEqual([]);
  // the receive ID is the wallet's own key line 0, its receive key, covered by the wallet backup (no key backup of its own)
  expect(registry.keys.map((key) => [key.label, key.origin, key.backup, key.line, key.keyIndex])).toEqual([["rotation 1", "derived", null, 0, 0]]);
  const events = readFileSync(join(dataDir, "events.jsonl"), "utf8");
  expect(events).toContain('"event":"wallet.setup"');
  expect(events).toContain('"event":"wallet.unlocked"');
  expect(events).toContain('"event":"key.created"');
  expect(events).toContain('"variant":"derived"');
  // the wallet's own copy holds the line; the app's second copy was made after it (the next launch restores it)
  const store = WalletStore.open({ dataDir });
  try {
    await store.unlock(WALLET_FIXTURE);
    const lines = store.records().lines;
    store.lock();
    expect(lines.map((line) => [line.index, line.state])).toEqual([[0, "issued"]]);
  } finally { store.close(); }
}

/** The password of the wallets the owner journey and the status launch restore (a disposable fixture, like WALLET_FIXTURE). */
export const OWNER_PASSWORD = 'offline-fixture-password';

/**
 * Independent owner records, in wallet mode: every signed plan consumes a different one-time key,
 * each on a key line of the wallet's own. The wallet is made here (nine lines: one per Box, the
 * transfer's target, the quarantine fixture's target) and restored by the app; each Box is imported
 * through the real screen and moved through the real flow, with the fee from the wallet's own coin.
 */
export async function ownerMoveJourney(base: string, dataDir: string): Promise<DriveJourney> {
  const actions = ['transfer','open','reseal','withdraw','addValue','list','delist'] as const;
  const source = join(base,'owner-wallet-source');
  const prepared = await preparedWallet(source, OWNER_PASSWORD, [...actions,'transfer-target','burn-target']);
  const facts = { address: prepared.address, transferTarget: prepared.receiveIds[7]!, burnTarget: prepared.receiveIds[8]!, genesis: {} as Record<string,string> };
  const known: SmokeChainBox[] = [];
  // The delist example must be listed before the launch. In wallet mode a device moves only a Box whose history it can account for back to a receive key of this wallet (service: HOLDER, "locked"), so the listing is made here by a wallet-mode service on the SAME wallet, on the Box's own line, and the app restores a backup taken AFTER that move. A record that comes back from a backup carries no line: the Box waits under Needs attention until it is imported again at its outpoint, which is the step the owner takes (service: "the line is found again by importing the Box at its outpoint").
  const delistId = fixtureHash('owner-drive-delist');
  const listDir = join(base,'owner-listing'); mkdirSync(listDir,{recursive:true});
  const listReader = new CoinReader(); listReader.coin(prepared.address);
  const listing = BoxsvService.open({chainReader:listReader,dataDir:listDir,artifactText:artifactText(),freshContext:freshContext(),wallet:{openStore:()=>testStore(source)}});
  try {
    await listing.unlockWallet(OWNER_PASSWORD);
    const input = feeUtxo(20_000, 1106);
    const built = await executeGenesis({request:{action:'importGenesis',boxId:delistId,ownerKeyId:prepared.receiveIds[6]!,satoshis:2000n,classic:{boxId:delistId,contentRef:fixtureHash('Archive 7'),sealNo:2n,phase:1n}},
      template:loadPinnedTemplate(),policy:{network:0},parent:null,funding:{quote:{rate:{sats:1n,bytes:200n},maxFeeSats:2000n},input:input.input,key:input.key}});
    const genesis = held(built.txHex);
    known.push(chainBox(genesis)); facts.genesis[delistId] = genesis.txHex;
    onChain(listReader, genesis);
    listing.importBox({parentTxHex:genesis.txHex,vout:0,label:'Archive 7'});
    const p = await listing.planAction({boxId:delistId,action:'list',amount:'500',payHash160:fixtureHash('offline-seller').slice(0,40)});
    await listing.signAction({planId:p.planId});
    const path = join(base,'listed.hex');
    await listing.exportSigned(delistId,(bytes)=>{writeFileSync(path,bytes);return path;});
    listing.applyConfirmedMove(delistId);
    // the app's own unlock step: a device ahead of its wallet is mirrored into it, and the call returns only when the wallet holds it
    await listing.walletUnlocked();
  } finally { listing.close(); }
  const listedHex = readFileSync(join(base,'listed.hex'),'utf8');
  const listed = held(listedHex);
  known.push(chainBox(listed));
  // the backup the app restores, taken after the listing so that it carries that record and its history
  const backup = join(source,'prepared-after-listing.boxw');
  const store = testStore(source);
  try { await store.unlock(OWNER_PASSWORD); await store.backupAgain(backup); store.lock(); } finally { store.close(); }
  const drive: DriveStep[] = [{wait:600},{text:'Set up your wallet'},{click:'Settings'},{click:'I understand that lost device'},{click:'Open my wallet'},{text:'A place for your first Box.'},{click:'Settings'},{click:'Restore from a backup'},{text:'Restore your wallet'},{click:'Choose a file…'},{text:'prepared-after-listing.boxw'},{click:'Continue'},{text:'Enter the password for this backup'},{fill:['Password',OWNER_PASSWORD]},{click:'Restore'},{text:'This computer now holds your wallet.'},{text:prepared.address},{click:'Open my wallet'},{text:'Your wallet'},{text:prepared.address},{click:'BoxSV'},{text:'Your BoxSV collection'},{text:'Needs attention · 1'},{shot:'restored-listed'}];
  const exports: string[] = [backup];
  for (const [i,action] of actions.entries()) {
    const boxId = fixtureHash(`owner-drive-${action}`), label = `Archive ${i+1}`;
    const page = action==='addValue'?'add':action;
    const long = action==='transfer'||action==='open'||action==='reseal';
    // the listed Box came back from the backup without its line: importing it again at its outpoint is what finds the line
    let imported = listed.txHex;
    if(action === 'delist') {
      drive.push({click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Sending is ON: Box moves and BSV payments go to the real BSV network (mainnet)'},{click:'Boxes'});
    } else {
      // sealed at #2 (opened at #2 for the reseal and withdraw examples), 2,000 sats inside, on the wallet's line i
      const input = feeUtxo(20_000, 1100+i), phase = action === 'reseal' || action === 'withdraw' ? 2n : 1n;
      const built = await executeGenesis({request:{action:'importGenesis',boxId,ownerKeyId:prepared.receiveIds[i]!,satoshis:2000n,classic:{boxId,contentRef:fixtureHash(label),sealNo:2n,phase}},
        template:loadPinnedTemplate(),policy:{network:0},parent:null,funding:{quote:{rate:{sats:1n,bytes:200n},maxFeeSats:2000n},input:input.input,key:input.key}});
      const genesis = held(built.txHex);
      known.push(chainBox(genesis)); facts.genesis[boxId] = genesis.txHex; imported = genesis.txHex;
    }
    drive.push({click:'Import a Box'},{fill:['02000000',imported]},{fill:['Name on this device',label]},{click:'Check and import'});
    drive.push({text:label},{text:'Keys come from your wallet backup.'});
    if(action==='open'||action==='reseal'||action==='delist') drive.push({text:action==='open'?'Plan opening seal #2':action==='reseal'?'Plan seal #3':'Remove listing'},{shot:action==='open'?'sealed':action==='reseal'?'opened':'listed-owner'});
    if(action==='reseal') drive.push(...narrowShot('opened'));
    if(action==='open'||action==='reseal'||action==='delist') drive.push({shot:(action==='open'?'sealed':action==='reseal'?'opened':'listed')+'-actions'});
    drive.push({click:`css:button[data-action=${action}]`});
    if(action==='transfer') drive.push({click:'Transfer to my own verified key'});
    if(action==='transfer') drive.push({fill:['One of your receive IDs',facts.transferTarget]});
    if(action==='reseal') drive.push({fill:['Manifest hash',fixtureHash('new seal')]});
    if(action==='withdraw'||action==='addValue'||action==='list') drive.push({fill:[action==='withdraw'?'Sats to withdraw':action==='list'?'Price in sats':'Sats to add',action==='list'?'500':'400']});
    if(action==='withdraw'||action==='list') drive.push({fill:[action==='withdraw'?'Exit address':'Your payout',fixtureHash('offline-seller').slice(0,40)]});
    if(action==='transfer') drive.push({shot:'params-transfer-own'},{click:'Review fee and plan'},{text:'Transfer to my own key?'},{text:'Seal #2 stays intact.'},{shot:'ownquote'},{click:'Edit plan'},{click:'Transfer to my own verified key'},{fill:["The recipient's key ID",fixtureHash('external offline recipient')]},{click:'The holder of that key'});
    drive.push({shot:page},{click:long?'Review fee and plan':'Review fee and outcome'},{text:'I approve this move.'},{text:'Signing uses the current key once. It cannot sign again, even if you never broadcast.'},
        {eval:`(()=>{const lines=document.body.innerText.split(String.fromCharCode(10)).filter(x=>x.startsWith('Network fee:'));if(lines.length!==1||!/^Network fee: [0-9]+ sats[.]$/.test(lines[0]))throw Error('Expected one owner fee');})()`},
        {shot:page+'quote'},{click:'I approve this move.'},{click:'Approve this plan and sign once'},{text:'Signed. Send it now?'},{shot:page+(long?'signed':'done')});
    if(action==='delist') drive.push({click:'Send this move…'},{text:'Send this move?'},{click:'Send now'},{text:'Sent. Waiting for confirmation'},{click:'Back to BoxSV'},{click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Signs only'},{click:'Boxes'});
    else {
      drive.push({click:'Save the file instead'},{text:'Written to'},{shot:page+'export'},{click:'Back to BoxSV'});
      exports.push(join(base,page+'.hex'));
    }
  }
  writeFileSync(join(base,'owner-fixtures.json'), JSON.stringify(facts));
  const stepsPath=join(base,'owner-steps.json'),queuePath=join(base,'owner-paths.json');
  writeFileSync(stepsPath,JSON.stringify(drive)); writeFileSync(queuePath,JSON.stringify(exports.map(fwd)));
  const reader = new CoinReader();
  return {stepsPath,queuePath,files:base,chainAnswer:{txid:known[0]!.txid,hex:known[0]!.hex,boxes:known,coins:reader.coin(prepared.address)},destroy:()=>{}};
}

// Prepare durable status records before starting Electron, on the owner journey's wallet (in wallet
// mode: the app's own production store on this data directory). The reader has no network.
export async function prepareStatusRecords(base: string, dataDir: string): Promise<DriveStep[]> {
  const facts = JSON.parse(readFileSync(join(base,'owner-fixtures.json'),'utf8')) as { address: string; burnTarget: string; genesis: Record<string,string> };
  const reader = new CoinReader(); reader.coin(facts.address);
  for (const hex of Object.values(facts.genesis)) onChain(reader, held(hex));
  const options = {dataDir, artifactText:artifactText(), chainReader:reader, freshContext:freshContext(), wallet:{openStore:()=>WalletStore.open({dataDir})}};
  const s=BoxsvService.open({...options, scriptedExampleSend:true});
  // by name, not by place: the restored listed Box is the first record of this registry
  const named = (label: string) => s.listBoxes().find((box) => box.label === label)!;
  const waiting = named('Archive 1'), applied = named('Archive 2'), race = named('Archive 3'), burn = named('Archive 5');
  try {
    await s.unlockWallet(OWNER_PASSWORD);
    s.setAllowBroadcast(true);
    for(const box of [waiting,applied,race]) {
      const file=s.archivedBytes(box.boxId)!;
      reader.broadcastAnswer={txid:file.txid};
      await s.sendNow(box.boxId);
      if(box===waiting) continue;
      const outpoint=`${box.outpoint.txid}:${box.outpoint.vout}`;
      if(box===applied){reader.spent.set(outpoint,spentBy(file.txid));reader.status.set(file.txid,inBlock(6,800000));reader.hex.set(file.txid,file.txHex);}
      else {const other=new Transaction(0x02000000);other.addInput({sourceTXID:box.outpoint.txid,sourceOutputIndex:box.outpoint.vout,unlockingScript:new UnlockingScript([])});other.addOutput({satoshis:1,lockingScript:LockingScript.fromBinary([0x6a])});reader.spent.set(outpoint,spentBy(other.id('hex')));reader.hex.set(other.id('hex'),other.toHex());}
      await s.applyAfterConfirmation(box.boxId);
    }
    s.setAllowBroadcast(false);
    // the chain gate of the next signature checks the outpoint the Box is moved to on the owner's word: the chain must know that transaction
    const moved = s.archivedBytes(burn.boxId)!;
    s.applyConfirmedMove(burn.boxId);
    onChain(reader, held(moved.txHex));
    reader.spent.set(`${burn.outpoint.txid}:${burn.outpoint.vout}`, spentBy(moved.txid));
  } finally {s.close();}
  const crashing=BoxsvService.open({...options,ledgerOptions:{crash:{afterReserve:true}}});
  try {
    await crashing.unlockWallet(OWNER_PASSWORD);
    const plan=await crashing.planAction({boxId:burn.boxId,action:'transfer',targetKeyId:facts.burnTarget});
    await expect(crashing.signAction({planId:plan.planId})).rejects.toThrow();
  } finally {crashing.close();}
  const recovered=BoxsvService.open({...options,ledgerOptions:{takeOverAbandonedLock:true}});
  try {expect(recovered.boxDetail(burn.boxId).currentKeyLedgerState).toBe('quarantined');} finally {recovered.close();}
  return [[applied,'Move applied','applied'],[race,'Another move spent this Box first','race'],[burn,'This key cannot sign again.','quarantine']].flatMap(([b,t,n])=>[{click:typeof b==='string'?b:b.label},{text:n==='applied'||n==='quarantine'?String(t).toUpperCase():String(t)},{eval:`[...document.querySelectorAll('h2,h3')].find(e=>e.textContent===${JSON.stringify(t)}).scrollIntoView({block:'center'})`},{shot:String(n)},{click:'Boxes'}]);
}

export const waitingScreens: DriveStep[]=[{text:'Waiting for confirmation'},{shot:'waiting'},{click:'What if I cannot reach the chain?'},{text:'Your local records do not change.'},{shot:'offline'}];

const WALLET_FIXTURE = 'disposable journey wallet';
function frames(name:string):DriveStep[] {
  // Compare the wallet and file screens within the same window, in either visit order.
  const proof:DriveStep[] = ['wallet','backup-again','restore-3'].includes(name) ? [{eval:`(()=>{
    const nav=document.querySelector('nav.subnav'), current=document.querySelectorAll('.rail-link[aria-current=page]');
    if((nav&&getComputedStyle(nav).display!=='none')||current.length!==1||current[0].textContent.trim()!=='Wallet')throw Error('Wallet shell: ${name}');
    const top=document.querySelector('main .ey').getBoundingClientRect().top+scrollY, key='wallet-top-'+innerWidth, previous=sessionStorage.getItem(key);
    if(previous!==null && Math.abs(top-Number(previous))>1)throw Error('Eyebrow: ${name} '+top+' vs '+previous);
    sessionStorage.setItem(key,String(top));
  })()`}] : [];
  const settings:DriveStep[]=name==='settings-backup-lock'?[{eval:`(()=>{
    const panel=document.querySelector('.backup-lock'), h=panel.querySelector('h2'),p=h.nextElementSibling,acts=p.nextElementSibling,about=panel.nextElementSibling;
    const margins=[p,acts,about].map(e=>getComputedStyle(e).marginTop), gap=(a,b)=>b.getBoundingClientRect().top-a.getBoundingClientRect().bottom;
    if(String(margins)!=='8px,18px,16px'||String([gap(h,p),gap(p,acts),gap(panel,about)])!=='8,18,16')throw Error('Settings gaps: '+margins);
  })()`}]:[];
  const actions:Record<string,string[]> = {'backup-again':['Save a fresh copy','Choose a folder…'],'backup-saved':['Done'],'restore-1':['Continue','Choose a file…'],'restore-2':['Restore'],'restore-2-wrong':['Try again','Choose another file'],'restore-3':['Open my wallet']};
  if(name==='backup-again'||name==='restore-1') proof.push({eval:`(()=>{const [file,folder]=document.querySelectorAll('.wallet-view .readonly'), narrow=innerWidth<=850;if(file.innerText!==(narrow?file.title:'copy.boxw')||!file.title.endsWith('copy.boxw'))throw Error('Backup file: '+file.innerText);if(folder){const path=folder.title, clean=path.replace(/[\\\\/]+$/,''), expected=narrow||path.length<=53?path:'…'+clean.slice(-7);if(folder.innerText!==expected||!clean.endsWith('second'))throw Error('Save to: '+folder.innerText);}})()`});
  if(actions[name]) proof.push({eval:`(()=>{
    const [label,choose]=${JSON.stringify(actions[name])}, buttons=[...document.querySelectorAll('.wallet-view .form-panel button')];
    const main=buttons.find(b=>b.textContent===label), style=main&&getComputedStyle(main);
    if(main?.className!=='btn primary'||main.disabled||style.backgroundColor!=='rgb(221, 181, 100)'||style.color!=='rgb(26, 19, 5)'||style.height!=='40px'||style.borderRadius!=='10px')throw Error('Live primary: '+label);
    if(choose){const ghost=buttons.find(b=>b.textContent===choose);if(ghost?.className!=='btn ghost')throw Error('Ghost: '+choose);}
  })()`});
  if(name==='backup-saved') proof.push({eval:`(()=>{
    const rows=document.querySelector('.saved-inventory'), text=rows.lastElementChild.querySelector('dd').firstChild, range=document.createRange();
    range.selectNodeContents(text);
    for(const word of text.data.matchAll(/\\S+/g)){
      range.setStart(text,word.index);range.setEnd(text,word.index+word[0].length);
      if(range.getClientRects().length!==1)throw Error('Split inventory word: '+word[0]);
    }
    if(rows.nextElementSibling.getBoundingClientRect().top-rows.getBoundingClientRect().bottom!==18)throw Error('Done gap');
  })()`});
  const scroll:DriveStep[]=name==='settings-backup-lock'?[{eval:`(()=>{const p=document.querySelector('.backup-lock');p.scrollIntoView({block:'center',behavior:'instant'});const r=p.getBoundingClientRect();if(r.top<0||r.bottom>innerHeight||r.left<0||r.right>innerWidth)throw Error('Settings panel outside narrow frame: '+JSON.stringify(r));})()`}]:[];
  return [...settings,...proof,{shot:name},...narrowShot(name).flatMap(step=>'shot' in step?[...proof,...scroll,step]:[step])];
}
export function restoreJourney(address:string):DriveStep[] { return [{wait:600},{text:'Set up your wallet'},{click:'Settings'},{click:'I understand that lost device'},{click:'Open my wallet'},{text:'A place for your first Box.'},{click:'Settings'},{text:'Locks after 15 minutes idle'},...frames('settings-backup-lock'),{click:'Restore from a backup'},{text:'Restore your wallet'},{click:'Choose a file…'},{text:'copy.boxw'},...frames('restore-1'),{click:'Continue'},{text:'Enter the password for this backup'},{fill:['Password','wrong disposable password']},...frames('restore-2'),{click:'Restore'},{text:'There is no reset. Try again, or use a copy of the backup you are sure about.'},...frames('restore-2-wrong'),{click:'Try again'},{fill:['Password',WALLET_FIXTURE]},{click:'Restore'},{text:'This computer now holds your wallet.'},{text:address},...frames('restore-3'),{click:'Open my wallet'},{text:'Your wallet'},{text:address},...frames('wallet').filter(step=>!('shot' in step))]; }
export function unlockJourney(password: string = WALLET_FIXTURE):DriveStep[] { return [{text:'Unlock your wallet'},...frames('unlock'),{eval:`(async()=>{try {await window.boxsv.invoke('listBoxes')} catch(e){if(e.message==='The wallet is locked. Unlock it first; nothing was read or written.')return;}throw Error('Locked read was not refused as expected')})()`},{fill:['Password',password]},{click:'Unlock'},{text:'BACKUP IS UP TO DATE'}]; }
function setupJourney():DriveStep[] { return [{text:'Set up your wallet'},{fill:['Password',WALLET_FIXTURE]},{fill:['Repeat password',WALLET_FIXTURE]},{click:'I understand that no one'},{click:'Continue'},{text:'Save your backup'},...frames('setup-2'),{click:'Save backup'},{text:'Your backup works'},...frames('setup-3'),{click:'Open my wallet'},...unlockJourney(),...frames('wallet')]; }
