import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { secp256k1 } from '@noble/curves/secp256k1'
import { PrivateKey } from '@bsv/sdk'
import { decodeWire, prepareWire, signWire } from './bmp-agent-wire'

// C1 requester-ad: public scalar 1, no wallet material.
const key = new PrivateKey(1)
const pubkey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const principal = { pubkey, agentPin: '0'.repeat(63) + '1.0', address: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH' }
const id = '1ab39b51000cfca1d83682a432363988'
const payload = { profile: 'bmp-agent/1', messageId: id, threadId: id, to: principal, from: { ...principal, identityEvidence: 'V0lSRS1PTkxZ' }, body: { services: [], endpoint: 'https://a.example/bmp-agent/1' } }
const request = { payload, created: 1795600000, expires: 1795600600 }
const signature = '358c6c02ebfd23b24c38f951637f3c71c0838f4f4ba845159236cce49927d08b4f474839f406ffaca9fd12237b22c75f2b1d01547f81778afa9d601df349ef2a'
const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const encode = () => Buffer.from(signWire(request, 'ADVERTISE', key))
function reject(fn: () => unknown, category: string) { expect(fn).toThrow(new RegExp('^' + category + '$')) }

test('C1 deterministic compact known answer independently verifies with noble', () => {
  const raw = encode(), sig = raw.subarray(21, 85)
  expect(sig.toString('hex')).toBe(signature)
  expect(raw.subarray(0, 21).toString('hex')).toBe('0260604559a0006b06ae806b06b0d81ab39b510284')
  expect(createHash('sha256').update(raw).digest('hex')).toBe('e7e670db173bb10edb674cbe226ac8c1505137f9b54c2ae5047e3aca7e18fe36')
  const digest = createHash('sha256').update(raw.subarray(0,21)).update(raw.subarray(85)).digest()
  expect(secp256k1.verify(sig,digest,Buffer.from(pubkey,'hex'))).toBe(true)
  expect(decodeWire(raw)).toMatchObject(request)
  expect(decodeWire(raw).action).toBe('ADVERTISE')
  const highS = n - BigInt('0x' + signature.slice(64)); raw.set(Buffer.from(highS.toString(16).padStart(64,'0'), 'hex'),53)
  reject(() => decodeWire(raw), 'high-s')
  raw.fill(0,21,85); reject(() => decodeWire(raw), 'signature')
})

test('strict raw JSON rejects token-level violations before signature checking', () => {
  const header = encode().subarray(0,85)
  for (const [text,category] of [['{"a":1,"\\u0061":2}','duplicate'],['{"a":1e0}','number'],['{"a":1.0}','number'],['{"a":9007199254740992}','integer'],['{"a":-1}','integer'],['{"a":"\\ud800"}','json'],['\ufeff{}','json'],['{ }','noncanonical']]) {
    const body = Buffer.from(text); header.writeUInt16BE(body.length,19); reject(() => decodeWire(Buffer.concat([header,body])), category)
  }
  header.writeUInt16BE(1,19); reject(() => decodeWire(Buffer.concat([header,Buffer.from([255])])), 'json')
})

test('keyless preflight rejects unsupported actions, header overflow and oversized payloads', () => {
  reject(() => prepareWire(request,'advertise'),'action')
  reject(() => prepareWire({...request,created:2**32},'ADVERTISE'),'integer')
  reject(() => prepareWire({...request,expires:request.created},'ADVERTISE'),'window')
  reject(() => prepareWire({...request,payload:{...payload,body:{x:'a'.repeat(65536)}}},'ADVERTISE'),'length')
  reject(() => signWire(request,'ADVERTISE',new PrivateKey(2)), 'signer')
})

test('preflight bounds deep trees and rejects non-JSON values without invoking accessors', () => {
  let deep: unknown = 0; for (let i=0;i<1500;i++) deep = [deep]
  const check = (body: unknown) => prepareWire({...request,payload:{...payload,body}},'ADVERTISE')
  reject(() => check(deep),'depth'); let reads = 0
  reject(() => check({get x(){reads++; return 'x'}}),'json'); expect(reads).toBe(0)
  reject(() => check(Array(2)),'json'); reject(() => check(-0),'integer'); reject(() => check(new Date()),'json')
})

test('largest wire payload round trips, then one more byte fails preflight', () => {
  const p = structuredClone(payload)
  const room = 65535 - prepareWire(p,'ADVERTISE',request.created,request.expires).data.length
  p.from.identityEvidence += 'A'.repeat(room - room % 4)
  p.body.endpoint += 'x'.repeat(room % 4)
  const bytes = signWire(p,'ADVERTISE',key,request.created,request.expires)
  expect(bytes.length).toBe(85+65535); expect(decodeWire(bytes).payload).toEqual(p)
  p.body.endpoint += 'x'; reject(() => prepareWire(p,'ADVERTISE',request.created,request.expires),'length')
  reject(() => decodeWire(Buffer.concat([bytes,Buffer.alloc(1)])),'length')
})
