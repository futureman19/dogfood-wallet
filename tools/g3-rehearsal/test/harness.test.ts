// The harness before anything is signed: init and its backup format, the answers of the node's unspent
// route, the command line, the network guard, and status. Offline: the only `fetch` is the scripted
// node's. Disposable, never funded test keys in a temp dir.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { toHex } from "../../../src/boxsv/core/bytes";
import { BACKUP_MAGIC, newPrivateKeyBytes, openBackup, sealBackup } from "../src/backup";
import { HarnessRefused, parseUnspentRows } from "../src/node";
import { fakeTxid } from "./support/fake-node";
import { Rehearsal } from "./support/rehearsal";

const WALLETS = ["issuer", "amy", "ben"] as const;
const TESTNET_ADDRESS = /^[mn][a-km-zA-HJ-NP-Z1-9]{25,50}$/;

/** The unsigned little-endian integer at `at` of a file. */
function le(file: Uint8Array, at: number, bytes: number): number {
  let value = 0;
  for (let i = bytes - 1; i >= 0; i--) value = value * 256 + (file[at + i] ?? 0);
  return value;
}

test("init writes sealed wallets and a state file, prints only public facts, and makes no request", async () => {
  const h = new Rehearsal();
  try {
    const facts = await h.init();
    const output = h.allOutput();
    expect(Object.keys(facts.addresses).sort()).toEqual(["amy", "ben", "issuer"]);
    for (const address of Object.values(facts.addresses)) expect(address).toMatch(TESTNET_ADDRESS);
    expect(facts.firstKeyIds.amy).toMatch(/^[0-9a-f]{64}$/);
    expect(facts.firstKeyIds.ben).toMatch(/^[0-9a-f]{64}$/);
    expect(h.files()).toEqual(["amy.g3bak", "ben.g3bak", "issuer.g3bak", "password.txt", "state.json"]);
    // The password file was created, holds a passphrase, and the passphrase is nowhere in the output.
    const password = h.password();
    expect(password.length).toBeGreaterThanOrEqual(24);
    expect(output.includes(password)).toBe(false);
    // The state file is public facts only, and says that nothing has happened yet.
    const state = h.file("state.json");
    expect(JSON.parse(state)).toEqual({
      format: "g3-rehearsal-state", version: 1, genesisTxid: null, box: null, lines: { amy: null, ben: null }, nextStep: 1, pending: null, transactions: [],
    });
    // Each file is a harness backup: its own magic (labelled as such), never the product's .boxw, and the fixed cost in its header.
    for (const wallet of WALLETS) {
      const bytes = new Uint8Array(readFileSync(join(h.dir, `${wallet}.g3bak`)));
      expect(Buffer.from(bytes.subarray(0, BACKUP_MAGIC.length)).toString("latin1")).toBe(BACKUP_MAGIC);
      expect(Buffer.from(bytes).includes(Buffer.from("DOGFOODW"))).toBe(false);
      expect({ n: le(bytes, 22, 4), r: le(bytes, 26, 4), p: le(bytes, 30, 4) }).toEqual({ n: 131_072, r: 8, p: 1 });
      expect(le(bytes, 122, 4) + 126 + 16).toBe(bytes.length);
    }
    // What init printed is what the backups hold: the addresses and the first key IDs. No key, seed or WIF is in the output.
    for (const wallet of WALLETS) {
      const opened = await h.open(wallet);
      try {
        expect(opened.address).toBe(facts.addresses[wallet]);
        const secrets = [toHex(Uint8Array.from(opened.key.toArray("be", 32))), opened.key.toWif(), opened.key.toWif([0xef])];
        if (opened.boxSeed) {
          secrets.push(toHex(opened.boxSeed));
        } else {
          expect(wallet).toBe("issuer");
        }
        for (const secret of secrets) {
          expect({ where: "output", leaked: output.includes(secret) }).toEqual({ where: "output", leaked: false });
          expect({ where: "state file", leaked: state.includes(secret) }).toEqual({ where: "state file", leaked: false });
        }
      } finally {
        opened.destroy();
      }
    }
    // init never replaces a wallet.
    const before = readFileSync(join(h.dir, "amy.g3bak"));
    expect(await h.run("init", ...h.common())).toBe(1);
    expect(h.lastErr()).toContain("init never replaces a wallet");
    expect(readFileSync(join(h.dir, "amy.g3bak")).equals(before)).toBe(true);
    expect(h.node.requests.length).toBe(0);
  } finally {
    h.cleanup();
  }
}, 60_000);

