import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {P2PKH,Transaction,UnlockingScript} from '@bsv/sdk';
import {mainnetReader,TREASURY} from './bmp-d3a-preflight';
import {createFunding} from './bmp-d3b-funding';
const requester='1L2F8wYxTRagCZLnsm2engg8ngGECSeuE5';
const sha=(b:Buffer)=>createHash('sha256').update(b).digest();
const rev=(hex:string)=>Buffer.from(hex,'hex').reverse().toString('hex');
function tx(from:string,outs:[string,number][]){const t=new Transaction();t.addInput({sourceTXID:from,sourceOutputIndex:0,unlockingScript:new UnlockingScript(),sequence:0xffffffff});for(const [addr,satoshis] of outs)t.addOutput({satoshis,lockingScript:new P2PKH().lock(addr)});return t;}
test('without a runner operator capability, funding is locked before IO',async()=>{
 const fund=createFunding(undefined as never,{get:async()=>{throw Error('unexpected network');}});
 await expect(fund('invalid',requester,()=>{})).rejects.toThrow('FUNDING_LOCKED');
});
test('only the exact requester listing is added to the D3A route set',async()=>{
 const seen:string[]=[];const get=mainnetReader([],async url=>{seen.push(url);return new Response('ok');},async()=>{},requester);
 expect(await get(`/address/${requester}/unspent/all`)).toBe('ok');
 await expect(get(`/address/${requester}A/unspent/all`)).rejects.toThrow('READ_ONLY_ROUTE');
 await expect(get(`/address/${requester}/unspent/all`,'POST')).rejects.toThrow('READ_ONLY_ROUTE');
 expect(seen).toHaveLength(1);
});
function fixture(mode='ok'){
 const root=mkdtempSync(join(tmpdir(),'d3b-fixture-')), value=mode==='ordinal'?1:mode==='dust'?1327:mode==='budget'?3000:2000,source=tx('ab'.repeat(32),[[TREASURY,value]]),sent=tx(source.id('hex'),[[requester,1100],[TREASURY,mode==='fee'?600:mode==='budget'?1400:674]]), id=sent.id('hex');
 const file=join(root,'spending-state.json'), state:{history:any[],pending:any}={history:[],pending:null};const save=()=>writeFileSync(file,JSON.stringify(state));save();writeFileSync(join(root,'address.txt'),TREASURY);writeFileSync(join(root,'SPENDING_INITIALIZED'),'treasury-spending-v1\n');if(mode==='missing')rmSync(file);if(mode==='kill')writeFileSync(join(root,'STOP_SPENDING'),'');
 const events:string[]=[],commands:string[][]=[],routes=new Map<string,string>();
 for(const [t,addr,height] of [[source,TREASURY,100],[sent,requester,101]] as const){const txid=t.id('hex'),hex='01000000'+'00'.repeat(32)+rev(txid)+'000000000000000000000000',hash=sha(sha(Buffer.from(hex,'hex'))).reverse().toString('hex');
 routes.set(`/address/${addr}/unspent/all`,JSON.stringify({address:addr,script:sha(Buffer.from(new P2PKH().lock(addr).toHex(),'hex')).reverse().toString('hex'),result:[{height,tx_hash:txid,tx_pos:0,value:t.outputs[0].satoshis,status:mode==='unconfirmed'&&t===sent?'unconfirmed':'confirmed',isSpentInMempoolTx:false}],error:''}));routes.set(`/tx/${txid}/hex`,t.toHex());routes.set(`/tx/${txid}/proof/tsc`,JSON.stringify([{index:0,txOrId:txid,target:mode==='proof'&&t===sent?'01'.repeat(32):hash,nodes:[]}]));routes.set(`/block/${height}/header`,JSON.stringify({height,hash,version:1,previousblockhash:'00'.repeat(32),merkleroot:txid,time:0,bits:'00000000',nonce:0,confirmations:110-height+1}));}
 routes.set('/chain/tips',JSON.stringify([{height:110,hash:'12'.repeat(32),branchlen:0,status:'active'}]));
 const op=async(argv:readonly string[])=>{commands.push([...argv]);if(argv[0]==='send'){expect(events).toContain('funding-intent');expect(argv.slice(0,-1)).toEqual(['send',requester,'1100','BMP-0005 D3B funding','--expect-plan']);expect(JSON.parse(readFileSync(argv.at(-1)!,'utf8'))).toEqual({schema:'normal-send-v1',to:requester,amount:'1100',inputs:[{txid:source.id('hex'),vout:'0',value:String(value)}],fee:'226',change:String(value-1326),maxFee:'226',totalBudget:'1326'});
 state.pending={kind:'send',to:requester,amount:1100,fee:226,raw:sent.toHex(),txid:id,phase:'submitted',stage:'send',responseAccepted:mode!=='ambiguous'};save();if(mode==='lost-ack')throw Error('OPERATOR_TIMEOUT');return {phase:'submitted',txid:id,reconcileRequired:true};}
 if(argv[1]==='status')return {policy:{address:TREASURY,network:'mainnet'},completed:[],pending:mode==='pending'?{phase:'signed'}:state.pending?{stage:state.pending.stage,phase:state.pending.phase,txid:state.pending.txid}:null};
 expect(argv).toEqual(['atomic-test','reconcile','--expect-txid',id]);if(mode==='unknown')throw Error('RAW_UNKNOWN');if(mode==='raced'){state.pending={...state.pending,txid:'ff'.repeat(32)};save();throw Error('RECONCILE_DRIFT');}state.history.push({...state.pending,phase:'confirmed'});if(mode!=='held')state.pending=null;save();return {stage:'send',phase:'confirmed',txid:id};};
 const fresh=()=>createFunding(op,{verifyGuard:(dir,addr)=>{expect([dir,addr]).toEqual([root,requester]);if(mode==='unauthorized')throw Error('AUTHORITY');return true;},requireBoundReconcile:()=>{if(mode==='unbound')throw Error('UNBOUND');return true;},treasuryRoot:root,get:async(p:string)=>{if(!routes.has(p))throw Error('bad route');return routes.get(p)!;},sleep:async()=>{}});
 return {run:()=>fresh()(root,requester,(s:string)=>{events.push(s);if(mode==='lost-intent'&&s==='funding-intent')throw Error('INTERRUPTED');}),root,events,commands,id};
}
test('one bound operator call, independently measured raw fee, confirmed BRC-74 source and released hold',async()=>{const f=fixture();try{const r=await f.run();expect(r).toMatchObject({txid:f.id,fundingFee:226,total:1326,source:{txid:f.id,vout:0,satoshis:1100},header:{height:101,confirmations:10},hold:false});expect(r.source.merklePathHex).toBeTruthy();await expect(f.run()).rejects.toThrow();expect(f.commands.filter(a=>a[0]==='send')).toHaveLength(1);}finally{rmSync(f.root,{recursive:true});}});
test('reconcile refuses a different pending txid under its lock',async()=>{const f=fixture('raced');try {await expect(f.run()).rejects.toThrow('RECONCILE_DRIFT');const state=JSON.parse(readFileSync(join(f.root,'spending-state.json'),'utf8'));expect(state.history).toHaveLength(0);expect(state.pending.txid).not.toBe(f.id);expect(f.events).not.toContain('funding-reconciled');}finally{rmSync(f.root,{recursive:true});}});
for(const [mode,sends,reconciles] of [['lost-intent',0,0],['lost-ack',1,0],['ordinal',0,0],['unbound',0,0],['unauthorized',0,0],['pending',0,0],['kill',0,0],['missing',0,0],['dust',0,0],['fee',1,0],['budget',1,0],['proof',1,0],['unconfirmed',1,0],['ambiguous',1,0],['unknown',1,1],['held',1,1]] as const)test(`stops on ${mode}, no second send`,async()=>{const f=fixture(mode);try{await expect(f.run()).rejects.toThrow(mode==='unknown'?'RAW_UNKNOWN':mode==='fee'?'FUNDING_FEE_DRIFT':mode==='budget'?'BUDGET':undefined);await expect(f.run()).rejects.toThrow();expect(f.commands.filter(a=>a[0]==='send')).toHaveLength(sends);expect(f.commands.filter(a=>a[1]==='reconcile')).toHaveLength(reconciles);}finally{rmSync(f.root,{recursive:true});}});
