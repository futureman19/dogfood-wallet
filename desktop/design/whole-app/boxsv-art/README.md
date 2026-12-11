# BoxSV cover art (design examples)

The pictures of the example Boxes on the design pages in the folder above. The app would ship a catalogue of covers like this inside itself and find a cover by the Box's on-chain identity (issuer, collection, Box id). The wallet never fetches a picture from the internet. A Box with no entry in the catalogue keeps the brass mark with its seal number.

A cover is promotional illustration. The 3D view is not in the wallet: the Box page carries "See in 3D on boxsv.com", which opens the Box's page on the site in the browser. The model on the site is the actual model. On the design pages the button points at `https://boxsv.com/` as a placeholder; in the app the address comes only from the catalogue shipped with the app, never from the chain.

The four covers come from the approved gallery of all 201 BoxSV covers: the folder `docs/assets/gallery/` of the repository `bsv-vault-box-marketing-release`, with its `manifest.json`. On the design machine that repository sits under `C:/Users/futur/Desktop/`. Nothing there was changed.

## What the manifest says

For each of the four covers used here (iceland, japan, morocco, the-moon) the manifest records this provenance sentence: **"Existing promotional illustration; not a model screenshot"**. These four entries carry no `exactModelEquivalenceClaimed` field.

The manifest's other 197 entries carry the sentence "AI-generated promotional illustration; not an actual-model screenshot" with `exactModelEquivalenceClaimed: false`. No cover in the gallery is a picture of the model.

## Files

### `iceland.webp`

- The cover of Iceland, across the top of the Box page. 900 × 900, 70,142 bytes.
- sha256 of this file: `3e5252a7207adccc7c5677c72a49002240c1486bbcc3b06a53e7378bfa31e7d5`
- Source: `docs/assets/gallery/iceland.webp`, 1400 × 1400, 72,502 bytes, sha256 `1212149c4772fce1c37341236db0f1b0eff545a9ba971538fbb62692b6391014`. Resized to 900 px wide and encoded again as WebP.
- The manifest: made from `iceland-final.png`, sha256 `ca66fb0e79102f53e9e56f1f62b7012ba17cbe0e54a2a17308a2628f9cbb6202` as the manifest records it. "Existing promotional illustration; not a model screenshot".

### `iceland-thumb.webp`

- Iceland on the list. 600 × 600, 16,702 bytes. A copy, unchanged.
- sha256 of this file and of the source: `2bfc0f0b85752af28a2aa29934748525c610e9e2b9a91682550f583d74c29383`
- Source: `docs/assets/gallery/iceland-thumb.webp`. The manifest: made from `iceland-final.png`, sha256 `ca66fb0e79102f53e9e56f1f62b7012ba17cbe0e54a2a17308a2628f9cbb6202` as the manifest records it. "Existing promotional illustration; not a model screenshot".

### `japan-thumb.webp`

- Japan on the list. 600 × 600, 17,948 bytes. A copy, unchanged.
- sha256 of this file and of the source: `db86ff94ca5ab2d8c9d5c791ef0e63d28d3431cd4ea6931cccf342b8a88dd0ac`
- Source: `docs/assets/gallery/japan-thumb.webp`. The manifest: made from `japan-final.png`, sha256 `9b38db9db6c3b8c9ce71184036491f22ced5bc5d5317b07ffa245400d353b708` as the manifest records it. "Existing promotional illustration; not a model screenshot".

### `morocco-thumb.webp`

- Morocco on the list. 600 × 545, 18,418 bytes. A copy, unchanged.
- sha256 of this file and of the source: `7f3a219f5c26f48648dba50b8b2aa02a5c4887fba2dddef6407fb2a8520ef8b6`
- Source: `docs/assets/gallery/morocco-thumb.webp`. The manifest: made from `saturn-over-the-atlas.jpg`, sha256 `fbd3f1abde84b6bb8cfe34a564c37528b14e2d61a77ddbc61b515e4e263b0fc0` as the manifest records it. "Existing promotional illustration; not a model screenshot".

### `the-moon-thumb.webp`

- The Moon on the list. 600 × 600, 12,588 bytes. A copy, unchanged.
- sha256 of this file and of the source: `414e0607ef389fff1e7a9ac59693f540b6b461cd18eee51ef2283c64063c8b32`
- Source: `docs/assets/gallery/the-moon-thumb.webp`. The manifest: made from `moon-final.png`, sha256 `3b32ee7889ab7678e04801ecf2a265eb9cca146f40960046338659a635ae2b8f` as the manifest records it. "Existing promotional illustration; not a model screenshot".
