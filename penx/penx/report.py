"""One compatibility report for a set of documents (roadmap M0, M2).

For each document, every check ends as pass, differ, fail or skipped (with the reason):

- validate: Pen's load and validation rules;
- render: penx's render from the stored geometry (no layout pass);
- export: penx's `Export(..., "html-css", {includeLayerIds: true})`, which lays the document out first;
- render-layout: render given the boxes of the same layout pass (penx's sandbox, without Pen's app);
- html: element structure, tags, text and CSS declarations of each output against the reference;
- layout: each element's box in Chromium against the reference, relative to its top-level node;
- pixels: each top-level node's screenshot against the reference, with a difference image.

The reference is Pen's own export (`--pen-exports DIR/<name>/page.html`) when there is one, else penx's Export.
A missing reference, Playwright, Pen app or Pillow makes the dependent checks `skipped`, never `pass`.
Documents are only read; everything is written below the output folder.
"""
from __future__ import annotations

import importlib.metadata
import importlib.util
import json
import platform
import re
import sys
import tempfile
from datetime import datetime, timezone
from html import escape
from pathlib import Path

from . import check, matrix
from .compare import compare
from .penio import PenLoadError, load
from .render import RenderError, render

LAYOUT_TOLERANCE = 0.5  # px: a box this close to the reference counts as the same
PIXEL_THRESHOLD = 24  # largest channel difference (0..255) still counted as the same pixel
VIEWPORT = {"width": 1440, "height": 900}

# Element boxes keyed as compare.keyed keys them: the chain of ancestor data-pencil-ids plus the occurrence among
# siblings with the same chain. Top-level elements are tagged for element screenshots.
BOXES_JS = """() => {
  const boxes = {}, roots = [];
  const visit = (el, prefix, seen, top) => {
    for (const c of el.children) {
      const tag = c.tagName.toLowerCase();
      if (tag === "style" || tag === "script") continue;
      const id = c.getAttribute("data-pencil-id");
      if (id === null) { visit(c, prefix, seen, top); continue; }
      const base = prefix + "/" + id;
      const n = seen.get(base) || 0;
      seen.set(base, n + 1);
      const key = n ? base + "#" + n : base;
      const r = c.getBoundingClientRect();
      boxes[key] = [r.left + scrollX, r.top + scrollY, r.width, r.height];
      if (top) { c.setAttribute("data-penx-root", String(roots.length)); roots.push(key); }
      visit(c, key, new Map(), false);
    }
  };
  visit(document.body, "", new Map(), true);
  return {boxes, roots};
}"""


def _check(status: str, reason: str | None = None, **data) -> dict:
    return {"status": status, **({"reason": reason} if reason else {}), **data}


def _version(dist: str) -> str | None:
    try:
        return importlib.metadata.version(dist)
    except importlib.metadata.PackageNotFoundError:
        return None


def environment(argv: list[str] | None, pen_app: str | None) -> dict:
    if pen_app is None:
        app = "not required (standalone)"
    else:
        from .pen import PenApp, PenAppError  # noqa: PLC0415

        try:
            found = PenApp.locate(pen_app)
            app = f"{found.kind} {found.path}"
        except PenAppError as exc:
            app = f"unavailable: {exc}"
    return {"time": datetime.now(timezone.utc).isoformat(timespec="seconds"), "command": argv,
            "python": sys.version.split()[0], "platform": platform.platform(),
            "playwright": _version("playwright"), "pillow": _version("pillow"), "penApp": app}


def _export_unavailable(pen_app: str | None) -> str | None:
    """PenX's HTML Export is pure Python (M4) and always available without Pen or Playwright."""
    return None


def export_html(src: Path, target: str, out: Path, pen_app, browser, timeout) -> dict:
    """penx's standalone Export of `target` into `out` (html-css with layer ids)."""
    from .export import Exporter, ExportError  # noqa: PLC0415

    out = out.resolve()
    try:
        ld = load(src)
        exporter = Exporter(ld.doc, src.resolve(), out.parent)
        exporter.run([{"id": target, "path": target}], "html-css", str(out), {"includeLayerIds": True})
    except (PenLoadError, ExportError, OSError) as exc:
        return _check("fail", f"penx's Export failed: {str(exc)[:1000]}")
    if not out.is_file():
        return _check("fail", "penx's Export produced no output file")
    return _check("pass", output=out.name)


