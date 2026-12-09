import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

// A source gate. The wallet store runs its tests at the container's floor scrypt cost and with a short
// idle interval through one option, `testOnly`; nothing but a test file may pass it, and nothing
// outside the tests may name the deterministic seal (decision O). The gate reads every source file
// under src/ and desktop/src/ and fails on the first breach, naming its line. It is a textual check,
// at identifier level, like the gates of derive-gate.test.ts and wallet-container.test.ts: it catches
// a name written out, not an alias fetched by reflection.

const REPO = resolve(import.meta.dir, "..", "..");
/** The one file outside the tests that may name the option: it defines it. */
const STORE = "desktop/src/main/wallet-store.ts";
const STORE_TEST = "desktop/test/wallet-store.test.ts";
const CONTAINER = "src/boxsv/core/wallet-container.ts";
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const TEST_SUPPORT = /(^|\/)test-support\//;
const SOURCE_FILE = /\.(ts|tsx|js|mjs|cjs)$/;
/** The deterministic seal: every random byte chosen by the caller, and with it the floor scrypt cost. */
const DETERMINISTIC = [/\bsealWalletContainerWithMaterial\b/, /\bsealDeterministically\b/];
const TEST_OPTION = /\btestOnly\b/;
/** What the store module may import: a node: builtin, the SDK, a core module. Electron is none of them. */
const STORE_IMPORT = /^(node:[a-z0-9_/]+|@bsv\/sdk|\.{1,2}\/.*\/src\/boxsv\/core\/[a-z-]+)$/;
const IMPORT = /\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']|\brequire\s*\(\s*["']([^"']+)["']/g;

interface Source {
  /** A path from the repository root, with forward slashes. */
  file: string;
  text: string;
}

const isTest = (file: string): boolean => TEST_FILE.test(file) || TEST_SUPPORT.test(file);

/** Every line of a file that is not a test's and breaks the rule, as `file:line: why`. An empty list for a test file, and for the one module each name belongs to. */
function misplacements(source: Source): string[] {
  const out: string[] = [];
  if (isTest(source.file)) return out;
  source.text.split("\n").forEach((line, at) => {
    const named = source.file === CONTAINER ? undefined : DETERMINISTIC.find((rule) => rule.test(line));
    if (named !== undefined) {
      out.push(`${source.file}:${at + 1}: names ${named.source.replace(/\\b/g, "")}, which only the tests and the container's own test support may use`);
      return;
    }
    if (source.file !== STORE && TEST_OPTION.test(line)) out.push(`${source.file}:${at + 1}: names the wallet store's test option, which only test files may pass`);
  });
  return out;
}

/** Every import of the store module that is not a node: builtin, the SDK or a core module. */
function foreignImports(text: string): string[] {
  const out: string[] = [];
  for (const found of text.matchAll(IMPORT)) {
    const specifier = found[1] ?? found[2] ?? found[3];
    if (specifier !== undefined && !STORE_IMPORT.test(specifier)) out.push(specifier);
  }
  return out;
}

/** Every source file under a directory, node_modules excepted. */
function sources(dir: string): Source[] {
  const out: Source[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(path);
        continue;
      }
      if (SOURCE_FILE.test(entry.name)) out.push({ file: relative(REPO, path).split(sep).join("/"), text: readFileSync(path, "utf8") });
    }
  };
  walk(dir);
  return out;
}

const running = (file: string): Source[] => sources(join(REPO, file));
const all: Source[] = [...running("src"), ...running(join("desktop", "src"))];
const names = (files: Source[]): string[] => files.map((source) => source.file);

