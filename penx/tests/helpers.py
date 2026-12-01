from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path

from penx import check, cli
from penx.penio import parse_bytes

FIXTURES = Path(__file__).resolve().parent / "fixtures"
VALID = FIXTURES / "valid.pen"
CORRUPT = FIXTURES / "corrupt"


def doc_bytes(doc) -> bytes:
    return json.dumps(doc).encode("utf-8")


def issues_of(doc, **kw):
    issues, _ = check.run(parse_bytes(doc_bytes(doc)), **kw)
    return issues


def codes(issues, severity=None) -> list[str]:
    return [i.code for i in issues if severity is None or i.severity == severity]


def valid_doc() -> dict:
    return json.loads(VALID.read_text(encoding="utf-8"))


def find(doc, node_id):
    stack = [doc]
    while stack:
        n = stack.pop()
        if isinstance(n, dict):
            if n.get("id") == node_id:
                return n
            stack.extend(n.get("children", []))
    raise KeyError(node_id)


def run_cli(*argv) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = cli.main([str(a) for a in argv])
    return code, out.getvalue(), err.getvalue()
