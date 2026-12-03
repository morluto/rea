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

import copy
import json
import secrets
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlparse

from .. import guides, patch, schema, styles
from ..pen import PenApp, PenAppError, PenCode, enclosing_function
from ..penio import PenLoadError
from .browser import TIMEOUTS, Browser
from .execute import TOOLS, Runtime, Session, ToolError, ToolResult, _walk


@dataclass
class PendingChange:
    """A staged AI edit awaiting user review/approval (roadmap M7)."""
    id: str
    uri: str
    description: str
    before_doc: dict
    after_doc: dict
    diff_ops: list[dict]
    response_text: str


def _index_nodes(doc: dict) -> dict[str, tuple[dict, str | None]]:
    """Map `node_id -> (node_dict, parent_id)` across all pages."""
    out: dict[str, tuple[dict, str | None]] = {}

    def walk(node: dict, parent_id: str | None) -> None:
        nid = node.get("id")
        if isinstance(nid, str) and nid:
            out[nid] = (node, parent_id)
        for c in node.get("children") or []:
            if isinstance(c, dict):
                walk(c, nid if isinstance(nid, str) else parent_id)

    for p in doc.get("children") or []:
        if isinstance(p, dict):
            walk(p, None)
    return out


def _subtree_ids(doc: dict, roots: set[str]) -> set[str]:
    allowed: set[str] = set()

    def collect(node: dict, inside: bool) -> None:
        nid = node.get("id")
        now_in = inside or (isinstance(nid, str) and nid in roots)
        if now_in and isinstance(nid, str) and nid:
            allowed.add(nid)
        for c in node.get("children") or []:
            if isinstance(c, dict):
                collect(c, now_in)

    for p in doc.get("children") or []:
        if isinstance(p, dict):
            collect(p, False)
    return allowed


def _out_of_scope_edits(before_doc: dict, after_doc: dict, selected: list[str]) -> list[str]:
    """Return node IDs modified/inserted/deleted outside the subtrees of `selected`."""
    sel_set = set(selected)
    allowed_before = _subtree_ids(before_doc, sel_set)
    allowed_after = _subtree_ids(after_doc, sel_set)
    idx_before = _index_nodes(before_doc)
    idx_after = _index_nodes(after_doc)

    def own_props(n: dict) -> dict:
        return {k: v for k, v in n.items() if k != "children"}

    violations: list[str] = []
    # Modified or deleted existing nodes
    for nid, (old_n, old_parent) in idx_before.items():
        if nid in allowed_before:
            continue
        if nid not in idx_after:
            violations.append(nid)
        else:
            new_n, new_parent = idx_after[nid]
            if own_props(old_n) != own_props(new_n) or old_parent != new_parent:
                violations.append(nid)
            else:
                # Check if direct child list changed outside allowed subtrees (reordering/inserting outside selection)
                old_kids = [c.get("id") for c in (old_n.get("children") or []) if isinstance(c, dict)]
                new_kids = [c.get("id") for c in (new_n.get("children") or []) if isinstance(c, dict)]
                if old_kids != new_kids:
                    # Inserting/deleting a selected child itself is only allowed if its parent is selected
                    changed_kids = set(old_kids) ^ set(new_kids)
                    if not changed_kids or any(k not in allowed_before and k not in allowed_after for k in changed_kids):
                        violations.append(nid)
    # Newly created nodes whose parent is outside the allowed subtree
    for nid, (_new_n, new_parent) in idx_after.items():
        if nid not in idx_before and nid not in allowed_after:
            if new_parent not in allowed_after:
                violations.append(nid)
    return sorted(set(violations))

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
    from ..paths import local_path  # noqa: PLC0415

    p = local_path(uri)
    if p is None:
        raise ToolError(f"Refusing network or non-local canvas path: {uri!r}")
    return p