describe("the wallet store's speed for tests", () => {
  test("is reachable from the tests only: no other file under src/ or desktop/src/ names the option or the deterministic seal", () => {
    expect(all.length).toBeGreaterThan(20);
    expect(all.flatMap(misplacements)).toEqual([]);
    // the gate is not vacuous: the store names the option it defines, the container the seal it defines, a test passes the option
    expect(names(all.filter((source) => !isTest(source.file) && TEST_OPTION.test(source.text)))).toEqual([STORE]);
    expect(names(all.filter((source) => !isTest(source.file) && /sealWalletContainerWithMaterial/.test(source.text)))).toEqual([CONTAINER]);
    expect(TEST_OPTION.test(readFileSync(join(REPO, STORE_TEST), "utf8"))).toBe(true);
  });

  test("the store module imports node: builtins, @bsv/sdk and the core modules only: electron is not among them", () => {
    const store = all.find((source) => source.file === STORE);
    if (store === undefined) throw new Error(`${STORE} is missing`);
    const imported = [...store.text.matchAll(IMPORT)].map((found) => found[1] ?? found[2] ?? found[3]);
    expect(imported.length).toBeGreaterThan(5);
    expect(foreignImports(store.text)).toEqual([]);
    expect(imported.some((specifier) => specifier?.startsWith("node:"))).toBe(true);
    expect(imported).toContain("@bsv/sdk");
  });

  test("the session keeps no password: after an opening the store holds the file's data key, as bytes, and nothing else to write with", () => {
    const store = all.find((source) => source.file === STORE);
    if (store === undefined) throw new Error(`${STORE} is missing`);
    // the shape of what the store holds while unlocked, as the module declares it, its comments left out
    const declared = store.text.match(/(?:^|\n)interface Session \{[\s\S]*?\n\}/);
    if (declared === null) throw new Error("the store declares no Session interface");
    const session = declared[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(session).toMatch(/\bdataKey: Uint8Array;/);
    expect(session).toMatch(/\bwrapHeader: Uint8Array;/);
    expect(session).not.toMatch(/password/);
    // a password is an argument of an opening or of setup only: it is never stored in a field of the store
    const fields = store.text.match(/(?:^|\n)  (?:readonly )?#\w+[:=][^\n]*/g) ?? [];
    expect(fields.length).toBeGreaterThan(10);
    expect(fields.filter((field) => /password/i.test(field))).toEqual([]);
  });

  test("the gate reports a wrong placement, and where it is", () => {
    const wrong: [Source, RegExp][] = [
      [{ file: "desktop/src/main/service.ts", text: "const store = WalletStore.open({ dataDir, testOnly: { seal } });" }, /^desktop\/src\/main\/service\.ts:1: names the wallet store's test option/],
      [{ file: "src/boxsv/core/build.ts", text: "// a fast path for the tests\nconst options = { testOnly: true };" }, /^src\/boxsv\/core\/build\.ts:2: names the wallet store's test option/],
      [{ file: "desktop/src/main/index.ts", text: 'import { sealDeterministically } from "../../src/boxsv/core/test-support/wallet-container";' }, /^desktop\/src\/main\/index\.ts:1: names sealDeterministically/],
      [{ file: "src/boxsv/core/store.ts", text: "const file = await sealWalletContainerWithMaterial(payload, password, material);" }, /^src\/boxsv\/core\/store\.ts:1: names sealWalletContainerWithMaterial/],
      [{ file: "desktop/src/main/wallet-store.ts", text: "this.#seal = options.testOnly?.seal ?? productionSeal;\nconst other = sealDeterministically(payload);" }, /^desktop\/src\/main\/wallet-store\.ts:2: names sealDeterministically/],
    ];
    for (const [source, expected] of wrong) {
      const found = misplacements(source);
      expect(found.length).toBe(1);
      expect(found[0]).toMatch(expected);
    }
    // the right placements are reported nowhere
    const right: Source[] = [
      { file: STORE, text: "this.#seal = options.testOnly?.seal ?? productionSeal;" },
      { file: STORE_TEST, text: "testOnly: { seal: floorSeal }; sealDeterministically(payload, password);" },
      { file: "src/boxsv/core/test-support/wallet-container.ts", text: "sealDeterministically" },
      { file: CONTAINER, text: "return sealWalletContainerWithMaterial(payload, password, material);" },
      { file: "desktop/src/main/service.ts", text: "// nothing of the tests here" },
      { file: "desktop/src/main/wallet-store.ts", text: "import { zero } from \"../../../src/boxsv/core/bytes\";" },
    ];
    for (const source of right) expect(misplacements(source)).toEqual([]);
    // and an import the store may not make is named
    expect(foreignImports('import { app } from "electron";')).toEqual(["electron"]);
    expect(foreignImports('const electron = await import("electron/app");')).toEqual(["electron/app"]);
    expect(foreignImports('const electron = require("electron");')).toEqual(["electron"]);
    expect(foreignImports('import { readFileSync } from "fs";')).toEqual(["fs"]);
    // the gate reads text, so a comment is held to the same rule as a line of code
    expect(foreignImports('// a comment may not say from "nothing" either')).toEqual(["nothing"]);
    expect(
      foreignImports(
        [
          'import { join } from "node:path";',
          'import { PrivateKey } from "@bsv/sdk";',
          'import { zero } from "../../../src/boxsv/core/bytes";',
          'import type { LedgerRecord } from "../../../src/boxsv/core/ledger";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
