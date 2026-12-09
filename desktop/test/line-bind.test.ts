import { describe, expect, test } from "bun:test";
import { equalBytes, sha256, utf8, zero } from "../../src/boxsv/core/bytes";
import { deriveKeyId, matchBoxLine, type BoxOwnerOutput } from "../../src/boxsv/core/derive";
import { LamportPrivateKey } from "../../src/boxsv/core/lamport";
import { bindBoxToLine, type WithSeed } from "../src/main/line-bind";

// Binding a Box to one of the wallet's key lines (desktop/src/main/line-bind.ts), under plain Bun.
// Nothing here opens a socket, signs, stores or writes a directory. The seed is a disposable test
// seed (NEVER FUND): it is only ever compared, as bytes, and never printed.
//
// Every bind derives one key ID per candidate line (about 1,024 a time), so each test says how long
// it may take. The expected verdicts are the pure core's (core/derive.ts matchBoxLine), computed here
// again over a candidate list written out from the specification's own definition.

/** How many lines beyond the key counter are searched (design/issue42/derived-keys-spec.md section 3.6). */
const WINDOW = 1_024;
const UINT32_MAX = 0xffff_ffff;

/** A disposable test seed (NEVER FUND). The lines below are this seed's. */
const SEED = sha256(utf8("boxsv-g3-line-bind: a disposable test seed"));
const SELLER = "11".repeat(32);
const OTHER = "22".repeat(32);

/** keyId(N, j) of the test seed, and one output of a Box history. */
const id = (line: number, key: number): string => deriveKeyId(SEED, line, key);
const at = (keyId: string, gen: bigint): BoxOwnerOutput => ({ keyId, gen });

/** The candidates by the specification's definition (section 3.5, step 2), written out independently of the module. */
function candidatesOf(issued: readonly number[], nextLine: number): number[] {
  const window: number[] = [];
  for (let line = nextLine; line < nextLine + WINDOW && line <= UINT32_MAX; line++) window.push(line);
  return [...new Set([...issued, ...window])].sort((a, b) => a - b);
}

/**
 * A stand-in for the wallet store's `withSeed`, written as the store's own `withCopy` is: the callback
 * gets a COPY of the seed, and the copy is zeroed in a finally, whatever the callback returned.
 */
function store() {
  const own = new Uint8Array(SEED);
  const handed: Uint8Array[] = [];
  let opened = 0;
  const withSeed: WithSeed = <T>(fn: (seed: Uint8Array) => T): T => {
    opened++;
    const copy = new Uint8Array(own);
    try {
      const result = fn(copy);
      handed.push(copy);
      return result;
    } finally {
      zero(copy);
    }
  };
  return { own, handed, withSeed, opened: () => opened };
}

/** How many keys were derived during `run`: LamportPrivateKey.fromSeedBytes is the one place a key is made. */
function derivationsDuring<T>(run: () => T): { result: T; derivations: number } {
  const real = LamportPrivateKey.fromSeedBytes;
  const holder = LamportPrivateKey as unknown as { fromSeedBytes: (seed: Uint8Array) => LamportPrivateKey };
  let count = 0;
  holder.fromSeedBytes = (seed) => { count++; return real.call(LamportPrivateKey, seed); };
  try {
    return { result: run(), derivations: count };
  } finally {
    holder.fromSeedBytes = real;
  }
}

const isPlain = (value: unknown): boolean => typeof (value as { then?: unknown }).then === "undefined";

