"""PenX Studio: interactive multi-tab local `.pen` canvas editor (roadmap M8, M9, M10).

`Studio.handle` routes every editor request independently of transport. The browser mode
(`with Studio(...)`) serves it on loopback `127.0.0.1` with a random URL token prefix, strict Host header check,
CSP, and paced responses; the desktop app (`penx.desktop`) calls it in process with no
server. All edits flow through `penx.editor_ops` + `DocumentSession`
so undo/redo, crash-recovery snapshots, and conflict-checked saves stay atomic.
"""
from __future__ import annotations

import json
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import editor_ops, lint
from .layout import compute_layout
from .paths import local_path
from .preview import MAX_POST_BYTES, _extract_inspector, paced
from .render import render
from .session import ConflictError, DocumentSession, RecoveryStore
from .settings import SettingsStore


SHELL_HOSTS = ("browser", "desktop")
_HOST_MARKER = '<meta name="penx-host" content="browser">'
_DESKTOP_CSP = (
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; '
    'style-src \'unsafe-inline\'; connect-src \'none\'; frame-src about:; img-src data:; font-src data:; '
    'base-uri \'none\'; form-action \'none\'">'
)


def studio_shell(host: str) -> bytes:
    """Return the Studio page for `host`: `browser` (loopback HTTP) or `desktop` (in-process bridge)."""
    if host not in SHELL_HOSTS:
        raise ValueError(f"Unknown Studio shell host: {host!r}")
    text = Path(__file__).with_name("studio.html").read_text(encoding="utf-8")
    if text.count(_HOST_MARKER) != 1:
        raise RuntimeError("studio.html must contain exactly one penx-host marker")
    if host == "desktop":
        # No HTTP response carries a CSP header in the desktop window, so the page declares it.
        text = text.replace(_HOST_MARKER, _HOST_MARKER.replace('"browser"', '"desktop"') + "\n" + _DESKTOP_CSP)
    return text.encode("utf-8")


