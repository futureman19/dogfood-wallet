import { expect, spyOn, test } from 'bun:test';
import { MerklePath, PrivateKey, Transaction } from '@bsv/sdk';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as vault from './vault';
import { acceptBmpOffer } from './bmp-agreement';
import { verifyBmpAgent } from './bmp-agent';
import { decodeWire, signWire } from './bmp-agent-wire';
import { prepareBmpPayment } from './bmp-payment';
import { inspectPaymentHold } from './payment-guard';
const v = JSON.parse(readFileSync(new URL('../testdata/bmp-agent/positive.json', import.meta.url), 'utf8')),
  c = JSON.parse(readFileSync(new URL('../testdata/bmp-payment-positive.json', import.meta.url), 'utf8'))
    .cases[0];
const wire = (id: string) => Buffer.from(v.cases[id].envelopeHex, 'hex');
const rows = (until: string) =>
  Object.keys(v.cases)
    .slice(0, Object.keys(v.cases).indexOf(until))
    .map((id) => ({ envelope: wire(id), receivedAt: v.now }));
const sources = (c.parents as string[]).map((rawTx, i) => {
  const t = Transaction.fromHex(rawTx),
    vout = i === 0 ? 1 : 0;
  return { rawTx, txid: t.id('hex'), vout, satoshis: t.outputs[vout].satoshis! };
});
const fee = { feeSats: 100, maxFeeSats: 100 },
  policy = {
    providers: [decodeWire(wire('offer')).payload.from.pubkey],
    maxPerTxSats: 2600,
    maxPerDaySats: 2600,
    maxFeeSats: 100,
  };
