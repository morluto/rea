"""Pen's MCP `execute` and `save` on one open .pen document, without Pen (the other tools: app.py, browser.py).

Contract: the tool schemas Pen's MCP server lists (results/live/default-tools-list.json, copied into
`mcp-tools.json`) and the behaviour of Pen 2.0.0's headless executor
(`node_modules/@ha/headless/dist/preview-process.mjs` in extracted-snapshot.zip):
- input checks of `eVe` and edit patching of `resolveEditTarget` (exact, then `\\n` escaped/unescaped),
  failed snippets kept by `editId`;
- the success text of `createResponse` ("OK", global-variable note, replaced ids, "## Created nodes by
  name", "## Print output", screenshots) and the failure text of `createFailureResponse`;
- a failed call keeps nothing: neither document changes nor new globals;
- `save` answers "Saved the document." (also when there is nothing to save).

The snippet runs in a Worker of a Playwright Chromium page (sandbox.js); the document state, saving,
validation, screenshots and exports stay in Python. Pen interrupts a snippet after 2 s of QuickJS time;
penx stops the Worker after `timeout` seconds of wall time (unverified equivalence). Validation warnings
come from penx's checks, not Pen's validator, whose text is not reproduced.
"""
from __future__ import annotations

import base64
import json
import math
import random
import string
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from .. import check
from ..paths import local_path
from ..penio import PenLoadError, load, parse_bytes, serialize, write_document
from ..render.png import fence
from ..session import ConflictError, HistoryEntry, RecoveryStore, _sha256
from .store import file_uri, pending_recovery

HERE = Path(__file__).resolve().parent
SANDBOX = HERE / "sandbox.js"
TOOLS = json.loads((HERE / "mcp-tools.json").read_text(encoding="utf-8"))
CSP = "default-src 'none'; script-src 'unsafe-eval' blob:; worker-src blob:"
PAGE = f'<!doctype html><meta http-equiv="Content-Security-Policy" content="{CSP}"><title>penx execute</title>'
ROOT_ALIASES = ("document", "root", "#document", "#root")
_NO_NETWORK = ("for (const k of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'WebTransport', "
               "'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'SharedWorker']) { try { Object.defineProperty(self, "
               "k, {value: undefined, configurable: false, writable: false}); } catch {} }\n")


class ToolError(Exception):
    """A tool call Pen would reject (`success: false`, `error`)."""


@dataclass
class ToolResult:
    text: str
    images: list[bytes] = field(default_factory=list)
    is_error: bool = False


def _short_id() -> str:
    return "".join(random.choice(string.ascii_letters + string.digits) for _ in range(5))


