# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller specification for PenX Desktop: a windowed, serverless Studio editor (`penx-desktop.exe`).

Build from the repository's `penx/` folder with the `desktop` extra and PyInstaller installed:
    pyinstaller packaging/penx-desktop.spec
The result is `dist/penx-desktop/penx-desktop.exe`. It renders with the system Microsoft Edge
WebView2 runtime, which Windows 10/11 ship; the build does not install or bundle that runtime.
"""
from pathlib import Path

ROOT = Path(SPECPATH).resolve().parent

a = Analysis(
    [str(ROOT / "packaging" / "penx_desktop_entry.py")],
    pathex=[str(ROOT)],
    binaries=[],
    datas=[
        (str(ROOT / "penx" / "studio.html"), "penx"),
        (str(ROOT / "penx" / "preview.html"), "penx"),
        (str(ROOT / "penx" / "render" / "icons.json"), "penx/render"),
        (str(ROOT / "penx" / "tools" / "mcp-tools.json"), "penx/tools"),
        (str(ROOT / "penx" / "tools" / "sandbox.js"), "penx/tools"),
        (str(ROOT / "penx" / "tools" / "page_api.js"), "penx/tools"),
    ],
    hiddenimports=["penx.desktop", "penx.studio", "penx.design_system"],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # Studio never drives a browser; keep Playwright and its Chromium driver out of the app.
    excludes=["playwright"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="penx-desktop",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="penx-desktop",
)
