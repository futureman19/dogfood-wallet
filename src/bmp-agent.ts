import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { loadVault, vaultPaths } from './vault';
import { validateContext } from './bmp-agent-context';
import { decodeWire, prepareWire, signWire } from './bmp-agent-wire';

type Received = { envelope: Uint8Array; receivedAt: number };
type Message = ReturnType<typeof decodeWire>;
type Request = Pick<Message, 'payload'|'created'|'expires'>;
type Principal = { pubkey:string; address:string; agentPin:string };
function fresh(w: Request & {action:string}, now:number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('integer');
  if (w.created > now + 300) throw new Error('future');
  if (w.expires < now) throw new Error('expired');
  if (w.action === 'REQUEST') fresh(decodeWire(Buffer.from(w.payload.body.requesterAdvertisement,'base64')),now);
}
// Historical receive times and chronology belong to the caller's local record.
// Never accept a mutable, purportedly verified payload, or infer receipt time from the sender.
function authenticateHistory(history:readonly Received[]) {
  if (!Array.isArray(history) || history.length>256) throw new Error('context-required');
  const entries:Message[]=[]; let bytes=0;
  for (const row of history) {
    const raw=row.envelope; bytes+=raw.byteLength;
    if(bytes>4*1024*1024) throw new Error('length');
    const w=decodeWire(raw), at=row.receivedAt; fresh(w,at);
    validateContext(w.payload,w.action,entries,at,w.expires); entries.push(w);
  }
  return entries;
}
/** null history checks this envelope without claiming agreement or replay verification. */
export function verifyBmpAgent(bytes:Uint8Array,now:number,history:readonly Received[]|null,recipient?:Principal) {
  const w=decodeWire(bytes); fresh(w,now);
  if(recipient && (['pubkey','address','agentPin'] as const).some(k=>recipient[k]!==w.payload.to[k])) throw new Error('recipient');
  validateContext(w.payload,w.action,history===null?null:authenticateHistory(history),now,w.expires);
  return w;
}
function assertEnabled(root:string) {
  try { lstatSync(vaultPaths(root).kill); } catch(e) { if((e as NodeJS.ErrnoException).code==='ENOENT') return; }
  throw new Error('STOP_SPENDING');
}
/** Owner library only. No ambient vault, clock, history, signer or transport. */
export function signBmpAgent(root:string,action:string,input:Request,now:number,history:readonly Received[]):Uint8Array {
  if(['ACCEPT','ACCEPT_ACK','PAYMENT'].includes(action)) throw new Error('BMP_ACTION_GATED');
  if(typeof root!=='string' || !isAbsolute(root)) throw new Error('BMP_VAULT_ROOT');
  const w=prepareWire(input,action); fresh(w,now);
  validateContext(w.payload,action,authenticateHistory(history),now,w.expires);
  assertEnabled(root);
  const {key}=loadVault(root);
  return signWire(w,action,key,undefined,undefined,()=>assertEnabled(root));
}
