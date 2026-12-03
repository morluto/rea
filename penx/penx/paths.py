"""Local file URLs and paths versus network shares. On Windows a UNC path (`\\\\host\\share`, `//host/share`) or a
file URL with a host opens an SMB connection, and with it Windows authentication, before any browser rule
applies. penx reads and loads local files only: one rule here for every place a document's URL can reach."""
from __future__ import annotations

import re
from pathlib import Path, PureWindowsPath
from urllib.parse import unquote, urlparse

LOCAL_FILE_HOSTS = ("", "localhost")
_URL_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]+:")


def network_path(path: str | Path) -> bool:
    """A UNC path, in either slash style (also on other platforms, where `//host/x` is still a network path
    for Windows tools reading the same document)."""
    text = str(path)
    return text.startswith(("\\\\", "//")) or PureWindowsPath(text).drive.startswith("\\\\")


def network_file_url(url: str) -> bool:
    """A file URL naming a host other than this machine, or a UNC path (`file:////host/share`)."""
    u = urlparse(url)
    return u.scheme.lower() == "file" and (
        unquote(u.netloc or "").lower() not in LOCAL_FILE_HOSTS
        or network_path(unquote(u.path))
    )


def local_file(path: Path) -> Path | None:
    """`path` when it names a local file system location, else None."""
    return None if network_path(path) else path


def local_path(raw: str | Path, base: Path | None = None) -> Path | None:
    """Resolve an OS path or local `file:` URI to a local `Path`, refusing UNC/network paths and remote URLs."""
    if isinstance(raw, Path):
        if network_path(raw):
            return None
        cand = raw if raw.is_absolute() or base is None else (base / raw)
        return local_file(cand)
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if s.lower().startswith("file:"):
        if network_file_url(s):
            return None
        p = unquote(urlparse(s).path)
        if len(p) >= 3 and p[0] == "/" and p[2] == ":":
            p = p[1:]
        return None if network_path(p) else local_file(Path(p))
    if _URL_SCHEME_RE.match(s) or network_path(s):
        return None
    p_obj = Path(s)
    cand = p_obj if p_obj.is_absolute() or base is None else (base / p_obj)
    return local_file(cand)


def local_url_path(url: str, base: Path | None = None) -> Path | None:
    """Resolve a document/HTML/CSS asset URL to a local `Path`, decoding percent-escapes BEFORE UNC checks."""
    if not isinstance(url, str):
        return None
    s = url.strip()
    if not s or network_path(s):
        return None
    if s.lower().startswith("file:"):
        return local_path(s, base=base)
    if _URL_SCHEME_RE.match(s):
        return None
    clean = unquote(s.split("?", 1)[0].split("#", 1)[0])
    if not clean or network_path(clean) or _URL_SCHEME_RE.match(clean):
        return None
    p_obj = Path(clean)
    if p_obj.is_absolute():
        return local_file(p_obj)
    if base is None:
        return None
    return local_file(base / p_obj)


def safe_href(href) -> str | None:
    """Allow safe hyperlink schemes and single-slash relative paths; refuse `javascript:`, `data:`, and `//host`."""
    if not isinstance(href, str):
        return None
    h = href.strip()
    if not h:
        return None
    low = h.lower()
    if low.startswith(("http://", "https://", "mailto:", "tel:", "#")):
        return h
    if h.startswith("/") and not h.startswith(("//", "/\\")):
        return h
    return None