test("the harness backup refuses a wrong password, a damaged file and any other cost, before it returns a secret", async () => {
  const password = "correct horse battery staple";
  const payKey = newPrivateKeyBytes();
  const boxSeed = new Uint8Array(randomBytes(32));
  const sealed = await sealBackup("amy", { payKey, boxSeed }, password, "2026-12-10T00:00:00.000Z");
  const opened = await openBackup(sealed, "amy", password);
  expect(toHex(opened.payKey)).toBe(toHex(payKey));
  expect(toHex(opened.boxSeed!)).toBe(toHex(boxSeed));
  expect(opened.createdAt).toBe("2026-12-10T00:00:00.000Z");
  // One spelling per password: a composed and a decomposed form open the same file.
  const composed = await sealBackup("ben", { payKey, boxSeed }, "mot de passe accentué", "2026-12-10T00:00:00.000Z");
  expect(toHex((await openBackup(composed, "ben", "mot de passe accentue\u0301")).boxSeed!)).toBe(toHex(boxSeed));

  const refused = async (file: Uint8Array, wallet: "amy" | "ben" | "issuer", secret: string): Promise<unknown> => (
    openBackup(file, wallet, secret).then(() => "OPENED", (error: unknown) => (error as HarnessRefused).code)
  );
  // A wrong password, and another wallet's file.
  expect(await refused(sealed, "amy", "wrong")).toBe("BACKUP_PASSWORD");
  expect(await refused(sealed, "ben", password)).toBe("BACKUP_FORMAT");
  // A file that is not a harness backup at all (the product's .boxw, an empty file, text).
  expect(await refused(new Uint8Array(Buffer.from("DOGFOODW not a rehearsal")), "amy", password)).toBe("BACKUP_FORMAT");
  expect(await refused(new Uint8Array(), "amy", password)).toBe("BACKUP_FORMAT");
  expect(await refused(new Uint8Array(sealed.subarray(0, 100)), "amy", password)).toBe("BACKUP_FORMAT");
  expect(await refused(new Uint8Array([...sealed, 0]), "amy", password)).toBe("BACKUP_FORMAT");

  // Every byte of the file is bound: a flipped header field is named and refused before any key is
  // derived; a flipped salt, nonce, wrapped key, tag or ciphertext byte fails a tag.
  const header: [string, number][] = [["magic", 0], ["version", 19], ["wallet id", 21], ["scrypt r", 26], ["scrypt p", 30], ["payload length", 122]];
  for (const [name, at] of header) {
    const file = new Uint8Array(sealed);
    file[at]! ^= 0x01;
    expect({ field: name, answer: await refused(file, "amy", password) }).toEqual({ field: name, answer: "BACKUP_FORMAT" });
  }
  const tagged: [string, number][] = [["kdf salt", 34], ["wrap nonce", 50], ["wrapped key", 62], ["wrap tag", 94], ["payload nonce", 110], ["ciphertext", 130]];
  for (const [name, at] of tagged) {
    const file = new Uint8Array(sealed);
    file[at]! ^= 0x01;
    expect({ field: name, answer: await refused(file, "amy", password) }).toEqual({ field: name, answer: "BACKUP_PASSWORD" });
  }
  const badTag = new Uint8Array(sealed);
  badTag[badTag.length - 1]! ^= 0x01;
  expect(await refused(badTag, "amy", password)).toBe("BACKUP_PASSWORD");

  // A file cannot choose the cost of the key derivation it forces: another cost is refused by its
  // header, without a derivation (far faster than the one scrypt an honest open runs).
  const honestStart = performance.now();
  await openBackup(sealed, "amy", password);
  const honestMs = performance.now() - honestStart;
  const costly = new Uint8Array(sealed);
  costly.set(new Uint8Array([0x00, 0x00, 0x10, 0x00]), 22);
  const refusedStart = performance.now();
  const answer = await openBackup(costly, "amy", password).then(() => "OPENED", (error: unknown) => error as HarnessRefused);
  const refusedMs = performance.now() - refusedStart;
  expect(answer).toBeInstanceOf(HarnessRefused);
  expect((answer as HarnessRefused).code).toBe("BACKUP_FORMAT");
  expect((answer as HarnessRefused).message).toContain("scrypt cost of N = 1048576");
  expect({ honestMs: Math.round(honestMs), refusedMs: Math.round(refusedMs), derived: refusedMs * 4 >= honestMs }).toEqual({
    honestMs: Math.round(honestMs), refusedMs: Math.round(refusedMs), derived: false,
  });
}, 60_000);

