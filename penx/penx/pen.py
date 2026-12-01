"""Read-only access to an installed Pen app: its skill files and its editor bundle.

penx serves Pen's `read_skill`, `start_task` and `get_style` from the Pen install itself instead of copying
Pen's text into penx, so the answers follow the installed version. Nothing here writes, launches or
modifies Pen.

Sources, first found wins:
- `--pen-app PATH` / `PENX_PEN_APP`: an `app.asar` (with its `app.asar.unpacked` sibling), a folder with
  the app's files (`out/...`), or a snapshot ZIP of that folder (results/extracted-snapshot.zip);
- Windows: `%LOCALAPPDATA%\\Programs\\Pen\\resources\\app.asar` (the per-user installer's location);
- macOS: `/Applications/Pen.app/Contents/Resources/app.asar` (unverified: no macOS install was examined).

asar: an 8-byte pickle prefix whose second uint32 is the header size, then a pickle with the JSON header
(uint32 payload size, uint32 string length, string). File data starts at 8 + header size + `offset`; a file
marked `unpacked` lives under `app.asar.unpacked/`. When the header lists an `integrity.hash` (SHA-256 of
the whole file), penx checks it and refuses a mismatch.

`declaration` / `function_source` cut a top-level declaration out of the minified editor bundle so penx can
run Pen's own code (get_style) in its sandbox: `Runtime.call_pen` evaluates them and asks for every
`X is not defined` it hits. They tokenize strings, templates (with `${}` nesting), comments and regular
expression literals; a regular expression is recognised by the token before `/` (the usual heuristic).
"""
from __future__ import annotations

import bisect
import hashlib
import json
import os
import re
import struct
import sys
import zipfile
from pathlib import Path

EDITOR_BUNDLE = "out/editor/assets/index.js"
SKILL_ROOT = "out/skills/pen-dev"


class PenAppError(Exception):
    """No Pen app found, or a file is missing or does not match its recorded hash."""


def default_locations() -> list[Path]:
    found = []
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA")
        if base:
            found.append(Path(base) / "Programs" / "Pen" / "resources" / "app.asar")
    elif sys.platform == "darwin":
        found.append(Path("/Applications/Pen.app/Contents/Resources/app.asar"))  # unverified
    return found


