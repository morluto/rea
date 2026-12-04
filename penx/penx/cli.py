"""penx command line.

Exit codes: 0 ok, 1 findings or refused, 2 input or output error.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

from . import __version__, check, patch, schema
from .jsval import UNDEF, get, keys, to_plain
from .model import walk
from .penio import Issue, Loaded, PenLoadError, is_pen_format, load, parse_bytes, serialize, write_document
from .tools import store

EXIT_OK, EXIT_FINDINGS, EXIT_LOAD = 0, 1, 2
MESSAGE_WIDTH = 200


def _short(text: str, width: int = MESSAGE_WIDTH) -> str:
    return text if len(text) <= width else text[: width - 3] + "..."


def _emit_json(obj) -> None:
    text = json.dumps(obj, ensure_ascii=False, indent=2) + "\n"
    if not sys.stdout.isatty() and hasattr(sys.stdout, "buffer"):
        sys.stdout.buffer.write(text.encode("utf-8", errors="backslashreplace"))
    else:
        sys.stdout.write(text)


def _open(path: str, use_backup: bool) -> tuple[Loaded, list[Issue]]:
    """Load like Pen: when Pen keeps a newer recovery backup for the file, Pen opens that instead.
    penx reports it and checks the backup only with --use-backup."""
    p = Path(path)
    recovery = store.pending_recovery(p) if p.is_file() else None
    if recovery is None:
        return load(p), []
    if use_backup:
        return parse_bytes(recovery.content, p), [Issue(
            "pen.backup-used", "info", "", f"checked Pen's recovery backup {recovery.backup}, which Pen opens "
            "instead of the file", "pen")]
    return load(p), [Issue(
        "pen.backup-newer", "warning", "", f"Pen has a newer recovery backup ({recovery.backup}) and opens it "
        "instead of this file; pass --use-backup to check that content", "pen")]


def _load_error(path: str, exc: PenLoadError, as_json: bool) -> dict | None:
    if as_json:
        return {"file": path, "loaded": False, "issues": [exc.issue.as_dict()]}
    sys.stderr.write(f"{path}: {exc.issue.code}: {exc.issue.message}\n")
    return None


def _version_line(ld: Loaded) -> str:
    v = get(ld.doc, "version")
    if ld.migrated_through:
        return f"{v} (file says {ld.source_version}; migrated in memory)"
    return str(v)


def cmd_validate(a) -> int:
    worst = EXIT_OK
    reports = []
    for path in a.files:
        try:
            ld, notes = _open(path, a.use_backup)
        except PenLoadError as exc:
            worst = max(worst, EXIT_LOAD)
            report = _load_error(path, exc, a.json)
            if report is not None:
                reports.append(report)
            continue
        issues, _ = check.run(ld, a.max_coord)
        issues = notes + issues
        shown = [i for i in issues if a.verbose or i.severity != "info"]
        summary = check.summarize(issues)
        failing = summary["counts"]["error"] or (a.strict and summary["counts"]["warning"])
        worst = max(worst, EXIT_FINDINGS if failing else EXIT_OK)
        if a.json:
            reports.append({"file": path, "loaded": True, "version": get(ld.doc, "version"),
                            "sourceVersion": ld.source_version, "migratedThrough": ld.migrated_through,
                            "issues": [i.as_dict() for i in shown], "summary": summary})
            continue
        print(f"{path}: version {_version_line(ld)}")
        for i in shown:
            print(f"  {i.severity:<7} {i.code:<28} {i.path or '-'}  {_short(i.message)}")
        c = summary["counts"]
        print(f"  {c['error']} error(s), {c['warning']} warning(s), {c['info']} info")
    if a.json:
        _emit_json(reports[0] if len(reports) == 1 and len(a.files) == 1 else reports)
    return worst


def _describe(n: dict) -> str:
    kind = get(n, "type")
    parts = [str(kind), repr(get(n, "id")) if isinstance(get(n, "id"), str) else "(no id)"]
    name = get(n, "name")
    if isinstance(name, str):
        parts.append(f'"{name}"')
    if kind == "ref":
        parts.append(f"-> {get(n, 'ref')!r}")
    if kind == "text" and isinstance(get(n, "content"), str):
        parts.append(_short(repr(get(n, "content")), 40))
    geo = [f"{k}={get(n, k)}" for k in ("x", "y", "width", "height") if get(n, k) not in (UNDEF, None)]
    if geo:
        parts.append(" ".join(geo))
    if get(n, "reusable") not in (UNDEF, None, False):
        parts.append("[reusable]")
    return " ".join(parts)


def _summary(ld: Loaded, notes: list[Issue], max_coord: float) -> dict:
    doc = ld.doc
    visits = list(walk(doc))
    nodes = [v for v in visits if get(v.node, "type") != "page"]
    pages = [v for v in visits if get(v.node, "type") == "page" and v.depth == 0]
    variables = get(doc, "variables")
    var_types = Counter(get(variables[k], "type") for k in keys(variables)) if isinstance(variables, dict) else {}
    themes = get(doc, "themes")
    imports = get(doc, "imports")
    reusable = [v for v in nodes if get(v.node, "reusable") not in (None, False) and isinstance(
        get(v.node, "reusable"), (bool, dict))]
    refs = [v for v in nodes if get(v.node, "type") == "ref"]
    issues, _ = check.run(ld, max_coord)
    return _omitted_as_null({
        "file": str(ld.path) if ld.path else None,
        "bytes": len(ld.raw),
        "encoding": {"bom": ld.bom, "newline": {"\r\n": "CRLF", "\n": "LF"}[ld.newline], "indent": ld.indent,
                     "finalNewline": ld.final_newline, "penFormat": is_pen_format(ld)},
        "version": get(doc, "version"),
        "sourceVersion": ld.source_version,
        "migratedThrough": ld.migrated_through,
        "pages": [{"id": get(p.node, "id"), "name": get(p.node, "name"), "path": p.path,
                   "children": len(get(p.node, "children")) if isinstance(get(p.node, "children"), list) else 0}
                  for p in pages],
        "nodes": len(nodes),
        "maxDepth": max((v.depth for v in nodes), default=0),
        "nodeTypes": dict(Counter(str(get(v.node, "type")) for v in nodes).most_common()),
        "variables": {"count": sum(var_types.values()), "byType": dict(var_types)},
        "themes": {k: themes[k] for k in keys(themes)} if isinstance(themes, dict) else {},
        "imports": {k: imports[k] for k in keys(imports)} if isinstance(imports, dict) else {},
        "reusable": [{"id": get(v.node, "id"), "type": get(v.node, "type"), "name": get(v.node, "name"),
                      "path": v.path} for v in reusable],
        "refs": {"count": len(refs), "targets": len({get(v.node, "ref") for v in refs})},
        "fileToken": isinstance(get(doc, "fileToken"), str),
        "penState": [n.as_dict() for n in notes],
        "issues": check.summarize(notes + issues),
    })


def _omitted_as_null(v):
    """An omitted optional field (an unnamed page or component, no version) shows as null."""
    if v is UNDEF:
        return None
    if isinstance(v, dict):
        return {k: _omitted_as_null(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_omitted_as_null(x) for x in v]
    return v


def _print_summary(s: dict) -> None:
    enc = s["encoding"]
    indent = repr(enc["indent"]) if enc["indent"] is not None else "none"
    print(f"file: {s['file']} ({s['bytes']} bytes, {enc['newline']}, indent {indent}, BOM {'yes' if enc['bom'] else 'no'}"
          f", {'Pen format' if enc['penFormat'] else 'not byte-identical to a Pen save'})")
    mig = f" (file says {s['sourceVersion']}; migrated in memory)" if s["migratedThrough"] else ""
    print(f"version: {s['version']}{mig}")
    for n in s["penState"]:
        print(f"note: {n['message']}")
    print(f"pages: {len(s['pages'])}")
    for p in s["pages"]:
        print(f"  {p['id']!r} {p['name']!r}: {p['children']} top-level node(s)")
    types = ", ".join(f"{k} {v}" for k, v in s["nodeTypes"].items()) or "-"
    print(f"nodes: {s['nodes']} (max depth {s['maxDepth']}): {types}")
    vt = ", ".join(f"{k} {v}" for k, v in s["variables"]["byType"].items())
    print(f"variables: {s['variables']['count']}" + (f" ({vt})" if vt else ""))
    print("themes: " + (", ".join(f"{k}={v}" for k, v in s["themes"].items()) or "none"))
    print("imports: " + (", ".join(f"{k}={v}" for k, v in s["imports"].items()) or "none"))
    print(f"reusable: {len(s['reusable'])}")
    for r in s["reusable"][:50]:
        print(f"  {r['type']:<9} {r['id']!r} {r['name']!r}")
    if len(s["reusable"]) > 50:
        print(f"  ... {len(s['reusable']) - 50} more (use --json)")
    print(f"refs: {s['refs']['count']} ({s['refs']['targets']} distinct targets)")
    c = s["issues"]["counts"]
    print(f"issues: {c['error']} error(s), {c['warning']} warning(s), {c['info']} info (details: penx validate)")


def cmd_inspect(a) -> int:
    try:
        ld, notes = _open(a.file, a.use_backup)
    except PenLoadError as exc:
        report = _load_error(a.file, exc, a.json)
        if report is not None:
            _emit_json(report)
        return EXIT_LOAD
    if a.node is not None:
        hits = [v for v in walk(ld.doc) if get(v.node, "id") == a.node]
        if not hits:
            sys.stderr.write(f"{a.file}: no node with id {a.node!r}\n")
            return EXIT_FINDINGS
        out = [{"path": v.path, "pointer": v.pointer, "depth": v.depth,
                "via": v.via, "node": to_plain(v.node)} for v in hits]
        if a.json:
            _emit_json(out[0] if len(out) == 1 else out)
        else:
            for h in out:
                print(f"{h['path']} (depth {h['depth']})")
                print(json.dumps(h["node"], ensure_ascii=False, indent=2))
        return EXIT_OK
    if a.tree:
        rows = [v for v in walk(ld.doc) if a.depth is None or v.depth <= a.depth]
        if a.json:
            _emit_json([{"path": v.path, "depth": v.depth, "via": v.via, "type": get(v.node, "type"),
                         "id": get(v.node, "id") if isinstance(get(v.node, "id"), str) else None,
                         "name": get(v.node, "name") if isinstance(get(v.node, "name"), str) else None}
                        for v in rows])
        else:
            for v in rows:
                mark = "" if v.via in ("page", "child") else f" <{v.via}>"
                print("  " * v.depth + _describe(v.node) + mark)
        return EXIT_OK
    s = _summary(ld, notes, a.max_coord)
    if a.json:
        _emit_json(s)
    else:
        _print_summary(s)
    return EXIT_OK


def cmd_diff(a) -> int:
    docs = []
    for path in (a.old, a.new):
        try:
            docs.append(load(path).doc)
        except PenLoadError as exc:
            sys.stderr.write(f"{path}: {exc.issue.code}: {exc.issue.message}\n")
            return EXIT_LOAD
    ops = patch.diff(docs[0], docs[1])
    _emit_json(ops)
    return EXIT_OK if not ops else EXIT_FINDINGS


def _read_patch(source: str):
    if source != "-":
        text = Path(source).read_text(encoding="utf-8-sig")
    elif not sys.stdin.isatty() and hasattr(sys.stdin, "buffer"):
        text = sys.stdin.buffer.read().decode("utf-8-sig")
    else:
        text = sys.stdin.read().removeprefix("\ufeff")
    return patch.validate_ops(json.loads(text))


def cmd_apply(a) -> int:
    try:
        ld = load(a.file)
    except PenLoadError as exc:
        sys.stderr.write(f"{a.file}: {exc.issue.code}: {exc.issue.message}\n")
        return EXIT_LOAD
    try:
        ops = _read_patch(a.patch)
        result = patch.apply(ld.doc, ops)
    except (OSError, ValueError) as exc:  # json.JSONDecodeError and PatchError are ValueErrors
        sys.stderr.write(f"{a.patch}: {exc}\n")
        return EXIT_LOAD
    target = Path(a.output) if a.output else Path(a.file)
    report = {"file": a.file, "target": str(target), "operations": len(ops), "changed": False, "written": False,
              "backup": None, "newErrors": []}
    if patch.same(result, ld.doc):
        # Nothing to do: the file stays byte for byte as it was (an in-memory migration is not a change).
        report["message"] = "no changes; nothing written"
        return _apply_report(a, report, EXIT_OK)
    report["changed"] = True
    data = serialize(result)
    before = {(i.code, i.path, i.message) for i in check.run(ld, a.max_coord)[0] if i.severity == "error"}
    after_issues, _ = check.run(parse_bytes(data, target), a.max_coord)
    new_errors = [i for i in after_issues if i.severity == "error" and (i.code, i.path, i.message) not in before]
    report["newErrors"] = [i.as_dict() for i in new_errors]
    if new_errors and not a.force:
        report["message"] = f"refused: the patch adds {len(new_errors)} error(s); nothing written (--force overrides)"
        return _apply_report(a, report, EXIT_FINDINGS)
    if a.dry_run:
        report["message"] = f"would write {len(data)} bytes"
        return _apply_report(a, report, EXIT_OK)
    backup = write_document(target, data)
    report.update(written=True, backup=str(backup) if backup else None,
                  message=f"wrote {len(data)} bytes" + (f"; previous file kept as {backup}" if backup else ""))
    return _apply_report(a, report, EXIT_OK)


def _apply_report(a, report: dict, code: int) -> int:
    if a.json:
        _emit_json(report)
    else:
        print(f"{report['target']}: {report['message']}")
        for e in report["newErrors"]:
            print(f"  error   {e['code']:<28} {e['path'] or '-'}  {_short(e['message'])}")
    return code


def _render(a, src: str):
    """Render FILE to HTML; returns the Result or an exit code.

    M2 default: uses PenX's shared pure-Python layout engine (fast, no Playwright required, supports --font-dir).
    Pass --no-layout / --stored-geometry to draw raw stored coordinates instead.
    """
    from .render import RenderError, render  # noqa: PLC0415 - keep validate/inspect start-up light

    try:
        ld, notes = _open(src, a.use_backup)
    except PenLoadError as exc:
        _load_error(src, exc, False)
        return EXIT_LOAD
    for n in notes:
        sys.stderr.write(f"{src}: {n.code}: {n.message}\n")
    font_dir = Path(a.font_dir) if a.font_dir else None
    if font_dir is not None and not font_dir.is_dir():
        sys.stderr.write(f"--font-dir {a.font_dir}: not a directory\n")
        return EXIT_LOAD
    base = Path(src).resolve().parent
    use_layout = not getattr(a, "no_layout", False)
    try:
        if not use_layout:
            res = render(ld.doc, base=base, page=a.page, node=a.node, fit=a.fit, font_dir=font_dir)
            res.report["layout"] = "stored geometry"
            return res
        res = render(ld.doc, base=base, page=a.page, node=a.node, fit=a.fit, font_dir=font_dir, use_layout=True)
        res.report["layout"] = "layout pass"
        return res
    except RenderError as exc:
        sys.stderr.write(f"{src}: {exc}\n")
        return EXIT_LOAD


def _render_summary(src: str, out: Path, r: dict) -> None:
    pg = r["page"]
    what = f"node {r['node']}" if r["node"] else f"page {pg['index']} {pg['name']!r} of {pg['count']}"
    print(f"{src}: {what} -> {out}")
    print(f"  elements {r['elements']}, unresolved nodes {r['unresolvedNodes']}, dropped {len(r['dropped'])}, "
          f"warnings {len(r['warnings'])}, layout from {r['layout']}")
    for u in r["unresolved"][:20]:
        print(f"  unresolved {u['id'] or '-'} ({u['type']}) {u['pointer']}: {_short(u['reason'])}")
    if len(r["unresolved"]) > 20:
        print(f"  ... {len(r['unresolved']) - 20} more (use --json)")
    for reason, count in Counter(x["reason"] for x in r["dropped"]).items():
        print(f"  dropped {count}x: {reason}")
    for x in r["approximations"]:
        print(f"  approximated {x['count']}x: {x['reason']}")
    missing = [f for f, v in r["fonts"].items() if v is None]
    if missing:
        print(f"  fonts not embedded (the browser falls back unless installed): {', '.join(missing)}")
    if r["images"]:
        print(f"  images referenced: {len(r['images'])}")


def cmd_render(a) -> int:
    res = _render(a, a.file)
    if isinstance(res, int):
        return res
    out = Path(a.output) if a.output else Path(a.file).with_suffix(".html")
    out.write_text(res.html, encoding="utf-8")
    if a.json:
        _emit_json({"file": a.file, "output": str(out), **res.report})
    else:
        _render_summary(a.file, out, res.report)
    return EXIT_FINDINGS if res.report["unresolvedNodes"] else EXIT_OK


def cmd_shot(a) -> int:
    from .render.png import WIDTHS, ShotError, shoot  # noqa: PLC0415

    try:
        widths = tuple(int(x) for x in a.widths.split(",")) if a.widths else WIDTHS
    except ValueError:
        sys.stderr.write(f"--widths {a.widths!r}: expected comma-separated integers\n")
        return EXIT_LOAD
    src = Path(a.file)
    out_dir = Path(a.output) if a.output else src.resolve().parent
    report: dict = {"file": a.file}
    if src.suffix.lower() in (".html", ".htm"):
        html_path = src
    else:
        res = _render(a, a.file)
        if isinstance(res, int):
            return res
        out_dir.mkdir(parents=True, exist_ok=True)
        html_path = out_dir / (src.stem + (f"-{a.node}" if a.node else "") + ".html")
        html_path.write_text(res.html, encoding="utf-8")
        report["render"] = {"output": str(html_path), "elements": res.report["elements"],
                            "unresolvedNodes": res.report["unresolvedNodes"], "layout": res.report["layout"]}
    try:
        run = shoot(html_path, out_dir, widths, height=a.height, full_page=not a.viewport_only,
                    browser=a.browser, stem=html_path.stem)
    except ShotError as exc:
        sys.stderr.write(f"shot: {exc}\n")
        return EXIT_LOAD
    report.update(browser=run.browser, blocked=run.blocked, consoleErrors=run.console_errors,
                  shots=[{"width": s.width, "path": s.path, "scrollWidth": s.scroll_width,
                          "clientWidth": s.client_width, "horizontalScroll": s.horizontal_scroll,
                          "scale": s.scale, "height": s.page_height} for s in run.shots])
    if a.json:
        _emit_json(report)
    else:
        if "render" in report:
            print(f"{a.file}: rendered {report['render']['output']} "
                  f"(unresolved nodes {report['render']['unresolvedNodes']})")
        print(f"  browser {run.browser}")
        for s in run.shots:
            flag = "HORIZONTAL SCROLL" if s.horizontal_scroll else "no horizontal scroll"
            print(f"  {s.width:>5}px  {flag} (scrollWidth {s.scroll_width}, scale {s.scale:g})  {s.path}")
        if run.blocked:
            print(f"  blocked {len(run.blocked)} non-local request(s): {', '.join(run.blocked[:5])}")
    return EXIT_FINDINGS if any(s.horizontal_scroll for s in run.shots) else EXIT_OK


def _export_unavailable(a) -> str | None:
    """Why penx's standalone pure-Python HTML Export cannot run here, or None."""
    if a.use_backup:
        return "--use-backup draws Pen's recovery backup; Export reads the file itself"
    if a.font_dir:
        return "--font-dir reaches render only; Export lays text out with the fonts the document names"
    return None


