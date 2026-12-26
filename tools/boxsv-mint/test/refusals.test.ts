// The refusals: every way the dry run must stop before it builds anything, and the proof that the
// tool cannot send: its runtime files import no network module, directly or through the wallet core
// modules they use.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PrivateKey } from "@bsv/sdk";
import { fromHex, sha256, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { maskedTemplateHashOf } from "../../../src/boxsv/core/state";
import { parseContent } from "../src/content";
import { RELEASE_OFFSETS, boxIdOf, collectionIdOf, issuerIdOfKey, loadDescriptorFile } from "../src/descriptor";
import { intentHashOf, planHashOf, type MintPlan } from "../src/planfile";
import { CONTENT, G3_DESCRIPTOR, buildArgs, filesUnder, planArgs, readPlan, runCli, workdir } from "./support/harness";

const SRC = join(import.meta.dir, "..", "src");

function descriptorWith(change: (d: Record<string, unknown>) => void, base = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "g3-testnet.json"), "utf8")) as Record<string, unknown>): string {
  const copy = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  change(copy);
  return JSON.stringify(copy, null, 1);
}

const SHA = "53b7f48ba23cbee339ec430e4efa0fdbe44f500ad953af14acaab6169ccc73dd";

/** The masked template hash of a collection (state.ts: "one value per collection (network, issuerId, collectionId)"): the testnet descriptor's code region with those three slots rewritten. */
function maskedHashOf(network: number, issuerId: string, collectionId: string): string {
  const testnet = loadDescriptorFile(join(import.meta.dir, "fixtures", "g3-testnet.json")).template;
  const code = Uint8Array.from(testnet.codeRegion);
  code[testnet.offsets.network] = 0x50 + network;
  code.set(fromHex(issuerId), testnet.offsets.issuerId);
  code.set(fromHex(collectionId), testnet.offsets.collectionId);
  return toHex(maskedTemplateHashOf(code, testnet.offsets));
}

/** A mainnet-shaped (network 02) descriptor built around a DISPOSABLE test key: not the launch collection. */
function mainnetShape(): { descriptor: string; content: string } {
  const publicKey = new PrivateKey(Array.from(sha256(utf8("boxsv-mint shape test, never fund"))), 10, "be", "error").toPublicKey().toString();
  const issuerId = issuerIdOfKey(publicKey);
  const collectionId = collectionIdOf(issuerId, "Mint shape test", 2);
  const masked = maskedHashOf(2, issuerId, collectionId);
  const descriptor = JSON.stringify({
    format: "boxsv-qps2-collection", version: 1, label: "mint-shape-test", network: "02",
    issuer: { kind: "key", publicKey }, issuerId, collectionId, name: "Mint shape test", size: 2,
    maskedTemplateHash: masked, classicPin: masked,
    artifactMd5: "db24a72ba5f80c5209fef6f5fddbb1bd", offsets: RELEASE_OFFSETS,
    sampleBoxIds: [{ n: 1, boxId: boxIdOf(collectionId, 1) }, { n: 2, boxId: boxIdOf(collectionId, 2) }],
  });
  const content = JSON.stringify({
    format: "boxsv-mint-content", version: 1, collection: { collectionId },
    boxes: [1, 2].map((n) => ({ n, label: `Shape ${n}`, files: [{ path: `shape/${n}.txt`, sha256: SHA, bytes: 25 }] })),
  });
  return { descriptor, content };
}

