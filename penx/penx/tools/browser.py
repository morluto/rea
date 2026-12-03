"""Pen's `browser` MCP tool, on local pages only.

Ported from Pen 2.0.0 (snapshot extracted-snapshot.zip):
- the editor's handler `UOn` and `acquirePage`/`loadPage` (out/editor/assets/index.js): argument checks,
  messages, "has no page loaded";
- the desktop capture `registerBrowserNodeCaptureIpc` (out/browser-node-capture.js): targets, the
  full-page sweep and slices, element captures, the agent screenshot encoding (longest edge 1568, JPEG 80),
  `return-element`, `describeTarget`;
- `runCdpCommand` (out/browser-cdp.js): allowed domains, blocked methods, result truncation;
- where files go: `persistCaptureAssets` (`images|fonts/<site>/<sha1:16>.<ext>`) and `importFiles`
  (`name.ext`, `name-1.ext`, ... unless the bytes match) under the document's folder;
- `COn` (screenshot-to-canvas), `aot`/`IMn`/`PMn`/`NMn` (import-to-canvas).
Run from the Pen install instead of ported: the page API Pen injects into the page (@ha/browser-inject
`PAGE_API_SOURCE`: crawl, exportDom, selector picks, scrolling, measuring, image decoding) and the editor's
DOM-snapshot converter `B7n` with `Gqt` (asset references), `PMn`, `w7n`, `TXe`, `JSe` (via pen.PenCode).

penx differences:
- Only local pages load: file: URLs and http(s) on localhost, 127.0.0.1, [::1] or *.localhost. Every other
  request is aborted (penx makes no remote calls), so a page's remote images, fonts and scripts are missing.
- No element picker: target "selection" always reports that nothing is selected.
- A canvas browser node (`nodeId`) gets its own page; penx loads the node's `url` when it is local
  (unverified: Pen shows the node's live page).
- unverified/not ported: mask vectors, external SVG `<use>` sheets, embed thumbnails (remote), sprite-sheet
  slicing and SVG `<text>` (needs Pen's Skia text shaper) are left as the crawl reports them; image formats
  penx hands to the page for PNG re-encoding are those outside {png, jpg, gif, webp, svg, bmp}; the
  integrated browser's viewport is 1280x800.
"""
from __future__ import annotations

import base64
import hashlib
import json
import random
import re
import string
from pathlib import Path
from urllib.parse import unquote, urljoin, urlparse

from .. import fonts
from ..paths import network_file_url
from ..pen import PenApp, PenAppError, PenCode
from ..render.png import fence
from .execute import ToolError, ToolResult

ACTIONS = ("load-page", "import-to-canvas", "screenshot-to-canvas", "return-element", "return-screenshot", "cdp")
TIMEOUTS = {"load-page": 30, "import-to-canvas": 300, "screenshot-to-canvas": 60, "return-element": 10,
            "return-screenshot": 60, "cdp": 30}  # zOn, seconds
FULL_PAGE_SLICE_HEIGHT = 4096
MAX_FULL_PAGE_SLICES = 16
MAX_AGENT_SCREENSHOT_DIM = 1568
MAX_CAPTURE_DIMENSION = 16384
CDP_DOMAINS = ("DOM", "Input", "Page", "Runtime", "Emulation", "CSS", "Accessibility")
CDP_BLOCKED = {"Page.getCookies", "Page.deleteCookie", "Page.setDownloadBehavior", "Page.close", "Page.crash"}
MAX_RESULT_CHARS = 64000
MAX_REDIRECTS = 20  # Node fetch's limit (unverified: Pen downloads with Electron's net.fetch)
FETCH_TRIES = 3


def _get(request, url: str):
    """One hop of a download, or None when it failed (Pen logs failed downloads and goes on). A transport
    fault before the body arrived whole is tried again: a local HTTP filter (AdGuard, for one) sometimes cuts a
    loopback answer after its headers. HTTP statuses are answers and timeouts are not retried."""
    for attempt in range(FETCH_TRIES):
        try:
            r = request.get(url, timeout=15000, fail_on_status_code=False, max_redirects=0)
            r.body()  # the body is read here, so a cut body fails inside this try
            return r
        except Exception as exc:  # noqa: BLE001
            if "Timeout" in type(exc).__name__ or "Timeout" in str(exc)[:200] or attempt == FETCH_TRIES - 1:
                return None
    return None
SKIA_IMAGE_FORMATS = {"png", "jpg", "gif", "webp", "svg", "bmp"}  # unverified: @ha/shared SKIA_IMAGE_FORMATS
VIEWPORT = {"width": 1280, "height": 800}  # unverified: the sidebar's size depends on Pen's window
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
INJECT_DIST = "node_modules/@ha/browser-inject/dist/"