def laid_out(doc: dict, target: str, browser, timeout, *, base: Path | None = None) -> tuple[dict, dict | None]:
    """PenX's shared layout pass (pure Python; neither Pen's app nor Playwright is required)."""
    from .layout import compute_layout  # noqa: PLC0415

    try:
        boxes = compute_layout(doc, base=base)
    except Exception as exc:  # noqa: BLE001
        return _check("fail", f"the layout pass failed: {type(exc).__name__}: {exc}"), None
    return _check("pass", layoutBoxes=len(boxes)), boxes


def html_check(reference: str, candidate: str, reference_base: str | None = None,
               candidate_base: str | None = None) -> dict:
    r = compare(reference, candidate, reference_base=reference_base, candidate_base=candidate_base)
    same = (r["structure"], r["tags"], r["text"]["agreement"], r["style"]["agreement"],
            r["markup"]["agreement"]) == (1.0, 1.0, 1.0, 1.0, 1.0)
    worst = [{k: p[k] for k in ("property", "agreement", "differ", "penOnly", "penxOnly")}
             for p in r["style"]["properties"] if p["agreement"] < 1][:10]
    return _check("pass" if same else "differ", elements=r["elements"], structure=r["structure"], tags=r["tags"],
                  text=r["text"]["agreement"], declarations=r["style"]["declarations"],
                  style=r["style"]["agreement"], markup=r["markup"]["agreement"],
                  markupCompared=r["markup"]["compared"], markupDiffer=r["markup"]["examples"], properties=worst)


def _root(key: str) -> str:
    return "/" + key.split("/")[1]


def layout_check(ref: dict, cand: dict, examples: int = 10) -> dict:
    """Boxes relative to their top-level element, so a page's arrangement of top-level nodes (absolute in
    Pen's export, stacked in render) does not count."""
    def relative(m: dict) -> dict:
        out = {}
        for k, (x, y, w, h) in m["boxes"].items():
            rx, ry = m["boxes"][_root(k)][:2]
            out[k] = (x - rx, y - ry, w, h)
        return out

    a, b = relative(ref), relative(cand)
    both = [k for k in a if k in b]
    deviation = {k: max(abs(p - q) for p, q in zip(a[k], b[k])) for k in both}
    worst = sorted(both, key=lambda k: -deviation[k])[:examples]
    only_ref, only_cand = [k for k in a if k not in b], [k for k in b if k not in a]
    largest = max(deviation.values(), default=0.0)
    same = not only_ref and not only_cand and largest <= LAYOUT_TOLERANCE
    return _check("pass" if same else "differ", matched=len(both), referenceOnly=len(only_ref),
                  candidateOnly=len(only_cand),
                  within05=sum(1 for d in deviation.values() if d <= LAYOUT_TOLERANCE),
                  within2=sum(1 for d in deviation.values() if d <= 2), maxDeviation=round(largest, 2),
                  worst=[{"key": k, "deviation": round(deviation[k], 2), "reference": [round(v, 2) for v in a[k]],
                          "candidate": [round(v, 2) for v in b[k]]} for k in worst if deviation[k] > 0],
                  missing=only_ref[:examples], extra=only_cand[:examples])


def pixel_diff(a: Path, b: Path, out: Path) -> dict:
    """Pixels of b against a (padded with white to the larger size); writes a difference image when any differ."""
    from PIL import Image, ImageChops  # noqa: PLC0415

    with Image.open(a) as ia, Image.open(b) as ib:
        A, B = ia.convert("RGB"), ib.convert("RGB")
    w, h = max(A.width, B.width), max(A.height, B.height)

    def pad(im):
        if im.size == (w, h):
            return im
        canvas = Image.new("RGB", (w, h), (255, 255, 255))
        canvas.paste(im, (0, 0))
        return canvas

    A2, B2 = pad(A), pad(B)
    r, g, bl = ImageChops.difference(A2, B2).split()
    mask = ImageChops.lighter(ImageChops.lighter(r, g), bl).point(lambda v: 255 if v > PIXEL_THRESHOLD else 0)
    differing = mask.histogram()[255]
    result = {"reference": list(A.size), "candidate": list(B.size), "differing": differing,
              "ratio": round(differing / (w * h), 6) if w * h else 0.0}
    if differing:
        ghost = Image.blend(A2.convert("L").convert("RGB"), Image.new("RGB", (w, h), (255, 255, 255)), 0.75)
        ghost.paste(Image.new("RGB", (w, h), (230, 0, 0)), mask=mask)
        ghost.save(out)
        result["image"] = out.name
    return result


