import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { signBmpAgent, verifyBmpAgent } from './bmp-agent';
import { assertBmpRoot } from './bmp-storage';
import { checkedInput, requireInput } from './bmp-e1a-input';
export { BMP_INPUT_MAX, parseBmpInput } from './bmp-e1a-input';

export const bmpOperations = ['verify','status','recover','advertise','request','offer'] as const;
Object.freeze(bmpOperations);
function shape(o:any, required:string[], optional:string[] = []) {
  requireInput(o!==null && typeof o==='object' && !Array.isArray(o) && required.every(k=>Object.hasOwn(o,k)) && Object.keys(o).every(k=>required.includes(k)||optional.includes(k)));
}
function seconds(v: unknown): number { requireInput(typeof v==='number' && Number.isSafeInteger(v) && v>=0 && v<=0xffffffff); return v; }
function envelope(v: unknown): Buffer {
  requireInput(typeof v==='string' && v.length>=170 && v.length<=2*(65535+85) && v.length%2===0 && !/[^0-9a-f]/.test(v)); return Buffer.from(v,'hex');
}
function history(v: unknown, now: number) {
  requireInput(Array.isArray(v) && v.length<=64);
  let last=0;
  return v.map(row=>{
    shape(row,['envelopeHex','receivedAt']); const at=seconds(row.receivedAt);
    requireInput(at>=last && at<=now); last=at;
    return {envelope:envelope(row.envelopeHex),receivedAt:at};
  });
}
function inside(root:string, child:string) { const r=relative(root,child); return r==='' || (r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r)); }
// Normalize exclusions even when their last components do not exist. A configured
// ambient vault may itself be reached through a junction or symlinked parent.
function exclusion(path:string):string {
  try {return realpathSync.native(path);} catch(e) {
    if ((e as NodeJS.ErrnoException).code!=='ENOENT' || dirname(path)===path) throw e;
    return join(exclusion(dirname(path)),basename(path));
  }
}
function disposable(signing=false): string {
  try {
    const raw=process.env.DOGFOOD_BMP_DISPOSABLE_DIR;
    if(!raw || !isAbsolute(raw) || /^[\\/]{2}/.test(raw) || raw.split(/[\\/]/).includes('..') || (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(raw))) throw 0;
    const ambient=process.env.DOGFOOD_WALLET_DIR?.trim();
    if(ambient && /^[\\/]{2}/.test(ambient)) throw 0;
    const root=resolve(raw), avoid=[join(homedir(),'.dogfood-wallet'),ambient].filter((s):s is string=>!!s);
    const unsafe=(p:string)=>dirname(p)===p || avoid.some(a=>inside(resolve(a),p)||inside(p,resolve(a)));
    if(unsafe(root)) throw 0;
    for(let p=root;;p=dirname(p)) { if (!lstatSync(p).isDirectory()) throw 0; if(p===dirname(p)) break; }
    const canonical=realpathSync.native(root);
    // Never probe the default wallet. Resolve only an explicitly configured non-default exclusion.
    if(ambient && !inside(resolve(avoid[0]!),resolve(ambient))) avoid.push(exclusion(resolve(ambient)));
    if(unsafe(canonical)) throw 0;
    if(signing) {
      assertBmpRoot(canonical);
      for(const name of ['.init/complete','address.txt','wif.enc','wrap.key','policy.json','spends.jsonl']) {
        let st; try { st=lstatSync(join(canonical,name),{bigint:true}); }
        catch(e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') continue; throw e; }
        if (st.nlink===1n) continue;
        // initVault retains exactly one in-root staging link for each published file.
        if (st.nlink!==2n || name==='spends.jsonl') throw 0;
        const peer=lstatSync(join(canonical,'.init',name==='.init/complete'?'ready':name),{bigint:true});
        if (!peer.isFile() || peer.nlink!==2n || peer.ino!==st.ino || peer.dev!==st.dev) throw 0;
      }
    }
    return canonical;
  } catch { throw new Error('BMP_DISPOSABLE_VAULT'); }
}
function present(root:string,file:string) {
  try { lstatSync(join(root,file)); return true; } catch(e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return false; throw e; }
}
const digest=(v:Uint8Array)=>createHash('sha256').update(v).digest('hex');
// Inspect only the selected record. Do not enumerate its siblings, parse key material,
// or return its values. A fixed-length descriptor read bounds concurrent growth.
function recordPresent(root:string,key:string):boolean {
  const dir=join(root,'bmp'), path=join(dir,key+'.json');
  if(!present(root,'bmp')) return false;
  if(!lstatSync(dir).isDirectory()) throw new Error('BMP_RECORD');
  let st; try { st=lstatSync(path,{bigint:true}); } catch(e) { if((e as NodeJS.ErrnoException).code==='ENOENT') return false; throw e; }
  if(!st.isFile() || st.nlink!==1n || st.size>524288n) throw new Error('BMP_RECORD');
  const fd=openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const check=()=>{const s=fstatSync(fd,{bigint:true}); if(!s.isFile() || s.nlink!==1n || s.dev!==st.dev || s.ino!==st.ino || s.size!==st.size) throw new Error('BMP_RECORD');};
    check(); const data=Buffer.alloc(Number(st.size)); let offset=0;
    while(offset<data.length) {const n=readSync(fd,data,offset,data.length-offset,offset); if(!n) throw new Error('BMP_RECORD'); offset+=n;}
    check(); const row=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));
    if(!row || typeof row!=='object' || Array.isArray(row)) throw new Error('BMP_RECORD');
    return true;
  } finally { closeSync(fd); }
}
export function runBmp(operation:string,input:unknown) {
  if(!(bmpOperations as readonly string[]).includes(operation)) throw new Error('BMP_OPERATION');
  try {
    const v=checkedInput(input);
    if(operation==='verify') {
      shape(v,['now','envelopeHex'],['history']);
      const now=seconds(v.now), rows=Object.hasOwn(v,'history') ? history(v.history,now) : null;
      const w=verifyBmpAgent(envelope(v.envelopeHex),now,rows);
      return {action:w.action,sha256:digest(w.envelope),created:w.created,expires:w.expires,contextChecked:rows!==null};
    }
    if(operation==='status') {
      shape(v,['now','history']); const rows=history(v.history,seconds(v.now)), last=rows.at(-1);
      // Verify the prefix once, with freshness evaluated at each local receipt time.
      const w=last ? verifyBmpAgent(last.envelope,last.receivedAt,rows.slice(0,-1)) : null;
      return {count:rows.length,lastAction:w?.action??null,lastSha256:w?digest(w.envelope):null};
    }
    if(operation==='recover') {
      shape(v,['recordKey']); const key=v.recordKey;
      requireInput(typeof key==='string' && key.length<=75 && !/[^a-z0-9-]/.test(key) && /^(requester|provider|selection|intent|coin|signed|payment)-[0-9a-f]{64}$/.test(key));
      return {recordType:key.split('-')[0],status:recordPresent(disposable(),key)?'present':'absent',readOnly:true};
    }
    shape(v,['now','history','payload','created','expires']);
    const action=operation.toUpperCase(), now=seconds(v.now), rows=history(v.history,now);
    const candidate={created:seconds(v.created),expires:seconds(v.expires),payload:v.payload};
    const root=disposable(true);
    if(['payment.lock','payment.pending.json','payment.bridge-parked.json'].some(name=>present(root,name))) throw new Error('BMP_REJECTED');
    const bytes=signBmpAgent(root,action,candidate,now,rows);
    return {action,envelopeHex:Buffer.from(bytes).toString('hex'),sha256:digest(bytes)};
  } catch(e) {
    const code=e instanceof Error ? e.message : '';
    throw new Error(['BMP_INPUT','STOP_SPENDING','BMP_DISPOSABLE_VAULT'].includes(code) ? code : 'BMP_REJECTED');
  }
}
