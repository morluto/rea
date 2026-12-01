"""The pen.dev app as `penx serve` presents it to an agent: the MCP tools and the open canvas.

Pen's desktop app answers MCP tool calls from its editor (out/editor/assets/index.js, handlers registered
as "get-app-state", "read-skill", "get-style", "open-canvas", "start-task", line 5839) and starts its MCP
server binary with flags (node_modules/@ha/mcp/dist/index.mjs): `--enable_start_task`,
`--enable_open_canvas`, `--disable_save_tool` (and `--enable_spawn_agents`, which penx does not serve).
penx takes the same switches. Tool definitions are Pen's (mcp-tools.json); tools are listed by name.

Ported here: get_app_state `iOn`/`oOn`/`lOn`/`cOn`/`dOn`/`pOn` (the desktop editor's text, which the
recorded answer results/live/default-get_app_state.json matches), `ROn` (start_task), `NOn`/`upt`/`dpt`
(open_canvas), `IOn` (document file name) and `createDocumentInFolder` (out/new-document.js).
Run from the Pen install instead of ported: get_style (`cpt` and its data, via pen.PenCode) and the skill
files (pen.PenApp.read_skill_file).

The `browser` tool (penx/tools/browser.py) is listed only with `--enable_browser` (penx's own switch: Pen
always lists it, but penx loads local pages only). Its integrated browser stands in for the sidebar: the
sidebar counts as open once `start_task` opened it (type "browser") or a call without `nodeId` used it.

penx has no viewport, no selection and no pen.dev account: every top-level node is reported "[user visible]"
(unverified), "No nodes are selected", no element selected in the browser, and "Signed in to pen.dev: no". The reusable-component count covers the open document only; Pen also counts documents it
has open as imports (unverified difference for documents with `imports`).
"""
from __future__ import annotations

import json
import unicodedata
from pathlib import Path
from urllib.parse import unquote, urlparse

from .. import schema
from ..pen import PenApp, PenAppError, PenCode, enclosing_function
from ..penio import PenLoadError
from .browser import TIMEOUTS, Browser
from .execute import TOOLS, Runtime, Session, ToolError, ToolResult, _walk

NEW_DOCUMENT_FILE_NAME = "untitled.pen"  # @ha/shared NEW_DOCUMENT_FILE_NAME
NO_DOCUMENT = ('\n- No document is open. This is a chat without a canvas, and there is nothing to read or select yet.'
               '\n- On the first message `start_task` decides what happens next through `type`. Later, `open_canvas` '
               'opens a canvas with "new" or "existing" once the task needs one, and the `browser` tool opens the '
               'browser sidebar.\n- The `type` of `start_task`:\n  - "new": the task designs something. A new document '
               'opens on the canvas next to this chat. Name it with `canvasName`.\n  - "existing": the user named a '
               '.pen document to work on. Pass its URI as `canvasUri`.\n  - "browser": the task only works with '
               'websites, like browsing, researching or testing a page, and puts nothing on the canvas.\n  - "chat": '
               "the task needs no canvas or browser. Don't call the canvas tools then.")
BROWSER_TEXT = ("The browser sidebar is open. Drive it with the `browser` tool, without `nodeId`. If browser is not "
                "supported and you dont have the `browser` tool, nothing happened.")


def document_file_name(canvas_name) -> str | None:
    """Pen's `IOn`: a kebab-case `<name>.pen` from `canvasName` (letters and numbers kept, at most 60)."""
    if canvas_name is None:
        return None
    s = unicodedata.normalize("NFC", str(canvas_name)).lower()
    if s.endswith(".pen"):
        s = s[:-4]
    out, dash = [], False
    for ch in s:
        if unicodedata.category(ch)[0] in "LN":
            out.append(ch)
            dash = False
        elif not dash:
            out.append("-")
            dash = True
    s = "".join(out).strip("-")
    s = s[:60].rstrip("-")
    return f"{s}.pen" if s else None


def empty_document() -> str:
    """out/new-document.js `emptyDocumentContent`: `JSON.stringify({version, children: []}, null, 2)`."""
    return json.dumps({"version": schema.DOCUMENT_VERSION, "children": []}, indent=2)


def create_document_in_folder(folder: Path, file_name: str = NEW_DOCUMENT_FILE_NAME) -> Path:
    """out/new-document.js `createDocumentInFolder`: `name.pen`, else `name-2.pen`, `name-3.pen`, ...
    created exclusively so an existing file is never overwritten."""
    p = Path(file_name)
    stem, ext = p.stem, p.suffix
    counter = 0
    while True:
        candidate = folder / (file_name if counter == 0 else f"{stem}-{counter + 1}{ext}")
        try:
            with open(candidate, "x", encoding="utf-8", newline="") as f:
                f.write(empty_document())
            return candidate
        except FileExistsError:
            counter += 1