def _exported(a, src: str, unclosed: list[str]):
    """FILE's page (or --node) through penx's standalone Export(..., 'html-css', {includeLayerIds: true}).
    Pure Python (shared layout + codegen): requires neither Pen app nor Playwright."""
    import tempfile  # noqa: PLC0415

    from .export import Exporter, ExportError  # noqa: PLC0415
    from .render import RenderError, _pick_page  # noqa: PLC0415
    from .render import html as H  # noqa: PLC0415
    from .render.tree import expand  # noqa: PLC0415

    try:
        ld, notes = _open(src, False)
    except PenLoadError as exc:
        _load_error(src, exc, False)
        return EXIT_LOAD
    for n in notes:
        sys.stderr.write(f"{src}: {n.code}: {n.message}\n")
    target = a.node
    if target is None:
        exp = expand(ld.doc, base=Path(src).resolve().parent)
        variables = H.Variables(ld.doc, base=Path(src).resolve().parent)
        try:
            target = _pick_page([H.build(p, None, variables.default_theme, variables) for p in exp.pages],
                                a.page).r.id
        except RenderError as exc:
            sys.stderr.write(f"{src}: {exc}\n")
            return EXIT_LOAD
    with tempfile.TemporaryDirectory(prefix="penx-compare-") as tmp:
        out = Path(tmp) / "export.html"
        try:
            exporter = Exporter(ld.doc, Path(src).resolve(), Path(tmp))
            exporter.run([{"id": target, "path": target}], "html-css", str(out), {"includeLayerIds": True})
        except (ExportError, OSError) as exc:
            sys.stderr.write(f"{src}: penx's Export failed: {_short(str(exc), 1000)}\n")
            return EXIT_LOAD
        return out.read_text(encoding="utf-8")


