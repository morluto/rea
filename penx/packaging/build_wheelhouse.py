"""Build an offline wheelhouse for clean air-gapped Windows installation of PenX 1.0."""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Build an offline wheelhouse for PenX 1.0")
    p.add_argument("-o", "--output", default="wheelhouse", help="output wheelhouse folder")
    p.add_argument("--extras", default="", help="optional extras, e.g. fonts,imaging or all")
    a = p.parse_args(argv)

    root = Path(__file__).resolve().parents[1]
    out = Path(a.output).resolve()
    out.mkdir(parents=True, exist_ok=True)
    target = f"{root}[{a.extras}]" if a.extras else str(root)
    cmd = [sys.executable, "-m", "pip", "wheel", "--no-build-isolation", "--wheel-dir", str(out), target]
    print("Running:", " ".join(cmd))
    return subprocess.call(cmd)


if __name__ == "__main__":
    raise SystemExit(main())
