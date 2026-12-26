import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createIdentity } from "./identity";
import { fixtureJson, fixtureRecord } from "./test/record";

// THE OFFLINE GATE of the issuer-key tool. The ceremony reference requires "no network call anywhere in
// the tool": no blockchain API, no broadcast, nothing sent. Three checks:
//   1. textual: the tool's runtime sources name no network module or API, and every import they reach,
//      transitively, is a local module, @bsv/sdk, or one of the allowed node builtins: fs, path, crypto,
//      buffer, os, util, url, assert and stream, none of which can open a socket;
//   2. textual: node:child_process is imported by identity.ts only, for the two System32 executables
//      `create` runs on Windows (whoami.exe and icacls.exe, to restrict the empty file's permissions);
//   3. at run time, in a child process with node:child_process taped and node:http, node:https,
//      node:net and node:dns replaced by recorders that refuse: --help, create, show, check and a full
//      sign-coa call no network entry point, and the only executables run are those two on Windows.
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

/** `import ... from "x"`, `import "x"`, `export ... from "x"`, `import("x")` with a plain string literal. */
const IMPORT = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

function specifiers(text: string): string[] {
  return [...text.matchAll(IMPORT)].map(match => match[1]!);
}

/** Local modules, the SDK, and the node builtins that cannot open a socket. node:child_process is allowed in identity.ts only (checked below). */
const ALLOWED_IMPORT = /^(?:node:(?:fs|path|crypto|buffer|os|util|url|assert|stream|child_process)|@bsv\/sdk|\.\.?\/)/;
const CHILD_PROCESS_USER = "tools/issuer-key/identity.ts";