# Glue around Pen's functions (called by their bundle names). Prepare: the asset references (`Gqt`) and the
# embedded data: images `aot` saves (`PMn`, plus data: images inside inline SVG, which `JSe` resolves through
# the same callback). Convert: `IMn`'s document fonts, then `B7n` with `aot`'s options.
PREPARE = """function __penxImportPrepare(snapshot) {
  const refs = Gqt(snapshot);
  const data = PMn(snapshot.root);
  const svg = new Set();
  const walk = (n) => {
    if (n.svgSource && n.svgSource.includes("<image")) for (const h of HNt(n.svgSource)) if (h.startsWith("data:")) svg.add(h);
    for (const c of n.children || []) walk(c);
  };
  walk(snapshot.root);
  return { fonts: refs.fonts.map((f) => ({ url: f.url, cssFormat: f.cssFormat ?? null })), images: refs.images.map((i) => i.url),
           dataImages: [...new Set([...data, ...svg])] };
}"""
CONVERT = """async function __penxImportConvert(snapshot, imageUrls, embedded, fontUrls, fontNames) {
  const fonts = [];
  const byName = new Map();
  for (const d of w7n(snapshot.fontFaces ?? []).filter((d) => !TXe(d.family))) {
    const h = d.url.startsWith("data:") ? fontUrls[d.url] : fontUrls[cX(d.url, snapshot.url) ?? d.url] ?? d.url;
    if (!h) continue;
    let f = byName.get(d.family.toLowerCase());
    if (!f) { f = { name: d.family, styles: [] }; byName.set(d.family.toLowerCase(), f); fonts.push(f); }
    const w = Array.isArray(d.weight) ? d.weight[0] : d.weight;
    const style = { url: h, weight: w, italic: d.italic };
    if (Array.isArray(d.weight)) style.axes = [{ tag: "wght", start: d.weight[0], end: d.weight[1] }];
    f.styles.push(style);
  }
  const known = new Map(fontNames.map((n) => [n.toLowerCase(), n]));
  for (const f of fonts) if (!known.has(f.name.toLowerCase())) known.set(f.name.toLowerCase(), f.name);
  const r = await B7n(snapshot, {
    fontResolver: (family) => known.get(String(family).trim().toLowerCase()),
    resolveImageUrl: (c) => (c.startsWith("data:") ? embedded[c] : imageUrls[cX(c, snapshot.url) ?? c] ?? c),
    convertSvg: (c, u, d) => JSe(null, u ?? null, c, d, async (h) => embedded[h]),
    includeMetadata: false,
  });
  for (const w of r.warnings) {
    const m = /ReferenceError: ([\\w$]+) is not defined/.exec(w);
    if (m && !/^(?:iZ|we)$/.test(m[1])) throw new ReferenceError(`${m[1]} is not defined`);
  }
  return { nodes: r.nodes, warnings: r.warnings, fonts: fonts.filter((f) => f.styles.length > 0) };
}"""

ENCODE = """async ({pngs, max, quality}) => {
  const bitmaps = await Promise.all(pngs.map((b64) => createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], {type: "image/png"}))));
  const longest = Math.max(...bitmaps.map((b) => Math.max(b.width, b.height)));
  const scale = longest > max ? max / longest : 1;
  const out = [];
  for (const b of bitmaps) {
    const w = scale < 1 ? Math.round(b.width * scale) : b.width;
    const h = scale < 1 ? Math.max(1, Math.round(b.height * w / b.width)) : b.height;
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(b, 0, 0, w, h);
    const blob = await c.convertToBlob({type: "image/jpeg", quality});
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    out.push(btoa(s));
  }
  return out;
}"""


def is_local(url: str) -> bool:
    u = urlparse(url)
    if u.scheme == "file":
        return not network_file_url(url)  # a network share is another machine
    if u.scheme in ("data", "blob", "about"):
        return True
    if u.scheme in ("http", "https", "ws", "wss"):
        host = (u.hostname or "").lower()
        return host in LOCAL_HOSTS or host.endswith(".localhost")
    return False


def page_api_source(app: PenApp) -> str:
    """@ha/browser-inject's `PAGE_API_SOURCE` (it installs `window.__pencil`), read from the Pen install."""
    index = app.text(INJECT_DIST + "index.mjs")
    m = index and re.search(r'import \{ t as page_api_iife_default \} from "\./([\w.-]+\.mjs)"', index)
    mod = m and app.text(INJECT_DIST + m.group(1))
    lit = mod and re.search(r'var page_api_iife_default = ("(?:[^"\\]|\\.)*");', mod, re.S)
    if not lit:
        raise PenAppError(f"the browser page API is not in {INJECT_DIST} of the Pen app")
    return json.loads(lit.group(1).replace("\\'", "'"), strict=False)


def call(method: str, *args) -> str:
    """`pageApiCall`: `window.__pencil.<method>(<JSON args>)`."""
    return f"window.__pencil.{method}({', '.join(json.dumps(a) for a in args)})"


