import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealWalletContainer } from "../../src/boxsv/core/wallet-container.ts";

const password = "boxw-reader-fixture-password";
const address = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH";
const wif = "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn";
const seed = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const boxId = "11".repeat(32);
const keyId = "22".repeat(32);
const receiveKeyId = "33".repeat(32);
const transactionHex = "01000000";
const transaction = Buffer.from(transactionHex, "hex");

const emptyPayload = {
  archive: [],
  boxSeed: seed,
  bsv: { address, wif },
  createdAt: "2026-12-08T00:00:00.000Z",
  ledger: [],
  lines: [],
  nextLine: 0,
  payloadVersion: 1,
  registry: [],
  revision: 0,
};

const populatedPayload = {
  archive: [{ id: `${keyId}.fixture-intent`, tx: transactionHex }],
  boxSeed: seed,
  bsv: { address, wif },
  createdAt: "2026-12-08T00:00:00.000Z",
  ledger: [
    {
      version: 1,
      created: "2026-12-08T00:00:00.000Z",
      updated: "2026-12-08T00:00:00.000Z",
      keyId,
      intentId: "fixture-intent",
      state: "signed",
      bytes: {
        file: `${keyId}.fixture-intent.tx`,
        length: transaction.length,
        sha256: createHash("sha256").update(transaction).digest("hex"),
      },
    },
  ],
  lines: [
    {
      boxId,
      index: 0,
      keyIds: [],
      label: "Caja nº 7 — ☑",
      receiveKeyId: keyId,
      startGen: 0,
      state: "bound",
    },
    {
      boxId: null,
      index: 1,
      keyIds: [],
      label: "Unused fixture line",
      receiveKeyId,
      startGen: null,
      state: "issued",
    },
  ],
  nextLine: 2,
  payloadVersion: 1,
  registry: [
    {
      boxId,
      label: "Caja nº 7 — ☑",
      network: 0,
      issuerId: "44".repeat(32),
      collectionId: "66".repeat(32),
      outpoint: { txid: "55".repeat(32), vout: 0, satoshis: "1" },
      scriptHex: "00",
      official: false,
      officialReasons: ["fixture only"],
      holder: "self",
      pending: null,
      history: [],
      importedAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    },
  ],
  revision: 7,
};

const outputDirectory = process.env.BOXW_FIXTURE_DIR
  ? process.env.BOXW_FIXTURE_DIR
  : await mkdtemp(join(tmpdir(), "boxw-reader-fixtures-"));

function canonicalJson(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

await mkdir(outputDirectory, { recursive: true });
const manifest: Array<Record<string, unknown>> = [];
for (const [name, payload] of [
  ["empty", emptyPayload],
  ["populated", populatedPayload],
] as const) {
  const sealed = await sealWalletContainer(payload, password);
  const bytes = Buffer.from(sealed);
  const fileName = `${name}.boxw`;
  await writeFile(join(outputDirectory, fileName), bytes, { mode: 0o600 });
  const payloadBytes = Buffer.from(canonicalJson(payload), "utf8");
  manifest.push({
    file: fileName,
    expected: {
      fileId: bytes.subarray(10, 26).toString("hex"),
      revision: payload.revision,
      nextLine: payload.nextLine,
      address,
      lineCount: payload.lines.length,
      boxCount: payload.registry.length,
      ledgerCount: payload.ledger.length,
      archiveCount: payload.archive.length,
      payloadSha256: createHash("sha256").update(payloadBytes).digest("hex"),
    },
  });
}
await writeFile(join(outputDirectory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
console.log(outputDirectory);
