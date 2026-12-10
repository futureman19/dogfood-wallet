import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { fromHex } from "./bytes";
import { deriveBoxKey, deriveKeyId, matchBoxLine, type BoxOwnerOutput } from "./derive";

// Fixed published derivation vectors only (NEVER FUND). No network, clock, random source, signing or
// secret output. This module's typed refusal is Error; a returned value or non-Error throw fails.

const vectors = JSON.parse(
  readFileSync(new URL("./test-support/derive-vectors.json", import.meta.url), "utf8"),
) as { seeds: Record<string, string> };
const seedA = (): Uint8Array => fromHex(vectors.seeds.A!);
const seedB = (): Uint8Array => fromHex(vectors.seeds.B!);

function refused(what: string, action: () => unknown): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof Error)) {
    throw new Error(`${what}: expected Error, got ${thrown === undefined ? "a returned value" : typeof thrown}`);
  }
}

const wrongSeeds = (): Uint8Array[] => Array.from(
  { length: 65 }, (_, length) => new Uint8Array(length),
).filter((_, length) => length !== 32);

const validIndices = [0, 2 ** 32 - 1];
const invalidIndices: unknown[] = [2 ** 32, 2 ** 53, -1, 1.5, NaN, "3", null];
const shown = (value: unknown): string => typeof value === "string" ? '"3"' : String(value);
const output = (keyId: string, gen: bigint): BoxOwnerOutput => ({ keyId, gen });

describe("derive robustness: deterministic malformed inputs", () => {
  test("the two 32-byte fixture seeds are positive controls", () => {
    expect(/^[0-9a-f]{64}$/.test(deriveKeyId(seedA(), 0, 0))).toBe(true);
    expect(/^[0-9a-f]{64}$/.test(deriveKeyId(seedB(), 0, 0))).toBe(true);
  });

  test("all three entry points refuse every seed length 0..64 except 32", () => {
    const receive = deriveKeyId(seedA(), 0, 0);
    const history = [output(receive, 0n)];
    for (const seed of wrongSeeds()) {
      refused(`deriveKeyId seed length ${seed.length}`, () => deriveKeyId(seed, 0, 0));
      refused(`deriveBoxKey seed length ${seed.length}`, () => deriveBoxKey(seed, 0, 0));
      refused(`matchBoxLine seed length ${seed.length}`, () => matchBoxLine(seed, history, [0]));
    }
  });

  test("N and j accept only the uint32 boundaries among the nine specified values", () => {
    for (const index of validIndices) {
      expect(/^[0-9a-f]{64}$/.test(deriveKeyId(seedA(), index, 0))).toBe(true);
      expect(/^[0-9a-f]{64}$/.test(deriveKeyId(seedA(), 0, index))).toBe(true);
      deriveBoxKey(seedA(), index, 0).destroy();
      deriveBoxKey(seedA(), 0, index).destroy();
    }
    for (const index of invalidIndices) {
      refused(`deriveKeyId N=${shown(index)}`, () => deriveKeyId(seedA(), index as number, 0));
      refused(`deriveKeyId j=${shown(index)}`, () => deriveKeyId(seedA(), 0, index as number));
      refused(`deriveBoxKey N=${shown(index)}`, () => deriveBoxKey(seedA(), index as number, 0));
      refused(`deriveBoxKey j=${shown(index)}`, () => deriveBoxKey(seedA(), 0, index as number));
    }
  });

  test("candidate order and repetition do not change a match; empty is none; 2^32 is refused", () => {
    const receive = deriveKeyId(seedA(), 0, 0);
    const next = deriveKeyId(seedA(), 0, 1);
    const history = [output(receive, 0n), output(next, 1n)];
    const held = { kind: "held", lineIndex: 0, startGen: 0n, keyIndex: 1 } as const;
    expect(matchBoxLine(seedA(), history, [3, 0, 1, 0])).toEqual(held);
    expect(matchBoxLine(seedA(), history, [0, 0])).toEqual(held);
    expect(matchBoxLine(seedA(), history, [])).toEqual({ kind: "none" });
    refused("candidate 2^32", () => matchBoxLine(seedA(), history, [0, 2 ** 32]));
  });

  test("structurally hostile histories are typed-refused", () => {
    const receive = deriveKeyId(seedA(), 0, 0);
    refused("empty history", () => matchBoxLine(seedA(), [], [0]));
    refused("non-hex key ID", () => matchBoxLine(seedA(), [output("not-hex", 0n)], [0]));
    refused("negative generation", () => matchBoxLine(seedA(), [output(receive, -1n)], [0]));
    refused("non-bigint generation", () => matchBoxLine(
      seedA(), [{ keyId: receive, gen: 0 as unknown as bigint }], [0],
    ));
  });

  test("self-contradicting histories produce safe named verdicts, never a hold", () => {
    const receive = deriveKeyId(seedA(), 0, 0);
    const next = deriveKeyId(seedA(), 0, 1);
    const skipped = deriveKeyId(seedA(), 0, 2);
    expect(matchBoxLine(seedA(), [output(receive, 0n), output(next, 5n)], [0])).toEqual({
      kind: "left", lineIndex: 0, startGen: 0n, leftAtGen: 5n,
    });
    expect(matchBoxLine(seedA(), [output(receive, 0n), output(skipped, 1n)], [0])).toEqual({
      kind: "left", lineIndex: 0, startGen: 0n, leftAtGen: 1n,
    });
    expect(matchBoxLine(seedA(), [output(receive, 0n), output(receive, 1n)], [0])).toEqual({
      kind: "conflict", lineIndex: 0,
    });
  });
});