def cmd_compare(a) -> int:
    from .compare import compare, markdown  # noqa: PLC0415

    try:
        reference = Path(a.pen_export).read_text(encoding="utf-8")
    except OSError as exc:
        sys.stderr.write(f"{a.pen_export}: {exc}\n")
        return EXIT_LOAD
    via = None  # how penx produced the candidate: "export" (with the layout pass) or "render"
    unclosed: list[str] = []  # browser pieces Export could not close
    if Path(a.candidate).suffix.lower() in (".html", ".htm"):
        try:
            candidate = Path(a.candidate).read_text(encoding="utf-8")
        except OSError as exc:
            sys.stderr.write(f"{a.candidate}: {exc}\n")
            return EXIT_LOAD
    else:
        why = _export_unavailable(a) if a.via != "render" else None
        if a.via == "export" and why:
            sys.stderr.write(f"{a.candidate}: penx's Export cannot run: {why}\n")
            return EXIT_LOAD
        via = "render" if a.via == "render" or why else "export"
        if why:
            sys.stderr.write(f"{a.candidate}: compared through render, without the layout pass ({why})\n")
        if via == "export":
            try:
                candidate = _exported(a, a.candidate, unclosed)
            except _ExportUnavailable as exc:
                if a.via == "export":
                    sys.stderr.write(f"{a.candidate}: penx's Export cannot run: {exc}\n")
                    return _unclosed_exit(unclosed, EXIT_LOAD)
                sys.stderr.write(f"{a.candidate}: compared through render, without the layout pass ({exc})\n")
                via = "render"
            else:
                if isinstance(candidate, int):
                    return _unclosed_exit(unclosed, candidate)
        if via == "render":
            res = _render(a, a.candidate)
            if isinstance(res, int):
                return res
            candidate = res.html
    r = {"pen": a.pen_export, "penx": a.candidate, **({"via": via} if via else {}), **compare(reference, candidate)}
    if a.markdown:
        Path(a.markdown).write_text(markdown(r, a.title or f"{Path(a.candidate).name} vs Pen export"),
                                    encoding="utf-8")
    if a.json:
        _emit_json(r)
    else:
        e = r["elements"]
        how = {"export": "penx Export", "render": "penx render, no layout pass"}.get(via, "penx")
        print(f"{a.pen_export} (Pen) vs {a.candidate} ({how})")
        print(f"  structure {r['structure']:.2%}: matched {e['matched']}, only Pen {e['penOnly']}, "
              f"only penx {e['penxOnly']}")
        print(f"  same tag {r['tags']:.2%}, same text {r['text']['agreement']:.2%}, "
              f"same CSS declarations {r['style']['agreement']:.2%}")
        print(f"  same markup inside elements (SVG paths and other id-less children) {r['markup']['agreement']:.2%} "
              f"of {r['markup']['compared']}")
        for p in r["style"]["properties"][:15]:
            if p["agreement"] < 1:
                print(f"  {p['property']:<24} {p['agreement']:.1%} of {p['total']} (differ {p['differ']}, "
                      f"Pen only {p['penOnly']}, penx only {p['penxOnly']})")
    if a.min_structure is not None and r["structure"] < a.min_structure:
        return _unclosed_exit(unclosed, EXIT_FINDINGS)
    return _unclosed_exit(unclosed, EXIT_OK)