test("the unspent answer is read in each shape the node has used, and refused when malformed", () => {
  const row = { tx_hash: fakeTxid("a"), tx_pos: 3, value: 1000 };
  const plain = { txid: row.tx_hash, vout: 3, value: 1000n, confirmed: null, spentInMempool: false };
  expect(parseUnspentRows([row])).toEqual([plain]);
  expect(parseUnspentRows({ result: [row], error: "" })).toEqual([plain]);
  expect(parseUnspentRows({ unspent_outputs: [{ ...row, height: 800_000 }] })).toEqual([{ ...plain, confirmed: true }]);
  expect(parseUnspentRows([{ ...row, height: -1 }])).toEqual([{ ...plain, confirmed: false }]);
  expect(parseUnspentRows([{ ...row, status: "confirmed" }])).toEqual([{ ...plain, confirmed: true }]);
  expect(parseUnspentRows([{ ...row, status: "unconfirmed" }])).toEqual([{ ...plain, confirmed: false }]);
  expect(parseUnspentRows([{ ...row, isSpentInMempoolTx: true }])).toEqual([{ ...plain, spentInMempool: true }]);
  // The two answers the node gave to a read-only request while this was written (field names and types
  // as answered; the transaction id is a made-up one).
  const seen = { height: 861499, tx_pos: 1, tx_hash: row.tx_hash, value: 154 };
  expect(parseUnspentRows([seen])).toEqual([{ ...plain, vout: 1, value: 154n, confirmed: true }]);
  expect(parseUnspentRows({
    address: "1L2F8wYxTRagCZLnsm2engg8ngGECSeuE5", script: "b3005d46", error: "",
    result: [{ ...seen, isSpentInMempoolTx: false, status: "confirmed" }],
  })).toEqual([{ ...plain, vout: 1, value: 154n, confirmed: true }]);
  expect(parseUnspentRows({ address: "mpuq4rcmKJdEFbiFTHwe4GnroJZHEWf8Fq", script: "a32ee9f1", result: [], error: "" })).toEqual([]);
  expect(parseUnspentRows([])).toEqual([]);
  const malformed: unknown[] = [
    null, {}, "[]", { result: [] , error: "boom" }, { unspent_outputs: "none" }, [null], ["row"],
    [{ tx_hash: "zz", tx_pos: 0, value: 1 }], [{ tx_hash: row.tx_hash }], [{ ...row, tx_pos: -1 }], [{ ...row, tx_pos: 1.5 }],
    [{ ...row, value: -1 }], [{ ...row, value: "1000" }], [row, row],
  ];
  for (const body of malformed) expect(() => parseUnspentRows(body)).toThrow();
});

test("any network other than the BSV test network is refused before a single request", async () => {
  const h = new Rehearsal();
  try {
    await h.init();
    h.network = "main";
    const c = h.common();
    expect(await h.run("status", ...c)).toBe(1);
    expect(await h.run("fund-split", ...c, "--amy", "800000", "--ben", "800000")).toBe(1);
    expect(await h.run("step", ...c, "--wallet", "issuer", "--action", "deposit")).toBe(1);
    for (const run of h.runs.slice(1)) expect(run.err.join("\n")).toContain("runs on the BSV test network only");
    expect(h.node.requests.length).toBe(0);
    expect(h.files()).toEqual(["amy.g3bak", "ben.g3bak", "issuer.g3bak", "password.txt", "state.json"]);
  } finally {
    h.cleanup();
  }
}, 30_000);

