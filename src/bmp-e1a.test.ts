import { expect, test, spyOn } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrivateKey } from '@bsv/sdk';
import { initVault } from './vault';
import * as vault from './vault';
import { tmpdir } from 'node:os';
import { bmpOperations, BMP_INPUT_MAX, parseBmpInput, runBmp } from './bmp-e1a';
import vectors from '../testdata/bmp-agent/positive.json';
const { cases, now } = vectors;
type ID = keyof typeof cases;
const raw = (id: ID) => cases[id].envelopeHex;
const history = (ids: ID[]) => ids.map(id => ({ envelopeHex: raw(id), receivedAt: now }));
function candidate(id: ID, ids: ID[]) {
  const bytes = Buffer.from(raw(id), 'hex');
  return { now, created: bytes.readUInt32BE(7), expires: bytes.readUInt32BE(11), payload: JSON.parse(bytes.subarray(85).toString()), history: history(ids) };
}
const recordKey = 'signed-' + 'a'.repeat(64);
const envKey = 'DOGFOOD_BMP_DISPOSABLE_DIR';
function isolated(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), '.bmp-e1a-test-')), old = process.env[envKey];
  try { process.env[envKey] = dir; fn(dir); }
  finally { if (old === undefined) delete process.env[envKey]; else process.env[envKey] = old; rmSync(dir, { recursive: true, force: true }); }
}
test('closed dispatch and strictly bounded JSON including duplicate decoded keys', () => {
  expect(bmpOperations).toEqual(['verify','status','recover','advertise','request','offer']);
  expect(parseBmpInput(' { "history": [] } ')).toEqual({ history: [] });
  for (const value of ['null', '[]', '{', '{"k":1,"\\u006b":2}', '{"x":1e999}', '{"x":-0}', '{"x":"\\ud800"}', '{"constructor":{}}', '{"x":'+'['.repeat(90)+'0'+']'.repeat(90)+'}', '{"x":"'+'é'.repeat(BMP_INPUT_MAX/2)+'"}'])
    expect(() => parseBmpInput(value)).toThrow(/^BMP_INPUT$/);
  for (const op of ['ACCEPT','accept','accept_ack','payment','deliver','broadcast','toString']) expect(() => runBmp(op, {})).toThrow(/^BMP_OPERATION$/);
});
test('verification needs no vault, authenticates supplied history and returns metadata only', () => isolated(() => {
  delete process.env[envKey]; const args = { now, envelopeHex: raw('offer') };
  expect(runBmp('verify', args)).toMatchObject({ action: 'OFFER', sha256: cases.offer.sha256, contextChecked: false });
  expect(runBmp('verify', { ...args, history: history(['provider-ad','request']) })).toMatchObject({contextChecked:true});
  for (const bad of [{...args,history:[]},{...args, now:0},{...args, vault:'sensitive'},{...args,envelopeHex:args.envelopeHex.toUpperCase()},{...args,history:[{...history(['request'])[0], extra:true}]}]) expect(() => runBmp('verify',bad)).toThrow();
  expect(runBmp('status',{now,history:[]})).toEqual({count:0,lastAction:null,lastSha256:null});
  expect(runBmp('status',{now:now+100000,history:history(['provider-ad','request','offer'])})).toEqual({count:3,lastAction:'OFFER',lastSha256:cases.offer.sha256});
  for(const ids of [['request'],['provider-ad','provider-ad']] as ID[][]) expect(()=>runBmp('status',{now,history:history(ids)})).toThrow(/^BMP_REJECTED$/);
  expect(()=>runBmp('status',{now,history:Array(65).fill(history(['provider-ad'])[0])})).toThrow(/^BMP_INPUT$/);
}));
test('disposable root rejects ambient vault, path traversal, missing dir and directory links', () => isolated(dir => {
  const old=process.env.DOGFOOD_WALLET_DIR;
  try {
    process.env.DOGFOOD_WALLET_DIR=dir;
    expect(()=>runBmp('recover',{recordKey})).toThrow(/^BMP_DISPOSABLE_VAULT$/);
    process.env.DOGFOOD_WALLET_DIR=join(dir,'wallet');
    expect(()=>runBmp('recover',{recordKey})).toThrow(/^BMP_DISPOSABLE_VAULT$/);
    process.env.DOGFOOD_WALLET_DIR=join(process.cwd(),'.unused-e1a');
    symlinkSync(dir,join(dir,'alias'),'junction');
    process.env.DOGFOOD_WALLET_DIR=join(dir,'alias');
    expect(()=>runBmp('recover',{recordKey})).toThrow(/^BMP_DISPOSABLE_VAULT$/);
    process.env.DOGFOOD_WALLET_DIR=join(process.cwd(),'.unused-e1a');
    for (const root of ['relative',dir+'/a/../',join(dir,'alias'),join(dir,'absent')]) {
      process.env[envKey]=root; expect(()=>runBmp('recover',{recordKey})).toThrow(/^BMP_DISPOSABLE_VAULT$/);
    }
  } finally { if(old===undefined) delete process.env.DOGFOOD_WALLET_DIR; else process.env.DOGFOOD_WALLET_DIR=old; }
}));
test('history receipt cannot come after evaluation or contradict its local order', () => {
  const rows=history(['provider-ad','request']), args={now,envelopeHex:raw('offer')};
  for(const offsets of [[0,1],[0,-1]]) expect(()=>runBmp('verify',{...args,history:rows.map((r,i)=>({...r,receivedAt:now+offsets[i]!}))})).toThrow(/^BMP_INPUT$/);
});
test('missing disposable configuration, uninitialized and corrupt vaults cannot sign',()=>isolated(dir=>{
  const args=candidate('requester-ad',[]);
  delete process.env[envKey]; expect(()=>runBmp('advertise',args)).toThrow(/^BMP_DISPOSABLE_VAULT$/);
  process.env[envKey]=dir; expect(()=>runBmp('advertise',args)).toThrow(/^BMP_REJECTED$/);
  const pick=spyOn(PrivateKey,'fromRandom').mockImplementation(()=>new PrivateKey(1));
  try {initVault(dir);} finally {pick.mockRestore();}
  writeFileSync(join(dir,'wrap.key'),'untrusted-private-sentinel');
  expect(()=>runBmp('advertise',args)).toThrow(/^BMP_REJECTED$/);
  writeFileSync(join(dir,'STOP_SPENDING'),'');
  expect(()=>runBmp('advertise',args)).toThrow(/^STOP_SPENDING$/);
}));
test('direct input refuses accessors without invoking them', () => {
  let invoked=false; expect(()=>runBmp('status', {get root(){invoked=true;return 'bad'}})).toThrow(/^BMP_INPUT$/); expect(invoked).toBe(false);
});
test('recovery names one bounded regular BMP record; no contents or hold data escape', () => isolated(dir => {
  mkdirSync(join(dir,'bmp')); const path=join(dir,'bmp',recordKey+'.json');
  writeFileSync(join(dir,'payment.lock'),'sentinel');
  expect(runBmp('recover',{recordKey})).toEqual({recordType:'signed',status:'absent',readOnly:true});
  writeFileSync(path,JSON.stringify({rawTx:'private sentinel'})); const before=readdirSync(dir);
  expect(runBmp('recover',{recordKey})).toEqual({recordType:'signed',status:'present',readOnly:true});
  expect(readdirSync(dir)).toEqual(before); expect(readFileSync(path,'utf8')).toContain('sentinel');
  for(const value of ['../'+recordKey,recordKey+'\n','unknown-'+ 'a'.repeat(64),'signed-X']) expect(()=>runBmp('recover',{recordKey:value})).toThrow(/^BMP_INPUT$/);
  linkSync(path,join(dir,'other')); expect(()=>runBmp('recover',{recordKey})).toThrow(/^BMP_REJECTED$/);
  rmSync(join(dir,'other')); for(const bad of ['null','[]','oops',' '.repeat(524289)]) {
    writeFileSync(path,bad); expect(()=>runBmp('recover',{recordKey})).toThrow(/^BMP_REJECTED$/);
  }
}));
test('signing refusal precedes key load for a hold, kill or linked key',()=>isolated(dir=>{
  initVault(dir); const args=candidate('requester-ad',[]); const load=spyOn(vault,'loadVault');
  try {
    for(const marker of ['payment.lock','payment.pending.json','payment.bridge-parked.json','STOP_SPENDING']) {
      writeFileSync(join(dir,marker),'poison'); expect(()=>runBmp('advertise',args)).toThrow(); rmSync(join(dir,marker));
    }
    linkSync(join(dir,'wif.enc'),join(dir,'alias')); expect(()=>runBmp('advertise',args)).toThrow(/^BMP_DISPOSABLE_VAULT$/);
    rmSync(join(dir,'alias')); rmSync(join(dir,'.init','wif.enc')); linkSync(join(dir,'wif.enc'),join(dir,'untrusted'));
    writeFileSync(join(dir,'.init','wif.enc'),'wrong inode'); expect(()=>runBmp('advertise',args)).toThrow(/^BMP_DISPOSABLE_VAULT$/);
    expect(load).not.toHaveBeenCalled();
  } finally {load.mockRestore();}
}));
for(const [op,id,key,ids] of [['advertise','requester-ad',1,[]],['request','request',1,['provider-ad']],['offer','offer',2,['provider-ad','request']]] as const)
  test(`offline ${op} reproduces published bytes and respects STOP_SPENDING`,()=>isolated(dir=>{
    const pick=spyOn(PrivateKey,'fromRandom').mockImplementation(()=>new PrivateKey(key)); try {initVault(dir);} finally {pick.mockRestore();}
    const args=candidate(id,[...ids]); expect(runBmp(op,args)).toMatchObject({ envelopeHex:raw(id), sha256:cases[id].sha256 });
    expect(()=>runBmp(op,{...args, action:'PAYMENT'})).toThrow(/^BMP_INPUT$/);
    writeFileSync(join(dir,'STOP_SPENDING'),''); expect(()=>runBmp(op,args)).toThrow(/^STOP_SPENDING$/);
  }));
