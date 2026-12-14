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
    for (const entry of covers) {
      expect(entry.caption).toBe("Promotional illustration");
      expect(entry.siteUrl.startsWith("https://boxsv.com/")).toBe(true);
      expect(entry.thumbUrl.startsWith("http")).toBe(false);
      expect(entry.coverUrl.startsWith("http")).toBe(false);
    }
  });
});