def against(html: Path, base: Path, dest: Path) -> Path:
    """A copy of `html` whose relative URLs resolve against `base`. Export keeps the document's own image URLs,
    which are relative to the .pen file, while the report writes the export into its own folder."""
    text = html.read_text(encoding="utf-8")
    tag = f'<base href="{escape(base.resolve().as_uri().rstrip("/") + "/", quote=True)}">'
    head = re.search(r"<head[^>]*>", text, re.IGNORECASE)
    at = head.end() if head else 0
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(text[:at] + tag + text[at:], encoding="utf-8")
    return dest


def measure(pages: dict[str, Path], shots: Path, browser: str | None) -> dict[str, dict]:
    """Boxes and top-level screenshots of each HTML file, offline (non-file requests are blocked and listed)."""
    from .render.png import _launch, _playwright, fence  # noqa: PLC0415

    out: dict[str, dict] = {}
    shots.mkdir(exist_ok=True)
    with _playwright()() as pw:
        b, used = _launch(pw, browser)
        try:
            for name, html in pages.items():
                blocked: list[str] = []
                ctx = b.new_context(viewport=VIEWPORT, device_scale_factor=1, service_workers="block")
                fence(ctx, blocked=blocked)
                try:
                    page = ctx.new_page()
                    page.goto(html.resolve().as_uri(), wait_until="load")
                    page.evaluate("document.fonts ? document.fonts.ready.then(() => true) : true")
                    m = page.evaluate(BOXES_JS)
                    files = {}
                    for i, key in enumerate(m["roots"]):
                        path = shots / f"{name}-{i}.png"
                        page.locator(f'[data-penx-root="{i}"]').screenshot(path=str(path))
                        files[key] = path
                    out[name] = {"boxes": m["boxes"], "roots": m["roots"], "shots": files,
                                 "blocked": sorted(set(blocked)), "browser": used}
                finally:
                    ctx.close()
        finally:
            b.close()
    return out


def pixels_check(ref: dict, cand: dict, folder: Path, label: str) -> dict:
    """Each top-level node of either side: one the other side lacks is `missing` (only the reference has it)
    or `extra` (only the candidate has it), and either way the pictures differ."""
    roots = []
    for key in ref["roots"] + [k for k in cand["roots"] if k not in ref["shots"]]:
        if key not in cand["shots"]:
            roots.append({"root": key, "missing": True})
            continue
        if key not in ref["shots"]:
            roots.append({"root": key, "extra": True})
            continue
        d = pixel_diff(ref["shots"][key], cand["shots"][key], folder / f"diff-{label}-{key.strip('/').replace('#', '_')}.png")
        roots.append({"root": key, **d})
    differing = sum(r.get("differing", 0) for r in roots)
    total = sum(max(r["reference"][0], r["candidate"][0]) * max(r["reference"][1], r["candidate"][1])
                for r in roots if "reference" in r)
    same = not differing and all(not r.get("missing") and not r.get("extra") for r in roots)
    return _check("pass" if same else "differ", differing=differing,
                  ratio=round(differing / total, 6) if total else 0.0, roots=roots)


def document_report(src: Path, folder: Path, *, page=None, pen_export: Path | None = None, pen_app=None,
                    browser=None, timeout: float = 120.0) -> dict:
    """One document's checks. A document the checks cannot handle (a schema error that breaks rendering, say)
    fails at the stage it reached, with the reason; the checks before it stay, and the run goes on."""
    folder.mkdir(parents=True)
    rep: dict = {"file": str(src), "folder": folder.name, "checks": {}}
    at = ["validate"]
    try:
        _document(rep, at, src, folder, page, pen_export, pen_app, browser, timeout)
    except Exception as exc:  # noqa: BLE001 - one document's failure, not the run's
        for name in at[0].split("+"):
            rep["checks"][name] = _check("fail", f"{type(exc).__name__}: {exc}")
    return rep


