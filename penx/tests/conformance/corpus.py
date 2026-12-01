"""Inputs for comparing penx with Pen: the bundled documents and seeded mutations of them."""
from __future__ import annotations

import copy
import json
import random
import zipfile

from .oracle import SNAPSHOT

VALUES = [None, True, False, 0, -1.5, 3, "", "x", "$v", "$a/b", "#fff", "#12345", "#AABBCCDD", "fit_content(10)",
          "fill_container", "fit_content(x)", "a/b", "a//b", [], [1], [1, 2], [1, 2, 3], [1, 2, 3, 4], [1, "2"], ["a"],
          {}, {"type": "color"}, {"type": "color", "color": "#000"}, {"type": "gradient", "colors": []},
          {"type": "image", "mode": "fill"}, {"type": "shadow", "offset": {"x": 1}}, {"type": "bogus"},
          {"x": 1, "y": "2"}, {"top": 1, "left": "$w"}, [{"color": "#fff", "position": 0}],
          [{"value": "#fff", "theme": {"Mode": "dark"}}], {"value": 1}]
NODE_TYPES = ["frame", "variants", "group", "rectangle", "ellipse", "line", "path", "polygon", "text", "note", "icon",
              "script", "browser", "ref", "connection", "page", "image", "bogus"]


def bundled() -> dict[str, dict]:
    z = zipfile.ZipFile(SNAPSHOT)
    return {n: json.loads(z.read(n).decode("utf-8")) for n in sorted(z.namelist()) if n.endswith(".pen")}


def units(doc: dict) -> list[dict]:
    """Small documents: each top-level node of each page, with the document's variables and themes."""
    out = []
    for page in doc.get("children", []):
        for node in page.get("children", []):
            unit = {"version": doc["version"], "children": [{"type": "page", "id": page.get("id", "p"),
                                                             "children": [node]}]}
            for k in ("themes", "variables", "imports", "fonts"):
                if k in doc:
                    unit[k] = doc[k]
            out.append(unit)
    return out


def _slots(v, path=()):
    """Every (container, key) position in a JSON value."""
    if isinstance(v, dict):
        for k in list(v):
            yield v, k, path + (k,)
            yield from _slots(v[k], path + (k,))
    elif isinstance(v, list):
        for i in range(len(v)):
            yield v, i, path + (i,)
            yield from _slots(v[i], path + (i,))


def mutate(doc: dict, rng: random.Random) -> dict:
    d = copy.deepcopy(doc)
    slots = list(_slots(d))
    container, key, _ = rng.choice(slots)
    op = rng.random()
    if op < 0.55:
        container[key] = copy.deepcopy(rng.choice(VALUES))
    elif op < 0.7 and isinstance(container, dict):
        del container[key]
    elif op < 0.82 and isinstance(container, dict):
        container[rng.choice(["zz", "fill", "type", "layout", "content", "reusable", "descendants", "slot"])] = \
            copy.deepcopy(rng.choice(VALUES))
    elif isinstance(container, dict) and "type" in container:
        container["type"] = rng.choice(NODE_TYPES)
    else:
        container[key] = copy.deepcopy(rng.choice(VALUES))
    return d


def mutations(base: list[dict], count: int, seed: int) -> list[dict]:
    rng = random.Random(seed)
    return [mutate(rng.choice(base), rng) for _ in range(count)]