class Runtime:
    """One Chromium page with the sandbox Worker. Started on first use; globals live in the Worker."""

    def __init__(self, browser: str | None = None, timeout: float = 10.0):
        self.browser_path = browser
        self.timeout = timeout
        self._pw = self._browser = self._ctx = self._page = None
        self._unclosed: list[tuple[object, str]] = []  # contexts whose close failed, with why

    def _start(self):
        from ..render.png import _launch, _playwright  # noqa: PLC0415 - Playwright is optional for penx

        self._pw = _playwright()().start()
        self._browser, _ = _launch(self._pw, self.browser_path)
        self._ctx = self._browser.new_context(service_workers="block")
        fence(self._ctx)
        self._page = self._ctx.new_page()
        self._page.set_content(PAGE)
        self._spawn()

    def _spawn(self):
        self._page.evaluate("""src => {
            if (window.__penxWorker) window.__penxWorker.terminate();
            window.__penxWorker = new Worker(URL.createObjectURL(new Blob([src], {type: "text/javascript"})));
        }""", SANDBOX.read_text(encoding="utf-8"))

    def run(self, doc: dict, source: str) -> dict:
        if self._page is None:
            self._start()
        nonce = _short_id() + _short_id()
        result = self._page.evaluate("""({doc, source, nonce, timeout}) => new Promise(resolve => {
            const w = window.__penxWorker;
            const done = v => { clearTimeout(t); w.removeEventListener("message", h); w.removeEventListener("error", e); resolve(v); };
            const h = ev => { if (ev.data && ev.data.nonce === nonce) done(ev.data); };
            const e = ev => { ev.preventDefault(); done({crashed: String(ev.message || ev)}); };
            const t = setTimeout(() => done({timeout: true}), timeout);
            w.addEventListener("message", h);
            w.addEventListener("error", e);
            w.postMessage({nonce, doc, source});
        })""", {"doc": doc, "source": source, "nonce": nonce, "timeout": int(self.timeout * 1000)})
        if result.get("timeout") or result.get("crashed"):
            self._spawn()
            why = (f"the snippet ran longer than {self.timeout:g} s and was stopped" if result.get("timeout")
                   else f"the runtime crashed ({result['crashed']})")
            return {"ok": False, "errors": [f"penx: {why}; global variables from earlier calls were lost"],
                    "globals": {}}
        return result

    def rollback(self) -> None:
        """Take back the globals of the last successful `run` (its Python side failed afterwards)."""
        if self._page is None:
            return
        nonce = _short_id() + _short_id()
        done = self._page.evaluate("""({nonce, timeout}) => new Promise(resolve => {
            const w = window.__penxWorker;
            const finish = v => { clearTimeout(t); w.removeEventListener("message", h); resolve(v); };
            const h = ev => { if (ev.data && ev.data.nonce === nonce) finish(true); };
            const t = setTimeout(() => finish(false), timeout);
            w.addEventListener("message", h);
            w.postMessage({nonce, rollback: true});
        })""", {"nonce": nonce, "timeout": int(self.timeout * 1000)})
        if not done:  # the Worker is stuck: a fresh one has no globals at all
            self._spawn()

    def call_pen(self, code: str, entry: str, args: list, modules: dict[str, str] | None = None,
                 timeout: float | None = None) -> dict:
        """Run Pen's own code (declarations cut from its bundle) in a fresh Worker: `entry(...args)`.

        `modules` (name -> ES module source, e.g. Pen's bundled Prettier) become blob URLs passed as one more
        argument, {name: url}, for the code to `import()`. Returns {ok, value} or {ok: false, name, message,
        isError}; a script that does not parse gives name "SyntaxError". The Worker has no network globals
        and the page's CSP blocks every request."""
        if self._page is None:
            self._start()
        src = (_NO_NETWORK + code + "\n;self.onmessage = ev => { Promise.resolve().then(() => (" + entry
               + ")(...ev.data)).then(value => self.postMessage({ok: true, value}), e => self.postMessage({ok: false, "
               "name: e && e.name, message: e && e.message !== undefined ? String(e.message) : String(e), "
               "isError: e instanceof Error})); };")
        return self._page.evaluate("""({src, args, timeout, modules}) => new Promise(resolve => {
            const blob = text => URL.createObjectURL(new Blob([text], {type: "text/javascript"}));
            const urls = modules ? Object.fromEntries(Object.entries(modules).map(([k, v]) => [k, blob(v)])) : null;
            const w = new Worker(blob(src));
            const done = v => { clearTimeout(t); w.terminate();
                                for (const u of Object.values(urls || {})) URL.revokeObjectURL(u); resolve(v); };
            const t = setTimeout(() => done({ok: false, name: "Timeout", message: "timed out"}), timeout);
            w.onmessage = ev => done(ev.data);
            w.onerror = ev => { ev.preventDefault(); const m = String(ev.message || ev);
                                const p = /^(?:Uncaught )?(\\w*Error): ([\\s\\S]*)$/.exec(m);
                                done({ok: false, name: p ? p[1] : "Error", message: p ? p[2] : m}); };
            w.postMessage(urls ? [...args, urls] : args);
        })""", {"src": src, "args": args, "timeout": int((timeout or self.timeout) * 1000),
                                    "modules": modules})

    def screenshot(self, html_path: Path, out: Path, scale: float = 1.0) -> bytes:
        if self._browser is None:
            self._start()
        ctx = self._browser.new_context(viewport={"width": 1280, "height": 900}, device_scale_factor=scale,
                                        service_workers="block")
        fence(ctx)
        try:
            page = ctx.new_page()
            page.goto(html_path.resolve().as_uri(), wait_until="load")
            page.evaluate("document.fonts ? document.fonts.ready.then(() => true) : true")
            return page.locator(".penx-canvas").screenshot(path=str(out))
        finally:
            self._release(ctx)

    def _local_context(self, scale: float = 1.0):
        if self._browser is None:
            self._start()
        ctx = self._browser.new_context(viewport={"width": 1280, "height": 900}, device_scale_factor=scale,
                                        service_workers="block")
        fence(ctx)
        return ctx

    @staticmethod
    def _open(ctx, html_path: Path):
        page = ctx.new_page()
        page.goto(html_path.resolve().as_uri(), wait_until="load")
        page.evaluate("document.fonts ? document.fonts.ready.then(() => true) : true")
        return page

    def raster(self, html_path: Path, scale: float, mime: str, quality, background: str | None,
               limit: int) -> bytes:
        """Pen's `zPe` + `p1` on Chromium's drawing of `.penx-canvas`: `ceil(size * scale)` pixels, scaled down
        so the longer side fits `limit`, encoded with canvas `toBlob(mime, quality / 100)`."""
        ctx = self._local_context()
        try:
            box = self._open(ctx, html_path).locator(".penx-canvas").bounding_box()
        finally:
            self._release(ctx)
        w, h = math.ceil(box["width"] * scale), math.ceil(box["height"] * scale)
        longest = max(w, h)
        if longest > limit:
            f = limit / longest
            w, h, scale = math.ceil(w * f), math.ceil(h * f), scale * f
        w, h = max(1, w), max(1, h)
        ctx = self._local_context(scale)
        try:
            page = self._open(ctx, html_path)
            png = page.locator(".penx-canvas").screenshot(omit_background=True)
            encoded = page.evaluate("""async ({png, w, h, mime, quality, background}) => {
                const img = new Image();
                img.src = "data:image/png;base64," + png;
                await img.decode();
                const c = document.createElement("canvas");
                c.width = w; c.height = h;
                const g = c.getContext("2d");
                if (background) { g.fillStyle = background; g.fillRect(0, 0, w, h); }
                g.drawImage(img, 0, 0, w, h);
                const blob = await new Promise(r => c.toBlob(r, mime, quality == null ? undefined : quality / 100));
                const bytes = new Uint8Array(await blob.arrayBuffer());
                let s = "";
                for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
                return btoa(s);
            }""", {"png": base64.b64encode(png).decode("ascii"), "w": w, "h": h, "mime": mime,
                   "quality": quality, "background": background})
        finally:
            self._release(ctx)
        return base64.b64decode(encoded)

    def svg(self, html_path: Path) -> bytes:
        """`.penx-canvas` as SVG: the serialised HTML in a <foreignObject> sized `ceil(size)`."""
        ctx = self._local_context()
        try:
            page = self._open(ctx, html_path)
            text = page.evaluate("""() => {
                const el = document.querySelector(".penx-canvas");
                const r = el.getBoundingClientRect();
                const w = Math.max(1, Math.ceil(r.width)), h = Math.max(1, Math.ceil(r.height));
                const css = [...document.querySelectorAll("style")].map(s => s.textContent).join("\\n");
                const body = new XMLSerializer().serializeToString(el);
                const style = new XMLSerializer().serializeToString(Object.assign(document.createElement("style"),
                                                                                  {textContent: css}));
                return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
                       `<foreignObject x="0" y="0" width="${w}" height="${h}">` +
                       `<div xmlns="http://www.w3.org/1999/xhtml">${style}${body}</div></foreignObject></svg>`;
            }""")
        finally:
            self._release(ctx)
        return text.encode("utf-8")

    def pdf(self, pages: list[Path]) -> bytes:
        """Pen's `BPe`: one PDF page per node, `floor(max(1, size))` points at scale 1, white. The pages are
        laid out with CSS named pages in one Chromium print."""
        ctx = self._local_context()
        try:
            sizes, bodies, styles = [], [], set()
            for i, path in enumerate(pages):
                page = self._open(ctx, path)
                box = page.locator(".penx-canvas").bounding_box()
                sizes.append((max(1, math.floor(box["width"])), max(1, math.floor(box["height"]))))
                bodies.append(page.evaluate("document.querySelector('.penx-canvas').outerHTML"))
                styles.update(page.evaluate("[...document.querySelectorAll('style')].map(s => s.textContent)"))
                page.close()
            css = "\n".join(sorted(styles))
            # Skia's PDF pages measure the node's pixels as points; Chromium prints 1px as 0.75pt, so the
            # pages are sized in points and the print is scaled by 4/3
            named = "\n".join(f"@page p{i} {{ size: {w}pt {h}pt; margin: 0; }}\n"
                              f".penx-page-{i} {{ page: p{i}; width: {w}px; height: {h}px; overflow: hidden; "
                              f"break-after: page; }}" for i, (w, h) in enumerate(sizes))
            doc = (f"<!doctype html><html><head><meta charset=\"utf-8\"><style>{css}\n{named}\n"
                   "html, body { margin: 0; background: #ffffff; }</style></head><body>"
                   + "".join(f'<div class="penx-page-{i}">{b}</div>' for i, b in enumerate(bodies))
                   + "</body></html>")
            combined = pages[0].parent / "export-pdf.html"
            combined.write_text(doc, encoding="utf-8")
            page = self._open(ctx, combined)
            w0, h0 = sizes[0]
            return page.pdf(width=f"{w0 / 72}in", height=f"{h0 / 72}in", print_background=True, prefer_css_page_size=True,
                            scale=4 / 3, margin={"top": "0", "right": "0", "bottom": "0", "left": "0"})
        finally:
            self._release(ctx)

    def _release(self, ctx) -> None:
        """Close a per-call browser context; one that will not close stays owned here until `close`."""
        try:
            ctx.close()
        except Exception as exc:  # noqa: BLE001 - kept, retried and reported by close()
            self._unclosed.append((ctx, f"{type(exc).__name__}: {exc}"))

    def close(self) -> list[str]:
        """Close the contexts, the browser, then Playwright. Returns why any of them did not close; those stay
        owned by this Runtime (a later close retries them)."""
        failed, kept = [], []
        for ctx, _ in self._unclosed:
            try:
                ctx.close()
            except Exception as exc:  # noqa: BLE001
                kept.append((ctx, f"{type(exc).__name__}: {exc}"))
        self._unclosed = kept
        failed += [f"browser context: {why}" for _, why in kept]
        if self._browser is not None:
            try:
                self._browser.close()
            except Exception as exc:  # noqa: BLE001
                failed.append(f"browser: {type(exc).__name__}: {exc}")
            else:
                self._browser = self._ctx = self._page = None
        if self._pw is not None:
            try:
                self._pw.stop()
            except Exception as exc:  # noqa: BLE001
                failed.append(f"playwright driver: {type(exc).__name__}: {exc}")
            else:
                self._pw = None
                self._browser = self._ctx = self._page = None  # the driver took its browser with it
                self._unclosed = []
        return failed


