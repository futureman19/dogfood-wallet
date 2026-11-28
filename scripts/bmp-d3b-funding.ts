// No process launcher, CLI, default mutator, or signing code. The unlocked runner owns
// the operator capability; its callback runs the fixed installed treasury.ts with argv,
// shell:false and a deadline, returning parsed JSON (never raw stderr/receipts).
import {closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync} from 'node:fs';
import {userInfo} from 'node:os';
import {join,resolve} from 'node:path';
import {need,parseBmpRaw} from '../src/bmp-payment-tx-wire';
import {p2pkhScriptHex} from '../src/osp-address';
import {readEvidence} from './bmp-d3a-evidence';
import {checkTreasuryStop, mainnetReader, plan, reservations, TREASURY} from './bmp-d3a-preflight';

export type FundingOperator = (argv:readonly string[])=>Promise<unknown>;
export type FundingStage = (name:string,details:Record<string,unknown>)=>void|Promise<void>;
// Supply these capabilities only from the controller-verified runner. The guard binds
// the consumed grant to the retained run directory and its fresh requester identity.
type Options={verifyGuard?:(root:string,requester:string)=>true;requireBoundReconcile?:()=>true;treasuryRoot?:string;get?:(path:string)=>Promise<string>;sleep?:(ms:number)=>Promise<void>};
type Evidence=Awaited<ReturnType<typeof readEvidence>>;
type Status=Parameters<typeof reservations>[0];
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const hash=(v:unknown):v is string=>typeof v==='string'&&v.length===64&&!/[^0-9a-f]/.test(v);
function ledger(root:string){
 const path=join(root,'spending-state.json');
 need(lstatSync(path).isFile()&&lstatSync(join(root,'SPENDING_INITIALIZED')).isFile(),'MISSING_LEDGER');
 const state:unknown=JSON.parse(readFileSync(path,'utf8'));
 need(object(state)&&Array.isArray(state.history),'MISSING_LEDGER');
 return {history:state.history as unknown[],pending:state.pending};
}
function checkReceipt(row:unknown,phase:string,txid:string,to:string){
 need(object(row)&&row.stage==='send'&&row.kind==='send'&&row.phase===phase&&row.txid===txid&&row.to===to&&row.amount===1100&&row.fee===226,'FUNDING_HOLD_DRIFT');
 need(row.responseAccepted===true,'AMBIGUOUS_FUNDING');
 need(typeof row.raw==='string'&&parseBmpRaw(row.raw).id('hex')===txid,'FUNDING_RAW_DRIFT');return row.raw;
}
async function confirmed(get:(path:string)=>Promise<string>,address:string,id:string,sleep:(ms:number)=>Promise<void>){
 // Retry only a read-only absence; never retry malformed proofs, HTTP failures or writes.
 for(let n=0;n<31;n++){
  try{return await readEvidence(get,address,(txid,vout)=>txid!==id||vout!==0);}
  catch(e){if(!(e instanceof Error)||e.message!=='no eligible confirmed source')throw e;}
  if(n<30)await sleep(60_000);
 }
 throw Error('FUNDING_CONFIRMATION_TIMEOUT');
}
function accounting(input:Evidence,output:Evidence,to:string){
 const parent=parseBmpRaw(input.source.rawTx),t=parseBmpRaw(output.source.rawTx);
 const prev=parent.outputs[input.source.vout], [pay,change]=t.outputs;
 need(t.inputs.length===1&&t.inputs[0].sourceTXID===parent.id('hex')&&t.inputs[0].sourceOutputIndex===input.source.vout&&prev?.lockingScript.toHex()===p2pkhScriptHex(TREASURY),'FUNDING_INPUT_DRIFT');
 need(t.outputs.length<=2&&pay.satoshis===1100&&pay.lockingScript.toHex()===p2pkhScriptHex(to)&&(!change||(change.satoshis!>=546&&change.lockingScript.toHex()===p2pkhScriptHex(TREASURY))),'FUNDING_OUTPUT_DRIFT');
 const fundingFee=prev.satoshis!-t.outputs.reduce((sum,o)=>sum+o.satoshis!,0), budget=plan(prev.satoshis!,fundingFee);
 need(fundingFee===226,'FUNDING_FEE_DRIFT');return {fundingFee,total:budget.total};
}

