import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bmpEnabled, readBmpDailyDebit, resolveBmpPaymentAgreement, type BmpHistory } from './bmp-agreement';
import { decodeWire, prepareWire, signWire } from './bmp-agent-wire';
import { validateContext } from './bmp-agent-context';
import { assertBmpRoot, readBmpPolicy, readBmpRecord, writeBmpRecord } from './bmp-storage';
import {
  buildBmpPaymentTx,
  signBmpPaymentTx,
  verifyBmpPaymentBeef,
  type BmpTxSource,
  type BmpTxFee,
  type BmpTxSigned,
} from './bmp-payment-tx';
import { withPaymentGuard } from './payment-guard';
import { loadVault } from './vault';

export type BmpPaymentSource = BmpTxSource;
export type BmpPaymentResult = BmpTxSigned & { status: 'signed-not-broadcast'; envelopeHex: string };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function need(v: unknown, reason: string): asserts v {
  if (!v) throw new Error(reason);
}
function matchingLogs(root: string, pair: string) {
  let text: string;
  try {
    text = readFileSync(join(root, 'spends.jsonl'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return text
    .split('\n')
    .filter((s) => s.trim())
    .map((s) => JSON.parse(s))
    .filter((r) => r.kind === 'bmp-agent-pay' && r.pair === pair);
}
/** Live controller profile only: base D2R authenticates ACK freshness at receipt. */
export function assertBmpLivePayWindow(notBefore: number, payBy: number, ackExpires: number): void {
  const at = Math.floor(Date.now() / 1000);
  need(at >= notBefore, 'clock rollback');
  need(at <= payBy && at <= ackExpires, 'expired');
}
/** No transport. Without a controller, the injected local Unix time remains authoritative. */
export async function prepareBmpPayment(
  root: string,
  history: BmpHistory,
  now: number,
  sources: readonly BmpPaymentSource[],
  feePolicy: BmpTxFee,
  extraGate?: () => void,
): Promise<BmpPaymentResult> {
  assertBmpRoot(root);
  return withPaymentGuard(root, 'bmp-agent-pay', async (guard) => {
    bmpEnabled(root);
    const a = resolveBmpPaymentAgreement(root, history, now),
      { offerHash, acceptHash, requester, provider, threadId, ackHash } = a;
    const entries = a.entries;
    const { priceSats, paymentAddress } = a.terms,
      terms = { offerHash, acceptHash, requesterPubkey: requester.pubkey, paymentAddress, priceSats };
    const fee = { feeSats: feePolicy.feeSats, maxFeeSats: feePolicy.maxFeeSats };
    const handle = buildBmpPaymentTx(terms, sources, fee),
      { feeSats, outpoints } = handle,
      debit = priceSats + feeSats;
    const pair = digest(offerHash + acceptHash);
    const prior = readBmpRecord(root, `payment-${pair}`) as {
      fingerprint: string;
      created: number;
      expires: number;
      resultHash: string;
      result: BmpPaymentResult;
    } | null;
    const prefix = {
      profile: 'bmp-agent/1',
      messageId: digest('BMP PAYMENT ' + pair).slice(0, 32),
      threadId,
      from: requester,
      to: provider,
    };
    const created = prior ? prior.created : now, expires = created + 86400;
    need(!prior || (prior.expires === expires && created <= now), 'BMP_RECORD');
    const fingerprint = digest(JSON.stringify(['BMP-PAYMENT-V1', a.historyHash, terms, prefix, outpoints,
      handle.parentProofs, fee, created, expires]));
    const wire = (txid: string, atomicBeef?: string) =>
      prepareWire(
        {
          ...prefix,
          body: { offerHash, txid, vout: 0, amountSats: priceSats, ...(atomicBeef ? { atomicBeef } : {}) },
        },
        'PAYMENT',
        created,
        expires,
      );
    const placeholder = wire('00'.repeat(32));
    validateContext(placeholder.payload, 'PAYMENT', entries, now, expires);
    const logs = matchingLogs(root, pair);
    const intent = readBmpRecord(root, `intent-${pair}`) as { fingerprint: string; id: string } | null;
    const claims = outpoints.map(
      (point) => readBmpRecord(root, `coin-${digest(point)}`) as { pair: string } | null,
    );
    let chargedDay: string | undefined;
    if (prior) {
      need(
        prior.fingerprint === fingerprint &&
          intent?.fingerprint === fingerprint &&
          claims.every((c) => c?.pair === pair),
        'BMP_RETRY_CONFLICT',
      );
      const r = prior.result,
        row = logs[0];
      need(
        logs.length === 1 &&
          row.paymentId === intent.id &&
          row.resultHash === prior.resultHash &&
          prior.resultHash === digest(JSON.stringify(r)) &&
          row.amount === priceSats &&
          row.fee === feeSats &&
          row.status === 'signed-not-broadcast',
        'BMP_ACCOUNTING',
      );
      need(r.status === row.status && r.feeSats === feeSats && r.paymentId === `${r.txid}.0`, 'BMP_RECORD');
      const expected = wire(r.txid, r.atomicBeef),
        stored = decodeWire(Buffer.from(r.envelopeHex, 'hex'));
      need(
        stored.action === 'PAYMENT' &&
          stored.created === created &&
          stored.expires === expires &&
          prepareWire(stored, 'PAYMENT').data.equals(expected.data),
        'BMP_RECORD',
      );
      const checked = verifyBmpPaymentBeef(terms, r.atomicBeef, {
        offerHash,
        txid: r.txid,
        vout: 0,
        paymentId: r.paymentId,
      });
      const signed = readBmpRecord(root, `signed-${pair}`) as { rawTx: string; fingerprint: string; created: number; expires: number } | null;
      need(checked.feeSats === feeSats && signed?.rawTx === r.rawTx &&
        signed.fingerprint === fingerprint && signed.created === created && signed.expires === expires, 'BMP_RECORD');
      chargedDay = new Date(row.t).toISOString().slice(0, 10);
    } else
      need(
        !intent && !logs.length && claims.every((c) => c === null) && !readBmpRecord(root, `signed-${pair}`),
        'BMP_PRIOR_EXPOSURE',
      );
    function gate() {
      // A synchronous controller may veto, never substitute for local policy.
      need(extraGate?.() === undefined, 'BMP_GATE_MUST_BE_SYNCHRONOUS');
      bmpEnabled(root);
      const p = readBmpPolicy(root),
        day = new Date(),
        credit = chargedDay === day.toISOString().slice(0, 10) ? debit : 0;
      need(
        p.providers.includes(provider.pubkey) &&
          feeSats <= p.maxFeeSats &&
          Number.isSafeInteger(debit) &&
          debit <= p.maxPerTxSats &&
          readBmpDailyDebit(root, day) - credit <= p.maxPerDaySats - debit,
        'BMP_POLICY',
      );
      if (extraGate) assertBmpLivePayWindow(now, a.terms.payBy, entries[entries.length - 1].expires);
    }
    gate();
    if (prior) return prior.result;
    guard.reserve({ asset: 'bsv', amount: priceSats, fee: feeSats, to: paymentAddress });
    writeBmpRecord(root, `intent-${pair}`, {
      id: guard.id,
      fingerprint,
      threadId,
      offerHash,
      acceptHash,
      ackHash,
      provider: provider.pubkey,
      paymentAddress,
      priceSats,
      feeSats,
      outpoints,
    });
    for (const point of outpoints) writeBmpRecord(root, `coin-${digest(point)}`, { point, pair });
    gate();
    const { key } = loadVault(root);
    const tx = await signBmpPaymentTx(handle, key, gate, (rawTx) =>
      writeBmpRecord(root, `signed-${pair}`, { fingerprint, created, expires, rawTx }),
    );
    const w = wire(tx.txid, tx.atomicBeef);
    const envelopeHex = Buffer.from(signWire(w, 'PAYMENT', key, undefined, undefined, gate)).toString('hex');
    const result: BmpPaymentResult = { ...tx, status: 'signed-not-broadcast', envelopeHex };
    const resultHash = digest(JSON.stringify(result));
    writeBmpRecord(root, `payment-${pair}`, { fingerprint, created, expires, resultHash, result });
    guard.log({
      t: new Date().toISOString(),
      kind: 'bmp-agent-pay',
      asset: 'bsv',
      amount: priceSats,
      fee: feeSats,
      to: paymentAddress,
      status: result.status,
      txid: tx.txid,
      bmpPaymentId: tx.paymentId,
      pair,
      resultHash,
    });
    return result;
  });
}