def _issue_key(i) -> tuple:
    return (i.code, i.node_id or "", i.message)


def laid_out(rt: "Runtime", doc: dict, target: str) -> tuple[dict | None, str | None]:
    """`rt`'s layout pass over `doc` for the page or node `target`: the boxes Export and TakeScreenshot draw with,
    so render can draw the same layout. Returns (boxes, why there are none)."""
    r = rt.run(json.loads(serialize(doc)), f"TakeScreenshot([{json.dumps(target)}])")
    if not r.get("ok"):
        return None, "; ".join(r.get("errors") or ["the layout pass failed"])
    shots = r.get("shots") or []
    # Pen skips an empty page with a warning and no screenshot: nothing to lay out, which is no failure.
    return (shots[0].get("layout") if shots else {}), None


def layout_boxes(doc: dict, target: str, browser: str | None = None,
                 timeout: float = 60.0, *, base: Path | None = None,
                 font_dir: Path | None = None) -> tuple[dict | None, str | None, list[str]]:
    """Shared layout pass over `doc` using PenX's pure-Python layout engine (fast, no Playwright required).
    Returns (boxes, why there are none, unclosed)."""
    from ..layout import compute_layout  # noqa: PLC0415

    try:
        return compute_layout(doc, base=base, font_dir=font_dir), None, []
    except Exception as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}: {exc}", []

