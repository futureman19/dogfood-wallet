import { expect, test } from 'bun:test';
import { validateSchema } from './bmp-agent-schema';

const hash = 'a'.repeat(64), id = 'b'.repeat(32);
const a = {address:'1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH', agentPin:hash+'.0', pubkey:'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'};
const b = {address:'1cMh228HTCiwS8ZsaakH8A8wze1JR5ZsP', agentPin:hash+'.1', pubkey:'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'};
const service = {kind:'sample', description:'example', maxTaskBytes:1, maxDeliveryBytes:65535};
const bodies: Record<string, any> = {
  ADVERTISE:{endpoint:'https://example.test/r?a=b', services:[service]},
  REQUEST:{providerAdvertisementHash:hash, requesterAdvertisementHash:hash, requesterAdvertisement:'AQ==', service:'sample', task:'x', maxPriceSats:1, deliverBy:1000, deliveryMime:'text/plain', maxDeliveryBytes:16384},
  OFFER:{terms:{requestHash:hash, paymentAddress:a.address, priceSats:1, acceptBefore:10, payBy:10, deliverBy:11, confirmationPolicy:'one-block', deliveryMime:'text/plain', maxDeliveryBytes:1}},
  ACCEPT:{offerHash:hash}, ACCEPT_ACK:{offerHash:hash, acceptHash:hash}, PAYMENT:{offerHash:hash, txid:hash, vout:0, amountSats:1},
  DELIVER:{offerHash:hash, paymentId:a.agentPin, mime:'text/plain', content:''}, RECEIPT:{offerHash:hash, deliveryHash:hash, paymentId:a.agentPin, outcome:'accepted'},
  REJECT:{subjectHash:hash, code:'conflict'}, PROOF:{subjectHash:hash, proofKind:'identity', agentPin:a.agentPin, atomicBeef:'AQ=='}
};
function fixture(action:string):any {
  return structuredClone({profile:'bmp-agent/1', threadId:id, messageId:id, from:action==='ADVERTISE'?{...a,identityEvidence:'AQ=='}:a, to:action==='ADVERTISE'?a:b, body:bodies[action]});
}
function rejected(p:any, action:string, code:string) {
  expect(() => validateSchema(p,action)).toThrow(new RegExp('^'+code+'$'));
}
for (const action of Object.keys(bodies)) test(action+' closed payload and body', () => {
  const p=fixture(action); validateSchema(p,action);
  rejected({...p, extra:0},action,'unknown'); rejected({...p, body:{...p.body,extra:0}},action,'unknown');
  const body={...p.body}; delete body[Object.keys(body)[0]!]; rejected({...p,body},action,'missing');
});
test('endpoint checks original authority and exact input rather than cleaned URL', () => {
  const p=fixture('ADVERTISE');
  for (const url of ['https://[::1]:443/path%20to?a=@','HTTPS://example.com/path@a']) {p.body.endpoint=url;validateSchema(p,'ADVERTISE');}
  for (const [url,code] of [[' https://h','format'],['https://h\n','format'],['https://h/a\tb','format'],['https://h/#','format'],['https://@h','invalid'],['https://u:p@h','invalid'],['https:///h','invalid'],['https://h:65536','invalid'],['https://h/%zz','invalid']] as const) {p.body.endpoint=url;rejected(p,'ADVERTISE',code);}
});
test('identity PROOF must not duplicate sender evidence, even with different bytes', () => {
  const p=fixture('PROOF'); p.to.identityEvidence='Ag=='; validateSchema(p,'PROOF');
  p.from.identityEvidence='Aw=='; rejected(p,'PROOF','duplicate-proof');
  p.body.proofKind='payment'; delete p.body.agentPin; validateSchema(p,'PROOF');
  p.body.agentPin=a.agentPin; rejected(p,'PROOF','unknown');
});
test('scalar canonicality, identity and nested service boundaries', () => {
  const p=fixture('ADVERTISE');
  for(const [field,v,code] of [['agentPin',hash+'.01','format'],['agentPin',hash+'.4294967296','integer'],['address',b.address,'address'],['pubkey','02'+'f'.repeat(64),'curve'],['identityEvidence','AB==','base64'],['identityEvidence','','empty-evidence']] as const) rejected({...p,from:{...p.from,[field]:v}},'ADVERTISE',code);
  for(const [field,v,code] of [['kind','abc\n','format'],['maxTaskBytes',false,'integer'],['maxTaskBytes',-0,'integer'],['description','é'.repeat(141),'text'],['extra',1,'unknown']] as const) rejected({...p,body:{...p.body,services:[{...service,[field]:v}]}},'ADVERTISE',code);
  p.body.services=[service,service]; rejected(p,'ADVERTISE','duplicate');
});