def _document(rep: dict, at: list[str], src: Path, folder: Path, page, pen_export, pen_app, browser, timeout):
    """`at[0]` names the stage being checked (`layout+pixels` for two that fail together)."""
    checks = rep["checks"]
    try:
        ld = load(src)
    except PenLoadError as exc:
        checks["validate"] = _check("fail", f"{exc.issue.code}: {exc.issue.message}")
        return
    issues = check.run(ld)[0]
    summary = check.summarize(issues)["counts"]
    checks["validate"] = _check("fail" if summary["error"] else "pass", **summary)

    variants: dict[str, Path] = {}
    at[0] = "render"
    try:
        res = render(ld.doc, base=src.resolve().parent, page=page, fit="none")
    except RenderError as exc:
        checks["render"] = _check("fail", str(exc))
        return
    r = res.report
    rep["page"] = r["page"]
    (folder / "render.html").write_text(res.html, encoding="utf-8")
    variants["render"] = folder / "render.html"
    checks["render"] = _check("pass" if not r["unresolvedNodes"] else "differ", elements=r["elements"],
                              unresolved=r["unresolvedNodes"], dropped=len(r["dropped"]),
                              approximated=sum(x["count"] for x in r["approximations"]), warnings=len(r["warnings"]))

    at[0] = "export"
    why = _export_unavailable(pen_app)
    if why:
        checks["export"] = _check("skipped", why)
    else:
        try:
            checks["export"] = export_html(src, r["page"]["id"], folder / "export.html", pen_app, browser, timeout)
        except Exception as exc:  # noqa: BLE001 - one document's failure, not the run's
            checks["export"] = _check("fail", f"{type(exc).__name__}: {exc}")
        if checks["export"]["status"] == "pass":
            variants["export"] = folder / "export.html"
    at[0] = "render-layout"
    checks["render-layout"], boxes = laid_out(ld.doc, r["page"]["id"], browser, timeout, base=src.resolve().parent)
    if boxes is not None:
        lay = render(ld.doc, base=src.resolve().parent, page=page, fit="none", boxes=boxes)
        (folder / "render-layout.html").write_text(lay.html, encoding="utf-8")
        variants["render-layout"] = folder / "render-layout.html"
        if lay.report["unresolvedNodes"]:
            checks["render-layout"] = _check("differ", unresolved=lay.report["unresolvedNodes"], **{
                k: v for k, v in checks["render-layout"].items() if k != "status"})

    if pen_export is not None and pen_export.is_file():
        reference, ref_path = "pen", pen_export
        rep["reference"] = {"kind": "Pen's export", "path": str(pen_export)}
    elif "export" in variants:
        reference, ref_path = "export", variants["export"]
        rep["reference"] = {"kind": "penx's Export (no Pen export given)",
                            **({"missing": str(pen_export)} if pen_export is not None else {})}
    else:
        rep["reference"] = None
        why = "no reference: no Pen export and penx's Export did not run"
        for name in ("html", "layout", "pixels"):
            checks[name] = _check("skipped", why)
        return
    candidates = {k: v for k, v in variants.items() if k != reference}
    ref_text = ref_path.read_text(encoding="utf-8")

    exports = ("pen", "export")  # both keep the document's own relative URLs; render writes absolute ones

    def base(name: str, path: Path) -> str:
        return (src.resolve().parent if name in exports else path.resolve().parent).as_uri() + "/"

    at[0] = "html"
    checks["html"] = {k: html_check(ref_text, v.read_text(encoding="utf-8"), base(reference, ref_path), base(k, v))
                      for k, v in candidates.items()}
    if importlib.util.find_spec("playwright") is None:
        checks["layout"] = checks["pixels"] = _check("skipped", "Playwright is not installed")
        return
    from .render.png import ShotError  # noqa: PLC0415

    at[0] = "layout+pixels"
    try:
        measured = {k: against(v, src.parent, folder / "shots" / f"{k}-measured.html") if k in exports else v
                    for k, v in {reference: ref_path, **candidates}.items()}
        m = measure(measured, folder / "shots", browser)
    except ShotError as exc:
        checks["layout"] = checks["pixels"] = _check("skipped", f"no browser: {exc}")
        return
    except Exception as exc:  # noqa: BLE001 - a browser failure is this document's failure, not the run's
        checks["layout"] = checks["pixels"] = _check("fail", f"{type(exc).__name__}: {exc}")
        return
    rep["browser"] = m[reference]["browser"]
    rep["blocked"] = {k: v["blocked"] for k, v in m.items() if v["blocked"]}
    checks["layout"] = {k: layout_check(m[reference], m[k]) for k in candidates}
    if importlib.util.find_spec("PIL") is None:
        checks["pixels"] = _check("skipped", "Pillow is not installed")
    else:
        checks["pixels"] = {k: pixels_check(m[reference], m[k], folder, f"{k}-vs-{reference}") for k in candidates}
    return


