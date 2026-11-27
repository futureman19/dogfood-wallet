// C2 offline shape boundary. The caller authenticates the agreement and authorizes key access.
import { Beef, LockingScript, P2PKH, PrivateKey, PublicKey, Spend, Transaction } from '@bsv/sdk';
import { strictP2pkhAddress } from './osp-address';
import { parseBmpRaw, decodeBmpBeef, need, MAX_BYTES, MAX_INPUTS, MAX_MONEY } from './bmp-payment-tx-wire';
export type BmpTxTerms = {
  offerHash: string;
  acceptHash: string;
  requesterPubkey: string;
  paymentAddress: string;
  priceSats: number;
};
export type BmpTxSource = { rawTx: string; txid: string; vout: number; satoshis: number; sequence?: number };
export type BmpTxFee = { feeSats: number; maxFeeSats: number };
export type BmpTxClaim = {
  offerHash: string;
  vout: number;
  paymentId?: string;
  txid?: string;
  amountSats?: number;
};
export type BmpTxVerified = { txid: string; paymentId: string; feeSats: number };
export type BmpTxSigned = BmpTxVerified & { rawTx: string; atomicBeef: string };
export type BmpTxPrepared = Readonly<{ feeSats: number; changeSats: number; outpoints: readonly string[] }>;

const FINAL = 0xffffffff,
  p2pkh = new P2PKH();
