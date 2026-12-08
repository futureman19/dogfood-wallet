import { describe, expect, test } from "bun:test";
import { pbkdf2Sync } from "node:crypto";
import { PLAIN_SHARE_FORMAT, backupText, createBackup, createSharedBackup, parseBackup, parseShare, proveBackup, proveBackupInFreshContext, restoreFromText, shareText } from "./backup";
import { executeGenesis } from "./build";
import { canonicalJson, fromHex, toHex, utf8 } from "./bytes";
import { KDF_ITERATIONS, BackupError, deriveKey, normalizePassword, open, seal } from "./kdf";
import { combineKey, gfInv, gfMul, gfPow, sharesFromJson, splitKey } from "./shares";
import { FIXTURE_BOX_ID, loadPinnedTemplate, testKey } from "./test-support/fixtures";
import { feeUtxo, toParent } from "./test-support/chain";
import { parseBoxScript } from "./state";

// Encrypted backup of a Box's Lamport key, 2-of-3 shares, and the restore checks. Disposable test keys.

const PASSWORD = "correct horse battery staple";
/** The production KDF cost is paid on the real paths; the many negative cases use the floor. */
const FAST = { iterations: 1_000 };

function secretsOf(key: ReturnType<typeof testKey>): string[] {
  const secrets = key.reveal();
  const out: string[] = [];
  for (let i = 0; i < 512; i++) out.push(toHex(secrets.subarray(i * 32, i * 32 + 32)));
  secrets.fill(0);
  return out;
}

function flip(text: string, what: (value: Record<string, any>) => void): string {
  const value = JSON.parse(text) as Record<string, any>;
  what(value);
  return JSON.stringify(value);
}

describe("password KDF and authenticated sealing (kdf.ts)", () => {
  test("PBKDF2-HMAC-SHA-256, 32 bytes, the same password and salt always derive the same key", () => {
    const salt = fromHex("000102030405060708090a0b0c0d0e0f");
    const a = deriveKey(PASSWORD, salt, 1_000);
    expect(a.length).toBe(32);
    expect(toHex(deriveKey(PASSWORD, salt, 1_000))).toBe(toHex(a));
    expect(toHex(deriveKey(PASSWORD, fromHex("ff".repeat(16)), 1_000))).not.toBe(toHex(a));
    expect(toHex(deriveKey("another password", salt, 1_000))).not.toBe(toHex(a));
    expect(toHex(deriveKey(PASSWORD, salt, 1_001))).not.toBe(toHex(a));
    // the independent derivation: node's own pbkdf2 with the documented parameters
    expect(toHex(a)).toBe(pbkdf2Sync(Buffer.from(PASSWORD, "utf8"), salt, 1_000, 32, "sha256").toString("hex"));
    expect(KDF_ITERATIONS).toBe(600_000);
  });

  test("one spelling per password (NFKC); the cost parameter is bounded", () => {
    const composed = "caf\u00e9 mot de passe";
    const decomposed = "cafe\u0301 mot de passe";
    expect(composed).not.toBe(decomposed);
    expect(toHex(deriveKey(decomposed, fromHex("11".repeat(16)), 1_000))).toBe(toHex(deriveKey(composed, fromHex("11".repeat(16)), 1_000)));
    expect(normalizePassword("\ufb01le")).toBe("file");
    expect(() => deriveKey("", fromHex("11".repeat(16)), 1_000)).toThrow(/non-empty password/);
    expect(() => deriveKey(PASSWORD, fromHex("11".repeat(16)), 999)).toThrow(/iterations/);
    expect(() => deriveKey(PASSWORD, fromHex("11".repeat(16)), 10_000_001)).toThrow(/iterations/);
    expect(() => deriveKey(PASSWORD, fromHex("11".repeat(15)), 1_000)).toThrow(/16 bytes/);
    expect(() => deriveKey(PASSWORD, fromHex("11".repeat(16)), 1.5)).toThrow(/iterations/);
  });

  test("AES-256-GCM: round trip; a wrong key or one flipped bit throws, never returns plaintext", () => {
    const key = deriveKey(PASSWORD, fromHex("22".repeat(16)), 1_000);
    const iv = fromHex("33".repeat(12));
    const sealed = seal(key, utf8("the 16,384 secret bytes would stand here"), iv as Uint8Array<ArrayBuffer>);
    expect(sealed.iv).toBe("33".repeat(12));
    expect(sealed.ciphertext.length).toBe(80);
    expect(new TextDecoder().decode(open(key, sealed))).toBe("the 16,384 secret bytes would stand here");
    const wrongKey = deriveKey("nope", fromHex("22".repeat(16)), 1_000);
    expect(() => open(wrongKey, sealed)).toThrow(BackupError);
    expect(() => open(wrongKey, sealed)).toThrow(/wrong password|wrong shares|damaged/);
    const flipped = { ...sealed, ciphertext: sealed.ciphertext.slice(0, 2) + (sealed.ciphertext[2] === "0" ? "1" : "0") + sealed.ciphertext.slice(3) };
    expect(() => open(key, flipped)).toThrow(/damaged/);
    expect(() => open(key, { ...sealed, tag: "00".repeat(16) })).toThrow(/damaged/);
    expect(() => open(key, { ...sealed, iv: "00" })).toThrow(/malformed/);
    expect(() => open(new Uint8Array(31), sealed)).toThrow(/32 bytes/);
    expect(() => seal(new Uint8Array(31), utf8("x"))).toThrow(/32 bytes/);
    expect(() => seal(key, utf8("x"), new Uint8Array(11))).toThrow(/12 bytes/);
  });
});