CLOUD_ONLY_MCP_TOOLS = frozenset(("comments", "spawn_agents"))


def _mcp_sections(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip().startswith("#")]


def mcp_check(pen_mcp: Path | None, *, pen_app: str | None = None, sample_doc: Path | None = None) -> dict:
    """Compare penx's MCP responses against recorded Pen 2.0.0 live MCP JSONs (roadmap M0)."""
    if pen_mcp is None:
        return {}
    if not pen_mcp.is_dir():
        return {"reference": _check("skipped", f"MCP baseline folder not found: {pen_mcp}")}
    from . import serve  # noqa: PLC0415
    from .tools.app import App  # noqa: PLC0415

    results: dict[str, dict] = {}
    app = App(sample_doc, pen_app=pen_app, enable_browser=True)
    app_int = App(sample_doc, pen_app=pen_app, enable_start_task=True, enable_open_canvas=True, enable_browser=True)
    try:
        # 1. initialize
        init_file = pen_mcp / "default-initialize.json"
        if init_file.is_file():
            ref_init = json.loads(init_file.read_text(encoding="utf-8")).get("result", {})
            proto = ref_init.get("protocolVersion", "2025-03-26")
            got = serve.handle(app, {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                     "params": {"protocolVersion": proto}})["result"]
            proto_ok = got.get("protocolVersion") == proto
            tools_cap_ok = "tools" in (got.get("capabilities") or {})
            results["initialize"] = _check(
                "pass" if (proto_ok and tools_cap_ok) else "differ",
                protocolVersion=got.get("protocolVersion"),
                referenceProtocol=proto,
                hasToolsCapability=tools_cap_ok,
            )
        else:
            results["initialize"] = _check("skipped", f"missing {init_file.name}")

        # 2. tools/list (default + integrated)
        for label, fname, target_app in (
            ("tools-list", "default-tools-list.json", app),
            ("tools-list-integrated", "integrated-tools-list.json", app_int),
        ):
            tfile = pen_mcp / fname
            if not tfile.is_file():
                results[label] = _check("skipped", f"missing {fname}")
                continue
            ref_tools = {t["name"]: t for t in json.loads(tfile.read_text(encoding="utf-8")).get("result", {}).get("tools", [])}
            got_tools = {t["name"]: t for t in target_app.tools()}
            excluded = sorted(n for n in ref_tools if n in CLOUD_ONLY_MCP_TOOLS and n not in got_tools)
            missing = sorted(n for n in ref_tools if n not in got_tools and n not in CLOUD_ONLY_MCP_TOOLS)
            extra = sorted(n for n in got_tools if n not in ref_tools)
            schema_diffs = []
            for name in sorted(set(ref_tools) & set(got_tools)):
                if ref_tools[name].get("inputSchema") != got_tools[name].get("inputSchema"):
                    schema_diffs.append(name)
            ok = not missing and not schema_diffs
            results[label] = _check(
                "pass" if ok else "differ",
                matched=len(set(ref_tools) & set(got_tools)),
                excludedCloudOnly=excluded,
                missing=missing,
                extra=extra,
                schemaDiffs=schema_diffs,
            )

        # 3. get_app_state
        state_file = pen_mcp / "default-get_app_state.json"
        if state_file.is_file():
            ref_text = json.loads(state_file.read_text(encoding="utf-8")).get("result", {}).get("content", [{}])[0].get("text", "")
            got_res = app.call("get_app_state", {})
            ref_sec, got_sec = _mcp_sections(ref_text), _mcp_sections(got_res.text)
            ok = (not got_res.is_error) and ref_sec == got_sec
            results["get_app_state"] = _check(
                "pass" if ok else "differ",
                referenceSections=ref_sec,
                candidateSections=got_sec,
            )
        else:
            results["get_app_state"] = _check("skipped", f"missing {state_file.name}")

        # 4. read_skill
        skill_file = pen_mcp / "integrated-read_skill.json"
        if skill_file.is_file():
            ref_text = json.loads(skill_file.read_text(encoding="utf-8")).get("result", {}).get("content", [{}])[0].get("text", "")
            got_res = app_int.call("read_skill", {})
            if got_res.is_error:
                results["read_skill"] = _check("skipped", got_res.text[:200])
            else:
                norm_ref = ref_text.replace("\r\n", "\n").strip()
                norm_got = got_res.text.replace("\r\n", "\n").strip()
                exact = norm_ref == norm_got
                sections_match = bool(_mcp_sections(norm_got))
                results["read_skill"] = _check(
                    "pass" if (exact or sections_match) else "differ",
                    exactMatch=exact,
                    referenceChars=len(norm_ref),
                    candidateChars=len(norm_got),
                )
        else:
            results["read_skill"] = _check("skipped", f"missing {skill_file.name}")

        # 5. start_task
        task_file = pen_mcp / "integrated-start_task.json"
        if task_file.is_file():
            ref_text = json.loads(task_file.read_text(encoding="utf-8")).get("result", {}).get("content", [{}])[0].get("text", "")
            got_res = app_int.call("start_task", {"type": "chat", "skills": ["pen-schema.md"]})
            if got_res.is_error:
                results["start_task"] = _check("skipped", got_res.text[:200])
            else:
                has_wrapper = "<path>pen-schema.md</path>" in got_res.text and "<content>" in got_res.text
                norm_ref = ref_text.replace("\r\n", "\n").strip()
                norm_got = got_res.text.replace("\r\n", "\n").strip()
                results["start_task"] = _check(
                    "pass" if has_wrapper else "differ",
                    exactMatch=norm_ref == norm_got,
                    hasWrapper=has_wrapper,
                    candidateChars=len(norm_got),
                )
        else:
            results["start_task"] = _check("skipped", f"missing {task_file.name}")
    finally:
        app.close()
        app_int.close()
    return results