class Session:
    """The document `penx serve` has open: Pen's canvas editor for one file."""

    def __init__(self, path: str | Path, runtime: Runtime | None = None, *, workspace: str | Path | None = None,
                 pen_code=None):
        self.path = Path(path).resolve()
        # Export's base for relative output paths: the chosen workspace folder, else the document's folder
        self.workspace = Path(workspace).resolve() if workspace else None
        self.pen_code = pen_code  # () -> pen.PenCode: Pen's code export runs from the installed app
        ld = load(self.path)
        for issue in ld.issues:
            if issue.code == "version.unsupported":
                raise PenLoadError(issue)
        self.load_notes = [i for i in ld.issues if i.severity != "info"]
        self.doc = json.loads(serialize(ld.doc))
        if not any(isinstance(p, dict) and p.get("type") == "page" for p in self.doc.get("children") or []) \
                and not self.doc.get("children"):
            # Pen's document manager starts every document with one page, `createNode(undefined, "page",
            # {name: "Page 1"})` (index.js:360 `createDocument`); a new file (`{"children": []}`) keeps it.
            # unverified: that loading an empty file keeps this page rather than replacing it
            self.doc["children"] = [{"type": "page", "id": _short_id(), "name": "Page 1", "children": []}]
        self.uri = file_uri(self.path)
        self.dirty = False
        self.base_sha256 = _sha256(ld.raw)
        self.undo_stack: list[HistoryEntry] = []
        self.redo_stack: list[HistoryEntry] = []
        self.penx_recovery = RecoveryStore()
        self.recovery = pending_recovery(self.path)
        self.runtime = runtime or Runtime()
        self.failed_sources: dict[str, str] = {}
        self._known = {_issue_key(i) for i in self._issues(self.doc)}

    def commit_doc(self, next_doc: dict, label: str = "edit") -> None:
        """Record an edit in the shared undo/redo stack and write a crash-recovery snapshot."""
        import copy as _copy  # noqa: PLC0415
        import time as _time  # noqa: PLC0415

        self.undo_stack.append(HistoryEntry(label=label, timestamp=_time.time(), doc=_copy.deepcopy(self.doc)))
        if len(self.undo_stack) > 100:
            self.undo_stack.pop(0)
        self.redo_stack.clear()
        self.doc = next_doc
        self.dirty = True
        try:
            self.penx_recovery.write(self.path, serialize(self.doc), self.base_sha256, label)
        except OSError:
            pass  # recovery write failure must not break in-memory editing

    def undo(self) -> str | None:
        import copy as _copy  # noqa: PLC0415
        import time as _time  # noqa: PLC0415

        if not self.undo_stack:
            return None
        entry = self.undo_stack.pop()
        self.redo_stack.append(HistoryEntry(label=entry.label, timestamp=_time.time(), doc=_copy.deepcopy(self.doc)))
        self.doc = entry.doc
        self.dirty = True
        return entry.label

    def redo(self) -> str | None:
        import copy as _copy  # noqa: PLC0415
        import time as _time  # noqa: PLC0415

        if not self.redo_stack:
            return None
        entry = self.redo_stack.pop()
        self.undo_stack.append(HistoryEntry(label=entry.label, timestamp=_time.time(), doc=_copy.deepcopy(self.doc)))
        self.doc = entry.doc
        self.dirty = True
        return entry.label

    def has_conflict(self) -> bool:
        try:
            return _sha256(self.path.read_bytes()) != self.base_sha256
        except OSError:
            return True

    @staticmethod
    def _issues(doc) -> list:
        return [i for i in check.run(parse_bytes(serialize(doc)))[0] if i.severity in ("error", "warning")]

    def _check_uri(self, args: dict) -> None:
        uri = args.get("uri")
        if not isinstance(uri, str) or not uri:
            raise ToolError("`uri` is required: the URI of the .pen document (for example file:///path/to/design.pen).")
        if uri != self.uri and Path(_uri_path(uri)).resolve() != self.path:
            raise ToolError(f"penx serve has {self.uri} open, not {uri}.")  # unverified: Pen's text differs

    # ---- save ------------------------------------------------------------------------------------------
    def save(self, args: dict) -> ToolResult:
        self._check_uri(args)
        if self.dirty:
            force = bool(args.get("force", False))
            if not force and self.has_conflict():
                try:
                    disk = _sha256(self.path.read_bytes())
                except OSError:
                    disk = None
                raise ToolError(str(ConflictError(self.path, self.base_sha256, disk)))
            data = serialize(self.doc)
            write_document(self.path, data)
            self.base_sha256 = _sha256(data)
            self.dirty = False
            try:
                self.penx_recovery.clear_active(self.path)
            except OSError:
                pass
        return ToolResult("Saved the document.")

    # ---- execute ---------------------------------------------------------------------------------------
    def _source(self, args: dict) -> tuple[str | None, str | None]:
        """(source, editId) per Pen's `eVe` and `resolveEditTarget`; raises ToolError with Pen's messages."""
        edit_id = (args.get("editId") or "").strip() or None
        edits = args.get("edits")
        text = args.get("input") or ""
        if edits is not None and not isinstance(edits, list):
            raise ToolError("`edits` must be an array of `{ find, replace }` objects. Send the `edits` that patch the failed snippet, or resend the full corrected snippet in `input`.")
        if not edits:
            if edit_id is not None:
                raise ToolError("`editId` requires `edits`. Send the `edits` that patch the failed snippet, or resend the full corrected snippet in `input` without an `editId`."
                                if edits is None else
                                "`edits` must contain at least one edit. Fix the edits and call `execute` again with the same `editId`, or resend the full corrected snippet in `input` without an `editId`.")
            if not text.strip():
                raise ToolError("Nothing to execute: `input` is empty and no `edits` were given. Send the JavaScript snippet in `input`, or send `edits` together with the `editId` from a failed call.")
            return text, None
        for i, e in enumerate(edits):
            if not isinstance(e, dict) or not isinstance(e.get("find"), str) or not e["find"] or not isinstance(e.get("replace"), str):
                raise ToolError(f"edits[{i}] must be an object with a non-empty `find` string and a `replace` string!")
        if text.strip():
            raise ToolError("Provide either `input` or `edits`, not both. Use `edits` alone to patch and re-run a failed call.")
        if edit_id is None:
            raise ToolError("`editId` is required when using `edits`. Pass the editId printed in the failure message.")
        src = self.failed_sources.get(edit_id)
        if src is None:
            raise ToolError(f"Unknown editId '{edit_id}'. Resend the full corrected snippet in `input`.")
        variants = (lambda s: s, lambda s: s.replace("\n", "\\n"), lambda s: s.replace("\\n", "\n"))
        for i, e in enumerate(edits):
            parts, repl = [src], e["replace"]
            for v in variants:
                parts = src.split(v(e["find"]))
                if len(parts) > 1:
                    repl = v(e["replace"])
                    break
            count = len(parts) - 1
            shown = json.dumps(e["find"] if len(e["find"]) <= 80 else e["find"][:77] + "...")
            if count == 0:
                after = (" after the preceding edits were applied (edits apply in order, each to the result of the "
                         "previous one)") if i > 0 else ""
                raise _EditError(f"edits[{i}]: `find` text {shown} was not found in the failed snippet{after}. Fix "
                                 "the edit, or resend the full corrected snippet in `input`.", edit_id)
            if count > 1 and e.get("all") is not True:
                raise _EditError(f"edits[{i}]: `find` text {shown} matches {count} places in the failed snippet. "
                                 "Extend it to make it unique, or set `all: true` to replace every occurrence.", edit_id)
            src = repl.join(parts)
        return src, edit_id

    def execute(self, args: dict, *, pre_commit=None) -> ToolResult:
        self._check_uri(args)
        try:
            source, edit_id = self._source(args)
        except _EditError as exc:
            tail = (f'- The failed snippet "{exc.edit_id}" was NOT modified. Fix the `edits` so each `find` matches '
                    "its content exactly and call `execute` again with the same `editId`, or resend the full "
                    "corrected snippet in `input`.")
            return ToolResult(_failure([str(exc)], tail), is_error=True)
        except ToolError as exc:
            return ToolResult(_failure([str(exc)], "- Resend the full corrected snippet in `input`."), is_error=True)
        r = self.runtime.run(self.doc, source)
        staged = None
        if r.get("ok") and pre_commit is not None:
            decision = pre_commit(r)
            if decision is not None:
                action = decision[0]
                if action == "reject":
                    self.runtime.rollback()
                    return ToolResult(decision[1], is_error=True)
                if action == "stage":
                    staged = decision[1]
        if r.get("ok"):
            try:
                extra, images = self._after(r, run_exports=(staged is None), record_known=(staged is None))
            except Exception as exc:  # noqa: BLE001 - the call fails as a whole: document and globals stay as before
                self.runtime.rollback()
                r = {"ok": False, "errors": [str(exc) if isinstance(exc, ToolError) else f"{type(exc).__name__}: {exc}"]}
        if not r.get("ok"):
            if edit_id is not None:
                self.failed_sources[edit_id] = source
                tail = ("- The edits were applied, but the patched snippet failed with the error above. Fix it with "
                        "another `edits` call using the same `editId` - `find` texts must match the snippet as "
                        f'already patched.\n- `editId`: "{edit_id}"')
            else:
                new_id = _short_id()
                while new_id in self.failed_sources:
                    new_id = _short_id()
                self.failed_sources[new_id] = source
                tail = ("- IMPORTANT: Fix this by calling `execute` again with the `edits` parameter instead of "
                        f'regenerating the whole snippet\n- `editId`: "{new_id}"')
            return ToolResult(_failure(r.get("errors") or ["unknown error"], tail), is_error=True)
        if edit_id is not None:
            self.failed_sources.pop(edit_id, None)
        if staged is not None:
            self.runtime.rollback()
            return staged(r, _response(r, extra), images)
        label = str(args.get("description") or "execute")
        self.commit_doc(r["doc"], label=label)
        return ToolResult(_response(r, extra), images)

    def _after(self, r: dict, *, run_exports: bool = True, record_known: bool = True) -> tuple[str, list[bytes]]:
        """Validation, screenshots and exports of a successful call (Python side). An Export left a marker in
        the print output where Pen prints its `Exported <path>` lines."""
        extra = ""
        warnings = list(r.get("warnings") or [])
        now = self._issues(r["doc"])
        fresh = [i for i in now if _issue_key(i) not in self._known]
        warnings += [f"[{i.severity} {i.code}] {i.path or '/'}: {i.message}" for i in fresh]
        images: list[bytes] = []
        shots = r.get("shots") or []
        exports = r.get("exports") or []
        lines: dict[int, list[str]] = {}
        if shots:
            from ..layout import compute_layout  # noqa: PLC0415

            with tempfile.TemporaryDirectory(prefix="penx-execute-") as tmp:
                for shot in shots:  # each drawn from the document as it was when TakeScreenshot ran
                    boxes = compute_layout(shot["doc"], base=self.path.parent)
                    images.append(self._shot(shot["doc"], shot["id"], Path(tmp), 1.0, boxes))
            r["shots"] = [shot["id"] for shot in shots]
        if exports and not run_exports:
            warnings.append("Export calls were deferred while change is staged for review.")
        elif exports:
            from ..export import Exporter, ExportError  # noqa: PLC0415
            from ..layout import compute_layout  # noqa: PLC0415
            from ..pen import PenAppError  # noqa: PLC0415

            for i, x in enumerate(exports):  # each from the document and layout as they were when Export ran
                boxes = compute_layout(x["doc"], base=self.path.parent)
                exporter = Exporter(x["doc"], self.path, self.workspace, self.runtime, self._code, boxes)
                try:
                    done = exporter.run(x["nodes"], x["format"], x["outputPath"], x["options"])
                except (ExportError, PenAppError, OSError) as exc:
                    raise ToolError(f"Export failed: {exc}") from exc  # unverified: Pen's text for a failed write
                except Exception as exc:  # noqa: BLE001 - a browser failure fails the call, not the server
                    raise ToolError(f"Export failed: {type(exc).__name__}: {exc}") from exc
                lines[i] = done.lines
                warnings += done.warnings
        printed = []
        for item in r.get("printed") or []:
            printed += lines.get(item["penxExport"], []) if isinstance(item, dict) else [item]
        r["printed"] = printed
        if warnings:
            extra += "\n## Warnings\n" + "\n".join(f"- {w}" for w in warnings) + "\n"
        if record_known:
            self._known = {_issue_key(i) for i in now}  # only once the call succeeds
        return extra, images

    def _code(self):
        if self.pen_code is None:
            from ..export import ExportError  # noqa: PLC0415

            raise ExportError("html-css and html-tailwind export run Pen's code writer from the Pen app; "
                              "start penx with --pen-app or set PENX_PEN_APP")
        return self.pen_code()

    def _render(self, doc: dict, nid: str, fit: str = "none", boxes: dict | None = None):
        from ..render import RenderError, render  # noqa: PLC0415

        is_page = any(isinstance(p, dict) and p.get("id") == nid for p in doc.get("children", []))
        try:
            return render(doc, base=self.path.parent, page=nid if is_page else None, node=None if is_page else nid,
                          fit=fit, boxes=boxes)
        except RenderError as exc:
            raise ToolError(f"Can't render '{nid}': {exc}") from exc

    def _shot(self, doc: dict, nid: str, tmp: Path, scale: float, boxes: dict | None = None) -> bytes:
        html = tmp / f"{_safe(nid)}.html"
        html.write_text(self._render(doc, nid, boxes=boxes).html, encoding="utf-8")
        return self.runtime.screenshot(html, tmp / f"{_safe(nid)}.png", scale)

    # ---- MCP dispatch -----------------------------------------------------------------------------------
    def call(self, name: str, args: dict) -> ToolResult:
        try:
            if name == "execute":
                return self.execute(args)
            if name == "save":
                return self.save(args)
        except ToolError as exc:
            return ToolResult(str(exc), is_error=True)
        return ToolResult(f"Unknown tool '{name}'", is_error=True)

    def close(self):
        return self.runtime.close()


