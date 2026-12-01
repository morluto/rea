"""Pen's own validator and migrations, cut out of the snapshot bundle and run in Node, as a test oracle.

Needs `node` and the snapshot ZIP; tests skip when either is missing. Nothing is installed or written
outside a temporary directory, and the Pen installation is not touched.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # the penx project folder (repository root/penx)
SNAPSHOT = Path(os.environ.get("PENX_SNAPSHOT_ZIP", ROOT.parent / ".cache" / "pen-inspection-20261201-075018"
                               / "results" / "extracted-snapshot.zip"))
SNAPSHOT_SHA256 = "bc792fbced50e48dd04e83c266a62b4ad6e3b23e34ab5994bff7abe5c6fbc67e"
BUNDLE = "out/editor/assets/index.js"


def available() -> str | None:
    """Reason the oracle cannot run (a skip), or None. A snapshot that is present but is not the analysed
    build is not a reason to skip: `snapshot_digest()` lets the tests fail on it."""
    if shutil.which("node") is None:
        return "node is not on PATH"
    if not SNAPSHOT.exists():
        return f"snapshot not found: {SNAPSHOT}"
    return None


def snapshot_digest() -> str:
    h = hashlib.sha256()
    with open(SNAPSHOT, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _function(src: str, name: str) -> str:
    i = re.search(r"function " + re.escape(name) + r"\(", src).start()
    depth = 0
    for k in range(src.index("{", i), len(src)):
        if src[k] == "{":
            depth += 1
        elif src[k] == "}":
            depth -= 1
            if depth == 0:
                return src[i:k + 1]
    raise ValueError(name)


def _regex_literal(src: str, name: str) -> str:
    i = re.search(r"[,; ]" + re.escape(name) + r"=/", src).end() - 1
    k, cls = i + 1, False
    while True:
        ch = src[k]
        if ch == "\\":
            k += 2
            continue
        if ch == "[":
            cls = True
        elif ch == "]":
            cls = False
        elif ch == "/" and not cls:
            break
        k += 1
    flags = re.match(r"[a-z]*", src[k + 1:]).group(0)
    return src[i:k + 1 + len(flags)]


def build(directory: Path) -> Path:
    """Write oracle.cjs into `directory` and return its path."""
    digest = snapshot_digest()
    if digest != SNAPSHOT_SHA256:
        raise RuntimeError(f"snapshot hash {digest} is not the analysed build")
    src = zipfile.ZipFile(SNAPSHOT).read(BUNDLE).decode("utf-8")
    a = src.index("function wB(t,e,n)")
    validator = src[a:src.index('RP="2.26";', a) + len('RP="2.26";')]
    b = src.index("function Fit(t)")
    migration = src[b:src.index('t.version="2.26"}', b) + len('t.version="2.26"}')]
    parts = [
        "// Cut from Pen 2.0.0 " + BUNDLE + f" (snapshot sha256 {SNAPSHOT_SHA256}). Test oracle only.",
        validator,
        *(_function(src, n) for n in ("Yy", "lv", "Hy", "xie")),
        *(f"const {n}={_regex_literal(src, n)};" for n in ("LXe", "OXe", "jXe")),
        "function $I(n){return `Page ${n}`}",
        "function hSe(){throw new Error('1.0 documents are out of scope')}",
        migration,
        """
const run=(req)=>{
  if(req.op==='validate'){const e={errors:[],partial:false};$mn(req.doc,e,'');return e.errors}
  if(req.op==='migrate'){return Fit(req.doc)}
  if(req.op==='stringify'){return JSON.stringify(req.doc,null,2)}
  throw new Error('unknown op '+req.op)
};
let buf='';process.stdin.setEncoding('utf8');
process.stdin.on('data',d=>buf+=d).on('end',()=>{
  const reqs=JSON.parse(buf);
  process.stdout.write(JSON.stringify(reqs.map(r=>{try{return {ok:run(r)}}catch(x){return {error:String(x)}}})));
});
""",
    ]
    out = directory / "oracle.cjs"
    out.write_text("\n".join(parts), encoding="utf-8")
    return out


class Oracle:
    def __init__(self):
        self._dir = tempfile.TemporaryDirectory(prefix="penx-oracle-")
        self.script = build(Path(self._dir.name))

    def close(self):
        self._dir.cleanup()

    def batch(self, requests: list[dict], chunk: int = 2000) -> list[dict]:
        out: list[dict] = []
        for i in range(0, len(requests), chunk):  # V8 caps one string's length; keep each stdin read small
            r = subprocess.run(["node", str(self.script)], input=json.dumps(requests[i:i + chunk]),
                               capture_output=True, text=True, encoding="utf-8", timeout=600)
            if r.returncode != 0:
                raise RuntimeError(r.stderr[-2000:])
            out.extend(json.loads(r.stdout))
        return out

    def validate(self, docs: list) -> list[list[dict]]:
        return [x["ok"] for x in self.batch([{"op": "validate", "doc": d} for d in docs])]

    def migrate(self, docs: list) -> list:
        return [x.get("ok", x) for x in self.batch([{"op": "migrate", "doc": d} for d in docs])]