describe("2-of-3 Shamir shares over GF(2^8) (shares.ts)", () => {
  test("field arithmetic: the AES polynomial, known products and inverses", () => {
    expect(gfMul(0x57, 0x83)).toBe(0xc1);
    expect(gfMul(0x57, 0x13)).toBe(0xfe);
    expect(gfMul(0x02, 0x87)).toBe(0x15); // xtime overflow wraps with 0x11b
    expect(gfMul(0x53, 0xca)).toBe(1);
    expect(gfInv(0x53)).toBe(0xca);
    expect(gfPow(0x03, 5)).toBe(gfMul(gfMul(gfMul(gfMul(0x03, 0x03), 0x03), 0x03), 0x03));
    for (const a of [1, 2, 3, 0x53, 0x7f, 0x80, 0xff]) expect(gfMul(a, gfInv(a))).toBe(1);
    expect(() => gfInv(0)).toThrow(/no inverse/);
    for (let a = 0; a < 256; a += 17) for (let b = 0; b < 256; b += 29) expect(gfMul(a, b)).toBe(gfMul(b, a));
    expect(gfMul(0, 0xff)).toBe(0);
  });

  test("split and combine: any 2 of 3 rebuild the key, one share does not, duplicates are refused", () => {
    let seed = 1;
    const random = (length: number) => Uint8Array.from({ length }, () => (seed = (seed * 73 + 41) & 0xff));
    const key = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
    const shares = splitKey(key, { random });
    expect(shares.map((share) => share.index)).toEqual([1, 2, 3]);
    expect(shares.every((share) => share.value.length === 64)).toBe(true);
    expect(toHex(combineKey([shares[0]!, shares[1]!]))).toBe(toHex(key));
    expect(toHex(combineKey([shares[0]!, shares[2]!]))).toBe(toHex(key));
    expect(toHex(combineKey([shares[2]!, shares[1]!]))).toBe(toHex(key));
    expect(shares.some((share) => share.value === toHex(key))).toBe(false);
    expect(new Set(shares.map((share) => share.value)).size).toBe(3);
    expect(() => combineKey([shares[0]!])).toThrow(/2 shares are required, 1 given/);
    expect(() => combineKey([shares[0]!, shares[0]!])).toThrow(/same share was given twice/);
    expect(() => combineKey([{ index: 0, value: shares[0]!.value }, shares[1]!])).toThrow(/1\.\.255/);
    expect(() => combineKey([{ index: 1, value: "zz".repeat(32) }, shares[1]!])).toThrow(/32 bytes of hex/);
    expect(() => splitKey(new Uint8Array(31))).toThrow(/32 bytes/);
    expect(() => splitKey(key, { threshold: 1 })).toThrow(/threshold/);
    expect(() => splitKey(key, { threshold: 4, total: 3 })).toThrow(/threshold/);
    expect(() => splitKey(key, { threshold: 2, total: 256 })).toThrow(/threshold/);
    // a 3-of-5 split works the same way
    const five = splitKey(key, { threshold: 3, total: 5, random });
    expect(toHex(combineKey([five[4]!, five[0]!, five[2]!], 3))).toBe(toHex(key));
    expect(sharesFromJson(JSON.parse(JSON.stringify(shares)))).toEqual(shares);
    expect(() => sharesFromJson([{ index: 1 }])).toThrow(/malformed share/);
    expect(() => sharesFromJson("x")).toThrow(/must be a list/);
  });
});

