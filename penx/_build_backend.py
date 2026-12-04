"""Zero-dependency PEP 517 build backend for offline PenX 1.0 wheel packaging (roadmap M10)."""
from __future__ import annotations

import base64
import hashlib
import zipfile
from pathlib import Path

NAME = "penx"
VERSION = "1.0.0"
DIST_INFO = f"{NAME}-{VERSION}.dist-info"
DATA_EXTS = {".py", ".html", ".json", ".js"}


def _record_line(rel: str, data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
    return f"{rel},sha256={digest},{len(data)}"


def _metadata_text(root: Path) -> str:
    readme = (root / "README.md").read_text(encoding="utf-8") if (root / "README.md").is_file() else ""
    return (
        "Metadata-Version: 2.1\n"
        f"Name: {NAME}\n"
        f"Version: {VERSION}\n"
        "Summary: Local-first .pen design document engine, interactive studio, exporter, and MCP server.\n"
        "License: MIT\n"
        "Requires-Python: >=3.11\n"
        "Description-Content-Type: text/markdown\n"
        "Provides-Extra: fonts\n"
        "Requires-Dist: fonttools>=4.50; extra == 'fonts'\n"
        "Provides-Extra: imaging\n"
        "Requires-Dist: pillow>=10.0; extra == 'imaging'\n"
        "Provides-Extra: browser\n"
        "Requires-Dist: playwright>=1.45; extra == 'browser'\n"
        "Provides-Extra: pdf\n"
        "Requires-Dist: pymupdf>=1.24; extra == 'pdf'\n"
        "Provides-Extra: desktop\n"
        "Requires-Dist: pywebview>=5; extra == 'desktop'\n"
        "Provides-Extra: all\n"
        "Requires-Dist: fonttools>=4.50; extra == 'all'\n"
        "Requires-Dist: pillow>=10.0; extra == 'all'\n"
        "Requires-Dist: playwright>=1.45; extra == 'all'\n"
        "Requires-Dist: pywebview>=5; extra == 'all'\n"
        "Provides-Extra: dev\n"
        "Requires-Dist: pytest>=8.0; extra == 'dev'\n"
        "Requires-Dist: fonttools>=4.50; extra == 'dev'\n"
        "Requires-Dist: pillow>=10.0; extra == 'dev'\n"
        "Requires-Dist: playwright>=1.45; extra == 'dev'\n"
        "\n"
        + readme
    )


def _wheel_text() -> str:
    return (
        "Wheel-Version: 1.0\n"
        "Generator: penx-build-backend 1.0.0\n"
        "Root-Is-Purelib: true\n"
        "Tag: py3-none-any\n"
    )


def _entry_points_text() -> str:
    return "[console_scripts]\npenx = penx.cli:main\n\n[gui_scripts]\npenx-desktop = penx.desktop:main\n"


def get_requires_for_build_wheel(config_settings=None) -> list[str]:
    return []


def get_requires_for_build_editable(config_settings=None) -> list[str]:
    return []


def prepare_metadata_for_build_wheel(metadata_directory: str, config_settings=None) -> str:
    root = Path.cwd()
    dist = Path(metadata_directory) / DIST_INFO
    dist.mkdir(parents=True, exist_ok=True)
    (dist / "METADATA").write_text(_metadata_text(root), encoding="utf-8")
    (dist / "WHEEL").write_text(_wheel_text(), encoding="utf-8")
    (dist / "entry_points.txt").write_text(_entry_points_text(), encoding="utf-8")
    return DIST_INFO


prepare_metadata_for_build_editable = prepare_metadata_for_build_wheel


def build_wheel(wheel_directory: str, config_settings=None, metadata_directory=None) -> str:
    root = Path.cwd()
    pkg_dir = root / NAME
    whl_name = f"{NAME}-{VERSION}-py3-none-any.whl"
    whl_path = Path(wheel_directory) / whl_name
    records: list[str] = []

    with zipfile.ZipFile(whl_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(pkg_dir.rglob("*")):
            if not path.is_file() or "__pycache__" in path.parts or path.suffix.lower() not in DATA_EXTS:
                continue
            rel = path.relative_to(root).as_posix()
            data = path.read_bytes()
            zf.writestr(rel, data)
            records.append(_record_line(rel, data))

        meta_files = [
            (f"{DIST_INFO}/METADATA", _metadata_text(root).encode("utf-8")),
            (f"{DIST_INFO}/WHEEL", _wheel_text().encode("utf-8")),
            (f"{DIST_INFO}/entry_points.txt", _entry_points_text().encode("utf-8")),
            (f"{DIST_INFO}/top_level.txt", f"{NAME}\n".encode("utf-8")),
        ]
        if (root / "LICENSE").is_file():
            meta_files.append((f"{DIST_INFO}/LICENSE", (root / "LICENSE").read_bytes()))
        for rel, data in meta_files:
            zf.writestr(rel, data)
            records.append(_record_line(rel, data))
        rec_rel = f"{DIST_INFO}/RECORD"
        records.append(f"{rec_rel},,")
        zf.writestr(rec_rel, ("\n".join(records) + "\n").encode("utf-8"))

    return whl_name


def build_editable(wheel_directory: str, config_settings=None, metadata_directory=None) -> str:
    root = Path.cwd()
    whl_name = f"{NAME}-{VERSION}-py3-none-any.whl"
    whl_path = Path(wheel_directory) / whl_name
    records: list[str] = []
    with zipfile.ZipFile(whl_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        pth = (str(root) + "\n").encode("utf-8")
        zf.writestr(f"{NAME}.pth", pth)
        records.append(_record_line(f"{NAME}.pth", pth))
        for rel, data in [
            (f"{DIST_INFO}/METADATA", _metadata_text(root).encode("utf-8")),
            (f"{DIST_INFO}/WHEEL", _wheel_text().encode("utf-8")),
            (f"{DIST_INFO}/entry_points.txt", _entry_points_text().encode("utf-8")),
        ]:
            zf.writestr(rel, data)
            records.append(_record_line(rel, data))
        rec_rel = f"{DIST_INFO}/RECORD"
        records.append(f"{rec_rel},,")
        zf.writestr(rec_rel, ("\n".join(records) + "\n").encode("utf-8"))
    return whl_name