def uri_to_path(uri: str) -> Path:
    if uri.startswith("file:"):
        parsed = urlparse(uri)
        path = unquote(parsed.path)
        if len(path) >= 3 and path[0] == "/" and path[2] == ":":
            path = path[1:]
        return Path(path)
    return Path(unquote(uri))


class App:
    def __init__(self, file: str | Path | None = None, runtime: Runtime | None = None, *,
                 pen_app: str | Path | None = None, workspace: str | Path | None = None,
                 enable_start_task: bool = False, enable_open_canvas: bool = False,
                 disable_save_tool: bool = False, enable_browser: bool = False):
        self.runtime = runtime or Runtime()
        self.workspace = Path(workspace) if workspace else Path.cwd()
        self._chosen_workspace = workspace  # Export's base when given; else the document's folder (Pen's default)
        self.flags = {"start_task": enable_start_task, "open_canvas": enable_open_canvas,
                      "save": not disable_save_tool, "browser": enable_browser}
        self._pen_app_arg = pen_app
        self._pen: PenApp | None = None
        self._code: PenCode | None = None
        self._export_code: PenCode | None = None
        self._import_code: PenCode | None = None
        self._browser: Browser | None = None
        self._sidebar_open = False
        self.session: Session | None = self._open(file) if file is not None else None

    def _open(self, path) -> Session:
        return Session(path, self.runtime, workspace=self._chosen_workspace, pen_code=self.export_code)

    def export_code(self) -> PenCode:
        """Pen's code writer for Export, kept apart from get_style's declarations."""
        if self._export_code is None:
            self._export_code = PenCode(self.pen(), self.runtime.call_pen)
        return self._export_code

    def import_code(self) -> PenCode:
        """Pen's DOM-snapshot import, kept apart from the other declarations; it may run for 300 s (`zOn`)."""
        if self._import_code is None:
            self._import_code = PenCode(self.pen(), lambda c, e, a, m=None: self.runtime.call_pen(
                c, e, a, m, timeout=TIMEOUTS["import-to-canvas"]))
        return self._import_code

    def browser(self) -> Browser:
        if self._browser is None:
            self._browser = Browser(self.runtime, self.pen, lambda: self.session, self.import_code)
        return self._browser

    # ---- catalog -----------------------------------------------------------------------------------
    def tool_names(self) -> list[str]:
        return [t["name"] for t in TOOLS["tools"] if self.flags.get(t["name"], True)]

    def tools(self) -> list[dict]:
        names = set(self.tool_names())
        return [t for t in TOOLS["tools"] if t["name"] in names]

    # ---- Pen install --------------------------------------------------------------------------------
    def pen(self) -> PenApp:
        if self._pen is None:
            self._pen = PenApp.locate(self._pen_app_arg)
        return self._pen

    def _style(self, args: dict) -> str:
        if self._code is None:
            self._code = PenCode(self.pen(), self.runtime.call_pen)
        entry = enclosing_function(self.pen().bundle(), "# Available Styles")
        if entry is None:
            raise PenAppError("get_style's code was not found in the Pen bundle")
        r = self._code.call(entry, args)
        if not r.get("ok"):
            raise ToolError(r.get("message") if r.get("isError") else "Failed to get style")
        return r["value"]

    # ---- get_app_state ------------------------------------------------------------------------------
    def app_state(self) -> str:
        s = self.session
        if s is None:
            canvas = NO_DOCUMENT
        else:
            pages = [p for p in s.doc.get("children", []) if isinstance(p, dict) and p.get("type") == "page"]
            active = pages[0] if pages else None  # Pen opens a file on its first page
            page_text = ", ".join(f"`{p.get('id')}`" + (f": {p['name']}" if p.get("name") else "")
                                  + (" [active]" if p is active else "") for p in pages)
            top = active.get("children", []) if active else []
            if not top:
                top_text = "The page is empty (no top-level nodes)"
            else:
                rows = [f"`{n.get('id')}` ({n.get('type')}): {n.get('name') or n.get('id')} [user visible]"
                        for n in top[:10]]
                if len(top) > 10:
                    rows.append(f"... +{len(top) - 10} others")
                top_text = ", ".join(rows)
            reusable = sum(1 for n in _walk(s.doc) if n.get("reusable"))
            canvas = (f"\n- Currently active canvas editor URI: `{s.uri}`\n- Pages: {page_text}"
                      "\n- Selected nodes on the active page: No nodes are selected"
                      f"\n- Top-level nodes of the active page: {top_text}\n- Reusable components: {reusable}")
        return ("# Current App State\n\nUse your best judgement based on the app state whether the user task relates "
                "to the canvas, the browser or both.\n\n## Canvas Editor\n" + canvas
                + "\n\n## Browser Sidebar\n\n" + self._sidebar_state()
                + "\n- To drive a canvas browser directly, pass its node id as \"nodeId\" on every browser tool call."
                "\n\n## Account\n- Signed in to pen.dev: no"
                "\n\n## Capabilities\n- Generate: unavailable until the user signs in to pen.dev. Create images "
                "with your own tools instead.")

    def _sidebar_state(self) -> str:
        """Pen's `hOn`."""
        if not self._sidebar_open:
            return "- The browser sidebar is closed."
        url = self._browser.sidebar_url() if self._browser is not None else None
        return (f"- Currently loaded URL: {f'`{url}`' if url else 'no URL loaded in the browser'}"
                "\n- Selected element path in the browser: no element selected in the browser")

    # ---- open_canvas / start_task -------------------------------------------------------------------
    @staticmethod
    def _target(args: dict):
        """Pen's `upt`."""
        kind = args.get("type")
        if kind == "new":
            return ("new", document_file_name(args.get("canvasName")))
        if kind == "existing":
            if not args.get("canvasUri"):
                raise ToolError('type "existing" needs canvasUri, the URI of the .pen document to open.')
            return ("existing", args["canvasUri"])
        if kind in ("chat", "browser", None):
            return None
        raise ToolError(f"Unknown type: {json.dumps(kind)}")

    def _attach(self, target) -> str:
        """Pen's `dpt`: open the document, or say it could not be opened."""
        kind, value = target
        if kind == "new":
            self.workspace.mkdir(parents=True, exist_ok=True)
            path = create_document_in_folder(self.workspace, value or NEW_DOCUMENT_FILE_NAME)
        else:
            path = uri_to_path(value)
        uri = path.resolve().as_uri()
        try:
            self.session = self._open(path)
        except (PenLoadError, OSError):
            raise ToolError(f"{uri} could not be opened, so there is no canvas to work on. Don't change the document. "
                            "Tell the user it failed to open.") from None
        return f"The canvas is open on `{self.session.uri}`."

    def open_canvas(self, args: dict) -> str:
        if self.session is not None:
            return "This chat already has a canvas. Read it with `get_app_state`."
        target = self._target(args)
        if target is None:
            raise ToolError('type must be "new" or "existing".')
        return (f"{self._attach(target)} Before reading or changing it, load `pen-schema.md` and `execute.md` with "
                "`read_skill`, unless you already have them.")

    def start_task(self, args: dict) -> str:
        parts = []
        target = None if self.session is not None else self._target(args)
        if target is not None:
            parts.append(self._attach(target))
        if args.get("type") == "browser":
            if self.flags["browser"]:
                self._sidebar_open = True
            parts.append(BROWSER_TEXT)
        skills = args.get("skills") or []
        for path in dict.fromkeys(skills):
            try:
                parts.append(f"<path>{path}</path>\n<content>{self.pen().read_skill_file(path)}</content>")
            except (PenAppError, OSError, UnicodeDecodeError):
                parts.append(f"<path>{path}</path>\nNot found. Use a path from the SKILL.md quick reference.")
        if args.get("style"):
            parts.append(self._style({}))
        return "\n\n".join(parts) or "Nothing loaded."

    # ---- dispatch -----------------------------------------------------------------------------------
    def call(self, name: str, args: dict) -> ToolResult:
        if name not in self.tool_names():
            return ToolResult(f"Unknown tool '{name}'", is_error=True)
        try:
            if name == "get_app_state":
                return ToolResult(self.app_state())
            if name in ("execute", "save"):
                if self.session is None:  # unverified: Pen's text for a chat without a canvas
                    raise ToolError("No document is open. Open one with `open_canvas` or `start_task` first.")
                return self.session.call(name, args)
            if name == "read_skill":
                path = args.get("path")
                return ToolResult(self.pen().read_skill_file("SKILL.md" if path is None else path))
            if name == "get_style":
                return ToolResult(self._style(args))
            if name == "open_canvas":
                return ToolResult(self.open_canvas(args))
            if name == "start_task":
                return ToolResult(self.start_task(args))
            if name == "browser":
                # Pen routes the call by `uri` to the editor window holding that document; penx holds one.
                # Without a document (a browser-only chat) there is no canvas to mix up, so any uri goes.
                if self.session is not None:
                    self.session._check_uri(args)
                if not args.get("nodeId"):
                    self._sidebar_open = True
                return self.browser().call(args)
        except (ToolError, PenAppError) as exc:
            return ToolResult(str(exc), is_error=True)
        return ToolResult(f"Unknown tool '{name}'", is_error=True)

    def close(self) -> list[str]:
        """Release the browser pieces; returns why any of them could not be closed (they stay owned)."""
        failed = self._browser.close() if self._browser is not None else []
        return failed + self.runtime.close()
