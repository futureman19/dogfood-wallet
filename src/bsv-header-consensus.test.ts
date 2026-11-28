import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import manifest from "../testdata/header-consensus/manifest.json";
import { HeaderError, compact, targetOf, parseHeader, genesis, extend, checkTime, checkVersion, checkWork, medianTime,
  emergencyBits, expectedBits, epochBits, cwBits, suitable, blockProof, type BranchNode } from "./bsv-header-consensus";

const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const now = 1700000000;
for (const window of manifest.windows) {
  test(`real mainnet ${window.start}–${window.end}`, () => {
    const data = readFileSync(`${import.meta.dir}/../testdata/header-consensus/${window.file}`);
    expect(digest(data)).toBe(window.sha256);
    expect(data.length).toBe(80 * (window.end-window.start+1));
    let p: BranchNode | undefined;
    for (let h = window.start; h <= window.end; h++) {
      const raw = data.subarray(80*(h-window.start),80*(h-window.start+1));
      const header = parseHeader(raw), oracle = window.vectors.find(v => v.height === h);
      if (p) expect(header.previous).toBe(p.header.hash);
      if (h === 483853) {
        const parent = p!;
        let earlier = parent;
        for (let i = 0; i < 6; i++) earlier = earlier.parent!;
        expect(medianTime(parent) - medianTime(earlier)).toBe(48144);
        const cut = (n: BranchNode, at: number): BranchNode => ({...n, parent:n.height === at ? undefined : cut(n.parent!,at)});
        expect(() => extend(cut(parent,483840),raw,now)).toThrow("insufficient-context");
      }
      for (const s of manifest.siblings.filter(s => s.height === h)) {
        const sibling = Buffer.from(s.hex,"hex");
        expect(digest(sibling)).toBe(s.sha256);
        const parsed = parseHeader(sibling);
        expect(parsed.hash).toBe(s.hash);
        checkWork(BigInt('0x'+s.hash), parsed.bits, expectedBits(p!));
        expect(() => extend(p,sibling,now)).toThrow("wrong-network");
      }
      if (h === 478559) {
        // The pinned hash cannot excuse an exact-bits mismatch.
        const differentBits = {...p!, header:{...p!.header, bits:0x1d00ffff}};
        expect(() => extend(differentBits,raw,now)).toThrow('unexpected-bits');
      }
      // Interior rows supply linked context, not claimed genesis-validated prefixes.
      if (!h) p = genesis(raw);
      else if (oracle && h !== window.start) {
        expect(expectedBits(p!)).toBe(parseInt(oracle.bits,16));
        p = extend(p,raw,now);
      } else p = {header, height:h, parent:p, chainwork:p ? p.chainwork + blockProof(header.bits) : BigInt('0x'+oracle!.chainwork)};
      if (oracle) {
        expect(p.header.hash).toBe(oracle.hash);
        expect(p.header.merkleRoot).toBe(oracle.merkleroot);
        expect(p.chainwork).toBe(BigInt('0x'+oracle.chainwork));
      }
    }
  });
}

const early = readFileSync(`${import.meta.dir}/../testdata/header-consensus/0-2016.bin`);
test('malformed, missing, broken link, wrong genesis and nonce are distinct', () => {
  const g = genesis(early.subarray(0,80)), child = early.subarray(80,160);
  for (const n of [79,81]) expect(() => parseHeader(Buffer.alloc(n))).toThrow('header-length');
  expect(() => genesis(child)).toThrow('wrong-genesis');
  expect(() => extend(undefined,child,now)).toThrow('insufficient-context');
  expect(() => extend(g,early.subarray(160,240),now)).toThrow('parent-link');
  const bad = Buffer.from(child); bad[79] ^= 1;
  expect(() => extend(g,bad,now)).toThrow('insufficient-pow');
  bad.writeInt32LE(-1); expect(parseHeader(bad).version).toBe(-1);
});

test('missing timestamp in an otherwise linked MTP window is unavailable', () => {
  const parent = genesis(early.subarray(0,80));
  const incomplete = {...parent, header:{...parent.header, time:undefined}} as unknown as BranchNode;
  expect(() => extend(incomplete,early.subarray(80,160),now)).toThrow('insufficient-context');
});

test('compact invalid ranges, exact word and inclusive PoW', () => {
  for (const [bits,msg] of [[0x01810000,'negative-target'],[0x010000ff,'zero-target'],[0,'zero-target'],[0x23000001,'overflow-target'],[0x1d010000,'above-limit']] as const)
    expect(() => targetOf(bits)).toThrow(msg);
  const bits = 0x01120000, equivalent = 0x02001200;
  expect(targetOf(equivalent)).toBe(targetOf(bits));
  expect(() => checkWork(0n,equivalent,bits)).toThrow('unexpected-bits');
  checkWork(18n,bits,bits); expect(() => checkWork(19n,bits,bits)).toThrow('insufficient-pow');
});

