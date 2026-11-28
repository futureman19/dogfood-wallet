import { expect, test, afterEach } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { symlinkSync, linkSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "../testdata/sovereignty-proof";
import { EvidenceStore } from "./chain-evidence-store";
// Run the same code in a fresh process, including abrupt death at publication.
function child(source: string, root: string) {
  return Bun.spawnSync([process.execPath, "--no-install", "-e", source], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, S1_ROOT: root, DOGFOOD_WALLET_DIR: join(root, "forbidden-vault") },
    timeout: 10000,
  });
}
const prelude = `import fs from 'node:fs';import {fixture} from './testdata/sovereignty-proof';
  import {EvidenceStore} from './src/chain-evidence-store';
  const store=new EvidenceStore({root:process.env.S1_ROOT,key:Buffer.alloc(32,1),wallet:'fixture',chain:'mock'});`;
test("process death on either side of rename exposes exactly the old or new revision", async () => {
  for (const after of [false, true]) {
    const opts = sandbox(),
      store = new EvidenceStore(opts),
      old = fixture(),
      next = fixture(105);
    await store.put(old.input, old.tracker);
    const r = child(
      prelude +
        `const orig=fs.renameSync;fs.renameSync=(a,b)=>{if(${after})orig(a,b);process.exit(77)};
      const f=fixture(105);await store.put(f.input,f.tracker,1);`,
      opts.root,
    );
    expect(r.exitCode).toBe(77);
    const latest = await new EvidenceStore(opts).check(
      old.input.txid,
      after ? next.tracker : old.tracker,
    );
    expect(latest.revision).toBe(after ? 2 : 1);
    expect(latest.status).toBe("verified");
  }
});
test("offline source/import boundary and fresh-process tripwires", () => {
  const opts = sandbox();
  for (const file of ["chain-evidence", "chain-evidence-store"]) {
    const code = readFileSync(join(import.meta.dir, file + ".ts"), "utf8");
    expect(
      [...code.matchAll(/from ['"]([^'"]+)['"]/g)]
        .map((m) => m[1])
        .filter(
          (n) => !["@bsv/sdk", "./chain-evidence", "node:fs", "node:path", "node:crypto"].includes(n!),
        ),
    ).toEqual([]);
    expect(code).not.toMatch(/\b(fetch|broadcast|homedir|process\.env|require\s*\(|import\s*\()/);
  }
  const r = child(
    `globalThis.fetch=()=>{process.exit(80)};` +
      prelude +
      `const f=fixture();await store.put(f.input,f.tracker);const r=await store.check(f.input.txid,f.tracker);if(r.status!=='verified'||fs.existsSync(process.env.DOGFOOD_WALLET_DIR))process.exit(81);`,
    opts.root,
  );
  expect(r.exitCode).toBe(0);
  expect(readdirSync(opts.root)).toEqual([fixture().input.txid + ".s1"]);
});
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "s1-test-"));
  roots.push(root);
  return { root, key: Buffer.alloc(32, 1), wallet: "fixture", chain: "mock" };
}
test("requires explicit private context; rejects linked roots, multi-link and oversized envelopes", async () => {
  const opts = sandbox(),
    target = sandbox(),
    linked = join(opts.root, "link");
  symlinkSync(target.root, linked, "junction");
  for (const change of [
    { root: "relative" },
    { root: linked },
    { key: Buffer.alloc(31) },
    { chain: " " },
    { wallet: "" },
  ])
    expect(() => new EvidenceStore({ ...opts, ...change })).toThrow("invalid store");
  const store = new EvidenceStore(opts),
    { input, tracker } = fixture();
  await store.put(input, tracker);
  const file = join(opts.root, input.txid + ".s1"),
    alias = join(opts.root, "alias");
  linkSync(file, alias);
  await expect(store.check(input.txid, tracker)).rejects.toThrow("invalid store");
  rmSync(alias);
  truncateSync(file, 2 * 1024 * 1024 + 1);
  await expect(store.check(input.txid, tracker)).rejects.toThrow("invalid store");
});
test("pending recheck cannot return an obsolete revision after another writer commits", async () => {
  const opts = sandbox(),
    store = new EvidenceStore(opts),
    old = fixture(),
    next = fixture(108);
  await store.put(old.input, old.tracker);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<boolean>();
  const pending = store.check(old.input.txid, {
    ...old.tracker,
    isValidRootForHeight: async () => {
      entered.resolve();
      return release.promise;
    },
  });
  await entered.promise;
  await new EvidenceStore(opts).put(next.input, next.tracker, 1);
  release.resolve(true);
  await expect(pending).rejects.toThrow("conflict");
  expect((await store.check(old.input.txid, next.tracker)).revision).toBe(2);
});
test("ambiguous or failed root lookups leave historical evidence byte-for-byte unchanged", async () => {
  const opts = sandbox(), { input, tracker } = fixture();
  const open = () => new EvidenceStore(opts);
  await open().put(input, tracker);
  const path = join(opts.root, input.txid + ".s1"), original = readFileSync(path);
  const absent = { ...tracker, isValidRootForHeight: async () => false };
  let epoch = 0;
  for (const view of [
    absent,
    { ...absent, classifyRejectedRoot: async () => "unknown" as const },
    { ...absent, classifyRejectedRoot: async () => { throw Error("private details"); } },
    { ...absent, getVerificationContext: () => epoch,
      classifyRejectedRoot: async () => { epoch++; return "noncanonical" as const; } },
  ]) {
    await expect(open().check(input.txid, view)).rejects.toThrow("unavailable");
    expect(readFileSync(path)).toEqual(original);
    expect(open().history(input.txid)).toHaveLength(1);
  }
  expect(await open().check(input.txid, tracker)).toMatchObject({ status: "verified", revision: 1 });
});
test("encrypted restart, no duplicate, reorg with history, replacement requires revision", async () => {
  const opts = sandbox(),
    { input, tracker, rawTxHex } = fixture();
  const open = () => new EvidenceStore(opts);
  expect((await open().put(input, tracker)).revision).toBe(1);
  const path = join(opts.root, input.txid + ".s1");
  const bytes = readFileSync(path);
  expect(bytes.includes(rawTxHex)).toBe(false);
  expect((await open().put(input, tracker)).revision).toBe(1);
  expect(readFileSync(path)).toEqual(bytes);
  expect((await open().check(input.txid, tracker)).status).toBe("verified");
  const next = fixture(104, "33".repeat(32));
  expect(await open().check(input.txid, {
    ...next.tracker,
    classifyRejectedRoot: async (root, height) =>
      height === 101 && root === fixture().root ? "noncanonical" : "unknown",
  })).toMatchObject({
    status: "orphaned",
    revision: 2,
    evidence: { rawTxHex },
  });
  await expect(open().put(next.input, next.tracker)).rejects.toThrow("conflict");
  await expect(open().put(next.input, tracker, 2)).rejects.toThrow("unavailable");
  expect((await open().put(next.input, next.tracker, 2)).revision).toBe(3);
  expect(
    open()
      .history(input.txid)
      .map((r) => [r.observedStatus, r.evidence.blockHeight]),
  ).toEqual([
    ["verified", 101],
    ["orphaned", 101],
    ["verified", 104],
  ]);
});
test("wrong key, context and byte mutations never authorize a read", async () => {
  const opts = sandbox(),
    { input, tracker } = fixture();
  await new EvidenceStore(opts).put(input, tracker);
  for (const change of [{ wallet: "other" }, { chain: "other" }, { key: Buffer.alloc(32, 2) }])
    await expect(new EvidenceStore({ ...opts, ...change }).check(input.txid, tracker)).rejects.toThrow(
      "invalid store",
    );
  const path = join(opts.root, input.txid + ".s1"),
    bytes = readFileSync(path);
  for (const i of [0, 4, 16, 32, bytes.length - 1]) {
    const b = Buffer.from(bytes);
    b[i] ^= 1;
    writeFileSync(path, b);
    await expect(new EvidenceStore(opts).check(input.txid, tracker)).rejects.toThrow("invalid store");
  }
});
test("unavailable tracker cannot publish; stale temporary and lock leave complete old state readable", async () => {
  const opts = sandbox(),
    store = new EvidenceStore(opts),
    { input, tracker } = fixture();
  const down = {
    ...tracker,
    isValidRootForHeight: async () => {
      throw Error("internal");
    },
  };
  await expect(store.put(input, down)).rejects.toThrow("unavailable");
  expect(readdirSync(opts.root)).toEqual([]);
  await store.put(input, tracker);
  const path = join(opts.root, input.txid + ".s1");
  const bytes = readFileSync(path);
  await expect(store.check(input.txid, down)).rejects.toThrow("unavailable");
  writeFileSync(path + ".lock", "");
  writeFileSync(path + ".abandoned.tmp", "partial");
  const next = fixture(102);
  await expect(store.put(next.input, next.tracker, 1)).rejects.toThrow();
  expect(readFileSync(path)).toEqual(bytes);
  expect((await new EvidenceStore(opts).check(input.txid, tracker)).status).toBe("verified");
});
