import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { readFileSync } from 'node:fs';
const positive: { now:number; cases: Record<string,{action:string;envelopeHex:string}>; publishedTestPrivateKeys:string[] } = JSON.parse(readFileSync(new URL('../testdata/bmp-agent/positive.json', import.meta.url),'utf8'));
import { validateContext } from './bmp-agent-context';

type Entry = { action: string; payload: any; envelope: Buffer };
const now = positive.now;
const rows = Object.fromEntries(Object.entries(positive.cases).map(([key, v]) => {
  const envelope = Buffer.from(v.envelopeHex, 'hex');
  return [key, { action: v.action, payload: JSON.parse(envelope.subarray(85).toString()), envelope }];
})) as Record<string, Entry>;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const digest = (e: Entry) => hash(e.envelope).toString('hex');
const base = ['requester-ad','provider-ad','request','offer','accept','ack','payment','deliver'].map(k => rows[k]!);
const until = (key: string) => base.slice(0, base.indexOf(rows[key]!));
function sign(source: Entry, change: (p: any) => void, created?: number, expires?: number): Entry {
  const payload = structuredClone(source.payload); change(payload);
  const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
  const data = Buffer.from(JSON.stringify(sort(payload)));
  const header = Buffer.from(source.envelope.subarray(0,21));
  hash(Buffer.concat([Buffer.from('BMP-AGENT/1'),Buffer.from(payload.to.pubkey,'hex')])).copy(header,1,0,4);
  Buffer.from(payload.messageId,'hex').copy(header,15,0,4); header.writeUInt16BE(data.length,19);
  if (created !== undefined) header.writeUInt32BE(created,7);
  if (expires !== undefined) header.writeUInt32BE(expires,11);
  const key = positive.publishedTestPrivateKeys.find(k => Buffer.from(secp256k1.getPublicKey(k)).toString('hex') === payload.from.pubkey)!;
  const msg = hash(Buffer.concat([header,data]));
  const sig = secp256k1.sign(msg,key).toCompactRawBytes();
  expect(secp256k1.verify(sig,msg,payload.from.pubkey)).toBe(true);
  return {action:source.action,payload,envelope:Buffer.concat([header,sig,data])};
}
const check = (e: Entry, h: Entry[] | null, clock = now) => validateContext(e.payload,e.action,h,clock,e.envelope.readUInt32BE(11));
const swap = (p: any) => { [p.from,p.to] = [p.to,p.from]; };
for (const target of ['deliver','receipt']) {
  const e = rows[target]!;
  const ctx = target === 'deliver' ? until('deliver') : base;
  test(`${target} valid signed transcript`, () => expect(() => check(e,ctx)).not.toThrow());
  for (const [label,key,change,code] of [
    ['wrong payment thread','payment',(p:any)=>{p.threadId='aa'.repeat(16);},'thread'],
    ['reversed payment','payment',swap,'role'],
    ['wrong payment offer','payment',(p:any)=>{p.body.offerHash='bb'.repeat(32);},'pair'],
    ['wrong amount','payment',(p:any)=>{p.body.amountSats++;},'amount'],
    ['wrong ACK recipient','ack',(p:any)=>{p.to.agentPin='cc'.repeat(32)+'.0';},'party'],
    ['wrong ACCEPT binding','ack',(p:any)=>{p.body.acceptHash='dd'.repeat(32);},'pair'],
  ] as const) test(`${target}: ${label}`, () => {
    const h = ctx.map(x => x === rows[key] ? sign(x,change) : x);
    expect(() => check(e,h)).toThrow(new Error(code));
  });
  for (const key of ['ack','accept','payment']) test(`${target} requires ${key}`, () => {
    expect(() => check(e,ctx.filter(x=>x!==rows[key]))).toThrow(new Error('context-required'));
  });
}
test('REQUEST selects exact provider ad at receiver time, inclusive bounds', () => {
  const ad = rows['provider-ad']!, request = rows.request!;
  for (const [created,expires,ok] of [[now+300,now+600,true],[now+301,now+600,false],[now-5,now,true],[now-5,now-1,false]] as const) {
    const selected = sign(ad,()=>{},created,expires);
    const req = sign(request,p=>{p.body.providerAdvertisementHash=digest(selected);});
    if (ok) expect(() => check(req,[selected])).not.toThrow();
    else expect(() => check(req,[selected])).toThrow(new Error('freshness'));
    expect(() => check(req,[ad])).toThrow(new Error('reference'));
  }
});
test('cross-principal messageId collision never replaces originating request or its expiration cap', () => {
  const request=rows.request!, deliver=rows.deliver!;
  const ad=sign(rows['provider-ad']!,p=>{p.messageId=p.threadId=request.payload.messageId;});
  const cap=request.payload.body.deliverBy+86400;
  for(const h of [[ad,...until('deliver')],[...until('deliver'),ad]]) {
    expect(()=>check(sign(deliver,()=>{},cap-86400,cap),h,cap-86400)).not.toThrow();
    expect(()=>check(sign(deliver,()=>{},cap-86399,cap+1),h,cap-86399)).toThrow(new Error('task-window'));
    expect(()=>check(deliver,[...h,deliver])).toThrow(new Error('replay'));
  }
});
test('all published actions bind successfully to the preceding transcript',()=>{
  const h:Entry[]=[];
  for(const e of Object.values(rows)) { expect(()=>check(e,h)).not.toThrow(); h.push(e); }
});
test('a distinct second ACCEPT or ACK cannot select the same thread twice',()=>{
  for(const key of ['accept','ack']) {
    const e=rows[key]!; const next=sign(e,p=>{p.messageId='ee'.repeat(16);});
    expect(()=>check(next,[...until(key),e])).toThrow(new Error('conflict'));
  }
});
test('distinct signed payment notices cannot share an offer or outpoint',()=>{
  const payment=rows.payment!;
  for (const change of [(p:any)=>{p.body.vout++;},(p:any)=>{},(p:any)=>{p.body.offerHash='aa'.repeat(32); }]) {
    const existing=sign(payment,p=>{p.messageId='ee'.repeat(16);change(p);});
    expect(()=>check(payment,[...until('payment'),existing])).toThrow(new Error('conflict'));
  }
});
test('identity proof has exactly one proof for sender; payment proof can carry sender evidence',()=>{
  for (const h of [null,base]) {
    const evidence=(p:any)=>{p.from.identityEvidence='AQ==';};
    expect(()=>check(sign(rows['proof-identity']!,evidence),h)).toThrow(new Error('duplicate-proof'));
    expect(()=>check(sign(rows['proof-payment']!,evidence),h)).not.toThrow();
  }
});