def sanitize_site(url: str) -> str:
    try:
        host = (urlparse(url).hostname or "").removeprefix("www.")
    except ValueError:
        return "site"
    return re.sub(r"[^a-z0-9.-]", "-", host, flags=re.I) or "site"


def describe(verb: str, target: str, selector: str | None) -> str:
    if target == "query":
        return f"{verb} the element matching `{selector}`"
    if target == "selection":
        return f"{verb} the selected element"
    return f"{verb} the full page"


def decode_data_uri(uri: str) -> tuple[bytes, str] | None:
    """(bytes, mime) of a data: URI, or None when it does not decode."""
    m = re.match(r"data:([^,]*?),(.*)$", uri, re.S)
    if not m:
        return None
    meta, payload = m.group(1), m.group(2)
    mime = meta.split(";")[0].strip().lower() or "text/plain"
    try:
        data = base64.b64decode(payload, validate=False) if ";base64" in meta.lower() else unquote(payload).encode()
    except ValueError:
        return None
    return (data, mime) if data else None


IMAGE_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp",
             "image/svg+xml": "svg", "image/avif": "avif", "image/bmp": "bmp", "image/x-icon": "ico",
             "image/vnd.microsoft.icon": "ico"}  # bee
FONT_EXT = {"font/woff2": "woff2", "application/font-woff2": "woff2", "font/woff": "woff", "application/font-woff": "woff",
            "application/x-font-woff": "woff", "font/ttf": "ttf", "font/otf": "otf", "application/x-font-ttf": "ttf",
            "font/sfnt": "ttf"}
CSS_FONT_FORMATS = {"woff2": "woff2", "woff": "woff", "truetype": "ttf", "opentype": "otf"}