def statuses(rep: dict):
    for name, c in rep["checks"].items():
        if "status" in c:
            yield name, c
        else:
            for k, sub in c.items():
                yield f"{name}:{k}", sub


def run(files: list[Path], out: Path, *, page=None, pen_exports: Path | None = None, pen_app=None, browser=None,
        timeout: float = 120.0, argv: list[str] | None = None, pen_mcp: Path | None = None) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    report = {"environment": environment(argv, pen_app), "tolerances": {
        "layoutPx": LAYOUT_TOLERANCE, "pixelChannel": PIXEL_THRESHOLD},
        "featureMatrix": matrix.summary(), "documents": []}
    used: set[str] = set()
    for src in files:
        name = src.stem
        n = 2
        while name.lower() in used:
            name, n = f"{src.stem}-{n}", n + 1
        used.add(name.lower())
        pen = pen_exports / src.stem / "page.html" if pen_exports else None
        report["documents"].append(document_report(src, out / name, page=page, pen_export=pen, pen_app=pen_app,
                                                   browser=browser, timeout=timeout))
    if pen_mcp is not None:
        sample = files[0] if files else None
        report["mcp"] = mcp_check(pen_mcp, pen_app=pen_app, sample_doc=sample)
    counts = {"pass": 0, "differ": 0, "fail": 0, "skipped": 0}
    for d in report["documents"]:
        for _, c in statuses(d):
            counts[c["status"]] += 1
    for c in (report.get("mcp") or {}).values():
        counts[c["status"]] += 1
    report["summary"] = counts
    (out / "feature-matrix.md").write_text(matrix.markdown(), encoding="utf-8")
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (out / "report.md").write_text(markdown(report), encoding="utf-8")
    return report


