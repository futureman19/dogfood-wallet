import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Beef, MerklePath, PrivateKey, Transaction } from '@bsv/sdk';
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

// C4 four-leaf fixture construction; independent hashes, not SDK-computed expectations.
const digest = (b: Buffer) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
test('complementary and compound proofs yield the same root; missing/conflicting branches fail', async () => {
  const s = funding(),
    a = goldenTerms(),
    ids = s.map((p: shape.BmpTxSource) => p.txid);
  const leaves = [
    digest(Buffer.from('coinbase')),
    ...ids.map((id: string) => Buffer.from(id, 'hex').reverse()),
    digest(Buffer.from('fourth')),
  ];
  const pair = (i: number) => digest(Buffer.concat(leaves.slice(i, i + 2)));
  const root = digest(Buffer.concat([pair(0), pair(2)]))
    .reverse()
    .toString('hex');
  const leaf = (i: number) => '0' + i + (i === 1 || i === 2 ? '02' : '00') + leaves[i].toString('hex');
  const left = '650202' + leaf(0) + leaf(1) + '010100' + pair(2).toString('hex');
  const right = '650202' + leaf(2) + leaf(3) + '010000' + pair(0).toString('hex');
  const compound = '650204' + [0, 1, 2, 3].map(leaf).join('');
  const build = (paths: string[]) =>
    shape.buildBmpPaymentTx(
      a,
      s.map((p: shape.BmpTxSource, i: number) => ({ ...p, merklePathHex: paths[i] })),
      proofsPolicy,
    );
  for (const bad of [compound + '010100' + '00'.repeat(32), '650203' + [0, 1, 2].map(leaf).join('') + '00'])
    expect(() => build([bad, bad])).toThrow(/^merkle-path$/);
  for (const paths of [
    [left, right],
    [compound + '00', compound + '00'],
  ]) {
    const result = await shape.signBmpPaymentTx(build(paths), new PrivateKey(1), () => {});
    const b = Beef.fromBinaryStrict(Buffer.from(result.atomicBeef, 'base64'));
    expect(b.bumps.length).toBe(1);
    expect(b.txs.map((t) => t.bumpIndex)).toEqual([0, 0, undefined]);
    for (const id of ids) expect(b.bumps[0].computeRoot(id)).toBe(root);
  }
});

const proofsPolicy = { feeSats: positives[0].fee, maxFeeSats: positives[0].fee };
const single = (id: string, h: number) => MerklePath.fromCoinbaseTxidAndHeight(id, h).toHex();
for (const mode of ['none', 'partial', 'distinct', 'compound'] as const)
  test(`V1 exact wire, subject last, SDK roundtrip: ${mode}`, async () => {
    const sources: shape.BmpTxSource[] = funding(),
      a = goldenTerms(),
      c = positives[0];
    const ids = sources.map((s) => s.txid);
    const compound = new MerklePath(101, [
      [
        { offset: 0, hash: '11'.repeat(32) },
        { offset: 1, hash: ids[0], txid: true },
        { offset: 2, hash: ids[1], txid: true },
        { offset: 3, hash: '44'.repeat(32) },
      ],
      [],
    ]).toHex();
    const paths =
      mode === 'none'
        ? []
        : mode === 'compound'
          ? [compound]
          : ids.slice(0, mode === 'partial' ? 1 : 2).map((id, i) => single(id, 100 + i));
    const index = (i: number) => (mode === 'compound' ? 0 : paths[i] ? i : undefined);
    sources.forEach((s, i) => {
      const n = index(i);
      if (n !== undefined) s.merklePathHex = paths[n];
    });
    const handle = shape.buildBmpPaymentTx(a, sources, proofsPolicy);
    const snapshot = sources.map((s) => [s.txid, s.merklePathHex ?? null] as const);
    sources.forEach((s) => {
      delete s.merklePathHex;
    });
    expect(handle.parentProofs).toEqual(snapshot);
    expect(Object.isFrozen(handle.parentProofs) && handle.parentProofs.every(Object.isFrozen)).toBe(true);
    const r = await shape.signBmpPaymentTx(handle, new PrivateKey(1), () => {});
    expect(r.rawTx).toBe(c.raw);
    const hex = Buffer.from(r.atomicBeef, 'base64').toString('hex');
    const prefix = '01010101' + Buffer.from(r.txid, 'hex').reverse().toString('hex') + '0100beef';
    const entries = sources.map((s, i) => s.rawTx + (index(i) === undefined ? '00' : '010' + index(i)));
    const header = prefix + '0' + paths.length + paths.join('') + '03';
    expect(hex).toBe(header + entries.join('') + r.rawTx + '00');
    const decoded = Beef.fromBinaryStrict(Buffer.from(hex, 'hex'));
    expect(decoded.atomicTxid).toBe(r.txid);
    expect(decoded.txs.map((t) => t.txid)).toEqual([...ids, r.txid]);
    expect(decoded.txs.map((t) => t.bumpIndex)).toEqual([index(0), index(1), undefined]);
    expect(Buffer.from(decoded.toBinary()).toString('hex')).toBe(hex.slice(72));
    const reject = (h: string) =>
      expect(() => shape.verifyBmpPaymentBeef(a, Buffer.from(h, 'hex').toString('base64'), c)).toThrow(
        /^atomic-beef$/,
      );
    reject(hex.slice(72));
    reject(hex.slice(0, 72) + '0200beef' + hex.slice(80));
    reject(header + r.rawTx + '00' + entries.join(''));
    if (mode === 'distinct')
      reject(header + sources[0].rawTx + '0101' + sources[1].rawTx + '0100' + r.rawTx + '00');
  });

test('preflight rejects unbound, malformed and oversized source proofs', () => {
  const s = funding(),
    a = goldenTerms(),
    good = single(s[0].txid, 100);
  for (const merklePathHex of [
    null,
    '',
    'abcdg0',
    good.toUpperCase(),
    good + '00',
    good.slice(0, -2),
    'fd6400' + good.slice(2),
    single(s[1].txid, 100),
    good.slice(0, 8) + '00' + good.slice(10),
    good.slice(0, 8) + '06' + good.slice(10),
    '64ff',
    '00'.repeat(65536),
  ]) {
    expect(() =>
      shape.buildBmpPaymentTx(a, [{ ...s[0], merklePathHex } as shape.BmpTxSource, s[1]], proofsPolicy),
    ).toThrow(/^merkle-path$/);
  }
});
