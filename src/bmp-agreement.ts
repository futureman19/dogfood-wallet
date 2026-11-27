import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

import { join } from 'node:path';
import { verifyBmpAgent } from './bmp-agent';
import { validateContext } from './bmp-agent-context';
import { decodeWire, prepareWire, signWire } from './bmp-agent-wire';
import { assertBmpRoot, readBmpPolicy, readBmpRecord, writeBmpRecord } from './bmp-storage';
import { withPaymentGuard } from './payment-guard';
import { loadVault, vaultPaths } from './vault';

export type BmpHistory = readonly { envelope: Uint8Array; receivedAt: number }[];
export type BmpPrincipal = { agentPin: string; pubkey: string; address: string };
export type BmpOfferTerms = {
  requestHash: string;
  priceSats: number;
  paymentAddress: string;
  acceptBefore: number;
  payBy: number;
  deliverBy: number;
  deliveryMime: string;
  maxDeliveryBytes: number;
  confirmationPolicy: string;
};
type Candidate = Pick<ReturnType<typeof prepareWire>, 'payload' | 'created' | 'expires'>;
type Entry = ReturnType<typeof decodeWire>;
function need(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const principal = ({ agentPin, pubkey, address }: BmpPrincipal): BmpPrincipal => ({
  agentPin,
  pubkey,
  address,
});
const rootCheck = assertBmpRoot;
export function bmpEnabled(root: string) {
  try {
    lstatSync(join(root, 'brc181.json'));
    throw new Error('BMP_BRC181_UNSUPPORTED');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  try {
    lstatSync(vaultPaths(root).kill);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  throw new Error('STOP_SPENDING');
}
function localPrincipal(root: string, p: BmpPrincipal) {
  // D1 binds the canonical compressed key to this exact mainnet address and the
  // signed request/offer binds agentPin. Never infer a PIN from an address.
  need(readFileSync(vaultPaths(root).address, 'utf8').trim() === p.address, 'BMP_LOCAL_PRINCIPAL');
}
function checkedHistory(history: BmpHistory, now: number) {
  need(Number.isSafeInteger(now) && now >= 0 && now <= 0xffffffff, 'integer');
  need(Array.isArray(history) && history.length > 0 && history.length <= 256, 'context-required');
  let total = 0,
    prior = -1;
  const rows = [] as { envelope: Buffer; receivedAt: number }[];
  for (const row of history) {
    const raw = row.envelope,
      at = row.receivedAt;
    need(raw instanceof Uint8Array && (total += raw.byteLength) <= 4 * 1024 * 1024, 'length');
    need(Number.isSafeInteger(at) && at >= 0 && at >= prior && at <= now, 'chronology');
    prior = at;
    rows.push({ envelope: Buffer.from(raw), receivedAt: at });
  }
  const last = rows.pop()!;
  // D1 authenticates all preceding rows at their local receive times, then the
  // final row in that context. Decode only those same immutable copies below.
  const verified = verifyBmpAgent(last.envelope, last.receivedAt, rows);
  return {
    entries: [...rows.map((row) => decodeWire(row.envelope)), verified],
    historyHash: hash(JSON.stringify([...rows, last].map(r => [hash(r.envelope), r.receivedAt]))),
  };
}
function select(entries: Entry[], kind: string, digest: string) {
  const e = entries.find((w) => w.action === kind && hash(w.envelope) === digest);
  need(e, 'reference');
  return e;
}
function stage(entries: Entry[], threadId: string, allowed: string[]) {
  for (const e of entries)
    if (e.action !== 'ADVERTISE') {
      need(e.payload.threadId === threadId, 'thread');
      need(allowed.includes(e.action), 'BMP_AGREEMENT_STAGE');
    }
}
function recordKey(role: 'requester' | 'provider', thread: string) {
  return `${role}-${hash(thread)}`;
}
function storedEnvelope(record: unknown): Buffer {
  need(
    record &&
      typeof record === 'object' &&
      'envelopeHex' in record &&
      typeof record.envelopeHex === 'string' &&
      /^(?:[a-f0-9]{2})+$/.test(record.envelopeHex),
    'BMP_LOCAL_RECORD',
  );
  return Buffer.from(record.envelopeHex, 'hex');
}
/** BMP payment rows use ordinary BSV accounting: amount is the price, fee is separate. */
export function readBmpDailyDebit(root: string, day = new Date()): number {
  rootCheck(root);
  let log: string;
  try {
    log = readFileSync(vaultPaths(root).log, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  const today = day.toISOString().slice(0, 10);
  let total = 0;
  for (const line of log.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    need(row && typeof row === 'object' && !Array.isArray(row), 'BMP_ACCOUNTING');
    if (row.kind !== 'bmp-agent-pay') continue;
    need(
      row.asset === 'bsv' &&
        Number.isSafeInteger(row.amount) &&
        row.amount > 0 &&
        Number.isSafeInteger(row.fee) &&
        row.fee > 0 &&
        typeof row.t === 'string' &&
        Number.isFinite(Date.parse(row.t)),
      'BMP_ACCOUNTING',
    );
    if (new Date(row.t).toISOString().slice(0, 10) === today) total += row.amount + row.fee;
    need(Number.isSafeInteger(total), 'BMP_ACCOUNTING');
  }
  return total;
}
function policyCheck(root: string, provider: BmpPrincipal, terms: BmpOfferTerms) {
  bmpEnabled(root);
  const p = readBmpPolicy(root);
  need(p.providers.includes(provider.pubkey), 'BMP_PROVIDER_POLICY');
  need(
    terms.priceSats <= p.maxPerTxSats &&
      readBmpDailyDebit(root) <= p.maxPerDaySats - terms.priceSats &&
      p.maxFeeSats > 0,
    'BMP_CAP',
  );
}
async function agree(
  root: string,
  action: 'ACCEPT' | 'ACCEPT_ACK',
  input: Candidate,
  now: number,
  history: BmpHistory,
) {
  rootCheck(root);
  return withPaymentGuard<Uint8Array>(root, 'bmp-agent-agree', async (guard) => {
    bmpEnabled(root);
    const w = prepareWire(input, action),
      { entries } = checkedHistory(history, now);
    need(w.created <= now + 300 && now <= w.expires, 'expired');
    const p = w.payload,
      requester = action === 'ACCEPT',
      thread = p.threadId;
    stage(entries, thread, requester ? ['REQUEST', 'OFFER'] : ['REQUEST', 'OFFER', 'ACCEPT']);
    validateContext(p, action, entries, now, w.expires);
    const offer = select(entries, 'OFFER', p.body.offerHash),
      terms: BmpOfferTerms = offer.payload.body.terms;
    const accepted = requester ? null : select(entries, 'ACCEPT', p.body.acceptHash);
    localPrincipal(root, p.from);
    policyCheck(root, offer.payload.from, terms);
    const key = recordKey(requester ? 'requester' : 'provider', thread),
      previous = readBmpRecord(root, key);
    if (previous !== null) {
      const raw = storedEnvelope(previous),
        existing = decodeWire(raw);
      need(
        existing.action === action &&
          existing.created === w.created &&
          existing.expires === w.expires &&
          prepareWire(existing, action).data.equals(w.data),
        'BMP_AGREEMENT_CONFLICT',
      );
      return raw;
    }
    // The caller cannot backdate the provider's first local selection with a
    // claimed receive time. Once persisted, exact duplicates use the old pair.
    need(now <= terms.acceptBefore && now <= (accepted ?? offer).expires, 'expired');
    guard.reserve({ asset: 'bsv', amount: 0, to: p.to.address, fee: 0 });
    writeBmpRecord(root, `selection-${hash(key)}`, {
      action,
      threadId: thread,
      offerHash: p.body.offerHash,
      acceptHash: p.body.acceptHash ?? null,
      templateHash: hash(Buffer.concat([w.prefix, w.data])),
      receivedAt: now,
    });
    bmpEnabled(root);
    const { key: signer } = loadVault(root);
    const envelope = Buffer.from(signWire(w, action, signer, undefined, undefined, () => bmpEnabled(root)));
    const acceptHash = accepted ? hash(accepted.envelope) : hash(envelope);
    writeBmpRecord(root, key, {
      threadId: thread,
      offerHash: p.body.offerHash,
      acceptHash,
      envelopeHex: envelope.toString('hex'),
    });
    guard.log({
      t: new Date().toISOString(),
      kind: 'bmp-agent-agree',
      asset: 'bsv',
      amount: 0,
      fee: 0,
      to: p.to.address,
      action,
      offerHash: p.body.offerHash,
      acceptHash,
    });
    return envelope;
  });
}
export function acceptBmpOffer(root: string, input: Candidate, now: number, history: BmpHistory) {
  return agree(root, 'ACCEPT', input, now, history);
}
export function acknowledgeBmpAcceptance(root: string, input: Candidate, now: number, history: BmpHistory) {
  return agree(root, 'ACCEPT_ACK', input, now, history);
}

/** Public evidence only; the payment signer must acquire the guard and recheck policy. */
export function resolveBmpPaymentAgreement(root: string, history: BmpHistory, now: number) {
  rootCheck(root);
  const { entries, historyHash } = checkedHistory(history, now),
    ack = entries[entries.length - 1]!;
  need(ack.action === 'ACCEPT_ACK', 'BMP_ACK_REQUIRED');
  // checkedHistory authenticated the ACK at its trusted local receipt time.
  const {
    threadId,
    body: { offerHash, acceptHash },
  } = ack.payload;
  stage(entries, threadId, ['REQUEST', 'OFFER', 'ACCEPT', 'ACCEPT_ACK']);
  const accept = select(entries, 'ACCEPT', acceptHash),
    offer = select(entries, 'OFFER', offerHash),
    terms: BmpOfferTerms = offer.payload.body.terms;
  need(now <= terms.payBy, 'expired');
  const requester = principal(accept.payload.from),
    provider = principal(offer.payload.from);
  localPrincipal(root, requester);
  const rec = readBmpRecord(root, recordKey('requester', threadId));
  need(
    rec &&
      typeof rec === 'object' &&
      'offerHash' in rec &&
      rec.offerHash === offerHash &&
      'acceptHash' in rec &&
      rec.acceptHash === acceptHash &&
      'threadId' in rec &&
      rec.threadId === threadId &&
      storedEnvelope(rec).equals(accept.envelope),
    'BMP_LOCAL_AGREEMENT',
  );
  return {
    entries,
    requester,
    provider,
    threadId: threadId as string,
    offerHash: offerHash as string,
    acceptHash: acceptHash as string,
    historyHash,
    ackHash: hash(ack.envelope),
    terms,
  };
}
