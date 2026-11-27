import { Transaction } from '@bsv/sdk';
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
/** Restricted offline Atomic BEEF V2: full direct parents and full subject, no BUMPs. */
export function decodeBmpBeef(base64: string) {
  need(typeof base64 === 'string' && base64.length <= MAX_BYTES * 2, 'atomic-beef');
  const bytes = Buffer.from(base64, 'base64');
  need(bytes.toString('base64') === base64 && bytes.length <= MAX_BYTES, 'atomic-beef');
  const c = new Cursor(bytes),
    parents: string[] = [];
  try {
    need(c.take(4).readUInt32LE() === 0x01010101, 'atomic-beef');
    const subject = Buffer.from(c.take(32)).reverse().toString('hex');
    need(c.take(4).readUInt32LE() === 0xefbe0002 && c.size() === 0, 'atomic-beef');
    const count = c.size();
    need(count >= 2 && count <= MAX_INPUTS + 1, 'atomic-beef');
    for (let i = 0; i < count; i++) {
      need(c.take(1)[0] === 0, 'atomic-beef');
      parents.push(c.transaction().toString('hex'));
    }
    need(c.pos === bytes.length, 'atomic-beef');
    const raw = parents.pop()!;
    need(parseBmpRaw(raw).id('hex') === subject, 'atomic-beef');
    return { raw, parents };
  } catch {
    throw new Error('atomic-beef');
  }
}
