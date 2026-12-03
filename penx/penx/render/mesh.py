"""Pure-Python Coons-patch / bilinear mesh gradient rasterizer to data URI (roadmap M3)."""
from __future__ import annotations

import base64
import struct
import zlib

from . import html as H


def _rgba_f(col: str) -> tuple[float, float, float, float]:
    v = H.rgba(col)
    if v is None:
        return 0.0, 0.0, 0.0, 1.0
    return v[0] / 255.0, v[1] / 255.0, v[2] / 255.0, v[3] / 255.0


def _encode_rgba_png(w: int, h: int, rows: bytes) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 6))
            + chunk(b"IEND", b""))


def mesh_gradient_data_uri(fill: dict, width: float, height: float, max_dim: int = 96) -> str | None:
    """Render a Pen `mesh_gradient` fill (`columns`, `rows`, `colors`, `opacityPercent`) as a smooth PNG data URI."""
    cols = max(2, int(fill.get("columns") or 2))
    rows = max(2, int(fill.get("rows") or 2))
    raw_colors = fill.get("colors") or []
    if len(raw_colors) < cols * rows:
        raw_colors = list(raw_colors) + ["#000000"] * (cols * rows - len(raw_colors))
    grid = [_rgba_f(c) for c in raw_colors[:cols * rows]]
    op = max(0.0, min(1.0, float(fill.get("opacityPercent", 100.0)) / 100.0))

    aspect = max(0.1, min(10.0, (width or max_dim) / max(1.0, height or max_dim)))
    if aspect >= 1.0:
        pw = max(16, min(max_dim, int(round(width or max_dim))))
        ph = max(16, min(max_dim, int(round(pw / aspect))))
    else:
        ph = max(16, min(max_dim, int(round(height or max_dim))))
        pw = max(16, min(max_dim, int(round(ph * aspect))))

    buf = bytearray()
    for py in range(ph):
        buf.append(0)  # PNG filter type None
        v = py / max(1, ph - 1) * (rows - 1)
        ry = min(rows - 2, int(v))
        ty = v - ry
        # Smoothstep for Bezier-like interpolation across patch boundaries
        sy = ty * ty * (3.0 - 2.0 * ty)
        row0 = ry * cols
        row1 = (ry + 1) * cols
        for px in range(pw):
            u = px / max(1, pw - 1) * (cols - 1)
            cx = min(cols - 2, int(u))
            tx = u - cx
            sx = tx * tx * (3.0 - 2.0 * tx)
            c00 = grid[row0 + cx]
            c10 = grid[row0 + cx + 1]
            c01 = grid[row1 + cx]
            c11 = grid[row1 + cx + 1]
            w00 = (1.0 - sx) * (1.0 - sy)
            w10 = sx * (1.0 - sy)
            w01 = (1.0 - sx) * sy
            w11 = sx * sy
            r = c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11
            g = c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11
            b = c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11
            a = (c00[3] * w00 + c10[3] * w10 + c01[3] * w01 + c11[3] * w11) * op
            buf.append(max(0, min(255, int(round(r * 255)))))
            buf.append(max(0, min(255, int(round(g * 255)))))
            buf.append(max(0, min(255, int(round(b * 255)))))
            buf.append(max(0, min(255, int(round(a * 255)))))
    png = _encode_rgba_png(pw, ph, bytes(buf))
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


__all__ = ["mesh_gradient_data_uri"]
