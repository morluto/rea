"""Regenerate penx/render/icons.json from Pen's editor bundle (the icon picker's name -> codepoint table).

    python tools/extract_icons.py SNAPSHOT.zip

The table lists open-source icon fonts (Lucide ISC, Phosphor MIT, Material Symbols Apache-2.0) and the font
families Pen draws each set with. penx only needs it to turn an icon node's name into the glyph Pen draws.
"""
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

BUNDLE = "out/editor/assets/index.js"
OUT = Path(__file__).resolve().parent.parent / "penx" / "render" / "icons.json"


def main(snapshot: str) -> None:
    raw = zipfile.ZipFile(snapshot).read(BUNDLE)
    text = raw.decode("utf-8")
    m = re.search(r"=JSON\.parse\('(\[\{\"name\":\"Lucide\",\"icons\".*?)'\)", text)
    if not m:
        raise SystemExit("icon table not found in " + BUNDLE)
    sets = json.loads(m.group(1).replace("\'", "'"))
    families = {}
    for s in sets:
        for fam in s.get("families") or [s["name"].lower()]:
            families[fam] = s["name"]
    data = {"source": {"file": BUNDLE, "sha256": hashlib.sha256(raw).hexdigest()},
            "families": families,
            "sets": {s["name"]: {i["name"]: i.get("codepoint") for i in s["icons"]} for s in sets}}
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True), encoding="utf-8")
    print(OUT, OUT.stat().st_size, families)


if __name__ == "__main__":
    main(sys.argv[1])
