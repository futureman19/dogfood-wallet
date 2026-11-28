// Private developer script. No CLI/MCP export, grant writer, resume switch or injected authority.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {openSync,closeSync,writeFileSync,fsyncSync,readFileSync,lstatSync,realpathSync} from 'node:fs';
import {join,relative} from 'node:path';
import {claimAuthority} from './bmp-d3b-authority';
import {createRetainedQaPair} from './bmp-d3a-identities';
import {checkTreasuryStop,mainnetReader} from './bmp-d3a-preflight';
import {readEvidence} from './bmp-d3a-evidence';
import {createFunding} from './bmp-d3b-funding';
import {createBroadcast} from './bmp-d3b-broadcast';
import {negotiate,pay,deliver,checkPayWindow} from './bmp-d3b-agreement';
import {bmpEnabled} from '../src/bmp-agreement';
const treasury='C:/Users/futur/.hermes/agent-treasury', bmp='C:/Users/futur/Desktop/bmp';
const pin='a5a2509cac513935f830ea834e24aeeb60b1c860';
const git='C:/Program Files/Git/cmd/git.exe',python=join(bmp,'poc/.venv/Scripts/python.exe');
const env={SystemRoot:'C:\\Windows',PATH:'C:\\Program Files\\Git\\cmd;C:\\Windows\\System32',USERPROFILE:'C:\\Users\\futur',TEMP:'C:/Users/futur/.hermes/profiles/telegram2/cache/scratch',TMP:'C:/Users/futur/.hermes/profiles/telegram2/cache/scratch',GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0'};
function proc(bin:string,args:readonly string[],input?:string){return spawnSync(bin,args,{shell:false,cwd:import.meta.dir,env,encoding:'utf8',input,timeout:120000,maxBuffer:2**20,windowsHide:true});}
function verifyPrograms(){
 for(const [name,hash] of Object.entries({'treasury.ts':'62d68cd45ee4101041a77890204005a50890e07a8ba8cac70a4fea8e6f616947','normal-send.mjs':'570994345765f86c7d1acd63bfd997ed95ddd6a4f11e3fab79316ae79ba1d3a6','expected-plan.mjs':'8b7d7dbab73ba0c2ada0ecc6e7f33f072efe441168a8370db07d15ab4d11310f'}))if(createHash('sha256').update(readFileSync(join(treasury,name))).digest('hex')!==hash)throw Error('OPERATOR_DRIFT');
 const head=proc(git,['-C',bmp,'rev-parse','HEAD']),status=proc(git,['-C',bmp,'status','--porcelain','-uall','--','poc']);
 if(head.status!==0||head.stdout.trim()!==pin||status.status!==0||status.stdout||proc(python,['-IB','-c',"import sys;sys.path.insert(0,'C:/Users/futur/Desktop/bmp/poc');from agent_state.store import Store;from agent_evidence.evaluator import atomic"]).status!==0)throw Error('RECEIVER_UNAVAILABLE');
}
function save(root:string,name:string,value:unknown){const fd=openSync(join(root,name),'wx',0o600);try{writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fsyncSync(fd);}finally{closeSync(fd);}}
const delay=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
async function waitFile(file:string){for(let i=0;i<120;i++){try{const s=lstatSync(file);if(!s.isFile()||s.nlink!==1||s.size>8*1024*1024||relative(file,realpathSync.native(file)))throw Error('TRUST_FILE');return;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}await delay(1000);}throw Error('TRUST_TIMEOUT');}
const link=(id:unknown)=>typeof id==='string'&&/^[0-9a-f]{64}$/.test(id)?`https://whatsonchain.com/tx/${id}`:null;
// T1 binds send, not reconcile. An outside precheck cannot constrain the operator's later lock.
// Do not allow a live funding send until its entire recovery path is safely available.
function requireBoundReconcile():void { throw Error('EXPECTED_TXID_RECONCILE_UNAVAILABLE'); }
async function run(){
 const authority=claimAuthority(); verifyPrograms(); requireBoundReconcile(); authority.revalidate();
 const pair=createRetainedQaPair(),{root,requester,provider}=pair;
 save(authority.controlDir,'private-handoff.json',pair);
 const report={stage:'preflight',outcome:'stopped',hold:'none',principalSats:null as number|null,fundingFeeSats:null as number|null,paymentFeeSats:null as number|null,signedExposureSats:null as number|null,actualTotalSats:null as number|null,fundingTxid:null as string|null,paymentTxid:null as string|null,fundingHeight:null as number|null,paymentHeight:null as number|null,broadcast:'not-attempted',c4:'not-evaluated',c5:'not-evaluated',delivery:'withheld',receipt:'none',reason:null as string|null};
 function gate(){authority.revalidate();checkTreasuryStop();for(const d of ['requester','provider'])bmpEnabled(join(root,d));}
 try{
  const fund=createFunding(async argv=>{verifyPrograms();gate();const out=proc(process.execPath,['--no-install',join(treasury,'treasury.ts'),...argv]);if(out.status!==0)throw Error(/\bRAW_UNKNOWN\b/.test(out.stderr||'')?'RAW_UNKNOWN':'OPERATOR_FAILED');return JSON.parse(out.stdout);});
  const f=await fund(root,requester,(name,d)=>{report.stage=name;save(root,name+'.json',d);if(typeof d.txid==='string'&&link(d.txid))report.fundingTxid=d.txid;if(typeof d.height==='number')report.fundingHeight=d.height;if(typeof d.fundingFee==='number')report.fundingFeeSats=d.fundingFee;report.hold=d.hold===false?'none':'funding';});
  report.stage='negotiation';gate();const a=await negotiate(root);
  const fresh=await readEvidence(mainnetReader([],undefined,undefined,requester),requester,(id,v)=>id!==f.txid||v!==f.source.vout);
  if(fresh.header.hash!==f.header.hash||fresh.source.rawTx!==f.source.rawTx||fresh.source.merklePathHex!==f.source.merklePathHex)throw Error('FUNDING_DRIFT');
  report.stage='payment';report.hold='possible signed payment';gate();const p=await pay(root,a,fresh.source,gate);
  report.principalSats=1000;report.paymentFeeSats=p.feeSats;report.paymentTxid=p.txid;report.signedExposureSats=f.total;
  const broadcast=createBroadcast(fetch,{root,txid:p.txid,rawTx:p.rawTx},()=>{gate();checkPayWindow(root,a);});
  report.stage='broadcast';report.broadcast='attempted';try{await broadcast();report.broadcast='acknowledged';}catch{report.broadcast='ambiguous';try{await broadcast.recover();report.broadcast='ambiguous-exact-bytes-observed';}catch{/* retain exposure */}throw Error('PAYMENT_AMBIGUOUS');}
  report.actualTotalSats=f.total;report.hold='delivery pending';const receivedAt=Math.floor(Date.now()/1000);const input=JSON.stringify({history:a.history,rawTx:p.rawTx,envelopeHex:p.envelopeHex,receivedAt});
  save(root,'payment-received.json',JSON.parse(input));save(authority.controlDir,'receiver-request.json',{paymentTxid:p.txid,fundingTxid:f.txid,fundingVout:f.source.vout,parentHeight:f.header.height});
  async function check(stage:'qualify'|'authorize'){
   report.stage=stage;const trust=join(authority.controlDir,stage+'.json');await waitFile(trust);gate();
   const res=proc(python,['-IB',join(import.meta.dir,'bmp-d3b-receiver.py'),stage,'--bmp',bmp,'--db',join(root,'provider.sqlite'),'--trust',trust],input);
   const r=JSON.parse(res.stdout||'{}');const state=['CURRENT','LATE','PENDING','INVALID','SUSPENDED','REFUSED'].includes(r.status)?r.status:'UNAVAILABLE';
   report[stage==='qualify'?'c4':'c5']=state+(r.reason==='zero-conf'?'/zero-conf':'');
   if(res.status!==0||r.status!=='CURRENT'||r.reason!=='zero-conf'||r.paymentId!==p.paymentId||r.parentHeight!==f.header.height||(stage==='authorize'&&!r.authorized))throw Error('RECEIVER_REFUSED');
   save(authority.controlDir,stage+'-result.json',{status:r.status,reason:r.reason,checkedAt:r.checkedAt});return r;
  }
  await check('qualify');await deliver(root,a,p,()=>check('authorize'),receivedAt);Object.assign(report,{stage:'finished',outcome:'completed',hold:'none',delivery:'signed and verified',receipt:'accepted'});
 }catch(e){const m=e instanceof Error?e.message:'';report.reason=['RAW_UNKNOWN','BUDGET','OPERATOR_FAILED','FUNDING_DRIFT','PAYMENT_AMBIGUOUS','TRUST_TIMEOUT','RECEIVER_REFUSED','FUNDING_CONFIRMATION_TIMEOUT','AMBIGUOUS_FUNDING'].includes(m)?m:'validation unavailable';}
 const result={...report,fundingExplorer:link(report.fundingTxid),paymentExplorer:link(report.paymentTxid),trust:'Controller supplies current best tip and conflict policy; WoC alone is not independent verification. Null payment height means not established.'};save(authority.controlDir,'public-report.json',result);console.log(JSON.stringify(result));return report.outcome==='completed'?0:2;
}
if(import.meta.main){try{if(process.argv.length!==2)throw Error();process.exitCode=await run();}catch{console.error('D3B_LOCKED_OR_UNAVAILABLE');process.exitCode=2;}}
