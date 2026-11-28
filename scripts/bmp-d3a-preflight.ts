// Developer-only inspection. No signer, spend command, runtime caps, or broadcast transport.
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createQaPair } from './bmp-d3a-identities';
import { readEvidence } from './bmp-d3a-evidence';

export const TREASURY='1GjcRUKdwqsnrxCHiDoHtF57rKqDd8oibT';
const home=userInfo().homedir, treasuryRoot=join(home,'.hermes/agent-treasury');
const base='https://api.whatsonchain.com/v1/bsv/main';
const PAYMENT=1000, PAYMENT_FEE_CAP=100, TOTAL_CAP=1500, FUNDING_FEE=10+148+2*34;
export function plan(input:number, estimatedFundingFee=FUNDING_FEE){
 const total=PAYMENT+PAYMENT_FEE_CAP+estimatedFundingFee;
 if(!Number.isSafeInteger(estimatedFundingFee)||estimatedFundingFee<0||total>TOTAL_CAP) throw Error('BUDGET');
 if(!Number.isSafeInteger(input)||input<total||(input!==total&&input-total<546))throw Error('INSUFFICIENT_OR_DUST_CHANGE');
 return {payments:1,payment:PAYMENT,paymentFee:PAYMENT_FEE_CAP,fundingAmount:PAYMENT+PAYMENT_FEE_CAP,fundingFee:estimatedFundingFee,total,cap:TOTAL_CAP} as const;
}
// Even identical-byte recovery cannot broadcast on this card.
export function broadcast():never {throw Error('BROADCAST_LOCKED');}
export function checkTreasuryStop(root=treasuryRoot){
 if(!lstatSync(root).isDirectory())throw Error('TREASURY_ROOT');
 for(const name of ['STOP_SPENDING','SPENDING_LOCK','spending-state.json.next']){
  try {lstatSync(join(root,name));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')continue;throw Error('TREASURY_UNAVAILABLE');}throw Error(name);
 }
}
type Trace={url:string,status:number|'transport-error'};
// Fixed read-only subcommand: the treasury validates its journal; no raw records cross this boundary.
export function reservations(status: {policy:{address:string;network:string};pending:unknown;completed:{stage:string;txid:string}[]}) {
 if(status.policy.address!==TREASURY||status.policy.network!=='mainnet'||!Array.isArray(status.completed))throw Error('TREASURY_STATUS');
 if(status.pending!==null)throw Error('TREASURY_PENDING');
 for(const r of status.completed)if(typeof r.txid!=='string'||r.txid.length!==64||/[^0-9a-f]/.test(r.txid)||!['bootstrap','listing-sale','listing-cancel','purchase','cancel'].includes(r.stage))throw Error('TREASURY_STATUS');
 return (id:string,vout:number)=>status.completed.some(r=>r.txid===id && (r.stage!=='bootstrap'||vout!==7));
}
function treasuryReservations(){return reservations(JSON.parse(execFileSync(process.execPath,['--no-install',join(treasuryRoot,'treasury.ts'),'atomic-test','status'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:15000})));}
type Read=(url:string,options:RequestInit)=>Promise<Response>;
export function mainnetReader(trace:Trace[], request:Read=(url,opts)=>fetch(url,opts),sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms)),requester?:string){
 if(requester!==undefined && !/^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(requester))throw Error('READ_ONLY_ROUTE');
 let used=false;
 return async(path:string,method='GET')=>{
  if ((method!=='GET'&&method!=='HEAD')||typeof path!=='string'||/[^a-zA-Z0-9/]/.test(path)||!(path===`/address/${TREASURY}/unspent/all`||(requester!==undefined&&path===`/address/${requester}/unspent/all`)||path==='/chain/tips'||/^\/tx\/[0-9a-f]{64}\/(hex|proof\/tsc)$/.test(path)||/^\/block\/[1-9][0-9]{0,9}\/header$/.test(path)))throw Error('READ_ONLY_ROUTE');
  if(used)await sleep(1200); used=true;
  const url=base+path;
  for(let attempt=0;attempt<3;attempt++){
   let res:Response;
   try{res=await request(url,{method,redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(15000)});}catch{trace.push({url,status:'transport-error'});throw Error('TRANSPORT');}
   trace.push({url,status:res.status});
   if(res.status!==200){await res.body?.cancel();if(res.status!==429||attempt===2)throw Error('HTTP_STATUS');
    const after=res.headers.get('retry-after');let ms=3000*2**attempt;
    if(after!==null){const delay=/^\d+$/.test(after)?Number(after)*1000:Date.parse(after)-Date.now();if(!Number.isFinite(delay)||delay>60000)throw Error('RATE_LIMIT');ms=Math.max(ms,delay);}await sleep(ms);continue;
   }
   if(method==='HEAD'){await res.body?.cancel();return '';}
   const reader=res.body?.getReader(); if(!reader)throw Error('EMPTY_BODY');
   const parts:Uint8Array[]=[];let length=0;
   for(;;){const chunk=await reader.read();if(chunk.done)break;if((length+=chunk.value.length)>1048576){await reader.cancel();throw Error('RESPONSE_SIZE');}parts.push(chunk.value);}
   return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
  }throw Error('RATE_LIMIT');
 };
}
export async function run(){
 const endpoints:Trace[]=[], report:Record<string,unknown>={treasury:TREASURY,endpoints,status:'blocked',paymentSats:PAYMENT,maxPaymentFeeSats:PAYMENT_FEE_CAP,maxTotalSats:TOTAL_CAP};
 let stage='treasury metadata';
 try{
  checkTreasuryStop();if(readFileSync(join(treasuryRoot,'address.txt'),'utf8').trim()!==TREASURY)throw Error();
  stage='disposable QA identities';report.discardedAddresses=createQaPair();
  stage='treasury reservations';const reserved=treasuryReservations();
  stage='confirmed parent and proof';const {source,header,tip}=await readEvidence(mainnetReader(endpoints),TREASURY,reserved);
  report.parent={txid:source.txid,vout:source.vout,satoshis:source.satoshis,height:header.height};report.tipHeight=tip.height;
  stage='projected budget';report.budget=plan(source.satoshis);
  stage='final treasury stop check';if(treasuryReservations()(source.txid,source.vout))throw Error('RESERVED');checkTreasuryStop();report.status='public-evidence-verified-not-authorized';
 }catch(e){report.stage=stage;const msg=e instanceof Error?e.message:'';
 // Only our own enumerated diagnostics. Never persist a provider payload, secret, or exception stack.
 report.reason=['STOP_SPENDING','SPENDING_LOCK','spending-state.json.next','BUDGET','INSUFFICIENT_OR_DUST_CHANGE','HTTP_STATUS','TRANSPORT','RATE_LIMIT','no eligible confirmed source','listing','listing status','proof','proof root','proof target','block header','inconsistent tip','raw txid'].includes(msg)?msg:'validation unavailable';}
 const file=join(home,'.hermes/profiles/telegram2/cache/scratch',`bmp-d3a-public-${randomUUID()}.json`);
 writeFileSync(file,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});return {file,status:report.status};
}
if(import.meta.main){if(process.argv.length!==2)throw Error('NO_ARGUMENTS');const r=await run();console.log(JSON.stringify(r));if(r.status==='blocked')process.exitCode=2;}