def _unclosed_exit(unclosed: list[str], code: int) -> int:
    """An incomplete cleanup fails the command (exit 2), whatever the comparison found."""
    for reason in unclosed:
        sys.stderr.write(f"penx compare: could not close {reason}\n")
    return EXIT_LOAD if unclosed else code


def cmd_serve(a) -> int:
    from .lifecycle import McpLifecycle  # noqa: PLC0415
    from .serve import serve  # noqa: PLC0415
    from .tools.app import App  # noqa: PLC0415
    from .tools.execute import Runtime  # noqa: PLC0415

    try:
        app = App(a.file, Runtime(a.browser, a.timeout), pen_app=a.pen_app, workspace=a.workspace,
                  enable_start_task=a.enable_start_task, enable_open_canvas=a.enable_open_canvas,
                  disable_save_tool=a.disable_save_tool, enable_browser=a.enable_browser,
                  selection_only=a.selection_only, review_mode=a.review,
                  allow_multi_canvas=a.multi_canvas)
    except PenLoadError as exc:
        _load_error(a.file, exc, False)
        return EXIT_LOAD
    session = app.session
    if session is not None:
        for n in session.load_notes:
            sys.stderr.write(f"{a.file}: {n.code}: {n.message}\n")
        if session.recovery is not None:
            sys.stderr.write(f"{a.file}: Pen has a newer unsaved recovery backup ({session.recovery.backup}); penx "
                             "serves the file itself\n")
    where = session.uri if session is not None else f"no document yet (new ones go to {app.workspace})"
    sys.stderr.write(f"penx serve: {where} (MCP on stdio; tools: {', '.join(app.tool_names())})\n")
    lifecycle = McpLifecycle(doc_path=session.path if session is not None else None)
    if not (a.preview or a.preview_layout):
        return serve(app, lifecycle=lifecycle)
    from .preview import Preview

    preview = Preview(layout=not getattr(a, "no_preview_layout", False), browser=a.browser)
    with preview:
        print(f"PenX preview: {preview.url}", file=sys.stderr, flush=True)
        code = serve(app, preview=preview, lifecycle=lifecycle)
    for reason in preview.unclosed:
        print(f"penx serve: preview could not close {reason}", file=sys.stderr)
    return EXIT_LOAD if preview.unclosed else code


def cmd_view(a) -> int:
    from .preview import Preview

    if not Path(a.file).is_file():
        print(f"penx view: file not found: {a.file}", file=sys.stderr)
        return EXIT_LOAD
    preview = Preview(a.file, a.page, a.node, layout=a.layout, browser=a.browser)
    try:
        with preview:
            print(preview.url, flush=True)
            while preview.thread.is_alive():  # a timed join stays interruptible by Ctrl+C on Windows
                preview.thread.join(0.5)
    except KeyboardInterrupt:
        pass
    except OSError as exc:
        print(f"penx view: {exc}", file=sys.stderr)
        return EXIT_LOAD
    for reason in preview.unclosed:
        print(f"penx view: could not close {reason}", file=sys.stderr)
    return EXIT_LOAD if preview.unclosed else EXIT_OK


def cmd_report(a) -> int:
    from . import report  # noqa: PLC0415

    out = Path(a.output)
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        print(f"penx report: refusing to write into {a.output}: it exists and is not an empty folder", file=sys.stderr)
        return EXIT_FINDINGS
    missing = [f for f in a.files if not Path(f).is_file()]
    if missing:
        print(f"penx report: file not found: {', '.join(missing)}", file=sys.stderr)
        return EXIT_LOAD
    if a.pen_exports and not Path(a.pen_exports).is_dir():
        print(f"penx report: --pen-exports {a.pen_exports}: not a folder", file=sys.stderr)
        return EXIT_LOAD
    if a.pen_mcp and not Path(a.pen_mcp).is_dir():
        print(f"penx report: --pen-mcp {a.pen_mcp}: not a folder", file=sys.stderr)
        return EXIT_LOAD
    try:
        r = report.run([Path(f) for f in a.files], out, page=a.page,
                       pen_exports=Path(a.pen_exports) if a.pen_exports else None, pen_app=a.pen_app,
                       browser=a.browser, timeout=a.timeout, argv=a.argv,
                       pen_mcp=Path(a.pen_mcp) if a.pen_mcp else None)
    except OSError as exc:
        print(f"penx report: {exc}", file=sys.stderr)
        return EXIT_LOAD
    if a.json:
        _emit_json(r)
    else:
        s = r["summary"]
        print(f"{out / 'report.md'}: pass {s['pass']}, differ {s['differ']}, fail {s['fail']}, "
              f"skipped {s['skipped']}")
        for d in r["documents"]:
            for name, c in report.statuses(d):
                if c["status"] != "pass":
                    print(f"  {Path(d['file']).name}  {name}: {c['status']}  {report._detail(name, c)}")
        for name, c in (r.get("mcp") or {}).items():
            if c["status"] != "pass":
                print(f"  mcp:{name}: {c['status']}  {report._detail(f'mcp:{name}', c)}")
    return EXIT_FINDINGS if r["summary"]["fail"] else EXIT_OK


