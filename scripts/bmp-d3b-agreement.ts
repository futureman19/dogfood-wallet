// Private, transport-free D3B orchestration. Caller owns the protected, retained
// QA pair, one-run unlock, confirmed funding evidence, budget and receiver process.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signBmpAgent, verifyBmpAgent } from '../src/bmp-agent';
import { acceptBmpOffer, acknowledgeBmpAcceptance, bmpEnabled, resolveBmpPaymentAgreement,
  type BmpPrincipal } from '../src/bmp-agreement';
import { assertBmpLivePayWindow, prepareBmpPayment, type BmpPaymentSource, type BmpPaymentResult } from '../src/bmp-payment';
import { assertBmpRoot, readBmpRecord, writeBmpRecord } from '../src/bmp-storage';
import { loadVault } from '../src/vault';

export type D3bWire = { envelopeHex: string; receivedAt: number };
export type D3bAgreement = { history: D3bWire[]; threadId: string; offerHash: string; acceptHash: string };
export type D3bSource = BmpPaymentSource & { merklePathHex: string };
export type D3bPayment = BmpPaymentResult;
/** Trusted adapter for Python C2/C4 and C5 authorize_delivery. No default approval. */
export type ReceiverRecheck = (agreement: D3bAgreement, payment: D3bPayment) => Promise<{
  status: string; reason: string; authorized: boolean; paymentId: string;
}>;
const now = () => Math.floor(Date.now() / 1000);
const id = () => randomBytes(16).toString('hex');
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const agreementKey = `agreement-${hash('D3B single negotiation')}`;
function need(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }
function dirs(root: string) {
  assertBmpRoot(root);
  const r = join(root,'requester'), p = join(root,'provider');
  for (const d of [r,p]) { assertBmpRoot(d); bmpEnabled(d); }
  return {r,p};
}
function principal(dir: string): BmpPrincipal {
  const {key,address} = loadVault(dir), pubkey = key.toPublicKey().toString();
  // As in the D1/D2 wire-only QA profile, these pins are not mined Locus identities.
  return {pubkey,address,agentPin:hash('D3B wire-only QA principal: '+pubkey)+'.0'};
}
function configure(dir: string, provider: string) {
  const file = join(dir,'policy.json'), policy = JSON.parse(readFileSync(file,'utf8'));
  need(policy && !Object.hasOwn(policy,'bmp'), 'expected fresh QA policy');
  writeFileSync(file, JSON.stringify({...policy,bmp:{providers:[provider],maxPerTxSats:1100,maxPerDaySats:1100,maxFeeSats:100}}));
}
const unpack = (history: D3bWire[]) => history.map(row => ({envelope:Buffer.from(row.envelopeHex,'hex'),receivedAt:row.receivedAt}));
function template(from: BmpPrincipal, to: BmpPrincipal, threadId: string, messageId: string, body: object, created: number, expires: number) {
  return {created,expires,payload:{profile:'bmp-agent/1',from,to,threadId,messageId,body}};
}
function receive(history: D3bWire[], envelope: Uint8Array, receivedAt = now()) {
  need(!history.length || receivedAt >= history[history.length-1].receivedAt,'clock rollback');
  verifyBmpAgent(envelope,receivedAt,unpack(history));
  history.push({envelopeHex:Buffer.from(envelope).toString('hex'),receivedAt});
  return hash(envelope);
}
/** Call only after the runner has verified the confirmed parent. JSON-safe public transcript. */
export async function negotiate(root: string): Promise<D3bAgreement> {
  const {r,p} = dirs(root);
  writeBmpRecord(r,`started-${hash('D3B single negotiation')}`,{started:now()});
  const requester = principal(r), provider = principal(p);
  need(requester.address !== provider.address,'duplicate QA identities');
  for (const dir of [r,p]) configure(dir,provider.pubkey);
  const history: D3bWire[] = [], service = 'qa.echo', task = 'Return the QA acknowledgement.',
    terms = {deliveryMime:'text/plain',maxDeliveryBytes:128,deliverBy:now()+7200};
  function ad(dir:string, party:BmpPrincipal, provides:boolean) {
    const mid=id(), at=now();
    const sender = {...party,identityEvidence:Buffer.from('D3B-QA-WIRE-ONLY').toString('base64')};
    return receive(history,signBmpAgent(dir,'ADVERTISE',template(sender,party,mid,mid,{
      endpoint:'https://qa.invalid/bmp-agent/1',services:provides?[{kind:service,description:'QA acknowledgement',maxTaskBytes:128,maxDeliveryBytes:128}]:[],
    },at,at+7200),at,unpack(history)));
  }
  const requesterAdvertisementHash=ad(r,requester,false), providerAdvertisementHash=ad(p,provider,true);
  const threadId=id(); let at=now();
  const requestHash=receive(history,signBmpAgent(r,'REQUEST',template(requester,provider,threadId,threadId,{
    ...terms,service,task,maxPriceSats:1000,providerAdvertisementHash,requesterAdvertisementHash,
    requesterAdvertisement:Buffer.from(history[0].envelopeHex,'hex').toString('base64'),
  },at,at+900),at,unpack(history)));
  at=now(); const acceptBefore=at+600;
  const offerHash=receive(history,signBmpAgent(p,'OFFER',template(provider,requester,threadId,id(),{terms:{
    ...terms,requestHash,priceSats:1000,paymentAddress:provider.address,acceptBefore,payBy:at+3600,confirmationPolicy:'zero-conf',
  }},at,acceptBefore),at,unpack(history)));
  at=now();
  const acceptHash=receive(history,await acceptBmpOffer(r,template(requester,provider,threadId,id(),{offerHash},at,acceptBefore),at,unpack(history)));
  at=now();
  receive(history,await acknowledgeBmpAcceptance(p,template(provider,requester,threadId,id(),{offerHash,acceptHash},at,at+600),at,unpack(history)));
  const agreement={history,threadId,offerHash,acceptHash};
  writeBmpRecord(r,agreementKey,agreement);
  return agreement;
}
function checked(dir:string, agreement:D3bAgreement) {
  const a=readBmpRecord(dir,agreementKey) as D3bAgreement;
  need(a && a.offerHash===agreement.offerHash && a.acceptHash===agreement.acceptHash && a.threadId===agreement.threadId &&
    a.history.length===6 && agreement.history.length===6 && a.history.every((row,i)=>row.envelopeHex===agreement.history[i].envelopeHex && row.receivedAt===agreement.history[i].receivedAt),'local agreement mismatch');
  return a;
}
function paymentWindow(root:string, agreement:D3bAgreement) {
  const {r,p}=dirs(root), a=checked(r,agreement), history=unpack(a.history), at=now();
  const resolved=resolveBmpPaymentAgreement(r,history,at), t=resolved.terms;
  need(t.priceSats===1000 && t.confirmationPolicy==='zero-conf' && t.paymentAddress===readFileSync(join(p,'address.txt'),'utf8').trim() && resolved.offerHash===a.offerHash && resolved.acceptHash===a.acceptHash,'payment terms');
  assertBmpLivePayWindow(at,t.payBy,resolved.entries[5].expires);
  return {r,p,history,at};
}
/** Re-authenticate the retained agreement and sample the clock immediately before POST. */
export function checkPayWindow(root:string, agreement:D3bAgreement):void {
  paymentWindow(root,agreement);
}
/** D3A-confirmed *requester* output, not the preflight treasury source. D2R reserves, signs and persists. */
export async function pay(root:string, agreement:D3bAgreement, source:D3bSource, controller?:()=>void):Promise<D3bPayment> {
  const {r,p,history,at}=paymentWindow(root,agreement);
  const coin={...source};
  need(coin.satoshis===1100 && typeof coin.merklePathHex==='string' && coin.merklePathHex.length>0,'confirmed 1100-sat parent required');
  return prepareBmpPayment(r,history,at,[coin],{feeSats:100,maxFeeSats:100},()=>{
    need(controller?.()===undefined,'synchronous controller required');
    bmpEnabled(p);
  });
}
/** Recheck exact local bytes before DELIVER. Does not accept a cached boolean or call the network. */
export async function deliver(root:string, agreement:D3bAgreement, payment:D3bPayment, recheck:ReceiverRecheck, receivedAt?:number) {
  const {r,p}=dirs(root), a=checked(r,agreement), history=a.history.slice();
  const {terms,provider,requester}=resolveBmpPaymentAgreement(r,unpack(history),history[5].receivedAt);
  const local=readBmpRecord(r,`payment-${hash(a.offerHash+a.acceptHash)}`) as {result:D3bPayment}|null;
  need(local && (Object.keys(local.result) as (keyof D3bPayment)[]).every(k=>local.result[k]===payment[k]),'local payment mismatch');
  const paid=local.result;
  need(receivedAt===undefined || (Number.isSafeInteger(receivedAt) && receivedAt<=now()),'invalid payment receipt time');
  receive(history,Buffer.from(paid.envelopeHex,'hex'),receivedAt);
  const verdict=await recheck(structuredClone(a),structuredClone(paid));
  need(verdict?.status==='CURRENT' && verdict.reason==='zero-conf' && verdict.authorized===true && verdict.paymentId===paid.paymentId,'receiver did not authorize delivery');
  let at=now(); need(at>=history[6].receivedAt && at<terms.deliverBy,'delivery deadline');
  writeBmpRecord(p,`delivering-${hash(paid.paymentId)}`,{at,paymentId:paid.paymentId});
  const body={offerHash:a.offerHash,paymentId:paid.paymentId};
  const delivery=signBmpAgent(p,'DELIVER',template(provider,requester,a.threadId,id(),{...body,mime:terms.deliveryMime,content:'QA acknowledgement.'},at,terms.deliverBy),at,unpack(history));
  const deliveryHash=receive(history,delivery);
  at=now(); need(at<terms.deliverBy,'delivery deadline');
  const receipt=signBmpAgent(r,'RECEIPT',template(requester,provider,a.threadId,id(),{...body,deliveryHash,outcome:'accepted'},at,terms.deliverBy),at,unpack(history));
  receive(history,receipt);
  const result={deliverHex:history[7].envelopeHex,receiptHex:history[8].envelopeHex};
  writeBmpRecord(p,`delivery-${hash(paid.paymentId)}`,result);
  return result;
}