class PenApp:
    """Files of one Pen app (asar, folder or snapshot ZIP), read-only."""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._asar: dict | None = None
        self._zip: zipfile.ZipFile | None = None
        self._cache: dict[str, bytes] = {}
        if self.path.is_dir():
            self.kind = "folder"
        elif self.path.suffix.lower() == ".zip":
            self.kind = "zip"
            self._zip = zipfile.ZipFile(self.path)
        elif self.path.is_file():
            self.kind = "asar"
            self._read_asar_header()
        else:
            raise PenAppError(f"Pen app not found at {self.path}")

    @classmethod
    def locate(cls, explicit: str | Path | None = None) -> "PenApp":
        candidates = [Path(explicit)] if explicit else []
        if not candidates and os.environ.get("PENX_PEN_APP"):
            candidates = [Path(os.environ["PENX_PEN_APP"])]
        if not candidates:
            candidates = default_locations()
        for c in candidates:
            if c.exists():
                return cls(c)
        where = ", ".join(str(c) for c in candidates) or "no default location on this platform"
        raise PenAppError(f"No Pen app found ({where}). Pass --pen-app with Pen's app.asar, its unpacked "
                          "folder, or a snapshot ZIP.")

    # ---- asar ---------------------------------------------------------------------------------------
    def _read_asar_header(self) -> None:
        with open(self.path, "rb") as f:
            head = f.read(16)
            if len(head) < 16:
                raise PenAppError(f"{self.path} is not an asar archive")
            _, header_size, _, json_size = struct.unpack("<4I", head)
            try:
                header = json.loads(f.read(json_size))
            except ValueError as exc:
                raise PenAppError(f"{self.path} has no readable asar header") from exc
        self._asar = header
        self._base = 8 + header_size

    def _asar_entry(self, rel: str) -> dict | None:
        node = self._asar
        for part in rel.split("/"):
            files = node.get("files") if isinstance(node, dict) else None
            if not isinstance(files, dict) or part not in files:
                return None
            node = files[part]
        return node if isinstance(node, dict) and "files" not in node else None

    def _read_asar(self, rel: str) -> bytes | None:
        entry = self._asar_entry(rel)
        if entry is None:
            return None
        if entry.get("unpacked"):
            p = self.path.with_name(self.path.name + ".unpacked").joinpath(*rel.split("/"))
            try:
                data = p.read_bytes()
            except OSError:
                return None
        else:
            with open(self.path, "rb") as f:
                f.seek(self._base + int(entry["offset"]))
                data = f.read(int(entry["size"]))
        want = (entry.get("integrity") or {}).get("hash")
        if want and hashlib.sha256(data).hexdigest() != want:
            raise PenAppError(f"{rel} in {self.path} does not match the hash its asar header records")
        return data

    # ---- common -------------------------------------------------------------------------------------
    def read(self, rel: str) -> bytes | None:
        """The file at `rel` (forward slashes, relative to the app root), or None when it doesn't exist."""
        if rel in self._cache:
            return self._cache[rel]
        if self.kind == "asar":
            data = self._read_asar(rel)
        elif self.kind == "zip":
            try:
                data = self._zip.read(rel)
            except KeyError:
                data = None
        else:
            p = self.path.joinpath(*rel.split("/"))
            data = p.read_bytes() if p.is_file() else None
        if data is not None and len(data) > 1 << 20:
            self._cache[rel] = data  # the editor bundle is read once
        return data

    def text(self, rel: str) -> str | None:
        data = self.read(rel)
        return None if data is None else data.decode("utf-8")

    def version(self) -> str | None:
        data = self.read("package.json")
        try:
            return json.loads(data).get("version") if data else None
        except ValueError:
            return None

    def read_skill_file(self, relative_path: str) -> str:
        """Pen's `readSkillFile` (out/desktop-resource-device.js): `path.resolve(skillRoot, p)` must stay
        inside the skill root, then the file is read as UTF-8."""
        root = "/" + SKILL_ROOT
        parts: list[str] = root.strip("/").split("/")
        for seg in re.split(r"[\\/]", relative_path):
            if seg in ("", "."):
                continue
            if seg == "..":
                if parts:
                    parts.pop()
                continue
            parts.append(seg)
        resolved = "/" + "/".join(parts)
        # Pen compares string prefixes (`filePath.startsWith(skillRoot)`), which lets `../pen-dev-x/...`
        # into a sibling folder; penx compares whole path components and keeps Pen's message.
        if (re.match(r"^[A-Za-z]:", relative_path) or relative_path.startswith(("/", "\\"))
                or not (resolved == root or resolved.startswith(root + "/"))):
            raise PenAppError(f'Invalid skill path: "{relative_path}"')
        rel = resolved.lstrip("/")
        if resolved == root:
            raise PenAppError("EISDIR: illegal operation on a directory, read")  # Node's readFile on a folder
        data = self.read(rel)
        if data is None:  # Node's message names the absolute path Pen tried
            raise PenAppError(f"ENOENT: no such file or directory, open '{self.path.joinpath(*rel.split('/'))}'")
        return data.decode("utf-8")

    def bundle(self) -> str:
        src = self.text(EDITOR_BUNDLE)
        if src is None:
            raise PenAppError(f"{EDITOR_BUNDLE} is missing from {self.path}")
        return src


# ---- minified JavaScript: cutting out declarations ----------------------------------------------------

_REGEX_BEFORE = set("(,=:[!&|?{};+-*%<>~^")
_KEYWORDS_BEFORE_REGEX = ("return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
                          "case", "do", "else", "yield", "await")


def _skip_string(src: str, i: int) -> int:
    q = src[i]
    i += 1
    while i < len(src):
        c = src[i]
        if c == "\\":
            i += 2
            continue
        if c == q:
            return i + 1
        i += 1
    raise ValueError("unterminated string")


def _skip_template(src: str, i: int) -> int:
    i += 1
    while i < len(src):
        c = src[i]
        if c == "\\":
            i += 2
            continue
        if c == "`":
            return i + 1
        if c == "$" and src.startswith("${", i):
            i = _skip_balanced(src, i + 1)
            continue
        i += 1
    raise ValueError("unterminated template")


