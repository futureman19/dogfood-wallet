import { ATOMIC_BEEF, BEEF_V1, Beef, BeefTx, MerklePath, Transaction, Utils } from '@bsv/sdk';
export const MAX_MONEY = 2100000000000000,
  MAX_BYTES = 65535,
  MAX_INPUTS = 256;
export function need(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
// Check lengths/counts before SDK parsing, including canonical CompactSize, no
// truncation/trailing bytes, and uint64 money range before conversion to Number.
class Cursor {
  pos = 0;
  constructor(readonly bytes: Buffer) {}
  take(n: number) {
    need(n <= this.bytes.length - this.pos, 'encoding');
    const start = this.pos;
    this.pos += n;
    return this.bytes.subarray(start, this.pos);
  }
  size() {
    const tag = this.take(1)[0];
    if (tag < 253) return tag;
    const n =
      tag === 253
        ? this.take(2).readUInt16LE()
        : tag === 254
          ? this.take(4).readUInt32LE()
          : Number(this.take(8).readBigUInt64LE());
    need(Number.isSafeInteger(n) && n >= (tag === 253 ? 253 : tag === 254 ? 65536 : 0x100000000), 'encoding');
    return n;
  }
  transaction() {
    const start = this.pos;
    this.take(4);
    const ins = this.size();
    need(ins > 0, 'empty-tx');
    need(ins <= (this.bytes.length - this.pos) / 41, 'encoding');
    const points = new Set<string>();
    for (let i = 0; i < ins; i++) {
      const point = this.take(36).toString('hex');
      need(!points.has(point), 'duplicate-input');
      points.add(point);
      this.take(this.size());
      this.take(4);
    }
    const outs = this.size();
    need(outs > 0, 'empty-tx');
    need(outs <= (this.bytes.length - this.pos) / 9, 'encoding');
    let total = 0n;
    for (let i = 0; i < outs; i++) {
      total += this.take(8).readBigUInt64LE();
      this.take(this.size());
    }
    need(total <= BigInt(MAX_MONEY), 'money-range');
    this.take(4);
    return this.bytes.subarray(start, this.pos);
  }
}
export function parseBmpRaw(raw: string) {
  need(
    typeof raw === 'string' && raw.length <= MAX_BYTES * 2 && raw.length % 2 === 0 && !/[^0-9a-f]/.test(raw),
    'encoding',
  );
  const c = new Cursor(Buffer.from(raw, 'hex'));
  c.transaction();
  need(c.pos === c.bytes.length, 'encoding');
  return Transaction.fromHex(raw);
}
// A bounded subset of BRC-74. Validate framing before SDK allocation/root work.
const MAX_PROOF_BYTES = 16384,
  MAX_NODES = 512,
  MAX_DEPTH = 32;
function readPath(c: Cursor) {
  const start = c.pos;
  need(c.size() <= 0xffffffff, 'merkle-path');
  const depth = c.take(1)[0];
  need(depth > 0 && depth <= MAX_DEPTH, 'merkle-path');
  let nodes = 0;
  for (let level = 0; level < depth; level++) {
    const count = c.size();
    need((level > 0 || count > 0) && (nodes += count) <= MAX_NODES, 'merkle-path');
    let last = -1;
    for (let i = 0; i < count; i++) {
      const offset = c.size(),
        flags = c.take(1)[0];
      need(offset > last && offset < 2 ** (depth - level), 'merkle-path');
      last = offset;
      need(flags === 0 || (flags === 1 && offset % 2 === 1) || (flags === 2 && level === 0), 'merkle-path');
      if (flags !== 1) c.take(32);
    }
  }
  need(c.pos - start <= MAX_PROOF_BYTES, 'merkle-path');
  const bytes = c.bytes.subarray(start, c.pos);
  const proof = MerklePath.fromBinary(Uint8Array.from(bytes));
  need(proof.toHex() === bytes.toString('hex'), 'merkle-path');
  return proof;
}
export function bindsParent(path: MerklePath, id: string) {
  return (
    path.path[0].filter((n) => n.hash === id).length === 1 &&
    path.path[0].some((n) => n.hash === id && n.txid === true)
  );
}
export function parseParentPath(hex: string) {
  try {
    need(
      typeof hex === 'string' &&
        hex.length <= MAX_PROOF_BYTES * 2 &&
        hex.length % 2 === 0 &&
        !/[^0-9a-f]/.test(hex),
      'merkle-path',
    );
    const c = new Cursor(Buffer.from(hex, 'hex')),
      path = readPath(c);
    need(c.pos === c.bytes.length, 'merkle-path');
    return path;
  } catch {
    throw new Error('merkle-path');
  }
}
// Use the SDK V1 entry writer with explicit assignments. toBinaryAtomic() sorts
// incomplete evidence by proven status, which can move a parent AFTER the subject.
export function encodeBmpBeef(bundle: Beef, raw: string, subject: string) {
  bundle.txs.push(BeefTx.fromRawTx(Buffer.from(raw, 'hex')));
  const writer = new Utils.Writer();
  writer.writeUInt32LE(ATOMIC_BEEF);
  writer.writeReverse([...Buffer.from(subject, 'hex')]);
  bundle.toWriter(writer);
  return Buffer.from(writer.toArray()).toString('base64');
}
/** Restricted offline Atomic V1: full direct parents, optional parent BUMPs, unproven subject. */
export function decodeBmpBeef(base64: string) {
  need(typeof base64 === 'string' && base64.length <= MAX_BYTES * 2, 'atomic-beef');
  const bytes = Buffer.from(base64, 'base64');
  need(bytes.toString('base64') === base64 && bytes.length <= MAX_BYTES, 'atomic-beef');
  const c = new Cursor(bytes),
    parents: string[] = [];
  try {
    need(c.take(4).readUInt32LE() === ATOMIC_BEEF, 'atomic-beef');
    const subject = Buffer.from(c.take(32)).reverse().toString('hex');
    need(c.take(4).readUInt32LE() === BEEF_V1, 'atomic-beef');
    const n = c.size();
    need(n <= MAX_INPUTS, 'atomic-beef');
    const paths = Array.from({ length: n }, () => readPath(c)),
      used = new Set<number>();
    const count = c.size();
    need(count >= 2 && count <= MAX_INPUTS + 1, 'atomic-beef');
    const positions = new Map<string, number>(),
      entries: Transaction[] = [];
    for (let i = 0; i < count; i++) {
      const raw = c.transaction().toString('hex'),
        tx = Transaction.fromHex(raw),
        id = tx.id('hex');
      need(!positions.has(id), 'atomic-beef');
      positions.set(id, i);
      entries.push(tx);
      parents.push(raw);
      const flag = c.take(1)[0];
      need(flag === 0 || (flag === 1 && i < count - 1), 'atomic-beef');
      if (flag) {
        const index = c.size();
        need(index < n && bindsParent(paths[index], id), 'atomic-beef');
        used.add(index);
      }
    }
    need(c.pos === bytes.length && used.size === n && positions.get(subject) === count - 1, 'atomic-beef');
    entries.forEach((tx, i) =>
      need(
        tx.inputs.every((input) => (positions.get(input.sourceTXID!) ?? -1) < i),
        'atomic-beef',
      ),
    );
    return { raw: parents.pop()!, parents };
  } catch {
    throw new Error('atomic-beef');
  }
}