def _detail(name: str, c: dict) -> str:
    if c.get("reason"):
        return c["reason"]
    if name == "validate":
        return f"error {c['error']}, warning {c['warning']}"
    if name == "render":
        return (f"elements {c['elements']}, unresolved {c['unresolved']}, dropped {c['dropped']}, "
                f"approximated {c['approximated']}")
    if name == "render-layout":
        return f"layout boxes {c.get('layoutBoxes')}, unresolved {c.get('unresolved', 0)}"
    if name.startswith("html:"):
        return (f"structure {c['structure']:.2%}, text {c['text']:.2%}, CSS {c['style']:.2%} "
                f"of {c['declarations']}, markup {c['markup']:.2%} of {c['markupCompared']}")
    if name.startswith("layout:"):
        return (f"{c['within05']}/{c['matched']} within {LAYOUT_TOLERANCE}px, max {c['maxDeviation']}px, "
                f"missing {c['referenceOnly']}, extra {c['candidateOnly']}")
    if name.startswith("pixels:"):
        missing = sum(1 for r in c["roots"] if r.get("missing"))
        extra = sum(1 for r in c["roots"] if r.get("extra"))
        return (f"{c['ratio']:.3%} of pixels differ ({c['differing']})"
                + (f", missing {missing} top-level node(s)" if missing else "")
                + (f", extra {extra} top-level node(s)" if extra else ""))
    if name.startswith("mcp:tools-list"):
        return (f"matched {c['matched']}, excluded cloud-only {len(c['excludedCloudOnly'])}, "
                f"missing {len(c['missing'])}, schema diffs {len(c['schemaDiffs'])}")
    if name == "mcp:initialize":
        return f"protocol {c.get('protocolVersion')} (ref {c.get('referenceProtocol')})"
    if name == "mcp:get_app_state":
        return f"{len(c.get('candidateSections') or [])} sections"
    if name in ("mcp:read_skill", "mcp:start_task"):
        return f"exact={c.get('exactMatch')}, chars={c.get('candidateChars')}"
    return ""


def markdown(report: dict) -> str:
    env = report["environment"]
    s = report["summary"]
    fm = report.get("featureMatrix", {}).get("counts", {})
    lines = ["# PenX compatibility report", "",
             f"{env['time']} · Python {env['python']} · {env['platform']} · Playwright {env['playwright']} · "
             f"Pillow {env['pillow']}", "", f"Pen app: {env['penApp']}", "",
             f"pass {s['pass']} · differ {s['differ']} · fail {s['fail']} · skipped {s['skipped']}"]
    if fm:
        lines += ["", f"Feature matrix: supported {fm.get('supported', 0)} · approximate {fm.get('approximate', 0)} · "
                  f"unsupported {fm.get('unsupported', 0)} · unverified {fm.get('unverified', 0)} "
                  "([feature-matrix.md](feature-matrix.md))"]
    lines.append("")
    for d in report["documents"]:
        ref = d.get("reference")
        lines += [f"## {Path(d['file']).name}", "",
                  f"Reference: {ref['kind'] if ref else 'none'}" + (f" · browser {d['browser']}" if d.get("browser")
                                                                     else ""), "",
                  "| check | status | detail |", "| --- | --- | --- |"]
        for name, c in statuses(d):
            lines.append(f"| {name} | {c['status']} | {_detail(name, c).replace('|', '/')} |")
        for k, urls in (d.get("blocked") or {}).items():
            lines.append(f"\nBlocked in {k}: {', '.join(urls[:5])}" + (" ..." if len(urls) > 5 else ""))
        lines.append("")
    if report.get("mcp"):
        lines += ["## MCP comparison", "", "| check | status | detail |", "| --- | --- | --- |"]
        for name, c in report["mcp"].items():
            lines.append(f"| mcp:{name} | {c['status']} | {_detail(f'mcp:{name}', c).replace('|', '/')} |")
        lines.append("")
    return "\n".join(lines)
