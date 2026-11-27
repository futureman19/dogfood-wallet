import { PublicKey } from '@bsv/sdk';

// Restricted JCS has already produced plain JSON. Envelope-relative deadlines,
// embedded signature/hash checks and cross-message bindings belong to the caller.
const required: Record<string,string> = {
  ADVERTISE: 'endpoint services',
  REQUEST: 'providerAdvertisementHash requesterAdvertisementHash requesterAdvertisement service task maxPriceSats deliverBy deliveryMime maxDeliveryBytes',
  OFFER: 'terms', ACCEPT: 'offerHash', ACCEPT_ACK: 'offerHash acceptHash',
  PAYMENT: 'offerHash txid vout amountSats', DELIVER: 'offerHash paymentId mime content',
  RECEIPT: 'offerHash deliveryHash paymentId outcome', REJECT: 'subjectHash code', PROOF: 'subjectHash proofKind atomicBeef',
};
const optional: Record<string,string> = {PAYMENT:'atomicBeef', REJECT:'reason', PROOF:'agentPin'};
const codes = new Set(['unsupported','busy','terms','policy','expired','identity-proof-required','payment-proof-required','payment-policy','malformed','conflict']);
const hash = /^[0-9a-f]{64}$/;
const kind = /^[a-z][a-z0-9._-]{0,63}$/;
const uint32 = 0xffffffff;

