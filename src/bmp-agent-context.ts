import { createHash } from 'node:crypto';

type Entry = { payload: any; action: string; envelope: Uint8Array };
const DAY = 86400;
function need(condition: unknown, category: string): asserts condition {
  if (!condition) throw new Error(category);
}
const same = (a: any, b: any) => a.agentPin === b.agentPin && a.pubkey === b.pubkey && a.address === b.address;
const directed = (p: any, a: any, b: any) => same(p.from, a) && same(p.to, b);
const paymentId = (body: any) => `${body.txid}.${body.vout}`;
const headerTime = (e: Entry, offset: number) => new DataView(e.envelope.buffer, e.envelope.byteOffset, e.envelope.byteLength).getUint32(offset);
function one(entries: Entry[], missing = 'context-required'): Entry {
  need(entries.length > 0, missing);
  need(entries.length === 1, 'context-required');
  return entries[0]!;
}

// History is authenticated wire output, never caller-claimed hashes. A null history
// requests stand-alone validation; an empty history makes no references available.
// Header expiry is separate from signed JSON, so the wire caller passes it explicitly.
export function validateContext(p: any, action: string, history: readonly Entry[] | null, now: number, expires?: number): void {
  const b = p.body;
  if (action === 'PROOF' && b.proofKind === 'identity') {
    need(!('identityEvidence' in p.from), 'duplicate-proof');
    need(b.agentPin === p.from.agentPin, 'format');
  }
  if (history === null) return;
  const lookup = new Map<string, Entry>();
  const replay = new Set<string>();
  const replayId = (q: any) => `${q.threadId}:${q.from.pubkey}:${q.messageId}`;
  for (const e of history) {
    const hash = createHash('sha256').update(e.envelope).digest('hex');
    if (lookup.has(hash)) continue;
    need(!replay.has(replayId(e.payload)), 'context-required');
    replay.add(replayId(e.payload));
    lookup.set(hash,e);
  }
  const entries = [...lookup.values()];
  const ref = (hash: string, kind?: string) => {
    const e = lookup.get(hash);
    need(e, 'reference');
    need(!kind || e.action === kind, 'reference-action');
    return e;
  };
  if (action === 'REQUEST') {
    const ad = ref(b.providerAdvertisementHash, 'ADVERTISE');
    need(same(ad.payload.from, p.to), 'provider');
    need(headerTime(ad,7) <= now + 300 && now <= headerTime(ad,11), 'freshness');
    const service = ad.payload.body.services.find((s: any) => s.kind === b.service);
    need(service, 'service');
    need(Buffer.byteLength(b.task) <= service.maxTaskBytes && b.maxDeliveryBytes <= service.maxDeliveryBytes, 'limit');
  } else if (action !== 'ADVERTISE') {
    const origins = entries.filter(e => e.action === 'REQUEST');
    const thread = origins.filter(e => e.payload.threadId === p.threadId && e.payload.messageId === p.threadId);
    need(thread.length, origins.length ? 'thread' : 'context-required');
    const parties = (r: any, msg: any) => directed(msg,r.from,r.to) || directed(msg,r.to,r.from);
    const request = one(thread.filter(e => parties(e.payload,p)), 'party');
    const r = request.payload, rb = r.body;
    const role = (q: any, provider?: boolean) => {
      need(q.threadId === p.threadId, 'thread');
      need(parties(r,q), 'party');
      if (provider !== undefined) need(provider ? directed(q,r.to,r.from) : directed(q,r.from,r.to), 'role');
    };
    const taskWindow = (exp: number) => need(exp <= rb.deliverBy + DAY, 'task-window');
    if (expires !== undefined) taskWindow(expires);
    role(p, action === 'PROOF' || action === 'REJECT' ? undefined : ['OFFER','ACCEPT_ACK','DELIVER'].includes(action));
    const offerTerms = (t: any) => {
      need(ref(t.requestHash,'REQUEST') === request,'request');
      need(t.priceSats <= rb.maxPriceSats && t.maxDeliveryBytes <= rb.maxDeliveryBytes && t.deliverBy <= rb.deliverBy,'limit');
      need(t.deliveryMime === rb.deliveryMime,'mime');
      need(t.paymentAddress === r.to.address,'role');
    };
    if (action === 'OFFER') offerTerms(b.terms);
    else if (action === 'PROOF' || action === 'REJECT') {
      const subject = ref(b.subjectHash);
      role(subject.payload);
      need(action === 'PROOF' ? directed(p,subject.payload.from,subject.payload.to) : directed(p,subject.payload.to,subject.payload.from),'role');
      if (b.proofKind === 'payment' || ['payment-policy','payment-proof-required'].includes(b.code)) need(subject.action === 'PAYMENT','reference-action');
    } else {
      const offer = ref(b.offerHash,'OFFER');
      role(offer.payload,true);
      taskWindow(headerTime(offer,11));
      const t = offer.payload.body.terms;
      offerTerms(t);
      const selections = entries.filter(e => e.action === 'ACCEPT' && e.payload.threadId === p.threadId && directed(e.payload,r.from,r.to));
      const agreement = () => {
        const accept = one(selections);
        need(accept.payload.body.offerHash === b.offerHash,'pair');
        taskWindow(headerTime(accept,11));
        return accept;
      };
      const acknowledged = () => {
        const accept = agreement();
        const ack = one(entries.filter(e => e.action === 'ACCEPT_ACK' && e.payload.body.offerHash === b.offerHash));
        role(ack.payload,true); taskWindow(headerTime(ack,11));
        need(lookup.get(ack.payload.body.acceptHash) === accept,'pair');
      };
      const paymentTerms = (q: any) => {
        role(q,false);
        need(q.body.offerHash === b.offerHash,'pair');
        need(q.body.amountSats === t.priceSats,'amount');
        acknowledged();
      };
      const payments = entries.filter(e => e.action === 'PAYMENT');
      const matchingPayments = (id: string) => payments.filter(e => paymentId(e.payload.body) === id || e.payload.body.offerHash === b.offerHash);
      if (action === 'ACCEPT') {
        need(!selections.some(e => replayId(e.payload) !== replayId(p)), 'conflict');
        need(now <= t.acceptBefore,'expired');
      } else if (action === 'ACCEPT_ACK') {
        need(ref(b.acceptHash,'ACCEPT') === agreement(),'pair');
        need(!entries.some(e => e.action === 'ACCEPT_ACK' && e.payload.threadId === p.threadId && directed(e.payload,r.to,r.from) && replayId(e.payload) !== replayId(p)), 'conflict');
      } else if (action === 'PAYMENT') {
        paymentTerms(p);
        need(!matchingPayments(paymentId(b)).some(e => replayId(e.payload) !== replayId(p)), 'conflict');
      } else if (action === 'DELIVER' || action === 'RECEIPT') {
        const paid = one(matchingPayments(b.paymentId));
        paymentTerms(paid.payload); taskWindow(headerTime(paid,11));
        need(paymentId(paid.payload.body) === b.paymentId,'outpoint');
        let delivery = p;
        if (action === 'RECEIPT') {
          const e = ref(b.deliveryHash,'DELIVER');
          delivery = e.payload; role(delivery,true); taskWindow(headerTime(e,11));
          need(delivery.body.offerHash === b.offerHash,'pair');
          need(delivery.body.paymentId === b.paymentId,'outpoint');
        }
        need(delivery.body.mime === t.deliveryMime,'mime');
        need(Buffer.byteLength(delivery.body.content) <= t.maxDeliveryBytes,'limit');
      }
    }
  }
  // This checks a new candidate. Durable idempotent response retrieval is outside D1.
  need(!replay.has(replayId(p)), 'replay');
}
