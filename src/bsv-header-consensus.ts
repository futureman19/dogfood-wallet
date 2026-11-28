import { Hash } from "@bsv/sdk";

const U256 = 1n << 256n, LIMIT = (1n << 224n) - 1n, LIMIT_BITS = 0x1d00ffff;
const GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
const pins = new Map([
  [478559, "000000000000000000651ef99cb9fcbe0dadde1d424bd9f15ff20136191a5eec"],
  [556767, "000000000000000001d956714215d96ffc00e0afda4cd0a96c96f8d802b1662b"],
]);
export class HeaderError extends Error {
  constructor(readonly kind: "invalid" | "insufficient-context" | "future", reason: string) { super(reason); }
}
function invalid(reason: string): never { throw new HeaderError("invalid", reason); }
function missing(): never { throw new HeaderError("insufficient-context", "insufficient-context"); }

export function compact(target: bigint): number {
  if (target < 0n || target >= U256) throw new RangeError("unsigned 256-bit target required");
  if (!target) return 0;
  let size = Math.ceil(target.toString(16).length / 2);
  let mantissa = Number(target >> BigInt(8 * (size - 3)));
  if (mantissa >= 0x800000) { mantissa >>>= 8; size++; }
  return size * 0x1000000 + mantissa;
}
/** Magnitude checks are separate from contextual exact-word comparison. */
const uint32 = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
function decodeTarget(bits: number, reject: (reason: string) => never): bigint {
  if (!uint32(bits)) reject("compact-word");
  const t = BigInt(bits & 0x7fffff) << BigInt(8 * ((bits >>> 24) - 3));
  if (!t) reject("zero-target");
  if (bits & 0x800000) reject("negative-target");
  if (t >= U256) reject("overflow-target");
  if (t > LIMIT) reject("above-limit");
  return t;
}
export function targetOf(bits: number): bigint { return decodeTarget(bits, invalid); }
export function checkWork(hash: bigint, bits: number, expected: number): void {
  decodeTarget(expected, missing);
  const target = targetOf(bits);
  if (bits !== expected) invalid("unexpected-bits");
  if (typeof hash !== "bigint" || hash < 0n || hash > target) invalid("insufficient-pow");
}
export function blockProof(bits: number): bigint { return U256 / (targetOf(bits) + 1n); }
export function parseHeader(raw: Uint8Array) {
  if (!(raw instanceof Uint8Array) || raw.length !== 80) invalid("header-length");
  const b = Buffer.from(raw);
  const display = (bytes: Uint8Array) => Buffer.from(bytes).reverse().toString("hex");
  return Object.freeze({ hash: display(Uint8Array.from(Hash.hash256(Array.from(b)))), version: b.readInt32LE(),
    previous: display(b.subarray(4, 36)), merkleRoot: display(b.subarray(36, 68)),
    time: b.readUInt32LE(68), bits: b.readUInt32LE(72), nonce: b.readUInt32LE(76) });
}
/** Already validated branch. Never deserialize these fields as trusted state. */
export interface BranchNode {
  readonly header: ReturnType<typeof parseHeader>;
  readonly height: number;
  readonly chainwork: bigint;
  readonly parent?: BranchNode;
}
function requireContext(n: BranchNode | undefined): asserts n is BranchNode {
  if (!n?.header || !Number.isSafeInteger(n.height) || n.height < 0 ||
      typeof n.chainwork !== "bigint" || n.chainwork <= 0n ||
      !uint32(n.header.time) || !uint32(n.header.bits) || !n.header.hash || !n.header.previous) missing();
}
function back(n: BranchNode, steps: number): BranchNode {
  requireContext(n);
  for (let i = 0; i < steps; i++) {
    const p = n.parent;
    requireContext(p);
    if (p.height !== n.height - 1 || p.header.hash !== n.header.previous) missing();
    n = p;
  }
  return n;
}
export function medianTime(n: BranchNode): number {
  requireContext(n);
  const count = Math.min(n.height + 1, 11), times = [n.header.time];
  for (let i = 1; i < count; i++) { n = back(n, 1); times.push(n.header.time); }
  if (n.height === 0 && n.header.hash !== GENESIS) missing();
  return times.sort((a,b) => a-b)[count >> 1];
}
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low,n));
const capped = (t: bigint) => compact(t > LIMIT ? LIMIT : t);
export function epochBits(bits: number, seconds: number): number {
  if (!Number.isSafeInteger(seconds)) missing();
  return capped(decodeTarget(bits, missing) * BigInt(clamp(seconds, 302400, 4838400)) / 1209600n);
}
export function emergencyBits(bits: number, elapsedMtp: number): number {
  if (!Number.isSafeInteger(elapsedMtp)) missing();
  const t = decodeTarget(bits, missing);
  return elapsedMtp < 43200 ? bits : capped(t + (t >> 2n));
}
/** Comparison order matters when timestamps tie; preserve selected block identity. */
export function suitable(end: BranchNode): BranchNode {
  let a = back(end,2), b = back(end,1), c = end;
  if (a.header.time > c.header.time) [a,c] = [c,a];
  if (a.header.time > b.header.time) [a,b] = [b,a];
  if (b.header.time > c.header.time) [b,c] = [c,b];
  return b;
}
export function cwBits(first: BranchNode, last: BranchNode): number {
  requireContext(first);
  requireContext(last);
  const delta = last.chainwork - first.chainwork;
  if (delta <= 0n) missing();
  const span = BigInt(clamp(last.header.time - first.header.time, 43200, 172800));
  const rate = BigInt.asUintN(256, delta * 600n) / span;
  if (!rate) missing();
  return capped((U256 - rate) / rate);
}
export function expectedBits(parent: BranchNode): number {
  requireContext(parent);
  const h = parent.height + 1, { bits, time } = parent.header;
  if (h >= 504032) return cwBits(suitable(back(parent,144)), suitable(parent));
  if (h % 2016 === 0) return epochBits(bits, time - back(parent,2015).header.time);
  if (bits === LIMIT_BITS) return bits;
  return emergencyBits(bits, medianTime(parent) - medianTime(back(parent,6)));
}
export function checkVersion(height: number, version: number): void {
  if (!Number.isSafeInteger(height) || height < 0) missing();
  if (!Number.isInteger(version) || version < -0x80000000 || version > 0x7fffffff) invalid("version");
  if ((height >= 227931 && version < 2) || (height >= 363725 && version < 3) ||
      (height >= 388381 && version < 4)) invalid("obsolete-version");
}
export function checkTime(time: number, mtp: number, now: number): void {
  if (!uint32(mtp) || !Number.isSafeInteger(now) || now < 0) missing();
  if (!uint32(time)) invalid("timestamp");
  if (time <= mtp) invalid("median-time-past");
  if (time > now + 7200) throw new HeaderError("future", "future-time");
}
export function genesis(raw: Uint8Array): BranchNode {
  const header = parseHeader(raw);
  if (header.hash !== GENESIS) invalid("wrong-genesis");
  checkWork(BigInt("0x" + header.hash), header.bits, LIMIT_BITS);
  return Object.freeze({ height: 0, header, chainwork: blockProof(header.bits) });
}
/** One candidate only; no lookup, storage, clock read or fork-choice side effects. */
export function extend(parent: BranchNode | undefined, raw: Uint8Array, now: number): BranchNode {
  requireContext(parent);
  const header = parseHeader(raw), height = parent.height + 1;
  if (header.previous !== parent.header.hash) invalid("parent-link");
  if (pins.has(height) && pins.get(height) !== header.hash) invalid("wrong-network");
  checkVersion(height, header.version);
  checkWork(BigInt("0x" + header.hash), header.bits, expectedBits(parent));
  checkTime(header.time, medianTime(parent), now);
  return Object.freeze({ header, height, chainwork: parent.chainwork + blockProof(header.bits), parent });
}
