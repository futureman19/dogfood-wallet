import { expect, test, spyOn } from 'bun:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ECDSA, PrivateKey } from '@bsv/sdk';
import { verifyBmpAgent, signBmpAgent } from './bmp-agent';
import { signWire, decodeWire } from './bmp-agent-wire';
import { initVault } from './vault';
const data=(name:string)=>JSON.parse(readFileSync(new URL(`../testdata/bmp-agent/${name}.json`,import.meta.url),'utf8'));
const {cases,now}=data('positive');
const bytes=(id:string)=>Buffer.from(cases[id].envelopeHex,'hex');
const names=Object.keys(cases);
const history=(id:string)=>names.slice(0,names.indexOf(id)).map(n=>({envelope:bytes(n),receivedAt:now}));
for(const id of names) test(`C1 round-trip with history: ${id}`,()=>{
  const raw=bytes(id), w=verifyBmpAgent(raw,now,history(id));
  expect(createHash('sha256').update(raw).digest('hex')).toBe(cases[id].sha256);
  const k=new PrivateKey(w.payload.from.address===decodeWire(bytes('requester-ad')).payload.from.address?1:2);
  expect(Buffer.from(signWire(w,w.action,k))).toEqual(raw);
});
for(const c of data('negative')) test(`C1 rejection: ${c.name}`,()=>{
  const raw=bytes(c.source), mutated=c.appendZeroes ? Buffer.concat([raw,Buffer.alloc(c.appendZeroes)]) : Buffer.concat([raw.subarray(0,c.offset),Buffer.from(c.insertHex,'hex'),raw.subarray(c.offset+c.remove)]);
  expect(()=>verifyBmpAgent(mutated,c.now,c.context?history(c.source):null)).toThrow(new RegExp(`^${c.code}$`));
});
test('D2 gates, schema, absent agreement and STOP_SPENDING precede any key access',()=>{
 const root=mkdtempSync(join(tmpdir(),'bmp-d1-')); try {
 for(const id of ['accept','ack','payment']) {const w=decodeWire(bytes(id)); expect(()=>signBmpAgent(root,w.action,w,now,[])).toThrow(/^BMP_ACTION_GATED$/);}
 const w=decodeWire(bytes('offer')); expect(()=>signBmpAgent(root,w.action,w,now,[])).toThrow(/^context-required$/);
 const ad=decodeWire(bytes('requester-ad')); ad.payload.body.endpoint='http://bad';expect(()=>signBmpAgent(root,ad.action,ad,now,[])).toThrow(/^invalid$/);
 writeFileSync(join(root,'STOP_SPENDING'),''); const valid=decodeWire(bytes('requester-ad'));expect(()=>signBmpAgent(root,valid.action,valid,now,[])).toThrow(/^STOP_SPENDING$/);
 expect(verifyBmpAgent(bytes('requester-ad'),now,[]).action).toBe('ADVERTISE');
 } finally {rmSync(root,{force:true,recursive:true});}
});
test('disposable published-key vault signs only the matching principal',()=>{
 const root=mkdtempSync(join(tmpdir(),'bmp-d1-')), pick=spyOn(PrivateKey,'fromRandom').mockImplementation(()=>new PrivateKey(1));
 try {initVault(root);pick.mockRestore(); const ad=decodeWire(bytes('requester-ad'));expect(Buffer.from(signBmpAgent(root,ad.action,ad,now,[]))).toEqual(bytes('requester-ad'));
 const other=decodeWire(bytes('provider-ad'));expect(()=>signBmpAgent(root,other.action,other,now,[])).toThrow(/^signer$/);
 const original=PrivateKey.fromWif.bind(PrivateKey);
 const load=spyOn(PrivateKey,'fromWif').mockImplementation((...args)=>{writeFileSync(join(root,'STOP_SPENDING'),''); return original(...args);});
 const sign=spyOn(ECDSA,'sign'); try {expect(()=>signBmpAgent(root,ad.action,ad,now,[])).toThrow(/^STOP_SPENDING$/);expect(sign).not.toHaveBeenCalled();} finally {load.mockRestore();sign.mockRestore();}
 } finally {pick.mockRestore();rmSync(root,{force:true,recursive:true});}
});
