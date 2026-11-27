// WoC API contracts: https://docs.whatsonchain.com/{un-spent-transaction-outputs,transaction,block,chain-info}.
// All paths are relative to /v1/bsv/main. Transport, timeouts and response streaming caps belong to the caller.
import { createHash } from 'node:crypto';
import { MerklePath } from '@bsv/sdk';
import { p2pkhScriptHex } from '../src/osp-address';
import { MAX_MONEY, bindsParent, need, parseBmpRaw, parseParentPath } from '../src/bmp-payment-tx-wire';

type Get = (path: string) => Promise<string>;
const uint = (v: unknown, max = 0xffffffff): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= 0 && v <= max;
const hash = (v: unknown): v is string => typeof v === 'string' && v.length === 64 && !/[^0-9a-f]/.test(v);
const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha = (b: Buffer) => createHash('sha256').update(b).digest();
const hashId = (b: Buffer) => sha(sha(b)).reverse().toString('hex');
const wire = (h: string) => Buffer.from(h, 'hex').reverse();
const word = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
async function json(get: Get, path: string): Promise<unknown> {
  const text = await get(path);
  need(typeof text === 'string' && text.length <= 1024 * 1024, 'response size');
  return JSON.parse(text);
}
function candidates(list: unknown, address: string, lock: string) {
  // No partial-page selection: the unseen page could contain a larger eligible coin.
  need(obj(list) && list.address === address && list.script === sha(Buffer.from(lock,'hex')).reverse().toString('hex') &&
    list.error === '' && !list.nextPageToken && Array.isArray(list.result) && list.result.length < 1000, 'listing');
  const seen = new Set<string>(), rows: {txid:string; vout:number; satoshis:number; height:number}[] = [];
  for (const row of list.result) {
    need(obj(row) && hash(row.tx_hash) && uint(row.tx_pos) && uint(row.value,MAX_MONEY), 'listing row');
    const point = `${row.tx_hash}:${row.tx_pos}`;
    need(!seen.has(point),'duplicate listing'); seen.add(point);
    if (row.status === 'unconfirmed') continue;
    need(row.status === 'confirmed' && uint(row.height) && row.height > 0 && typeof row.isSpentInMempoolTx === 'boolean', 'listing status');
    if (!row.isSpentInMempoolTx && row.value >= 546) rows.push({txid:row.tx_hash,vout:row.tx_pos,satoshis:row.value,height:row.height});
  }
  return rows.sort((a,b)=> b.satoshis-a.satoshis || a.txid.localeCompare(b.txid) || a.vout-b.vout);
}
function checkedHeader(h:unknown,height:number) {
  need(obj(h) && h.height === height && hash(h.hash) && hash(h.merkleroot) && hash(h.previousblockhash) &&
    uint(h.version) && uint(h.time) && uint(h.nonce) && typeof h.bits === 'string' && h.bits.length === 8 && !/[^0-9a-f]/.test(h.bits) &&
    uint(h.confirmations) && h.confirmations > 0,'block header');
  const bytes=Buffer.concat([word(h.version),wire(h.previousblockhash),wire(h.merkleroot),word(h.time),wire(h.bits),word(h.nonce)]);
  need(hashId(bytes)===h.hash,'block header hash');
  return {height,hash:h.hash,merkleRoot:h.merkleroot,headerHex:bytes.toString('hex'),confirmations:h.confirmations};
}
function checkedPath(data: unknown, txid: string, header: ReturnType<typeof checkedHeader>) {
  need(Array.isArray(data) && data.length === 1 && obj(data[0]), 'proof');
  const p=data[0] as Record<string,unknown>;
  need(p.txOrId===txid && uint(p.index) && Array.isArray(p.nodes) && p.nodes.length<=32 && p.index<2**p.nodes.length, 'proof');
  need(p.target===header.hash && (p.targetType===undefined || p.targetType==='hash'), 'proof target');
  const levels: MerklePath['path'] = []; let offset=p.index, current=txid;
  const leaf={offset,hash:txid,txid:true};
  for (const sibling of p.nodes) {
    const right = offset % 2 === 1, neighbor = offset + (right ? -1 : 1);
    need((sibling==='*' && !right) || (hash(sibling) && sibling!==current),'proof sibling');
    const level: MerklePath['path'][number] = [sibling==='*' ? {offset:neighbor,duplicate:true} : {offset:neighbor,hash:sibling}];
    if (!levels.length) level.push(leaf);
    levels.push(level.sort((a,b)=>a.offset-b.offset));
    const other=sibling==='*' ? current : sibling;
    current=hashId(Buffer.concat((right?[other,current]:[current,other]).map(wire)));
    offset=Math.floor(offset/2);
  }
  if (!levels.length) levels.push([leaf]);
  const hex=new MerklePath(header.height,levels).toHex(), path=parseParentPath(hex);
  need(path.blockHeight===header.height && bindsParent(path,txid),'proof binding');
  need(current===header.merkleRoot && path.computeRoot(txid)===current,'proof root');
  return hex;
}
/** Provider-anchored inclusion evidence, not a locally verified chain of work or a reservation. */
export async function readEvidence(get: Get, address: string, reserved: (txid:string,vout:number)=>boolean = ()=>false) {
  need(typeof address === 'string' && address.length <= 35,'address');
  const lock=p2pkhScriptHex(address);
  const rows=candidates(await json(get,`/address/${address}/unspent/all`),address,lock);
  const parents=new Map<string,{rawTx:string; tx:ReturnType<typeof parseBmpRaw>}>();
  for (const {txid,vout,satoshis,height} of rows) {
    if (reserved(txid,vout)) continue;
    let parent=parents.get(txid);
    if (!parent) {
      const rawTx=await get(`/tx/${txid}/hex`), tx=parseBmpRaw(rawTx);
      need(hashId(Buffer.from(rawTx,'hex'))===txid && tx.id('hex')===txid,'raw txid');
      parent={rawTx,tx}; parents.set(txid,parent);
    }
    const output=parent.tx.outputs[vout];
    need(output && output.satoshis===satoshis,'source amount/vout');
    if (output.lockingScript.toHex()!==lock) continue; // No wrappers or stripped ordinal scripts.
    const proof=await json(get,`/tx/${txid}/proof/tsc`);
    const header=checkedHeader(await json(get,`/block/${height}/header`),height);
    const merklePathHex=checkedPath(proof,txid,header);
    const tips=await json(get,'/chain/tips');
    need(Array.isArray(tips),'tip');
    const active=tips.filter(t=>obj(t) && t.status==='active');
    need(active.length===1,'active tip');
    const tip=active[0] as Record<string,unknown>;
    need(tip.branchlen===0 && uint(tip.height) && hash(tip.hash) && tip.height-height+1===header.confirmations &&
      (tip.height!==height || tip.hash===header.hash),'inconsistent tip');
    return { source:{rawTx:parent.rawTx,txid,vout,satoshis,merklePathHex}, header, tip:{height:tip.height,hash:tip.hash} };
  }
  throw new Error('no eligible confirmed source');
}