class Studio:
    """Interactive multi-tab `.pen` editor backend."""

    def __init__(self, files: list[str | Path] | None = None, *, recovery_dir: Path | None = None,
                 settings_path: Path | None = None, allowed_roots: list[Path] | None = None):
        self._lock = threading.Lock()
        self.recovery_store = RecoveryStore(recovery_dir)
        self.settings_store = SettingsStore(settings_path)
        self.tabs: list[DocumentSession] = []
        self.active_index: int = 0
        self.active_page_by_tab: dict[int, str | None] = {}
        self.active_theme: dict[str, str] = {}
        self.clipboard: list[dict] = []
        self.allowed_roots: list[Path] = [Path(r).resolve() for r in (allowed_roots or [])]
        for f in (files or []):
            self.open_tab(f)
            checked = local_path(f)
            if checked is not None:
                root_dir = checked.resolve().parent
                if root_dir not in self.allowed_roots:
                    self.allowed_roots.append(root_dir)
        if not self.allowed_roots:
            self.allowed_roots.append(Path.cwd().resolve())

    @property
    def current(self) -> DocumentSession | None:
        if 0 <= self.active_index < len(self.tabs):
            return self.tabs[self.active_index]
        return None

    def open_tab(self, path: str | Path, *, enforce_root: bool = False) -> dict:
        checked = local_path(path)
        if checked is None:
            raise editor_ops.EditorError(f"Refusing network or non-local path: {path!r}")
        p = checked.resolve()
        if enforce_root:
            if p.suffix.lower() != ".pen":
                raise editor_ops.EditorError(f"Only .pen files can be opened via Studio HTTP API: {p.name!r}")
            if not any(p.is_relative_to(r) for r in self.allowed_roots):
                raise editor_ops.EditorError(f"Path is outside Studio's allowed workspace folder(s): {p!r}")
        with self._lock:
            for i, s in enumerate(self.tabs):
                if s.path == p:
                    self.active_index = i
                    return self._tab_info(i, s)
            sess = DocumentSession.open(p, recovery=self.recovery_store)
            self.tabs.append(sess)
            self.active_index = len(self.tabs) - 1
            try:
                self.settings_store.add_recent(p)
            except OSError:
                pass
            return self._tab_info(self.active_index, sess)

    def switch_tab(self, index: int) -> dict:
        with self._lock:
            if not (0 <= index < len(self.tabs)):
                raise editor_ops.EditorError(f"Tab index out of range: {index}")
            self.active_index = index
            return self._tab_info(index, self.tabs[index])

    def close_tab(self, index: int) -> dict:
        with self._lock:
            if not (0 <= index < len(self.tabs)):
                raise editor_ops.EditorError(f"Tab index out of range: {index}")
            closed = self.tabs.pop(index)
            # Reindex per-tab active page selections after removing `index`
            self.active_page_by_tab = {
                (k - 1 if k > index else k): v
                for k, v in self.active_page_by_tab.items()
                if k != index
            }
            if self.active_index > index:
                self.active_index -= 1
            elif self.active_index >= len(self.tabs):
                self.active_index = max(0, len(self.tabs) - 1)
            return {"closed": str(closed.path), "activeIndex": self.active_index, "count": len(self.tabs)}

    @staticmethod
    def _tab_info(i: int, s: DocumentSession) -> dict:
        rec = s.recovery.pending(s.path)
        return {
            "index": i,
            "name": s.path.name,
            "path": str(s.path),
            "dirty": s.dirty,
            "canUndo": bool(s.undo_stack),
            "canRedo": bool(s.redo_stack),
            "hasConflict": s.has_conflict(),
            "hasRecovery": rec is not None and not s.dirty,
        }

    def tabs_state(self) -> dict:
        with self._lock:
            return {
                "activeIndex": self.active_index,
                "tabs": [self._tab_info(i, s) for i, s in enumerate(self.tabs)],
            }

    def state(self, page: str | None = None) -> dict:
        with self._lock:
            s = self.current
            if s is None:
                return {"empty": True, "tabs": [], "activeIndex": 0}
            if page is not None:
                self.active_page_by_tab[self.active_index] = page
            use_page = self.active_page_by_tab.get(self.active_index)
            doc = s.doc
            boxes = compute_layout(doc, base=s.path.parent)
            res = render(doc, base=s.path.parent, page=use_page, fit="none", assets="embed", boxes=boxes)
            r = res.report
            tree, nodes = _extract_inspector(doc, r["page"].get("id"), boxes)
            rec = s.recovery.pending(s.path)
            return {
                "empty": False,
                "name": s.path.name,
                "path": str(s.path),
                "dirty": s.dirty,
                "canUndo": bool(s.undo_stack),
                "canRedo": bool(s.redo_stack),
                "hasConflict": s.has_conflict(),
                "hasRecovery": rec is not None and not s.dirty,
                "recoveryLabel": rec.label if rec else None,
                "html": res.html,
                "page": r["page"],
                "pages": r["pages"],
                "tree": tree,
                "nodes": nodes,
                "themes": doc.get("themes") if isinstance(doc.get("themes"), dict) else {},
                "variables": doc.get("variables") if isinstance(doc.get("variables"), dict) else {},
                "activeTheme": dict(self.active_theme),
                "tabs": [self._tab_info(i, t) for i, t in enumerate(self.tabs)],
                "activeIndex": self.active_index,
            }

    def apply_op(self, payload: dict) -> dict:
        op = str(payload.get("op") or "")
        with self._lock:
            s = self.current
            if s is None:
                raise editor_ops.EditorError("No open document tab")
            if op == "create":
                node = editor_ops.create_node(
                    s, payload.get("parentId"), str(payload.get("type") or "rectangle"),
                    payload.get("props") or {}, index=payload.get("index"),
                )
                return {"ok": True, "created": node["id"], "node": node}
            if op == "move":
                guides = editor_ops.move_nodes(
                    s, list(payload.get("ids") or []), float(payload.get("dx") or 0),
                    float(payload.get("dy") or 0), snap=bool(payload.get("snap", False)),
                )
                return {"ok": True, "guides": guides}
            if op == "resize":
                n = editor_ops.resize_node(
                    s, str(payload.get("id") or ""), payload.get("width", 100), payload.get("height", 100),
                    x=payload.get("x"), y=payload.get("y"),
                )
                return {"ok": True, "node": n}
            if op == "rotate":
                editor_ops.rotate_nodes(s, list(payload.get("ids") or []), float(payload.get("angle") or 0))
                return {"ok": True}
            if op == "duplicate":
                created = editor_ops.duplicate_nodes(
                    s, list(payload.get("ids") or []),
                    tuple(payload.get("offset") or (20, 20)),
                )
                return {"ok": True, "created": created}
            if op == "copy":
                self.clipboard = editor_ops.copy_nodes(s, list(payload.get("ids") or []))
                return {"ok": True, "count": len(self.clipboard)}
            if op == "paste":
                created = editor_ops.paste_nodes(
                    s, self.clipboard, payload.get("parentId"),
                    tuple(payload.get("offset") or (20, 20)),
                )
                return {"ok": True, "created": created}
            if op == "delete":
                n = editor_ops.delete_nodes(s, list(payload.get("ids") or []))
                return {"ok": True, "deleted": n}
            if op == "align":
                editor_ops.align_nodes(s, list(payload.get("ids") or []), str(payload.get("mode") or "left"))
                return {"ok": True}
            if op == "distribute":
                editor_ops.distribute_nodes(s, list(payload.get("ids") or []), str(payload.get("axis") or "horizontal"))
                return {"ok": True}
            if op == "group":
                gid = editor_ops.group_nodes(s, list(payload.get("ids") or []), str(payload.get("name") or "Group"))
                return {"ok": True, "id": gid}
            if op == "ungroup":
                kids = editor_ops.ungroup_node(s, str(payload.get("id") or ""))
                return {"ok": True, "children": kids}
            if op == "reparent":
                editor_ops.reparent_node(s, str(payload.get("id") or ""), str(payload.get("parentId") or ""),
                                         index=payload.get("index"))
                return {"ok": True}
            if op == "mask":
                fid = editor_ops.apply_mask(s, list(payload.get("ids") or []), str(payload.get("name") or "Mask Group"))
                return {"ok": True, "id": fid}
            if op == "boolean":
                pid = editor_ops.boolean_nodes(s, list(payload.get("ids") or []), str(payload.get("mode") or "union"),
                                               name=payload.get("name"))
                return {"ok": True, "id": pid}
            if op == "update":
                editor_ops.update_props(s, list(payload.get("ids") or []), dict(payload.get("props") or {}))
                return {"ok": True}
            if op == "make_component":
                from . import design_system as ds  # noqa: PLC0415
                ds.make_component(s, str(payload.get("id") or ""))
                return {"ok": True}
            if op == "instantiate":
                from . import design_system as ds  # noqa: PLC0415
                inst = ds.instantiate_component(
                    s, payload.get("parentId"), str(payload.get("ref") or ""),
                    x=float(payload.get("x") or 0), y=float(payload.get("y") or 0),
                    descendants=payload.get("descendants"), theme=payload.get("theme"),
                )
                return {"ok": True, "id": inst["id"]}
            if op == "detach":
                from . import design_system as ds  # noqa: PLC0415
                ds.detach_instance(s, str(payload.get("id") or ""))
                return {"ok": True}
            if op == "set_variable":
                from . import design_system as ds  # noqa: PLC0415
                ds.set_variable(s, str(payload.get("name") or ""), str(payload.get("varType") or "color"),
                                payload.get("value"))
                return {"ok": True}
            if op == "sync":
                from . import design_system as ds  # noqa: PLC0415
                rep = ds.sync_imports(s, apply=True)
                return {"ok": True, "report": rep.as_dict()}
            if op == "theme":
                self.active_theme = {str(k): str(v) for k, v in (payload.get("theme") or {}).items()}
                # Apply page-level theme override on the ACTIVE page (not hardcoded children[0])
                pages = [
                    (idx, p) for idx, p in enumerate(s.doc.get("children") or [])
                    if isinstance(p, dict) and p.get("type") == "page"
                ]
                if pages:
                    import copy as _copy  # noqa: PLC0415

                    use_page = self.active_page_by_tab.get(self.active_index)
                    target_idx = pages[0][0]
                    if use_page is not None:
                        if str(use_page).isdigit() and int(str(use_page)) < len(pages):
                            target_idx = pages[int(str(use_page))][0]
                        else:
                            for raw_i, pg_obj in pages:
                                if pg_obj.get("id") == use_page or pg_obj.get("name") == use_page:
                                    target_idx = raw_i
                                    break
                    ndoc = _copy.deepcopy(s.doc)
                    pg = ndoc["children"][target_idx]
                    if self.active_theme:
                        pg["theme"] = dict(self.active_theme)
                    else:
                        pg.pop("theme", None)
                    s.commit(ndoc, label="switch theme")
                return {"ok": True, "theme": dict(self.active_theme)}
            raise editor_ops.EditorError(f"Unknown studio operation: {op!r}")

    def undo(self) -> dict:
        with self._lock:
            s = self.current
            if s is None:
                return {"ok": False}
            lbl = s.undo()
            return {"ok": lbl is not None, "label": lbl}

    def redo(self) -> dict:
        with self._lock:
            s = self.current
            if s is None:
                return {"ok": False}
            lbl = s.redo()
            return {"ok": lbl is not None, "label": lbl}

    def save(self, force: bool = False) -> dict:
        with self._lock:
            s = self.current
            if s is None:
                raise editor_ops.EditorError("No open document tab")
            backup = s.save(force=force)
            return {"ok": True, "path": str(s.path), "backup": str(backup) if backup else None}

    def restore_recovery(self) -> dict:
        with self._lock:
            s = self.current
            if s is None:
                raise editor_ops.EditorError("No open document tab")
            rec = s.recovery.pending(s.path)
            if rec is None:
                return {"ok": False, "reason": "No recovery snapshot found"}
            from .penio import parse_bytes  # noqa: PLC0415
            ld = parse_bytes(rec.content, s.path)
            s.commit(ld.doc, label="restore recovery")
            return {"ok": True, "label": rec.label}

    def run_lint(self) -> dict:
        with self._lock:
            s = self.current
            if s is None:
                return {"findings": [], "summary": lint.summarize([])}
            findings = lint.lint_document(s.doc, base=s.path.parent)
            return {"findings": [f.as_dict() for f in findings], "summary": lint.summarize(findings)}

    # ---- Transport-neutral request routing ----------------------------------------------------------------
    def handle(self, method: str, route: str, query: dict[str, str] | None = None,
               payload: dict | None = None) -> tuple[int, dict] | None:
        """Route one Studio API request shared by the loopback HTTP server and the desktop bridge.

        Returns `(status, json_body)`, or `None` when `method`/`route` names no Studio endpoint.
        """
        query = query or {}
        payload = payload if isinstance(payload, dict) else {}
        if method == "GET":
            actions = {
                "state": lambda: self.state(query.get("page")),
                "tabs": self.tabs_state,
                "lint": self.run_lint,
                "settings": self.settings_store.load,
            }
        elif method == "POST":
            actions = {
                "op": lambda: self.apply_op(payload),
                "undo": self.undo,
                "redo": self.redo,
                "save": lambda: self.save(force=bool(payload.get("force", False))),
                "tabs/open": lambda: self.open_tab(str(payload.get("path") or ""), enforce_root=True),
                "tabs/switch": lambda: self.switch_tab(int(payload.get("index", 0))),
                "tabs/close": lambda: self.close_tab(int(payload.get("index", 0))),
                "recovery/restore": self.restore_recovery,
                "settings": lambda: self.settings_store.save(payload),
            }
        else:
            return None
        action = actions.get(route)
        if action is None:
            return None
        try:
            return 200, action()
        except ConflictError as exc:
            return 409, {"error": str(exc), "conflict": True}
        except Exception as exc:  # noqa: BLE001
            return 400, {"error": str(exc)}

    # ---- HTTP Server Context ----------------------------------------------------------------------------
    def __enter__(self):
        root = "/" + secrets.token_urlsafe(24) + "/"
        shell = studio_shell("browser")
        studio = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status: int, body: bytes, mime: str = "application/json"):
                self.send_response(status)
                self.send_header("Content-Type", mime + "; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header(
                    "Content-Security-Policy",
                    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                    "connect-src 'self'; frame-src 'self'; img-src data:; font-src data:; "
                    "frame-ancestors 'none'; base-uri 'none'",
                )
                self.send_header("X-Penx-Length", str(len(body)))
                self.end_headers()
                paced(self.wfile, body)

            def _not_found(self):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def _read_json(self) -> dict:
                try:
                    length = int(self.headers.get("Content-Length") or "0")
                except ValueError:
                    return {}
                if length <= 0 or length > MAX_POST_BYTES:
                    return {}
                raw = self.rfile.read(length)
                try:
                    obj = json.loads(raw.decode("utf-8"))
                    return obj if isinstance(obj, dict) else {}
                except (UnicodeDecodeError, ValueError):
                    return {}

            def _route(self, method: str):
                url = urlsplit(self.path)
                if self.headers.get("Host") != address or not url.path.startswith(root):
                    self._not_found()
                    return
                sub = url.path[len(root):]
                if method == "GET" and sub == "":
                    self._send(200, shell, "text/html")
                    return
                query = {k: v[0] for k, v in parse_qs(url.query).items() if v}
                payload = self._read_json() if method == "POST" else None
                result = studio.handle(method, sub, query, payload)
                if result is None:
                    self._not_found()
                    return
                status, body = result
                self._send(status, json.dumps(body, ensure_ascii=False).encode("utf-8", "backslashreplace"))

            def do_GET(self):
                self._route("GET")

            def do_POST(self):
                self._route("POST")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        address = f"127.0.0.1:{self.server.server_port}"
        self.url = "http://" + address + root
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


__all__ = ["SHELL_HOSTS", "Studio", "studio_shell"]
