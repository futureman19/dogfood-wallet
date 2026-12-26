import { createHash } from "node:crypto";
import { collectionIdOf, boxIdOf, type MintRecord } from "../mint-record";

// Disposable public data for the tests: a mint record whose collection identity is consistent by
// construction. Nothing here is a real collection, a real Box or a real transaction id.

export function hash(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

export interface FixtureOptions {
  network?: string;
  name?: string;
  size?: number;
}

export function fixtureRecord(issuerId: string, options: FixtureOptions = {}): MintRecord {
  const name = options.name ?? "BoxSV Country";
  const size = options.size ?? 3;
  const network = options.network ?? "02";
  const collectionId = collectionIdOf(issuerId, name, size);
  return {
    format: "boxsv-mint-record/v1",
    collection: { network, issuerId, collectionId, name, size, maskedTemplateHash: hash(`template:${collectionId}`) },
    boxes: Array.from({ length: size }, (_, i) => {
      const n = i + 1;
      return {
        n,
        boxId: boxIdOf(collectionId, n),
        genesis: hash(`genesis:${collectionId}:${n}`),
        seal: n === 1 ? null : hash(`seal:${collectionId}:${n}`),
        manifest: hash(`manifest:${collectionId}:${n}`),
        page: `https://boxsv.example/disposable/${n}`,
      };
    }),
  };
}

export function fixtureJson(record: unknown): string {
  return JSON.stringify(record, null, 2) + "\n";
}
