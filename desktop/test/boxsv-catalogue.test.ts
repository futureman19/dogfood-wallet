import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ledger from "../testdata/boxsv-covers-20261214.json";
import { describe, expect, test } from "bun:test";
import { BOXSV_OFFICIAL_COLLECTION_ID, listShippedCovers, lookupBoxCover } from "../src/renderer/src/boxsv-catalogue";

describe("shipped BoxSV cover catalogue (tranche 1.1)", () => {
  test("returns null for unknown collection, unknown boxId, or missing identity", () => {
    expect(lookupBoxCover(null, "iceland")).toBeNull();
    expect(lookupBoxCover(undefined, "iceland")).toBeNull();
    expect(lookupBoxCover("", "iceland")).toBeNull();
    expect(lookupBoxCover(BOXSV_OFFICIAL_COLLECTION_ID, "")).toBeNull();
    expect(lookupBoxCover("fixture-network-0", "iceland")).toBeNull();
    expect(lookupBoxCover(BOXSV_OFFICIAL_COLLECTION_ID, "unknown-box")).toBeNull();
  });

  test("resolves shipped covers strictly by (collectionId, boxId) with offline assets and boxsv.com URLs", () => {
    const iceland = lookupBoxCover(BOXSV_OFFICIAL_COLLECTION_ID, "iceland");
    expect(iceland).not.toBeNull();
    expect(iceland!.title).toBe("Iceland");
    expect(iceland!.caption).toBe("Promotional illustration");
    expect(iceland!.plain).toBe(false);
    expect(iceland!.siteUrl).toBe("https://boxsv.com/boxes/iceland");

    const morocco = lookupBoxCover(BOXSV_OFFICIAL_COLLECTION_ID, "morocco");
    expect(morocco).not.toBeNull();
    expect(morocco!.plain).toBe(true);

    const moon = lookupBoxCover(BOXSV_OFFICIAL_COLLECTION_ID, "the-moon");
    expect(moon).not.toBeNull();
    expect(moon!.plain).toBe(false);
  });

  test("every shipped cover is offline-bundled and points only to https://boxsv.com/", () => {
    const covers = listShippedCovers();
    expect(covers.length).toBe(201);
    const pins = new Map(ledger.map(row => [row.id, row]));
    expect(ledger).toHaveLength(29);
    expect(pins.size).toBe(29);
    expect(covers.filter(c => c.caption === "Actual model render")).toHaveLength(29);
    expect(covers.filter(c => c.caption === "Promotional illustration")).toHaveLength(172);
    for (const id of ["australia", "pacific-ocean", "qatar"]) {
      expect(lookupBoxCover(BOXSV_OFFICIAL_COLLECTION_ID, id)?.caption).toBe("Actual model render");
    }
    const unchanged: string[] = [];
    for (const entry of covers) {
      const file = `${entry.slug}-thumb.webp`;
      const bytes = readFileSync(join(import.meta.dir, "../src/renderer/src/assets/boxsv-catalogue", file));
      const hash = createHash("sha256").update(bytes).digest("hex");
      const pin = pins.get(entry.slug);
      if (pin) {
        expect(pin.posterPngSha256).toMatch(/^[a-f0-9]{64}$/);
        expect(hash).toBe(pin.webpSha256);
        expect(entry.caption).toBe("Actual model render");
        expect(entry.plain).toBe(true);
        expect(entry.contain).toBe(true);
        expect(entry.coverUrl).toBe(entry.thumbUrl);
      } else {
        unchanged.push(`${file}:${hash}`);
        expect(entry.caption).toBe("Promotional illustration");
        expect(entry.contain).toBe(false);
      }
      expect(entry.siteUrl).toBe(`https://boxsv.com/boxes/${entry.slug}`);
      expect(entry.siteUrl.startsWith("https://boxsv.com/")).toBe(true);
      expect(entry.thumbUrl.startsWith("http")).toBe(false);
      expect(entry.coverUrl.startsWith("http")).toBe(false);
    }
    // Pin the filenames and bytes of the remaining promotional thumbnails at 907518d.
    expect(createHash("sha256").update(unchanged.sort().join("")).digest("hex"))
      .toBe("6a7b6abf786bb316510631ccfa153b4faf33ca62167efb3b81d82cd0854113a1");
  });
});