describe("encrypted backup of a Box's Lamport key (backup.ts)", () => {
  test("password backup: the file holds no secret; restore gives back the same key", () => {
    const key = testKey("backup-key-1");
    const backup = createBackup(key, PASSWORD);
    const text = backupText(backup);
    expect(backup.mode).toBe("password");
    expect(backup.keyId).toBe(key.keyId);
    expect(backup.kdf!.iterations).toBe(KDF_ITERATIONS);
    expect(parseBackup(text)).toEqual(backup);
    for (const secret of secretsOf(key)) expect(text.includes(secret)).toBe(false);
    expect(text.includes(PASSWORD)).toBe(false);
    expect([backup.format, backup.version]).toEqual(["boxsv-lamport-backup", 1]);
    // canonical JSON: sorted keys, no whitespace
    expect(text.trim()).toBe(canonicalJson(backup));
    expect(text.endsWith(String.fromCharCode(10))).toBe(true);
    expect(text.indexOf('"cipher"')).toBeLessThan(text.indexOf('"format"'));
    expect(text.indexOf('"ciphertext"')).toBeLessThan(text.indexOf('"iv":"'));
    const restored = restoreFromText(text, PASSWORD);
    expect(restored.keyId).toBe(key.keyId);
    expect(toHex(restored.publicKey.elements)).toBe(toHex(key.publicKey.elements));
    expect(secretsOf(restored)).toEqual(secretsOf(key));
    expect(JSON.parse(text).sealed.ciphertext.length).toBeGreaterThan(32768);
  });

  test("wrong password, damaged file, tampered identity, unknown shape: refused, and nothing is returned", () => {
    const key = testKey("backup-key-2");
    const backup = createBackup(key, PASSWORD, FAST);
    const text = backupText(backup);
    expect(() => restoreFromText(text, "wrong password")).toThrow(BackupError);
    expect(() => restoreFromText(text, "wrong password")).toThrow(/wrong password/);
    expect(() => restoreFromText(flip(text, (v) => { v.sealed.ciphertext = v.sealed.ciphertext.slice(0, 40) + (v.sealed.ciphertext[40] === "a" ? "b" : "a") + v.sealed.ciphertext.slice(41); }), PASSWORD)).toThrow(/damaged/);
    expect(() => restoreFromText(flip(text, (v) => { v.sealed.tag = "00".repeat(16); }), PASSWORD)).toThrow(/damaged/);
    // the key id is public and unsigned: a substituted one no longer matches the restored key
    expect(() => restoreFromText(flip(text, (v) => { v.keyId = "00".repeat(32); }), PASSWORD)).toThrow(/not a Lamport private key for this backup/);
    expect(() => parseBackup(flip(text, (v) => { v.version = 2; }))).toThrow(/version 1/);
    expect(() => parseBackup(flip(text, (v) => { v.format = "boxsv-lamport-backupx"; }))).toThrow(/version 1/);
    expect(() => parseBackup(flip(text, (v) => { v.cipher = "aes-128-ctr"; }))).toThrow(/unknown backup cipher/);
    expect(() => parseBackup(flip(text, (v) => { v.mode = "shares"; }))).toThrow(/missing fields|2-of-3/);
    expect(() => parseBackup(flip(text, (v) => { v.mode = "shares"; v.threshold = 2; v.total = 3; }))).toThrow(/missing fields/);
    expect(() => parseBackup(flip(text, (v) => { v.mode = "shares"; v.threshold = 2; v.total = 3; v.shareKind = "plain"; }))).toThrow(/2-of-3/);
    expect(() => parseBackup(flip(text, (v) => { v.kdf.iterations = 999; }))).toThrow(/iterations/);
    expect(() => parseBackup(flip(text, (v) => { v.kdf.name = "scrypt"; }))).toThrow(/malformed/);
    expect(() => parseBackup(flip(text, (v) => { v.kdf.salt = "00"; }))).toThrow(/malformed/);
    expect(() => parseBackup(flip(text, (v) => { v.extra = 1; }))).toThrow(/unknown field/);
    expect(() => parseBackup(flip(text, (v) => { delete v.sealed.tag; }))).toThrow(/sealed record/);
    expect(() => parseBackup("not json")).toThrow(/not JSON/);
    expect(() => parseBackup("null")).toThrow(BackupError);
    expect(() => restoreFromText(text, PASSWORD, [shareText(createSharedBackup(key, PASSWORD, FAST).shares[0]!)])).toThrow(/password only; shares were given/);
  });

  test("the restore check proves the restored public key hashes to the on-chain key ID", () => {
    const key = testKey("backup-key-3");
    const text = backupText(createBackup(key, PASSWORD, FAST));
    const proof = proveBackup(text, PASSWORD, key.keyId, [], () => "2026-12-08T00:00:00.000Z");
    expect(proof).toEqual({ keyId: key.keyId, expectedKeyId: key.keyId, verified: true, context: "same", restoredAt: "2026-12-08T00:00:00.000Z" });
    expect(() => proveBackup(text, PASSWORD, testKey("backup-key-4").keyId)).toThrow(/restores another key/);
    expect(() => proveBackup(text, "wrong", key.keyId)).toThrow(/wrong password/);
    expect(() => proveBackup(text, PASSWORD, "not-a-key-id")).toThrow(/32 bytes of hex/);
  });

  test("against a real Box output: the key ID is read from the Box script the wallet built", async () => {
    const owner = testKey("backup-key-5");
    const utxo = feeUtxo(20_000, 21);
    const receipt = await executeGenesis({ request: { action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: owner.keyId, satoshis: 1000n }, template: loadPinnedTemplate(), policy: { network: 0 }, parent: null, funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2_000n }, input: utxo.input, key: utxo.key } });
    const script = Uint8Array.from(toParent(receipt.txHex).outputs[0]!.lockingScript.toBinary());
    const onChain = parseBoxScript(script, loadPinnedTemplate()).state.owner;
    const text = backupText(createBackup(owner, PASSWORD, FAST));
    expect(proveBackup(text, PASSWORD, onChain).verified).toBe(true);
    // the backup of another key is not a verified backup of this Box
    expect(() => proveBackup(backupText(createBackup(testKey("backup-key-6"), PASSWORD, FAST)), PASSWORD, onChain)).toThrow(/restores another key/);
  });

  test("2-of-3 shares: the password and any two custodians restore; one custodian, a duplicate or another backup's share does not", () => {
    const key = testKey("backup-key-7");
    let seed = 9;
    const { backup, shares } = createSharedBackup(key, PASSWORD, { ...FAST, random: (length) => Uint8Array.from({ length }, () => (seed = (seed * 31 + 17) & 0xff)) });
    const text = backupText(backup);
    expect(backup.mode).toBe("shares");
    expect(backup.kdf).toBeNull();
    expect([backup.threshold, backup.total]).toEqual([2, 3]);
    expect(shares.map((share) => share.index)).toEqual([1, 2, 3]);
    expect(() => parseBackup(flip(text, (v) => { v.kdf = { name: "pbkdf2-sha256", iterations: 1000, salt: "00".repeat(16) }; }))).toThrow(/carries no KDF/);
    const shareFiles = shares.map(shareText);
    for (const pair of [[0, 1], [0, 2], [1, 2], [2, 0]]) {
      const restored = restoreFromText(text, PASSWORD, [shareFiles[pair[0]!], shareFiles[pair[1]!]]);
      expect(restored.keyId).toBe(key.keyId);
      expect(secretsOf(restored)).toEqual(secretsOf(key));
    }
    expect(() => restoreFromText(text, PASSWORD, [shareFiles[0]!])).toThrow(/2 sealed shares are required, 1 given/);
    expect(() => restoreFromText(text, PASSWORD, [])).toThrow(/2 sealed shares are required, 0 given/);
    expect(() => restoreFromText(text, PASSWORD, [shareFiles[0]!, shareFiles[0]!])).toThrow(/same share was given twice/);
    expect(() => restoreFromText(text, PASSWORD, [shareFiles[0]!, shareFiles[1]!].reverse())).not.toThrow();
    expect(() => restoreFromText(text, "wrong password", [shareFiles[0]!, shareFiles[1]!])).toThrow(/wrong password/);
    const other = createSharedBackup(testKey("backup-key-8"), PASSWORD, FAST);
    expect(() => restoreFromText(text, PASSWORD, [shareFiles[0]!, shareText(other.shares[1]!)])).toThrow(/another backup/);
    expect(() => parseShare(shareFiles[0]!.replace('"index":1', '"index":0'))).toThrow(/malformed/);
    expect(() => parseShare(shareFiles[0]!.replace('"index":1', '"index":1,"extra":1'))).toThrow(/unknown field/);
    expect(() => parseShare(text)).toThrow(/not a boxsv-lamport-backup-sealed-share/);
    // no share value and no secret stands in a share file or in the backup
    for (const file of [...shareFiles, text]) {
      for (const secret of secretsOf(key)) expect(file.includes(secret)).toBe(false);
      expect(file.includes(PASSWORD)).toBe(false);
    }
    const proof = proveBackup(text, PASSWORD, key.keyId, [shareFiles[2]!, shareFiles[0]!]);
    expect(proof.verified).toBe(true);
    expect(() => proveBackup(text, PASSWORD, key.keyId, [shareFiles[2]!, shareFiles[0]!, shareFiles[1]!])).not.toThrow();
    expect(() => restoreFromText(text, null, [shareFiles[0]!, shareFiles[1]!])).toThrow(/sealed and need the password/);
  });

  test("2-of-3 plain shares (the default): any two custodians restore without the password; one, a duplicate, a mix or a password does not", () => {
    const key = testKey("backup-key-11");
    let seed = 21;
    const { backup, shares } = createSharedBackup(key, null, { ...FAST, random: (length) => Uint8Array.from({ length }, () => (seed = (seed * 31 + 17) & 0xff)) });
    const text = backupText(backup);
    expect(backup.mode).toBe("shares");
    expect(backup.shareKind).toBe("plain");
    expect(shares.every((share) => share.format === PLAIN_SHARE_FORMAT)).toBe(true);
    expect(shares.map((share) => share.index)).toEqual([1, 2, 3]);
    const shareFiles = shares.map(shareText);
    for (const pair of [[0, 1], [0, 2], [1, 2], [2, 0]]) {
      const restored = restoreFromText(text, null, [shareFiles[pair[0]!], shareFiles[pair[1]!]]);
      expect(restored.keyId).toBe(key.keyId);
      expect(secretsOf(restored)).toEqual(secretsOf(key));
      restored.destroy();
    }
    // one share reveals nothing: a single share does not restore, and no secret stands in any share file
    expect(() => restoreFromText(text, null, [shareFiles[0]!])).toThrow(/2 shares are required, 1 given/);
    expect(() => restoreFromText(text, null, [])).toThrow(/2 shares are required, 0 given/);
    for (const file of shareFiles) for (const secret of secretsOf(key)) expect(file.includes(secret)).toBe(false);
    expect(() => restoreFromText(text, null, [shareFiles[0]!, shareFiles[0]!])).toThrow(/same share was given twice/);
    expect(() => restoreFromText(text, PASSWORD, [shareFiles[0]!, shareFiles[1]!])).toThrow(/plain and need no password/);
    const strict = createSharedBackup(key, PASSWORD, FAST);
    expect(strict.backup.shareKind).toBe("sealed");
    expect(() => restoreFromText(text, null, [shareFiles[0]!, shareText(strict.shares[1]!)])).toThrow(/plain and sealed shares were mixed/);
    expect(() => restoreFromText(text, null, strict.shares.map(shareText).slice(0, 2))).toThrow(/shares are plain; sealed shares were given/);
    expect(() => restoreFromText(backupText(strict.backup), PASSWORD, [shareFiles[0]!, shareFiles[1]!])).toThrow(/shares are sealed; plain shares were given/);
    expect(() => restoreFromText(backupText(strict.backup), null, strict.shares.map(shareText).slice(0, 2))).toThrow(/sealed and need the password/);
    const other = createSharedBackup(testKey("backup-key-12"), null, FAST);
    expect(() => restoreFromText(text, null, [shareFiles[0]!, shareText(other.shares[1]!)])).toThrow(/another backup/);
    expect(() => parseShare(shareFiles[0]!.replace('"index":1', '"index":0'))).toThrow(/malformed/);
    expect(() => parseShare(shareFiles[0]!.replace('"index":1', '"index":1,"extra":1'))).toThrow(/unknown field/);
    expect(() => parseShare(flip(shareFiles[0]!, (v) => { v.value = v.value.slice(0, 62); }))).toThrow(/malformed/);
    expect(() => parseShare(text)).toThrow(/not a boxsv-lamport-backup-sealed-share/);
    // the backup file says how its shares travel; a file that claims the other kind fails closed at restore, not at parse
    const mislabelled = flip(text, (v) => { v.shareKind = "sealed"; });
    expect(parseBackup(mislabelled).shareKind).toBe("sealed");
    expect(() => restoreFromText(mislabelled, PASSWORD, [shareFiles[0]!, shareFiles[1]!])).toThrow(/shares are sealed; plain shares were given/);
    expect(() => parseBackup(flip(text, (v) => { delete v.shareKind; }))).toThrow(/missing fields/);
    expect(() => parseBackup(flip(text, (v) => { v.shareKind = "open"; }))).toThrow(/plain or sealed/);
    // a password backup and a shared backup of the same key coexist: both restore the same key
    const withPassword = restoreFromText(backupText(createBackup(key, PASSWORD, FAST)), PASSWORD);
    expect(withPassword.keyId).toBe(key.keyId);
    expect(secretsOf(withPassword)).toEqual(secretsOf(key));
    const proof = proveBackup(text, null, key.keyId, [shareFiles[2]!, shareFiles[0]!]);
    expect(proof.verified).toBe(true);
    expect(() => proveBackup(text, null, key.keyId, [shareFiles[2]!, shareFiles[0]!, shareFiles[1]!])).not.toThrow();
    expect(() => proveBackup(backupText(createBackup(key, PASSWORD, FAST)), null, key.keyId)).toThrow(/needs its password/);
  });

  test("clean-context restore: a Worker that holds nothing of the wallet's restores the key and reports only the key ID", async () => {
    const key = testKey("backup-key-9");
    const text = backupText(createBackup(key, PASSWORD, FAST));
    const proof = await proveBackupInFreshContext(text, PASSWORD, key.keyId, [], { timeoutMs: 30_000 });
    expect(proof.context).toBe("fresh");
    expect(proof.keyId).toBe(key.keyId);
    expect(proof.verified).toBe(true);
    expect(Object.keys(proof).sort()).toEqual(["context", "expectedKeyId", "keyId", "restoredAt", "verified"]);
    await expect(proveBackupInFreshContext(text, PASSWORD, testKey("backup-key-10").keyId)).rejects.toThrow(/restores another key/);
    await expect(proveBackupInFreshContext(text, "wrong password", key.keyId)).rejects.toThrow(/wrong password/);
    await expect(proveBackupInFreshContext("not json", PASSWORD, key.keyId)).rejects.toThrow(BackupError);
    await expect(proveBackupInFreshContext(text, PASSWORD, "short")).rejects.toThrow(/32 bytes of hex/);
    const shared = createSharedBackup(key, PASSWORD, FAST);
    const shareFiles = shared.shares.map(shareText);
    const sharedProof = await proveBackupInFreshContext(backupText(shared.backup), PASSWORD, key.keyId, [shareFiles[1]!, shareFiles[2]!]);
    expect(sharedProof).toMatchObject({ context: "fresh", keyId: key.keyId, verified: true });
    await expect(proveBackupInFreshContext(backupText(shared.backup), PASSWORD, key.keyId, [shareFiles[1]!])).rejects.toThrow(/2 sealed shares are required/);
    const plainShared = createSharedBackup(key, null, FAST);
    const plainFiles = plainShared.shares.map(shareText);
    const plainProof = await proveBackupInFreshContext(backupText(plainShared.backup), null, key.keyId, [plainFiles[0]!, plainFiles[2]!]);
    expect(plainProof).toMatchObject({ context: "fresh", keyId: key.keyId, verified: true });
    await expect(proveBackupInFreshContext(backupText(plainShared.backup), null, key.keyId, [plainFiles[1]!])).rejects.toThrow(/2 shares are required/);
  }, 120_000);
});