def cmd_repair(a) -> int:
    from . import repair  # noqa: PLC0415

    src = Path(a.file)
    if not src.is_file():
        sys.stderr.write(f"penx repair: file not found: {a.file}\n")
        return EXIT_LOAD
    try:
        res, backup = repair.repair_file(src, output=a.output, dry_run=a.dry_run)
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"penx repair: {exc}\n")
        return EXIT_LOAD
    target = Path(a.output) if a.output else src
    payload = {
        "file": str(src),
        "target": str(target),
        "changed": res.changed,
        "written": (not a.dry_run) and (res.changed or a.output is not None),
        "backup": str(backup) if backup else None,
        "actions": [x.as_dict() for x in res.actions],
        "remainingErrors": res.remaining_issues,
    }
    if a.json:
        _emit_json(payload)
    else:
        print(f"{target}: {len(res.actions)} repair action(s), {len(res.remaining_issues)} remaining error(s)")
        for x in res.actions:
            print(f"  {x.code:<24} {x.path or '-'}  {x.message}")
        if backup:
            print(f"  backup: {backup}")
    return EXIT_FINDINGS if res.remaining_issues else EXIT_OK


def cmd_export(a) -> int:
    from .export import FORMATS, HTML_FORMATS, Exporter, ExportError  # noqa: PLC0415
    from .render import RenderError, _pick_page  # noqa: PLC0415
    from .tools.execute import Runtime  # noqa: PLC0415

    src = Path(a.file)
    try:
        ld, notes = _open(a.file, a.use_backup)
    except PenLoadError as exc:
        report = _load_error(a.file, exc, a.json)
        if report is not None:
            _emit_json(report)
        return EXIT_LOAD
    for n in notes:
        sys.stderr.write(f"{a.file}: {n.code}: {n.message}\n")

    fmt = a.format
    if fmt not in FORMATS:
        sys.stderr.write(f"penx export: unsupported format {fmt!r}\n")
        return EXIT_LOAD

    needs_browser = fmt in ("png", "jpeg", "webp", "pdf")
    runtime = Runtime(a.browser, a.timeout) if needs_browser else None
    out_path = Path(a.output)
    workspace = out_path.parent if fmt in HTML_FORMATS else out_path
    unclosed: list[str] = []
    try:
        exporter = Exporter(ld.doc, src.resolve(), workspace, runtime=runtime)
        targets: list[dict] = []
        if a.nodes:
            for nid in a.nodes:
                targets.append({"id": nid.replace("/", "_"), "path": nid})
        elif a.all_pages:
            for pg in exporter.pages:
                targets.append({"id": pg.r.id, "path": pg.r.id})
        else:
            try:
                pg = _pick_page(exporter.pages, a.page)
            except RenderError as exc:
                sys.stderr.write(f"{a.file}: {exc}\n")
                return EXIT_LOAD
            targets.append({"id": pg.r.id, "path": pg.r.id})
        if not targets:
            sys.stderr.write(f"{a.file}: no pages or nodes to export\n")
            return EXIT_LOAD

        options = {
            "scale": a.scale,
            "quality": a.quality,
            "includeHtmlScaffold": not a.no_scaffold,
            "includeLayerIds": a.layer_ids,
            "includeLayerNames": not a.no_layer_names,
            "packageAssets": a.package_assets,
        }
        # Batch HTML exports across multiple pages/nodes when --all-pages or multiple --node targets given
        if fmt in HTML_FORMATS and a.all_pages and len(targets) > 1:
            all_files: list[str] = []
            all_warnings: list[str] = []
            out_dir = out_path
            out_dir.mkdir(parents=True, exist_ok=True)
            for t in targets:
                res = exporter.run([t], fmt, str(out_dir / f"{t['id']}.html"), options)
                all_files.extend(res.files)
                all_warnings.extend(w for w in res.warnings if w not in all_warnings)
            exported_files, warnings = all_files, all_warnings
        else:
            res = exporter.run(targets, fmt, str(out_path), options)
            exported_files, warnings = res.files, res.warnings
    except (ExportError, OSError) as exc:
        sys.stderr.write(f"penx export: {exc}\n")
        return EXIT_LOAD
    finally:
        if runtime is not None:
            unclosed = runtime.close()
            for reason in unclosed:
                sys.stderr.write(f"penx export: could not close {reason}\n")

    if unclosed:
        return EXIT_LOAD
    payload = {"file": a.file, "format": fmt, "files": exported_files, "warnings": warnings}
    if a.json:
        _emit_json(payload)
    else:
        for f in exported_files:
            print(f"Exported {f}")
        for w in warnings:
            sys.stderr.write(f"warning: {w}\n")
    return EXIT_OK


def cmd_studio(a) -> int:
    from .studio import Studio  # noqa: PLC0415
    from .tools.app import empty_document  # noqa: PLC0415

    paths: list[Path] = []
    for raw in a.files:
        p = Path(raw)
        if not p.exists():
            if a.new:
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(empty_document(), encoding="utf-8")
            else:
                print(f"penx studio: file not found: {raw} (pass --new to create it)", file=sys.stderr)
                return EXIT_LOAD
        paths.append(p)
    studio = Studio(paths)
    try:
        with studio:
            print(studio.url, flush=True)
            while studio.thread.is_alive():
                studio.thread.join(0.5)
    except KeyboardInterrupt:
        pass
    except OSError as exc:
        print(f"penx studio: {exc}", file=sys.stderr)
        return EXIT_LOAD
    return EXIT_OK


def cmd_desktop(a) -> int:
    from . import desktop  # noqa: PLC0415

    try:
        files = desktop.resolve_files(a.files, create=a.new)
    except OSError as exc:
        print(f"penx desktop: {exc}", file=sys.stderr)
        return EXIT_LOAD
    try:
        return desktop.run(files, debug=a.debug)
    except RuntimeError as exc:
        print(f"penx desktop: {exc}", file=sys.stderr)
        return EXIT_LOAD


