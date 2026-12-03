# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller specification for packaging PenX 1.0 as a standalone Windows CLI/Studio bundle."""
from pathlib import Path

ROOT = Path(SPECPATH).resolve().parent

a = Analysis(
    [str(ROOT / "penx" / "__main__.py")],
    pathex=[str(ROOT)],
    binaries=[],
    datas=[
        (str(ROOT / "penx" / "preview.html"), "penx"),
        (str(ROOT / "penx" / "studio.html"), "penx"),
        (str(ROOT / "penx" / "render" / "icons.json"), "penx/render"),
        (str(ROOT / "penx" / "tools" / "mcp-tools.json"), "penx/tools"),
        (str(ROOT / "penx" / "tools" / "sandbox.js"), "penx/tools"),
        (str(ROOT / "penx" / "tools" / "page_api.js"), "penx/tools"),
    ],
    hiddenimports=["penx.cli", "penx.studio", "penx.preview", "penx.serve", "penx.layout", "penx.export_svg"],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="penx",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="penx-windows",
)