def _skip_regex(src: str, i: int) -> int:
    i += 1
    in_class = False
    while i < len(src):
        c = src[i]
        if c == "\\":
            i += 2
            continue
        if c == "[":
            in_class = True
        elif c == "]":
            in_class = False
        elif c == "/" and not in_class:
            i += 1
            while i < len(src) and (src[i].isalnum() or src[i] in "_$"):
                i += 1
            return i
        elif c == "\n":
            raise ValueError("unterminated regular expression")
        i += 1
    raise ValueError("unterminated regular expression")


def _prev_significant(src: str, i: int) -> str:
    j = i - 1
    while j >= 0 and src[j] in " \t\r\n":
        j -= 1
    if j < 0:
        return "("
    if src[j].isalnum() or src[j] in "_$":
        k = j
        while k >= 0 and (src[k].isalnum() or src[k] in "_$"):
            k -= 1
        word = src[k + 1:j + 1]
        return word if word in _KEYWORDS_BEFORE_REGEX else "a"
    return src[j]


def _scan(src: str, i: int, stop) -> int:
    """Advance from `i` over code until `stop(src, i, depth)` is true at a code position; returns that i."""
    depth = 0
    n = len(src)
    while i < n:
        c = src[i]
        if c in "\"'":
            i = _skip_string(src, i)
            continue
        if c == "`":
            i = _skip_template(src, i)
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i)
            i = n if nl < 0 else nl
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            end = src.find("*/", i + 2)
            i = n if end < 0 else end + 2
            continue
        if c == "/":
            prev = _prev_significant(src, i)
            if prev in _REGEX_BEFORE or prev in _KEYWORDS_BEFORE_REGEX:
                i = _skip_regex(src, i)
                continue
        if stop(src, i, depth):
            return i
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        i += 1
    return i


def _skip_balanced(src: str, i: int) -> int:
    """`src[i]` opens a bracket; returns the index after its match."""
    end = _scan(src, i + 1, lambda s, k, d: d == 0 and s[k] in ")]}")
    return end + 1


def _function_sources(src: str, name: str):
    """(position, text) of every `function name(...){...}` (also `async function`), as written."""
    for m in re.finditer(r"(?<![\w$.])(?:async\s+)?function\s*\*?\s*" + re.escape(name) + r"\s*\(", src):
        try:
            params_end = _skip_balanced(src, m.end() - 1)
            body = src.index("{", params_end)
            yield m.start(), src[m.start():_skip_balanced(src, body)]
        except ValueError:
            continue


def function_source(src: str, name: str) -> str | None:
    """The first `function name(...){...}` (also `async function`) at any position, as written."""
    return next((text for _, text in _function_sources(src, name)), None)


_TOKEN = re.compile(r"""\"(?:[^"\\\n]|\\[\s\S])*\"|'(?:[^'\\\n]|\\[\s\S])*'|`|//[^\n]*|/\*[\s\S]*?\*/|/|[()\[\]{}]""")
_TEMPLATE_TEXT = re.compile(r"(?:[^`\\$]|\\[\s\S]|\$(?!\{))*")


class DepthIndex:
    """Bracket depth at any position of a script, from one regex-driven pass (strings, templates with `${}`,
    comments and regular expression literals are skipped as `_scan` does). Minified bundles reuse short
    names for locals, so a declaration at depth 0 is the module-level one a reference outside it means."""

    def __init__(self, src: str):
        pos, dep = [0], [0]
        depth = 0
        templates: list[int] = []  # depth outside each open `${`
        i, n = 0, len(src)

        def template_text(j: int) -> int:
            """Scan template text from j; returns the index after the closing backtick, or after `${`."""
            nonlocal depth
            j = _TEMPLATE_TEXT.match(src, j).end()
            if j >= n:
                return n
            if src[j] == "`":
                return j + 1
            templates.append(depth)  # `${`
            depth += 1
            pos.append(j + 2)
            dep.append(depth)
            return j + 2

        while i < n:
            m = _TOKEN.search(src, i)
            if m is None:
                break
            t, s = m.group(), m.start()
            i = m.end()
            if t == "`":
                i = template_text(i)
            elif t == "/":
                prev = _prev_significant(src, s)
                if prev in _REGEX_BEFORE or prev in _KEYWORDS_BEFORE_REGEX:
                    try:
                        i = _skip_regex(src, s)
                    except ValueError:
                        pass
            elif t in "([{":
                depth += 1
                pos.append(i)
                dep.append(depth)
            elif t in ")]}":
                depth -= 1
                pos.append(i)
                dep.append(depth)
                if t == "}" and templates and depth == templates[-1]:
                    templates.pop()
                    i = template_text(i)
        self._pos, self._dep = pos, dep

    def at(self, i: int) -> int:
        return self._dep[bisect.bisect_right(self._pos, i) - 1]


