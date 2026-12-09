import { matchBoxLine, type BoxLineMatch, type BoxOwnerOutput } from "../../../src/boxsv/core/derive";

// Binding a Box to one of this wallet's key lines, through the wallet store's `withSeed`
// (design/issue42/derived-keys-spec.md, sections 3.4, 3.5 and 3.6).
//
// A wallet holds many lines, and which one a Box is on is not known beyond doubt (a restore, a second
// device, a backup older than the chain), so it is FOUND: every line the wallet ever issued, and the
// 1,024 lines beyond its key counter, are tried by compare only, and the pure core (matchBoxLine in
// core/derive.ts) says which line the Box sits on, where it left it, or that it is on none.
//
//   bindBoxToLine(withSeed, history, issuedLines, nextLine)
//     -> matchBoxLine(seed, history, candidates)
//
// with `candidates` the sorted unique line numbers of `issuedLines` plus every line index in
// [nextLine, nextLine + 1_024).
//
// This module never owns the seed. `withSeed` is the wallet store's method, handed in as a function so
// that this file imports no store: it opens the seed, hands a COPY to one synchronous callback, zeroes
// the copy when the callback returns, and returns what the callback returned. The seed reaches
// matchBoxLine unchanged and its zeroing is withSeed's, not this module's.
//
// Pure: no I/O, no clock, no electron. Nothing here signs, reveals, prints or stores a key. The
// candidate list is built before withSeed is called, so an argument that cannot be used throws before
// the seed is ever opened.

/**
 * The wallet store's `withSeed`: calls `fn` synchronously with a COPY of the 32-byte box seed, zeroes
 * the copy when `fn` returns, and returns what `fn` returned.
 */
export type WithSeed = <T>(fn: (seed: Uint8Array) => T) => T;

/** How many lines beyond the key counter are searched for a Box (spec 3.6; open item Q17, agreed as written). */
const SEARCH_WINDOW = 1_024;
/** The largest line index: line indices are uint32 (core/derive.ts). */
const UINT32_MAX = 0xffff_ffff;
/** The key counter is "highest issued index + 1", so it may be one past the largest line index (core/wallet-container.ts). */
const COUNTER_MAX = 0x1_0000_0000;

/** The lines to try: every issued line and the 1,024 beyond the counter, each once, ascending. */
function lineCandidates(issuedLines: readonly number[], nextLine: number): number[] {
  if (!Number.isSafeInteger(nextLine) || nextLine < 0 || nextLine > COUNTER_MAX) {
    throw new Error(`the key counter nextLine must be an integer between 0 and ${COUNTER_MAX}`);
  }
  if (!Array.isArray(issuedLines)) throw new Error("the issued lines must be a list of line indices");
  const lines = new Set<number>();
  for (const line of issuedLines) {
    if (!Number.isSafeInteger(line) || line < 0 || line > UINT32_MAX) throw new Error("every issued line must be a uint32 integer");
    lines.add(line);
  }
  // Only line indices that exist are candidates: near the top of the range the window is shorter.
  const end = Math.min(nextLine + SEARCH_WINDOW, UINT32_MAX + 1);
  for (let line = nextLine; line < end; line++) lines.add(line);
  return [...lines].sort((a, b) => a - b);
}

/**
 * Binds a Box to one of this wallet's key lines: the result of matchBoxLine over every line the wallet
 * issued and the 1,024 lines beyond its counter.
 *
 * `history` is the Box's owner sequence, from the genesis output to the current one, each output with
 * the key ID it carried and its on-chain generation. `issuedLines` are the line indices of the
 * wallet's line map; `nextLine` is its key counter.
 *
 * The verdicts are the core's (`BoxLineMatch`): `held` (the Box sits on `lineIndex`, its current key
 * index is `keyIndex`), `left` (it was on that line and left it), `conflict` (a receive key occurs
 * twice in the history: the line was consumed by its first stay) and `none` (the Box is on no key of
 * this seed, and nothing is ever signed for it). Only an arrival at a receive key makes a Box
 * holdable, and it is held only while every later owner is the next key of that line.
 *
 * Throws when an argument cannot be used (before the seed is opened), when `withSeed` throws (a
 * locked wallet stays locked), and for a history the pure core refuses.
 */
export function bindBoxToLine(
  withSeed: WithSeed,
  history: readonly BoxOwnerOutput[],
  issuedLines: readonly number[],
  nextLine: number,
): BoxLineMatch {
  if (typeof withSeed !== "function") throw new Error("bindBoxToLine needs the wallet store's withSeed");
  const candidates = lineCandidates(issuedLines, nextLine);
  return withSeed((seed) => matchBoxLine(seed, history, candidates));
}