const uint = (n: number, max: number) => Number.isSafeInteger(n) && !Object.is(n, -0) && n >= 0 && n <= max;
const hash = (s: string) => typeof s === 'string' && s.length === 64 && !/[^0-9a-f]/.test(s);
function scripts(a: BmpTxTerms) {
  need(hash(a.offerHash), 'offer-hash');
  need(hash(a.acceptHash), 'commitment');
  need(
    uint(a.priceSats, MAX_MONEY) &&
      a.priceSats > 0 &&
      typeof a.paymentAddress === 'string' &&
      a.paymentAddress.length <= 35 &&
      strictP2pkhAddress(a.paymentAddress),
    'payee',
  );
  need(
    typeof a.requesterPubkey === 'string' &&
      a.requesterPubkey.length === 66 &&
      /^0[23][0-9a-f]+$/.test(a.requesterPubkey),
    'signer',
  );
  const key = PublicKey.fromString(a.requesterPubkey);
  need(key.validate() && key.toString() === a.requesterPubkey, 'signer');
  return {
    payer: p2pkh.lock(key.toAddress()),
    payee: p2pkh.lock(a.paymentAddress),
    commitment: LockingScript.fromHex('006a25424d504131' + a.acceptHash),
  };
}
function parents(raws: readonly string[]) {
  need(Array.isArray(raws) && raws.length <= MAX_INPUTS, 'encoding');
  const map = new Map<string, Transaction>();
  let size = 0;
  for (const raw of raws) {
    need(typeof raw === 'string' && (size += raw.length) <= MAX_BYTES * 2, 'encoding');
    const p = parseBmpRaw(raw),
      id = p.id('hex');
    need(!map.has(id), 'duplicate-parent');
    map.set(id, p);
  }
  return map;
}
export function verifyBmpPaymentTx(
  a: BmpTxTerms,
  raw: string,
  parentRaws: readonly string[],
  claim: BmpTxClaim,
): BmpTxVerified {
  need(claim.offerHash === a.offerHash, 'offer-hash');
  const s = scripts(a),
    tx = parseBmpRaw(raw),
    v = claim.vout;
  need(tx.lockTime === 0, 'locktime');
  const pay = tx.outputs[v];
  need(
    uint(v, FINAL) && pay?.satoshis === a.priceSats && pay.lockingScript.toHex() === s.payee.toHex(),
    'payee',
  );
  need(claim.amountSats === undefined || claim.amountSats === a.priceSats, 'payee');
  const others = tx.outputs.filter((_, i) => i !== v),
    commit = (o: typeof pay) => o.satoshis === 0 && o.lockingScript.toHex() === s.commitment.toHex();
  need(others.filter(commit).length === 1, 'commitment');
  const change = others.filter((o) => !commit(o));
  need(
    !change.length || (change.length === 1 && change[0].lockingScript.toHex() === s.payer.toHex()),
    'change',
  );
  const byId = parents(parentRaws),
    used = new Set<string>();
  let sum = 0;
  need(tx.inputs.length <= MAX_INPUTS, 'encoding');
  const coins = tx.inputs.map((i) => {
    const id = i.sourceTXID!,
      coin = byId.get(id)?.outputs[i.sourceOutputIndex];
    need(coin, 'missing-prevout');
    used.add(id);
    sum += coin.satoshis!;
    need(sum <= MAX_MONEY, 'money-range');
    return coin;
  });
  need(used.size === byId.size, 'unrelated-parent');
  const feeSats = sum - tx.outputs.reduce((n, o) => n + o.satoshis!, 0);
  need(feeSats > 0, 'fee');
  tx.inputs.forEach((i, j) => {
    const coin = coins[j];
    need(i.sequence === FINAL, 'sequence');
    need(coin.lockingScript.toHex() === s.payer.toHex(), 'prevout-script');
    const unlock = i.unlockingScript!,
      b = Buffer.from(unlock.toBinary()),
      n = b[0];
    need(n >= 2 && n <= 75 && b[n + 1] === 33 && b.length === n + 35, 'scriptsig');
    need(b[n] === 0x41, 'sighash');
    need(b.subarray(n + 2).toString('hex') === a.requesterPubkey, 'signer');
    // SDK Spend enforces strict DER and low-S and authenticates every output.
    try {
      need(
        new Spend({
          sourceTXID: i.sourceTXID!,
          sourceOutputIndex: i.sourceOutputIndex,
          sourceSatoshis: coin.satoshis!,
          lockingScript: coin.lockingScript,
          transactionVersion: tx.version,
          otherInputs: tx.inputs.filter((_, k) => k !== j),
          outputs: tx.outputs,
          inputIndex: j,
          unlockingScript: unlock,
          inputSequence: FINAL,
          lockTime: 0,
        }).validate(),
        'signature',
      );
    } catch {
      throw new Error('signature');
    }
  });
  const txid = tx.id('hex'),
    paymentId = `${txid}.${v}`;
  need(claim.txid === undefined || claim.txid === txid, 'payment-id');
  need(claim.paymentId === undefined || claim.paymentId === paymentId, 'payment-id');
  return { txid, paymentId, feeSats };
}
const prepared = new WeakMap<BmpTxPrepared, { tx: Transaction; a: BmpTxTerms; parents: string[] }>();
/** Keyless preflight/build. The mutable SDK transaction never escapes. */
export function buildBmpPaymentTx(
  terms: BmpTxTerms,
  sources: readonly BmpTxSource[],
  policy: BmpTxFee,
): BmpTxPrepared {
  const a = { ...terms },
    s = scripts(a),
    { feeSats, maxFeeSats } = policy;
  need(uint(maxFeeSats, MAX_MONEY) && uint(feeSats, maxFeeSats) && feeSats > 0, 'fee');
  need(Array.isArray(sources) && sources.length > 0 && sources.length <= MAX_INPUTS, 'empty-tx');
  const tx = new Transaction(1, [], [], 0),
    points = new Set<string>(),
    raws = new Map<string, string>(),
    byId = new Map<string, Transaction>();
  let sum = 0,
    size = 0;
  for (const { rawTx, txid, vout, satoshis, sequence } of sources) {
    need(sequence === undefined || sequence === FINAL, 'sequence');
    need(hash(txid) && uint(vout, FINAL), 'missing-prevout');
    const point = `${txid}.${vout}`;
    need(!points.has(point), 'duplicate-input');
    points.add(point);
    let parent = byId.get(txid);
    if (!parent) {
      need(typeof rawTx === 'string' && (size += rawTx.length) <= MAX_BYTES * 2, 'encoding');
      parent = parseBmpRaw(rawTx);
      need(parent.id('hex') === txid, 'missing-prevout');
      byId.set(txid, parent);
      raws.set(txid, rawTx);
    } else need(raws.get(txid) === rawTx, 'missing-prevout');
    const coin = parent.outputs[vout];
    need(coin, 'missing-prevout');
    need(uint(satoshis, MAX_MONEY) && satoshis === coin.satoshis, 'prevout-value');
    need(coin.lockingScript.toHex() === s.payer.toHex(), 'prevout-script');
    sum += satoshis;
    need(sum <= MAX_MONEY, 'money-range');
    tx.addInput({ sourceTXID: txid, sourceTransaction: parent, sourceOutputIndex: vout, sequence: FINAL });
  }
  const changeSats = sum - a.priceSats - feeSats;
  need(changeSats >= 0, 'insufficient-value');
  tx.addOutput({ satoshis: a.priceSats, lockingScript: s.payee });
  tx.addOutput({ satoshis: 0, lockingScript: s.commitment });
  if (changeSats) tx.addOutput({ satoshis: changeSats, lockingScript: s.payer });
  // Reserve space for base64 evidence and BMP JSON fields before any key access.
  need(size / 2 + tx.inputs.length * 150 + raws.size + 256 <= 47000, 'encoding');
  const handle = Object.freeze({ feeSats, changeSats, outpoints: Object.freeze([...points]) });
  prepared.set(handle, { tx, a, parents: [...raws.values()] });
  return handle;
}
/** Internal explicit-key primitive: caller must reserve before signing. */
export async function signBmpPaymentTx(
  handle: BmpTxPrepared,
  key: PrivateKey,
  beforeSign: () => void,
  persistSigned?: (rawTx: string) => void,
): Promise<BmpTxSigned> {
  const p = prepared.get(handle);
  need(p, 'preflight');
  const { tx, a, parents: raws } = p;
  need(key.toPublicKey().toString() === a.requesterPubkey, 'signer');
  prepared.delete(handle);
  for (const i of tx.inputs) i.unlockingScriptTemplate = p2pkh.unlock(key, 'all', false);
  beforeSign();
  await tx.sign();
  const rawTx = tx.toHex();
  persistSigned?.(rawTx);
  const claim = { offerHash: a.offerHash, vout: 0 };
  const result = verifyBmpPaymentTx(a, rawTx, raws, claim);
  need(result.feeSats === handle.feeSats, 'fee');
  const bundle = new Beef();
  for (const raw of [...raws, rawTx]) bundle.mergeRawTx(Buffer.from(raw, 'hex'));
  const atomicBeef = Buffer.from(bundle.toBinaryAtomic(result.txid)).toString('base64');
  verifyBmpPaymentBeef(a, atomicBeef, { ...claim, paymentId: result.paymentId });
  return { ...result, rawTx, atomicBeef };
}
/** Verifies shape and full direct parents, not SPV, mined status or double-spend status. */
export function verifyBmpPaymentBeef(a: BmpTxTerms, base64: string, claim: BmpTxClaim): BmpTxVerified {
  const { raw, parents } = decodeBmpBeef(base64);
  return verifyBmpPaymentTx(a, raw, parents, claim);
}
