import fs from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ChainTracker } from "@bsv/sdk";
import {
  archivedEvidence,
  EvidenceError,
  validTxid,
  verifyEvidence,
  type Evidence,
  type EvidenceInput,
} from "./chain-evidence";

const MAGIC = Buffer.from("S1E1"),
  MAX_FILE = 2 * 1024 * 1024,
  MAX_REVISIONS = 64;
type Status = "verified" | "orphaned";
interface Row {
  revision: number;
  status: Status;
  evidence: Evidence;
}
interface Options {
  root: string;
  wallet: string;
  chain: string;
  key: Uint8Array;
}
function invalid(): never {
  throw new Error("invalid store");
}
function conflict(): never {
  throw new Error("revision conflict");
}
function requireStore(ok: unknown): asserts ok {
  if (!ok) invalid();
}
function missing(e: unknown) {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}
function privateMode(mode: number) {
  return process.platform === "win32" || (mode & 0o077) === 0;
}
function rootCheck(root: string) {
  // Existing, operator-owned private directory. Never follow a link to it.
  for (let p = root; ; p = dirname(p)) {
    const st = fs.lstatSync(p);
    requireStore(st.isDirectory() && (p !== root || privateMode(st.mode)));
    if (p === dirname(p)) break;
  }
}
function readEnvelope(path: string): Buffer | undefined {
  let st;
  try {
    st = fs.lstatSync(path);
  } catch (e) {
    if (missing(e)) return undefined;
    throw e;
  }
  requireStore(st.isFile() && st.nlink === 1 && privateMode(st.mode));
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
  );
  try {
    const s = fs.fstatSync(fd);
    requireStore(
      s.isFile() &&
        s.ino === st.ino &&
        s.dev === st.dev &&
        s.nlink === 1 &&
        privateMode(s.mode) &&
        s.size > 32 &&
        s.size <= MAX_FILE,
    );
    const bytes = Buffer.alloc(s.size);
    for (let n = 0; n < s.size;) {
      const got = fs.readSync(fd, bytes, n, s.size - n, null);
      requireStore(got > 0);
      n += got;
    }
    requireStore(fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0);
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}
function syncDirectory(root: string) {
  // Windows does not expose directory fsync through this API.
  if (process.platform === "win32") return;
  const fd = fs.openSync(root, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function same(a: Evidence, b: Evidence) {
  return a.atomicHex === b.atomicHex && a.outputIndex === b.outputIndex;
}
export class EvidenceStore {
  readonly #root: string;
  readonly #key: Buffer;
  readonly #context: string[];
  constructor({ root, key, wallet, chain }: Options) {
    try {
      requireStore(
        typeof root === "string" &&
          isAbsolute(root) &&
          !/^[\\/]{2}/.test(root) &&
          !root.split(/[\\/]/).includes(".."),
      );
      if (process.platform === "win32") requireStore(/^[A-Za-z]:[\\/]/.test(root));
      this.#root = resolve(root);
      requireStore(dirname(this.#root) !== this.#root);
      rootCheck(this.#root);
      requireStore(key instanceof Uint8Array && key.length === 32);
      for (const s of [wallet, chain])
        requireStore(typeof s === "string" && s.trim().length > 0 && s.length <= 128);
      this.#key = Buffer.from(key);
      this.#context = ["dogfood/chain-evidence", "1", chain, wallet];
    } catch {
      invalid();
    }
  }
  #path(id: string) {
    requireStore(validTxid(id));
    return join(this.#root, id + ".s1");
  }
  #aad(id: string) {
    return Buffer.from(JSON.stringify([...this.#context, id]));
  }
  #read(id: string): Row[] {
    try {
      rootCheck(this.#root);
      const bytes = readEnvelope(this.#path(id));
      if (!bytes) return [];
      requireStore(bytes.subarray(0, 4).equals(MAGIC));
      const d = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(4, 16), { authTagLength: 16 });
      d.setAAD(this.#aad(id));
      d.setAuthTag(bytes.subarray(16, 32));
      const records: unknown = JSON.parse(
        Buffer.concat([d.update(bytes.subarray(32)), d.final()]).toString("utf8"),
      );
      requireStore(Array.isArray(records) && records.length > 0 && records.length <= MAX_REVISIONS);
      const rows: Row[] = [];
      for (const r of records) {
        requireStore(Array.isArray(r) && r.length === 3 && (r[0] === "verified" || r[0] === "orphaned"));
        const evidence = archivedEvidence({ txid: id, outputIndex: r[1], payload: { hex: r[2] } }),
          prev = rows.at(-1);
        if (r[0] === "orphaned") requireStore(prev && same(prev.evidence, evidence));
        requireStore(!prev || prev.status !== r[0] || !same(prev.evidence, evidence));
        rows.push({ revision: rows.length + 1, status: r[0], evidence });
      }
      return rows;
    } catch {
      invalid();
    }
  }
  /** Historical observations only; no current status is implied. */
  history(id: string) {
    return this.#read(id).map(({ revision, status, evidence }) => ({
      revision,
      observedStatus: status,
      evidence,
    }));
  }
  #commit(rows: Row[], row: Row) {
    const id = row.evidence.txid,
      path = this.#path(id),
      lock = path + ".lock";
    const tmp = path + "." + randomBytes(12).toString("hex") + ".tmp";
    let locked = false,
      created = false;
    try {
      rootCheck(this.#root);
      const fd = fs.openSync(lock, "wx", 0o600);
      locked = true;
      fs.closeSync(fd);
      // Re-read under cross-process exclusion. Never overwrite a newer decision.
      const current = this.#read(id);
      if (
        current.length !== rows.length ||
        (current.length && !same(current.at(-1)!.evidence, rows.at(-1)!.evidence))
      )
        conflict();
      requireStore(row.revision <= MAX_REVISIONS);
      const plain = Buffer.from(
        JSON.stringify(
          [...rows, row].map((r) => [r.status, r.evidence.outputIndex, r.evidence.atomicHex]),
        ),
      );
      requireStore(32 + plain.length <= MAX_FILE);
      const iv = randomBytes(12),
        c = createCipheriv("aes-256-gcm", this.#key, iv, { authTagLength: 16 });
      c.setAAD(this.#aad(id));
      const ciphertext = Buffer.concat([c.update(plain), c.final()]);
      const out = fs.openSync(tmp, "wx", 0o600);
      created = true;
      try {
        fs.writeFileSync(out, Buffer.concat([MAGIC, iv, c.getAuthTag(), ciphertext]));
        fs.fsyncSync(out);
      } finally {
        fs.closeSync(out);
      }
      fs.renameSync(tmp, path);
      created = false;
      syncDirectory(this.#root);
      return row;
    } catch (e) {
      if ((e as Error).message === "revision conflict") conflict();
      invalid();
    } finally {
      try {
        if (created) fs.unlinkSync(tmp);
        if (locked) fs.unlinkSync(lock);
      } catch {
        invalid();
      }
    }
  }
  async put(input: EvidenceInput, tracker: ChainTracker, expectedRevision?: number): Promise<Row> {
    const evidence = await verifyEvidence(input, tracker),
      rows = this.#read(evidence.txid),
      last = rows.at(-1);
    if (expectedRevision !== undefined && expectedRevision !== rows.length) conflict();
    if (last?.status === "verified" && same(last.evidence, evidence)) return last;
    if (last && expectedRevision === undefined) conflict();
    return this.#commit(rows, { revision: rows.length + 1, status: "verified", evidence });
  }
  async check(id: string, tracker: ChainTracker): Promise<Row> {
    const rows = this.#read(id),
      last = rows.at(-1);
    if (!last) invalid();
    const { evidence } = last;
    let status: Status = "verified";
    try {
      await verifyEvidence(
        { txid: id, outputIndex: evidence.outputIndex, payload: { hex: evidence.atomicHex } },
        tracker,
      );
    } catch (e) {
      if (!(e instanceof EvidenceError) || e.code !== "noncanonical") throw e;
      status = "orphaned";
    }
    if (status !== last.status)
      return this.#commit(rows, { revision: rows.length + 1, status, evidence });
    const latest = this.#read(id).at(-1);
    if (!latest || latest.revision !== last.revision || !same(latest.evidence, evidence)) conflict();
    return last;
  }
}
