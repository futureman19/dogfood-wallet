import { test, expect } from 'bun:test';
import { plan, broadcast, mainnetReader, checkTreasuryStop, TREASURY, reservations } from './bmp-d3a-preflight';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
test('reserved treasury pools and pending receipts cannot become funding',()=>{const txid='ab'.repeat(32), s={policy:{address:TREASURY,network:'mainnet'},completed:[{stage:'bootstrap',txid}],pending:null};expect(reservations(s)(txid,2)).toBe(true);expect(reservations(s)(txid,7)).toBe(false);expect(()=>reservations({...s,pending:{phase:'submitted'}})).toThrow('TREASURY_PENDING');});
test('one fixed transfer; no excess fees or dust change',()=>{
 expect(plan(10000)).toMatchObject({payment:1000,paymentFee:100,fundingAmount:1100,fundingFee:226,total:1326,payments:1});
 expect(plan(1326).total).toBe(1326); expect(()=>plan(1325)).toThrow(); expect(()=>plan(1327)).toThrow();
 expect(()=>plan(5000,401)).toThrow('BUDGET'); expect(()=>plan(5000,NaN)).toThrow();
});
test('killfile blocks until owner intervention; no mutation',()=>{const root=mkdtempSync(join(tmpdir(),'stop-test-'));try{checkTreasuryStop(root);writeFileSync(join(root,'STOP_SPENDING'),'');expect(()=>checkTreasuryStop(root)).toThrow('STOP_SPENDING');expect(()=>checkTreasuryStop(root)).toThrow();}finally{rmSync(root,{recursive:true});}});
test('broadcast is unreachable for every argument',()=>{for(const opts of [undefined,true,{broadcast:true},{recover:true}])expect(()=>Reflect.apply(broadcast,null,[opts])).toThrow('BROADCAST_LOCKED');});
test('invalid routes and verbs cannot hit transport',async()=>{let calls=0;const get=mainnetReader([],async()=>{calls++;return new Response('ok')},async()=>{});for(const path of ['/tx/raw','https://other.test/chain/tips','/chain/tips?token=x','/chain/tips\n','/chain/../chain/tips','//other.test','/address/'+TREASURY+'/unspent/all#x'])await expect(get(path)).rejects.toThrow();for(const m of ['POST','PUT','DELETE'])await expect(get('/chain/tips',m)).rejects.toThrow();expect(calls).toBe(0);});
test('bounded 429 retries; respects Retry-After and never forwards credentials or body',async()=>{const waits:number[]=[];let n=0;const get=mainnetReader([],async(url,opts)=>{expect(url).toBe('https://api.whatsonchain.com/v1/bsv/main/chain/tips');expect(opts).toMatchObject({redirect:'error',credentials:'omit',method:'GET'});expect(opts.body).toBeUndefined();expect(opts.headers).toBeUndefined();return ++n<3?new Response(null,{status:429,headers:{'Retry-After':'8'}}):new Response('ok');},async ms=>{waits.push(ms)});expect(await get('/chain/tips')).toBe('ok');expect(waits).toContain(8000);expect(n).toBe(3);});
test('persistent 429 stops; excessive retry-after does not trigger early retry',async()=>{for(const [delay,attempts] of [['0',3],['10000',1]] as const){let n=0;const get=mainnetReader([],async()=>{n++;return new Response(null,{status:429,headers:{'Retry-After':delay}})},async()=>{});await expect(get('/chain/tips')).rejects.toThrow();expect(n).toBe(attempts);}});
