/// <reference path="./assets.d.ts" />
import icelandCover from "../../../design/whole-app/boxsv-art/iceland.webp";
import icelandThumb from "../../../design/whole-app/boxsv-art/iceland-thumb.webp";
import japanThumb from "../../../design/whole-app/boxsv-art/japan-thumb.webp";
import moroccoThumb from "../../../design/whole-app/boxsv-art/morocco-thumb.webp";
import theMoonThumb from "../../../design/whole-app/boxsv-art/the-moon-thumb.webp";

/**
 * Shipped offline BoxSV cover catalogue (tranche 1.1).
 *
 * Rules:
 * - Lookup is strictly by on-chain identity (collectionId + boxId), never by mutable label.
 * - Images are bundled inside the app; the wallet never fetches a picture from the internet.
 * - The 3D view URL comes ONLY from this shipped catalogue, never from the chain.
 * - Any Box with no catalogue entry returns null and keeps the brass seal mark.
 */
export interface BoxCoverEntry {
  readonly slug: string;
  readonly title: string;
  readonly thumbUrl: string;
  readonly coverUrl: string;
  /** True for close-up covers shown uncropped; false for composed cards zoomed onto the Box. */
  readonly plain: boolean;
  readonly caption: "Promotional illustration";
  readonly siteUrl: `https://boxsv.com/${string}`;
}

const CAPTION = "Promotional illustration" as const;

export const BOXSV_OFFICIAL_COLLECTION_ID = "boxsv-genesis-201";

const CATALOGUE: Readonly<Record<string, Readonly<Record<string, BoxCoverEntry>>>> = {
  [BOXSV_OFFICIAL_COLLECTION_ID]: {
    iceland: {
      slug: "iceland",
      title: "Iceland",
      thumbUrl: icelandThumb,
      coverUrl: icelandCover,
      plain: false,
      caption: CAPTION,
      siteUrl: "https://boxsv.com/boxes/iceland",
    },
    japan: {
      slug: "japan",
      title: "Japan",
      thumbUrl: japanThumb,
      coverUrl: japanThumb,
      plain: false,
      caption: CAPTION,
      siteUrl: "https://boxsv.com/boxes/japan",
    },
    morocco: {
      slug: "morocco",
      title: "Morocco",
      thumbUrl: moroccoThumb,
      coverUrl: moroccoThumb,
      plain: true,
      caption: CAPTION,
      siteUrl: "https://boxsv.com/boxes/morocco",
    },
    "the-moon": {
      slug: "the-moon",
      title: "The Moon",
      thumbUrl: theMoonThumb,
      coverUrl: theMoonThumb,
      plain: false,
      caption: CAPTION,
      siteUrl: "https://boxsv.com/boxes/the-moon",
    },
  },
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
