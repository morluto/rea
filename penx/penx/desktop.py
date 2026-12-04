"""PenX Desktop: the Studio editor in a native window with no HTTP server.

The window loads the Studio page from memory and calls `Studio.handle` through pywebview's
in-process JavaScript bridge, so nothing listens on a port. Files reach the editor only from
the command line, the native open/save dialogs, or the recent-files list the user picked from.

Needs the optional `desktop` extra (`pywebview`); on Windows it renders with the system
Microsoft Edge WebView2 runtime.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import __version__
from .studio import Studio, studio_shell

APP_TITLE = "PenX"
PEN_FILE_TYPES = ("PenX 디자인 문서 (*.pen)",)


class DesktopBridge:
    """Methods exposed to the Studio page as `window.pywebview.api.*`.

    pywebview publishes every public attribute, so internal state stays underscore-prefixed.
    """

    def __init__(self, studio: Studio):
        self._studio = studio
        self._window = None

    def _bind(self, window) -> None:
        self._window = window

    def request(self, path: str, body: dict | None = None) -> dict:
        """Run one Studio route: GET when `body` is null, POST otherwise (same contract as HTTP)."""
        url = urlsplit(str(path or ""))
        query = {k: v[0] for k, v in parse_qs(url.query).items() if v}
        method = "GET" if body is None else "POST"
        result = self._studio.handle(method, url.path, query, body)
        if result is None:
            return {"status": 404, "data": {"error": f"Unknown Studio route: {method} {url.path}"}}
        status, data = result
        if method == "POST":
            self._sync_title()
        return {"status": status, "data": data}

    def open_files(self) -> dict:
        """Ask for one or more `.pen` files with the native open dialog and open each as a tab."""
        import webview  # noqa: PLC0415

        picked = self._window.create_file_dialog(
            webview.FileDialog.OPEN, allow_multiple=True, file_types=PEN_FILE_TYPES,
        )
        if not picked:
            return {"cancelled": True}
        opened, errors = [], []
        for raw in picked:
            try:
                opened.append(self._studio.open_tab(raw))
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{Path(raw).name}: {exc}")
        self._sync_title()
        return {"opened": opened, "error": "; ".join(errors) or None}

    def open_path(self, path: str) -> dict:
        """Reopen a file the user picked from the recent-files list."""
        p = Path(str(path or ""))
        if p.suffix.lower() != ".pen" or not p.is_file():
            return {"error": f"파일을 찾을 수 없습니다: {p}"}
        try:
            info = self._studio.open_tab(p)
        except Exception as exc:  # noqa: BLE001
            return {"error": str(exc)}
        self._sync_title()
        return {"opened": [info]}

    def new_file(self) -> dict:
        """Create an empty v2.26 document at a path chosen in the native save dialog and open it."""
        import webview  # noqa: PLC0415
        from .tools.app import empty_document  # noqa: PLC0415

        picked = self._window.create_file_dialog(
            webview.FileDialog.SAVE, save_filename="untitled.pen", file_types=PEN_FILE_TYPES,
        )
        if not picked:
            return {"cancelled": True}
        raw = picked if isinstance(picked, str) else picked[0]
        p = Path(raw)
        if p.suffix.lower() != ".pen":
            p = p.with_name(p.name + ".pen")
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            # The save dialog already asked about overwriting an existing file.
            p.write_text(empty_document(), encoding="utf-8")
            info = self._studio.open_tab(p)
        except Exception as exc:  # noqa: BLE001
            return {"error": str(exc)}
        self._sync_title()
        return {"opened": [info]}

    def _sync_title(self) -> None:
        if self._window is None:
            return
        self._window.set_title(window_title(self._studio))

    def _dirty_names(self) -> list[str]:
        return [t["name"] for t in self._studio.tabs_state()["tabs"] if t["dirty"]]


def window_title(studio: Studio) -> str:
    s = studio.current
    if s is None:
        return APP_TITLE
    return f"{'● ' if s.dirty else ''}{s.path.name} — {APP_TITLE}"


def _confirm_close(bridge: DesktopBridge, window) -> bool:
    dirty = bridge._dirty_names()
    if not dirty:
        return True
    return bool(window.create_confirmation_dialog(
        "저장하지 않은 변경 사항",
        "다음 문서에 저장하지 않은 변경 사항이 있습니다: " + ", ".join(dirty)
        + "\n저장하지 않고 종료할까요? (복구본은 남아 있습니다.)",
    ))


def resolve_files(raw_files: list[str], *, create: bool) -> list[Path]:
    """Validate command-line documents; create missing ones only when `create` is set."""
    from .tools.app import empty_document  # noqa: PLC0415

    paths: list[Path] = []
    for raw in raw_files:
        p = Path(raw)
        if not p.exists():
            if not create:
                raise FileNotFoundError(f"file not found: {raw} (pass --new to create it)")
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(empty_document(), encoding="utf-8")
        paths.append(p)
    return paths


def run(files: list[Path], *, debug: bool = False) -> int:
    """Open the PenX Desktop window and block until it is closed."""
    try:
        import webview  # noqa: PLC0415
    except ImportError as exc:
        raise RuntimeError("PenX Desktop needs pywebview: pip install \"penx[desktop]\"") from exc

    studio = Studio(files)
    bridge = DesktopBridge(studio)
    window = webview.create_window(
        window_title(studio),
        html=studio_shell("desktop").decode("utf-8"),
        js_api=bridge,
        width=1480,
        height=940,
        min_size=(960, 600),
        background_color="#12141A",
        text_select=True,
    )
    bridge._bind(window)
    window.events.closing += lambda: _confirm_close(bridge, window)
    # http_server=False and an in-memory page: pywebview starts no local server.
    webview.start(http_server=False, debug=debug, private_mode=True)
    return 0


def _report_error(message: str) -> None:
    """Show a startup error even when launched windowless (pythonw / GUI build)."""
    if sys.stderr is not None:
        try:
            print(f"penx desktop: {message}", file=sys.stderr)
            return
        except OSError:
            pass
    if sys.platform == "win32":
        import ctypes  # noqa: PLC0415

        ctypes.windll.user32.MessageBoxW(None, message, APP_TITLE, 0x10)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="penx-desktop", description="PenX Desktop: standalone .pen editor window")
    p.add_argument("files", nargs="*", help=".pen file(s) to open as tabs")
    p.add_argument("--new", action="store_true", help="create missing .pen file(s) as empty v2.26 documents")
    p.add_argument("--debug", action="store_true", help="enable the WebView developer tools")
    p.add_argument("--version", action="version", version=f"penx-desktop {__version__}")
    a = p.parse_args(argv)
    try:
        files = resolve_files(a.files, create=a.new)
        return run(files, debug=a.debug)
    except (OSError, RuntimeError) as exc:
        _report_error(str(exc))
        return 2


__all__ = ["DesktopBridge", "main", "resolve_files", "run", "window_title"]
