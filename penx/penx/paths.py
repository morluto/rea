"""Local file URLs and paths versus network shares. On Windows a UNC path (`\\\\host\\share`, `//host/share`) or a
file URL with a host opens an SMB connection, and with it Windows authentication, before any browser rule
applies. penx reads and loads local files only: one rule here for every place a document's URL can reach."""
from __future__ import annotations

from pathlib import Path, PureWindowsPath
from urllib.parse import unquote, urlparse

LOCAL_FILE_HOSTS = ("", "localhost")


def network_path(path: str | Path) -> bool:
    """A UNC path, in either slash style (also on other platforms, where `//host/x` is still a network path
    for Windows tools reading the same document)."""
    text = str(path)
    return text.startswith(("\\\\", "//")) or PureWindowsPath(text).drive.startswith("\\\\")


def network_file_url(url: str) -> bool:
    """A file URL naming a host other than this machine, or a UNC path (`file:////host/share`)."""
    u = urlparse(url)
    return u.scheme.lower() == "file" and (
        (u.netloc or "").lower() not in LOCAL_FILE_HOSTS or network_path(unquote(u.path)))


def local_file(path: Path) -> Path | None:
    """`path` when it names a local file system location, else None."""
    return None if network_path(path) else path