class App:
    def __init__(self, file: str | Path | None = None, runtime: Runtime | None = None, *,
                 pen_app: str | Path | None = None, workspace: str | Path | None = None,
                 enable_start_task: bool = False, enable_open_canvas: bool = False,
                 disable_save_tool: bool = False, enable_browser: bool = False,
                 selection_only: bool = False, review_mode: bool = False,
                 allow_multi_canvas: bool = False):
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
        # M7 multi-canvas, live viewer selection/viewport, selection-only guard, and staged review
        self.sessions: dict[str, Session] = {}
        self.active_uri: str | None = None
        self.allow_multi_canvas = allow_multi_canvas
        self.selection_only = selection_only
        self.review_mode = review_mode
        self._preview = None
        self._selected: list[str] = []
        self._active_page_id: str | None = None
        self._viewport: dict | None = None
        self._pending: dict[str, PendingChange] = {}
        if file is not None:
            self.session = self._open(file)

    @property
    def session(self) -> Session | None:
        return self.sessions.get(self.active_uri) if self.active_uri else None

    @session.setter
    def session(self, s: Session | None) -> None:
        if s is None:
            self.active_uri = None
        else:
            self.sessions[s.uri] = s
            self.active_uri = s.uri

    def bind_preview(self, preview) -> None:
        self._preview = preview
        if preview is not None and hasattr(preview, "set_review_provider"):
            preview.set_review_provider(self)

    def set_selection(self, node_ids: list[str], *, page_id: str | None = None) -> None:
        self._selected = [str(x) for x in node_ids]
        if page_id is not None:
            self._active_page_id = page_id
        if self._preview is not None:
            self._preview.update_client_state({"selected": list(self._selected),
                                               **({"pageId": page_id} if page_id is not None else {})})

    def set_viewport(self, viewport: dict | None) -> None:
        self._viewport = viewport
        if self._preview is not None:
            self._preview.update_client_state({"viewport": viewport})

    def set_selection_lock(self, enabled: bool) -> None:
        self.selection_only = bool(enabled)
        if self._preview is not None:
            self._preview.update_client_state({"selectionLock": self.selection_only})

    def switch_canvas(self, uri_or_path: str | Path) -> Session:
        key = str(uri_or_path)
        if key in self.sessions:
            self.active_uri = key
        else:
            p = uri_to_path(key).resolve().as_uri()
            if p not in self.sessions:
                raise ToolError(f"No open canvas matches {uri_or_path!r}")
            self.active_uri = p
        if self._preview is not None:
            self._preview.publish(self.session)
        return self.sessions[self.active_uri]

    def _ui_state(self) -> tuple[list[str], str | None, dict | None]:
        if self._preview is not None:
            st = self._preview.get_client_state()
            sel = st.get("selected") if st.get("selected") is not None else self._selected
            pid = st.get("pageId") if st.get("pageId") is not None else self._active_page_id
            vp = st.get("viewport") if st.get("viewport") is not None else self._viewport
            return list(sel), pid, vp
        return list(self._selected), self._active_page_id, self._viewport

    def pending_summary(self) -> dict:
        return {
            "pending": [
                {
                    "id": c.id,
                    "uri": c.uri,
                    "description": c.description,
                    "opsCount": len(c.diff_ops),
                    "ops": c.diff_ops,
                }
                for c in self._pending.values()
            ]
        }

    def approve_change(self, change_id: str) -> dict:
        ch = self._pending.get(change_id)
        if ch is None:
            raise ToolError(f"No pending change with id {change_id!r}")
        sess = self.sessions.get(ch.uri) or self.session
        if sess is None:
            raise ToolError(f"Session for {ch.uri} is no longer open")
        try:
            next_doc = patch.apply(sess.doc, ch.diff_ops)
        except patch.PatchError as exc:
            raise ToolError(f"Could not apply staged change {change_id!r} onto modified document: {exc}") from None
        self._pending.pop(change_id, None)
        sess.commit_doc(next_doc, label=ch.description)
        if self._preview is not None:
            self._preview.publish(sess)
        return {"ok": True, "id": ch.id, "appliedOps": len(ch.diff_ops)}

    def reject_change(self, change_id: str) -> dict:
        ch = self._pending.pop(change_id, None)
        if ch is None:
            raise ToolError(f"No pending change with id {change_id!r}")
        return {"ok": True, "id": ch.id, "discarded": True}

    def _open(self, path) -> Session:
        return Session(path, self.runtime, workspace=self._chosen_workspace)

    def export_code(self) -> PenCode:
        """Optional legacy Pen code writer (only used when explicitly requested)."""
        if self._export_code is None:
            self._export_code = PenCode(self.pen(), self.runtime.call_pen)
        return self._export_code

    def import_code(self) -> PenCode:
        """Optional legacy Pen DOM-snapshot import (unused by standalone Browser)."""
        if self._import_code is None:
            self._import_code = PenCode(self.pen(), lambda c, e, a, m=None: self.runtime.call_pen(
                c, e, a, m, timeout=TIMEOUTS["import-to-canvas"]))
        return self._import_code

    def browser(self) -> Browser:
        if self._browser is None:
            self._browser = Browser(self.runtime, None, lambda: self.session, None)
        return self._browser

    # ---- catalog -----------------------------------------------------------------------------------
    def tool_names(self) -> list[str]:
        return [t["name"] for t in TOOLS["tools"] if self.flags.get(t["name"], True)]

    def tools(self) -> list[dict]:
        names = set(self.tool_names())
        return [t for t in TOOLS["tools"] if t["name"] in names]

    # ---- Pen install (optional, only when --pen-app is explicitly provided) -------------------------
    def pen(self) -> PenApp:
        if self._pen is None:
            self._pen = PenApp.locate(self._pen_app_arg)
        return self._pen

    def _read_skill(self, path: str) -> str:
        if self._pen_app_arg is not None:
            return self.pen().read_skill_file(path)
        try:
            return guides.read_guide(path)
        except guides.GuideError as exc:
            raise ToolError(str(exc)) from None

    def _style(self, args: dict) -> str:
        if self._pen_app_arg is not None:
            if self._code is None:
                self._code = PenCode(self.pen(), self.runtime.call_pen)
            entry = enclosing_function(self.pen().bundle(), "# Available Styles")
            if entry is None:
                raise PenAppError("get_style's code was not found in the Pen bundle")
            r = self._code.call(entry, args)
            if not r.get("ok"):
                raise ToolError(r.get("message") if r.get("isError") else "Failed to get style")
            return r["value"]
        try:
            return styles.get_style(args)
        except styles.StyleError as exc:
            raise ToolError(str(exc)) from None

    # ---- get_app_state ------------------------------------------------------------------------------
    def app_state(self) -> str:
        s = self.session
        if s is None:
            canvas = NO_DOCUMENT
        else:
            selected_ids, active_pid, vp = self._ui_state()
            pages = [p for p in s.doc.get("children", []) if isinstance(p, dict) and p.get("type") == "page"]
            active = next((p for p in pages if p.get("id") == active_pid), pages[0] if pages else None)
            page_text = ", ".join(f"`{p.get('id')}`" + (f": {p['name']}" if p.get("name") else "")
                                  + (" [active]" if p is active else "") for p in pages)
            # Live selected nodes on active page / doc
            idx = _index_nodes(s.doc)
            sel_rows = []
            for sid in selected_ids:
                hit = idx.get(sid)
                if hit is not None:
                    n = hit[0]
                    sel_rows.append(f"`{sid}` ({n.get('type')}): {n.get('name') or sid}")
            sel_text = ", ".join(sel_rows) if sel_rows else "No nodes are selected"

            top = active.get("children", []) if active else []
            if not top:
                top_text = "The page is empty (no top-level nodes)"
            else:
                boxes = None
                if isinstance(vp, dict):
                    from ..layout import compute_layout  # noqa: PLC0415

                    try:
                        boxes = compute_layout(s.doc, base=s.path.parent)
                    except Exception:  # noqa: BLE001
                        boxes = None

                def is_visible(n: dict) -> bool:
                    if not isinstance(vp, dict):
                        return True
                    vx, vy = float(vp.get("x") or 0), float(vp.get("y") or 0)
                    vw, vh = float(vp.get("width") or 0), float(vp.get("height") or 0)
                    if vw <= 0 or vh <= 0:
                        return True
                    b = boxes.get(n.get("id")) if boxes else None
                    nx = float(b["x"]) if b else float(n.get("x") or 0)
                    ny = float(b["y"]) if b else float(n.get("y") or 0)
                    nw = float(b["width"]) if b else float(n.get("width") or 0 if isinstance(n.get("width"), (int, float)) else 100)
                    nh = float(b["height"]) if b else float(n.get("height") or 0 if isinstance(n.get("height"), (int, float)) else 100)
                    return nx < vx + vw and vx < nx + max(1.0, nw) and ny < vy + vh and vy < ny + max(1.0, nh)

                rows = [
                    f"`{n.get('id')}` ({n.get('type')}): {n.get('name') or n.get('id')}"
                    + (" [user visible]" if is_visible(n) else "")
                    for n in top[:10]
                ]
                if len(top) > 10:
                    rows.append(f"... +{len(top) - 10} others")
                top_text = ", ".join(rows)
            reusable = sum(1 for n in _walk(s.doc) if n.get("reusable"))
            extra_lines = ""
            if len(self.sessions) > 1:
                others = ", ".join(f"`{u}`" + (" [active]" if u == self.active_uri else "") for u in self.sessions)
                extra_lines += f"\n- Open canvases: {others}"
            if self.selection_only:
                extra_lines += "\n- Selection scope lock: enabled (only selected node subtrees may be edited)"
            if self._pending:
                extra_lines += f"\n- Pending review changes: {len(self._pending)}"
            canvas = (f"\n- Currently active canvas editor URI: `{s.uri}`\n- Pages: {page_text}"
                      f"\n- Selected nodes on the active page: {sel_text}"
                      f"\n- Top-level nodes of the active page: {top_text}\n- Reusable components: {reusable}"
                      f"{extra_lines}")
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
        if self.session is not None and not self.allow_multi_canvas:
            return "This chat already has a canvas. Read it with `get_app_state`."
        target = self._target(args)
        if target is None:
            raise ToolError('type must be "new" or "existing".')
        if target[0] == "existing":
            cand_uri = uri_to_path(target[1]).resolve().as_uri()
            if cand_uri in self.sessions:
                self.active_uri = cand_uri
                if self._preview is not None:
                    self._preview.publish(self.session)
                return f"Switched active canvas to `{cand_uri}`."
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
                parts.append(f"<path>{path}</path>\n<content>{self._read_skill(path)}</content>")
            except (ToolError, PenAppError, OSError, UnicodeDecodeError):
                parts.append(f"<path>{path}</path>\nNot found. Use a path from the SKILL.md quick reference.")
        if args.get("style"):
            parts.append(self._style({}))
        return "\n\n".join(parts) or "Nothing loaded."

    def _route_session(self, args: dict) -> Session:
        uri = args.get("uri")
        if isinstance(uri, str) and uri in self.sessions:
            return self.sessions[uri]
        if self.session is None:
            raise ToolError("No document is open. Open one with `open_canvas` or `start_task` first.")
        return self.session

    def _execute_guarded(self, sess: Session, args: dict) -> ToolResult:
        """Execute with M7 selection-scope lock and staged review mode (evaluated BEFORE exports/commit)."""
        need_guard = self.selection_only or self.review_mode
        if not need_guard:
            return sess.call("execute", args)

        selected, _, _ = self._ui_state()
        before_doc = copy.deepcopy(sess.doc)

        def pre_commit(r: dict):
            after_doc = r["doc"]
            ops = patch.diff(before_doc, after_doc)
            if not ops:
                return None  # read-only execute (e.g. Print / Get / TakeScreenshot)
            if self.selection_only:
                if not selected:
                    return (
                        "reject",
                        "Selection-only mode is active, but no nodes are selected. Select target node(s) in the viewer "
                        "before editing.",
                    )
                bad = _out_of_scope_edits(before_doc, after_doc, selected)
                if bad:
                    return (
                        "reject",
                        f"Edit rejected by selection-only mode: attempted to modify node(s) outside selected subtree(s) "
                        f"{selected}: {', '.join(bad)}. All changes were rolled back.",
                    )
            if self.review_mode:
                def stage(_res: dict, response_text: str, images: list[bytes]) -> ToolResult:
                    cid = secrets.token_hex(4)
                    desc = str(args.get("description") or "execute")
                    self._pending[cid] = PendingChange(
                        id=cid, uri=sess.uri, description=desc,
                        before_doc=before_doc, after_doc=copy.deepcopy(after_doc), diff_ops=ops,
                        response_text=response_text,
                    )
                    return ToolResult(
                        f"Staged change `{cid}` for review ({len(ops)} diff operation(s); document not modified until approved).\n"
                        + response_text,
                        images,
                    )
                return ("stage", stage)
            return None

        try:
            return sess.execute(args, pre_commit=pre_commit)
        except ToolError as exc:
            return ToolResult(str(exc), is_error=True)

    # ---- dispatch -----------------------------------------------------------------------------------
    def call(self, name: str, args: dict) -> ToolResult:
        if name not in self.tool_names():
            return ToolResult(f"Unknown tool '{name}'", is_error=True)
        try:
            if name == "get_app_state":
                return ToolResult(self.app_state())
            if name == "execute":
                sess = self._route_session(args)
                return self._execute_guarded(sess, args)
            if name == "save":
                sess = self._route_session(args)
                return sess.call(name, args)
            if name == "read_skill":
                path = args.get("path")
                return ToolResult(self._read_skill("SKILL.md" if path is None else path))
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
