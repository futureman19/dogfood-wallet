import { expect, test } from "bun:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateKey, Utils } from "@bsv/sdk";
import { issuerIdOf, verifyCoa } from "../../src/boxsv/core/coa";

function tagged(pub: string) {
  return createHash("sha256").update(Buffer.from("426f7853562f6973737565722f7631" + pub, "hex")).digest("hex");
}

test("wallet issuer pin matches the BoxSV domain", () => {
  const pub = PrivateKey.fromRandom().toPublicKey().toString();
  expect(issuerIdOf(pub)).toBe(tagged(pub));
});

test("disposable certificate verifies against the tagged pin only", () => {
  const v = JSON.parse(readFileSync(join(import.meta.dir, "test/vector.json"), "utf8"));
  const pin = { issuerId: tagged(v.pubkey), collectionId: v.certificate.collection.id };
  expect(v.issuerId).toBe(pin.issuerId);
  expect(v.verified).toBe(true);
  expect(verifyCoa(v.certificate, pin).issuer.pubkey).toBe(v.pubkey);
  expect(() => verifyCoa(v.certificate, { ...pin, issuerId: createHash("sha256").update(Buffer.from(v.pubkey, "hex")).digest("hex") })).toThrow();
});

test("issuer CLI offers offline commands", () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "issuer-key.ts"), "--help"]);
  expect(result.stdout.toString()).toMatch(/create[\s\S]*show[\s\S]*check/);
});

const password = "test-only-passphrase";
function temporary(fn: (path: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "issuer-"));
  return fn(join(dir, "key.json"), dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function cli(args: string[], ...answers: string[]) {
  const { run } = await import("./issuer-key");
  const lines: string[] = [];
  const status = await run(args, async () => Buffer.from(answers.shift()!), line => lines.push(line));
  return { status, lines };
}

test("create, reopen same scalar, no private bytes or WIF; show and check only public results", () => temporary(async (path, dir) => {
  const result = await cli(["create", "--out", path], password, password);
  const { loadIdentity, withIdentity } = await import("./identity");
  const data = loadIdentity(path);
  const { pubkey, issuerId } = data;
  expect(result).toEqual({ status: 0, lines: [pubkey, issuerId, path] });
  expect(readdirSync(dir)).toEqual(["key.json"]);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(pubkey).toMatch(/^0[23][a-f0-9]{64}$/);
  expect(secp256k1.ProjectivePoint.fromHex(pubkey).toHex(true)).toBe(pubkey);
  expect(issuerId).toBe(tagged(pubkey));
  expect(issuerId).toBe(issuerIdOf(pubkey));
  expect(data.kdf.scrypt).toEqual({ N: 131072, r: 8, p: 1, salt: expect.stringMatching(/^[a-f0-9]{32}$/) });
  const file = readFileSync(path);
  withIdentity(path, Buffer.from(password), key => {
    expect(key.toPublicKey().toString()).toBe(pubkey);
    const bytes = key.toArray("be", 32);
    for (const secret of [Buffer.from(bytes), Buffer.from(bytes).toString("hex"), key.toWif(), key.toWif([239]), Utils.toBase58Check(bytes, [128]), Utils.toBase58Check(bytes, [239])]) {
      expect(file.includes(secret)).toBe(false);
    }
  });
  expect(await cli(["show", path])).toEqual({ status: 0, lines: [pubkey, issuerId] });
  expect(await cli(["check", path], password)).toEqual({ status: 0, lines: ["yes"] });
  expect(await cli(["check", path], "wrong-password")).toEqual({ status: 1, lines: ["no"] });
  expect((await cli(["create", "--out", path], password, password)).status).toBe(1);
  expect(readFileSync(path).equals(file)).toBe(true);
}), 20000);

test("exclusive creation refuses a file arriving after the prompts start", () => temporary(async path => {
  const { run } = await import("./issuer-key");
  const lines: string[] = [];
  const status = await run(["create", "--out", path], async () => {
    writeFileSync(path, "preserve this");
    return Buffer.from(password);
  }, line => lines.push(line));
  expect(status).toBe(1);
  expect(readFileSync(path, "utf8")).toBe("preserve this");
  expect(lines.join("")).not.toContain(password);
}));

test("failed creation removes its own file without revealing the password", () => temporary(async (path, dir) => {
  const result = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test";
    import fs from "node:fs";
    const path = process.env.TEST_OUT;
    let forced = false;
    if (process.platform === "win32") {
      process.env.SystemRoot = path + ".missing";
    } else {
      mock.module("node:fs", () => ({ ...fs, default: fs, fsyncSync(fd) {
        forced = fs.fstatSync(fd).size > 0;
        throw Error("forced sync failure");
      }}));
    }
    const { run } = await import("./issuer-key.ts");
    const status = await run(["create", "--out", path], async () => Buffer.from(process.env.TEST_PASSWORD));
    process.exitCode = process.platform !== "win32" && !forced ? 2 : status;
  `], {
    cwd: import.meta.dir,
    env: { ...process.env, TEST_OUT: path, TEST_PASSWORD: password },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toStartWith("Failed.");
  expect(result.stdout.toString() + result.stderr.toString()).not.toContain(password);
  expect(readdirSync(dir)).toEqual([]);
}), 20000);

test("short and mismatched passwords write nothing", () => temporary(async (path, dir) => {
  for (const pair of [["é".repeat(11), "é".repeat(11)], [password, password + "!"]]) {
    expect((await cli(["create", "--out", path], ...pair)).status).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  }
}));

test("authenticate ciphertext, tag, salt, IV and timestamp; reject parameter and encoding changes", () => temporary(async path => {
  expect((await cli(["create", "--out", path], password, password)).status).toBe(0);
  const original = readFileSync(path, "utf8");
  for (const field of ["ciphertext", "tag", "salt", "iv", "createdAt", "issuerId"]) {
    const data = JSON.parse(original);
    const obj = field === "salt" ? data.kdf.scrypt : data;
    obj[field] = (obj[field][0] === "1" ? "0" : "1") + obj[field].slice(1);
    writeFileSync(path, JSON.stringify(data) + "\n");
    expect(await cli(["check", path], password)).toEqual({ status: 1, lines: ["no"] });
  }
  for (const text of [original + " ", original.replace('"N":131072', '"N":262144')]) {
    writeFileSync(path, text);
    expect((await cli(["show", path])).status).toBe(1);
  }
}), 20000);
