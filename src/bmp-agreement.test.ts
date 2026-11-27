import { expect, test, spyOn } from 'bun:test';
import { ECDSA, PrivateKey } from '@bsv/sdk';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initVault } from './vault';
import * as vaultApi from './vault';
import { inspectPaymentHold } from './payment-guard';
import { decodeWire, signWire } from './bmp-agent-wire';
import { acceptBmpOffer, acknowledgeBmpAcceptance, resolveBmpPaymentAgreement } from './bmp-agreement';

const { cases, now } = JSON.parse(
  readFileSync(new URL('../testdata/bmp-agent/positive.json', import.meta.url), 'utf8'),
);
const raw = (id: string) => Buffer.from(cases[id].envelopeHex, 'hex');
const wire = (id: string) => decodeWire(raw(id));
const history = (until: string) =>
  Object.keys(cases)
    .slice(0, Object.keys(cases).indexOf(until))
    .map((id) => ({ envelope: raw(id), receivedAt: now }));
const provider = wire('offer').payload.from.pubkey;
const policy = { providers: [provider], maxPerTxSats: 5000, maxPerDaySats: 10000, maxFeeSats: 100 };
function setPolicy(root: string, bmp: unknown) {
  const path = join(root, 'policy.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), bmp }));
}
function vault(n: number) {
  const root = mkdtempSync(join(tmpdir(), 'bmp-agree-'));
  const pick = spyOn(PrivateKey, 'fromRandom').mockImplementation(() => new PrivateKey(n));
  try {
    initVault(root);
  } finally {
    pick.mockRestore();
  }
  setPolicy(root, policy);
  return root;
}

test('C1 exact agreement and idempotent recovery with two isolated roles', async () => {
  const a = vault(1),
    b = vault(2);
  try {
    expect(() => resolveBmpPaymentAgreement(a, history('payment'), now)).toThrow(/local|stored/i);
    expect(Buffer.from(await acceptBmpOffer(a, wire('accept'), now, history('accept')))).toEqual(
      raw('accept'),
    );
    expect(Buffer.from(await acknowledgeBmpAcceptance(b, wire('ack'), now, history('ack')))).toEqual(
      raw('ack'),
    );
    const dec = spyOn(PrivateKey, 'fromWif');
    try {
      expect(Buffer.from(await acceptBmpOffer(a, wire('accept'), now, history('accept')))).toEqual(
        raw('accept'),
      );
      expect(Buffer.from(await acknowledgeBmpAcceptance(b, wire('ack'), now, history('ack')))).toEqual(
        raw('ack'),
      );
      expect(dec).not.toHaveBeenCalled();
    } finally {
      dec.mockRestore();
    }
    const terms = resolveBmpPaymentAgreement(a, history('payment'), now);
    expect(terms.offerHash).toBe(cases.offer.sha256);
    expect(terms.acceptHash).toBe(cases.accept.sha256);
    expect(terms.ackHash).toBe(cases.ack.sha256);
    expect(terms.terms).toEqual(wire('offer').payload.body.terms);
    expect(() => resolveBmpPaymentAgreement(a, history('ack'), now)).toThrow();
    expect(() => resolveBmpPaymentAgreement(b, history('payment'), now)).toThrow();
    expect(() => resolveBmpPaymentAgreement(a, history('payment'), now + 1001)).toThrow();
    for (const root of [a, b]) {
      expect(readFileSync(join(root, 'spends.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
      expect(existsSync(join(root, 'payment.lock'))).toBe(false);
    }
    const other = wire('accept');
    other.payload.messageId = 'ab'.repeat(16);
    await expect(acceptBmpOffer(a, other, now, history('accept'))).rejects.toThrow(/conflict/i);
  } finally {
    for (const root of [a, b]) rmSync(root, { recursive: true, force: true });
  }
});

test('signed wrong ACK recipient, pair and alternate valid acceptance cannot authorize payment', async () => {
  const a = vault(1);
  try {
    await acceptBmpOffer(a, wire('accept'), now, history('accept'));
    const rows = history('payment');
    expect(resolveBmpPaymentAgreement(a, rows, now).terms.priceSats).toBe(2500);
    for (const mutate of [
      (p: any) => {
        p.to.agentPin = 'aa'.repeat(32) + '.0';
      },
      (p: any) => {
        p.body.acceptHash = 'ab'.repeat(32);
      },
      (p: any) => {
        p.threadId = 'cc'.repeat(16);
      },
    ]) {
      const ack = wire('ack');
      mutate(ack.payload);
      const forged = {
        receivedAt: now,
        envelope: Buffer.from(signWire(ack, 'ACCEPT_ACK', new PrivateKey(2))),
      };
      expect(() => resolveBmpPaymentAgreement(a, [...rows.slice(0, -1), forged], now)).toThrow();
    }
    const changed = wire('accept');
    changed.payload.messageId = 'cd'.repeat(16);
    const alt = signWire(changed, 'ACCEPT', new PrivateKey(1));
    const ack = wire('ack');
    ack.payload.body.acceptHash = new Bun.CryptoHasher('sha256').update(alt).digest('hex');
    expect(() =>
      resolveBmpPaymentAgreement(
        a,
        [
          ...rows.slice(0, -2),
          { envelope: alt, receivedAt: now },
          { envelope: signWire(ack, 'ACCEPT_ACK', new PrivateKey(2)), receivedAt: now },
        ],
        now,
      ),
    ).toThrow(/local|stored/i);
  } finally {
    rmSync(a, { recursive: true, force: true });
  }
});

test('denials precede key loading; a kill during load retains a reservation but never signs', async () => {
  const a = vault(1),
    b = vault(2),
    load = spyOn(vaultApi, 'loadVault');
  try {
    await expect(acceptBmpOffer(b, wire('accept'), now, history('accept'))).rejects.toThrow(
      /principal|signer/i,
    );
    await expect(acknowledgeBmpAcceptance(b, wire('ack'), now + 501, history('ack'))).rejects.toThrow(
      /expired/i,
    );
    setPolicy(a, { ...policy, providers: [] });
    await expect(acceptBmpOffer(a, wire('accept'), now, history('accept'))).rejects.toThrow();
    setPolicy(a, { ...policy, maxPerTxSats: 2499 });
    await expect(acceptBmpOffer(a, wire('accept'), now, history('accept'))).rejects.toThrow();
    setPolicy(a, policy);
    writeFileSync(join(a, 'STOP_SPENDING'), '');
    await expect(acceptBmpOffer(a, wire('accept'), now, history('accept'))).rejects.toThrow(/STOP_SPENDING/);
    rmSync(join(a, 'STOP_SPENDING'));
    writeFileSync(join(a, 'payment.pending.json'), '{}');
    await expect(acceptBmpOffer(a, wire('accept'), now, history('accept'))).rejects.toThrow();
    rmSync(join(a, 'payment.pending.json'));
    expect(load).not.toHaveBeenCalled();
    load.mockRestore();
    const original = PrivateKey.fromWif.bind(PrivateKey);
    const race = spyOn(PrivateKey, 'fromWif').mockImplementation((...args) => {
      writeFileSync(join(a, 'STOP_SPENDING'), '');
      return original(...args);
    });
    const sign = spyOn(ECDSA, 'sign');
    try {
      await expect(acceptBmpOffer(a, wire('accept'), now, history('accept'))).rejects.toThrow(
        /STOP_SPENDING/,
      );
      expect(sign).not.toHaveBeenCalled();
      expect(inspectPaymentHold(a).pending).toBe('valid');
    } finally {
      race.mockRestore();
      sign.mockRestore();
    }
  } finally {
    load.mockRestore();
    for (const root of [a, b]) rmSync(root, { recursive: true, force: true });
  }
});

test('agreement cap includes previously authorized payment fees without counting agreement signatures', async () => {
  const a = vault(1);
  try {
    const row = { t: new Date().toISOString(), kind: 'bmp-agent-pay', asset: 'bsv', amount: 2, fee: 3 };
    writeFileSync(join(a, 'spends.jsonl'), JSON.stringify(row) + '\n');
    setPolicy(a, { ...policy, maxPerDaySats: 2504 });
    await expect(acceptBmpOffer(a, wire('accept'), now, history('accept'))).rejects.toThrow(/CAP/);
    setPolicy(a, { ...policy, maxPerDaySats: 2505 });
    expect(await acceptBmpOffer(a, wire('accept'), now, history('accept'))).toEqual(raw('accept'));
  } finally {
    rmSync(a, { recursive: true, force: true });
  }
});