describe("binding a Box to a key line, through the wallet store's withSeed (desktop/src/main/line-bind.ts)", () => {
  test("a Box minted to our receive key is held on that line: exactly what the pure core says over every candidate", () => {
    const wallet = store();
    const issued = [0, 1, 2, 3, 4, 5, 6];
    // minted to line 3: owner keyId(3, 0) at generation 0
    const minted = [at(id(3, 0), 0n)];
    const onMint = bindBoxToLine(wallet.withSeed, minted, issued, 7);
    expect(onMint).toEqual({ kind: "held", lineIndex: 3, startGen: 0n, keyIndex: 0 });
    expect(onMint).toEqual(matchBoxLine(SEED, minted, candidatesOf(issued, 7)));
    // bought by transfer onto line 5 at generation 2, then moved once by this wallet
    const bought = [at(SELLER, 0n), at(SELLER, 1n), at(id(5, 0), 2n), at(id(5, 1), 3n)];
    const held = bindBoxToLine(wallet.withSeed, bought, issued, 7);
    expect(held).toEqual({ kind: "held", lineIndex: 5, startGen: 2n, keyIndex: 1 });
    expect(held).toEqual(matchBoxLine(SEED, bought, candidatesOf(issued, 7)));
    // the verdict is the core's object, returned as it is: not a promise, nothing added to it
    expect(Object.keys(held).sort()).toEqual(["keyIndex", "kind", "lineIndex", "startGen"]);
    expect(isPlain(held)).toBe(true);
    // one opening of the seed per bind
    expect(wallet.opened()).toBe(2);
  }, 60_000);

  test("a Box that left our line is left: the line, when it arrived, and the generation it left at", () => {
    const history = [at(id(2, 0), 1n), at(id(2, 1), 2n), at(OTHER, 3n)];
    expect(bindBoxToLine(store().withSeed, history, [0, 1, 2, 3], 4)).toEqual({ kind: "left", lineIndex: 2, startGen: 1n, leftAtGen: 3n });
  }, 60_000);

  test("a receive key that occurs twice in one history is a conflict: the key was consumed by its first stay", () => {
    const history = [at(id(3, 0), 0n), at(id(3, 1), 1n), at(OTHER, 2n), at(id(3, 0), 3n)];
    expect(bindBoxToLine(store().withSeed, history, [0, 1, 2, 3], 4)).toEqual({ kind: "conflict", lineIndex: 3 });
  }, 60_000);

  test("a Box on none of our keys is none", () => {
    const history = [at(SELLER, 0n), at(OTHER, 1n)];
    expect(bindBoxToLine(store().withSeed, history, [0, 1, 2], 3)).toEqual({ kind: "none" });
  }, 60_000);

  test("the issued lines are searched wherever they sit below the counter; a line the wallet never issued is not a candidate", () => {
    const wallet = store();
    expect(bindBoxToLine(wallet.withSeed, [at(id(7, 0), 0n)], [3, 7], 10)).toEqual({ kind: "held", lineIndex: 7, startGen: 0n, keyIndex: 0 });
    // below the counter, but never issued: the window does not reach back, and the line map does not name it
    expect(bindBoxToLine(wallet.withSeed, [at(id(4, 0), 0n)], [3, 7], 10)).toEqual({ kind: "none" });
  }, 60_000);

  test("the 1,024 lines beyond the counter are searched: a Box on a line the wallet has not issued yet is found", () => {
    const wallet = store();
    const issued = [3, 7];
    const nextLine = 10;
    // the next receive ID the wallet would hand out
    expect(bindBoxToLine(wallet.withSeed, [at(id(nextLine, 0), 0n)], issued, nextLine)).toEqual({ kind: "held", lineIndex: nextLine, startGen: 0n, keyIndex: 0 });
    // the last line of the window [nextLine, nextLine + 1_024)
    const last = nextLine + WINDOW - 1;
    expect(bindBoxToLine(wallet.withSeed, [at(id(last, 0), 0n)], issued, nextLine)).toEqual({ kind: "held", lineIndex: last, startGen: 0n, keyIndex: 0 });
    // one line past the window is not searched
    expect(bindBoxToLine(wallet.withSeed, [at(id(last + 1, 0), 0n)], issued, nextLine)).toEqual({ kind: "none" });
  }, 60_000);

  test("candidates are deduplicated: each line is tried exactly once, the issued ones and the 1,024 beyond the counter together", () => {
    // unsorted, with repeats, and with two issued lines that lie inside the window
    const issued = [9, 3, 7, 3, 9, 12, 10];
    const history = [at(SELLER, 0n), at(OTHER, 1n)];
    const { result, derivations } = derivationsDuring(() => bindBoxToLine(store().withSeed, history, issued, 10));
    expect(result).toEqual({ kind: "none" });
    // no line matches, so the core derives exactly one key per candidate:
    // 3 issued lines outside the window (3, 7, 9) and the 1,024 of the window, which already holds 10 and 12.
    // This is the deduplication as a caller sees it (no line is tried twice, none is missing); the pure core
    // also deduplicates what it is handed, so this holds of the tried set, whichever of the two does it.
    expect(derivations).toBe(3 + WINDOW);
  }, 60_000);

  test("the candidates are sorted: with two lines in conflict the lower one is named, whatever order they were issued in", () => {
    // line 9 and line 4 each have their receive key twice in this history
    const history = [at(id(9, 0), 0n), at(OTHER, 1n), at(id(9, 0), 2n), at(id(4, 0), 3n), at(OTHER, 4n), at(id(4, 0), 5n)];
    expect(bindBoxToLine(store().withSeed, history, [9, 4], 10)).toEqual({ kind: "conflict", lineIndex: 4 });
    expect(bindBoxToLine(store().withSeed, history, [4, 9], 10)).toEqual({ kind: "conflict", lineIndex: 4 });
  }, 60_000);

  test("the seed is the store's, unchanged, and its zeroing is withSeed's: the bind neither alters nor zeroes the seed it is handed", () => {
    const history = [at(id(6, 0), 0n)];
    // a store that hands its own buffer: what bindBoxToLine receives is what the pure core reads
    const own = new Uint8Array(SEED);
    let opened = 0;
    const direct: WithSeed = <T>(fn: (seed: Uint8Array) => T): T => { opened++; return fn(own); };
    const result = bindBoxToLine(direct, history, [0, 1, 2], 3);
    expect(result).toEqual({ kind: "held", lineIndex: 6, startGen: 0n, keyIndex: 0 });
    expect(opened).toBe(1);
    // unchanged: the Box was found on line 6, so the key IDs were derived from these very bytes, and they
    // are still the store's seed afterwards (compared as bytes: a failure prints a boolean, never a seed)
    expect(equalBytes(own, SEED)).toBe(true);
    expect(own.every((byte) => byte === 0)).toBe(false);
    // a store that copies, as the wallet store's withSeed does: the copy is zeroed afterwards, the store's seed is not
    const wallet = store();
    expect(bindBoxToLine(wallet.withSeed, history, [0, 1, 2], 3)).toEqual(result);
    expect(wallet.opened()).toBe(1);
    expect(wallet.handed).toHaveLength(1);
    expect(wallet.handed[0]!.every((byte) => byte === 0)).toBe(true);
    expect(equalBytes(wallet.own, SEED)).toBe(true);
  }, 60_000);

  test("the window never leaves the range of line indices: at the top of the counter only the lines that exist are tried", () => {
    // the counter is one past the largest line index: no line is beyond it, so only issued lines are candidates
    expect(bindBoxToLine(store().withSeed, [at(id(UINT32_MAX, 0), 0n)], [UINT32_MAX], UINT32_MAX + 1))
      .toEqual({ kind: "held", lineIndex: UINT32_MAX, startGen: 0n, keyIndex: 0 });
    // the counter on the last line itself: that one line is the whole window
    const last = derivationsDuring(() => bindBoxToLine(store().withSeed, [at(SELLER, 0n)], [], UINT32_MAX));
    expect(last.result).toEqual({ kind: "none" });
    expect(last.derivations).toBe(1);
    // and a wallet that has issued nothing searches the first 1,024 lines and no others
    const fresh = derivationsDuring(() => bindBoxToLine(store().withSeed, [at(SELLER, 0n)], [], 0));
    expect(fresh.result).toEqual({ kind: "none" });
    expect(fresh.derivations).toBe(WINDOW);
  }, 60_000);

  test("an argument that cannot be used throws before the seed is ever opened", () => {
    let opened = 0;
    const withSeed: WithSeed = <T>(fn: (seed: Uint8Array) => T): T => { opened++; return fn(SEED); };
    const history = [at(SELLER, 0n)];
    for (const bad of [-1, 1.5, NaN, Infinity, 0x1_0000_0001, "8", null, undefined]) {
      expect(() => bindBoxToLine(withSeed, history, [0], bad as unknown as number)).toThrow(/nextLine must be an integer/);
    }
    for (const bad of [-1, 1.5, NaN, Infinity, 0x1_0000_0000, "3", null, undefined]) {
      expect(() => bindBoxToLine(withSeed, history, [0, bad as unknown as number], 1)).toThrow(/must be a uint32 integer/);
    }
    for (const bad of ["0,1,2", null, undefined, 7, { length: 2 }]) {
      expect(() => bindBoxToLine(withSeed, history, bad as unknown as number[], 3)).toThrow(/list of line indices/);
    }
    expect(() => bindBoxToLine(undefined as unknown as WithSeed, history, [0], 1)).toThrow(/withSeed/);
    expect(opened).toBe(0);
  });

  test("whatever withSeed throws is the caller's to see, and a history the pure core refuses is refused before any key is derived", () => {
    const locked = new Error("LOCKED: the wallet is locked");
    const lockedStore: WithSeed = () => { throw locked; };
    let caught: unknown;
    try { bindBoxToLine(lockedStore, [at(SELLER, 0n)], [0], 1); } catch (error) { caught = error; }
    expect(caught === locked).toBe(true);
    const { derivations } = derivationsDuring(() => {
      const withSeed: WithSeed = <T>(fn: (seed: Uint8Array) => T) => fn(SEED);
      expect(() => bindBoxToLine(withSeed, [], [0], 1)).toThrow(/history/);
      expect(() => bindBoxToLine(withSeed, [{ keyId: "not-a-key-id", gen: 0n }], [0], 1)).toThrow(/key ID/);
      expect(() => bindBoxToLine(withSeed, [{ keyId: SELLER, gen: -1n }], [0], 1)).toThrow(/generation/);
    });
    expect(derivations).toBe(0);
  });
});
