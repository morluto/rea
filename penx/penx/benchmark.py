"""Large-document performance benchmarks for 1,000 / 10,000 / 50,000 nodes (roadmap M10)."""
from __future__ import annotations

import copy
import platform
import sys
import time
import tracemalloc
from datetime import datetime, timezone

from . import check, schema
from .layout import LayoutCache
from .penio import parse_bytes, serialize
from .render import render


def generate_large_doc(target_nodes: int) -> tuple[dict, int]:
    """Generate a realistic multi-card auto-layout `.pen` document with approximately `target_nodes` nodes.

    Each card frame holds 5 nodes total (1 card frame + 1 title text + 1 subtitle text + 1 badge rect + 1 divider rect).
    """
    nodes_per_card = 5
    n_cards = max(1, target_nodes // nodes_per_card)
    cols = 10
    card_w, card_h, gap = 240, 120, 20
    cards = []
    for i in range(n_cards):
        col, row = i % cols, i // cols
        x = col * (card_w + gap)
        y = row * (card_h + gap)
        cards.append({
            "type": "frame",
            "id": f"c{i}",
            "name": f"Card {i}",
            "x": x,
            "y": y,
            "width": card_w,
            "height": card_h,
            "fill": "#FFFFFF",
            "cornerRadius": 10,
            "layout": "vertical",
            "padding": 14,
            "gap": 6,
            "children": [
                {"type": "text", "id": f"t{i}", "content": f"Item {i}", "fontFamily": "Inter", "fontSize": 15,
                 "fontWeight": "600", "fill": "#0F172A"},
                {"type": "text", "id": f"s{i}", "content": "Subtitle description", "fontFamily": "Inter",
                 "fontSize": 12, "fill": "#64748B"},
                {"type": "rectangle", "id": f"b{i}", "width": 64, "height": 20, "cornerRadius": 6, "fill": "#2563EB"},
                {"type": "rectangle", "id": f"d{i}", "width": "fill_container", "height": 1, "fill": "#E2E8F0"},
            ],
        })
    doc = {
        "version": schema.DOCUMENT_VERSION,
        "children": [{"type": "page", "id": "pg", "name": "Benchmark", "children": cards}],
    }
    return doc, n_cards * nodes_per_card


def benchmark_scale(target_nodes: int) -> dict:
    """Measure serialize, load, validate, full layout, incremental 1-node edit layout, and viewport-culled partial render."""
    tracemalloc.start()
    doc, actual_nodes = generate_large_doc(target_nodes)

    t0 = time.perf_counter()
    raw = serialize(doc)
    t_ser = (time.perf_counter() - t0) * 1000.0

    t0 = time.perf_counter()
    ld = parse_bytes(raw)
    t_load = (time.perf_counter() - t0) * 1000.0

    t0 = time.perf_counter()
    issues, _ = check.run(ld)
    t_val = (time.perf_counter() - t0) * 1000.0
    err_count = sum(1 for i in issues if i.severity == "error")

    cache = LayoutCache()
    t0 = time.perf_counter()
    boxes = cache.compute(doc)
    t_layout_full = (time.perf_counter() - t0) * 1000.0

    # Incremental edit: mutate a single card and recompute via LayoutCache
    doc2 = copy.deepcopy(doc)
    doc2["children"][0]["children"][0]["children"][0]["content"] = "Item 0 Edited"
    t0 = time.perf_counter()
    boxes2 = cache.compute(doc2)
    t_layout_inc = (time.perf_counter() - t0) * 1000.0

    # Partial viewport-culled render (1440x900 visible window)
    t0 = time.perf_counter()
    res_partial = render(doc2, boxes=boxes2, viewport=(0.0, 0.0, 1440.0, 900.0), fit="none")
    t_render_partial = (time.perf_counter() - t0) * 1000.0

    # Full render (for documents up to 10k nodes, and also measured on 50k)
    t0 = time.perf_counter()
    res_full = render(doc2, boxes=boxes2, fit="none")
    t_render_full = (time.perf_counter() - t0) * 1000.0

    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    return {
        "targetNodes": target_nodes,
        "actualNodes": actual_nodes,
        "bytes": len(raw),
        "validationErrors": err_count,
        "boxes": len(boxes),
        "serializeMs": round(t_ser, 1),
        "loadMs": round(t_load, 1),
        "validateMs": round(t_val, 1),
        "layoutFullMs": round(t_layout_full, 1),
        "layoutIncrementalMs": round(t_layout_inc, 1),
        "renderPartialMs": round(t_render_partial, 1),
        "renderPartialCulledRoots": res_partial.report.get("culledRoots", 0),
        "renderPartialElements": res_partial.report.get("elements", 0),
        "renderFullMs": round(t_render_full, 1),
        "renderFullElements": res_full.report.get("elements", 0),
        "peakMemoryMB": round(peak_bytes / (1024 * 1024), 1),
    }


def run_benchmarks(sizes: tuple[int, ...] = (1000, 10000, 50000)) -> dict:
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platform": platform.platform(),
        "python": sys.version.split()[0],
        "results": [benchmark_scale(n) for n in sizes],
    }


def markdown(report: dict) -> str:
    lines = [
        "# PenX 1.0 Performance Benchmarks",
        "",
        f"- Measured: `{report['timestamp']}` · Platform: `{report['platform']}` · Python `{report['python']}`",
        "- Scope disclosure: Measured directly on **Windows**. macOS and Linux runtime timings have **not** been measured in this environment and are explicitly unverified.",
        "",
        "| Nodes | File Size | Load | Validate | Full Layout | Incremental 1-Node Layout | Partial Render (1440×900) | Full Render | Peak Traced Mem |",
        "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for r in report["results"]:
        kb = r["bytes"] / 1024.0
        size_s = f"{kb / 1024.0:.2f} MB" if kb >= 1024 else f"{kb:.1f} KB"
        lines.append(
            f"| {r['actualNodes']:,} | {size_s} | {r['loadMs']:.1f} ms | {r['validateMs']:.1f} ms | "
            f"{r['layoutFullMs']:.1f} ms | {r['layoutIncrementalMs']:.1f} ms | "
            f"{r['renderPartialMs']:.1f} ms (culled {r['renderPartialCulledRoots']:,} roots) | "
            f"{r['renderFullMs']:.1f} ms | {r['peakMemoryMB']:.1f} MB |"
        )
    lines.append("")
    return "\n".join(lines)


__all__ = ["benchmark_scale", "generate_large_doc", "markdown", "run_benchmarks"]
