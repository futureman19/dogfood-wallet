import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { repoRoot } from "./test-support/fixtures";

// THE SOURCE GATE of the derived-key scheme (design/issue42/derived-keys-spec.md DRAFT 0.2, section
// 3.3): the strict seed constructor is called from derive.ts and nowhere else outside the tests, and
// the string-seed constructor of the committed vectors exists in test-support only.
//
// The gate is textual and strict on purpose. It looks for the IDENTIFIER, not only for a call, so an
// alias (`const make = LamportPrivateKey.fromSeedBytes;`) and an import are caught as well. It cannot
// see a name that is built at runtime or loaded from a file that is not in the tree; code review and
// the package inventory cover those.

interface SourceFile {
  file: string;
  text: string;
}

const AUDITED = "src/boxsv/core/derive.ts";
const DEFINES_STRICT = "src/boxsv/core/lamport.ts";

function isTestFile(file: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function isTestSupport(file: string): boolean {
  return /(^|\/)test-support\//.test(file);
}

/** Every place a seed-based constructor is named where the specification does not allow it. */
function seedConstructorViolations(files: readonly SourceFile[]): string[] {
  const out: string[] = [];
  for (const { file, text } of files) {
    if (isTestFile(file)) continue; // test code may call both constructors
    const where = (at: number): string => `${file}:${text.slice(0, at).split("\n").length}`;
    // the unchecked string-seed constructor is gone under its old name
    for (const match of text.matchAll(/\b(?:LamportPrivateKey\s*\.\s*fromSeed|static\s+fromSeed)\s*\(/g)) {
      out.push(`${where(match.index!)}: the unchecked fromSeed is gone; a wallet key comes from deriveBoxKey, a fixture key from fromTestSeed in test-support`);
    }
    // the string-seed constructor of the committed vectors is named in test-support only
    for (const match of text.matchAll(/\bfromTestSeed\b/g)) {
      if (!isTestSupport(file)) out.push(`${where(match.index!)}: fromTestSeed is named in test-support only`);
    }
    const mentions = [...text.matchAll(/\bfromSeedBytes\b/g)];
    if (mentions.length === 0 || isTestSupport(file)) continue; // the spec lets test-support name it
    if (file === DEFINES_STRICT) {
      if (mentions.length !== 1 || !/\bstatic\s+$/.test(text.slice(0, mentions[0]!.index))) {
        out.push(`${file}: the strict constructor is defined here exactly once and never named again in this file`);
      }
    } else if (file === AUDITED) {
      // every mention is a call, written out in full: `const make = LamportPrivateKey.fromSeedBytes;` is not one
      const calls = [...text.matchAll(/LamportPrivateKey\s*\.\s*fromSeedBytes\s*\(/g)];
      if (calls.length !== mentions.length) {
        out.push(`${file}: the strict constructor is called here only, each time written out in full as LamportPrivateKey.fromSeedBytes(...)`);
      }
    } else {
      for (const match of mentions) out.push(`${where(match.index!)}: fromSeedBytes is named in derive.ts only (outside the tests)`);
    }
  }
  return out;
}

/** Every TypeScript or JavaScript source under a directory, as repo-relative slash paths. */
function sourceTree(dir: string, out: SourceFile[] = []): SourceFile[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") sourceTree(full, out);
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push({ file: relative(repoRoot, full).split(sep).join("/"), text: readFileSync(full, "utf8") });
    }
  }
  return out;
}

describe("source gate: where a Lamport key may be made from a seed (derived-keys-spec section 3.3)", () => {
  test("no file under src/ (outside test-support/) or desktop/src/, other than derive.ts, names a seed-based constructor", () => {
    const files = [...sourceTree(join(repoRoot, "src")), ...sourceTree(join(repoRoot, "desktop", "src"))];
    // the walk really covers the files the gate is about, and is not empty
    expect(files.map((f) => f.file)).toEqual(expect.arrayContaining([
      "src/boxsv/core/lamport.ts", "src/boxsv/core/derive.ts", "src/boxsv/core/test-support/fixtures.ts", "desktop/src/main/service.ts",
    ]));
    expect(files.length).toBeGreaterThan(100);
    expect(seedConstructorViolations(files)).toEqual([]);
    // and the audited module really is a caller
    const audited = files.find((f) => f.file === AUDITED)!;
    expect([...audited.text.matchAll(/LamportPrivateKey\s*\.\s*fromSeedBytes\s*\(/g)].length).toBeGreaterThan(0);
  });

  test("the gate itself has teeth: every wrong placement is reported, and the allowed shapes are not", () => {
    const wrong: SourceFile[] = [
      { file: "src/boxsv/core/build.ts", text: "const key = LamportPrivateKey.fromSeedBytes(seed);\n" },
      { file: "src/boxsv/core/build.ts", text: "const make = LamportPrivateKey.fromSeedBytes;\n" },
      { file: "desktop/src/main/service.ts", text: "import { fromTestSeed } from \"../../src/boxsv/core/test-support/fixtures\";\n" },
      { file: "desktop/src/main/service.ts", text: "const key = LamportPrivateKey.fromSeed(seed);\n" },
      { file: "src/boxsv/core/lamport.ts", text: "class A { static fromSeed(seed: Uint8Array) {} }\n" },
      { file: "src/boxsv/core/lamport.ts", text: "class A { static fromSeedBytes(seed: Uint8Array) {} }\n// see fromSeedBytes above\n" },
      { file: "src/boxsv/core/lamport.ts", text: "class A { static fromSeedBytes(seed: Uint8Array) { return other.fromSeedBytes(seed); } }\n" },
      { file: "src/boxsv/core/derive.ts", text: "const make = LamportPrivateKey.fromSeedBytes;\n" },
      { file: "src/boxsv/core/derive.ts", text: "// fromSeedBytes throws on a seed that is not 32 bytes\n" },
      { file: "src/boxsv/core/derive.ts", text: "const a = LamportPrivateKey.fromSeedBytes(x); const b = fromSeedBytes;\n" },
      { file: "src/boxsv/core/derive.ts", text: "export function fromTestSeed(text: string) {}\n" },
      { file: "src/index.ts", text: "export { fromTestSeed } from \"./boxsv/core/test-support/fixtures\";\n" },
      { file: "desktop/src/main/index.ts", text: "const { fromSeedBytes } = require(\"../lamport\");\n" },
    ];
    const reported = seedConstructorViolations(wrong);
    expect(reported).toHaveLength(wrong.length);
    for (const source of wrong) expect(reported.some((line) => line.startsWith(`${source.file}:`))).toBe(true);

    const allowed: SourceFile[] = [
      { file: "src/boxsv/core/lamport.ts", text: "class A { static fromSeedBytes(seed: Uint8Array): A { throw seed; } }\n" },
      { file: "src/boxsv/core/derive.ts", text: "// the only non-test code that may call LamportPrivateKey.fromSeedBytes(seed)\nconst key = LamportPrivateKey.fromSeedBytes(keySeed);\nreturn LamportPrivateKey.fromSeedBytes(other);\n" },
      { file: "src/boxsv/core/test-support/fixtures.ts", text: "export function fromTestSeed(text: string) { return fromTestSeed(text); }\n// the strict constructor is LamportPrivateKey.fromSeedBytes\n" },
      { file: "src/boxsv/core/derive.test.ts", text: "LamportPrivateKey.fromSeedBytes(x); fromTestSeed(y);\n" },
      { file: "desktop/test/service.test.ts", text: "fromTestSeed(y);\n" },
      { file: "src/solana.ts", text: "return Keypair.fromSeed(seed);\n" },
      { file: "desktop/src/main/service.ts", text: "const key = deriveBoxKey(seed, 0, 0);\n" },
    ];
    expect(seedConstructorViolations(allowed)).toEqual([]);
  });
});
