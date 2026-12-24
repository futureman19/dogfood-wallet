import { spawn, spawnSync } from "node:child_process";
import { expect } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupText, createBackup } from "../../src/boxsv/core/backup";
import { executeGenesis } from "../../src/boxsv/core/build";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { FIXTURE_BOX_ID, artifactText, fixtureHash, loadPinnedTemplate, testKey } from "../../src/boxsv/core/test-support/fixtures";
import { BoxsvService } from '../src/main/service';
import { LockingScript, Transaction, UnlockingScript } from '@bsv/sdk';
import { ScriptedReader, inBlock, spentBy } from '../../src/boxsv/core/test-support/scripted-reader';
import { workerThreadsFreshContext } from '../src/main/fresh-context';
import type { DriveStep } from "../src/main/smoke-drive";

// The owner journey the UI drive walks, in one place for both drives: test/drive.test.ts (the
// development build under electron.exe) and test/package.test.ts (the packaged exe). It prepares
// the fixture Box and the scripted dialog answers, launches the app with `--smoke` and the drive
// environment, and checks what the journey must leave on disk.
//
// Send now is pressed only inside the smoke run against its scripted reader and sender.
// Nothing reaches a real chain.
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
  chainAnswer?: {txid:string;hex:string};
  /** the step list (BOXSV_SMOKE_DRIVE); {{keyId}} is filled in by the drive at run time */
  stepsPath: string;
  /** the dialog answers in order (BOXSV_SMOKE_PATHS) */
  queuePath: string;
  /** where the scripted dialogs write; outside the data directory on purpose */
  files: string;
  destroy(): void;
}