const FORBIDDEN: [RegExp, string][] = [
  [/\bfetch\b/, "fetch"],
  [/\b(?:WebSocket|XMLHttpRequest|EventSource)\b/, "a browser or WebSocket API"],
  [/\bBun\s*\./, "a Bun API"],
  [/\brequire\s*\(/, "require"],
  [/\bgetBuiltinModule\b/, "process.getBuiltinModule"],
  [/\bimport\s*\(\s*(?!["'])/, "a computed or backtick import"],
  [/\b(?:http|https|net|tls|dns|dgram)\s*\.\s*\w+/, "a node network module"],
  [/\b(?:undici|node-fetch|axios|superagent)\b/, "an HTTP client library"],
];

/** What the child process taped, in order. */
interface Taped {
  module: string;
  name: string;
  program: string | null;
  args: string[] | null;
}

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

  test("every import the runtime sources reach, transitively, is local, @bsv/sdk or an allowed node builtin; child_process in identity.ts only", () => {
    const seen = new Set<string>();
    const queue = sources.map(source => join(tool, source.file));
    const violations: string[] = [];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const where = relative(repo, file).replaceAll("\\", "/");
      for (const specifier of specifiers(readFileSync(file, "utf8"))) {
        if (!ALLOWED_IMPORT.test(specifier)) violations.push(`${where}: imports ${specifier}`);
        if (specifier === "node:child_process" && where !== CHILD_PROCESS_USER) violations.push(`${where}: imports ${specifier}, which identity.ts alone may import`);
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        const resolved = [`${target}.ts`, target].find(candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile());
        if (!resolved) violations.push(`${where}: cannot resolve ${specifier}`);
        else if (/[\\/]test-support[\\/]|\.test\.ts$/.test(resolved)) violations.push(`${where}: reaches test code through ${specifier}`);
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

  test("show, check, sign-coa and --help run with fetch and the Bun network entry points forbidden", async () => {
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

  test("--help, create, show, check and sign-coa run with child_process taped and every node network module forbidden", () => {
    const dir = mkdtempSync(join(tmpdir(), "issuer-offline-child-"));
    const password = "test-only-passphrase";
    const result = join(dir, "result.json");
    // The child tapes the process module (delegating, because create needs whoami and icacls on Windows) and
    // replaces the network modules and globals with recorders that refuse. The modules are taped before
    // the tool is imported, so every named import in the tool goes through them.
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { mock } from "bun:test";
      import * as cp from "node:child_process";
      import * as http from "node:http";
      import * as https from "node:https";
      import * as net from "node:net";
      import * as dns from "node:dns";
      import { writeFileSync } from "node:fs";
      const calls = [];
      const taped = (mod, real, names, refuse) => {
        const out = { ...real, default: real };
        for (const name of names) {
          const fn = real[name];
          if (typeof fn !== "function") continue;
          out[name] = (...args) => {
            calls.push({ module: mod, name, program: typeof args[0] === "string" ? args[0] : null, args: Array.isArray(args[1]) ? args[1].map(String) : null });
            if (refuse) throw new Error("NETWORK FORBIDDEN: " + mod + "." + name);
            return fn(...args);
          };
        }
        return out;
      };
      mock.module("node:child_process", () => taped("node:child_process", cp, ["execFileSync", "execSync", "spawnSync", "spawn", "exec", "execFile"], false));
      mock.module("node:http", () => taped("node:http", http, ["request", "get", "createServer"], true));
      mock.module("node:https", () => taped("node:https", https, ["request", "get", "createServer"], true));
      mock.module("node:net", () => taped("node:net", net, ["connect", "createConnection", "createServer"], true));
      mock.module("node:dns", () => taped("node:dns", dns, ["lookup", "resolve", "resolve4", "resolve6"], true));
      const deny = (name) => (...args) => { calls.push({ module: "global", name, program: null, args: null }); throw new Error("NETWORK FORBIDDEN: " + name); };
      globalThis.fetch = deny("fetch");
      Object.assign(Bun, { connect: deny("Bun.connect"), listen: deny("Bun.listen") });
      const dir = process.env.TEST_DIR;
      const password = process.env.TEST_PASSWORD;
      const { run } = await import("./issuer-key.ts");
      const { fixtureJson, fixtureRecord } = await import("./test/record.ts");
      // the taping harness itself looks builtins up while it installs; the recorder goes on once the tool is loaded
      if (typeof process.getBuiltinModule === "function") { try { process.getBuiltinModule = deny("process.getBuiltinModule"); } catch {} }
      const lines = [];
      const prompts = [];
      const ask = async (prompt) => { prompts.push(prompt); return Buffer.from(password); };
      const statuses = [];
      const identity = dir + "/identity.json";
      statuses.push(await run(["--help"], ask, (line) => lines.push(line)));
      statuses.push(await run(["create", "--out", identity], ask, (line) => lines.push(line)));
      const issuerId = lines[lines.length - 2];
      writeFileSync(dir + "/record.json", fixtureJson(fixtureRecord(issuerId, { size: 2 })));
      statuses.push(await run(["show", identity], ask, (line) => lines.push(line)));
      statuses.push(await run(["check", identity], ask, (line) => lines.push(line)));
      statuses.push(await run(["sign-coa", dir + "/record.json", "--identity", identity, "--out", dir + "/certificates.json"], ask, (line) => lines.push(line)));
      writeFileSync(process.env.TEST_RESULT, JSON.stringify({ calls, statuses, lines, prompts }));
    `], {
      cwd: import.meta.dir,
      env: { ...process.env, TEST_DIR: dir, TEST_PASSWORD: password, TEST_RESULT: result },
    });
    try {
      expect(child.stderr.toString()).not.toContain("NETWORK FORBIDDEN");
      expect(child.exitCode).toBe(0);
      const taped: { calls: Taped[]; statuses: number[]; lines: string[]; prompts: string[] } = JSON.parse(readFileSync(result, "utf8"));
      expect(taped.statuses).toEqual([0, 0, 0, 0, 0]);
      expect(taped.prompts).toEqual(["New password (12 or more characters): ", "Repeat password: ", "Password: ", "Password: "]);
      expect(taped.lines).toContain("yes");
      expect(taped.lines).toContain("Signed 2 certificates");
      expect(readdirSync(dir).sort()).toEqual(["certificates.json", "identity.json", "record.json", "result.json"]);
      // nothing from the network modules or the globals
      expect(taped.calls.filter(call => call.module !== "node:child_process")).toEqual([]);
      const executables = taped.calls.filter(call => call.module === "node:child_process");
      if (process.platform === "win32") {
        // identity.ts's ownerOnly: whoami for the owner's SID, then icacls on the still-empty file
        const system32 = join(process.env.SystemRoot!, "System32");
        expect(executables).toEqual([
          { module: "node:child_process", name: "execFileSync", program: join(system32, "whoami.exe"), args: ["/user", "/fo", "csv", "/nh"] },
          { module: "node:child_process", name: "execFileSync", program: join(system32, "icacls.exe"), args: [resolve(dir, "identity.json"), "/inheritance:r", "/grant:r", expect.stringMatching(/^\*S-1-[0-9-]+:F$/)] },
        ]);
      } else {
        // no permission step outside Windows: no executable at all
        expect(executables).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