test("the command line refuses what the rehearsal does not do, before any request", async () => {
  const h = new Rehearsal();
  try {
    await h.init();
    const c = h.common();
    const seal = ["--wallet", "amy", "--action", "seal"];
    // Arguments a step does not take: stopped at (a), nothing opened on the chain.
    const stopped: [string[], string][] = [
      [["step", ...c, "--wallet", "amy", "--action", "deposit"], "deposit is the issuer's action"],
      [["step", ...c, "--wallet", "issuer", "--action", "seal"], "the issuer wallet only deposits"],
      [["step", ...c, "--wallet", "issuer", "--action", "deposit", "--genesis", fakeTxid("x")], "--genesis is not used with deposit"],
      [["step", ...c, ...seal, "--amount", "5"], "--amount is not an argument of seal"],
      [["step", ...c, "--wallet", "amy", "--action", "addValue", "--to-hash160", "11".repeat(20)], "--to-hash160 is not an argument of addValue"],
      [["step", ...c, "--wallet", "amy", "--action", "list", "--to-hash160", "not hex"], "--to-hash160 must be 20 bytes of hex"],
      [["step", ...c, "--wallet", "amy", "--action", "transfer", "--to-hash160", "11".repeat(20)], "--to-hash160 is not an argument of transfer"],
    ];
    for (const [argv, message] of stopped) {
      expect(await h.run(...argv)).toBe(1);
      expect(h.lastErr()).toContain(`stopped at (a): ${message}`);
    }
    // Arguments that are not understood: usage, exit code 2.
    const usage: string[][] = [
      [], ["nonsense"], ["step", ...c], ["step", ...c, "--wallet", "nobody", "--action", "seal"], ["step", ...c, "--wallet", "amy", "--action", "fly"],
      ["step", ...c, ...seal, "--min-confirmations", "0"], ["step", ...c, ...seal, "--watch-timeout", "0"], ["step", ...c, ...seal, "--genesis", "abc"],
      ["step", ...c, ...seal, "extra"], ["status", ...c, "--wallet", "amy"], ["fund-split", ...c, "--amy", "500", "--ben", "800000"],
      ["step", ...c, "--wallet", "amy", "--action", "withdraw", "--amount", "0"], ["step", ...c, ...seal, "--amount", "1.5"],
      ["init", "--workdir", h.dir], ["init"], ["addresses", ...c, "--network", "main"],
    ];
    for (const argv of usage) expect({ argv: argv[0], code: await h.run(...argv) }).toEqual({ argv: argv[0], code: 2 });
    expect(h.node.requests.length).toBe(0);
    // No password file, an empty one, a wrong one, a missing workdir, a damaged backup: refused, and nothing requested.
    expect(await h.run("addresses", "--workdir", h.dir, "--password-file", join(h.dir, "missing.txt"))).toBe(1);
    expect(h.lastErr()).toContain("there is no password file");
    writeFileSync(join(h.dir, "empty.txt"), "\n");
    expect(await h.run("addresses", "--workdir", h.dir, "--password-file", join(h.dir, "empty.txt"))).toBe(1);
    expect(h.lastErr()).toContain("is empty");
    writeFileSync(join(h.dir, "wrong.txt"), "not the password\n");
    expect(await h.run("addresses", "--workdir", h.dir, "--password-file", join(h.dir, "wrong.txt"))).toBe(1);
    expect(h.lastErr()).toContain("BACKUP_PASSWORD");
    expect(await h.run("addresses", "--workdir", join(h.dir, "nowhere"), "--password-file", h.passwordFile)).toBe(1);
    expect(h.lastErr()).toContain("run init first");
    const backup = new Uint8Array(readFileSync(join(h.dir, "amy.g3bak")));
    backup[130]! ^= 0x01;
    writeFileSync(join(h.dir, "amy.g3bak"), backup);
    expect(await h.run("addresses", ...c)).toBe(1);
    expect(h.lastErr()).toContain("wrong password, or the backup is damaged");
    expect(existsSync(join(h.dir, "evidence.json"))).toBe(false);
    expect(h.node.requests.length).toBe(0);
  } finally {
    h.cleanup();
  }
}, 30_000);

test("status lists every recorded transaction with its standing, and the Box as the chain shows it", async () => {
  const h = new Rehearsal();
  try {
    const facts = await h.start(800_000, 800_000);
    expect(await h.run("addresses", ...h.common())).toBe(0);
    expect(h.last().out).toEqual([`issuer: ${facts.addresses.issuer}`, `amy: ${facts.addresses.amy}`, `ben: ${facts.addresses.ben}`]);
    expect(await h.status()).toBe(0);
    expect(h.lastOut()).toContain("box: not deposited yet");
    expect(await h.step("issuer", "deposit")).toBe(0);
    const asked = h.node.requests.length;
    expect(await h.status()).toBe(0);
    const out = h.lastOut();
    for (const tx of h.state().transactions) {
      const block = h.node.blockOf(tx.txid)!;
      expect(out).toContain(`step ${tx.step} ${tx.wallet} ${tx.action}: ${tx.txid}`);
      expect(out).toContain(`${h.node.confirmations(tx.txid)} confirmations, block ${block}, block hash ${h.node.blockHash(block)}`);
      expect(out).toContain(`https://test.whatsonchain.com/tx/${tx.txid}`);
    }
    const box = h.state().box!;
    expect(out).toContain(`box: ${box.txid}:0 - PACKED, seal 0, 1000 sats, not listed`);
    // status only reads: every request it made is a GET, and nothing was sent.
    expect(h.node.requests.slice(asked).length).toBeGreaterThan(0);
    expect(h.node.requests.slice(asked).every((request) => request.method === "GET")).toBe(true);
    expect(h.node.posts()).toBe(2);
  } finally {
    h.cleanup();
  }
}, 60_000);
