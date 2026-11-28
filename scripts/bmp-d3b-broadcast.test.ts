import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createBroadcast } from './bmp-d3b-broadcast';
import { readBmpRecord } from '../src/bmp-storage';

// Unsigned, unfunded synthetic transaction. No signer or network in these tests.
const rawTx = '0100000001'+'12'.repeat(32)+'0000000000ffffffff01e803000000000000015100000000';
const sha = (b:Buffer) => createHash('sha256').update(b).digest();
const id = (s:string) => sha(sha(Buffer.from(s,'hex'))).reverse().toString('hex');
const txid = id(rawTx), base = 'https://api.whatsonchain.com/v1/bsv/main/tx';
const fake = (fn:(url:string, init:RequestInit)=>Promise<Response>) => fn as unknown as typeof fetch;
let root:string;
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'bmp-post-'));});
afterEach(()=>rmSync(root,{recursive:true,force:true}));
const journal = () => ({root,rawTx,txid});
test('exact POST after permanent intent; independent callers cannot post a replacement',async()=>{
  let calls=0;
  const transport=fake(async(url,init)=>{
    calls++;
    expect(readBmpRecord(root,'broadcast-'+'0'.repeat(64))).toEqual({txid,rawTx});
    expect([url,init.method,init.redirect,init.body]).toEqual([base+'/raw','POST','error',JSON.stringify({txhex:rawTx})]);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    return Response.json(txid);
  });
  const post=createBroadcast(transport,journal());
  const [a,b]=await Promise.allSettled([post(),createBroadcast(transport,journal())()]);
  expect(a).toEqual({status:'fulfilled',value:txid});expect(b.status).toBe('rejected');
  await expect(post()).rejects.toThrow();
  const changed=rawTx.slice(0,-2)+'01';
  await expect(createBroadcast(transport,{root,rawTx:changed,txid:id(changed)})()).rejects.toThrow();
  expect(calls).toBe(1);
});
test('invalid raw or txid never reaches transport',async()=>{
  let n=0;const f=fake(async()=>{n++;return Response.json(txid)});
  for(const bad of [{rawTx,txid:'0'.repeat(64)},{rawTx:rawTx+'\n',txid},{rawTx:'00'.repeat(65536),txid},{rawTx:'00',txid:id('00')}]){
    await expect(async()=>createBroadcast(f,{root,...bad})()).toThrow();
  }
  expect(n).toBe(0);
});
for(const mode of ['disconnect','redirect','wrong-id','large-stream','error-status','bad-json'])test(`ambiguous ${mode} leaves only byte-matched GET recovery`,async()=>{
  const calls:string[]=[];
  const f=fake(async(url,init)=>{
    calls.push(init.method!);
    if(init.method==='GET') {expect(url).toBe(base+'/'+txid+'/hex');expect(init.redirect).toBe('error');return new Response(calls.length===2?'00':rawTx);}
    switch(mode){case 'disconnect': throw Error('lost');case 'redirect':return Response.redirect('https://example.invalid');case 'large-stream':return new Response(' '.repeat(4096)+JSON.stringify(txid));case 'wrong-id':return Response.json('1'.repeat(64));case 'error-status':return new Response(txid,{status:503});default:return new Response('{');}
  });
  await expect(createBroadcast(f,journal())()).rejects.toThrow('AMBIGUOUS');
  const restart=createBroadcast(f,journal());await expect(restart()).rejects.toThrow();
  await expect(restart.recover()).rejects.toThrow();expect(await restart.recover()).toBe(txid);
  expect(calls).toEqual(['POST','GET','GET']);
});
test('a stalled response body hits the dispatch deadline; restart cannot POST',async()=>{
  let signal:AbortSignal|null|undefined;let n=0;
  const f=fake(async(_,init)=>{n++;signal=init.signal;return new Response(new ReadableStream({start(){}}));});
  await expect(createBroadcast(f,journal())()).rejects.toThrow('AMBIGUOUS');
  expect(signal?.aborted).toBe(true);
  await expect(createBroadcast(f,journal())()).rejects.toThrow();expect(n).toBe(1);
},10000);
test('separate processes contend for the same durable dispatch slot',async()=>{
  const source=`import {createBroadcast} from './scripts/bmp-d3b-broadcast';
    const j=JSON.parse(process.argv[1]);
    try { await createBroadcast(async()=>{console.log('POST');return Response.json(j.txid)},j)(); }
    catch(e){ if(e.code!=='EEXIST')throw e; }`;
  async function contender(){
    const p=Bun.spawn([process.execPath,'-e',source,JSON.stringify(journal())],{cwd:join(import.meta.dir,'..'),stdout:'pipe',stderr:'pipe'});
    const [out,err,status]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
    expect(err).toBe('');expect(status).toBe(0);return out.trim();
  }
  expect((await Promise.all([contender(),contender()])).sort()).toEqual(['','POST']);
});
test('recovery without a matching permanent intent never calls fetch',async()=>{
  let calls=0;const f=fake(async()=>{calls++;return new Response(rawTx)});
  await expect(createBroadcast(f,journal()).recover()).rejects.toThrow();expect(calls).toBe(0);
});