/** Writes a scratch file into a temporary folder and returns its path. */
function scratch(name: string, text: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "boxsv-mint-refusal-"));
  const path = join(dir, name);
  writeFileSync(path, text);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("a bad descriptor is refused, by field", () => {
  const cases: [string, string, RegExp][] = [
    ["a collectionId that does not derive from (issuerId, name, size)", descriptorWith((d) => { d.collectionId = "11".repeat(32); }), /DESCRIPTOR_IDENTITY/],
    ["an issuerId that is not the test label's hash", descriptorWith((d) => { d.issuerId = "22".repeat(32); }), /DESCRIPTOR_IDENTITY/],
    ["not JSON at all", "{ this is not json", /DESCRIPTOR_FORMAT/],
    ["an unknown field", descriptorWith((d) => { d.extra = 1; }), /DESCRIPTOR_FORMAT/],
    ["a TEST issuer identity on network 02 (mainnet)", descriptorWith((d) => { d.network = "02"; }), /DESCRIPTOR_NETWORK/],
    ["a prototype key as the network (\"constructor\")", descriptorWith((d) => { d.network = "constructor"; }), /DESCRIPTOR_NETWORK/],
    ["a prototype key as the network (\"toString\")", descriptorWith((d) => { d.network = "toString"; }), /DESCRIPTOR_NETWORK/],
    ["an artifact md5 that is not the compiled contract this repository carries", descriptorWith((d) => { d.artifactMd5 = "00".repeat(16); }), /DESCRIPTOR_TEMPLATE/],
    ["a masked template hash that is not the compiled contract's", descriptorWith((d) => { d.maskedTemplateHash = "33".repeat(32); d.classicPin = "33".repeat(32); }), /DESCRIPTOR_TEMPLATE/],
    ["a public key that is not a point of the curve", descriptorWith((d) => { d.issuer = { kind: "key", publicKey: `02${"00".repeat(32)}` }; }), /DESCRIPTOR_FIELD/],
    ["an uncompressed public key", descriptorWith((d) => { d.issuer = { kind: "key", publicKey: `04${"11".repeat(64)}` }; }), /DESCRIPTOR_FIELD/],
    ["a label with a capital letter", descriptorWith((d) => { d.label = "G3"; }), /DESCRIPTOR_FIELD/],
    ["a name with a trailing space", descriptorWith((d) => { d.name = "Genesis (testnet rehearsal) "; }), /DESCRIPTOR_FIELD/],
    ["a size of 0", descriptorWith((d) => { d.size = 0; }), /DESCRIPTOR_FIELD/],
    ["sample Box IDs that are not the collection's", descriptorWith((d) => { d.sampleBoxIds = [{ n: 1, boxId: "44".repeat(32) }]; }), /DESCRIPTOR_IDENTITY/],
    ["offsets that are not the release layout", descriptorWith((d) => { d.offsets = { ...(d.offsets as object), boxId: 186 }; }), /DESCRIPTOR_TEMPLATE/],
  ];
  for (const [what, text, code] of cases) {
    test(what, async () => {
      const file = scratch("bad.json", text);
      const { dir, cleanup } = await workdir();
      try {
        const run = await runCli(["plan", "--workdir", dir, "--descriptor", file.path, "--content", join(import.meta.dir, "fixtures", "content-g3.json"), "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
        expect(run.exit).toBe(1);
        expect(run.text).toMatch(code);
        expect(run.text).toContain("Nothing was sent");
        expect(existsSync(join(dir, "plan.json"))).toBe(false);
      } finally {
        file.cleanup();
        cleanup();
      }
    });
  }
});

describe("the refusals of the Boxes and their content", () => {
  test("a Box without a manifest entry stops before anything is built", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const run = await runCli(buildArgs(dir, [], "1-4"));
      expect(run.exit).toBe(1);
      expect(run.text).toMatch(/CONTENT_BOX/);
      expect(run.text).toContain("Box #4");
      expect(existsSync(join(dir, "build.json"))).toBe(false);
      expect(filesUnder(join(dir, "keys"))).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("a duplicate Box number is refused: in the command line and in the content file", async () => {
    const { dir, cleanup } = await workdir();
    const content = scratch("dup.json", JSON.stringify({ format: "boxsv-mint-content", version: 1, collection: { collectionId: "47981964fd629511d9bec0b66dcaf6b80ae57119455e75526e778c8007c0f64b" }, boxes: [{ n: 1, label: "a", files: [{ path: "a", sha256: SHA, bytes: 25 }] }, { n: 1, label: "b", files: [{ path: "b", sha256: SHA, bytes: 25 }] }] }));
    try {
      const twice = await runCli(buildArgs(dir, [], "1,2,2"));
      expect(twice.exit).toBe(1);
      expect(twice.text).toMatch(/MINT_BOXES/);
      expect(twice.text).toContain("minted once");
      const inContent = await runCli(["build", "--workdir", dir, "--descriptor", join(import.meta.dir, "fixtures", "g3-testnet.json"), "--content", content.path, "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
      expect(inContent.exit).toBe(1);
      expect(inContent.text).toMatch(/CONTENT_BOX/);
      expect(inContent.text).toContain("listed twice");
      expect(existsSync(join(dir, "build.json"))).toBe(false);
      expect(filesUnder(join(dir, "keys"))).toEqual([]);
    } finally {
      content.cleanup();
      cleanup();
    }
  });

  test("a Box number outside the collection, and a zero, are refused", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const outside = await runCli(planArgs(dir, [], "202"));
      expect(outside.exit).toBe(1);
      expect(outside.text).toMatch(/DESCRIPTOR_BOX/);
      expect(outside.text).toContain("201");
      const zero = await runCli(planArgs(dir, [], "0"));
      expect(zero.exit).toBe(2);
      expect(zero.text).toMatch(/Box numbers and ranges/);
      const fixture = await runCli(["plan", "--workdir", dir, "--descriptor", join(import.meta.dir, "fixtures", "fixture.json"), "--content", join(import.meta.dir, "fixtures", "content-fixture.json"), "--boxes", "2", "--box-value", "1000", "--fee-rate", "1"]);
      expect(fixture.exit).toBe(1);
      expect(fixture.text).toMatch(/DESCRIPTOR_BOX/);
    } finally {
      cleanup();
    }
  });

  test("key lines outside the wallet app's 1,024-line search window are refused: the wallet would never find the Boxes", async () => {
    const { dir, cleanup } = await workdir();
    try {
      // lines 2000 and up are beyond the window [0, 1024) of a wallet whose counter is 0
      const far = await runCli(planArgs(dir, ["--first-line", "2000"], "1"));
      expect(far.exit).toBe(1);
      expect(far.text).toContain("MINT_LINES");
      expect(far.text).toContain("search window [0, 1024)");
      expect(far.text).toContain("Nothing was built");
      // a first line below the wallet's counter is not a line this mint may issue
      const below = await runCli(planArgs(dir, ["--first-line", "0", "--wallet-next-line", "5"], "1"));
      expect(below.exit).toBe(1);
      expect(below.text).toContain("MINT_LINES");
      // the edge is exact: three Boxes on lines 1022..1024 cross it, 1021..1023 do not
      const edge = await runCli(planArgs(dir, ["--first-line", "1022"], "1-3"));
      expect(edge.exit).toBe(1);
      expect(edge.text).toContain("key lines 1022 to 1024");
      const inside = await runCli(planArgs(dir, ["--first-line", "1021"], "1-3"));
      expect(inside.exit, inside.text).toBe(0);
      expect(readPlan(join(dir, "plan.json")).boxes.map((box) => box.line)).toEqual([1021, 1022, 1023]);
      expect(readPlan(join(dir, "plan.json")).parameters.walletNextLine).toBe(0);
      // the real wallet's counter moves the window: lines 5000..5002 are fine for a wallet at 5000
      const other = await workdir();
      try {
        const moved = await runCli(planArgs(other.dir, ["--first-line", "5000", "--wallet-next-line", "5000"], "1-3"));
        expect(moved.exit, moved.text).toBe(0);
        expect(readPlan(join(other.dir, "plan.json")).parameters.walletNextLine).toBe(5000);
      } finally {
        other.cleanup();
      }
    } finally {
      cleanup();
    }
  });

  test("a content file made for another collection is refused", async () => {
    const { dir, cleanup } = await workdir();
    const file = scratch("other.json", JSON.stringify({ format: "boxsv-mint-content", version: 1, collection: { collectionId: "55".repeat(32) }, boxes: [{ n: 1, label: "a", files: [{ path: "a", sha256: "53b7f48ba23cbee339ec430e4efa0fdbe44f500ad953af14acaab6169ccc73dd", bytes: 25 }] }] }));
    try {
      const other = await runCli(["build", "--workdir", dir, "--descriptor", join(import.meta.dir, "fixtures", "g3-testnet.json"), "--content", file.path, "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
      expect(other.exit).toBe(1);
      expect(other.text).toMatch(/MINT_CONTENT/);
    } finally {
      file.cleanup();
      cleanup();
    }
  });

  test("a manifest with no file, a bad sha256, a path with '..', a duplicate path and a wrong format are refused", () => {
    const base = { format: "boxsv-mint-content", version: 1, collection: { collectionId: "47981964fd629511d9bec0b66dcaf6b80ae57119455e75526e778c8007c0f64b" } };
    const good = { path: "a/b.txt", sha256: "53b7f48ba23cbee339ec430e4efa0fdbe44f500ad953af14acaab6169ccc73dd", bytes: 25 };
    const cases: [string, string, RegExp][] = [
      ["no file", JSON.stringify({ ...base, boxes: [{ n: 1, label: "a", files: [] }] }), /at least one file/],
      ["a bad sha256", JSON.stringify({ ...base, boxes: [{ n: 1, label: "a", files: [{ ...good, sha256: "zz" }] }] }), /sha256 must be/],
      ["a path with '..'", JSON.stringify({ ...base, boxes: [{ n: 1, label: "a", files: [{ ...good, path: "../x" }] }] }), /clean POSIX relative path/],
      ["a backslash path", JSON.stringify({ ...base, boxes: [{ n: 1, label: "a", files: [{ ...good, path: "a\\b" }] }] }), /clean POSIX relative path/],
      ["a duplicate path", JSON.stringify({ ...base, boxes: [{ n: 1, label: "a", files: [good, { ...good }] }] }), /listed twice/],
      ["a wrong format", JSON.stringify({ ...base, format: "something-else", boxes: [{ n: 1, label: "a", files: [good] }] }), /not a boxsv-mint-content/],
      ["no collection", JSON.stringify({ ...base, collection: undefined, boxes: [{ n: 1, label: "a", files: [good] }] }), /collection/],
      ["an unknown field", JSON.stringify({ ...base, extra: 1, boxes: [{ n: 1, label: "a", files: [good] }] }), /unknown field/],
    ];
    for (const [what, text, code] of cases) {
      expect(() => parseContent(text), what).toThrow(code);
    }
  });
});

describe("the launch collection has no descriptor, and the tool says so", () => {
  test("plan without --descriptor names what is missing: the owner's issuer identity key", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const run = await runCli(["plan", "--workdir", dir, "--content", join(import.meta.dir, "fixtures", "content-g3.json"), "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
      expect(run.exit).toBe(2);
      expect(run.text).toContain("BoxSV Country");
      expect(run.text).toContain("issuer identity key");
      expect(run.text).toContain("does not guess");
    } finally {
      cleanup();
    }
  });

  test("a mainnet (network 02) descriptor dry-runs with disposable keys and says it is a dry run on mainnet", async () => {
    const { dir, cleanup } = await workdir();
    const { descriptor, content } = mainnetShape();
    const d = scratch("mainnet-shape.json", descriptor);
    const c = scratch("mainnet-shape-content.json", content);
    try {
      const run = await runCli(["plan", "--workdir", dir, "--descriptor", d.path, "--content", c.path, "--boxes", "1-2", "--box-value", "1000", "--fee-rate", "1"]);
      expect(run.exit, run.text).toBe(0);
      expect(run.text).toContain("network 02 is MAINNET");
      expect(run.text).toContain("DRY RUN");
      const plan = readPlan(join(dir, "plan.json"));
      expect(plan.collection.network).toBe("02");
      expect(plan.collection.networkName).toBe("mainnet");
      expect(plan.issuerWallet.address.startsWith("1")).toBe(true);
      expect(plan.boxes).toHaveLength(2);
      expect(plan.boxes[0]!.boxId).toBe(boxIdOf(plan.collection.collectionId, 1));
    } finally {
      d.cleanup();
      c.cleanup();
      cleanup();
    }
  });
});

describe("a one-time key never signs twice", () => {
  test("a second build in the same workdir is refused, after the first succeeded", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const first = await runCli(buildArgs(dir, [], "1"));
      expect(first.exit).toBe(0);
      // the ledger is bound to the wallet it was opened with: the marker under keys/ names this wallet's fingerprint
      const marker = JSON.parse(readFileSync(join(dir, "keys", "wallet"), "utf8")) as { format: string; fingerprint: string };
      expect(marker.format).toBe("boxsv-mint-ledger-wallet");
      expect(marker.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(readPlan(join(dir, "build.json")).issuerWallet.fingerprint).toBe(marker.fingerprint);
      // the plan file is never overwritten: refused before any key is touched
      const second = await runCli(buildArgs(dir, [], "1"));
      expect(second.exit).toBe(1);
      expect(second.text).toMatch(/never overwritten/);
      // and with the file gone, the ledger still holds the keys: a one-time key never signs twice
      rmSync(join(dir, "build.json"));
      rmSync(join(dir, "build.md"));
      const third = await runCli(buildArgs(dir, [], "1"));
      expect(third.exit).toBe(1);
      expect(third.text).toMatch(/MINT_LEDGER/);
      expect(third.text).toContain("never signed with twice");
      expect(existsSync(join(dir, "build.json"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("the ledger refuses another wallet: a one-time key is never signed with by two wallets", async () => {
    const { dir, cleanup } = await workdir();
    const other = await workdir();
    try {
      const first = await runCli(buildArgs(dir, [], "1-2"));
      expect(first.exit, first.text).toBe(0);
      const markerBefore = readFileSync(join(dir, "keys", "wallet"), "utf8");
      // another disposable wallet's file and password are put in the first workdir, and the plan files removed
      rmSync(join(dir, "build.json"));
      rmSync(join(dir, "build.md"));
      copyFileSync(join(other.dir, "issuer.disposable"), join(dir, "issuer.disposable"));
      copyFileSync(join(other.dir, "password.txt"), join(dir, "password.txt"));
      const swapped = await runCli(buildArgs(dir, [], "1-2"));
      expect(swapped.exit).toBe(1);
      expect(swapped.text).toContain("MINT_LEDGER");
      expect(swapped.text).toMatch(/the key ledger in .*keys was opened with another wallet \(its marker names fingerprint [0-9a-f]{64}, this wallet's is [0-9a-f]{64}\): a one-time key is never signed with by two wallets/);
      expect(swapped.text).toContain("Nothing was built");
      expect(existsSync(join(dir, "build.json"))).toBe(false);
      // the marker was not touched: it still names the wallet the ledger was opened with
      expect(readFileSync(join(dir, "keys", "wallet"), "utf8")).toBe(markerBefore);
    } finally {
      cleanup();
      other.cleanup();
    }
  }, 300_000);
});

describe("there is no way to send", () => {
  test("--broadcast, --send, --fund and the commands send and broadcast are not understood", async () => {
    const { dir, cleanup } = await workdir();
    try {
      for (const args of [["build", "--workdir", dir, "--broadcast"], ["send"], ["broadcast"], ["fund"], ["plan", "--workdir", dir, "--send"], ["build", "--workdir", dir, "--mint"]]) {
        const run = await runCli(args);
        expect(run.exit, args.join(" ")).toBe(2);
        expect(run.text, args.join(" ")).toContain("Nothing is sent");
      }
    } finally {
      cleanup();
    }
  });

  test("no runtime file imports a network module, directly or through the core modules it uses", () => {
    // every .ts under the tool's src, found by walking the directory (no hand-kept list), then the modules they import
    const toolSrc = join(SRC);
    const runtimeFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && entry.name.endsWith(".ts")) runtimeFiles.push(path);
      }
    };
    walk(toolSrc);
    expect(runtimeFiles.length).toBeGreaterThanOrEqual(8);
    // the only specifiers the runtime may name: the allowlist, and relative imports inside this tool and the wallet core
    const ALLOWED = new Set(["node:crypto", "node:fs", "node:path", "@bsv/sdk", "scryptlib"]);
    const NETWORK_IDENTIFIERS = [/\bBroadcast\b/, /\bARC\b/, /\bHttpClient\b/, /\bfetch\b/, /\bWebSocket\b/, /\bXMLHttpRequest\b/];
    const seen = new Set<string>();
    const offences: string[] = [];
    const visit = (path: string): void => {
      if (seen.has(path)) return;
      seen.add(path);
      const text = readFileSync(path, "utf8");
      for (const pattern of NETWORK_IDENTIFIERS) {
        if (pattern.test(text)) offences.push(`${path}: names ${pattern.source}`);
      }
      const specifiers = [
        ...[...text.matchAll(/\bfrom\s+["']([^"']+)["']/g)],
        ...[...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)],
        ...[...text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)],
        ...[...text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)],
      ].map((match) => match[1]!);
      for (const specifier of specifiers) {
        if (specifier.startsWith(".")) {
          const target = resolve(dirname(path), specifier).replace(/\\/g, "/");
          const file = [target, `${target}.ts`, `${target}/index.ts`].find((candidate) => existsSync(candidate));
          if (!file) { offences.push(`${path}: ${specifier} resolves to nothing`); continue; }
          if (!file.includes("/src/boxsv/core/") && !file.includes("/tools/boxsv-mint/src/")) { offences.push(`${path} imports ${specifier}: outside the wallet core and this tool`); continue; }
          if (/test-support/.test(file)) { offences.push(`${path} imports ${specifier}: test support in a runtime file`); continue; }
          visit(file);
          continue;
        }
        if (!ALLOWED.has(specifier)) offences.push(`${path} imports ${specifier}: not in the allowlist (${[...ALLOWED].sort().join(", ")})`);
      }
    };
    for (const file of runtimeFiles) visit(file);
    // the closure reaches into the wallet core (the VM, the builders, the ledger): more files than the tool has
    expect(seen.size).toBeGreaterThan(runtimeFiles.length);
    expect([...seen].some((file) => file.includes("/src/boxsv/core/vm"))).toBe(true);
    expect(offences).toEqual([]);
    // the test itself can see the words it forbids, so prove the scan would catch them
    const forbidden = ["import { Broadcast } from '@bsv/sdk'", "const c = new ARC()", "new HttpClient()", "await fetch(url)", "require('node:http')", "from '../../desktop/src/main/service'"];
    const wouldOffend = (line: string): boolean => {
      const specifiers = [...line.matchAll(/\bfrom\s+["']([^"']+)["']/g), ...line.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]!);
      return NETWORK_IDENTIFIERS.some((pattern) => pattern.test(line)) || specifiers.some((specifier) => !specifier.startsWith(".") && !ALLOWED.has(specifier)) || specifiers.some((specifier) => specifier.includes("desktop"));
    };
    for (const line of forbidden) expect(wouldOffend(line)).toBe(true);
    expect(wouldOffend("import { sha256 } from '../../../src/boxsv/core/bytes'")).toBe(false);
  });

  test("the wallet and the plan say, in their own words, that nothing is sent", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const run = await runCli(planArgs(dir, [], "1"));
      expect(run.exit).toBe(0);
      const plan = readPlan(join(dir, "plan.json"));
      expect(plan.dryRun.nothingSent).toBe(true);
      expect(plan.dryRun.note).toContain("Nothing is sent");
      expect(readFileSync(join(dir, "plan.md"), "utf8")).toContain("**Nothing is sent.**");
    } finally {
      cleanup();
    }
  });
});

describe("the wallet refuses what it must", () => {
  test("a second wallet create, a wrong password and a file that is not a disposable wallet", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const twice = await runCli(["wallet", "create", "--workdir", dir]);
      expect(twice.exit).toBe(1);
      expect(twice.text).toMatch(/WALLET_EXISTS/);
      const wrong = scratch("wrong-password.txt", "not the password\n");
      const opened = await runCli(["plan", "--workdir", dir, "--password-file", wrong.path, "--descriptor", join(import.meta.dir, "fixtures", "g3-testnet.json"), "--content", join(import.meta.dir, "fixtures", "content-g3.json"), "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
      expect(opened.exit).toBe(1);
      expect(opened.text).toMatch(/WALLET_PASSWORD/);
      wrong.cleanup();
      const other = mkdtempSync(join(tmpdir(), "boxsv-mint-notawallet-"));
      writeFileSync(join(other, "issuer.disposable"), Buffer.alloc(200, 7));
      const notWallet = await runCli(["plan", "--workdir", other, "--descriptor", join(import.meta.dir, "fixtures", "g3-testnet.json"), "--content", join(import.meta.dir, "fixtures", "content-g3.json"), "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
      expect(notWallet.exit).toBe(1);
      expect(notWallet.text).toMatch(/WALLET_FORMAT|WALLET_ARGUMENT/);
      rmSync(other, { recursive: true, force: true });
    } finally {
      cleanup();
    }
  });

  test("arguments that make no sense are not understood (exit 2)", async () => {
    const { dir, cleanup } = await workdir();
    const base = ["plan", "--workdir", dir, "--descriptor", join(import.meta.dir, "fixtures", "g3-testnet.json"), "--content", join(import.meta.dir, "fixtures", "content-g3.json"), "--box-value", "1000", "--fee-rate", "1"];
    try {
      for (const extra of [["--boxes", "1", "--seller-hash160", "00".repeat(20)], ["--boxes", "1", "--list-price", "5", "--seller-hash160", "00".repeat(20)], ["--boxes", "1", "--list-price", "5", "--seller-hash160", "zz"], ["--boxes", "1", "--list-price", "0"], ["--boxes", "1", "--fee-rate", "0/0"], ["--boxes", "1", "--fee-rate", "fast"], ["--boxes", "1", "--box-value", "-5"], ["--boxes", "1", "--first-line", "-1"], ["--boxes", "1", "--split-outputs", "0"], ["--boxes", "3-1"], ["--boxes", "1", "--from", "1", "--to", "2"], ["--from", "1"], ["--boxes", "x"], []]) {
        const run = await runCli([...base, ...extra]);
        expect(run.exit, extra.join(" ") || "(no boxes)").toBe(2);
      }
    } finally {
      cleanup();
    }
  });
});

describe("verify refuses", () => {
  test("a plan-mode file (nothing built), a file that is not a plan, and a plan of another collection", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const plan = await runCli(planArgs(dir, [], "1"));
      expect(plan.exit).toBe(0);
      const notBuilt = await runCli(["verify", "--plan", join(dir, "plan.json")]);
      expect(notBuilt.exit).toBe(1);
      expect(notBuilt.text).toContain("nothing to verify");
      const notAPlan = scratch("not-a-plan.json", "{\"hello\": 1}");
      const no = await runCli(["verify", "--plan", notAPlan.path]);
      expect(no.exit).toBe(1);
      notAPlan.cleanup();
      const built = await runCli(buildArgs(dir, [], "1"));
      expect(built.exit).toBe(0);
      const other = await runCli(["verify", "--plan", join(dir, "build.json"), "--descriptor", join(import.meta.dir, "fixtures", "fixture.json")]);
      expect(other.exit).toBe(1);
      expect(other.text).toContain("the plan was built for");
    } finally {
      cleanup();
    }
  });

  test("a plan that was edited AND re-hashed is refused by the checks behind the hash, each with its own sentence", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const built = await runCli(buildArgs(dir, [], "1-3"));
      expect(built.exit, built.text).toBe(0);
      const original = readPlan(join(dir, "build.json"));
      // a forger who recomputes both hashes: the fields agree with the hashes, so only the checks behind them can refuse
      const rehash = (plan: MintPlan): MintPlan => {
        const { planHash: _p, intentHash: _i, ...rest } = plan;
        const withIntent = { ...rest, intentHash: intentHashOf(rest) };
        return { ...withIntent, planHash: planHashOf(withIntent) };
      };
      const forged = (name: string, edit: (plan: MintPlan) => void): string => {
        const plan = JSON.parse(JSON.stringify(original)) as MintPlan;
        edit(plan);
        const file = join(dir, `${name}.json`);
        writeFileSync(file, `${JSON.stringify(rehash(plan), null, 2)}\n`);
        return file;
      };
      const cases: [name: string, file: string, sentence: RegExp][] = [
        ["keyIds", forged("keyIds", (p) => { p.boxes[0]!.keyIds[1] = "11".repeat(32); }), /Box #1 seal: the output's owner is [0-9a-f]+, the plan says 1111/],
        ["line", forged("line", (p) => { p.boxes[0]!.line = 5; }), /Box #1: the line index is not firstLine \+ \(n - 1\)/],
        ["files", forged("files", (p) => { p.boxes[0]!.files[0]!.sha256 = "22".repeat(32); }), /Box #1: the files listed do not hash to the contentRef the seal carries/],
        ["feeSats", forged("feeSats", (p) => { p.boxes[1]!.seal.feeSats = (BigInt(p.boxes[1]!.seal.feeSats) + 1n).toString(); }), /Box #2 seal: the fee \d+ sats is not the quoted budget of \d+ bytes at 1 sat per 1 bytes/],
        ["totals", forged("totals", (p) => { p.totals.bytes += 1; }), /totals\.bytes: the moves sum to \d+, the plan says \d+/],
        ["coinTwice", forged("coinTwice", (p) => { p.boxes[1]!.seal.coin = { ...p.boxes[0]!.seal.coin }; }), /Box #2 seal: the coin [0-9a-f]+:\d+ is spent by two moves/],
        ["boxList", forged("boxList", (p) => { p.parameters.boxes = [1, 2]; }), /the plan's Box list \[1, 2\] does not match its Box records \[1, 2, 3\]/],
      ];
      for (const [name, file, sentence] of cases) {
        const run = await runCli(["verify", "--plan", file]);
        expect(run.exit, `${name}: ${run.text}`).toBe(1);
        expect(run.text, name).toMatch(sentence);
      }
      // the untouched plan, re-hashed the same way, still passes: the refusals above come from the checks, not the re-hash
      const same = await runCli(["verify", "--plan", forged("same", () => {})]);
      expect(same.exit, same.text).toBe(0);
      // a signing key that is not the owner of the spent output: the plan's key list and the output's owner both changed to agree
      const wrongSigner = forged("wrongSigner", (p) => {
        p.boxes[0]!.seal.signingKeyId = "33".repeat(32);
      });
      const signer = await runCli(["verify", "--plan", wrongSigner]);
      expect(signer.exit).toBe(1);
      expect(signer.text).toMatch(/Box #1 seal: the signing key 33333333…3333 is not the owner of the spent output \([0-9a-f]{8}…[0-9a-f]{4}\)/);
    } finally {
      cleanup();
    }
  }, 300_000);

  test("with --descriptor and --content, verify compares the files' SHA-256 and every manifest", async () => {
    const { dir, cleanup } = await workdir();
    const relabelled = scratch("descriptor-relabelled.json", JSON.stringify({ ...JSON.parse(readFileSync(G3_DESCRIPTOR, "utf8")), label: "g3-testnet-relabelled" }, null, 1));
    const doc = JSON.parse(readFileSync(CONTENT, "utf8")) as { boxes: { files: { sha256: string }[] }[] };
    const changedFile = scratch("content-changed.json", JSON.stringify({ ...doc, boxes: doc.boxes.map((box, i) => (i === 0 ? { ...box, files: box.files.map((file, j) => (j === 0 ? { ...file, sha256: "44".repeat(32) } : file)) } : box)) }, null, 1));
    try {
      const built = await runCli(buildArgs(dir, [], "1-3"));
      expect(built.exit, built.text).toBe(0);
      const planFile = join(dir, "build.json");
      // the files the plan was built from: accepted, and it says what it compared
      const okDescriptor = await runCli(["verify", "--plan", planFile, "--descriptor", G3_DESCRIPTOR]);
      expect(okDescriptor.exit, okDescriptor.text).toBe(0);
      expect(okDescriptor.text).toContain("(SHA-256 compared)");
      const okContent = await runCli(["verify", "--plan", planFile, "--content", CONTENT]);
      expect(okContent.exit, okContent.text).toBe(0);
      expect(okContent.text).toContain("SHA-256 and every manifest compared");
      // another descriptor for the same collection (only the label differs): its SHA-256 is not the plan's
      const otherDescriptor = await runCli(["verify", "--plan", planFile, "--descriptor", relabelled.path]);
      expect(otherDescriptor.exit).toBe(1);
      expect(otherDescriptor.text).toMatch(/the descriptor file's SHA-256 is [0-9a-f]+, the plan was built from a descriptor whose SHA-256 is [0-9a-f]+/);
      // another content file: its SHA-256 is not the plan's
      const otherContent = await runCli(["verify", "--plan", planFile, "--content", changedFile.path]);
      expect(otherContent.exit).toBe(1);
      expect(otherContent.text).toMatch(/the content file's SHA-256 is [0-9a-f]+, the plan was built from a content file whose SHA-256 is [0-9a-f]+/);
      // a forger who writes the changed file's hash into the plan and re-hashes: the manifest of Box 1 no longer matches
      const plan = readPlan(planFile);
      plan.content.sha256 = toHex(sha256(utf8(readFileSync(changedFile.path, "utf8"))));
      const { planHash: _p, intentHash: _i, ...rest } = plan;
      const withIntent = { ...rest, intentHash: intentHashOf(rest) };
      const forgedFile = join(dir, "forged-content.json");
      writeFileSync(forgedFile, `${JSON.stringify({ ...withIntent, planHash: planHashOf(withIntent) }, null, 2)}\n`);
      const forged = await runCli(["verify", "--plan", forgedFile, "--content", changedFile.path]);
      expect(forged.exit).toBe(1);
      expect(forged.text).toMatch(/Box #1: the content file's manifest hashes to [0-9a-f]+, the plan's Box carries [0-9a-f]+: the plan was not built from this content file/);
    } finally {
      cleanup();
      relabelled.cleanup();
      changedFile.cleanup();
    }
  }, 300_000);
});
