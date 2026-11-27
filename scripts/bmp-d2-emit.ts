// Private fixture producer for bmp-d2-interop.py; stdout is the direct SDK result.
import { PrivateKey, Transaction } from '@bsv/sdk';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeWire } from '../src/bmp-agent-wire';
import { acceptBmpOffer } from '../src/bmp-agreement';
import { prepareBmpPayment } from '../src/bmp-payment';
import { initVault } from '../src/vault';

const mode = process.argv[2];
if (!['missing', 'valid', 'wrong-root', 'wrong-height', 'missing-fee99'].includes(mode) || !process.env.TMPDIR)
  throw Error('Use bmp-d2-interop.py');
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../testdata/${name}.json`, import.meta.url), 'utf8'));
const v = fixture('bmp-agent/positive');
const wire = (id: string) => Buffer.from(v.cases[id].envelopeHex, 'hex');
const history = ['requester-ad', 'provider-ad', 'request', 'offer', 'accept', 'ack']
  .map(id => ({ envelope: wire(id), receivedAt: v.now }));
const parents: string[] = fixture('bmp-payment-positive').cases[0].parents;
const sha = (data: Buffer) => createHash('sha256').update(data).digest();
const digest = (data: Buffer) => sha(sha(data));
const leaves = [digest(Buffer.from(mode === 'wrong-root' ? 'other coinbase' : 'coinbase')),
  ...parents.map(raw => digest(Buffer.from(raw, 'hex'))), digest(Buffer.from('fourth'))];
const path = Buffer.concat([Buffer.from([mode === 'wrong-height' ? 1 : 101, 2, 4]),
  ...leaves.flatMap((leaf, i) => [Buffer.from([i, i === 1 || i === 2 ? 2 : 0]), leaf]), Buffer.from([0])]);
const sources = parents.map((rawTx, i) => {
  const tx = Transaction.fromHex(rawTx), vout = i === 0 ? 1 : 0;
  return { rawTx, txid: tx.id('hex'), vout, satoshis: tx.outputs[vout].satoshis!,
    ...(mode.startsWith('missing') ? {} : { merklePathHex: path.toString('hex') }) };
});
const offline = (): never => { throw Error('offline probe: fetch prohibited'); };
globalThis.fetch = Object.assign(offline, { preconnect: offline });
const root = mkdtempSync(join(process.env.TMPDIR, 'vault-'));
process.env.DOGFOOD_WALLET_DIR = root;
try {
  // Public scalar 1 belongs only to the published, synthetic agreement.
  const original = PrivateKey.fromRandom;
  try {
    PrivateKey.fromRandom = () => new PrivateKey(1);
    initVault(root);
  } finally { PrivateKey.fromRandom = original; }
  const policy = join(root, 'policy.json');
  writeFileSync(policy, JSON.stringify({ ...JSON.parse(readFileSync(policy, 'utf8')), bmp: {
    providers: [decodeWire(wire('offer')).payload.from.pubkey], maxPerTxSats: 2600,
    maxPerDaySats: 2600, maxFeeSats: 100,
  } }));
  await acceptBmpOffer(root, decodeWire(wire('accept')), v.now, history.slice(0, 4));
  console.log(JSON.stringify(await prepareBmpPayment(root, history, v.now + 601, sources, { feeSats: mode === 'missing-fee99' ? 99 : 100, maxFeeSats: 100 })));
} finally { rmSync(root, { recursive: true, force: true }); }