_FUNCTION_DECLARATION = re.compile(r"(?<![\w$.])(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(")
_FUNCTION_VALUE = re.compile(r"(?:\b(?:const|let|var)\s+|,)([\w$]+)\s*=\s*(?=(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>"
                             r"|(?:async\s+)?function\b)")
_IDENTIFIER = re.compile(r"(?<![\w$.])[A-Za-z_$][\w$]*")


def _filling_loops(src: str, end: int, name: str) -> str:
    """`for` statements right after the declaration ending at `src[end] == ";"` that fill `name`, as in svgo's
    `Qfe=new Map;for(const t of Phn)Qfe.set(t.name,t);` (a module-level registry is built that way)."""
    out = []
    used = re.compile(r"(?<![\w$.])" + re.escape(name) + r"\s*[.\[]")
    while end < len(src) and src[end] == ";":
        m = re.compile(r"\s*for\s*\(").match(src, end + 1)
        if m is None:
            break
        try:
            body = _skip_balanced(src, m.end() - 1)
            while body < len(src) and src[body].isspace():
                body += 1
            stop = _skip_balanced(src, body) if src[body] == "{" else _scan(
                src, body, lambda s, k, d: d == 0 and s[k] in ";)]}")
        except (ValueError, IndexError):
            break
        stmt = src[m.start():stop].strip()
        if not used.search(src, body, stop):
            break
        out.append(stmt + ("" if stmt.endswith("}") else ";"))
        end = stop  # another loop may follow after `;`
    return "".join(out)


_DESTRUCTURING = re.compile(r"(?:\b(?:const|let|var)\s*|,)(\{[^{}=]*\})\s*=(?![=>])")
_destructuring_cache: list = [None, []]  # [the script, its destructuring declarations]
_IDENT_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$")
# what stands right before a declared name, and right after it
_BEFORE_FUNCTION = re.compile(r"(?<![\w$.])(?:async\s+)?function\s*\*?\s*$")
_BEFORE_LET = re.compile(r"(?:\b(?:const|let|var)\s+|,)$")
_BEFORE_BARE = re.compile(r"(?:\b(?:let|var)\s+|,)$")
_BEFORE_CLASS = re.compile(r"(?<![\w$.])class\s+$")
_AFTER_FUNCTION = re.compile(r"\s*\(")
_AFTER_LET = re.compile(r"\s*=(?![=>])")
_AFTER_BARE = re.compile(r"\s*(?=[,;])")


def _destructurings(src: str) -> list:
    if _destructuring_cache[0] is not src:
        _destructuring_cache[:] = [src, list(_DESTRUCTURING.finditer(src))]
    return _destructuring_cache[1]


