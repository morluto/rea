"""External .pen document imports: safe local loading, cycle detection, component & variable lookup (roadmap M1).

Pen qualifies imported component ids and variable names as `alias:id` (and chains them as `a:b:id` across
transitive imports). Only local relative or host-less file: paths are read; UNC paths, network shares, and
remote schemes are never accessed.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from .jsval import get, keys
from .model import CONTAINERS
from .paths import local_url_path, network_file_url, network_path
from .penio import PenLoadError, load


@dataclass
class ImportErrorInfo:
    alias: str
    uri: str
    code: str  # "import.missing-file" | "import.cycle" | "import.network-refused" | "import.load-failed"
    message: str


@dataclass
class ImportedDoc:
    alias: str
    path: Path
    doc: dict
    index: dict[str, tuple[dict, str]] = field(default_factory=dict)
    registry: "ImportRegistry | None" = None


def _resolve_local_import(uri: str, base: Path | None) -> tuple[Path | None, str | None]:
    """Resolve an import URI to a local file path, or return (None, error_code)."""
    if not isinstance(uri, str) or not uri.strip():
        return None, "import.missing-file"
    if uri.startswith("pencil:"):
        return None, None  # built-in Pen cloud/bundled namespace, skipped locally
    if network_path(uri) or network_file_url(uri) or ("://" in uri and not uri.lower().startswith("file:")):
        return None, "import.network-refused"
    if base is None and not uri.lower().startswith("file:") and not Path(uri).is_absolute():
        return None, None
    cand = local_url_path(uri, base=base)
    if cand is None:
        return None, "import.network-refused"
    return cand.resolve(), None


def _index_nodes(doc: dict) -> dict[str, tuple[dict, str]]:
    out: dict[str, tuple[dict, str]] = {}

    def visit(n: dict, ptr: str) -> None:
        nid = get(n, "id")
        if isinstance(nid, str) and nid not in out:
            out[nid] = (n, ptr)
        if get(n, "type") in CONTAINERS:
            ch = get(n, "children")
            if isinstance(ch, list):
                for i, c in enumerate(ch):
                    if isinstance(c, dict):
                        visit(c, f"{ptr}/children/{i}")

    top = get(doc, "children")
    if isinstance(top, list):
        for i, n in enumerate(top):
            if isinstance(n, dict):
                visit(n, f"/children/{i}")
    return out


class ImportRegistry:
    """Loaded local imports for one document, with transitive resolution and cycle protection."""

    def __init__(self, doc: dict, base: Path | None = None, *, doc_path: Path | None = None,
                 _stack: tuple[Path, ...] = (), _cache: dict[Path, ImportedDoc] | None = None):
        self.base = base.resolve() if base is not None else (doc_path.resolve().parent if doc_path is not None else None)
        if doc_path is not None and doc_path.resolve() not in _stack:
            _stack = (*_stack, doc_path.resolve())
        self.imports: dict[str, ImportedDoc] = {}
        self.errors: list[ImportErrorInfo] = []
        self._cache: dict[Path, ImportedDoc] = _cache if _cache is not None else {}
        raw = get(doc, "imports")
        if not isinstance(raw, dict):
            return
        for alias in keys(raw):
            uri = raw[alias]
            if not isinstance(uri, str):
                continue
            target, err = _resolve_local_import(uri, self.base)
            if err == "import.network-refused":
                self.errors.append(ImportErrorInfo(
                    alias, uri, err, f"import {alias!r} points to network/remote path {uri!r}, which penx refuses"))
                continue
            if target is None:
                continue
            if not target.is_file():
                self.errors.append(ImportErrorInfo(
                    alias, uri, "import.missing-file",
                    f"import {alias!r} points at {uri!r}, which does not exist next to the document"))
                continue
            if target in _stack:
                chain = " -> ".join(p.name for p in (*_stack, target))
                self.errors.append(ImportErrorInfo(
                    alias, uri, "import.cycle", f"import cycle detected: {chain}"))
                continue
            if target in self._cache:
                self.imports[alias] = self._cache[target]
                continue
            try:
                loaded = load(target)
            except PenLoadError as exc:
                self.errors.append(ImportErrorInfo(
                    alias, uri, "import.load-failed", f"import {alias!r} ({uri!r}) failed to load: {exc}"))
                continue
            imp = ImportedDoc(alias=alias, path=target, doc=loaded.doc, index=_index_nodes(loaded.doc))
            self._cache[target] = imp
            imp.registry = ImportRegistry(loaded.doc, target.parent, doc_path=target,
                                          _stack=_stack + (target,), _cache=self._cache)
            self.imports[alias] = imp
            for sub_err in imp.registry.errors:
                if sub_err not in self.errors:
                    self.errors.append(sub_err)

    def resolve_node(self, qualified_id: str) -> tuple[dict, str, ImportedDoc] | None:
        """Resolve `alias:nodeId` (or nested `a:b:nodeId`) to `(node_dict, pointer, owner_imported_doc)`."""
        if ":" not in qualified_id:
            return None
        alias, rest = qualified_id.split(":", 1)
        imp = self.imports.get(alias)
        if imp is None:
            return None
        if rest in imp.index:
            node, ptr = imp.index[rest]
            return node, ptr, imp
        if ":" in rest and imp.registry is not None:
            return imp.registry.resolve_node(rest)
        return None

    def resolve_variable(self, qualified_name: str) -> tuple[dict, dict, ImportedDoc] | None:
        """Resolve `alias:varName` to `(var_def, themes_dict, owner_imported_doc)`."""
        if ":" not in qualified_name:
            return None
        alias, rest = qualified_name.split(":", 1)
        imp = self.imports.get(alias)
        if imp is None:
            return None
        variables = get(imp.doc, "variables")
        if isinstance(variables, dict) and rest in variables and isinstance(variables[rest], dict):
            themes = get(imp.doc, "themes")
            return variables[rest], (themes if isinstance(themes, dict) else {}), imp
        if ":" in rest and imp.registry is not None:
            return imp.registry.resolve_variable(rest)
        return None

    def all_reusable(self) -> list[tuple[str, dict, Path]]:
        """Every reusable component from direct imports as `(alias:id, node_dict, source_path)`."""
        out = []
        for alias, imp in self.imports.items():
            for nid, (node, _) in imp.index.items():
                if get(node, "reusable") not in (None, False) and isinstance(get(node, "reusable"), (bool, dict)):
                    out.append((f"{alias}:{nid}", node, imp.path))
        return out


__all__ = ["ImportErrorInfo", "ImportedDoc", "ImportRegistry"]