/** One-shot capability; the runner supplies operator authority only after consuming its durable unlock. */
export function createFunding(operator:FundingOperator, options:Options={}){
 let used=false;
 return async function fund(root:string,requester:string,stage:FundingStage){
  need(!used&&typeof operator==='function'&&typeof stage==='function','FUNDING_LOCKED');used=true;
  const verify=()=>{need(options.verifyGuard?.(root,requester)===true,'FUNDING_LOCKED');need(options.requireBoundReconcile?.()===true,'EXPECTED_TXID_RECONCILE_UNAVAILABLE');};
  verify();p2pkhScriptHex(requester);need(requester!==TREASURY,'REQUESTER');
  const treasury=options.treasuryRoot??join(userInfo().homedir,'.hermes','agent-treasury');
  const reader=options.get??mainnetReader([],undefined,undefined,requester);
  const get=async(path:string)=>{const text=await reader(path);if(path.endsWith('/unspent/all'))need(!JSON.parse(text)['next-page'],'listing');return text;};
  const sleep=options.sleep??(ms=>new Promise<void>(r=>setTimeout(r,ms)));
  const status=async()=>await operator(['atomic-test','status']) as Status;
  const clean=async()=>{checkTreasuryStop(treasury);need(readFileSync(join(treasury,'address.txt'),'utf8').trim()===TREASURY,'TREASURY_ADDRESS');need(ledger(treasury).pending===null,'TREASURY_PENDING');return reservations(await status());};
  const treasuryInput=await readEvidence(get,TREASURY,await clean());
  const {source}=treasuryInput,budget=plan(source.satoshis);
  need(budget.fundingAmount===1100&&budget.fundingFee===226&&budget.total===1326,'FUNDING_PLAN_DRIFT');
  const expected={schema:'normal-send-v1',to:requester,amount:'1100',inputs:[{txid:source.txid,vout:String(source.vout),value:String(source.satoshis)}],fee:'226',change:String(source.satoshis-budget.total),maxFee:'226',totalBudget:String(budget.total)};
  const file=resolve(root,'funding-expected-plan.json'),fd=openSync(file,'wx',0o600);
  try{writeFileSync(fd,JSON.stringify(expected));fsyncSync(fd);}finally{closeSync(fd);}
  await stage('funding-intent',{requester,expected});
  need(!(await clean())(source.txid,source.vout),'RESERVED');checkTreasuryStop(treasury);
  let txid:string|undefined;
  try{
   verify();const ack=await operator(['send',requester,'1100','BMP-0005 D3B funding','--expect-plan',file]);
   need(object(ack)&&hash(ack.txid)&&ack.phase==='submitted'&&ack.reconcileRequired===true,'AMBIGUOUS_FUNDING');txid=ack.txid;
   const held=async()=>{
    checkTreasuryStop(treasury);const s=await status(),p=s.pending;
    reservations({...s,pending:null});need(object(p)&&p.stage==='send'&&p.phase==='submitted'&&p.txid===txid,'FUNDING_HOLD_DRIFT');
    return checkReceipt(ledger(treasury).pending,'submitted',txid!,requester);
   };
   const raw=await held();await stage('funding-submitted',{txid,hold:true});
   const evidence=await confirmed(get,requester,txid,sleep);
   need(evidence.source.rawTx===raw&&evidence.source.satoshis===1100,'FUNDING_RAW_DRIFT');
   const fees=accounting(treasuryInput,evidence,requester);
   await stage('funding-confirmed',{txid,height:evidence.header.height,...fees,hold:true});
   need(await held()===raw,'FUNDING_HOLD_DRIFT');checkTreasuryStop(treasury);
   verify();const reconciled=await operator(['atomic-test','reconcile','--expect-txid',txid]);
   need(object(reconciled)&&reconciled.txid===txid&&reconciled.phase==='confirmed'&&reconciled.stage==='send','RECONCILE_DRIFT');
   await clean();const rows=ledger(treasury).history.filter(r=>object(r)&&r.txid===txid);
   need(rows.length===1&&checkReceipt(rows[0],'confirmed',txid,requester)===raw,'MISSING_RECONCILED_RECEIPT');
   await stage('funding-reconciled',{txid,hold:false});return {...evidence,...fees,txid,hold:false as const};
  }catch(e){
   // The child may have submitted without delivering stdout. Preserve only public hold metadata.
   let pendingTxid:string|null=null,phase:string|null=null;
   try{const p=ledger(treasury).pending;if(object(p)&&p.stage==='send'){if(hash(p.txid))pendingTxid=p.txid;if(['intent','signed','broadcasting','submitted'].includes(String(p.phase)))phase=String(p.phase);}}catch{/* unresolved */}
   await stage('funding-stopped',{txid:txid??pendingTxid,pendingTxid,phase,hold:'unresolved'});throw e;
  }
 };
}