def declarations(src: str, name: str, depth: DepthIndex | None = None):
    """Candidate texts declaring `name`, each self-contained (a function declaration or a `let` statement).

    Minified code gives no scope information, so a match may be a local of the same name or sit inside a
    string; the caller tries them in order: with a `depth` index, module-level declarations first, and
    within each group a function declaration, then `const|let|var name=` and `,name=` initialisers (which
    end at the first `,` or `;` or closing bracket at their own depth) and object destructurings that bind
    `name`, then classes, then `let name;` for a declaration without an initialiser. Only the places where
    `name` occurs are examined, and a candidate's text is cut only when the caller asks for it."""
    def initialiser(start: int) -> tuple[int, str]:
        end = _scan(src, start, lambda s, k, d: d == 0 and s[k] in ",;)]}")
        return end, src[start:end].strip()

    def function(start, end):
        body = src.index("{", _skip_balanced(src, end - 1))
        return src[start:_skip_balanced(src, body)]

    def let(start, end):
        stop, init = initialiser(end)
        return f"let {name}={init};" + _filling_loops(src, stop, name) if init else None

    def cls(start, end):
        body = src.index("{", end)
        return f"let {name}=" + src[start:_skip_balanced(src, body)] + ";"

    def bare(start, end):  # `var a={},name;`: assigned later by the code that uses it
        return f"let {name};"

    found = []
    n = len(name)
    i = src.find(name)
    while i >= 0:
        j = i + n
        if (i == 0 or src[i - 1] not in _IDENT_CHARS) and (j >= len(src) or src[j] not in _IDENT_CHARS):
            lo = max(0, i - 40)
            for kind, before, after, make in ((0, _BEFORE_FUNCTION, _AFTER_FUNCTION, function),
                                              (1, _BEFORE_LET, _AFTER_LET, let),
                                              (2, _BEFORE_CLASS, None, cls),
                                              (3, _BEFORE_BARE, _AFTER_BARE, bare)):
                b = before.search(src, lo, i)
                if b is None:
                    continue
                a = after.match(src, j) if after is not None else None
                if after is None or a is not None:
                    found.append((kind, b.start(), a.end() if a is not None else j, make))
        i = src.find(name, j)
    binds = re.compile(r"[{,:]\s*" + re.escape(name) + r"\s*[,}=]")
    for m in _destructurings(src):  # `const{key:name}=init` (also shorthand `{name}`)
        if binds.search(m.group(1)):
            pattern = m.group(1)
            found.append((1, m.start(), m.end(), lambda start, end, p=pattern: (
                lambda init: f"let{p}={init};" if init else None)(initialiser(end)[1])))
    if depth is not None:
        found.sort(key=lambda f: (depth.at(f[1]) != 0, f[0], f[1]))
    else:
        found.sort(key=lambda f: (f[0], f[1]))
    for _, start, end, make in found:
        try:
            text = make(start, end)
        except ValueError:
            continue
        if text:
            yield text


