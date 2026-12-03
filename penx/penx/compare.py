"""Compare two code exports element by element: Pen's (`Export(..., "html-css", ..., {includeLayerIds: true})`)
and penx's render.

Elements are keyed by `data-pencil-id`. Ids repeat inside instances (copies keep their prototype's id), so
the key is the chain of ancestor ids plus the occurrence number among siblings with the same chain.
Elements without an id (wrappers, fill layers, the page canvas) are transparent: their children attach to
the nearest ancestor with an id.

Reported:
- structure: matched keys / union of keys (Jaccard), elements only on one side, tag agreement;
- text: identical text content of matched elements;
- style: per CSS property, matched elements whose values agree (numbers within 0.01, colours compared
  case-insensitively, whitespace normalised), differ, or are set on one side only;
- markup: matched elements whose id-less descendants (SVG paths, gradient stops, fill layers) have the same
  tags, attributes and styles, numbers again within 0.01. Without it, an icon drawn as a stroke on one side
  and as a filled outline on the other would count as the same.

URLs (`url(...)` in styles, `src` and `href`) are compared exactly, or as resolved against each side's base when
the caller gives one: Pen's Export keeps a document's own relative image URLs, render writes absolute ones.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from html.parser import HTMLParser
from urllib.parse import urljoin

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}


@dataclass
class Element:
    tag: str
    pid: str | None
    style: dict
    attrs: dict = field(default_factory=dict)  # without style and data-pencil-*
    text: str = ""
    children: list["Element"] = field(default_factory=list)


class _Parser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Element("#root", None, {})
        self.stack = [self.root]
        self.raw_depth = 0  # inside <style>/<script>

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("style", "script"):
            self.raw_depth += 1
            return
        if tag == "br":
            self.stack[-1].text += "\n"
            return
        e = Element(tag, a.get("data-pencil-id"), parse_style(a.get("style") or ""), _attrs(a))
        self.stack[-1].children.append(e)
        if tag not in VOID:
            self.stack.append(e)

    def handle_startendtag(self, tag, attrs):
        if tag == "br":
            self.stack[-1].text += "\n"
            return
        a = dict(attrs)
        self.stack[-1].children.append(Element(tag, a.get("data-pencil-id"), parse_style(a.get("style") or ""),
                                               _attrs(a)))

    def handle_endtag(self, tag):
        if tag in ("style", "script"):
            self.raw_depth = max(0, self.raw_depth - 1)
            return
        if tag in VOID:
            return
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        if self.raw_depth == 0 and data.strip():
            self.stack[-1].text += data


def _attrs(a: dict) -> dict:
    return {k: " ".join((v or "").split()) for k, v in a.items() if k != "style" and not k.startswith("data-pencil-")}


def parse_style(s: str) -> dict:
    """Split `a: b; c: d` at semicolons outside parentheses and quotes."""
    out, buf, depth, quote = {}, "", 0, None
    for ch in s + ";":
        if quote:
            buf += ch
            if ch == quote:
                quote = None
        elif ch in "'\"":
            quote = ch
            buf += ch
        elif ch == "(":
            depth += 1
            buf += ch
        elif ch == ")":
            depth -= 1
            buf += ch
        elif ch == ";" and depth == 0:
            if ":" in buf:
                k, v = buf.split(":", 1)
                out[k.strip().lower()] = " ".join(v.split())
            buf = ""
        else:
            buf += ch
    return out


_URL = re.compile(r"""url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)""")


def resolved(root: Element, base: str) -> Element:
    """`root` with its URLs resolved against `base` (a URL), in place: one spelling per resource. An empty URL
    names no resource (it would resolve to the base itself) and stays empty."""
    def join(u: str) -> str:
        return urljoin(base, u) if u.strip() else ""

    def url(m: re.Match) -> str:
        return f'url("{join(next(g for g in m.groups() if g is not None))}")'

    stack = [root]
    while stack:
        e = stack.pop()
        e.style = {k: _URL.sub(url, v) for k, v in e.style.items()}
        e.attrs = {k: join(v) if k in ("src", "href") else v for k, v in e.attrs.items()}
        stack.extend(e.children)
    return root


def parse(html: str, base: str | None = None) -> Element:
    p = _Parser()
    p.feed(html)
    p.close()
    return resolved(p.root, base) if base else p.root


def keyed(root: Element) -> dict[str, Element]:
    """Elements with an id, keyed by ancestor-id chain plus sibling occurrence."""
    out: dict[str, Element] = {}

    def visit(e: Element, prefix: str, seen: Counter):
        for c in e.children:
            if c.pid is None:
                visit(c, prefix, seen)
                continue
            base = f"{prefix}/{c.pid}"
            n = seen[base]
            seen[base] += 1
            key = f"{base}#{n}" if n else base
            out[key] = c
            visit(c, key, Counter())

    visit(root, "", Counter())
    return out


def _text(e: Element) -> str:
    return " ".join(e.text.split())


# A CSS value as tokens: url(...) and quoted strings (compared exactly), hex colours, numbers (compared within
# 0.01), and the rest (keywords, units, functions, compared without case).
_CSS_TOKEN = re.compile(r"""(?P<exact>url\((?:"[^"]*"|'[^']*'|[^)]*)\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')"""
                        r"|(?P<hex>#[0-9a-fA-F]+)(?![\w-])"
                        r"|(?P<num>(?<![\w#.-])-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)"
                        r"""|(?P<word>[^\s,()"']+|[,()])""")


def _css_tokens(v: str) -> list[tuple[str, str]]:
    return [(m.lastgroup, m.group(m.lastgroup)) for m in _CSS_TOKEN.finditer(v)]


def same_value(a: str, b: str) -> bool:
    ta, tb = _css_tokens(a), _css_tokens(b)
    if len(ta) != len(tb):
        return False
    for (ka, va), (kb, vb) in zip(ta, tb):
        if ka != kb:
            return False
        if ka == "exact":
            if va != vb:
                return False
        elif ka == "num":
            if abs(float(va) - float(vb)) > 0.01:
                return False
        elif va.lower() != vb.lower():
            return False
    return True


# Attribute values (path data, viewBox, transform, points) as hex colours, numbers (within 0.01) and the rest.
# Only hex colours ignore case: path commands (`M` absolute, `m` relative), URLs and ids do not.
_ATTR_TOKEN = re.compile(r"(?P<hex>#[0-9a-fA-F]+)(?![\w-])|(?P<num>-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)"
                         r"|(?P<other>[A-Za-z_#%]+|[^\s,])")


def same_attr(a: str, b: str) -> bool:
    ta = [(m.lastgroup, m.group()) for m in _ATTR_TOKEN.finditer(a)]
    tb = [(m.lastgroup, m.group()) for m in _ATTR_TOKEN.finditer(b)]
    if len(ta) != len(tb):
        return False
    for (kx, x), (ky, y) in zip(ta, tb):
        if kx != ky:
            return False
        if kx == "num":
            if abs(float(x) - float(y)) > 0.01:
                return False
        elif (x.lower() != y.lower()) if kx == "hex" else (x != y):
            return False
    return True


def markup(e: Element) -> list[Element]:
    """The id-less children an element draws itself with (each with its own, up to the next ids)."""
    return [c for c in e.children if c.pid is None]


def same_markup(a: Element, b: Element) -> bool:
    """The id-less markup under `a` and `b` as trees: the same elements, nested the same way."""
    ma, mb = markup(a), markup(b)
    if len(ma) != len(mb):
        return False
    for x, y in zip(ma, mb):
        if x.tag != y.tag or set(x.attrs) != set(y.attrs) or set(x.style) != set(y.style):
            return False
        if not all(same_attr(x.attrs[k], y.attrs[k]) for k in x.attrs):
            return False
        if not all(same_value(x.style[k], y.style[k]) for k in x.style):
            return False
        if not same_markup(x, y):
            return False
    return True


def compare(reference_html: str, candidate_html: str, examples: int = 3, *, reference_base: str | None = None,
            candidate_base: str | None = None) -> dict:
    """`reference` is Pen's export, `candidate` penx's render. A base (a URL) resolves that side's URLs."""
    ref, cand = keyed(parse(reference_html, reference_base)), keyed(parse(candidate_html, candidate_base))
    both = [k for k in ref if k in cand]
    only_ref = [k for k in ref if k not in cand]
    only_cand = [k for k in cand if k not in ref]
    union = len(ref) + len(only_cand)
    tags = sum(1 for k in both if ref[k].tag == cand[k].tag)
    texts = [k for k in both if _text(ref[k]) or _text(cand[k])]
    text_same = sum(1 for k in texts if _text(ref[k]) == _text(cand[k]))
    drawn = [k for k in both if markup(ref[k]) or markup(cand[k])]
    markup_differ = [k for k in drawn if not same_markup(ref[k], cand[k])]
    props: dict[str, Counter] = defaultdict(Counter)
    samples: dict[str, list] = defaultdict(list)
    decl_total = decl_same = 0
    for k in both:
        a, b = ref[k].style, cand[k].style
        for p in sorted(set(a) | set(b)):
            decl_total += 1
            if p in a and p in b:
                if same_value(a[p], b[p]):
                    props[p]["same"] += 1
                    decl_same += 1
                    continue
                props[p]["differ"] += 1
                kind = "differ"
            else:
                kind = "pen-only" if p in a else "penx-only"
                props[p][kind] += 1
            if len(samples[p]) < examples:
                samples[p].append({"key": k, "kind": kind, "pen": a.get(p), "penx": b.get(p)})
    rows = []
    for p, c in props.items():
        total = sum(c.values())
        rows.append({"property": p, "total": total, "same": c["same"], "differ": c["differ"],
                     "penOnly": c["pen-only"], "penxOnly": c["penx-only"],
                     "agreement": round(c["same"] / total, 4) if total else 1.0, "examples": samples[p]})
    rows.sort(key=lambda r: (r["agreement"], -r["total"]))
    return {
        "elements": {"pen": len(ref), "penx": len(cand), "matched": len(both), "penOnly": len(only_ref),
                     "penxOnly": len(only_cand)},
        "structure": round(len(both) / union, 4) if union else 1.0,
        "tags": round(tags / len(both), 4) if both else 1.0,
        "text": {"compared": len(texts), "same": text_same,
                 "agreement": round(text_same / len(texts), 4) if texts else 1.0},
        "markup": {"compared": len(drawn), "same": len(drawn) - len(markup_differ),
                   "agreement": round(1 - len(markup_differ) / len(drawn), 4) if drawn else 1.0,
                   "examples": markup_differ[:examples * 3]},
        "style": {"declarations": decl_total, "same": decl_same,
                  "agreement": round(decl_same / decl_total, 4) if decl_total else 1.0, "properties": rows},
        "examples": {"penOnly": only_ref[:examples * 3], "penxOnly": only_cand[:examples * 3]},
    }


def markdown(r: dict, title: str) -> str:
    e = r["elements"]
    lines = [f"## {title}", "",
             "| measure | value |", "| --- | --- |"]
    if r.get("via"):
        lines.append(f"| penx output | {'Export with the layout pass' if r['via'] == 'export' else 'render, no layout'} |")
    lines += [f"| structure (matched / union of element keys) | {r['structure']:.2%} ({e['matched']} / "
              f"{e['matched'] + e['penOnly'] + e['penxOnly']}) |",
              f"| elements Pen / penx | {e['pen']} / {e['penx']} (only Pen {e['penOnly']}, only penx {e['penxOnly']}) |",
              f"| same tag | {r['tags']:.2%} |",
              f"| same text | {r['text']['agreement']:.2%} ({r['text']['same']} / {r['text']['compared']}) |",
              f"| same CSS declarations | {r['style']['agreement']:.2%} ({r['style']['same']} / "
              f"{r['style']['declarations']}) |",
              f"| same markup of id-less children (SVG paths, stops) | {r['markup']['agreement']:.2%} "
              f"({r['markup']['same']} / {r['markup']['compared']}) |", "",
              "| property | agree | differ | Pen only | penx only | example (Pen → penx) |",
              "| --- | ---: | ---: | ---: | ---: | --- |"]
    for p in r["style"]["properties"]:
        ex = p["examples"][0] if p["examples"] else None
        sample = f"`{ex['pen']}` → `{ex['penx']}`" if ex else ""
        lines.append(f"| {p['property']} | {p['agreement']:.1%} | {p['differ']} | {p['penOnly']} | {p['penxOnly']} | "
                     f"{sample.replace('|', '\\|')} |")
    return "\n".join(lines) + "\n"