function check(ok:unknown, code='invalid'): asserts ok { if (!ok) throw new Error(code); }
function fields(v:any, req:string, opt='') {
  check(v !== null && typeof v === 'object' && [null,Object.prototype].includes(Object.getPrototypeOf(v)), 'object');
  const keys = req.split(' '), allowed = new Set([...keys,...(opt ? opt.split(' ') : [])]);
  check(keys.every(k => Object.hasOwn(v,k)), 'missing');
  check(Object.keys(v).every(k => allowed.has(k)), 'unknown');
}
function pattern(v:unknown, re:RegExp): asserts v is string {
  check(typeof v === 'string' && re.exec(v)?.[0] === v,'format');
}
function integer(n:any, low=0, high=Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(n) && !Object.is(n,-0) && n >= low && n <= high,'integer');
}
function text(v:any, min:number, max:number) {
  check(typeof v === 'string' && !/[\uD800-\uDFFF]/u.test(v),'text');
  const bytes = Buffer.byteLength(v,'utf8'); check(bytes >= min && bytes <= max,'text');
}
function mime(v:any) {
  text(v,1,100); pattern(v,/^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/);
}
function outpoint(v:any) {
  pattern(v,/^[0-9a-f]{64}\.(?:0|[1-9][0-9]{0,9})$/); integer(Number(v.slice(65)),0,uint32);
}
function base64(v:any, evidence:boolean) {
  check(typeof v === 'string' && Buffer.from(v,'base64').toString('base64') === v,'base64');
  if (evidence) check(v.length !== 0,'empty-evidence');
}
function identity(v:any) {
  fields(v,'agentPin pubkey address','identityEvidence'); outpoint(v.agentPin);
  pattern(v.pubkey,/^0[23][0-9a-f]{64}$/);
  let key: PublicKey;
  try {
    key = PublicKey.fromString(v.pubkey);
    // Reject reduced/non-canonical coordinates as well as off-curve points.
    check(key.validate() && key.toString() === v.pubkey,'curve');
  } catch { throw new Error('curve'); }
  check(v.address === key.toAddress(),'address');
  if (Object.hasOwn(v,'identityEvidence')) base64(v.identityEvidence,true);
}
function endpoint(v:any) {
  // The URL constructor alone strips whitespace and silently drops empty userinfo.
  pattern(v,/^[A-Za-z0-9:/?\[\]@!$&'()*+,;=._~%-]+$/);
  check(!/%(?![a-f0-9]{2})/i.test(v));
  const authority = /^https:\/\/([^/?]*)/i.exec(v)?.[1];
  check(authority && !authority.includes('@'));
  let url: URL; try { url = new URL(v); } catch { throw new Error('invalid'); }
  check(url.protocol === 'https:' && url.hostname);
}

export function validateSchema(p:any, action:string):void {
  check(Object.hasOwn(required,action),'action');
  fields(p,'profile messageId threadId from to body'); check(p.profile === 'bmp-agent/1');
  pattern(p.messageId,/^[0-9a-f]{32}$/); pattern(p.threadId,/^[0-9a-f]{32}$/);
  identity(p.from); identity(p.to);
  if (action === 'ADVERTISE' || action === 'REQUEST') check(p.messageId === p.threadId,'thread');
  if (action === 'ADVERTISE') {
    check(['agentPin','pubkey','address'].every(k => p.from[k] === p.to[k]),'principal');
    check(Object.hasOwn(p.from,'identityEvidence'),'missing');
    check(!Object.hasOwn(p.to,'identityEvidence'),'duplicate-proof');
  } else check(p.from.agentPin !== p.to.agentPin && p.from.pubkey !== p.to.pubkey,'distinct');
  const b = p.body;
  fields(b,required[action]!,optional[action]);
  for (const k of Object.keys(b)) if (k.endsWith('Hash') || k === 'txid') pattern(b[k],hash);
  if (Object.hasOwn(b,'atomicBeef')) base64(b.atomicBeef,true);
  if (Object.hasOwn(b,'paymentId')) outpoint(b.paymentId);
  switch (action) {
    case 'ADVERTISE': {
      endpoint(b.endpoint); check(Array.isArray(b.services) && b.services.length <= 16);
      const seen = new Set<string>();
      for (const s of b.services) {
        fields(s,'kind description maxTaskBytes maxDeliveryBytes'); pattern(s.kind,kind);
        check(!seen.has(s.kind),'duplicate'); seen.add(s.kind);
        text(s.description,1,280); integer(s.maxTaskBytes,1,65535); integer(s.maxDeliveryBytes,1,65535);
      }
      break;
    }
    case 'REQUEST':
      check(!Object.hasOwn(p.from,'identityEvidence'),'duplicate-proof'); base64(b.requesterAdvertisement,false);
      pattern(b.service,kind); text(b.task,1,4096); integer(b.maxPriceSats,1); integer(b.deliverBy);
      mime(b.deliveryMime); integer(b.maxDeliveryBytes,1,16384); break;
    case 'OFFER': {
      const t = b.terms;
      fields(t,'requestHash priceSats paymentAddress acceptBefore payBy deliverBy confirmationPolicy deliveryMime maxDeliveryBytes');
      pattern(t.requestHash,hash); integer(t.priceSats,1); check(t.paymentAddress === p.from.address);
      integer(t.acceptBefore); integer(t.payBy,t.acceptBefore); integer(t.deliverBy,t.payBy+1);
      check(['zero-conf','one-block'].includes(t.confirmationPolicy)); mime(t.deliveryMime); integer(t.maxDeliveryBytes,1,16384); break;
    }
    case 'PAYMENT': integer(b.vout,0,uint32); integer(b.amountSats,1); break;
    case 'DELIVER': mime(b.mime); text(b.content,0,16384); break;
    case 'RECEIPT': check(b.outcome === 'accepted'); break;
    case 'REJECT':
      check(codes.has(b.code));
      if (Object.hasOwn(b,'reason')) { text(b.reason,0,280); check(!/[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/.test(b.reason)); }
      break;
    case 'PROOF':
      check(b.proofKind === 'payment' || b.proofKind === 'identity');
      if (b.proofKind === 'identity') {
        check(b.agentPin === p.from.agentPin); check(!Object.hasOwn(p.from,'identityEvidence'),'duplicate-proof');
      } else check(!Object.hasOwn(b,'agentPin'),'unknown');
      break;
  }
}