def cmd_benchmark(a) -> int:
    from . import benchmark  # noqa: PLC0415

    try:
        sizes = tuple(int(x.strip()) for x in a.sizes.split(",") if x.strip())
    except ValueError:
        sys.stderr.write(f"--sizes {a.sizes!r}: expected comma-separated integers\n")
        return EXIT_LOAD
    rep = benchmark.run_benchmarks(sizes)
    if a.output:
        out = Path(a.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        text = (json.dumps(rep, ensure_ascii=False, indent=2) + "\n") if a.json else benchmark.markdown(rep)
        out.write_text(text, encoding="utf-8")
    if a.json:
        _emit_json(rep)
    else:
        sys.stdout.write(benchmark.markdown(rep))
    return EXIT_OK


def cmd_mcp_config(a) -> int:
    from .lifecycle import mcp_client_config  # noqa: PLC0415

    cfg = mcp_client_config(
        a.client, file_path=a.file, workspace=a.workspace,
        enable_browser=a.enable_browser, preview=a.preview, review=a.review,
    )
    _emit_json(cfg)
    return EXIT_OK


def cmd_install_assoc(a) -> int:
    from . import file_assoc  # noqa: PLC0415

    actions = file_assoc.plan_association(a.executable)
    dry_run = a.dry_run
    if not dry_run and not a.yes:
        if not a.json and sys.stdin.isatty():
            print("Planned PenX Windows .pen HKCU file association changes:")
            for act in actions:
                print(f"  HKCU\\{act.key} [{act.value_name or '(Default)'}] = {act.new_value} "
                      f"(was: {act.previous_value!r})")
            try:
                ans = input("Apply these HKCU registry changes? [y/N]: ").strip().lower()
            except EOFError:
                ans = ""
            dry_run = ans not in ("y", "yes")
        else:
            dry_run = True
    res = file_assoc.apply_association(actions, dry_run=dry_run)
    if a.json:
        _emit_json(res)
    else:
        mode = "DRY RUN (pass --yes to apply)" if res["dryRun"] else "APPLIED"
        print(f"PenX Windows .pen file association [{mode}]:")
        for act in res["actions"]:
            print(f"  HKCU\\{act['key']} [{act['value_name'] or '(Default)'}] = {act['new_value']} "
                  f"(was: {act['previous_value']!r})")
        if res.get("backup"):
            print(f"  backup saved: {res['backup']}")
    return EXIT_OK


def cmd_tokens(a) -> int:
    from . import design_system  # noqa: PLC0415

    src = Path(a.file)
    try:
        ld, _ = _open(a.file, a.use_backup)
    except PenLoadError as exc:
        report = _load_error(a.file, exc, a.json)
        if report is not None:
            _emit_json(report)
        return EXIT_LOAD
    out_dir = Path(a.output)
    title = a.title or src.stem
    files = design_system.export_design_system(ld.doc, out_dir, title=title, base=src.resolve().parent, fmt=a.format)
    payload = {"file": a.file, "output": str(out_dir.resolve()), "format": a.format, "files": files}
    if a.json:
        _emit_json(payload)
    else:
        for f in files:
            print(f"Wrote {f}")
    return EXIT_OK


def cmd_sync(a) -> int:
    from . import design_system  # noqa: PLC0415
    from .session import DocumentSession  # noqa: PLC0415

    src = Path(a.file)
    if not src.is_file():
        sys.stderr.write(f"penx sync: file not found: {a.file}\n")
        return EXIT_LOAD
    try:
        sess = DocumentSession.open(src, record_recovery=False)
    except (PenLoadError, OSError) as exc:
        sys.stderr.write(f"penx sync: {exc}\n")
        return EXIT_LOAD
    rep = design_system.sync_imports(sess, apply=not a.dry_run)
    backup = None
    saved = False
    if not a.dry_run and sess.dirty:
        backup = sess.save()
        saved = True
    payload = {
        "file": str(src),
        "dryRun": bool(a.dry_run),
        "saved": saved,
        "backup": str(backup) if backup else None,
        **rep.as_dict(),
    }
    if a.json:
        _emit_json(payload)
    else:
        print(f"{src}: updated components {len(rep.updated_components)}, updated tokens {len(rep.updated_tokens)}, "
              f"preserved overrides {rep.preserved_overrides}, errors {len(rep.errors)}")
        for e in rep.errors:
            print(f"  error: {e}")
    return EXIT_FINDINGS if rep.errors else EXIT_OK


def cmd_lint(a) -> int:
    from . import lint  # noqa: PLC0415

    src = Path(a.file)
    try:
        ld, notes = _open(a.file, a.use_backup)
    except PenLoadError as exc:
        report = _load_error(a.file, exc, a.json)
        if report is not None:
            _emit_json(report)
        return EXIT_LOAD
    findings = lint.lint_document(ld.doc, base=src.resolve().parent, page=a.page, strict=a.strict)
    summary = lint.summarize(findings)
    if a.json:
        _emit_json({
            "file": a.file,
            "findings": [f.as_dict() for f in findings],
            "summary": summary,
        })
    else:
        print(f"{a.file}: {summary['counts']['error']} error(s), {summary['counts']['warning']} warning(s), "
              f"{summary['counts']['info']} info")
        for f in findings:
            print(f"  {f.severity:<7} {f.code:<26} {f.node_id or '-'}  {_short(f.message)}")
    failing = summary["counts"]["error"] or (a.strict and summary["counts"]["warning"])
    return EXIT_FINDINGS if failing else EXIT_OK


def cmd_matrix(a) -> int:
    from . import matrix  # noqa: PLC0415

    if a.json:
        text = json.dumps(matrix.as_dict(), ensure_ascii=False, indent=2) + "\n"
    else:
        text = matrix.markdown()
    if a.output:
        out = Path(a.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
    elif a.json:
        _emit_json(matrix.as_dict())
    else:
        sys.stdout.write(text)
    return EXIT_OK


def _render_options(p: argparse.ArgumentParser) -> None:
    p.add_argument("--page", help="page index, id or name (default: the first page)")
    p.add_argument("--node", metavar="ID", help="render only this node")
    p.add_argument("--fit", choices=("width", "none"), default="width",
                   help="width: scale the canvas down to the window width (default); none: actual size")
    p.add_argument("--font-dir", help="embed font files from this folder (matched by family name)")
    p.add_argument("--use-backup", action="store_true", help="render Pen's newer recovery backup instead")


def cmd_fixture(a) -> int:
    """Generate a test document; `features` also writes its picture next to it. Nothing is overwritten."""
    from . import fixture  # noqa: PLC0415

    target = Path(a.file)
    files: list[tuple[Path, bytes]] = []
    if a.case == "features":
        picture = target.with_name(target.stem + ".png")
        files.append((picture, fixture.png()))
        doc = fixture.features(picture.name)
    else:
        doc = fixture.layout(a.case)
    files.append((target, serialize(doc)))
    written: list[Path] = []
    try:
        for path, data in files:
            with path.open("xb") as output:
                written.append(path)
                output.write(data)
    except FileExistsError as exc:
        print(f"penx fixture: refusing to overwrite {exc.filename}", file=sys.stderr)
        code = EXIT_FINDINGS
    except OSError as exc:
        print(f"penx fixture: {exc}", file=sys.stderr)
        code = EXIT_LOAD
    else:
        return EXIT_OK
    for path in written:  # all or nothing: a picture without its document is not a fixture
        path.unlink(missing_ok=True)
    return code


def _max_coord(p: argparse.ArgumentParser) -> None:
    p.add_argument("--max-coord", type=float, default=check.MAX_COORD,
                   help="largest |x| or |y| before a range.coordinate warning (default %(default)g; penx rule, "
                        "Pen's schema has no numeric range)")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="penx", description="Work with Pen .pen documents without Pen.")
    p.add_argument("--version", action="version", version=f"penx {__version__} (document schema {schema.DOCUMENT_VERSION})")
    sub = p.add_subparsers(dest="command", required=True)

    v = sub.add_parser("validate", help="check documents against Pen's validator and load rules")
    v.add_argument("files", nargs="+")
    v.add_argument("--json", action="store_true", help="machine-readable output")
    v.add_argument("--strict", action="store_true", help="fail on warnings too")
    v.add_argument("--verbose", action="store_true", help="also show info items")
    v.add_argument("--use-backup", action="store_true", help="check Pen's newer recovery backup instead of the file")
    _max_coord(v)
    v.set_defaults(func=cmd_validate)

    i = sub.add_parser("inspect", help="summarise a document, print its tree, or show one node")
    i.add_argument("file")
    i.add_argument("--json", action="store_true")
    i.add_argument("--tree", action="store_true", help="print the node tree")
    i.add_argument("--depth", type=int, help="with --tree: deepest level to print (pages are 0)")
    i.add_argument("--node", metavar="ID", help="print the node(s) with this id")
    i.add_argument("--use-backup", action="store_true", help="inspect Pen's newer recovery backup instead")
    _max_coord(i)
    i.set_defaults(func=cmd_inspect)

    d = sub.add_parser("diff", help="print the patch that turns OLD into NEW (exit 1 when they differ)")
    d.add_argument("old")
    d.add_argument("new")
    d.set_defaults(func=cmd_diff)

    ap = sub.add_parser("apply", help="apply a patch (JSON array of set/insert/remove operations) and save")
    ap.add_argument("file")
    ap.add_argument("patch", help="patch file, or - for stdin")
    ap.add_argument("-o", "--output", help="write here instead of over FILE")
    ap.add_argument("--dry-run", action="store_true", help="check and report without writing")
    ap.add_argument("--force", action="store_true", help="write even if the patch adds errors")
    ap.add_argument("--json", action="store_true")
    _max_coord(ap)
    ap.set_defaults(func=cmd_apply)

    r = sub.add_parser("render", help="render a page or node to standalone HTML (exit 1 if nodes are unresolved)")
    r.add_argument("file")
    r.add_argument("-o", "--output", help="HTML file (default: FILE with .html)")
    r.add_argument("--json", action="store_true", help="print the render report as JSON")
    _render_options(r)
    r.add_argument("--layout", action="store_true",
                   help="use PenX's shared layout pass (enabled by default since M2)")
    r.add_argument("--no-layout", "--stored-geometry", action="store_true", dest="no_layout",
                   help="skip the layout pass and draw raw stored coordinates instead")
    r.add_argument("--layout-timeout", type=float, default=60.0, help="seconds an external layout pass may run")
    r.set_defaults(func=cmd_render)

    view = sub.add_parser("view", help="watch a .pen file in a read-only local browser preview")
    view.add_argument("file")
    target = view.add_mutually_exclusive_group()
    target.add_argument("--page", help="page index, id or name")
    target.add_argument("--node", help="show only this node id")
    view.add_argument("--layout", action="store_true", default=True,
                      help="draw with PenX's shared layout pass (default since M2)")
    view.add_argument("--no-layout", "--stored-geometry", action="store_false", dest="layout",
                      help="draw raw stored coordinates instead of running the layout pass")
    view.add_argument("--browser", help="Chromium/Chrome/Edge executable (optional)")
    view.set_defaults(func=cmd_view)

    sh = sub.add_parser("shot", help="screenshot a rendered page at several widths, offline (exit 1 on "
                                     "horizontal scroll)")
    sh.add_argument("file", help=".pen document, or an .html penx rendered")
    sh.add_argument("-o", "--output", help="folder for the HTML and PNGs (default: next to FILE)")
    sh.add_argument("--widths", help="comma-separated viewport widths (default 375,768,1280)")
    sh.add_argument("--height", type=int, default=900, help="viewport height (default %(default)s)")
    sh.add_argument("--viewport-only", action="store_true", help="capture the viewport, not the full page")
    sh.add_argument("--browser", help="Chromium/Chrome/Edge executable (default: Playwright's or an installed one)")
    sh.add_argument("--json", action="store_true")
    _render_options(sh)
    sh.add_argument("--layout", action="store_true",
                    help="use PenX's shared layout pass (enabled by default since M2)")
    sh.add_argument("--no-layout", "--stored-geometry", action="store_true", dest="no_layout",
                    help="skip the layout pass and draw raw stored coordinates instead")
    sh.add_argument("--layout-timeout", type=float, default=60.0, help="seconds an external layout pass may run")
    sh.set_defaults(func=cmd_shot)

    c = sub.add_parser("compare", help="compare Pen's html-css export (with layer ids) to penx's, element by element")
    c.add_argument("pen_export", help="HTML Pen exported with includeLayerIds")
    c.add_argument("candidate", help=".pen document to export (or render), or an .html penx wrote")
    c.add_argument("--via", choices=("auto", "export", "render"), default="auto",
                   help="how penx produces the candidate from a .pen: export = penx's Export(..., \"html-css\") with "
                        "the layout pass, as Pen exports (needs Playwright and Pen's app); render = penx render, "
                        "without layout; auto (default) = export when it can run, else render")
    c.add_argument("--pen-app", metavar="PATH", help="Pen's app.asar, unpacked folder or snapshot ZIP for Export's "
                                                    "code writer (default: PENX_PEN_APP, then the per-user install)")
    c.add_argument("--browser", help="Chromium/Chrome/Edge executable for the layout pass")
    c.add_argument("--timeout", type=float, default=120.0, help="seconds the layout pass may run (default %(default)g)")
    c.add_argument("--json", action="store_true")
    c.add_argument("--markdown", metavar="FILE", help="also write the result as a Markdown table")
    c.add_argument("--title", help="heading for --markdown")
    c.add_argument("--min-structure", type=float, metavar="RATIO",
                   help="exit 1 when the structure match is below this ratio (0..1)")
    _render_options(c)
    c.set_defaults(func=cmd_compare)

    sv = sub.add_parser("serve", help="MCP server on stdio with Pen's tools (execute, save, get_app_state, read_skill, "
                                      "get_style, start_task, open_canvas, browser)")
    sv.add_argument("file", nargs="?", help="the document to open; without it the chat starts with no canvas "
                                            "(open one with start_task/open_canvas)")
    sv.add_argument("--browser", help="Chromium/Chrome/Edge executable for execute's JavaScript runtime")
    sv.add_argument("--timeout", type=float, default=10.0, help="seconds an execute snippet may run (default %(default)g)")
    sv.add_argument("--pen-app", metavar="PATH", help="Pen's app.asar, its unpacked folder or a snapshot ZIP, read for "
                                                     "read_skill/start_task/get_style (default: PENX_PEN_APP, then the "
                                                     "per-user install)")
    sv.add_argument("--workspace", metavar="DIR", help="folder for documents start_task/open_canvas create (default: "
                                                      "the current folder)")
    sv.add_argument("--enable-start-task", "--enable_start_task", action="store_true", dest="enable_start_task",
                    help="list start_task (Pen's MCP flag of the same name)")
    sv.add_argument("--enable-open-canvas", "--enable_open_canvas", action="store_true", dest="enable_open_canvas",
                    help="list open_canvas")
    sv.add_argument("--disable-save-tool", "--disable_save_tool", action="store_true", dest="disable_save_tool",
                    help="do not list save")
    sv.add_argument("--enable-browser", "--enable_browser", action="store_true", dest="enable_browser",
                    help="list browser (penx's own switch; it loads local pages only: file: and localhost URLs)")
    sv.add_argument("--preview", action="store_true", help="print a live read-only preview URL to stderr (with shared layout)")
    sv.add_argument("--preview-layout", action="store_true", help="alias for --preview (shared layout is enabled by default)")
    sv.add_argument("--no-preview-layout", action="store_true",
                    help="draw live preview with raw stored geometry instead of running the layout pass")
    sv.add_argument("--selection-only", action="store_true",
                    help="restrict AI execute edits to the currently selected node subtree(s)")
    sv.add_argument("--review", action="store_true",
                    help="stage AI execute mutations for explicit approve/reject review before committing")
    sv.add_argument("--multi-canvas", action="store_true",
                    help="allow open_canvas to hold and switch between multiple open documents")
    sv.set_defaults(func=cmd_serve)

    st = sub.add_parser("studio", aliases=["edit"],
                        help="open one or more .pen files in the interactive PenX Studio canvas editor")
    st.add_argument("files", nargs="+", help=".pen file(s) to open as editor tabs")
    st.add_argument("--new", action="store_true", help="create missing .pen file(s) as empty v2.26 documents")
    st.set_defaults(func=cmd_studio)

    dk = sub.add_parser("desktop", aliases=["app"],
                        help="open PenX Studio in a standalone desktop window (no local server; needs penx[desktop])")
    dk.add_argument("files", nargs="*", help=".pen file(s) to open as editor tabs")
    dk.add_argument("--new", action="store_true", help="create missing .pen file(s) as empty v2.26 documents")
    dk.add_argument("--debug", action="store_true", help="enable the WebView developer tools")
    dk.set_defaults(func=cmd_desktop)

    bm = sub.add_parser("benchmark", help="measure large-document performance (1k / 10k / 50k nodes)")
    bm.add_argument("--sizes", default="1000,10000,50000", help="comma-separated target node counts")
    bm.add_argument("-o", "--output", help="write benchmark Markdown or JSON report to FILE")
    bm.add_argument("--json", action="store_true")
    bm.set_defaults(func=cmd_benchmark)

    mc = sub.add_parser("mcp-config", help="print ready-to-paste MCP client configuration JSON")
    mc.add_argument("--client", choices=("generic", "claude", "cursor", "codex", "antigravity"), default="generic")
    mc.add_argument("--file", help="optional .pen document to open on startup")
    mc.add_argument("--workspace", help="optional default workspace folder")
    mc.add_argument("--enable-browser", action="store_true")
    mc.add_argument("--preview", action="store_true")
    mc.add_argument("--review", action="store_true")
    mc.set_defaults(func=cmd_mcp_config)

    ia = sub.add_parser("install-assoc", help="preview or apply per-user Windows .pen file association with backup")
    ia.add_argument("--executable", help="custom penx-desktop.exe, penx.exe or python.exe path")
    ia.add_argument("--dry-run", action="store_true", help="show planned registry changes without writing (default)")
    ia.add_argument("--yes", action="store_true", help="approve and write planned HKCU registry keys after backup")
    ia.add_argument("--json", action="store_true")
    ia.set_defaults(func=cmd_install_assoc)

    tk = sub.add_parser("tokens", help="export W3C Design Tokens JSON, CSS custom properties, and design system docs")
    tk.add_argument("file")
    tk.add_argument("-o", "--output", required=True, help="output folder for tokens.json, tokens.css, design-system.md/html")
    tk.add_argument("-f", "--format", choices=("all", "json", "css", "md", "html"), default="all")
    tk.add_argument("--title", help="design system documentation title")
    tk.add_argument("--use-backup", action="store_true")
    tk.add_argument("--json", action="store_true")
    tk.set_defaults(func=cmd_tokens)

    sy = sub.add_parser("sync", help="synchronize imported external .pen libraries while preserving instance overrides and themes")
    sy.add_argument("file")
    sy.add_argument("--dry-run", action="store_true", help="report upstream changes without writing to FILE")
    sy.add_argument("--json", action="store_true")
    sy.set_defaults(func=cmd_sync)

    lt = sub.add_parser("lint", help="audit a .pen document for overflow, WCAG contrast, and token consistency")
    lt.add_argument("file")
    lt.add_argument("--page", help="audit only this page index, id, or name")
    lt.add_argument("--strict", action="store_true", help="fail on warnings too and flag unnamed top-level frames")
    lt.add_argument("--use-backup", action="store_true", help="lint Pen's newer recovery backup instead")
    lt.add_argument("--json", action="store_true")
    lt.set_defaults(func=cmd_lint)

    rp = sub.add_parser("report", help="one compatibility report: validate, render, Export, layout and pixels per "
                                       "document against Pen's export (exit 1 if a check fails)")
    rp.add_argument("files", nargs="+", help=".pen documents (only read)")
    rp.add_argument("-o", "--output", required=True, help="new or empty folder for report.json, report.md and images")
    rp.add_argument("--pen-exports", metavar="DIR", help="Pen's html-css exports with layer ids as DIR/<name>/page.html")
    rp.add_argument("--pen-mcp", metavar="DIR", help="folder of recorded Pen MCP JSON responses to compare against")
    rp.add_argument("--page", help="page index, id or name in every document (default: the first)")
    rp.add_argument("--pen-app", metavar="PATH", help="Pen's app.asar, unpacked folder or snapshot ZIP for Export")
    rp.add_argument("--browser", help="Chromium/Chrome/Edge executable")
    rp.add_argument("--timeout", type=float, default=120.0, help="seconds the layout pass may run (default %(default)g)")
    rp.add_argument("--json", action="store_true")
    rp.set_defaults(func=cmd_report)

    rep = sub.add_parser("repair", help="salvage and normalize a damaged or legacy .pen file safely with backup")
    rep.add_argument("file")
    rep.add_argument("-o", "--output", help="write repaired document to this path instead of updating FILE")
    rep.add_argument("--dry-run", action="store_true", help="report repair actions without writing")
    rep.add_argument("--json", action="store_true")
    rep.set_defaults(func=cmd_repair)

    ex = sub.add_parser("export", help="export a .pen document to png, jpeg, webp, svg, pdf, html-css or html-tailwind")
    ex.add_argument("file")
    ex.add_argument("-f", "--format", required=True,
                    choices=("png", "jpeg", "webp", "svg", "pdf", "html-css", "html-tailwind"),
                    help="output format")
    ex.add_argument("-o", "--output", required=True,
                    help="output file (html-css/html-tailwind) or folder (png/jpeg/webp/svg/pdf or batch)")
    ex.add_argument("--page", help="page index, id or name (default: the first page)")
    ex.add_argument("--all-pages", action="store_true", help="export every page in the document")
    ex.add_argument("--node", action="append", dest="nodes", metavar="ID",
                    help="export specific node id(s); pass multiple times for batch export")
    ex.add_argument("--scale", type=float, default=2.0, help="raster export scale factor (default %(default)g)")
    ex.add_argument("--quality", type=int, help="JPEG/WebP quality (1..100)")
    ex.add_argument("--no-scaffold", action="store_true", help="omit <!doctype html> wrapper for HTML formats")
    ex.add_argument("--layer-ids", action="store_true", help="include data-pencil-id attributes")
    ex.add_argument("--no-layer-names", action="store_true", help="omit data-pencil-name attributes")
    ex.add_argument("--package-assets", action="store_true",
                    help="copy referenced local images/fonts into assets/ next to HTML output and rewrite URLs")
    ex.add_argument("--use-backup", action="store_true", help="export Pen's newer recovery backup instead")
    ex.add_argument("--browser", help="Chromium/Chrome/Edge executable for raster/PDF export")
    ex.add_argument("--timeout", type=float, default=60.0, help="browser timeout in seconds")
    ex.add_argument("--json", action="store_true")
    ex.set_defaults(func=cmd_export)

    mx = sub.add_parser("matrix", help="print or write the PenX feature support matrix")
    mx.add_argument("--json", action="store_true", help="output JSON instead of Markdown")
    mx.add_argument("-o", "--output", help="write to FILE instead of stdout")
    mx.set_defaults(func=cmd_matrix)

    from . import fixture as _fixture  # noqa: PLC0415

    fixture = sub.add_parser("fixture", help="create a reproducible .pen test document without overwriting files")
    fixture.add_argument("file")
    fixture.add_argument("--case", choices=_fixture.CASES,
                         default="layout", help="features: fills, masks and transforms, with FILE's .png next to it")
    fixture.set_defaults(func=cmd_fixture)
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    a.argv = ["penx", *(sys.argv[1:] if argv is None else argv)]
    return a.func(a)


if __name__ == "__main__":
    raise SystemExit(main())
