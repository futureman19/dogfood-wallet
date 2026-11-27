import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { P2PKH } from '@bsv/sdk';
import { readEvidence } from './bmp-d3a-evidence';
import { parseParentPath } from '../src/bmp-payment-tx-wire';

// Synthetic, unsigned legacy parent. Independent byte-level txid, tree and header oracle.
const address = '1L2F8wYxTRagCZLnsm2engg8ngGECSeuE5';
const lock = new P2PKH().lock(address).toHex();
const sha = (b: Buffer) => createHash('sha256').update(b).digest();
const rev = (h: string) => Buffer.from(h, 'hex').reverse().toString('hex');
const id = (h: string) => sha(sha(Buffer.from(h, 'hex'))).reverse().toString('hex');
function output(value: number, script: string) {
  const b = Buffer.alloc(9); b.writeBigUInt64LE(BigInt(value)); b[8] = script.length / 2;
  return b.toString('hex') + script;
}
function fixture(value = 16000) {
  const raw = '0100000001' + 'ac'.repeat(32) + '0100000000ffffffff04' + output(800,lock) + output(value,lock) +
    output(55000,'0063036f726468' + lock) + output(65500, '76a914'+'03'.repeat(20)+'88ac') + '00000000';
  const txid = id(raw), height = 861925;
  // Last of three leaves: duplicate the rightmost leaf, then use the left subtree.
  const left = 'ab'.repeat(32), root = id(rev(left) + rev(id(rev(txid) + rev(txid))));
  const headerHex = '00000020'+'22'.repeat(32)+rev(root)+'d2021867ed841518f0235601';
  const hash = id(headerHex), header = {height, hash, version:0x20000000, previousblockhash:'22'.repeat(32), merkleroot:root,
    time:0x671802d2, bits:'181584ed', nonce:0x015623f0, confirmations:3};
  const tip = {height:height+2,hash:'04'.repeat(32),status:'active',branchlen:0};
  const row = (tx_pos:number,value:number) => ({height,tx_pos,tx_hash:txid,value,status:'confirmed',isSpentInMempoolTx:false});
  const list = {address,script:'b3005d46af31c4b5675b73c17579b7bd366dfe10635b7b43ac111aea5226efb6',error:'',result:[
    row(0,800), row(1,value),row(2,55000),row(3,65500),{...row(0,89000),height:0,status:'unconfirmed',tx_hash:'de'.repeat(32)},
    {...row(0,73000),isSpentInMempoolTx:true,tx_hash:'ad'.repeat(32)}]};
  const proof = {index:2,txOrId:txid,target:hash,nodes:['*',left]};
  const routes:Record<string,unknown> = { [`/address/${address}/unspent/all`]:list,[`/tx/${txid}/hex`]:raw,
    [`/tx/${txid}/proof/tsc`]:[proof],[`/block/${height}/header`]:header,'/chain/tips':[tip]};
  const calls:string[]=[];
  const get = async (p:string) => { calls.push(p); if (!(p in routes)) throw Error('unexpected route '+p);
    return typeof routes[p]==='string' ? routes[p] as string : JSON.stringify(routes[p]); };
  return {get,calls,routes,list,header,proof,tip,height,hash,txid,raw,root,headerHex};
}
test('selects the largest original confirmed plain owned output and emits independently checkable D2/C4 evidence',async()=>{
  const f=fixture(), e=await readEvidence(f.get,address);
  expect(e.source).toMatchObject({txid:f.txid,vout:1,rawTx:f.raw,satoshis:16000});
  const path=parseParentPath(e.source.merklePathHex);
  expect(path.computeRoot(f.txid)).toBe(f.root); expect(path.blockHeight).toBe(f.height);
  expect(e.header).toMatchObject({height:f.height,hash:f.hash,merkleRoot:f.root,headerHex:f.headerHex});
  expect(e.tip).toMatchObject({height:f.tip.height,hash:f.tip.hash});
  expect(f.calls.filter(p=>p.endsWith('/hex'))).toHaveLength(1);
});
test('inclusive 546 floor; refuses 545 and no qualifying sources', async()=>{
  for(const value of [546,545]) {const f=fixture(value);f.list.result=[f.list.result[1]];
    if(value===546) expect((await readEvidence(f.get,address)).source.satoshis).toBe(546);
    else await expect(readEvidence(f.get,address)).rejects.toThrow(/source/);}
});
type Fixture=ReturnType<typeof fixture>;
test('unconfirmed or reserved-only listing never fetches a parent',async()=>{const f=fixture();f.list.result=[f.list.result[4]];await expect(readEvidence(f.get,address)).rejects.toThrow('no eligible confirmed source');const g=fixture();await expect(readEvidence(g.get,address,()=>true)).rejects.toThrow('no eligible confirmed source');expect(g.calls.length).toBe(1);});
const bad: [string,(f:Fixture)=>void,RegExp][]=[
  ['trailing or malformed raw bytes',f=>f.routes[`/tx/${f.txid}/hex`]=f.raw+'ff',/encoding/],
  ['incomplete listing',f=>Object.assign(f.list,{nextPageToken:'abc'}),/listing/],
  ['duplicate outpoint',f=>f.list.result.push(f.list.result[0]),/listing/],
  ['wrong raw hash',f=>f.routes[`/tx/${f.txid}/hex`]=f.raw.slice(0,-2)+'01',/txid/],
  ['invented amount',f=>f.list.result[1].value++,/amount/],
  ['proof txid',f=>f.proof.txOrId=f.tip.hash,/proof/],
  ['wrong proof target',f=>f.proof.target=f.tip.hash,/target/],
  ['header at wrong height',f=>f.header.height++,/header/],
  ['fabricated header hash',f=>f.header.nonce++,/header/],
  ['wrong computed root',f=>f.proof.nodes[1]=f.tip.hash,/root/],
  ['noncanonical index',f=>f.proof.index=6,/proof/],
  ['left duplicate',f=>f.proof.index=3,/proof/],
  ['tip behind block',f=>f.tip.height=f.height-1,/tip/],
  ['different hash at same height',f=>f.tip.height=f.height,/tip/],
];
for(const [label,mutate,error] of bad) test('rejects '+label,async()=>{const f=fixture();mutate(f);
  await expect(readEvidence(f.get,address)).rejects.toThrow(error);});
test('rejects non-mainnet or route-shaped address before GET',async()=>{const f=fixture();
  for(const a of ['mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn','../chain/tips']) await expect(readEvidence(f.get,a)).rejects.toThrow(/address/i);
  expect(f.calls).toEqual([]);});
