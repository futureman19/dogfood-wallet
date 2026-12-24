import { PrivateKey, PublicKey } from "@bsv/sdk";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { isUtf8 } from "node:buffer";
import { issuerIdOf } from "../../src/boxsv/core/coa";

const format = "boxsv-issuer-identity/v1";
const cipher = "aes-256-gcm";
const params = { N: 131072, r: 8, p: 1 };

function header(salt: string, iv: string, pubkey: string, createdAt: string) {
  return { format, kdf: { scrypt: { ...params, salt } }, cipher, iv, pubkey, issuerId: issuerIdOf(pubkey), createdAt };
}
type Header = ReturnType<typeof header>;
function record(h: Header, ciphertext: string, tag: string) {
  const { format, kdf, cipher, iv, pubkey, issuerId, createdAt } = h;
  return { format, kdf, cipher, iv, ciphertext, tag, pubkey, issuerId, createdAt };
}
function serialize(data: ReturnType<typeof record>) {
  return JSON.stringify(data) + "\n";
}
function hex(value: unknown, bytes: number): string {
  if (typeof value !== "string" || value.length !== bytes * 2 || !/^[0-9a-f]+$/.test(value)) throw Error("Invalid encoding");
  return value;
}

// Public inspection only. Reconstructing the exact file also rejects duplicate keys,
// substituted KDF parameters, extra fields and alternate byte encodings.
export function loadIdentity(path: string) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 2048) throw Error("Invalid file");
  const text = readFileSync(path, "utf8");
  const d = JSON.parse(text);
  const pub = hex(d.pubkey, 33);
  const point = PublicKey.fromString(pub);
  if (!point.validate() || point.toString() !== pub) throw Error("Invalid point");
  const h = header(hex(d.kdf.scrypt.salt, 16), hex(d.iv, 12), pub, new Date(d.createdAt).toISOString());
  const data = record(h, hex(d.ciphertext, 32), hex(d.tag, 16));
  if (serialize(data) !== text) throw Error("Invalid identity");
  return data;
}

function derive(password: Buffer, h: Header) {
  return scryptSync(password, Buffer.from(h.kdf.scrypt.salt, "hex"), 32, { ...params, maxmem: 256 * 1024 * 1024 });
}

function encrypt(key: PrivateKey, password: Buffer) {
  const h = header(randomBytes(16).toString("hex"), randomBytes(12).toString("hex"), key.toPublicKey().toString(), new Date().toISOString());
  const aes = derive(password, h);
  const bytes = key.toArray("be", 32);
  const plain = Buffer.from(bytes);
  try {
    const enc = createCipheriv(cipher, aes, Buffer.from(h.iv, "hex"));
    enc.setAAD(Buffer.from(JSON.stringify(h)));
    const encrypted = Buffer.concat([enc.update(plain), enc.final()]);
    return record(h, encrypted.toString("hex"), enc.getAuthTag().toString("hex"));
  } finally {
    plain.fill(0);
    bytes.fill(0);
    aes.fill(0);
  }
}

// Synchronous, trusted in-process consumer only. Never return the scalar to the CLI.
export function withIdentity(path: string, password: Buffer, use: (key: PrivateKey) => void): void {
  const { ciphertext, tag, ...h } = loadIdentity(path);
  const aes = derive(password, h);
  let plain: Buffer | undefined;
  let bytes: number[] | undefined;
  try {
    const dec = createDecipheriv(cipher, aes, Buffer.from(h.iv, "hex"));
    dec.setAAD(Buffer.from(JSON.stringify(h)));
    dec.setAuthTag(Buffer.from(tag, "hex"));
    plain = dec.update(Buffer.from(ciphertext, "hex"));
    if (dec.final().length || plain.length !== 32) throw Error("Authentication failed");
    bytes = Array.from(plain);
    const key = new PrivateKey(bytes, 10, "be", "error");
    if (key.toPublicKey().toString() !== h.pubkey) throw Error("Identity mismatch");
    use(key);
  } finally {
    bytes?.fill(0);
    plain?.fill(0);
    aes.fill(0);
  }
}

// Windows ignores POSIX mode bits. Restrict the newly created, still empty NTFS file.
function ownerOnly(path: string) {
  const system = join(process.env.SystemRoot!, "System32");
  const user = execFileSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const sid = user.match(/"(S-1-[0-9-]+)"\s*$/)?.[1];
  if (!sid) throw Error("Cannot identify owner");
  execFileSync(join(system, "icacls.exe"), [resolve(path), "/inheritance:r", "/grant:r", `*${sid}:F`], { stdio: "ignore" });
}

export function createIdentity(path: string, password: Buffer, confirm: Buffer) {
  // Count UTF-8 leading bytes without creating immutable password strings.
  let count = 0;
  for (const byte of password) if ((byte & 0xc0) !== 0x80) count++;
  if (!isUtf8(password) || count < 12 || !password.equals(confirm)) throw Error("Invalid password");
  const key = PrivateKey.fromRandom();
  const data = encrypt(key, password);
  const fd = openSync(path, "wx", 0o600);
  let created;
  try {
    try {
      created = fstatSync(fd, { bigint: true });
      if (process.platform === "win32") ownerOnly(path);
      writeFileSync(fd, serialize(data));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    withIdentity(path, password, opened => {
      if (!opened.eq(key)) throw Error("Read-back failed");
    });
    return { pubkey: data.pubkey, issuerId: data.issuerId };
  } catch (error) {
    // Never remove a replacement at the same path.
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (created && current && created.dev === current.dev && created.ino === current.ino) unlinkSync(path);
    throw error;
  }
}