async function fixture(select = true) {
  const root = mkdtempSync(join(tmpdir(), 'd2-pay-'));
  const s = spyOn(PrivateKey, 'fromRandom').mockImplementation(() => new PrivateKey(1));
  try {
    vault.initVault(root);
  } finally {
    s.mockRestore();
  }
  const set = (p: unknown) =>
    writeFileSync(
      join(root, 'policy.json'),
      JSON.stringify({ ...JSON.parse(readFileSync(join(root, 'policy.json'), 'utf8')), bmp: p }),
    );
  set(policy);
  if (select) await acceptBmpOffer(root, decodeWire(wire('accept')), v.now, rows('accept'));
  return {
    root,
    set,
    pay: (f = fee, h = rows('payment'), src = sources) => prepareBmpPayment(root, h, v.now, src, f),
  };
}
test('signed offline result and byte-identical keyless retry at daily cap', async () => {
  const { root, pay, set } = await fixture();
  try {
    const original = await pay();
    expect(original.rawTx).toBe(c.raw);
    expect(original.paymentId).toBe(c.paymentId);
    expect(decodeWire(Buffer.from(original.envelopeHex, 'hex')).payload.body.atomicBeef).toBe(
      original.atomicBeef,
    );
    const s = spyOn(vault, 'loadVault');
    try {
      expect(await pay()).toEqual(original);
      await expect(pay({ ...fee, feeSats: 99 })).rejects.toThrow();
      await expect(pay(fee, rows('payment'), [...sources].reverse())).rejects.toThrow();
      set({ ...policy, maxPerDaySats: 2599 });
      await expect(pay()).rejects.toThrow();
      expect(s).not.toHaveBeenCalled();
    } finally {
      s.mockRestore();
    }
    expect(readFileSync(join(root, 'spends.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
for (const delta of [600, 601]) test(`PAYMENT signed at +${delta} outlives ACK and replays unchanged`, async () => {
  const { root } = await fixture();
  try {
    const h = rows('payment'), created = v.now + delta;
    const pay = (at: number, history = h) => prepareBmpPayment(root, history, at, sources, fee);
    const r = await pay(created);
    const w = verifyBmpAgent(Buffer.from(r.envelopeHex, 'hex'), created + 1, h);
    expect([w.created, w.expires]).toEqual([created, created + 86400]);
    expect(await pay(created + 1)).toEqual(r);
    const restart = freshProcess(root, false, created + 1);
    expect(restart.exitCode).toBe(0);
    expect(JSON.parse(restart.stdout.toString())).toEqual(r);
    const proof = new MerklePath(101, [[{offset: 0, hash: sources[0].txid, txid: true}, {offset: 1, hash: sources[1].txid}]]);
    const changedProof = [{ ...sources[0], merklePathHex: proof.toHex() }, ...sources.slice(1)];
    await expect(prepareBmpPayment(root, h, created + 1, changedProof, fee)).rejects.toThrow('BMP_RETRY_CONFLICT');
    const changed = h.map((row, i) => ({ ...row, receivedAt: row.receivedAt + Number(i === h.length - 1) }));
    await expect(pay(created + 1, changed)).rejects.toThrow('BMP_RETRY_CONFLICT');
    await expect(pay(v.now + 1001)).rejects.toThrow('expired');
    await expect(pay(w.expires + 1)).rejects.toThrow('expired');
    writeFileSync(join(root, 'STOP_SPENDING'), '');
    await expect(pay(created + 1)).rejects.toThrow('STOP_SPENDING');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('retry after original PAYMENT expiry within a long payBy returns only the expired original', async () => {
  const { root } = await fixture(false);
  try {
    const h = rows('request');
    const extend = (id: string, scalar: number, change: (body: any) => void) => {
      const w = decodeWire(wire(id));
      change(w.payload.body);
      const envelope = Buffer.from(signWire(w, w.action, new PrivateKey(scalar)));
      h.push({ envelope, receivedAt: v.now });
      return new Bun.CryptoHasher('sha256').update(envelope).digest('hex');
    };
    const deliverBy = v.now + 3 * 86400;
    const requestHash = extend('request', 1, b => { b.deliverBy = deliverBy; });
    const offerHash = extend('offer', 2, b => Object.assign(b.terms, { requestHash, deliverBy, payBy: deliverBy - 1 }));
    const accept = decodeWire(wire('accept'));
    accept.payload.body.offerHash = offerHash;
    const envelope = Buffer.from(await acceptBmpOffer(root, accept, v.now, h));
    h.push({ envelope, receivedAt: v.now });
    const acceptHash = new Bun.CryptoHasher('sha256').update(envelope).digest('hex');
    extend('ack', 2, b => Object.assign(b, { offerHash, acceptHash }));
    const pay = (at: number) => prepareBmpPayment(root, h, at, sources, fee);
    const original = await pay(v.now + 601);
    const later = v.now + 601 + 86401;
    const load = spyOn(vault, 'loadVault');
    try {
      expect(await pay(later)).toEqual(original);
      expect(() => verifyBmpAgent(Buffer.from(original.envelopeHex, 'hex'), later, h)).toThrow('expired');
      expect(load).not.toHaveBeenCalled();
    } finally { load.mockRestore(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('ACK must already be fresh on receipt; no first preparation after payBy', async () => {
  const { root } = await fixture();
  try {
    const h = rows('payment');
    await expect(prepareBmpPayment(root, h, v.now + 1001, sources, fee)).rejects.toThrow('expired');
    h[h.length - 1].receivedAt = v.now + 601;
    await expect(prepareBmpPayment(root, h, v.now + 601, sources, fee)).rejects.toThrow();
    expect(inspectPaymentHold(root).pending).not.toBe('valid');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('holds, absent ACK, disabled policy, bad source and fee-inclusive caps deny before decryption', async () => {
  const { root, pay, set } = await fixture();
  const s = spyOn(vault, 'loadVault');
  try {
    await expect(pay(fee, rows('ack'))).rejects.toThrow();
    for (const p of [
      undefined,
      { ...policy, providers: [] },
      { ...policy, maxPerTxSats: 2599 },
      { ...policy, maxPerDaySats: 2599 },
      { ...policy, maxFeeSats: 99 },
    ]) {
      set(p);
      await expect(pay()).rejects.toThrow();
    }
    set(policy);
    for (const name of [
      'payment.lock',
      'payment.pending.json',
      'payment.bridge-parked.json',
      'STOP_SPENDING',
    ]) {
      writeFileSync(join(root, name), '');
      await expect(pay()).rejects.toThrow();
      rmSync(join(root, name));
    }
    await expect(pay(fee, rows('payment'), [{ ...sources[0], satoshis: 1 }])).rejects.toThrow();
    expect(s).not.toHaveBeenCalled();
  } finally {
    s.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
test('crash after transaction signing leaves durable raw and no second signature', async () => {
  const { root, pay } = await fixture();
  const sign = Transaction.prototype.sign;
  const s = spyOn(Transaction.prototype, 'sign').mockImplementation(async function (this: Transaction) {
    await sign.call(this);
    writeFileSync(join(root, 'STOP_SPENDING'), '');
  });
  try {
    await expect(pay()).rejects.toThrow();
    expect(inspectPaymentHold(root).pending).toBe('valid');
    const file = readdirSync(join(root, 'bmp')).find((n) => n.startsWith('signed-'));
    expect(file).toBeDefined();
    expect(JSON.parse(readFileSync(join(root, 'bmp', file!), 'utf8')).rawTx).toBe(c.raw);
    rmSync(join(root, 'STOP_SPENDING'));
    await expect(pay()).rejects.toThrow();
    expect(s).toHaveBeenCalledTimes(1);
  } finally {
    s.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
// Each invocation imports a fresh wallet module graph, not an in-process cache.
function freshProcess(root: string, stopAfterReserve = false, now = v.now) {
  return Bun.spawnSync(
    [
      process.execPath,
      '--no-install',
      '-e',
      `
    import {Transaction} from '@bsv/sdk';import {prepareBmpPayment} from './src/bmp-payment';
    const x=JSON.parse(await Bun.stdin.text());
    if(x.stop)Transaction.prototype.sign=async()=>process.exit(79);
    const result=await prepareBmpPayment(x.root,x.history.map(r=>({...r,envelope:Buffer.from(r.envelope,'hex')})),x.now,x.sources,x.fee);
    console.log(JSON.stringify(result));`,
    ],
    {
      cwd: join(import.meta.dir, '..'),
      stdin: Buffer.from(
        JSON.stringify({
          root,
          stop: stopAfterReserve,
          history: rows('payment').map((r) => ({ ...r, envelope: r.envelope.toString('hex') })),
          now,
          sources,
          fee,
        }),
      ),
      env: { ...process.env, DOGFOOD_WALLET_DIR: root },
    },
  );
}
test('process restart recovers exact bytes; process death after reservation never authorizes a replacement', async () => {
  const a = await fixture(),
    b = await fixture();
  try {
    const r = await a.pay(),
      child = freshProcess(a.root);
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual(r);
    const crashed = freshProcess(b.root, true);
    expect(crashed.exitCode).toBe(79);
    expect(inspectPaymentHold(b.root).pending).toBe('valid');
    const load = spyOn(vault, 'loadVault');
    try {
      await expect(b.pay()).rejects.toThrow();
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  } finally {
    for (const root of [a.root, b.root]) rmSync(root, { recursive: true, force: true });
  }
});
test('a competing process cannot use the same pair while the first signer is active', async () => {
  const { root, pay } = await fixture(),
    original = Transaction.prototype.sign;
  let other: ReturnType<typeof freshProcess> | undefined;
  const sign = spyOn(Transaction.prototype, 'sign').mockImplementation(async function (this: Transaction) {
    other = freshProcess(root);
    await original.call(this);
  });
  try {
    expect((await pay()).rawTx).toBe(c.raw);
    expect(other!.exitCode).not.toBe(0);
    expect(other!.stderr.toString()).toContain('Human forensic recovery');
    expect(sign).toHaveBeenCalledTimes(1);
  } finally {
    sign.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
test('a stop during payment key load prevents SDK signing; a claimed outpoint blocks a fresh agreement before load', async () => {
  const a = await fixture(),
    b = await fixture();
  try {
    const load = PrivateKey.fromWif.bind(PrivateKey),
      race = spyOn(PrivateKey, 'fromWif').mockImplementation((...args) => {
        writeFileSync(join(a.root, 'STOP_SPENDING'), '');
        return load(...args);
      });
    const sign = spyOn(Transaction.prototype, 'sign');
    try {
      await expect(a.pay()).rejects.toThrow(/STOP_SPENDING/);
      expect(sign).not.toHaveBeenCalled();
      expect(inspectPaymentHold(a.root).pending).toBe('valid');
    } finally {
      race.mockRestore();
      sign.mockRestore();
    }
    const point = `${sources[0].txid}.${sources[0].vout}`;
    writeFileSync(
      join(b.root, 'bmp', `coin-${new Bun.CryptoHasher('sha256').update(point).digest('hex')}.json`),
      JSON.stringify({ point, pair: 'ff'.repeat(32) }),
    );
    const dec = spyOn(vault, 'loadVault');
    try {
      await expect(b.pay()).rejects.toThrow(/PRIOR_EXPOSURE/);
      expect(dec).not.toHaveBeenCalled();
    } finally {
      dec.mockRestore();
    }
  } finally {
    for (const root of [a.root, b.root]) rmSync(root, { recursive: true, force: true });
  }
});
