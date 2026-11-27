import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Beef, PrivateKey, Transaction } from '@bsv/sdk';
import { verifyBmpAgent } from './bmp-agent';
import * as shape from './bmp-payment-tx';

const data = (p: string) =>
  JSON.parse(readFileSync(new URL(`../testdata/${p}.json`, import.meta.url), 'utf8'));
const transcript = data('bmp-agent/positive');
function goldenTerms() {
  const history = [];
  let terms, requesterPubkey;
  for (const id of ['provider-ad', 'request', 'offer', 'accept', 'ack']) {
    const envelope = Buffer.from(transcript.cases[id].envelopeHex, 'hex');
    const w = verifyBmpAgent(envelope, transcript.now, history);
    if (id === 'request') requesterPubkey = w.payload.from.pubkey;
    if (id === 'offer') terms = w.payload.body.terms;
    if (id === 'ack')
      return {
        offerHash: w.payload.body.offerHash,
        acceptHash: w.payload.body.acceptHash,
        requesterPubkey,
        priceSats: terms.priceSats,
        paymentAddress: terms.paymentAddress,
      };
    history.push({ envelope, receivedAt: transcript.now });
  }
  throw Error('missing ACK');
}
const positives = data('bmp-payment-positive').cases,
  negatives = data('bmp-payment-negative').cases;
const verify = (terms: ReturnType<typeof goldenTerms>, c: any) =>
  shape.verifyBmpPaymentTx(terms, c.raw, c.parents, c);
for (const c of positives)
  test(`C2 accepts ${c.name}`, () => {
    expect(verify(goldenTerms(), c)).toEqual({
      txid: c.paymentId.split('.')[0],
      paymentId: c.paymentId,
      feeSats: c.fee,
    });
  });
for (const c of negatives)
  test(`C2 rejects ${c.name}: ${c.error}`, () => {
    const a = goldenTerms();
    expect(verify(a, positives[0]).paymentId).toBe(positives[0].paymentId);
    expect(() => verify(a, c)).toThrow(new RegExp(`^${c.error}$`));
  });
function funding() {
  return positives[0].parents.map((rawTx: string, i: number) => ({
    rawTx,
    txid: Transaction.fromHex(rawTx).id('hex'),
    vout: i === 0 ? 1 : 0,
    satoshis: i === 0 ? 2100 : 1100,
  }));
}
for (const c of positives.slice(0, 2))
  test(`builder reproduces ${c.name} and SDK Atomic BEEF`, async () => {
    const terms = goldenTerms(),
      sources = funding();
    const prepared = shape.buildBmpPaymentTx(terms, sources, { feeSats: c.fee, maxFeeSats: c.fee });
    expect(prepared.feeSats).toBe(c.fee);
    sources[0].vout = 0; // post-preflight caller mutation cannot redirect signing
    const result = await shape.signBmpPaymentTx(prepared, new PrivateKey(1), () => {});
    expect(result.rawTx).toBe(c.raw);
    expect(result.paymentId).toBe(c.paymentId);
    const bytes = Buffer.from(result.atomicBeef, 'base64'),
      beef = Beef.fromBinary([...bytes]);
    expect(beef.atomicTxid).toBe(result.txid);
    expect(beef.txs.at(-1)?.txid).toBe(result.txid);
    expect(shape.verifyBmpPaymentBeef(terms, result.atomicBeef, c).paymentId).toBe(c.paymentId);
    for (const changed of [
      Buffer.concat([bytes, Buffer.alloc(1)]),
      bytes.subarray(1),
      Buffer.from(bytes).fill(0, 4, 36),
    ])
      expect(() => shape.verifyBmpPaymentBeef(terms, changed.toString('base64'), c)).toThrow(/^atomic-beef$/);
  });
test('bound PAYMENT body cannot substitute a txid or amount', () => {
  const a = goldenTerms(),
    c = positives[0];
  expect(verify(a, c).paymentId).toBe(c.paymentId);
  expect(() => verify(a, { ...c, txid: '00'.repeat(32) })).toThrow(/^payment-id$/);
  expect(() => verify(a, { ...c, amountSats: a.priceSats + 1 })).toThrow(/^payee$/);
});
test('wrong key, forged handle, or last-moment kill cannot sign', async () => {
  const a = goldenTerms(),
    s = funding();
  const p = shape.buildBmpPaymentTx(a, s, { feeSats: 100, maxFeeSats: 100 });
  await expect(shape.signBmpPaymentTx(p, new PrivateKey(2), () => {})).rejects.toThrow(/^signer$/);
  await expect(shape.signBmpPaymentTx({ ...p }, new PrivateKey(1), () => {})).rejects.toThrow(/^preflight$/);
  await expect(
    shape.signBmpPaymentTx(p, new PrivateKey(1), () => {
      throw Error('STOP_SPENDING');
    }),
  ).rejects.toThrow(/^STOP_SPENDING$/);
  await expect(shape.signBmpPaymentTx(p, new PrivateKey(1), () => {})).rejects.toThrow(/^preflight$/);
});
test('offline source checks precede key use', () => {
  const a = goldenTerms(),
    s = funding(),
    policy = { feeSats: 100, maxFeeSats: 100 };
  const build = (sources: any, fee = policy) => shape.buildBmpPaymentTx(a, sources, fee);
  for (const [source, code] of [
    [{ txid: '11'.repeat(32) }, 'missing-prevout'],
    [{ vout: 77 }, 'missing-prevout'],
    [{ sequence: 0 }, 'sequence'],
    [{ satoshis: 1 }, 'prevout-value'],
    [{ vout: 0, satoshis: 10 }, 'prevout-script'],
  ] as const)
    expect(() => build([{ ...s[0], ...source }, s[1]])).toThrow(new RegExp(`^${code}$`));
  expect(() => build([s[0], s[0]])).toThrow(/^duplicate-input$/);
  expect(() => build(s, { feeSats: 101, maxFeeSats: 100 })).toThrow(/^fee$/);
  expect(() => build(s, { feeSats: 701, maxFeeSats: 701 })).toThrow(/^insufficient-value$/);
});
