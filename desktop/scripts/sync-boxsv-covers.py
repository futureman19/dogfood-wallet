"""python desktop/scripts/sync-boxsv-covers.py BOXSV_ROOT (Pillow 13.0.0, libwebp 1.6.0)."""
import json
import sys
from hashlib import sha256
from io import BytesIO
from pathlib import Path

from PIL import Image

DESKTOP = Path(__file__).resolve().parents[1]
RENDERER = DESKTOP / "src/renderer/src"
ROSTER = "evidence/owner-feedback-release-20261214/final-roster.json"
# Ordered (id, sourcePath, posterPngSha256) triples, independent of checkout line endings.
PIN = "b2309e24061188e30ff881038c1923daadd8bde53aa5981fb68bfcc81efc6109"


def sync(root):
    models = json.loads((root / ROSTER).read_bytes())["models"]
    inputs = [(m["id"], m["sourcePath"], m["posterPngSha256"]) for m in models]
    if sha256(json.dumps(inputs).encode()).hexdigest() != PIN:
        raise ValueError("Unexpected BoxSV poster roster")
    catalogue = RENDERER / "boxsv-catalogue-data.json"
    rows = json.loads(catalogue.read_bytes())
    by_id = {row["id"]: row for row in rows}
    outputs = {}
    ledger = []
    for slug, folder, expected in inputs:
        source = folder + "/poster.png"
        raw = (root / source).read_bytes()
        if sha256(raw).hexdigest() != expected:
            raise ValueError(f"Poster SHA-256 mismatch: {source}")
        with Image.open(BytesIO(raw)) as image:
            image.thumbnail((600, 600), Image.Resampling.LANCZOS)
            buffer = BytesIO()
            image.save(buffer, "WEBP", quality=84, method=6)
        target = RENDERER / "assets/boxsv-catalogue" / f"{slug}-thumb.webp"
        outputs[target] = buffer.getvalue()
        by_id[slug].update(plain=True, caption="Actual model render")
        ledger.append(dict(id=slug, source=source, posterPngSha256=expected,
                           webpSha256=sha256(outputs[target]).hexdigest()))

    # Validate the entire batch before touching any catalogue files.
    manifest = DESKTOP / "testdata/boxsv-covers-20261214.json"
    if manifest.exists() and json.loads(manifest.read_bytes()) != ledger:
        raise ValueError("Output differs from pinned ledger; check Pillow and libwebp versions")
    for path, value in [(manifest, ledger), (catalogue, rows)]:
        outputs[path] = (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode()
    for path, content in outputs.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    print(f"Verified and synced {len(ledger)} posters")


if __name__ == "__main__":
    sync(Path(sys.argv[1]))