/** A fresh journey: the fixture Box built by the core, its backup file, the steps and the dialog queue. */
export async function prepareDriveJourney(base: string): Promise<DriveJourney> {
  const owner = testKey("desktop-drive-owner");
  const files = join(base, "files");
  mkdirSync(files, { recursive: true });
  // the fixture Box: a deposit built by the core, imported the way an owner would
  const funding = feeUtxo(20_000, 950);
  const genesis = await executeGenesis({
    request: { action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: owner.keyId, satoshis: 1000n },
    template: loadPinnedTemplate(), policy: { network: 0 }, parent: null,
    funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
  });
  const SOURCE_PASSWORD = "the-source-password-1";
  const NEW_PASSWORD = "the-new-password-2";
  const sourceBackup = join(files, "source-backup.json");
  writeFileSync(sourceBackup, backupText(createBackup(owner, SOURCE_PASSWORD)));
  const wrong = testKey("drive-unrelated-key");
  const wrongPath = join(files, "unrelated.json");
  try { writeFileSync(wrongPath, backupText(createBackup(wrong, SOURCE_PASSWORD))); } finally { wrong.destroy(); }
  const fee = feeUtxo(20_000, 951);
  const phaseFiles: Record<string,string> = {};
  for (const [name, phase] of [["sealed",1n],["opened",2n]] as const) {
    const boxId = fixtureHash(`slice-1-${name}`);
    const input = feeUtxo(20_000, 960 + Number(phase));
    const phaseKey = testKey(`slice-1-${name}-owner`);
    const receipt = await executeGenesis({
      request:{action:"importGenesis",boxId,ownerKeyId:phaseKey.keyId,satoshis:1000n,classic:{boxId,contentRef:fixtureHash(name),sealNo:1n,phase}},
      template:loadPinnedTemplate(),policy:{network:0},parent:null,
      funding:{quote:{rate:{sats:1n,bytes:200n},maxFeeSats:2000n},input:input.input,key:input.key}
    });
    if (name === 'sealed') {
      const seller = BoxsvService.open({chainReader:Object.assign(new ScriptedReader(),{outpointSpendStatus:async()=> 'unspent' as const}),dataDir:join(base,'seller'),artifactText:artifactText(),freshContext:workerThreadsFreshContext(new URL('../src/main/fresh-context-worker.ts',import.meta.url))});
      const source = join(base,'seller-source.json');
      writeFileSync(source,backupText(createBackup(phaseKey,SOURCE_PASSWORD)));
      seller.importBox({parentTxHex:receipt.txHex,vout:0});
      await seller.backupBox({boxId,source:{backupPath:source,password:SOURCE_PASSWORD},variant:'password',password:SOURCE_PASSWORD,backupPath:join(base,'seller-backup.json')});
      const target = await seller.prepareReceive({variant:'password',password:NEW_PASSWORD,backupPath:join(base,'listing-backup.json')});
      const utxo=feeUtxo(20_000,980);
      const fee={fundingTxHex:utxo.source.toHex(),outputIndex:0,wif:utxo.key.toWif(),rateSats:'1',rateBytes:'200',maxFeeSats:'2000'};
      const plan=await seller.planAction({boxId,action:'list',targetKeyId:target.keyId,amount:'500',payHash160:fixtureHash('seller').slice(0,40),fee});
      phaseFiles.listed=(await seller.signAction({planId:plan.planId,password:SOURCE_PASSWORD,fee})).txHex;
      seller.close();
    }
    phaseKey.destroy();
    phaseFiles[name] = receipt.txHex;
  }
  const v = {
    chainId: Transaction.fromHex(genesis.txHex).id('hex') + ':0',
    genesisHex: genesis.txHex, sourceBackup: fwd(sourceBackup), sourcePassword: SOURCE_PASSWORD, newPassword: NEW_PASSWORD,
    feeHex: fee.source.toHex(), wif: fee.key.toWif(), manifest: fixtureHash("boxsv42-g2-slice4-drive-manifest"),
  };
  const stepsPath = join(base, "steps.json");
  const queuePath = join(base, "paths.json");
  mkdirSync(join(base,'second'),{recursive:true});
  // the fixture values go into the steps; {{keyId}} stays for the drive to fill in at run time
  const values: Record<string,string> = {...v,...phaseFiles,wrongPath:fwd(wrongPath),proofPath:fwd(join(files,"fixture-proof.json"))};
  writeFileSync(stepsPath, JSON.stringify(steps()).replace(/\{\{(\w+)\}\}/g, (m, name: string) => values[name] ?? m));
  // every dialog in order: receive key (backup + 3 plain shares), the Box key's new password backup, the export
  writeFileSync(queuePath, JSON.stringify([
    files, join(base,'second','direct.boxw'), join(base,'second','copy.boxw'), join(files, "cancelled.json"), "",
    join(files, "receive-backup.json"), join(files, "share-1.json"), join(files, "share-2.json"), join(files, "share-3.json"),
    ...["sealed.json", "sealed-1.json", "sealed-2.json", "sealed-3.json", "wrong-password.json", "mismatch.json", "box-backup.json", "seal.tx.hex"].map(n => join(files,n)),
  ].map(fwd)));
  return { stepsPath, queuePath, files, chainAnswer:{txid:v.chainId.split(':')[0],hex:genesis.txHex}, destroy: () => owner.destroy() };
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
 * What the journey must have left: the drive reports "ok", the files and the ledger record are
 * there, and the broadcast switch is off again with nothing broadcast.
 */
export function assertDriveJourney(result: { code: number; checks: Record<string, unknown> }, files: string, dataDir: string): void {
  expect(result.code).toBe(0);
  expect(result.checks.drive).toBe("ok");
  expect(result.checks.clipboard).toMatch(/^(system|memory-fallback \(OS unavailable\))$/);
  // what the journey left on disk, in the temporary file area only
  const outputs = readdirSync(files).map(fwd);
  const walletBackups = outputs.filter(n => /^dogfood-wallet-backup-\d{8}\.boxw$/.test(n));
  expect(walletBackups).toHaveLength(1);
  expect(outputs.sort()).toEqual([...walletBackups, "box-backup.json", "fixture-proof.json", "receive-backup.json", "seal.tx.hex", "share-1.json", "share-2.json", "share-3.json", "source-backup.json", "sealed.json", "sealed-1.json", "sealed-2.json", "sealed-3.json", "unrelated.json"].sort());
  expect(readFileSync(join(files, "seal.tx.hex"), "utf8")).toMatch(/^[0-9a-f]+$/);
  // one ledger record (the key that signed) and the archived signed bytes, in the temporary data dir
  const ledgerFiles = readdirSync(join(dataDir, "keys"));
  expect(ledgerFiles.filter((name) => name.endsWith(".json"))).toHaveLength(1);
  expect(ledgerFiles.length).toBe(2);
  // the broadcast switch was turned on and off again through the real screen, and is off on disk;
  // one scripted handoff was accepted and remains watched; no real network was used.
  expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"))).toMatchObject({ allowBroadcast: false, allowBroadcastAt: null });
  const events = readFileSync(join(dataDir, "events.jsonl"), "utf8");
  expect(events).toContain('"event":"broadcast.enabled"');
  expect(events).toContain('"event":"broadcast.disabled"');
  expect(events.split('"event":"move.broadcast"').length-1).toBe(1);
  expect(JSON.parse(readFileSync(join(dataDir,'smoke-send-counts.json'),'utf8'))).toMatchObject({reads:2,sends:1,feeReads:expect.any(Number)});
  expect(JSON.parse(readFileSync(join(dataDir, "registry.json"), "utf8")).boxes[0].pending).toMatchObject({ watch: {status:'pending'}, handoffOutcome:'accepted' });
}

// Independent owner records: every signed plan consumes a different disposable key.
export async function ownerMoveJourney(base: string, dataDir: string): Promise<DriveJourney> {
  const service = BoxsvService.open({chainReader:Object.assign(new ScriptedReader(),{outpointSpendStatus:async()=> 'unspent' as const}),dataDir,artifactText:artifactText(),freshContext:workerThreadsFreshContext(new URL('../src/main/fresh-context-worker.ts',import.meta.url))});
  const password = 'offline-fixture-password';
  const drive: DriveStep[] = [{wait:600}, ...setupJourney(), {click:'BoxSV'}];
  const exports: string[] = [base];
  try {
    service.acknowledgeFirstRun();
    for (const [i,action] of (['transfer','open','reseal','withdraw','addValue','list','delist'] as const).entries()) {
      const owner = testKey(`owner-drive-${action}`);
      try {
        const boxId = fixtureHash(`owner-drive-${action}`), label = `Archive ${i+1}`;
        const input = feeUtxo(20_000,1100+i), funding = feeUtxo(20_000,1200+i);
        const phase = action === 'reseal' || action === 'withdraw' ? 2n : 1n;
        const built = await executeGenesis({request:{action:'importGenesis',boxId,ownerKeyId:owner.keyId,satoshis:2000n,classic:{boxId,contentRef:fixtureHash(label),sealNo:2n,phase}},template:loadPinnedTemplate(),policy:{network:0},parent:null,funding:{quote:{rate:{sats:1n,bytes:200n},maxFeeSats:2000n},input:input.input,key:input.key}});
        service.importBox({parentTxHex:built.txHex,vout:0,label});
        const source = join(base,`source-${i}.json`);
        writeFileSync(source,backupText(createBackup(owner,password)));
        await service.backupBox({boxId,source:{backupPath:source,password},variant:'password',password,backupPath:join(base,`current-${i}.json`)});
        const target = await service.prepareReceive({variant:'password',password,backupPath:join(base,`target-${i}.json`)});
        const fee = {fundingTxHex:funding.source.toHex(),outputIndex:0,wif:funding.key.toWif(),rateSats:'1',rateBytes:'200',maxFeeSats:'2000'};
        const payout = fixtureHash('offline-seller').slice(0,40);
        if (action === 'delist') {
          const listingFee=feeUtxo(20_000,1300);
          const ticketFee={...fee,fundingTxHex:listingFee.source.toHex(),wif:listingFee.key.toWif()};
          const next=await service.prepareReceive({variant:'password',password,backupPath:join(base,'listing-owner.json')});
          const p=await service.planAction({boxId,action:'list',targetKeyId:next.keyId,amount:'500',payHash160:payout,fee:ticketFee});
          await service.signAction({planId:p.planId,password,fee:ticketFee});
          await service.exportSigned(boxId,bytes=>{const path=join(base,'listed.hex');writeFileSync(path,bytes);return path;});
          service.applyConfirmedMove(boxId);
        }
        const page=action==='addValue'?'add':action;
        const long=action==='transfer'||action==='open'||action==='reseal';
        if(action==='delist') drive.push({click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Sending is ON: Box moves and BSV payments go to the real BSV network (mainnet)'},{click:'Boxes'});
        drive.push({click:label},{text:'Current key backup verified on this device.'});
        if(action==='open'||action==='reseal'||action==='delist') drive.push({text:action==='open'?'Plan opening seal #2':action==='reseal'?'Plan seal #3':'Remove listing'},{shot:action==='open'?'sealed':action==='reseal'?'opened':'listed-owner'});
        if(action==='reseal') drive.push(...narrowShot('opened'));
        if(action==='open'||action==='reseal'||action==='delist') drive.push({shot:(action==='open'?'sealed':action==='reseal'?'opened':'listed')+'-actions'});
        drive.push({click:`css:button[data-action=${action}]`});
        if(action==='transfer') drive.push({click:'Transfer to my own verified key'});
        drive.push({fill:['One of your keys',target.keyId]},{fill:['02000000',fee.fundingTxHex]},{fill:['WIF private key',fee.wif]});
        if(action==='reseal') drive.push({fill:['Manifest hash',fixtureHash('new seal')]});
        if(action==='withdraw'||action==='addValue'||action==='list') drive.push({fill:[action==='withdraw'?'Sats to withdraw':action==='list'?'Price in sats':'Sats to add',action==='list'?'500':'400']});
        if(action==='withdraw'||action==='list') drive.push({fill:[action==='withdraw'?'Exit address':'Your payout',payout]});
        if(action==='transfer') drive.push({shot:'params-transfer-own'},{click:'Review fee and plan'},{text:'Transfer to my own key?'},{text:'Seal #2 stays intact.'},{shot:'ownquote'},{click:'Edit plan'},{click:'Transfer to my own verified key'},{fill:["The recipient's key ID",fixtureHash('external offline recipient')]},{click:'The holder of that key'});
        drive.push({shot:page},{click:long?'Review fee and plan':'Review fee and outcome'},{text:'I approve this move.'},{text:'Signing uses the current key once. It cannot sign again, even if you never broadcast.'},
          {eval:`(()=>{const lines=document.body.innerText.split(String.fromCharCode(10)).filter(x=>x.startsWith('Network fee:'));if(lines.length!==1||!/^Network fee: [0-9]+ sats[.]$/.test(lines[0]))throw Error('Expected one owner fee');})()`},
          {shot:page+'quote'},{fill:['Password of the current key',password]},{click:'I approve this move.'},{click:'Approve this plan and sign once'},{text:'Signed. Send it now?'},{shot:page+(long?'signed':'done')});
        if(action==='delist') drive.push({text:'Save the file instead'},{click:'Send this move…'},{text:'Send this move?'},{click:'Send now'},{text:'Sent. Waiting for confirmation'},{click:'Back to BoxSV'},{click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Signs only'},{click:'Boxes'});
        else { drive.push({click:'Save the file instead'},{text:'Written to'},{shot:page+'export'},{click:'Back to BoxSV'}); exports.push(join(base,page+'.hex')); }
      } finally {owner.destroy();}
    }
  } finally {service.close();}
  const stepsPath=join(base,'owner-steps.json'),queuePath=join(base,'owner-paths.json');
  writeFileSync(stepsPath,JSON.stringify(drive)); writeFileSync(queuePath,JSON.stringify(exports.map(fwd)));
  return {stepsPath,queuePath,files:base,destroy:()=>{}};
}

// Prepare durable status records before starting Electron. The reader has no network methods.
export async function prepareStatusRecords(dataDir: string): Promise<DriveStep[]> {
  const reader = Object.assign(new ScriptedReader(), { outpointSpendStatus: async () => 'unspent' as const });
  const options = {dataDir, artifactText:artifactText(), chainReader:reader, freshContext:workerThreadsFreshContext(new URL('../src/main/fresh-context-worker.ts',import.meta.url))};
  const s=BoxsvService.open({...options, scriptedExampleSend:true});
  const [waiting,,applied,race,burn]=s.listBoxes();
  try {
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
    s.applyConfirmedMove(burn.boxId);
  } finally {s.close();}
  const password='offline-fixture-password';
  const crashing=BoxsvService.open({...options,ledgerOptions:{crash:{afterReserve:true}}});
  try {
    const target=await crashing.prepareReceive({variant:'password',password,backupPath:join(dataDir,'next-fixture.json')});
    const u=feeUtxo(20000,1500),fee={fundingTxHex:u.source.toHex(),outputIndex:0,wif:u.key.toWif(),rateSats:'1',rateBytes:'200',maxFeeSats:'2000'};
    const plan=await crashing.planAction({boxId:burn.boxId,action:'transfer',targetKeyId:target.keyId,fee});
    await expect(crashing.signAction({planId:plan.planId,password,fee})).rejects.toThrow();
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
export function unlockJourney():DriveStep[] { return [{text:'Unlock your wallet'},...frames('unlock'),{eval:`(async()=>{try {await window.boxsv.invoke('listBoxes')} catch(e){if(e.message==='The wallet is locked. Unlock it first; nothing was read or written.')return;}throw Error('Locked read was not refused as expected')})()`},{fill:['Password',WALLET_FIXTURE]},{click:'Unlock'},{text:'BACKUP IS UP TO DATE'}]; }
function setupJourney():DriveStep[] { return [{text:'Set up your wallet'},{fill:['Password',WALLET_FIXTURE]},{fill:['Repeat password',WALLET_FIXTURE]},{click:'I understand that no one'},{click:'Continue'},{text:'Save your backup'},...frames('setup-2'),{click:'Save backup'},{text:'Your backup works'},...frames('setup-3'),{click:'Open my wallet'},...unlockJourney(),...frames('wallet')]; }
function steps(): DriveStep[] {
  return [
    { wait: 600 },
    {text:'Set up your wallet'}, ...frames('setup-1'), {click:'BoxSV'},
    { text: "Lost device + lost backup = locked forever" },
    { shot: "01-first-run" },
    { click: "I understand that lost device" },
    { click: "Open my wallet" },
    { text: "A place for your first Box." },
    {click:'Receive'},{text:'BoxSV needs your wallet first. Set up your wallet here.'},...frames('setup-1-redirect'),{eval:`(async()=>{const [w,k,b]=await Promise.all(['walletStatus','listKeys','listBoxes'].map(m=>window.boxsv.invoke(m)));if(w.exists||k.length||b.length)throw Error('Unexpected records before setup')})()`},...setupJourney(),{click:'BoxSV'},{text:'A place for your first Box.'},
    {click:'Wallet'},{click:'Back up again'},{text:'Save a fresh copy'},{eval:`(()=>{const fields=document.querySelectorAll('.readonly');if(fields[1].title)throw Error('folder already selected');const btn=[...document.querySelectorAll('button')].find(x=>x.textContent==='Save a fresh copy');if(btn.disabled)throw Error('direct save disabled');btn.click()})()`},{text:'direct.boxw.'},{click:'Done'},{click:'Back up again'},{click:'Choose a folder…'},{text:'copy.boxw'},...frames('backup-again'),{click:'Save a fresh copy'},{text:'copy.boxw.'},...frames('backup-saved'),{click:'Done'},{text:'Last saved'},{click:'BoxSV'},
    { shot: "02-boxes-empty" },
    {click:'Find by chain ID'},{text:'Find a Box by its chain ID'},{shot:'chainid'},{fill:['0000…','ab']},{click:'Look up this Box'},{text:'This ID is incomplete'},{shot:'shortid'},{click:'← Back'},
    {click:'Find by chain ID'},{fill:['Name on this device','Field Notes']},{fill:['0000…','{{chainId}}']},{click:'Look up this Box'},{text:'Add Field Notes?'},{text:'This does not give you its key.'},{text:'Official fixture collection · Packed · '},paperType,{shot:'found'},...narrowShot('found'),
    {click:'Add to my collection'},{text:'Imported · ownership not verified'},{click:'View certificate'},{text:'No certificate was supplied for this Box.'},paperType,{shot:'certificate'},...narrowShot('certificate'),{click:'Return to collection'},{text:'Your BoxSV collection'},
    { click: "Import a Box" },
    { text: 'Box output number' }, { shot: "02b-import" },
    {fill:['02000000','{{feeHex}}']},{click:'Check and import'},{text:'No Box was added.'},{shot:'foreign'},
    { fill: ["02000000", "{{genesisHex}}"] },
    { fill: ["Name on this device", "fixture 1"] },
    { click: "Check and import" },
    { text: "Imported · ownership not verified" },
    { notext: "Manage backups" },
    { notext: "Actions" },
    { text: "official Box" },
    { shot: "03-box-detail" },
    { click: "Receive" },
    { text: "Prepare a receiving key" }, { shot: "receive-home" },
    {text:'I understand. Make a key here'},{shot:'new'},
    { click: "Create key and back it up" },
    { text: "Two of your three people together can recover this Box" },
    { shot: "04-backup-choose" },
    {text:'Choose how to recover'},{shot:'backup'},
    { click: "I understand: lost device" },
    {click:'Use password backup'},{click:'Continue'},{text:'Neither works alone.'},{notext:'Public receiving ID'},{shot:'receive-password'},{click:'Check the saved files'},{text:'This check does not sign anything.'},{shot:'receive-proof'},{click:'Change recovery method'},{click:'Use plain recovery shares'},
    { click: "Continue" },
    { fill: ["Label for this key", "rotation 1"] },
    { shot: "05-backup-form" },
    { click: "Save files and check restore" }, {text:"no backup was written"},
    {notext:"Public receiving ID"}, {eval:'window.boxsv.invoke("listKeys").then(ks=>{if(ks.length || /\\b[0-9a-f]{64}\\b/i.test(document.body.innerText)) throw Error("ID exposed before proof")})'}, {shot:"receive-cancelled"},
    {click:'Review recovery files'}, { click: "Save files and check restore" },
    { text: "Your receiving ID is ready" },
    { shot: "06-backup-verified" },
    { eval: 'window.boxsv.invoke("listKeys", undefined).then((keys) => keys.find((k) => k.label === "rotation 1").keyId)', as: "keyId" },
    {click:'Copy receiving ID'},{text:'Copied.'},{clipboardEquals:'{{keyId}}'},{shot:'copied'},
    {eval:`(async()=>{for(const [payload,message] of [[{keyId:'unknown'},'No verified receiving key'],[{keyId:'{{keyId}}',text:'not copyable'},'Expected one key reference']]) {try {await window.boxsv.invoke('copyReceivingId',payload)} catch(e){if(e.message.includes(message)) continue;throw e}throw Error('Unexpected copy approval')}})()`},
    { click: "Return to BoxSV" },
    {click:"Receive"}, {click:"Create key and back it up"}, {click:"Use password-protected shares"}, {shot:"receive-sealed-choice"}, {click:"Continue"},
    {fill:["New backup password","{{newPassword}}"]}, {fill:["Confirm password","{{newPassword}}"]}, {notext:"Public receiving ID"}, {shot:"receive-sealed-form"},
    {click:"Save files and check restore"}, {text:"Public receiving ID"}, {text:"sealed-shares"}, {shot:"receive-sealed-verified"}, {click:"Return to BoxSV"},
    { text: "fixture 1" },
    { shot: "07-boxes-list" },
    { viewport: 'narrow' },
    { eval: '(() => { const el=document.querySelector("button.card"); el.focus(); if(document.activeElement!==el || el.tabIndex!==0) throw Error("Card not keyboard reachable"); window.scrollTo(0,0); })()' },
    { eval: '(() => { if(innerWidth!==420 || getComputedStyle(document.querySelector(".desk .rail")).flexDirection!=="row") throw Error("Expected a 420px viewport with horizontal navigation"); for(const el of [document.documentElement,document.querySelector(".desk"),document.querySelector("#desk-main")]) if(el.scrollWidth>el.clientWidth+1)throw Error("Gallery overflows at narrow width: "+el.tagName); })()' },
    { shot: "gallery-narrow" },
    { viewport: 'restore' },
    { text: "Needs attention · 1" },
    {click:'Inspect backup warning'},{text:'One Box is waiting'},{notext:'Your BoxSV collection'},{shot:'attention'},
    // Establish the disposable owner's existing backup through the real restore-proof service.
    // The unverified detail intentionally has no such control. Then exercise replacement via UI.
    { eval: 'window.boxsv.invoke("listBoxes").then(([b]) => window.boxsv.invoke("backupBox",{boxId:b.boxId,source:{backupPath:"{{sourceBackup}}",password:"{{sourcePassword}}"},variant:"password",password:"{{sourcePassword}}",backupPath:"{{proofPath}}"})).then(b=>b.backupVerified)' },
    { click: "Inspect fixture 1" },
    { click: "Manage backups" },
    { text: "Choose how to recover" },
    {text:'Manage recovery copies'},{shot:'manage'},
    {click:'Continue'}, {shot:'current-shares'}, {click:'Change recovery method'},
    {click:'Use password-protected shares'},{click:'Continue'},{text:'Lose the password and the shares alone cannot recover the Box.'},{shot:'current-strict'},{click:'Check the saved files'},{text:'This check does not sign anything.'},{shot:'current-proof'},{click:'Change recovery method'},
    { click: "Use password backup" },
    { click: "Continue" },
    { fill: ["Existing backup file", "{{sourceBackup}}"] },
    { fill: ["Password of the existing backup", "{{sourcePassword}}"] },
    { fill: ["New backup password", "{{newPassword}}"] },
    { fill: ["Confirm password", "{{newPassword}}"] },
    { shot: "08-box-backup-form" },
    {fill:['Password of the existing backup','intentionally-wrong']},{click:'Save files and check restore'},{text:'Password did not unlock the file'},{shot:'wrong'},{click:'Review recovery files'},{fill:['Password of the existing backup','{{sourcePassword}}']},
    {fill:["Existing backup file","{{wrongPath}}"]}, {click:"Save files and check restore"},
    {text:"another key"}, {shot:"replacement-mismatch"},{text:'These files do not match'},{shot:'missing'}, {click:'Review recovery files'}, {fill:["Existing backup file","{{sourceBackup}}"]},
    { click: "Save files and check restore" },
    { text: "Current key backup verified" },
    { shot: "09-box-backup-verified" },
    { click: "Find the Box" },
    { text: "Current key backup verified on this device." },
    { shot: "10-box-detail-ready" },
    { click: "css:button[data-action=seal]" },
    { text: "Seal fixture 1" },
    { fill: ["One of your keys", "{{keyId}}"] },
    { fill: ["Manifest hash", "{{manifest}}"] },
    { fill: ["02000000", "{{feeHex}}"] },
    { fill: ["WIF private key", "{{wif}}"] },
    { shot: "11-action-parameters" },
    { click: "Review fee and plan" },
    { text: "I approve this move" },
    {text:'Network fee: 501 sats.'}, {text:'Signing uses the current key once.'}, {notext:'Miner fee'},
    { shot: "12-action-plan" },
    { click: "I approve this move" },
    { fill: ["Password of the current key", "{{newPassword}}"] },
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

    ...(['keyId','txid','file','sha256'] as const).flatMap(field => [
      {eval:`window.boxsv.invoke('ledgerStatus').then(({entries:[e]})=>e.${field === 'file' || field === 'sha256' ? 'bytes.' : ''}${field})`,as:'publicValue'},
      {click:`css:summary[data-field="${field}"]`},{click:`Copy ${field === 'keyId' ? 'key ID' : field}`},{text:'Copied.'},{clipboardEquals:'{{publicValue}}'},{click:`css:summary[data-field="${field}"]`}
    ]),
    { click: "Boxes" },
    { shot: "16-boxes-after" },

    ...(["sealed","opened"] as const).flatMap((phase): DriveStep[] => [
      {click:"Import a Box"},{fill:["02000000",`{{${phase}}}`]},{fill:["Name on this device",`${phase} fixture`]},{click:"Check and import"},
      {text:phase.toUpperCase()},{shot:`detail-${phase}`},
      ...(phase === 'sealed' ? [{click:"Why can't I withdraw?"},{text:'Open the Box before withdrawing'},{notext:'Review opening'},{shot:'unavailable'},{click:'Keep seal intact'},{click:'Understand the protection'},{text:'What the seal protects'},{shot:'protection'},{click:'Back to sealed fixture'}] : []),
      {click:"← Back"},{text:`${phase} fixture`},
    ]),

    // the chain layer's screens: the broadcast switch (off by default) and the status line of a signed
    {click:'Import a Box'},{fill:['02000000','{{listed}}']},{fill:['Name on this device','Marsh Edition']},{click:'Check and import'},
    {text:'listed for 500 sats'},{shot:'listed'},{click:'Buy this Box'},{text:'Buy Marsh Edition'},{text:'Cancel'},{shot:'buy'},
    {fill:['One of your keys','{{keyId}}']},{fill:['02000000','{{feeHex}}']},{fill:['WIF private key','{{wif}}']},{click:'Review fee and outcome'},
    {text:'Buy Marsh Edition?'},{text:'500 sats to the listed seller.'},{notext:'Signing uses the current key'},{notext:'password is needed to sign'},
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
    {click:'Boxes'},{click:'Inspect backup warning: Marsh Edition'},{text:'One Box is waiting'},{click:'Inspect Marsh Edition'},{click:'Send this move…'},{text:'Send this move?'},{notext:'The key cannot sign again.'},{shot:'sendconfirm-claim'},{click:'Not yet'},{text:'Not broadcast'},
    {click:'Settings'},{click:'Allow this app to send signed transactions (real BSV)'},{text:'Signs only'},
    ...Object.entries({gryd:'Gryd',access:'Access & payments',makers:'Makers'}).flatMap(([page,title])=>[
      {eval:`(()=>{const button=[...document.querySelectorAll('.rail button.soon')].find(b=>b.textContent.startsWith(${JSON.stringify(title)})); button?.focus(); if(!button || button.disabled || button.tabIndex!==0 || document.activeElement!==button)throw Error('Rail focus failed: ${page}'); button.click()})()`},
      {text:'In the wallet later · Not available in this release'},
      {eval:`(()=>{const main=document.querySelector('main'); if(main.querySelector('h1')?.textContent!==${JSON.stringify(title)} || main.querySelector('button,input,select,textarea,form,a'))throw Error('Wrong page or interactive teaser: ${page}')})()`}, {shot:`soon-${page}`}
    ]),

  ];
}
