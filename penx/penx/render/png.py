"""Screenshots of rendered HTML with Playwright (Chromium), offline.

Every request that is not a local file or data URL is aborted and reported, so a shot never reaches the
network. The browser is the first that exists of: an explicit path, Playwright's own Chromium, the newest
Chromium in Playwright's browser folder, then the installed Edge channel. Nothing is downloaded.
"""
from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from ..paths import network_file_url

WIDTHS = (375, 768, 1280)


class ShotError(RuntimeError):
    pass


@dataclass
class Shot:
    width: int
    path: str
    scroll_width: int
    client_width: int
    page_height: int
    scale: float

    @property
    def horizontal_scroll(self) -> bool:
        return self.scroll_width > self.client_width


@dataclass
class ShotRun:
    browser: str
    shots: list[Shot] = field(default_factory=list)
    blocked: list[str] = field(default_factory=list)
    console_errors: list[str] = field(default_factory=list)


def _playwright():
    try:
        from playwright.sync_api import sync_playwright  # noqa: PLC0415
    except ImportError:
        raise ShotError("playwright is not installed for this Python (pip install playwright); penx does not "
                        "install it") from None
    return sync_playwright


def _browser_folder() -> Path | None:
    env = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if env and env != "0":
        return Path(env)
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA")
        return Path(base) / "ms-playwright" if base else None
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "ms-playwright"
    return Path.home() / ".cache" / "ms-playwright"


def _installed_chromium() -> Path | None:
    folder = _browser_folder()
    if folder is None or not folder.is_dir():
        return None
    names = {"win32": ("chrome-win64/chrome.exe", "chrome-win/chrome.exe"),
             "darwin": ("chrome-mac/Chromium.app/Contents/MacOS/Chromium",
                        "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium")}.get(sys.platform,
                                                                                    ("chrome-linux/chrome",
                                                                                     "chrome-linux64/chrome"))
    builds = []
    for d in folder.glob("chromium-*"):
        try:
            rev = int(d.name.split("-", 1)[1])
        except ValueError:
            continue
        for n in names:
            exe = d / n
            if exe.is_file():
                builds.append((rev, exe))
    return max(builds)[1] if builds else None


def _launch(pw, browser: str | None):
    if browser:
        if not Path(browser).is_file():
            raise ShotError(f"browser {browser!r} does not exist")
        return pw.chromium.launch(executable_path=browser), browser
    default = Path(pw.chromium.executable_path)
    if default.is_file():
        return pw.chromium.launch(), str(default)
    found = _installed_chromium()
    if found is not None:
        return pw.chromium.launch(executable_path=str(found)), str(found)
    try:
        return pw.chromium.launch(channel="msedge"), "msedge"
    except Exception as exc:  # noqa: BLE001 - Playwright raises its own error types
        raise ShotError(f"no Chromium found (Playwright's {default} is missing, no build under "
                        f"{_browser_folder()}, no Edge): {exc}") from None


def offline_only(url: str) -> bool:
    """Local files and in-page data; never a network share (a file URL with a host or a UNC path)."""
    return url.startswith(("data:", "blob:")) or (url.startswith("file:") and not network_file_url(url))


def fence(ctx, allow=offline_only, blocked: list | None = None) -> None:
    """penx's one network policy for a browser context: a request or WebSocket whose URL `allow` refuses
    is aborted (WebSockets bypass `route`, so they get their own handler). Refused URLs go to `blocked`."""
    def request(r, _request=None):
        if allow(r.request.url):
            r.continue_()
        else:
            if blocked is not None:
                blocked.append(r.request.url)
            r.abort()

    def socket(ws):
        if allow(ws.url):
            ws.connect_to_server()
        else:
            if blocked is not None:
                blocked.append(ws.url)
            ws.close()

    ctx.route("**/*", request)
    ctx.route_web_socket(re.compile(".*"), socket)


MEASURE = """() => {
  const d = document.documentElement;
  return {scrollWidth: d.scrollWidth, clientWidth: d.clientWidth, height: d.scrollHeight,
          scale: Number(d.dataset.penxScale || 1)};
}"""


def shoot(html_path: Path, out_dir: Path, widths=WIDTHS, height: int = 900, full_page: bool = True,
          browser: str | None = None, stem: str | None = None) -> ShotRun:
    html_path = html_path.resolve()
    url = html_path.as_uri()
    stem = stem or html_path.stem
    out_dir.mkdir(parents=True, exist_ok=True)
    sync_playwright = _playwright()
    with sync_playwright() as pw:
        b, used = _launch(pw, browser)
        run = ShotRun(used)
        try:
            for w in widths:
                ctx = b.new_context(viewport={"width": w, "height": height}, device_scale_factor=1,
                                    service_workers="block")
                fence(ctx, blocked=run.blocked)
                page = ctx.new_page()
                page.on("console", lambda m, run=run: run.console_errors.append(m.text) if m.type == "error" else None)
                page.goto(url, wait_until="load")
                page.evaluate("document.fonts ? document.fonts.ready.then(() => true) : true")
                page.wait_for_timeout(50)
                m = page.evaluate(MEASURE)
                path = out_dir / f"{stem}-{w}.png"
                page.screenshot(path=str(path), full_page=full_page)
                run.shots.append(Shot(w, str(path), m["scrollWidth"], m["clientWidth"], m["height"], m["scale"]))
                ctx.close()
        finally:
            b.close()
    run.blocked = sorted(set(run.blocked))
    return run
