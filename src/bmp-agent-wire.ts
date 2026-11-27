// BMP-0005 v2 wire primitive. No vault, transport, or ambient clock access.
import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { BigNumber, ECDSA, PrivateKey, PublicKey, Signature } from '@bsv/sdk'
import { validateSchema } from './bmp-agent-schema'

const ACTIONS = ['ADVERTISE','REQUEST','OFFER','ACCEPT','PAYMENT','DELIVER','RECEIPT','REJECT','PROOF','ACCEPT_ACK']
const WINDOWS = [604800,3600,3600,900,86400,86400,86400,86400,86400,900]
const MAX = 65535, MAX_DEPTH = 64, HEADER = 85
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
function fail(code:string):never { throw new Error(code) }
function check(ok:unknown, code:string):asserts ok { if (!ok) fail(code) }
function uint(n:unknown,hi:number):asserts n is number {
  check(typeof n==='number' && Number.isSafeInteger(n) && n>=0 && n<=hi && !Object.is(n,-0),'integer')
}
function stringOK(s:string) { check(!/[\uD800-\uDFFF]/u.test(s),'json') }
function own(obj:object,k:PropertyKey) {
  const d=Object.getOwnPropertyDescriptor(obj,k); check(d?.enumerable && 'value' in d,'json'); return d.value
}

// Emit keys directly in UTF-16 order: JSON.stringify on a sorted object would
// reorder index-like keys. Enforce the byte budget before building the result.
function canonical(root:unknown):Buffer {
  const parts:string[]=[],active=new Set<object>(); let size=0
  function emit(s:string) { size+=Buffer.byteLength(s); check(size<=MAX,'length'); parts.push(s) }
  function quoted(s:string) { check(s.length<=MAX-size,'length'); stringOK(s); emit(JSON.stringify(s)) }
  function write(v:unknown,depth:number) {
    check(depth<=MAX_DEPTH,'depth')
    if(typeof v==='string') { quoted(v); return }
    if(typeof v==='number') { uint(v,Number.MAX_SAFE_INTEGER); emit(String(v)); return }
    if(v===null || typeof v==='boolean') { emit(String(v)); return }
    check(typeof v==='object' && !types.isProxy(v) && !active.has(v),'json'); active.add(v)
    if(Array.isArray(v)) {
      check(v.length<=MAX/2,'length'); check(Object.getPrototypeOf(v)===Array.prototype && Reflect.ownKeys(v).length===v.length+1,'json')
      emit('['); for(let i=0;i<v.length;i++) { if(i) emit(','); write(own(v,i),depth+1) } emit(']')
    } else {
      const proto=Object.getPrototypeOf(v); check(proto===null || proto===Object.prototype,'json')
      const keys=Reflect.ownKeys(v); check(keys.length<=MAX/4,'length'); check(keys.every(k=>typeof k==='string'),'json')
      emit('{'); let first=true
      for(const k of (keys as string[]).sort()) { if(!first) emit(','); first=false; quoted(k); emit(':'); write(own(v,k),depth+1) }
      emit('}')
    }
    active.delete(v)
  }
  write(root,0); return Buffer.from(parts.join(''))
}

// Check original tokens before duplicate names or non-integer spellings can be lost.
function parse(data:Buffer) {
  let text:string
  try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data) } catch { return fail('json') }
  let i=0
  const stringToken=/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y
  const numToken=/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+\-]?[0-9]+)?/y
  function ws() { while(i<text.length && ' \t\r\n'.includes(text[i])) i++ }
  function str():string {
    stringToken.lastIndex=i; const token=stringToken.exec(text); check(token,'json'); i=stringToken.lastIndex
    const s:string=JSON.parse(token[0]); stringOK(s); return s
  }
  function value(depth:number):any {
    check(depth<=MAX_DEPTH,'depth'); ws(); if(text[i]==='"') return str()
    const array=text[i]==='['
    if(array || text[i]==='{') {
      i++; ws(); const end=array?']':'}',out:any=array?[]:Object.create(null)
      if(text[i]===end) { i++; return out }
      for(;;) {
        if(array) out.push(value(depth+1))
        else { const key=str(); check(!Object.hasOwn(out,key),'duplicate'); ws(); check(text[i++]===':','json'); out[key]=value(depth+1) }
        ws(); if(text[i++]===end) return out
        check(text[i-1]===',','json'); ws()
      }
    }
    for(const [token,v] of [['true',true],['false',false],['null',null]] as const) if(text.startsWith(token,i)) { i+=token.length; return v }
    numToken.lastIndex=i; const match=numToken.exec(text); check(match,'json'); i=numToken.lastIndex
    check(!/[.eE]/.test(match[0]),'number'); const n=Number(match[0]); uint(n,Number.MAX_SAFE_INTEGER); return n
  }
  const obj=value(0); ws(); check(i===text.length,'json'); check(canonical(obj).equals(data),'noncanonical'); return obj
}
const hash=(...parts:Uint8Array[])=>{const h=createHash('sha256'); for(const part of parts) h.update(part); return h.digest()}
const target=(pub:string)=>hash(Buffer.from('BMP-AGENT/1'),Buffer.from(pub,'hex')).subarray(0,4)
function publicKey(pub:unknown) {
  check(typeof pub==='string' && pub.length===66 && /^0[23][0-9a-f]{64}$/.test(pub),'format'); check(BigInt('0x'+pub.slice(2))<P,'curve')
  let key:PublicKey; try { key=PublicKey.fromString(pub) } catch { return fail('curve') }
  check(key.validate() && key.toString()===pub,'curve'); return key
}
function windowOK(index:number,created:number,expires:number) { check(expires>created && expires-created<=WINDOWS[index],'window') }
function semantics(p:any,action:string,created:number,expires:number) {
  validateSchema(p,action)
  if(action==='REQUEST') {
    check(p.body.deliverBy>expires && p.body.deliverBy<=created+30*86400,'integer')
    const ad=Buffer.from(p.body.requesterAdvertisement,'base64'); check(hash(ad).toString('hex')===p.body.requesterAdvertisementHash,'hash')
    const embedded=decode(ad,'ADVERTISE').payload.from
    check(['pubkey','agentPin','address'].every(k=>embedded[k]===p.from[k]),'recipient')
  }
  if(action==='OFFER') check(p.body.terms.acceptBefore>created && p.body.terms.acceptBefore<=expires,'integer')
}