class _EditError(ToolError):
    def __init__(self, message: str, edit_id: str):
        super().__init__(message)
        self.edit_id = edit_id


def _failure(errors: list[str], tail: str) -> str:
    joined = "\n".join(errors)
    return ("### Failure during operation execution\n\n#### Errors in the input code:\n```\n"
            f"{joined}\n```\n\n- All operations in this block have been rolled back.\n{tail}")


def _response(r: dict, extra: str) -> str:
    n = "OK\n"
    globals_ = r.get("globals") or {}
    if globals_:
        n += f"\nGlobal variables (e.g. {list(globals_)[-1]}) carry over to subsequent calls!\n"
    replaced = r.get("replaced") or []
    if replaced:
        n += ("\nInvalid `id` properties were replaced with new generated IDs. Use these new ids from now on:\n"
              + "\n".join(f'- "{a}": "{b}"' for a, b in replaced) + "\n")
    created = r.get("created") or []
    if created:
        by_value = {v: k for k, v in globals_.items() if isinstance(v, str)}
        counts: dict[str, int] = {}
        for name, _ in created:
            counts[name] = counts.get(name, 0) + 1
        unique, repeated = "", ""
        for name, nid in created:
            c = counts.get(name, 0)
            if c == 1:
                var = by_value.get(nid)
                unique += f'"{name}": "{nid}"' + (f" (= {var})" if var else "") + "\n"
            elif c > 1:
                repeated += (", " if repeated else "") + f'"{name}" ({c})'
                counts[name] = 0
        n += "\n## Created nodes by name\n"
        if unique:
            n += ("Ids are strings - quote them when used in code. Entries marked `(= variable)` are also held by "
                  f"that global variable, usable directly in later calls:\n```\n{unique}```\n")
        if repeated:
            n += f"Names used by more than one node, not listed: {repeated}. Find them with a `Get` visitor.\n"
    printed = r.get("printed") or []
    if printed:
        n += "\n## Print output\n" + "  \n".join(printed) + "\n"
    shots = r.get("shots") or []
    if shots:
        n += (f"\nScreenshots taken of nodes: {', '.join(shots)}\n\nAnalyze the attached screenshots that they "
              "satisfy the requirements. Verify there is no broken, collapsed, or overflowing layout issue.\n")
    return n + extra


def _walk(n):
    if isinstance(n, dict):
        yield n
        for c in n.get("children") or []:
            yield from _walk(c)


def _safe(nid: str) -> str:
    return "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in nid)


def _uri_path(uri: str) -> str:
    p = local_path(uri)
    if p is None:
        raise ToolError(f"Refusing network or non-local URI: {uri!r}")
    return str(p)


def image_content(data: bytes) -> dict:
    """An MCP image block; the type comes from the bytes (the browser tool returns JPEG screenshots)."""
    if data.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        mime = "image/png"
    return {"type": "image", "data": base64.b64encode(data).decode("ascii"), "mimeType": mime}


__all__ = ["PenLoadError", "Runtime", "Session", "TOOLS", "ToolResult", "image_content"]