test('version floors at candidate height; median and future bounds permit retry', () => {
  for (const [h,v] of [[227931,2],[363725,3],[388381,4]]) {
    checkVersion(h-1,v-1); checkVersion(h,v); expect(() => checkVersion(h,v-1)).toThrow('obsolete-version');
  }
  expect(() => checkVersion(388381,-1)).toThrow('obsolete-version');
  expect(() => checkTime(90,90,100)).toThrow('median-time-past'); checkTime(91,90,100);
  checkTime(7300,90,100); expect(() => checkTime(7301,90,100)).toThrow('future-time'); checkTime(7301,90,101);
});

test('EDA threshold and cap; epoch precedence, timespan clamps and cap', () => {
  expect(emergencyBits(0x1803c5d5,43199)).toBe(0x1803c5d5);
  expect(emergencyBits(0x1803c5d5,43200)).toBe(0x1804b74a);
  expect(emergencyBits(0x1d00fffe,43200)).toBe(0x1d00ffff);
  expect(epochBits(0x18100000,-1)).toBe(0x18040000);
  expect(epochBits(0x18100000,1e7)).toBe(0x18400000);
  expect(epochBits(0x1d00fffe,1e7)).toBe(0x1d00ffff);
  // Both an emergency and epoch retarget qualify. Only the latter applies.
  let p = synth(0,0,1n,undefined,481824);
  for (let i=1;i<2016;i++) p=synth(i,i*10000,BigInt(i+1),p,481824+i);
  expect(expectedBits(p)).toBe(0x18400000);
});
function synth(id: number,time:number,chainwork:bigint,parent?:BranchNode,height=id): BranchNode {
  return {height,chainwork,parent,header:{hash:String(id),previous:parent?.header.hash??'seed-parent',version:4,merkleRoot:'',nonce:0,time,bits:0x18100000}};
}
test('CW tied timestamps select the actual work endpoint, clamp span, truncate rate first', () => {
  const a=synth(0,2,11n), b=synth(1,2,19n,a), c=synth(2,1,29n,b);
  expect(suitable(c)).toBe(b);
  const first=synth(0,1,1n), end=(span:number)=>synth(144,1+span,1n+((1n<<40n)*72n+71n));
  expect(cwBits(first,end(-1))).toBe(0x1c00ffff);
  expect(cwBits(first,end(180000))).toBe(0x1c03ffff);
  // Omitting the intermediate floor yields 1c1233ff instead.
  expect(cwBits(first,synth(144,43201,1n+4348969597295n))).toBe(0x1c123400);
  expect(() => expectedBits({...c,height:504031})).toThrow('insufficient-context');
});

function rejectsAs(kind: HeaderError['kind'], run: () => unknown) {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(HeaderError);
  expect((caught as HeaderError).kind).toBe(kind);
}
const bits = 0x1803c5d5;
for (const [operand, call] of Object.entries({
  median: (v: number) => checkTime(100, v, 101),
  clock: (v: number) => checkTime(100, 99, v),
  height: (v: number) => checkVersion(v, 1),
  expectedWord: (v: number) => checkWork(0n, bits, v),
  epochSpan: (v: number) => epochBits(bits, v),
  emergencySpan: (v: number) => emergencyBits(bits, v),
  epochParentBits: (v: number) => epochBits(v, 100),
  emergencyParentBits: (v: number) => emergencyBits(v, 100),
  cwFirstTime: (v: number) => cwBits(synth(1,v,1n), synth(145,43200,1n<<50n)),
  cwLastTime: (v: number) => cwBits(synth(1,0,1n), synth(145,v,1n<<50n)),
})) {
  test(`unusable ${operand} is insufficient context`, () => {
    for (const v of [NaN, undefined, null, Infinity, 1.5]) rejectsAs('insufficient-context', () => call(v as number));
  });
}
test('absent CW endpoint or header is insufficient context', () => {
  const node = synth(1,100,100n);
  for (const bad of [undefined, {...node, header: undefined}, {...node, chainwork: undefined}]) {
    rejectsAs('insufficient-context', () => cwBits(bad as unknown as BranchNode,node));
    rejectsAs('insufficient-context', () => cwBits(node,bad as unknown as BranchNode));
  }
});
test('malformed candidates are invalid, only a valid late time is retryable', () => {
  for (const v of [NaN, undefined, 1.5, 2**32]) {
    rejectsAs('invalid', () => checkTime(v as number, 99, 101));
    rejectsAs('invalid', () => checkVersion(1, v as number));
    rejectsAs('invalid', () => checkWork(0n, v as number, bits));
  }
  rejectsAs('invalid', () => checkWork(undefined as unknown as bigint, bits, bits));
  rejectsAs('future', () => checkTime(7301, 90, 100));
  checkTime(7301, 90, 101);
});

test("compact normalizes a high mantissa sign bit", () => {
  expect(compact(0x800000n)).toBe(0x04008000);
  expect(targetOf(0x04008000)).toBe(0x800000n);
});