def sniff_image(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[4:12] in (b"ftypavif", b"ftypavis"):
        return "avif"
    if data.startswith(b"BM"):
        return "bmp"
    if data.startswith(b"\x00\x00\x01\x00"):
        return "ico"
    head = data[:512].lstrip().lower()
    if head.startswith((b"<svg", b"<?xml")) and b"<svg" in data[:4096].lower():
        return "svg"
    return None


def sniff_font(data: bytes) -> str | None:  # Wqt
    head = data[:4]
    if head == b"wOF2":
        return "woff2"
    if head == b"wOFF":
        return "woff"
    if head == b"OTTO":
        return "otf"
    if head in (b"true", b"\x00\x01\x00\x00"):
        return "ttf"
    return None


def _ext_of(url: str) -> str | None:
    m = re.search(r"\.([a-z0-9]+)$", urlparse(url).path, re.I)
    return m.group(1).lower() if m else None


def import_file(folder: Path, file_name: str, data: bytes) -> Path:
    """`importFiles`: `name.ext`, else `name-1.ext`, ... unless an existing file holds the same bytes."""
    stem, ext = Path(file_name).stem, Path(file_name).suffix
    folder.mkdir(parents=True, exist_ok=True)
    candidate, counter = folder / file_name, 0
    while True:
        try:
            with open(candidate, "xb") as f:
                f.write(data)
            return candidate
        except FileExistsError:
            try:
                if candidate.is_file() and candidate.read_bytes() == data:
                    return candidate
            except OSError:
                pass
        counter += 1
        candidate = folder / f"{stem}-{counter}{ext}"


def hashed_asset(data: bytes, ext: str, folder: Path, relative_base: str) -> str:
    """`writeHashedAsset`: `<folder>/<sha1:16>.<ext>`; returns `<relative_base>/<file>`."""
    name = f"{hashlib.sha1(data).hexdigest()[:16]}.{ext}"
    target = folder / name
    if not target.exists():
        folder.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return f"{relative_base}/{name}"


def _new_id(taken: set[str]) -> str:
    alphabet = string.ascii_letters + string.digits
    while True:
        nid = "".join(random.choice(alphabet) for _ in range(5))
        if nid not in taken:
            taken.add(nid)
            return nid


def _ids(n, out: set[str]) -> set[str]:
    if isinstance(n, dict):
        if isinstance(n.get("id"), str):
            out.add(n["id"])
        for c in n.get("children") or []:
            _ids(c, out)
    return out


def _fresh_ids(n, taken: set[str]) -> None:
    """New nodes keep their ids unless the document already uses one."""
    if not isinstance(n, dict):
        return
    nid = n.get("id")
    if not isinstance(nid, str) or not nid or nid in taken:
        n["id"] = _new_id(taken)
    else:
        taken.add(nid)
    for c in n.get("children") or []:
        _fresh_ids(c, taken)


class _Target:
    def __init__(self, page):
        self.page = page
        self.cdp = None
        self.pick: dict | None = None

    def session(self):
        if self.cdp is None:
            self.cdp = self.page.context.new_cdp_session(self.page)
        return self.cdp


class Browser:
    """The integrated browser (the sidebar) and canvas browser nodes, as Playwright pages."""

    def __init__(self, runtime, pen, session, import_code):
        self.runtime = runtime
        self.pen = pen  # () -> PenApp
        self.session = session  # () -> Session | None
        self.import_code = import_code  # () -> PenCode
        self._ctx = None
        self._targets: dict[str | None, _Target] = {}
        self._api: str | None = None

    # ---- pages --------------------------------------------------------------------------------------
    def _context(self):
        if self._ctx is None:
            if self.runtime._browser is None:
                self.runtime._start()
            self._ctx = self.runtime._browser.new_context(viewport=VIEWPORT, service_workers="block",
                                                          accept_downloads=False)
            fence(self._ctx, is_local)
        return self._ctx

    def _node(self, node_id: str) -> dict | None:
        s = self.session()
        if s is None:
            return None
        stack = list(s.doc.get("children") or [])
        while stack:
            n = stack.pop()
            if isinstance(n, dict):
                if n.get("id") == node_id:
                    return n
                stack.extend(n.get("children") or [])
        return None

    def acquire(self, node_id: str | None) -> _Target:
        if node_id:
            node = self._node(node_id)
            if node is None or node.get("type") != "browser":
                raise ToolError(f'No browser node with id "{node_id}" in this document. Check the current canvas '
                                "browser ids and retry with the matching nodeId.")
        t = self._targets.get(node_id or None)
        if t is None or t.page.is_closed():
            t = _Target(self._context().new_page())
            self._targets[node_id or None] = t
            url = node.get("url") if node_id else None
            if isinstance(url, str) and url and is_local(url):
                try:
                    t.page.goto(url, wait_until="load", timeout=TIMEOUTS["load-page"] * 1000)
                except Exception:  # noqa: BLE001 - the node's page stays empty, as a failed load in Pen
                    pass
        return t

    @staticmethod
    def loaded(t: _Target) -> bool:
        return t.page.url not in ("", "about:blank")

    def sidebar_url(self) -> str | None:
        t = self._targets.get(None)
        return t.page.url if t is not None and not t.page.is_closed() and self.loaded(t) else None

    def api(self, t: _Target) -> None:
        """`ensurePageApi`."""
        if not t.page.evaluate("!!window.__pencil"):
            if self._api is None:
                self._api = page_api_source(self.pen())
            t.page.evaluate(self._api)

    def q(self, t: _Target, method: str, *args, default=None):
        try:
            return t.page.evaluate(call(method, *args))
        except Exception:  # noqa: BLE001 - Pen's `.catch(() => default)`
            return default

    # ---- the tool ---------------------------------------------------------------------------------------
    def call(self, args: dict) -> ToolResult:
        action = args.get("action")
        node_id = args.get("nodeId") or None
        if action not in ACTIONS:
            raise ToolError(f"Unknown browser action: {action}")
        where = f'browser node "{node_id}"' if node_id else "the integrated browser"
        t = self.acquire(node_id)
        if action == "load-page":
            url = str(args.get("url") or "").strip()
            if not url:
                raise ToolError("action 'load-page' requires a 'url'.")
            if not is_local(url):
                raise ToolError(f"penx loads local pages only (file: URLs, or http(s) on localhost, 127.0.0.1, [::1] "
                                f"or *.localhost); {url} is not one.")
            try:
                t.page.goto(url, wait_until="load", timeout=TIMEOUTS["load-page"] * 1000)
            except Exception as exc:  # noqa: BLE001
                raise ToolError(f"Failed to load {url}: {exc}") from None  # unverified: Pen's load error text
            t.pick = None
            title = t.page.title()
            return ToolResult(f"Loaded {t.page.url or url}{f' ({json.dumps(title)})' if title else ''} in {where}.")
        if not self.loaded(t):
            raise ToolError(f"{f'Browser node {json.dumps(node_id)}' if node_id else 'The integrated browser'} has no "
                            "page loaded. Use action 'load-page' with a url first.")
        t.page.set_default_timeout(TIMEOUTS[action] * 1000)
        if action == "cdp":
            method = str(args.get("method") or "").strip()
            if not method:
                raise ToolError("action 'cdp' requires a 'method'.")
            return self.cdp(t, method, args.get("params"))
        if action in ("import-to-canvas", "screenshot-to-canvas") and not args.get("pageId"):
            raise ToolError(f"action '{action}' requires a 'pageId', the page the result is added to. get_app_state "
                            "lists the pages.")
        target = args.get("target") or "full-page"
        selector = args.get("querySelector")
        try:
            self.prepare(t, target, selector)
            picked = (t.pick or {}).get("element") if t.pick else None
            is_element = bool(picked) and picked.get("tag") not in ("body", "html")
            if action == "import-to-canvas":
                root_id, warnings = self.import_to_canvas(t, args["pageId"])
                id_note = f' The imported frame\'s id is "{root_id}".' if root_id else ""
                warn_note = f" Warnings: {' '.join(warnings)}" if warnings else ""
                return ToolResult(f"{describe('Imported', target, selector)} onto the canvas as editable layers."
                                  f"{id_note}{warn_note}")
            if action == "screenshot-to-canvas":
                self.screenshot_to_canvas(t, "element" if is_element else "full-page", args["pageId"])
                return ToolResult(f"{describe('Added a screenshot of', target, selector)} to the canvas.")
            if action == "return-screenshot":
                images = self.capture_images(t, "element" if is_element else "full-page")
                if not images:
                    raise ToolError("No element is selected to screenshot." if is_element
                                    else "The page could not be captured.")
                encoded = self.encode_for_agent([png for png, _, _ in images])
                n = len(encoded)
                return ToolResult(f"{describe('Screenshot of', target, selector)} ({n} image{'' if n == 1 else 's'}).",
                                  encoded)
            parts = []  # return-element
            self.api(t)
            for kind in ("element", "styled-tree"):
                text = t.page.evaluate(f"window.__pencil ? {call('exportDom', kind)} : null")
                if isinstance(text, str) and text:
                    parts.append(text)
            if not parts:
                raise ToolError("No element is selected, or the selector matched nothing." if is_element
                                else "Could not read the page contents.")
            return ToolResult("\n\n".join(parts))
        finally:
            if target == "query":
                self.stop_picker(t)

    def prepare(self, t: _Target, target: str, selector) -> None:
        """`prepareAgentTarget`."""
        if target == "full-page":
            self.stop_picker(t)
            return
        if target == "selection":
            if t.pick is None:
                raise ToolError("No element is selected in the browser. Ask the user to pick one with the element "
                                "picker, or use target 'query' with a CSS selector.")
            return
        sel = str(selector or "").strip()
        if not sel:
            raise ToolError("target 'query' requires a 'querySelector' CSS selector.")
        self.api(t)
        try:
            pick = t.page.evaluate(f"window.__pencil ? window.__pencil.resetPicker().selectBySelector({json.dumps(sel)}) "
                                   ": null")
        except Exception:  # noqa: BLE001
            pick = None
        if not pick:
            raise ToolError(f"No element matched the CSS selector {json.dumps(sel)}.")
        t.pick = pick

    def stop_picker(self, t: _Target) -> None:
        t.pick = None
        try:
            t.page.evaluate("window.__pencil && window.__pencil.picker && window.__pencil.picker.cancel()")
        except Exception:  # noqa: BLE001
            pass

    # ---- cdp --------------------------------------------------------------------------------------------
    def cdp(self, t: _Target, method: str, params) -> ToolResult:
        domain = method.split(".")[0]
        if domain not in CDP_DOMAINS:
            raise ToolError(f"The {domain} CDP domain is not available to the browser tool. Available: "
                            f"{', '.join(CDP_DOMAINS)}.")
        if method in CDP_BLOCKED:
            raise ToolError(f"{method} is not available to the browser tool.")
        self.stop_picker(t)
        try:
            result = t.session().send(method, params if isinstance(params, dict) else {})
        except Exception as exc:  # noqa: BLE001
            sent = "" if isinstance(params, dict) and params else " (no params were sent)"
            raise ToolError(f"{method} failed: {_cdp_message(exc)}{sent}. Send the method's parameters in \"params\" "
                            "as the protocol defines them.") from None
        try:  # a command that started a navigation returns once the page has loaded
            t.page.wait_for_load_state("load", timeout=15000)
        except Exception:  # noqa: BLE001
            pass
        title = t.page.title()
        page = f"Page: {t.page.url}{f' ({json.dumps(title)})' if title else ''}"
        if method == "Page.captureScreenshot":
            data = (result or {}).get("data")
            if data:
                return ToolResult(f"{method} returned a screenshot. {page}", [base64.b64decode(data)])
            raise ToolError(f"{method} failed. It returned no screenshot. {page}")
        text = "{}" if result is None else json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        if len(text) > MAX_RESULT_CHARS:
            text = f"{text[:MAX_RESULT_CHARS]}\n… (result truncated at {MAX_RESULT_CHARS} characters)"
        return ToolResult(f"{text}\n{page}")

    # ---- captures ---------------------------------------------------------------------------------------
    def _max_css(self, t: _Target) -> int:
        dpr = self.q(t, "devicePixelRatio")
        return int(MAX_CAPTURE_DIMENSION // (dpr if isinstance(dpr, (int, float)) and dpr > 0 else 2))

    def _region(self, t: _Target, x, y, w, h, fmt: str = "png", quality: int | None = None) -> bytes:
        opts = {"format": fmt, "optimizeForSpeed": True, "captureBeyondViewport": True,
                "clip": {"x": x, "y": y, "width": w, "height": h, "scale": 1}}
        if quality is not None:
            opts["quality"] = quality
        return base64.b64decode(t.session().send("Page.captureScreenshot", opts)["data"])

    def _committed(self, t: _Target) -> dict:
        m = t.session().send("Page.getLayoutMetrics")
        inner = t.page.evaluate("({width: window.innerWidth, height: window.innerHeight})")
        vv = m["cssVisualViewport"]
        return {"width": min(inner["width"], vv["clientWidth"]), "height": min(inner["height"], vv["clientHeight"])}

    def _freeze(self, t: _Target, on: bool) -> None:
        try:
            if on:
                t.session().send("Animation.enable")
                t.session().send("Animation.setPlaybackRate", {"playbackRate": 0})
            else:
                t.session().send("Animation.setPlaybackRate", {"playbackRate": 1})
                t.session().send("Animation.disable")
        except Exception:  # noqa: BLE001 - Pen logs and goes on
            pass

    def capture_images(self, t: _Target, target: str) -> list[tuple[bytes, int, int]]:
        """`captureImages`: PNG slices of the full page, or the picked element."""
        self.api(t)
        if target == "element":
            try:
                rect = t.page.evaluate("window.__pencil && window.__pencil.picker ? "
                                       "window.__pencil.picker.getSelectedRect() : null")
            except Exception:  # noqa: BLE001
                rect = None
            if not rect or rect["width"] < 1 or rect["height"] < 1:
                return []
            max_css = self._max_css(t)
            w, h = min(-(-rect["width"] // 1), max_css), min(-(-rect["height"] // 1), max_css)
            self._freeze(t, True)
            try:
                return [(self._region(t, rect["x"], rect["y"], w, h), int(w), int(h))]
            finally:
                self._freeze(t, False)
        if self.q(t, "allowsVerticalScrolling") is False:
            v = t.page.evaluate("({x: window.scrollX, y: window.scrollY, width: window.innerWidth, "
                                "height: window.innerHeight})")
            committed, max_css = self._committed(t), self._max_css(t)
            w = min(-(-min(v["width"], committed["width"]) // 1), max_css)
            h = min(-(-min(v["height"], committed["height"]) // 1), max_css)
            self._freeze(t, True)
            try:
                return [(self._region(t, v["x"], v["y"], w, h), int(w), int(h))]
            finally:
                self._freeze(t, False)
        committed, max_css = self._committed(t), self._max_css(t)
        pre = t.session().send("Page.getLayoutMetrics")
        pre_size = pre.get("cssContentSize") or pre["contentSize"]
        original = self.q(t, "scrollPosition")
        sweep = min(pre_size["height"], FULL_PAGE_SLICE_HEIGHT * MAX_FULL_PAGE_SLICES)
        step = max(200, committed["height"], sweep / 32)
        y = 0.0
        while y < sweep:  # lazy content needs to be scrolled into view
            self.q(t, "settleScroll", 0, y)
            y += step
        if original:
            self.q(t, "scrollTo", original["x"], original["y"])
        self.q(t, "waitForRepaint")
        self.q(t, "settleScroll", 0, 0)
        self.q(t, "waitForRepaint")
        metrics = t.session().send("Page.getLayoutMetrics")
        size = metrics.get("cssContentSize") or metrics["contentSize"]
        content = self._content_bounds(t, size)
        slice_max = max(64, int(committed["height"]))
        images = []
        self._freeze(t, True)
        try:
            width = min(content["width"], max_css)
            height = min(content["height"], FULL_PAGE_SLICE_HEIGHT * MAX_FULL_PAGE_SLICES)
            dy = 0
            while dy < height:
                sh = min(slice_max, height - dy)
                images.append((self._region(t, content["x"], content["y"] + dy, width, sh), int(width), int(sh)))
                dy += slice_max
        finally:
            self._freeze(t, False)
        if original:
            self.q(t, "scrollTo", original["x"], original["y"])
        return images

    def _content_bounds(self, t: _Target, size: dict) -> dict:
        """`measureContentBounds`."""
        fallback = {"x": 0, "y": 0, "width": -(-size["width"] // 1), "height": -(-size["height"] // 1)}
        m = self.q(t, "measureContentEdges")
        if not m:
            return fallback
        x = min(max(0, int(m["left"] // 1)), size["width"])
        y = min(max(0, int(m["top"] // 1)), size["height"])
        w = -(-min(m["right"], size["width"]) // 1) - x
        h = -(-min(m["bottom"], size["height"]) // 1) - y
        return fallback if w < 1 or h < 1 else {"x": x, "y": y, "width": int(w), "height": int(h)}

    def encode_for_agent(self, pngs: list[bytes]) -> list[bytes]:
        """`encodeAgentScreenshots`: one scale for all slices (longest edge at most 1568), JPEG quality 80."""
        if self.runtime._page is None:
            self.runtime._start()
        out = self.runtime._page.evaluate(ENCODE, {"pngs": [base64.b64encode(p).decode("ascii") for p in pngs],
                                                   "max": MAX_AGENT_SCREENSHOT_DIM, "quality": 0.8})
        return [base64.b64decode(b) for b in out]

    # ---- canvas -------------------------------------------------------------------------------------------
    def _doc_session(self):
        s = self.session()
        if s is None:  # unverified: Pen's text when no canvas is open
            raise ToolError("No document is open. Open one with `open_canvas` or `start_task` first.")
        return s

    @staticmethod
    def _page(s, page_id: str) -> dict:
        """`Kce`."""
        for p in s.doc.get("children") or []:
            if isinstance(p, dict) and p.get("type") == "page" and p.get("id") == page_id:
                return p
        raise ToolError(f"There is no page '{page_id}'. get_app_state lists the pages.")

    def _place(self, s, page: dict, node: dict) -> None:
        """`findEmptySpaceOnCanvas(page, w, h, 40, "right")`, then insert at the end of its parent."""
        w = node.get("width") if isinstance(node.get("width"), (int, float)) else 0
        h = node.get("height") if isinstance(node.get("height"), (int, float)) else 0
        src = f"Print(FindEmptySpace({json.dumps(page['id'])}, {{width: {w}, height: {h}, padding: 40, direction: 'right'}}))"
        r = self.runtime.run(s.doc, src)
        if not r.get("ok"):
            raise ToolError("; ".join(r.get("errors") or ["penx could not find space on the page"]))
        spot = json.loads(r["printed"][0])
        node["x"], node["y"] = spot["x"], spot["y"]
        _fresh_ids(node, _ids(s.doc, set()))
        page.setdefault("children", []).append(node)
        s.dirty = True

    def screenshot_to_canvas(self, t: _Target, target: str, page_id: str) -> str:
        s = self._doc_session()
        page = self._page(s, page_id)
        images = self.capture_images(t, target)
        if not images:
            raise ToolError("No element is selected." if target == "element" else "The page could not be captured.")
        base = f"screenshot-{sanitize_site(t.page.url)}"
        folder = s.path.parent
        nodes = []
        for i, (png, w, h) in enumerate(images):
            name = f"{base}.png" if len(images) == 1 else f"{base}-{i + 1}.png"
            path = import_file(folder, name, png)
            nodes.append({"id": "", "type": "rectangle", "width": w, "height": h,
                          "fill": [{"type": "color", "color": "#ffffff"},
                                   {"type": "image", "url": _relative(path, folder), "mode": "cover"}]})
        title = t.page.title() or "Screenshot"
        if len(nodes) == 1:
            root = {**nodes[0], "name": title}
        else:
            root = {"id": "", "type": "frame", "name": title, "layout": "vertical", "width": max(w for _, w, _ in images),
                    "height": sum(h for _, _, h in images), "children": nodes}
        self._place(s, page, root)
        return root["id"]

    def import_to_canvas(self, t: _Target, page_id: str) -> tuple[str, list[str]]:
        s = self._doc_session()
        page = self._page(s, page_id)
        self.api(t)
        snapshot = t.page.evaluate(call("crawl"))
        if not isinstance(snapshot, dict) or not snapshot.get("root"):
            raise ToolError("Failed to import the page!")
        self._element_shots(t, snapshot)
        code = self.import_code()
        code.define("__penxImportPrepare", PREPARE)
        code.define("__penxImportConvert", CONVERT)
        prep = _pen(code, "__penxImportPrepare", snapshot)
        folder = s.path.parent
        site = sanitize_site(snapshot.get("url") or "")
        image_urls, font_urls = self._assets(t, prep, folder, site)
        warnings = []
        if snapshot.get("truncated"):
            warnings.append("The page was too large to capture fully — the import is truncated.")
        embedded = {}
        for uri in prep["dataImages"]:
            decoded = decode_data_uri(uri)
            if decoded is None:
                warnings.append("Discarded an invalid embedded image.")
                continue
            data, mime = decoded
            path = import_file(folder, f"embedded-image.{IMAGE_EXT.get(mime, 'png')}", data)
            embedded[uri] = _relative(path, folder)
        from ..export import font_index  # noqa: PLC0415

        names = [f["name"] for f in s.doc.get("fonts") or [] if isinstance(f, dict) and f.get("name")]
        names += [f["name"] for f in font_index(code) if isinstance(f, dict) and f.get("name")]
        out = _pen(code, "__penxImportConvert", snapshot, image_urls, embedded, font_urls, names)
        if not out["nodes"]:
            raise ToolError("DOM snapshot produced no nodes.")
        if out["fonts"]:  # IMn: the page's own fonts join the document's, by family name
            have = s.doc.get("fonts") if isinstance(s.doc.get("fonts"), list) else []
            seen = {str(f.get("name", "")).strip().lower() for f in have if isinstance(f, dict)}
            new = [f for f in out["fonts"] if f["name"].strip().lower() not in seen]
            s.doc["fonts"] = have + fonts.flat(new)  # written in the file's flat form ($8n)
        warnings += out["warnings"]
        root = out["nodes"][0]
        self._place(s, page, root)
        return root["id"], warnings

    def _element_shots(self, t: _Target, snapshot: dict) -> None:
        """`captureElementScreenshots`: canvases, videos and media the crawl could not read."""
        targets = []
        stack = [snapshot["root"]]
        while stack:
            n = stack.pop()
            if n.get("captureRect") and not n.get("imageSrc"):
                targets.append(n)
            stack.extend(reversed(n.get("children") or []))
        if not targets:
            return
        max_css = self._max_css(t)
        for n in targets:
            clip = n["captureRect"]
            if not clip or clip.get("w", 0) < 1 or clip.get("h", 0) < 1:
                continue
            isolated = self.q(t, "isolateForCapture", n.get("tag"), clip, default=False)
            try:
                if isolated:
                    self.q(t, "waitForRepaint")
                jpg = self._region(t, clip["x"], clip["y"], min(-(-clip["w"] // 1), max_css),
                                   min(-(-clip["h"] // 1), max_css), "jpeg", 90)
                n["imageSrc"] = "data:image/jpeg;base64," + base64.b64encode(jpg).decode("ascii")
            except Exception:  # noqa: BLE001 - the node imports as a placeholder
                pass
            finally:
                if isolated:
                    self.q(t, "restoreAfterCapture")

    def _assets(self, t: _Target, prep: dict, folder: Path, site: str) -> tuple[dict, dict]:
        """`collectAssets` + `persistCaptureAssets`: download the page's images and fonts (local URLs only)."""
        image_urls, font_urls = {}, {}
        request = self._context().request
        for f in prep["fonts"]:
            got = self._fetch(request, f["url"])
            if got is None:
                continue
            data, mime = got
            ext = sniff_font(data) or FONT_EXT.get(mime) or CSS_FONT_FORMATS.get(str(f.get("cssFormat") or "").lower()) \
                or _ext_of(f["url"])
            if ext not in ("woff2", "woff", "ttf", "otf"):
                continue
            font_urls[f["url"]] = hashed_asset(data, ext, folder / "fonts" / site, f"fonts/{site}")
        for url in prep["images"]:
            got = self._fetch(request, url)
            if got is None:
                continue
            data, mime = got
            ext = sniff_image(data) or IMAGE_EXT.get(mime) or _ext_of(url) or "png"
            ext = "jpg" if ext == "jpeg" else ext
            if ext not in SKIA_IMAGE_FORMATS:
                png = self._decode_in_page(t, data, f"image/{ext}")
                if png is not None:
                    data, ext = png, "png"
            image_urls[url] = hashed_asset(data, ext, folder / "images" / site, f"images/{site}")
        return image_urls, font_urls

    @staticmethod
    def _fetch(request, url: str) -> tuple[bytes, str] | None:
        if url.startswith("data:"):
            return decode_data_uri(url)
        for _ in range(MAX_REDIRECTS + 1):
            if not is_local(url):
                return None  # penx makes no remote calls, also not through a local redirect
            r = _get(request, url)  # redirects are followed here, one checked hop at a time
            if r is None:
                return None
            location = r.headers.get("location")
            if 300 <= r.status < 400 and location:
                url = urljoin(url, location)
                continue
            break
        else:
            return None
        if not r.ok:
            return None
        body = r.body()
        return (body, r.headers.get("content-type", "").split(";")[0].strip().lower()) if body else None

    def _decode_in_page(self, t: _Target, data: bytes, mime: str) -> bytes | None:
        r = self.q(t, "decodeImage", {"bytes": base64.b64encode(data).decode("ascii"), "mime": mime})
        if isinstance(r, dict) and r.get("png") and r.get("width", 0) > 0 and r.get("height", 0) > 0:
            return base64.b64decode(r["png"])
        return None

    def close(self) -> list[str]:
        """Close the browser context. If it will not close it stays owned here (a later close retries it) and
        the reason is returned."""
        if self._ctx is not None:
            try:
                self._ctx.close()
            except Exception as exc:  # noqa: BLE001
                return [f"integrated browser context: {type(exc).__name__}: {exc}"]
        self._ctx = None
        self._targets.clear()
        return []


def _relative(path: Path, folder: Path) -> str:
    """Files next to the document are referenced relative to it (unverified: Pen keeps a file URI in memory and
    relativizes it when it saves)."""
    try:
        return path.relative_to(folder).as_posix()
    except ValueError:
        return path.as_uri()


def _cdp_message(exc: Exception) -> str:
    text = str(exc)
    m = re.search(r"Protocol error \([^)]*\): (.*)", text)
    return m.group(1) if m else text


def _pen(code: PenCode, entry: str, *args):
    r = code.call(entry, *args)
    if not r.get("ok"):
        raise ToolError(f"Failed to import the page! {r.get('name')}: {r.get('message')}")
    return r["value"]


__all__ = ["Browser", "is_local", "page_api_source"]
