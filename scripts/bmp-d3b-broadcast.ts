// Build-stage library only. The runner supplies a transport that rechecks unlock and
// killfiles immediately before dispatch. Never import a fallback or acquire fetch here.
import { readBmpRecord, writeBmpRecord } from '../src/bmp-storage';
import { MAX_BYTES, need, parseBmpRaw } from '../src/bmp-payment-tx-wire';

export type BroadcastJournal = Readonly<{ root: string; txid: string; rawTx: string }>;
const BASE = 'https://api.whatsonchain.com/v1/bsv/main/tx';
// Fixed per private run root, NOT keyed by txid: a different payment is also excluded.
const INTENT = 'broadcast-' + '0'.repeat(64);
const TIMEOUT_MS = 5000;

async function exchange(request: typeof fetch, url: string, init: RequestInit, limit: number) {
  const controller = new AbortController();
  const end = performance.now() + TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('DEADLINE')); }, TIMEOUT_MS);
  });
  async function run() {
    const response = await request(url, { ...init, redirect: 'error', credentials: 'omit', signal: controller.signal });
    need(!controller.signal.aborted && response.ok && !response.redirected && response.body, 'RESPONSE');
    const length = response.headers.get('content-length');
    need(length === null || (/^\d+$/.test(length) && Number(length) <= limit), 'RESPONSE_SIZE');
    const reader = response.body.getReader();
    const bytes = Buffer.alloc(limit);
    let size = 0;
    try {
      while (true) {
        need(!controller.signal.aborted && performance.now() < end, 'DEADLINE');
        const {done,value} = await reader.read();
        if (done) break;
        need(value.byteLength <= limit - size, 'RESPONSE_SIZE');
        bytes.set(value, size);
        size += value.byteLength;
      }
      need(performance.now() < end, 'DEADLINE');
      return bytes.toString('utf8', 0, size);
    } finally { reader.releaseLock(); }
  }
  try { return await Promise.race([run(), deadline]); }
  finally { clearTimeout(timer); controller.abort(); }
}

/** Bind only the reviewed D2R result and the retained run root. Returns a no-arg
 * single POST capability and an explicit read-only recovery method. An ACK or
 * exact WoC raw readback is not confirmation, independent proof, or a hold release. */
export function createBroadcast(request: typeof fetch, {root, txid, rawTx}: BroadcastJournal, beforeDispatch:()=>void=()=>{}) {
  need(typeof request === 'function', 'MISSING_TRANSPORT');
  need(parseBmpRaw(rawTx).id('hex') === txid, 'PAYMENT_TXID');
  function persisted() {
    const record = readBmpRecord(root, INTENT) as { txid?: unknown; rawTx?: unknown } | null;
    need(record?.txid === txid && record.rawTx === rawTx, 'BROADCAST_INTENT_MISMATCH');
    return record.rawTx;
  }
  let used = false;
  async function post() {
    need(!used, 'BROADCAST_ALREADY_ATTEMPTED');
    used = true;
    // Exclusive no-replace publication of a file-fsynced intent; POSIX also syncs
    // the directory. Keep forever, even on kill/timeout/failed ACK persistence.
    writeBmpRecord(root, INTENT, {txid, rawTx});
    const body = JSON.stringify({ txhex: persisted() });
    try {
      beforeDispatch();
      const text = await exchange(request, BASE+'/raw', {
        method: 'POST', headers: {'Content-Type':'application/json'}, body,
      }, 1024);
      need(JSON.parse(text) === txid, 'ACK_MISMATCH');
      writeBmpRecord(root, 'ack-'+txid, {txid});
      return txid;
    } catch { throw new Error('AMBIGUOUS_PAYMENT_BROADCAST: '+txid); }
  }
  async function recover() {
    const expected = persisted();
    const text = await exchange(request, BASE+'/'+txid+'/hex', {method:'GET'}, MAX_BYTES*2+2);
    need(text.trim() === expected, 'PAYMENT_NOT_OBSERVED');
    return txid;
  }
  return Object.assign(post, {recover});
}
