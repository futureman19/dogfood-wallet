import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createIdentity } from "./identity";
import { fixtureJson, fixtureRecord } from "./test/record";

// THE OFFLINE GATE of the issuer-key tool. The ceremony reference requires "no network call anywhere in
// the tool": no blockchain API, no broadcast, nothing sent. Two checks:
//   1. textual: the tool's runtime sources name no network module or API, and every import they reach,
//      transitively, is a local module, @bsv/sdk, or a node builtin that cannot open a socket;
//   2. at run time: show, check, sign-coa and --help run with every network entry point replaced by a
//      recorder, and the recorder is never called.
// The textual gate is strict on purpose (a mention in a comment fails too); it cannot see a name built at
// runtime, which code review covers.

const tool = import.meta.dir;
const repo = resolve(tool, "../..");

function runtimeSources(): { file: string; text: string }[] {
  return readdirSync(tool)
    .filter(name => name.endsWith(".ts") && !/\.test\.ts$/.test(name))
    .sort()
    .map(name => ({ file: name, text: readFileSync(join(tool, name), "utf8") }));
}

/** `import ... from "x"`, `import "x"`, `export ... from "x"`, `import("x")`. */
const IMPORT = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

function specifiers(text: string): string[] {
  return [...text.matchAll(IMPORT)].map(match => match[1]!);
}

/** Local modules, the SDK, and node builtins that cannot open a socket. */
const ALLOWED_IMPORT = /^(?:node:(?:fs|path|crypto|buffer|os|util|url|child_process|assert|stream)|@bsv\/sdk|\.\.?\/)/;

const FORBIDDEN: [RegExp, string][] = [
  [/\bfetch\b/, "fetch"],
  [/\b(?:WebSocket|XMLHttpRequest|EventSource)\b/, "a browser or WebSocket API"],
  [/\bBun\s*\./, "a Bun API"],
  [/\brequire\s*\(/, "require"],
  [/\b(?:http|https|net|tls|dns|dgram)\s*\.\s*\w+/, "a node network module"],
  [/\b(?:undici|node-fetch|axios|superagent)\b/, "an HTTP client library"],
];

describe("the issuer-key tool is offline", () => {
  const sources = runtimeSources();

  test("the runtime sources name no network module or API", () => {
    const files = sources.map(source => source.file);
    expect(files).toEqual(["identity.ts", "issuer-key.ts", "mint-record.ts", "sign-coa.ts"]);
    const violations: string[] = [];
    for (const { file, text } of sources) {
      for (const [pattern, what] of FORBIDDEN) {
        for (const match of text.matchAll(new RegExp(pattern.source, "g"))) {
          violations.push(`${file}:${text.slice(0, match.index).split("\n").length}: ${what}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("every import the runtime sources reach, transitively, is local, @bsv/sdk or a socketless node builtin", () => {
    const seen = new Set<string>();
    const queue = sources.map(source => join(tool, source.file));
    const violations: string[] = [];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const specifier of specifiers(readFileSync(file, "utf8"))) {
        if (!ALLOWED_IMPORT.test(specifier)) violations.push(`${relative(repo, file)}: imports ${specifier}`);
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        const resolved = [`${target}.ts`, target].find(candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile());
        if (!resolved) violations.push(`${relative(repo, file)}: cannot resolve ${specifier}`);
        else if (/[\\/]test-support[\\/]|\.test\.ts$/.test(resolved)) violations.push(`${relative(repo, file)}: reaches test code through ${specifier}`);
        else queue.push(resolved);
      }
    }
    expect(violations).toEqual([]);
    // what the tool reaches, for the reviewer: its own files and two core modules, nothing else
    expect([...seen].map(file => relative(repo, file).replaceAll("\\", "/")).sort()).toEqual([
      "src/boxsv/core/bytes.ts",
      "src/boxsv/core/coa.ts",
      "tools/issuer-key/identity.ts",
      "tools/issuer-key/issuer-key.ts",
      "tools/issuer-key/mint-record.ts",
      "tools/issuer-key/sign-coa.ts",
    ]);
  });

  test("show, check, sign-coa and --help run with every network entry point forbidden", async () => {
    const dir = mkdtempSync(join(tmpdir(), "issuer-offline-"));
    const calls: string[] = [];
    const deny = (name: string) => () => {
      calls.push(name);
      throw new Error(`NETWORK FORBIDDEN: ${name}`);
    };
    const saved = { fetch: globalThis.fetch, connect: Bun.connect, listen: Bun.listen };
    globalThis.fetch = deny("fetch") as unknown as typeof fetch;
    Object.assign(Bun, { connect: deny("Bun.connect"), listen: deny("Bun.listen") });
    try {
      const password = "test-only-passphrase";
      const identity = join(dir, "identity.json");
      const { issuerId } = createIdentity(identity, Buffer.from(password), Buffer.from(password));
      const record = join(dir, "record.json");
      writeFileSync(record, fixtureJson(fixtureRecord(issuerId, { size: 2 })));
      const out = join(dir, "certificates.json");
      const { run } = await import("./issuer-key");
      const lines: string[] = [];
      for (const args of [["--help"], ["show", identity], ["check", identity], ["sign-coa", record, "--identity", identity, "--out", out]]) {
        expect(await run(args, async () => Buffer.from(password), line => lines.push(line))).toBe(0);
      }
      expect(lines).toContain("yes");
      expect(lines).toContain("Signed 2 certificates");
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = saved.fetch;
      Object.assign(Bun, { connect: saved.connect, listen: saved.listen });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
