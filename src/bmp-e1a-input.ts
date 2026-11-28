import { types } from 'node:util';
export const BMP_INPUT_MAX = 1024 * 1024; // Total UTF-8 bytes, including history.
const MAX_NODES=8192, MAX_DEPTH=32;
export function requireInput(ok: unknown): asserts ok { if (!ok) throw new Error('BMP_INPUT'); }
const keyOK=(k:string)=>!['__proto__','prototype','constructor'].includes(k);
/** Check original tokens: JSON.parse alone loses duplicate keys and integer spellings. */
export function parseBmpInput(text:string):unknown {
  requireInput(typeof text==='string' && text.length<=BMP_INPUT_MAX && Buffer.byteLength(text)<=BMP_INPUT_MAX);
  try {
    const obj:unknown=JSON.parse(text); // grammar; token scan below enforces the narrower profile
    const stack:Set<string>[]=[]; let nodes=0;
    for(const m of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[\[\]{}:,]|[^\s\[\]{}:,]+/g)) {
      const token=m[0];
      if(token==='{' || token==='[') { requireInput(stack.length<MAX_DEPTH && ++nodes<=MAX_NODES); stack.push(new Set()); }
      else if(token==='}' || token===']') stack.pop();
      else if(token.startsWith('"')) {
        const value:string=JSON.parse(token); requireInput(!/[\uD800-\uDFFF]/u.test(value));
        let i=m.index!+token.length; while(i<text.length && ' \t\r\n'.includes(text[i]!)) i++;
        if(text[i]===':') { const keys=stack[stack.length-1]!; requireInput(keyOK(value) && !keys.has(value)); keys.add(value); }
        else requireInput(++nodes<=MAX_NODES);
      } else if(token!==',' && token!==':') {
        requireInput(++nodes<=MAX_NODES); if(/^[-\d]/.test(token)) requireInput(/^\d+$/.test(token) && Number.isSafeInteger(Number(token)));
      }
    }
    requireInput(obj!==null && typeof obj==='object' && !Array.isArray(obj)); return obj;
  } catch { throw new Error('BMP_INPUT'); }
}
// Guard direct calls before any property access or implicit invocation of getters/toJSON.
export function checkedInput(input:unknown):Record<string,any> {
  let bytes=0, nodes=0;
  function charge(n:number) { bytes+=n; requireInput(bytes<=BMP_INPUT_MAX); }
  function quote(s:string) { requireInput(s.length<=BMP_INPUT_MAX-bytes && !/[\uD800-\uDFFF]/u.test(s)); charge(Buffer.byteLength(JSON.stringify(s))); }
  function visit(v:unknown, depth:number):void {
    requireInput(++nodes<=MAX_NODES && depth<=MAX_DEPTH);
    if(typeof v==='string') return quote(v);
    if(v===null || typeof v==='boolean') return charge(String(v).length);
    if(typeof v==='number') { requireInput(Number.isSafeInteger(v) && v>=0 && !Object.is(v,-0)); return charge(String(v).length); }
    requireInput(typeof v==='object' && !types.isProxy(v) && depth<MAX_DEPTH);
    const arr=Array.isArray(v), proto=Object.getPrototypeOf(v);
    requireInput(arr ? proto===Array.prototype && v.length<=MAX_NODES : proto===null || proto===Object.prototype);
    const keys=Reflect.ownKeys(v); requireInput(keys.length<=MAX_NODES); if(arr) requireInput(keys.length===v.length+1);
    charge(2); let count=0;
    for(const k of keys) {
      if(arr && k==='length') continue;
      requireInput(typeof k==='string'); if(arr) requireInput(k===String(count)); else { requireInput(keyOK(k)); quote(k); charge(1); }
      if(count++) charge(1);
      const d=Object.getOwnPropertyDescriptor(v,k)!; requireInput(d.enumerable && 'value' in d); visit(d.value,depth+1);
    }
  }
  visit(input,0); requireInput(input!==null && typeof input==='object' && !Array.isArray(input)); return input as Record<string,any>;
}