/** Keyless preflight, returning only detached data. Prepared bytes are not a signing capability. */
export function prepareWire(p:any,action:string,created?:number,expires?:number) {
  const index=ACTIONS.indexOf(action); check(index>=0,'action')
  if(created===undefined && expires===undefined) {
    check(p && typeof p==='object' && !types.isProxy(p),'object')
    created=own(p,'created'); expires=own(p,'expires'); p=own(p,'payload')
  }
  uint(created,0xffffffff); uint(expires,0xffffffff); windowOK(index,created,expires)
  const data=canonical(p), payload=JSON.parse(data.toString('utf8')); semantics(payload,action,created,expires)
  const prefix=Buffer.alloc(21); prefix[0]=2; prefix.set(target(payload.to.pubkey),1); prefix.writeUInt16BE(0xa000+index,5)
  prefix.writeUInt32BE(created,7); prefix.writeUInt32BE(expires,11); prefix.set(Buffer.from(payload.messageId.slice(0,8),'hex'),15); prefix.writeUInt16BE(data.length,19)
  return {payload,action,created,expires,prefix,data}
}
/** Explicit-key wire primitive; never loads a vault or signs caller-supplied raw bytes. */
export function signWire(p:any,action:string,key:PrivateKey,created?:number,expires?:number,beforeSign?:()=>void):Uint8Array {
  const w=prepareWire(p,action,created,expires); check(key.toPublicKey().toString()===w.payload.from.pubkey,'signer')
  const digest=new BigNumber([...hash(w.prefix,w.data)])
  beforeSign?.()
  const sig=ECDSA.sign(digest,key,true)
  return Buffer.concat([w.prefix,Buffer.from(sig.r.toArray('be',32)),Buffer.from(sig.s.toArray('be',32)),w.data])
}
function decode(bytes:Uint8Array,expectedAction?:string) {
  check(types.isUint8Array(bytes) && bytes.byteLength>=HEADER,'truncated'); check(bytes.byteLength<=HEADER+MAX,'length')
  const envelope=Buffer.from(bytes); check(envelope.length===HEADER+envelope.readUInt16BE(19),'length'); check(envelope[0]===2,'version')
  const index=envelope.readUInt16BE(5)-0xa000,action=ACTIONS[index]; check(action,'action'); check(!expectedAction || expectedAction===action,'wrong-action')
  const created=envelope.readUInt32BE(7),expires=envelope.readUInt32BE(11),data=envelope.subarray(HEADER),payload=parse(data)
  check(payload && typeof payload==='object' && !Array.isArray(payload),'object')
  for(const k of ['from','to','messageId']) check(Object.hasOwn(payload,k),'missing')
  const sender=publicKey(payload.from?.pubkey); publicKey(payload.to?.pubkey)
  check(target(payload.to.pubkey).equals(envelope.subarray(1,5)),'target')
  check(typeof payload.messageId==='string' && payload.messageId.length===32 && /^[0-9a-f]{32}$/.test(payload.messageId),'format')
  check(envelope.subarray(15,19).toString('hex')===payload.messageId.slice(0,8),'nonce')
  const r=new BigNumber([...envelope.subarray(21,53)]),s=new BigNumber([...envelope.subarray(53,85)])
  check(BigInt('0x'+s.toString(16))<=N/2n,'high-s')
  check(ECDSA.verify(new BigNumber([...hash(envelope.subarray(0,21),data)]),new Signature(r,s),sender),'signature')
  windowOK(index,created,expires); semantics(payload,action,created,expires)
  return {payload,action,envelope,created,expires}
}
export function decodeWire(bytes:Uint8Array) { return decode(bytes) }