class PenCode:
    """Pen functions run from the installed bundle: declarations are added as evaluation asks for them."""

    def __init__(self, app: PenApp, evaluate):
        self.app = app
        self.evaluate = evaluate  # (code, entry, args) -> dict, e.g. Runtime.call_pen
        self._src: str | None = None
        self._decls: dict[str, str] = {}
        self._candidates: dict[str, object] = {}
        self._depth: DepthIndex | None = None
        self._functions: dict[str, tuple[int, int, int]] | None = None
        self._pulled: list[str] = []  # declared by `_pull` since the last evaluation
        self._unpulled: set[str] = set()  # left to evaluation: their text did not parse with the rest

    def _depth_index(self) -> DepthIndex:
        if self._depth is None:
            self._depth = DepthIndex(self.source())
        return self._depth

    def _next(self, name: str) -> bool:
        it = self._candidates.setdefault(name, declarations(self.source(), name, self._depth_index()))
        text = next(it, None)
        if text is None:
            return False
        # dependencies go first: a new name was asked for by code already listed
        self._decls = {name: text, **{k: v for k, v in self._decls.items() if k != name}}
        self._pull(text)
        return True

    def _function_index(self) -> dict[str, tuple[int, int, int]]:
        """Module-level declarations whose evaluation runs nothing: `function name(` and `name=` with an arrow
        function or function expression. name -> (kind, start, end of the match)."""
        if self._functions is None:
            src, depth, idx = self.source(), self._depth_index(), {}
            for kind, pat in enumerate((_FUNCTION_DECLARATION, _FUNCTION_VALUE)):
                for m in pat.finditer(src):
                    if depth.at(m.start()) == 0:
                        idx.setdefault(m.group(1), (kind, m.start(), m.end()))
            self._functions = idx
        return self._functions

    def _pull(self, text: str) -> None:
        """Declare the module-level functions `text` names before evaluation asks for them one at a time
        (each round re-runs every declaration). Declaring them runs no code, so an unneeded one (a local
        that shares a module-level name) costs only parsing; names declared some other way stay lazy."""
        index, src = self._function_index(), self.source()
        todo = [text]
        while todo:
            for name in dict.fromkeys(_IDENTIFIER.findall(todo.pop())):
                if name in self._decls or name not in index or name in self._unpulled:
                    continue
                kind, start, end = index[name]
                try:
                    if kind == 0:
                        body = src.index("{", _skip_balanced(src, end - 1))
                        found = src[start:_skip_balanced(src, body)]
                    else:
                        init = src[end:_scan(src, end, lambda s, k, d: d == 0 and s[k] in ",;)]}")].strip()
                        found = f"let {name}={init};"
                except ValueError:
                    continue
                if "import.meta" in found:  # module-only syntax: the classic Worker script would not parse
                    continue
                self._decls = {name: found, **self._decls}
                self._pulled.append(name)
                todo.append(found)

    def source(self) -> str:
        if self._src is None:
            self._src = self.app.bundle()
        return self._src

    def define(self, name: str, text: str) -> None:
        """Add penx's own declaration (glue code that calls Pen's functions by their bundle names)."""
        self._decls = {name: text, **{k: v for k, v in self._decls.items() if k != name}}
        self._pull(text)

    def include(self, name: str) -> None:
        """Declare `name` from the bundle now, for code that assigns it before anything reads it."""
        if name not in self._decls and not self._next(name):
            raise PenAppError(f"{name} is not in {EDITOR_BUNDLE}")

    def call(self, entry: str, *args, modules: dict[str, str] | None = None) -> dict:
        if entry not in self._decls and not self._next(entry):
            raise PenAppError(f"{entry} is not in {EDITOR_BUNDLE}")
        last = entry
        for _ in range(400):
            pulled, self._pulled = self._pulled, []
            r = self.evaluate("\n".join(self._decls.values()), entry, list(args), modules)
            if r.get("ok"):
                return r
            msg = r.get("message") or ""
            tdz = re.match(r"Cannot access '([\w$]+)' before initialization$", msg)
            if r.get("name") == "ReferenceError" and tdz and tdz.group(1) in self._decls:
                first = tdz.group(1)  # a `let` read before its turn: declare it first
                self._decls = {first: self._decls[first], **{k: v for k, v in self._decls.items() if k != first}}
                continue
            m = re.match(r"([\w$]+) is not defined$", msg)
            if r.get("name") == "ReferenceError" and m and m.group(1) not in self._decls:
                last = m.group(1)
                if not self._next(last):
                    raise PenAppError(f"{last} (needed by {entry}) is not in {EDITOR_BUNDLE}")
                continue
            if r.get("name") == "SyntaxError":
                if pulled:  # take back what `_pull` added before blaming the declaration asked for
                    self._unpulled.update(pulled)
                    self._decls = {k: v for k, v in self._decls.items() if k not in self._unpulled}
                    continue
                if not self._next(last):
                    raise PenAppError(f"no declaration of {last} in {EDITOR_BUNDLE} parses: {r.get('message')}")
                continue
            return r
        raise PenAppError(f"{entry} needs too many declarations from {EDITOR_BUNDLE}")


def declared_before(src: str, marker: str) -> str | None:
    """Name of the nearest class or function declared before the first occurrence of `marker`
    (`class NAME{`, `NAME=class`, `function NAME(`)."""
    at = src.find(marker)
    if at < 0:
        return None
    pat = r"(?<![\w$.])(?:class\s+([\w$]+)\s*(?:extends\s+[\w$.]+\s*)?\{|([\w$]+)=class\b|function\s+([\w$]+)\s*\()"
    names = list(re.finditer(pat, src[max(0, at - 20000):at]))
    if not names:
        return None
    m = names[-1]
    return m.group(1) or m.group(2) or m.group(3)


def enclosing_function(src: str, marker: str) -> str | None:
    """Name of the nearest `function NAME(` that starts before the first occurrence of `marker`."""
    at = src.find(marker)
    if at < 0:
        return None
    names = list(re.finditer(r"(?<![\w$.])function\s+([\w$]+)\s*\(", src[max(0, at - 20000):at]))
    return names[-1].group(1) if names else None
