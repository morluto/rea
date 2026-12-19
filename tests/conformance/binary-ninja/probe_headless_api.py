"""Manually verify a local Binary Ninja Python installation on a C fixture."""

import argparse
import hashlib
import json
import os
import platform
import sys
from pathlib import Path


CHUNK_BYTES = 1024 * 1024
VIEW_TYPES = ("ELF", "Mach-O", "PE")


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(CHUNK_BYTES), b""):
            digest.update(chunk)
    return digest.hexdigest()


def raw_digest(raw):
    if raw is None or raw.view_type != "Raw":
        raise ValueError("The executable view has no Raw parent")
    digest = hashlib.sha256()
    address = raw.start
    end = address + raw.length
    while address < end:
        chunk = raw.read(address, min(CHUNK_BYTES, end - address))
        if not chunk:
            raise ValueError("The Raw view stopped before the end of the file")
        digest.update(chunk)
        address += len(chunk)
    return digest.hexdigest()


def verify(bn, target, view_type):
    before = file_digest(target)
    view = bn.load(str(target), update_analysis=False)
    if view is None:
        raise ValueError("The API did not open the executable")
    try:
        if bn.core_ui_enabled():
            raise ValueError("The engine initialized a GUI")
        if view.view_type != view_type:
            raise ValueError(f"Expected {view_type} but the API opened {view.view_type}")
        if raw_digest(view.parent_view) != before:
            raise ValueError("The engine's Raw view differs from the fixture bytes")
        view.update_analysis_and_wait()

        names = {function.name.removeprefix("_") for function in view.functions}
        if not {"rea_entry", "rea_branch", "rea_leaf"} <= names:
            raise ValueError("The fixture function inventory is incomplete")
        if not any(string.value == "REA_C_ENTRY" for string in view.strings):
            raise ValueError("The fixture string REA_C_ENTRY is missing")

        report = {
            "host": platform.system(),
            "host_architecture": platform.machine(),
            "python_version": platform.python_version(),
            "engine_version": bn.core_version(),
            "product_type": bn.core_product_type(),
            "view_type": view.view_type,
            "target_architecture": view.arch.name,
            "target_sha256": before,
        }
    finally:
        view.file.close()

    if file_digest(target) != before:
        raise ValueError("The fixture bytes changed during analysis or close")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-dir", type=Path, required=True,
                        help="Installation directory containing the binaryninja Python package")
    parser.add_argument("--target", type=Path, required=True,
                        help="Executable built from tests/conformance/c/fixture.c, with symbols")
    parser.add_argument("--view", choices=VIEW_TYPES, required=True)
    args = parser.parse_args()
    if not sys.flags.isolated or not sys.dont_write_bytecode:
        parser.error("Start the selected interpreter with -I -B")
    if not (args.api_dir / "binaryninja" / "__init__.py").is_file():
        parser.error("--api-dir must contain binaryninja/__init__.py")
    if not args.target.is_file():
        parser.error("--target must be an existing fixture file")

    os.environ["BN_DISABLE_USER_PLUGINS"] = "1"
    os.environ["BN_DISABLE_REPOSITORY_PLUGINS"] = "1"
    os.environ["BN_DISABLE_USER_SETTINGS"] = "1"
    sys.path.insert(0, str(args.api_dir.resolve()))
    try:
        import binaryninja

        result = verify(binaryninja, args.target.resolve(), args.view)
    except Exception as cause:
        print(f"Headless API probe failed: {cause}", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
