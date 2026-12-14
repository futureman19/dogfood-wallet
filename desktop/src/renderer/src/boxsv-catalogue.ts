/// <reference path="./assets.d.ts" />
import catalogueData from "./boxsv-catalogue-data.json";
import icelandCover from "../../../design/whole-app/boxsv-art/iceland.webp";

/**
 * Shipped offline BoxSV cover catalogue (full 201-Box genesis roster).
 *
 * Rules:
 * - Lookup is strictly by on-chain identity (collectionId + boxId), never by mutable label.
 * - Images are bundled inside the app; the wallet never fetches a picture from the internet.
 * - The 3D view URL comes ONLY from this shipped catalogue, never from the chain.
 * - Any Box with no catalogue entry returns null and keeps the brass/mint seal mark.
 */
export interface BoxCoverEntry {
  readonly slug: string;
  readonly title: string;
  readonly category: string;
  readonly thumbUrl: string;
  readonly coverUrl: string;
  /** True for close-up covers shown uncropped; false for composed cards zoomed onto the Box. */
  readonly plain: boolean;
  readonly caption: "Promotional illustration";
  readonly siteUrl: `https://boxsv.com/${string}`;
}

const CAPTION = "Promotional illustration" as const;

export const BOXSV_OFFICIAL_COLLECTION_ID = "boxsv-genesis-201";

const bundledThumbs: Record<string, string> =
  typeof (import.meta as unknown as { glob?: unknown }).glob === "function"
    ? (import.meta as unknown as { glob: (p: string, o: { eager: true; import: "default" }) => Record<string, string> }).glob(
        "./assets/boxsv-catalogue/*-thumb.webp",
        { eager: true, import: "default" },
      )
    : {};

const OFFICIAL_ENTRIES: Record<string, BoxCoverEntry> = {};
for (const row of catalogueData as Array<{ id: string; name: string; category: string; plain?: boolean }>) {
  const thumbKey = `./assets/boxsv-catalogue/${row.id}-thumb.webp`;
  const thumbUrl = bundledThumbs[thumbKey] ?? thumbKey;
  OFFICIAL_ENTRIES[row.id] = {
    slug: row.id,
    title: row.name,
    category: row.category,
    thumbUrl,
    coverUrl: row.id === "iceland" ? icelandCover : thumbUrl,
    plain: row.plain === true,
    caption: CAPTION,
    siteUrl: `https://boxsv.com/boxes/${row.id}`,
  };
}

const CATALOGUE: Readonly<Record<string, Readonly<Record<string, BoxCoverEntry>>>> = {
  [BOXSV_OFFICIAL_COLLECTION_ID]: OFFICIAL_ENTRIES,
};

export function lookupBoxCover(collectionId: string | null | undefined, boxId: string | null | undefined): BoxCoverEntry | null {
  if (!collectionId || !boxId) return null;
  const col = CATALOGUE[collectionId];
  if (!col) return null;
  return col[boxId] ?? null;
}

export function listShippedCovers(): readonly BoxCoverEntry[] {
  return Object.values(CATALOGUE).flatMap((col) => Object.values(col));
}
