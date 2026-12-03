"""Reproducible .pen test documents (roadmap M0): a bilingual layout with one isolated defect per negative case,
and a page of fills, masks and transforms that the report compares against Export."""
from __future__ import annotations

import struct
import zlib

from . import schema

CASES = ("layout", "duplicate-id", "unbound-variable", "features")


def layout(case: str) -> dict:
    label = {"type": "text", "id": "label", "content": "PenX · 미리보기", "fontSize": 20, "fill": "$ink"}
    rule = {"type": "rectangle", "id": "rule", "width": "fill_container", "height": 2, "fill": "$ink"}
    if case == "duplicate-id":
        rule["id"] = label["id"]
    elif case == "unbound-variable":
        rule["fill"] = "$missing"
    frame = {"type": "frame", "id": "card", "width": 320, "height": 100, "layout": "vertical",
             "padding": 20, "gap": 12, "fill": "#F2F6FF", "children": [label, rule]}
    return {"version": schema.DOCUMENT_VERSION, "variables": {"ink": {"type": "color", "value": "#2244A0"}},
            "children": [{"type": "page", "id": "page", "name": "Fixture", "children": [frame]}]}


def png() -> bytes:
    """A 64x32 RGB checker with two ramps, so cover, contain and stretch crop and scale visibly."""
    rows = b"".join(b"\0" + bytes(c for x in range(64) for c in (x * 4, y * 8, 160 if (x // 8 + y // 8) % 2 else 40))
                    for y in range(32))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64, 32, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def features(image: str) -> dict:
    """Gradients, image fills, clipping and transforms, each in its own top-level frame; `image` is the URL of
    the picture `png()` makes, relative to the document."""
    def r(id, x, y, fill, **kw):
        return {"type": "rectangle", "id": id, "x": x, "y": y, "width": 120, "height": 80, "fill": fill, **kw}

    def picture(mode, **kw):
        return {"type": "image", "url": image, "mode": mode, **kw}

    lin = {"type": "gradient", "gradientType": "linear", "rotation": 30,
           "colors": [{"color": "#FF3B30", "position": 0}, {"color": "#007AFF", "position": 1}]}
    rad = {"type": "gradient", "gradientType": "radial", "center": {"x": 0.3, "y": 0.4},
           "size": {"width": 0.8, "height": 0.6},
           "colors": [{"color": "#FFFFFF", "position": 0}, {"color": "#34C759", "position": 0.6},
                      {"color": "#1C1C1E", "position": 1}]}
    ang = {"type": "gradient", "gradientType": "angular", "rotation": 45,
           "colors": [{"color": "#FF9500", "position": 0}, {"color": "#AF52DE", "position": 0.5},
                      {"color": "#FF9500", "position": 1}]}
    shadow = {"type": "shadow", "shadowType": "outer", "offset": {"x": 2, "y": 4}, "blur": 8, "color": "#00000055"}
    frames = [
        {"type": "frame", "id": "gradients", "x": 0, "y": 0, "width": 440, "height": 120, "fill": "#FFFFFF",
         "children": [r("lin", 10, 20, lin), r("rad", 160, 20, rad), r("ang", 310, 20, ang, cornerRadius=16)]},
        {"type": "frame", "id": "images", "x": 0, "y": 140, "width": 440, "height": 120, "fill": "#F2F2F7",
         "children": [r("cover", 10, 20, picture("cover")), r("contain", 160, 20, picture("contain")),
                      r("stretch", 310, 20, picture("stretch", opacity=0.6), cornerRadius=[0, 20, 0, 20])]},
        {"type": "frame", "id": "masks", "x": 0, "y": 280, "width": 440, "height": 140, "fill": "#FFFFFF",
         "children": [
             {"type": "frame", "id": "clip", "x": 10, "y": 20, "width": 120, "height": 100, "clip": True,
              "cornerRadius": 24, "fill": "#E5E5EA", "children": [r("overflow", 40, 40, lin)]},
             {"type": "ellipse", "id": "oval", "x": 160, "y": 20, "width": 120, "height": 100,
              "fill": picture("cover")},
             {"type": "frame", "id": "noclip", "x": 310, "y": 20, "width": 100, "height": 80, "fill": "#E5E5EA",
              "children": [r("spill", 50, 40, "#5856D680")]}]},
        {"type": "frame", "id": "transforms", "x": 0, "y": 440, "width": 440, "height": 160, "fill": "#FFFFFF",
         "children": [
             r("rot", 20, 40, "#FF2D55", rotation=20), r("flip", 160, 40, lin, flipX=True),
             {"type": "text", "id": "turned", "x": 320, "y": 60, "content": "회전 Text", "fontSize": 18,
              "fill": "#000000", "rotation": -30},
             r("faded", 20, 120, "#007AFF", opacity=0.4, height=30),
             r("shadow", 160, 120, "#FFFFFF", height=30, effect=shadow),
             r("blurred", 300, 120, "#34C759", height=30, effect={"type": "blur", "radius": 4})]},
    ]
    return {"version": schema.DOCUMENT_VERSION,
            "children": [{"type": "page", "id": "page", "name": "Features", "children": frames}]}
