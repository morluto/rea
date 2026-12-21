"""Extract gettext catalogs and render language editions of authored static HTML."""

from bisect import bisect_right
from collections import Counter
from dataclasses import dataclass
from functools import cache, cached_property
from html import escape, unescape
from xml.parsers import expat
from html.parser import HTMLParser, attrfind_tolerant, tagfind_tolerant
import json
import os
from pathlib import Path
import re
import shutil
from string import Formatter
from tempfile import mkdtemp
from urllib.parse import quote, unquote, urlunsplit

import html5lib
import polib

from website import ElementContext, HeadTitleParser, HTML_RAW_TEXT, HTML_TEXT_WITH_ENTITIES, SITE_ORIGIN, first_attributes, is_css_style, remove_publication_staging
from website_references import (
    css_references, rewrite_stylesheet_urls, SVG_URL_PRESENTATION_ATTRIBUTES, svg_presentation_urls,
    declaration_urls, local_reference, reference_attributes, refresh_target, rewrite_declaration_urls,
    SVG_FILE_ELEMENTS, preserve_empty_delimiters, split_reference, srcset_attribute, srcset_candidates, srcset_references,
    url_path_requires_directory,
)


TEXT_ELEMENTS = frozenset((*HTML_RAW_TEXT, *HTML_TEXT_WITH_ENTITIES))
INLINE = {"a", "abbr", "b", "bdi", "br", "cite", "code", "em", "i", "kbd", "mark", "s", "small", "span", "strong", "sub", "sup", "time", "u"}
PROSE = {"a", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "figcaption", "caption", "summary", "label", "button", "th", "td", "span", "strong", "small", "cite", "blockquote", "output"}
PROTECTED = {"code", "kbd", "pre", "script", "style", "svg", "math"}
P_CLOSING_STARTS = frozenset((
    "address article aside blockquote details dialog div dl fieldset figcaption figure "
    "footer form h1 h2 h3 h4 h5 h6 header hgroup hr main menu nav ol p pre search "
    "section table ul dt dd"
).split())
P_SCOPE_BOUNDARIES = frozenset((
    "applet", "button", "caption", "html", "marquee", "object", "table", "td", "th", "template",
))
LIST_ITEM_PARENTS = frozenset(("ol", "menu", "ul"))
LIST_ITEM_SCOPE_BOUNDARIES = frozenset((
    "applet", "caption", "html", "marquee", "menu", "object", "ol", "table", "td", "th", "template", "ul",
))
DEFINITION_ITEM_SCOPE_BOUNDARIES = frozenset((
    "applet", "caption", "dl", "html", "marquee", "object", "table", "td", "th", "template",
))
TABLE_ITEM_SCOPE_BOUNDARIES = frozenset(("html", "table", "template"))
TABLE_CELLS = ("td", "th")
TABLE_ROWS = ("tr",)
TABLE_SECTIONS = ("tbody", "thead", "tfoot")
RUBY_ANNOTATIONS = ("rb", "rtc", "rt", "rp")
OPTGROUP_SCOPE_BOUNDARIES = frozenset((
    "applet", "caption", "datalist", "html", "marquee", "object", "select", "table", "td", "th", "template",
))
OPTION_SCOPE_BOUNDARIES = OPTGROUP_SCOPE_BOUNDARIES | {"optgroup"}
ATTRIBUTES = {
    "alt", "aria-label", "aria-description", "aria-valuetext", "aria-roledescription",
    "aria-braillelabel", "aria-brailleroledescription", "aria-placeholder", "title", "placeholder",
}
PLACEHOLDER = re.compile(r"\{([a-zA-Z][a-zA-Z0-9_]*)\}")
LITERALS = {"REA", "Reverse Engineer Anything", "REA · Reverse Engineer Anything", "GitHub", "Discord", "FAQ", "MCP", "CLI", "CSV", "JSON", "HTML", "CSS", "JavaScript", "Electron", "Hopper", "Ghidra", "IDA", "Windows", "Linux", "macOS", "Notion", "DX-Ball", "TH04", "TH08", "TH095", "Aegis", "SHA-1", "HMAC", "Node.js", "Windows PowerShell", "macOS · Homebrew", "npm", "npx", "DOS", "PC-98"}
FALLBACK_NOTICE = "Translation is being updated. Read this page in English for now."
SUGGESTION_OFFER = "View this page in English"
SUGGESTION_DISMISS = "Dismiss"
SUGGESTION_NOTES = {
    SUGGESTION_OFFER: "Offer this page in your own language and name it, for example Ver esta página em português.",
    SUGGESTION_DISMISS: "Accessible name of the button that hides the language offer.",
}


LANGUAGE_CODE = re.compile(r"[a-z]{2}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?")


def is_language_code(value):
    """Recognize canonical language, optional script and region inventory codes."""
    return LANGUAGE_CODE.fullmatch(value) is not None


def readme_edition_paths(root):
    """Return repo-relative README editions: root English plus docs/readme translations."""
    editions = set()
    if (root / "README.md").is_file():
        editions.add("README.md")
    folder = root / "docs" / "readme"
    if folder.is_dir():
        editions.update(
            f"docs/readme/{path.name}"
            for path in folder.glob("README_*.md")
            if path.is_file()
        )
    return editions


def languages(root):
    """Load the website language inventory and check it against README editions."""
    path = root / "website/locales/languages.json"
    editions = readme_edition_paths(root)
    if not path.exists():
        if any(edition != "README.md" for edition in editions):
            raise ValueError("Missing languages.json for the translated README editions")
        return [{"code": "en", "name": "English", "readme": "README.md", "dir": "ltr"}]

    def unique_fields(pairs):
        fields = {}
        for key, value in pairs:
            if key in fields:
                raise ValueError(f"{path}: duplicate language field: {key}")
            fields[key] = value
        return fields

    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    if not isinstance(data, list) or not data or not isinstance(data[0], dict) or data[0].get("code") != "en":
        raise ValueError("languages.json must start with English")
    codes, filenames = set(), set()
    for item in data:
        if not isinstance(item, dict) or set(item) != {"code", "name", "readme", "dir"}:
            raise ValueError("Each language needs code, name, readme and dir")
        if not all(isinstance(value, str) and value.strip() for value in item.values()):
            raise ValueError("Language fields must be nonempty strings")
        if not is_language_code(item["code"]) or item["code"] in codes:
            raise ValueError(f"Invalid or duplicate language: {item['code']}")
        if item["dir"] not in ("ltr", "rtl"):
            raise ValueError(f"Invalid text direction: {item['code']}")
        if item["readme"] in filenames:
            raise ValueError(f"Duplicate README edition: {item['readme']}")
        codes.add(item["code"])
        filenames.add(item["readme"])
    if data[0]["readme"] != "README.md":
        raise ValueError("English must use the root README.md")
    if editions and filenames != editions:
        raise ValueError("Website languages must match the README language editions")
    return data


def reading_pages(site):
    """Discover authored reading pages, leaving target applications untouched."""
    from website import NOTES_FIXTURES, indexable_pages
    return [path for path, _, _ in indexable_pages(site, NOTES_FIXTURES)]


def localized_path(relative, code):
    """Keep English's existing routes and prefix other editions with their language."""
    return Path(relative) if code == "en" else Path(code) / relative


def localized_figure_path(relative, code):
    return Path("assets/localized") / code / relative.relative_to("assets")


def language_markup(root, relative, code="en", available=None, suggestions=None, *, inventory=None):
    """Render a keyboard-accessible same-page selector and reciprocal hreflang links.

    Suggestions map a language code to its own offer and dismiss labels; the
    browser-language offer reads them from the selector's translated choices.
    """
    from website import page_route
    if inventory is None:
        inventory = languages(root)
    available = set(available) if available is not None else {item["code"] for item in inventory}
    current = next(item for item in inventory if item["code"] == code)
    route = page_route(Path("."), Path(".") / relative)
    depth = len(localized_path(relative, code).parent.parts)
    base = "../" * depth or "./"
    choices, alternates = [], []
    for item in inventory:
        target = ("" if item["code"] == "en" else item["code"] + "/") + route
        href = base + target
        active = ' aria-current="true"' if item["code"] == code else ""
        fallback = " · English" if item["code"] not in available else ""
        labels = (suggestions or {}).get(item["code"]) if item["code"] in available else None
        offer = f' data-offer="{escape(labels[0], quote=True)}" data-dismiss="{escape(labels[1], quote=True)}"' if labels else ""
        choices.append(f'<a href="{href}" lang="{item["code"]}" dir="{item["dir"]}" data-language="{item["code"]}"{offer}{active}>{escape(item["name"])}{fallback}</a>')
        if item["code"] in available:
            alternates.append(f'<!-- prettier-ignore -->\n<link rel="alternate" hreflang="{item["code"]}" href="{SITE_ORIGIN}/{target}" />')
    alternates.append(f'<!-- prettier-ignore -->\n<link rel="alternate" hreflang="x-default" href="{SITE_ORIGIN}/{route}" />')
    selector = '<details class="language-picker" data-i18n-skip><summary><span aria-hidden="true">文 / A</span> <span>' + escape(current["name"]) + '</span></summary><nav aria-label="' + escape(current["name"], quote=True) + '">' + "".join(choices) + "</nav></details>"
    return selector, "\n".join(alternates)


class Node:
    """Keep exact source spans so translating prose cannot reserialize code blocks."""

    def __init__(self, tag, attrs, start, open_end, line, *, parent=None, namespace="html"):
        self.tag, self.attrs, self.start, self.open_end = tag, dict(attrs), start, open_end
        self.end_start, self.end, self.line = open_end, open_end, line
        self.namespace = namespace
        self.attribute_spans = None
        self.children = []
        self.parent = parent
        self.in_template = (tag == "template" and namespace == "html") or (
            parent is not None and parent.in_template
        )


class BodyStarted(Exception):
    """The implicit head position cannot change once the body starts."""


class ImplicitHeadScanner(HeadTitleParser):
    def _start_body(self):
        raise BodyStarted

    def scan(self, source):
        try:
            self.feed(source)
            self.close()
        except BodyStarted:
            pass
        return self.implicit_head_start_position


class Document(HTMLParser):
    """Parse structure while retaining original start tags, text and source positions."""

    def __init__(self, source, *, track_attribute_spans=False):
        super().__init__(convert_charrefs=False)
        self.source = source
        self.track_attribute_spans = track_attribute_spans
        self.offsets = [0]
        for match in re.finditer("\n", source):
            self.offsets.append(match.end())
        self.root = Node("document", [], 0, 0, 1)
        self.root.end = self.root.end_start = len(source)
        self.stack, self.nodes = [self.root], []
        self.elements = ElementContext()
        self.element_nodes, self.dom_stack = [], [self.root]
        self.implicit_head_start_position = ImplicitHeadScanner().scan(source)
        self.feed(source)
        self.close()
        while (
            len(self.stack) > 1 and self.stack[-1].namespace == "html"
            and self.stack[-1].tag in ("p", "head", "body", "html")
        ):
            self._close_implicit(self.stack[-1], len(source))
        if len(self.stack) != 1:
            raise ValueError(f"Unclosed HTML element: {self.stack[-1].tag}")

    def position(self):
        line, column = self.getpos()
        return self.offsets[line - 1] + column

    def handle_starttag(self, tag, attrs):
        namespace = self._start_tag(tag, attrs, self_closing=False)
        if namespace == "html" and tag == "textarea":
            self.set_cdata_mode(tag)

    def _close_implicit(self, node, position):
        self.stack.pop()
        node.end_start = node.end = position
        if self.dom_stack[-1] is node:
            self.dom_stack.pop()
        if self.element_nodes and self.element_nodes[-1] is node:
            self.element_nodes.pop()
        self.elements.end(node.tag)

    def _close_paragraph(self, position):
        for open_node in reversed(self.stack[1:]):
            if open_node.namespace != "html":
                return
            if open_node.tag == "p":
                if self.stack[-1] is not open_node:
                    raise ValueError(f"Unclosed HTML element: {self.stack[-1].tag}")
                self._close_implicit(open_node, position)
                return
            if open_node.tag in P_SCOPE_BOUNDARIES:
                return

    def _close_implied_paragraph(self, tag):
        for open_node in reversed(self.stack[1:]):
            if open_node.tag == tag:
                break
            if open_node.namespace != "html" or open_node.tag != "p":
                return
        else:
            return
        position = self.position()
        while self.stack[-1].tag != tag:
            self._close_implicit(self.stack[-1], position)

    def _close_implied_list_item(self, position):
        for index in range(len(self.stack) - 1, 0, -1):
            open_node = self.stack[index]
            if open_node.namespace != "html" or open_node.tag in LIST_ITEM_SCOPE_BOUNDARIES:
                return
            if open_node.tag != "li":
                continue
            for child in self.stack[index + 1:]:
                if child.namespace != "html" or child.tag != "p":
                    raise ValueError(f"Unclosed HTML element: {child.tag}")
            while len(self.stack) > index:
                self._close_implicit(self.stack[-1], position)
            return

    def _close_implied_definition_item(self, position, parent_tag=None):
        for index in range(len(self.stack) - 1, 0, -1):
            open_node = self.stack[index]
            if open_node.namespace != "html" or open_node.tag == parent_tag or open_node.tag in DEFINITION_ITEM_SCOPE_BOUNDARIES:
                return
            if open_node.tag not in ("dt", "dd"):
                continue
            if parent_tag is not None:
                parent = open_node.parent
                if open_node.tag != "dd" or parent.tag != parent_tag:
                    return
                if parent_tag == "div" and (parent.parent is None or parent.parent.tag != "dl"):
                    return
            for child in self.stack[index + 1:]:
                if child.namespace != "html" or child.tag != "p":
                    raise ValueError(f"Unclosed HTML element: {child.tag}")
            while len(self.stack) > index:
                self._close_implicit(self.stack[-1], position)
            return

    def _close_implied_item(self, position, tags, boundaries):
        for index in range(len(self.stack) - 1, 0, -1):
            open_node = self.stack[index]
            if open_node.namespace != "html" or open_node.tag in boundaries:
                return
            if open_node.tag not in tags:
                continue
            for child in self.stack[index + 1:]:
                if child.namespace != "html" or child.tag != "p":
                    raise ValueError(f"Unclosed HTML element: {child.tag}")
            while len(self.stack) > index:
                self._close_implicit(self.stack[-1], position)
            return

    def _close_implied_ruby_items(self, position, boundaries):
        for index in range(len(self.stack) - 1, 0, -1):
            open_node = self.stack[index]
            if open_node.namespace != "html":
                return
            if open_node.tag in boundaries:
                for child in self.stack[index + 1:]:
                    if child.namespace != "html" or child.tag not in RUBY_ANNOTATIONS:
                        raise ValueError(f"Unclosed HTML element: {child.tag}")
                while len(self.stack) > index + 1:
                    self._close_implicit(self.stack[-1], position)
                return
            if open_node.tag in ("ruby", "template"):
                return

    def _start_implicit_head(self, position):
        """Represent an omitted HTML head start tag in the source-position tree."""
        parent = self.dom_stack[-1]
        head = Node("head", [], position, position, self.getpos()[0], parent=parent)
        head.end_start = head.end = position
        parent.children.append(head)
        self.nodes.append(head)
        self.stack.append(head)
        self.dom_stack.append(head)
        self.elements.start("head", [], False)
        self.element_nodes.append(head)

    def _start_tag(self, tag, attrs, *, self_closing):
        raw_attrs = attrs
        attrs = first_attributes(attrs)
        start = self.position()
        if tag not in HeadTitleParser.HEAD_CONTENT and (head := self._open_head()):
            self._close_implicit(head, start)
        namespace = self.elements.namespace_for(tag, attrs)
        if self.getpos() == self.implicit_head_start_position:
            self._start_implicit_head(start)
        if namespace == "html" and tag == "li":
            self._close_implied_list_item(start)
        if namespace == "html" and tag in ("dt", "dd"):
            self._close_implied_definition_item(start)
        if namespace == "html" and tag in P_CLOSING_STARTS:
            self._close_paragraph(start)
        if namespace == "html" and tag in (*TABLE_CELLS, *TABLE_ROWS, *TABLE_SECTIONS, "colgroup", "caption"):
            self._close_implied_item(start, ("colgroup",), TABLE_ITEM_SCOPE_BOUNDARIES)
        if namespace == "html" and tag in (*TABLE_CELLS, *TABLE_ROWS, *TABLE_SECTIONS):
            self._close_implied_item(start, TABLE_CELLS, TABLE_ITEM_SCOPE_BOUNDARIES)
        if namespace == "html" and tag in (*TABLE_ROWS, *TABLE_SECTIONS):
            self._close_implied_item(start, TABLE_ROWS, TABLE_ITEM_SCOPE_BOUNDARIES)
        if namespace == "html" and tag in TABLE_SECTIONS:
            self._close_implied_item(start, TABLE_SECTIONS, TABLE_ITEM_SCOPE_BOUNDARIES)
        if namespace == "html" and tag in ("rb", "rtc"):
            self._close_implied_ruby_items(start, ("ruby",))
        if namespace == "html" and tag in ("rt", "rp"):
            self._close_implied_ruby_items(start, ("ruby", "rtc"))
        if namespace == "html" and tag in ("option", "optgroup", "hr"):
            self._close_implied_item(start, ("option",), OPTION_SCOPE_BOUNDARIES)
        if namespace == "html" and tag in ("optgroup", "hr"):
            self._close_implied_item(start, ("optgroup",), OPTGROUP_SCOPE_BOUNDARIES)
        namespace = self.elements.start(tag, attrs, self_closing)
        tracked = (
            (namespace != "html" and not self_closing)
            or (namespace == "html" and tag != "template" and tag not in ElementContext.HTML_VOID_ELEMENTS)
        )
        remaining = len(self.elements.elements) - int(tracked)
        while len(self.element_nodes) > remaining:
            closed = self.element_nodes.pop()
            del self.dom_stack[self.dom_stack.index(closed):]
        raw = self.get_starttag_text()
        node = Node(tag, attrs, start, start + len(raw), self.getpos()[0],
                    parent=self.dom_stack[-1], namespace=namespace)
        if self.track_attribute_spans and attrs:
            node.attribute_spans = {}
            cursor = tagfind_tolerant.match(raw, 1).end()
            for name, _ in raw_attrs:
                match = attrfind_tolerant.match(raw, cursor)
                if not match or match[1].lower() != name:
                    raise ValueError(f"Cannot locate {name} on line {node.line}")
                cursor = match.end()
                value = match[3]
                if name in node.attribute_spans:
                    node.attribute_spans[name] = None
                elif value is None:
                    offset = start + match.end(1)
                    node.attribute_spans[name] = (offset, offset, "=")
                else:
                    node.attribute_spans[name] = (
                        start + match.start(3), start + match.end(3), ""
                    )
        node.parent.children.append(node)
        self.nodes.append(node)
        if namespace != "html" or tag not in ElementContext.HTML_VOID_ELEMENTS:
            self.stack.append(node)
            if namespace == "html" or not self_closing:
                self.dom_stack.append(node)
        if tracked:
            self.element_nodes.append(node)
        return namespace

    def handle_startendtag(self, tag, attrs):
        namespace = self._start_tag(tag, attrs, self_closing=True)
        if namespace == "html":
            if tag in TEXT_ELEMENTS:
                self.set_cdata_mode(tag)
            return
        self.stack.pop()

    def handle_endtag(self, tag):
        if tag in ("body", "html") and (head := self._open_head()):
            self._close_implicit(head, self.position())
        if tag == "html":
            while (
                len(self.stack) > 1 and self.stack[-1].namespace == "html"
                and self.stack[-1].tag in ("p", "body")
            ):
                self._close_implicit(self.stack[-1], self.position())
        if tag in ("optgroup", "datalist", "select"):
            self._close_implied_item(self.position(), ("option",), OPTION_SCOPE_BOUNDARIES)
        if tag in ("datalist", "select"):
            self._close_implied_item(self.position(), ("optgroup",), OPTGROUP_SCOPE_BOUNDARIES)
        if tag == "table":
            self._close_implied_item(self.position(), ("colgroup",), TABLE_ITEM_SCOPE_BOUNDARIES)
        if tag in (*TABLE_ROWS, *TABLE_SECTIONS, "table"):
            self._close_implied_item(self.position(), TABLE_CELLS, TABLE_ITEM_SCOPE_BOUNDARIES)
        if tag in (*TABLE_SECTIONS, "table"):
            self._close_implied_item(self.position(), TABLE_ROWS, TABLE_ITEM_SCOPE_BOUNDARIES)
        if tag == "table":
            self._close_implied_item(self.position(), TABLE_SECTIONS, TABLE_ITEM_SCOPE_BOUNDARIES)
        if tag == "rtc":
            self._close_implied_ruby_items(self.position(), ("rtc",))
        if tag == "ruby":
            self._close_implied_ruby_items(self.position(), ("ruby",))
        if tag in ("dl", "div") and self.stack[-1].tag != tag:
            self._close_implied_definition_item(self.position(), parent_tag=tag)
        if tag in LIST_ITEM_PARENTS and (len(self.stack) < 2 or self.stack[-1].tag != tag):
            self._close_implied_list_item(self.position())
        if len(self.stack) < 2 or self.stack[-1].tag != tag:
            self._close_implied_paragraph(tag)
        if len(self.stack) < 2 or self.stack[-1].tag != tag:
            raise ValueError(f"Unbalanced HTML at line {self.getpos()[0]}: </{tag}>")
        self.elements.end(tag)
        node = self.stack.pop()
        node.end_start = self.position()
        node.end = self.source.index(">", node.end_start) + 1
        if self.element_nodes and self.element_nodes[-1] is node:
            self.element_nodes.pop()
        if self.dom_stack[-1] is node:
            self.dom_stack.pop()

    def handle_comment(self, data):
        start = self.position()
        opener_length = 4 if self.source.startswith("<!--", start) else 2
        closer = self.source.find(">", start + opener_length + len(data))
        end = len(self.source) if closer == -1 else closer + 1
        node = Node("!--", [], start, end, self.getpos()[0], parent=self.dom_stack[-1])
        node.end_start = start
        node.parent.children.append(node)
        self.nodes.append(node)

    @cached_property
    def shared_regions(self):
        starts, regions = {}, {}
        for node in self.nodes:
            if node.tag != "!--" or node.in_template:
                continue
            marker = re.fullmatch(r"<!-- website:(sharing|header|footer):(start|end) -->",
                                  self.source[node.start:node.open_end])
            if marker:
                name, edge = marker.groups()
                if edge == "start":
                    starts[name] = node.start
                elif name in starts:
                    regions[name] = (starts.pop(name), node.start)
        return regions

    def _open_head(self):
        node = self.stack[-1]
        return node if node.tag == "head" and node.namespace == "html" else None

    def _record_text(self, start, end):
        if head := self._open_head():
            raw = self.source[start:end]
            content = raw.lstrip(" \t\r\n\f")
            if unescape(content).strip(" \t\r\n\f"):
                body_start = end - len(content)
                if start < body_start:
                    head.children.append((start, body_start))
                self._close_implicit(head, body_start)
                start = body_start
        self.dom_stack[-1].children.append((start, end))

    def handle_data(self, data):
        start = self.position()
        self._record_text(start, start + len(data))

    def handle_entityref(self, name):
        self.record_reference(len(name) + 1)

    def handle_charref(self, name):
        self.record_reference(len(name) + 2)

    def record_reference(self, length):
        start = self.position()
        end = start + length
        if self.source.startswith(";", end):
            end += 1
        self._record_text(start, end)


def translation_disabled(node):
    return "data-i18n-skip" in node.attrs or (node.attrs.get("translate") or "").lower() == "no"


def skipped(node, *, protected=PROTECTED):
    """Respect inert templates, protected evidence and explicit exclusions."""
    if node.in_template:
        return True
    while node:
        if node.tag in protected or translation_disabled(node):
            return True
        node = node.parent
    return False


def translatable(text):
    """Leave identifiers, product names and numeric evidence as literal source."""
    literal = re.fullmatch(r"0x[0-9a-fA-F]+|code\[\d+\]\s*=\s*\d+|× pan_scale", text)
    return bool(re.search(r"[a-zA-Z]", text)) and text not in LITERALS and not literal and not re.fullmatch(r"[\w./\\:-]+\.(?:exe|dll|js|json|html|asar|apk|zip|cpp|h|svg)", text, flags=re.IGNORECASE)


def inline(node):
    return all(not isinstance(child, Node) or child.tag == "!--" or (child.tag in INLINE and inline(child)) for child in node.children)


def unit_text(document, node):
    """Represent inline markup and code as named placeholders in a complete sentence."""
    slots, parts = {}, []

    def slot(value):
        key = f"ph{len(slots)}"
        slots[key] = value
        return "{" + key + "}"

    def visit(child):
        if not isinstance(child, Node):
            parts.append(unescape(document.source[child[0]:child[1]]))
        elif child.tag == "!--" or child.tag in {"code", "kbd"} or translation_disabled(child):
            parts.append(slot(document.source[child.start:child.end]))
        else:
            parts.append(slot(document.source[child.start:child.open_end]))
            for descendant in child.children:
                visit(descendant)
            if child.end > child.end_start:
                parts.append(slot(document.source[child.end_start:child.end]))
    for child in node.children:
        visit(child)
    return re.sub(r"\s+", " ", "".join(parts)).strip(), slots


def prose_units(source, path):
    """Extract paragraph-sized units, or individual orphan text when structure requires it."""
    return document_prose_units(Document(source), path)


def document_prose_units(document, path):
    source = document.source
    units = []
    shared_bounds = document.shared_regions.values()
    submitted_lists = {
        node.attrs["list"] for node in document.nodes
        if node.namespace == "html" and node.tag == "input" and not node.in_template
        and node.attrs.get("name") and node.attrs.get("list")
    }

    def context(start):
        if any(begin < start < end for begin, end in shared_bounds):
            return "shared"
        return "page:" + path

    def prose_children(node):
        start = end = previous = None
        for child in node.children:
            if isinstance(child, Node) or child[0] != previous:
                if start is not None:
                    yield start, end
                    start = None
                if isinstance(child, Node):
                    yield child
                    continue
            previous = child[1]
            if unescape(source[child[0]:child[1]]).strip():
                if start is None:
                    start = child[0]
                end = child[1]
        if start is not None:
            yield start, end

    def visit(node):
        if skipped(node) or node.tag in HTML_RAW_TEXT or node.tag in {"head", "document"}:
            if node.tag == "document":
                for child in node.children:
                    if isinstance(child, Node):
                        visit(child)
            return
        if node.namespace == "html" and node.tag == "textarea" and node.attrs.get("name"):
            return
        if node.namespace == "html" and node.tag == "option" and "value" not in node.attrs:
            owner = node.parent
            while owner:
                if owner.tag == "datalist" and owner.attrs.get("id") in submitted_lists:
                    return
                if owner.tag == "select" and owner.attrs.get("name"):
                    return
                owner = owner.parent
        if node.tag in PROSE and inline(node) and node.children:
            text, slots = unit_text(document, node)
            if translatable(PLACEHOLDER.sub("", text).strip()):
                units.append((context(node.start), text, slots, node.open_end, node.end_start, node.line))
            return
        for child in prose_children(node):
            if isinstance(child, Node):
                visit(child)
            else:
                raw = source[child[0]:child[1]]
                text = re.sub(r"\s+", " ", unescape(raw)).strip()
                if translatable(text):
                    units.append((context(child[0]), text, {}, child[0], child[1], bisect_right(document.offsets, child[0])))
    visit(document.root)
    for node in document.nodes:
        if node.tag == "title" and not skipped(node):
            text, slots = unit_text(document, node)
            if translatable(text):
                units.append(("page:" + path, text, slots, node.open_end, node.end_start, node.line))
    return units


def attribute_units(source, path, *, track_attribute_spans=False):
    """Extract accessibility labels and authored metadata without translating URLs."""
    return document_attribute_units(Document(source, track_attribute_spans=track_attribute_spans), path)


def document_attribute_units(document, path):
    from website import DEFAULT_IMAGE_ALT, head_meta_keys
    units = []
    header_start, header_end = document.shared_regions.get("header", (-1, -1))
    for node in document.nodes:
        if skipped(node):
            continue
        names = set(ATTRIBUTES)
        if node.namespace == "html" and node.tag == "input":
            kind = (node.attrs.get("type") or "").lower()
            if kind in ("button", "reset") or (kind == "submit" and not node.attrs.get("name")):
                names.add("value")
        if node.namespace == "html" and node.tag == "th":
            names.add("abbr")
        if node.namespace == "html" and node.tag in ("option", "optgroup", "track"):
            names.add("label")
        if node.tag == "meta":
            name, property_key = head_meta_keys(node.attrs)
            if name in {"description", "twitter:image:alt"} or property_key == "og:image:alt":
                names.add("content")
        for name in node.attrs:
            if name not in names:
                continue
            text = node.attrs.get(name)
            if text and translatable(text):
                context = "shared" if header_start < node.start < header_end else "page:" + path
                if text == DEFAULT_IMAGE_ALT and name == "content":
                    context = "shared"
                units.append((context, text, {}, node, name))
    return units


def runtime_units(root):
    """Extract the constrained t("literal", namedValues) authoring form directly."""
    yield "fallback", FALLBACK_NOTICE, "scripts/website_i18n.py", ""
    for text in SUGGESTION_NOTES:
        yield "suggestion", text, "scripts/website_i18n.py", ""
    site = root / "website/public"
    assets = site / "assets"
    scripts = (path for path in assets.rglob("*") if path.suffix.lower() in {".js", ".mjs"} and path.is_file())
    for path in sorted(scripts):
        if path == assets / "i18n.js":
            continue
        source = path.read_text(encoding="utf-8")
        call_start = r"\bt\s*\("
        calls = list(re.finditer(call_start + r'(?:\s*("(?:[^"\\]|\\.)*")(?=\s*[,)]))?', source))
        script = path.relative_to(site).as_posix()
        line = 1
        offset = 0
        for call in calls:
            line += source.count("\n", offset, call.start())
            offset = call.start()
            if call[1] is None:
                raise ValueError(f'{script}:{line}: use t("one literal message", namedValues)')
            try:
                label = json.loads(call[1])
            except json.JSONDecodeError as error:
                raise ValueError(f"{script}:{line}: invalid translation literal: {error.msg}") from error
            if not label.strip() or "\x00" in label or re.search(r"[\ud800-\udfff]", label):
                raise ValueError(f"{script}:{line}: runtime labels must be nonblank Unicode text without NUL")
            yield script, label, "website/public/" + script, line


def read_runtime(root, page=None, *, units=None):
    """Scope automatically extracted interaction messages to a page's scripts."""
    if units is None:
        units = list(runtime_units(root))
    if page is None:
        return list(dict.fromkeys(text for _, text, _, _ in units))
    return document_runtime(root, page, Document(page.read_text(encoding="utf-8")), units)


RUNTIME_SCRIPT_TYPES = frozenset((
    "", "module", "application/ecmascript", "application/javascript", "application/x-ecmascript",
    "application/x-javascript", "text/ecmascript", "text/javascript", "text/javascript1.0",
    "text/javascript1.1", "text/javascript1.2", "text/javascript1.3", "text/javascript1.4",
    "text/javascript1.5", "text/jscript", "text/livescript", "text/x-ecmascript", "text/x-javascript",
))


def document_runtime(root, page, document, units):
    site = root / "website/public"
    paths = {}
    for node in document.nodes:
        if node.tag == "script" and not node.in_template and node.namespace in ("html", "svg"):
            if node.namespace == "svg":
                src = node.attrs.get("href", node.attrs.get("xlink:href"))
            else:
                src = node.attrs.get("src")
            if not src:
                continue
            script_type = (node.attrs.get("type") or "").strip(" \t\n\r\f").lower()
            if node.namespace == "html" and "type" not in node.attrs and node.attrs.get("language"):
                script_type = "text/" + node.attrs["language"].lower()
            if script_type not in RUNTIME_SCRIPT_TYPES:
                continue
            try:
                reference = split_reference(src)
            except ValueError:
                continue
            if reference.scheme or reference.netloc:
                if (reference.scheme in ("", "https") and reference.hostname == split_reference(SITE_ORIGIN).hostname
                        and reference.port in (None, 443) and reference.username is None):
                    paths[site / unquote(reference.path).lstrip("/")] = None
            elif reference.path:
                paths[page.parent / unquote(reference.path)] = None
    if not paths:
        return []
    resolved_site = site.resolve()
    scripts = {path.resolve().relative_to(resolved_site).as_posix() for path in paths}
    return list(dict.fromkeys(text for script, text, _, _ in units if script in scripts))


def figure_units(source, name, *, document=None):
    """Yield gettext keys and source nodes for translatable SVG labels."""
    def label_content(node):
        return all(
            not isinstance(child, Node) or child.tag == "!--"
            or (child.tag == "tspan" and label_content(child))
            for child in node.children
        )

    context = "figure:" + name
    if document is None:
        document = FigureDocument(source)
    for node in document.nodes:
        if node.tag not in {"text", "title", "desc"} or skipped(node, protected=()):
            continue
        children = [child for child in node.children if isinstance(child, Node)]
        if not label_content(node):
            continue
        if children:
            text, slots = unit_text(document, node)
            visible = PLACEHOLDER.sub("", text).strip()
        else:
            text = visible = unescape(source[node.open_end:node.end_start]).strip()
            slots = {}
        if translatable(visible):
            yield (context, text), node, slots


def figure_files(site):
    return sorted((site / "assets/figures").glob("*.[sS][vV][gG]"))


def source_catalog(root):
    """Build a deterministic POT with source references and protected-placeholder notes."""
    site = root / "website/public"
    catalog = polib.POFile(wrapwidth=88)
    catalog.metadata = {"Project-Id-Version": "REA website", "MIME-Version": "1.0", "Content-Type": "text/plain; charset=UTF-8", "Content-Transfer-Encoding": "8bit"}
    entries = {}
    seen_locations = set()

    def add(context, text, slots, reference, line):
        key = context, text
        if key not in entries:
            entry = polib.POEntry(msgctxt=context, msgid=text, msgstr="", flags=["python-brace-format"] if PLACEHOLDER.search(text) else [])
            entry.comment = "\n".join(f"{{{key}}}: {re.sub(r'\s+', ' ', value)}" for key, value in slots.items())
            entries[key] = entry
            catalog.append(entry)
        occurrence = (reference, str(line))
        location = key, occurrence
        if location not in seen_locations:
            seen_locations.add(location)
            entries[key].occurrences.append(occurrence)

    for path in reading_pages(site):
        relative = path.relative_to(site).as_posix()
        document = Document(path.read_text(encoding="utf-8"))
        for context, text, slots, _, _, line in document_prose_units(document, relative):
            add(context, text, slots, "website/public/" + relative, line)
        for context, text, slots, node, _ in document_attribute_units(document, relative):
            add(context, text, slots, "website/public/" + relative, node.line)
    for _, text, reference, line in runtime_units(root):
        add("runtime", text, {}, reference, line)
    for text, note in SUGGESTION_NOTES.items():
        entries[("runtime", text)].comment = note
    for path in figure_files(site):
        source = path.read_text(encoding="utf-8")
        for (context, text), node, slots in figure_units(source, path.name):
            add(context, text, slots, "website/public/assets/figures/" + path.name, node.line)
    return catalog


def unique_catalog_entries(catalog, path):
    """Yield authored entries with unique context and message identifiers."""
    seen = set()
    for entry in catalog:
        key = entry.msgctxt, entry.msgid
        if key in seen:
            raise ValueError(f"{path}: Duplicate message: {key!r}")
        if not entry.obsolete and (entry.msgid_plural or entry.msgstr_plural):
            raise ValueError(f"{path}: use the declared named-count messages, not undeclared plural forms")
        seen.add(key)
        yield key, entry


def publish_catalogs(directory, pending):
    publish_files(directory, pending, label="Catalog", prefix=".extract-")


def publish_files(directory, pending, *, label, prefix):
    if not pending:
        return
    if directory.is_symlink():
        raise ValueError(f"Refusing to publish through a linked directory: {directory}")
    directory.mkdir(parents=True, exist_ok=True)
    staging = Path(mkdtemp(dir=directory, prefix=prefix))
    backups = staging / "previous"
    discard_staging = True
    primary_error = None
    try:
        staged = {}
        for index, (path, content) in enumerate(pending.items()):
            parent = directory
            for part in path.parent.relative_to(directory).parts:
                parent /= part
                if parent.is_symlink():
                    raise ValueError(f"Refusing to publish a {label.lower()} through a linked directory: {parent}")
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.is_symlink():
                raise ValueError(f"Refusing to replace a {label.lower()} link: {path}")
            previous = None
            if path.exists():
                if path.read_bytes() == content:
                    continue
                previous = backups / path.relative_to(directory)
                previous.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, previous)
            output = staging / str(index)
            output.write_bytes(content)
            if previous is not None:
                shutil.copymode(previous, output)
            staged[path] = output, previous

        attempted = []
        discard_staging = False
        try:
            for path, (output, previous) in staged.items():
                attempted.append((path, output, previous))
                output.replace(path)
        except BaseException as error:
            failures = []
            for path, output, previous in reversed(attempted):
                try:
                    if output.exists():
                        continue
                    if previous is None:
                        path.unlink(missing_ok=True)
                    else:
                        previous.replace(path)
                except BaseException as failure:
                    failures.append(f"{path}: {failure}")
            if failures:
                detail = ", ".join(failures)
                raise OSError(
                    f"{error}. {label} rollback incomplete: {detail}. Recovery files: {staging} (backups: {backups})"
                ) from error
            discard_staging = True
            raise
        discard_staging = True
    except BaseException as error:
        primary_error = error
        raise
    finally:
        if discard_staging:
            try:
                shutil.rmtree(staging)
            except KeyboardInterrupt as cleanup:
                outcome = f"{label}s were published." if primary_error is None else f"{label} publication stopped."
                cleanup.add_note(f"{outcome} Cleanup interrupted at {staging}.")
                if primary_error is not None:
                    cleanup.add_note(f"Publication error: {primary_error!r}")
                raise
            except OSError as cleanup:
                detail = f"{label} cleanup failed at {staging}: {cleanup}"
                if primary_error is None:
                    raise OSError(f"{label}s were published. {detail}") from cleanup
                primary_error.add_note(detail)


def extract_catalogs(root, check=False, *, inspect_catalog=None, inventory=None):
    """Refresh standard catalogs, preserving translations/comments and archiving removed text."""
    if inventory is None:
        inventory = languages(root)
    template = source_catalog(root)
    directory = root / "website/locales"
    target = directory / "messages.pot"
    changed = []
    pending = {}
    template_text = str(template)
    if not target.exists() or target.read_text(encoding="utf-8") != template_text:
        changed.append(target)
        if not check:
            pending[target] = template_text.encode("utf-8")
    expected = {(entry.msgctxt, entry.msgid) for entry in template}
    for language in inventory[1:]:
        path = directory / language["code"] / "messages.po"
        catalog = polib.pofile(path, encoding="utf-8") if path.exists() else polib.POFile(wrapwidth=88)
        active = {key for key, entry in unique_catalog_entries(catalog, path) if not entry.obsolete}
        if active != expected:
            changed.append(path)
        if check and not changed and inspect_catalog is not None:
            inspect_catalog(language, template, catalog)
        if not check:
            declared = catalog.metadata.get("Language")
            if declared and declared != language["code"]:
                raise ValueError(f"{path.as_posix()}: refusing to relabel Language {declared} as {language['code']}")
            catalog.merge(template)
            catalog.metadata.update(template.metadata)
            catalog.metadata["Language"] = language["code"]
            pending[path] = str(catalog).encode("utf-8")
    publish_catalogs(directory, pending)
    if check and changed:
        raise ValueError("Translation sources changed: " + ", ".join(str(path.relative_to(root)) for path in changed[:8]) + ". Run python3 scripts/website.py translations extract, then update the affected msgstr entries.")
    print(f"{'Checked' if check else 'Extracted'} {len(template)} source messages for {len(inventory) - 1} translation catalogs.")
    return template


def fields(text):
    """Validate named format fields without accepting conversion or format instructions."""
    result = []
    placeholders = PLACEHOLDER.finditer(text)
    offset = 0
    for literal, name, _, _ in Formatter().parse(text):
        offset += len(literal) + literal.count("{") + literal.count("}")
        if name is not None:
            match = next(placeholders, None)
            if match is None or match.start() != offset or match[1] != name:
                raise ValueError(f"Unsupported translation placeholder: {name}")
            result.append(name)
            offset = match.end()
    if next(placeholders, None) is not None:
        raise ValueError(f"Unsupported translation placeholder syntax: {text[:100]}")
    return Counter(result)


def restore_inline(text, slots):
    return PLACEHOLDER.sub(lambda match: slots.get(match[1], match[0]), escape(text, quote=False))


def checked_catalog(root, language, template, strict=False, *, catalog=None):
    """Reject malformed catalogs and report missing or fuzzy messages independently."""
    path = root / "website/locales" / language["code"] / "messages.po"
    if catalog is None:
        catalog = polib.pofile(path, encoding="utf-8")
    active_keys = set()
    if catalog.metadata.get("Language") != language["code"]:
        raise ValueError(f"{path}: wrong Language header")
    messages, missing = {}, []
    source = {(entry.msgctxt, entry.msgid): entry for entry in template}
    for key, entry in unique_catalog_entries(catalog, path):
        if entry.obsolete:
            continue
        active_keys.add(key)
        if key not in source:
            raise ValueError(f"{path}: obsolete source still active: {entry.msgid[:80]}")
        if not entry.msgstr.strip() or "fuzzy" in entry.flags:
            missing.append(key)
            continue
        try:
            changed = fields(entry.msgid) != fields(entry.msgstr)
        except ValueError as error:
            raise ValueError(f"{path}: {entry.msgctxt}: invalid placeholder in {entry.msgid[:100]!r}: {error}") from error
        if changed:
            raise ValueError(f"{path}: translation changed placeholders: {entry.msgid[:100]}")
        slots = dict(re.findall(r"^\{(ph\d+)\}: (.*)$", source[key].comment, re.MULTILINE))
        if slots:
            fragment = restore_inline(entry.msgstr, slots)
            try:
                wrapper = "svg" if (entry.msgctxt or "").startswith("figure:") else "div"
                Document(f"<{wrapper}>{fragment}</{wrapper}>")
            except ValueError as error:
                raise ValueError(f"{path}: {entry.msgctxt}: invalid inline markup in {entry.msgid[:100]!r}: {error}") from error
        messages[key] = entry.msgstr.strip()
    missing.extend(key for key in source if key not in active_keys)
    if strict and missing:
        raise ValueError(f"{path}: {len(missing)} untranslated/fuzzy messages; first: {missing[0][1][:100]}")
    return messages, missing


def attribute_edit(node, name, value):
    span = node.attribute_spans.get(name) if node.attribute_spans is not None else None
    if span is None:
        raise ValueError(f"Expected one explicit {name} attribute on line {node.line}")
    start, end, prefix = span
    return (start, end, prefix + '"' + escape(value, quote=True) + '"')


def apply_edits(source, edits):
    """Apply non-overlapping spans from the end, preserving untouched evidence byte-for-byte."""
    end = len(source)
    parts = []
    for start, stop, replacement in sorted(edits, reverse=True):
        if not 0 <= start <= stop <= len(source):
            raise ValueError("Invalid translation span")
        if stop > end:
            raise ValueError("Overlapping translation spans")
        parts.extend((source[stop:end], replacement))
        end = start
    parts.append(source[:end])
    return "".join(reversed(parts))


def render_prose(source, relative, messages, *, units=None):
    """Translate complete units and restore validated original inline markup."""
    if units is None:
        units = prose_units(source, relative)
    edits = []
    for context, text, slots, start, end, _ in units:
        translated = messages[(context, text)]
        if fields(text) != fields(translated):
            raise ValueError(f"{relative}: changed placeholders")
        rendered = restore_inline(translated, slots)
        if slots:
            try:
                Document("<div>" + rendered + "</div>")
            except ValueError as error:
                raise ValueError(f"{relative}: invalid translated markup in {text[:100]!r}: {error}") from error
        raw = source[start:end]
        leading = re.match(r"\s*", raw)[0]
        trailing = re.search(r"\s*$", raw)[0]
        edits.append((start, end, leading + rendered + trailing))
    return apply_edits(source, edits)


def reference_target(site):
    """Resolve authored paths once per build, independently of the output edition."""
    resolved_site = site.resolve()

    @cache
    def resolve(directory, path):
        target = (directory / path).resolve()
        if not target.is_relative_to(resolved_site):
            return None
        relative = target.relative_to(resolved_site)
        lookup = relative / "index.html" if target.is_dir() else relative
        return relative, lookup.as_posix()

    return resolve


def relative_reference(reference, source_path, output_path, site, available, code, figures, *, resolve_target):
    """Keep assets shared and reading links in the selected edition."""
    parsed = local_reference(reference)
    if parsed is None:
        return reference
    resolved = resolve_target(source_path.parent, unquote(parsed.path))
    if resolved is None:
        raise ValueError(f"Reference leaves the website: {reference}")
    relative, lookup = resolved
    if lookup in available and code != "en":
        relative = Path(code) / relative
    if relative.as_posix() in figures and code != "en":
        relative = localized_figure_path(relative, code)
    destination = os.path.relpath(site / relative, output_path.parent).replace(os.sep, "/")
    if url_path_requires_directory(parsed.path) and not destination.endswith("/"):
        destination += "/"
    result = urlunsplit(("", "", quote(destination, safe="/"), parsed.query, parsed.fragment))
    return preserve_empty_delimiters(reference, result)


class LanguageDocument(Document):
    def __init__(self, source):
        self.markers = []
        super().__init__(source)

    def handle_comment(self, data):
        start = self.position()
        if self.stack[-1].tag != "head" or not self.source.startswith("<!--", start):
            return
        marker = data.strip()
        if marker == "website:languages:start":
            data_end = start + len("<!--") + len(data)
            end = self.source.index(">", data_end) + 1
            self.markers.append((marker, end))
        elif marker == "website:languages:end":
            self.markers.append((marker, start))


def is_language_picker(node):
    return node.tag == "details" and "language-picker" in re.split(r"[ \t\r\n\f]+", node.attrs.get("class") or "")


def replace_language_markup(source, root, relative, code, available, suggestions=None, *, head_content="", inventory=None, reserved_id=None):
    """Derive selectors and alternates from the same page-level completeness decision."""
    selector, alternates = language_markup(root, relative, code, available, suggestions, inventory=inventory)
    document = LanguageDocument(source)
    pickers = [
        node for node in document.nodes
        if not node.in_template and is_language_picker(node)
    ]
    if len(pickers) != 1:
        raise ValueError(f"{relative}: expected one language picker, found {len(pickers)}")
    picker = pickers[0]
    edits = [(picker.start, picker.end, selector)]
    if reserved_id and any(
        node.attrs.get("id") == reserved_id and not (node.parent and node.parent.in_template)
        for node in document.nodes
    ):
        raise ValueError(f"{relative}: duplicate {reserved_id} ID")
    if head_content:
        head = next(node for node in document.nodes if node.tag == "head")
        edits.append((head.end_start, head.end_start, head_content))
    if document.markers:
        if [kind for kind, _ in document.markers] != ["website:languages:start", "website:languages:end"]:
            raise ValueError(f"{relative}: expected one ordered pair of language markers in the head")
        (_, start), (_, end) = document.markers
        edits.append((start, end, "\n" + alternates + "\n"))
    return apply_edits(source, edits)


def is_language_choice(node):
    """Only links inside the language picker already have edition-specific targets."""
    if node.tag != "a" or "data-language" not in node.attrs:
        return False
    parent = node.parent
    while parent:
        if is_language_picker(parent):
            return True
        parent = parent.parent
    return False


def embedded_stylesheet(node, source):
    if node.tag != "style" or node.namespace not in ("html", "svg") or not is_css_style(node.attrs):
        return None
    text = source[node.open_end:node.end_start]
    if node.namespace == "html" or ("&" not in text and "<" not in text):
        return text
    fragment = html5lib.parseFragment(f"<svg><style>{text}</style></svg>")
    style = fragment[0][0]
    if any(isinstance(child.tag, str) for child in style):
        return None
    return (style.text or "") + "".join(child.tail or "" for child in style)


def presentation_edits(node, rewrite):
    if node.namespace != "svg":
        return
    for name in sorted(SVG_URL_PRESENTATION_ATTRIBUTES.intersection(node.attribute_spans or ())):
        if not node.attrs[name]:
            continue
        declaration = f"{name}:{node.attrs[name]}"
        updated = rewrite_declaration_urls(declaration, rewrite)
        if updated != declaration:
            yield attribute_edit(node, name, updated.partition(":")[2])


def rewrite_edition_tags(root, source_path, source, language, *, metadata=None, available=(), figures=(), resolve_target=None):
    """Rewrite start tags against the output route without changing adjacent markup."""
    from website import head_meta_keys, link_relations, page_url
    site = root / "website/public"
    relative = source_path.relative_to(site).as_posix()
    code = language["code"]
    output_path = site / localized_path(relative, code)
    canonical = page_url(site, output_path)
    if resolve_target is None:
        resolve_target = reference_target(site)

    def rewrite_reference(reference):
        return relative_reference(
            reference, source_path, output_path, site,
            available, code, figures, resolve_target=resolve_target,
        )

    replacements = []
    for node in Document(source, track_attribute_spans=True).nodes:
        if node.in_template:
            continue
        if is_language_choice(node):
            continue
        if node.tag == "html":
            if metadata is None:
                replacements.append((node.open_end - 1, node.open_end - 1, ' data-translation-fallback="true"'))
            else:
                replacements.append(attribute_edit(node, "lang", code))
                if "dir" in node.attrs:
                    replacements.append(attribute_edit(node, "dir", language["dir"]))
                else:
                    replacements.append((node.open_end - 1, node.open_end - 1, f' dir="{language["dir"]}"'))
        if node.tag == "meta":
            target = refresh_target(node.tag, node.attrs)
            if target is not None:
                start, end, reference = target
                content = node.attrs["content"]
                value = rewrite_reference(reference)
                if value != reference:
                    replacements.append(attribute_edit(node, "content", content[:start] + value + content[end:]))
                continue
            name, property_key = head_meta_keys(node.attrs)
            if property_key == "og:url" or name == "twitter:url":
                replacements.append(attribute_edit(node, "content", canonical))
            elif metadata is not None:
                if property_key == "og:title" or name == "twitter:title":
                    replacements.append(attribute_edit(node, "content", metadata.titles[0]))
                elif property_key == "og:description" or name == "twitter:description":
                    replacements.append(attribute_edit(node, "content", metadata.descriptions[0]))
        for attribute in reference_attributes(node.tag):
            if attribute not in node.attrs:
                continue
            if attribute == "href" and node.tag == "link" and "canonical" in link_relations(node.attrs):
                value = canonical
            else:
                reference = node.attrs[attribute]
                if reference is None:
                    continue
                value = rewrite_reference(reference)
            replacements.append(attribute_edit(node, attribute, value))
        srcset_key = srcset_attribute(node.tag, node.attrs)
        srcset = node.attrs.get(srcset_key)
        if srcset:
            edits = []
            for reference, start, end in srcset_candidates(srcset):
                value = rewrite_reference(reference)
                if value != reference:
                    edits.append((start, end, value))
            if edits:
                replacements.append(attribute_edit(node, srcset_key, apply_edits(srcset, edits)))
        if (stylesheet := embedded_stylesheet(node, source)) is not None:
            value = rewrite_stylesheet_urls(stylesheet, rewrite_reference)
            if value != stylesheet:
                if node.namespace == "svg":
                    value = escape(value, quote=False)
                replacements.append((node.open_end, node.end_start, value))
        replacements.extend(presentation_edits(node, rewrite_reference))
        if style := node.attrs.get("style"):
            value = rewrite_declaration_urls(style, rewrite_reference)
            if value != style:
                replacements.append(attribute_edit(node, "style", value))
    return apply_edits(source, replacements)


def render_attributes(source, relative, messages):
    units = attribute_units(source, relative, track_attribute_spans=True)
    replacements = [
        attribute_edit(node, attribute, messages[(context, text)])
        for context, text, _, node, attribute in units
    ]
    return apply_edits(source, replacements)


def render_page(root, source_path, language, messages, available, figures, page_languages, suggestions=None, *, runtime_labels, inventory=None, authored=None, resolve_target=None):
    """Create one complete translation, preserving routes, code, IDs and reference data."""
    from website import PageMetadata
    site = root / "website/public"
    relative = source_path.relative_to(site).as_posix()
    code = language["code"]
    source = source_path.read_text(encoding="utf-8") if authored is None else authored.source
    source = render_prose(source, relative, messages, units=None if authored is None else authored.prose)
    metadata = PageMetadata()
    source = render_attributes(source, relative, messages)
    metadata.feed(source)
    source = rewrite_edition_tags(root, source_path, source, language, metadata=metadata, available=available, figures=figures, resolve_target=resolve_target)
    runtime = {text: messages[("runtime", text)] for text in runtime_labels}
    payload = json.dumps(runtime, ensure_ascii=False).replace("<", "\\u003c").replace("&", "\\u0026")
    font_stylesheet = ""
    if code == "ko":
        href = "https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@100..900&amp;display=swap"
        font_stylesheet = (
            f"""<link rel="preload" as="style" fetchpriority="low" href="{href}" onload="this.onload=null;this.rel='stylesheet'" />"""
            f'<noscript><link rel="stylesheet" href="{href}" /></noscript>\n  '
        )
    payload_id = "website-messages"
    content = f'{font_stylesheet}<script id="{payload_id}" type="application/json">{payload}</script>\n  '
    return replace_language_markup(
        source, root, relative, code, page_languages, suggestions,
        head_content=content, inventory=inventory, reserved_id=payload_id,
    )


@dataclass(frozen=True)
class PageTranslation:
    source: str
    prose: list[tuple[str, str, dict[str, str], int, int, int]]
    required: set[tuple[str, str]]
    runtime_labels: list[str]


def required_messages(root, path, template, *, runtime_labels=None):
    return inspect_page_translation(root, path, template, runtime_labels=runtime_labels).required


def inspect_page_translation(root, path, template, *, runtime_labels=None, units=None, figure_documents=None):
    """Collect required keys and ordered runtime labels from the same page document."""
    site = root / "website/public"
    relative = path.relative_to(site).as_posix()
    source = path.read_text(encoding="utf-8")
    document = Document(source)
    prose = document_prose_units(document, relative)
    required = {(unit[0], unit[1]) for unit in prose}
    required.update((unit[0], unit[1]) for unit in document_attribute_units(document, relative))
    if runtime_labels is None:
        if units is None:
            units = list(runtime_units(root))
        runtime_labels = document_runtime(root, path, document, units)
    required.update(("runtime", text) for text in runtime_labels)
    figures = set()
    figure_root = (site / "assets/figures").resolve()
    for node in document.nodes:
        if node.in_template:
            continue
        references = [node.attrs.get(attribute) or "" for attribute in reference_attributes(node.tag)]
        references.extend(srcset_references(node.tag, node.attrs))
        if node.namespace == "svg":
            references.extend(svg_presentation_urls(node.attrs))
        references.extend(declaration_urls(node.attrs.get("style") or ""))
        if (stylesheet := embedded_stylesheet(node, source)) is not None:
            references.extend(css_references(stylesheet))
        refresh = refresh_target(node.tag, node.attrs)
        if refresh is not None:
            references.append(refresh[2])
        for value in references:
            reference = local_reference(value)
            if reference is not None:
                target = (path.parent / unquote(reference.path)).resolve()
                if target.parent == figure_root:
                    figures.add("figure:" + target.name)
    if figure_documents is None:
        figure_documents = {}
    pending = list(figures)
    while pending:
        figure = figure_root / pending.pop().removeprefix("figure:")
        if figure.suffix.lower() != ".svg" or not figure.is_file():
            continue
        if figure not in figure_documents:
            figure_documents[figure] = FigureDocument(figure.read_text(encoding="utf-8"))
        for node in figure_documents[figure].nodes:
            if node.tag != "use" or has_xml_base(node):
                continue
            value = node.attrs.get("href", node.attrs.get("xlink:href", ""))
            reference = local_reference(value)
            if reference is None:
                continue
            target = (figure_root / unquote(reference.path)).resolve()
            context = "figure:" + target.name
            if target.parent == figure_root and context not in figures:
                figures.add(context)
                pending.append(context)
    if figures:
        required.update((entry.msgctxt, entry.msgid) for entry in template if entry.msgctxt in figures)
    return PageTranslation(source, prose, required, runtime_labels)


def render_fallback(root, path, language, page_languages, messages, suggestions=None, *, inventory=None, source=None, resolve_target=None):
    """Expose a clear English fallback instead of a stale or partially translated article."""
    relative = path.relative_to(root / "website/public").as_posix()
    code = language["code"]
    if source is None:
        source = path.read_text(encoding="utf-8")
    source = rewrite_edition_tags(root, path, source, language, resolve_target=resolve_target)
    source = replace_language_markup(
        source, root, relative, code, page_languages, suggestions,
        inventory=inventory, head_content='<meta name="robots" content="noindex, follow" />\n  ',
    )
    notice = messages.get(("runtime", FALLBACK_NOTICE), FALLBACK_NOTICE)
    translated = ("runtime", FALLBACK_NOTICE) in messages
    notice_lang, notice_dir = (code, language["dir"]) if translated else ("en", "ltr")

    def visible_main(node):
        if node.tag != "main" or node.namespace != "html" or node.in_template:
            return False
        while node:
            if "hidden" in node.attrs or (node.attrs.get("aria-hidden") or "").lower() == "true":
                return False
            node = node.parent
        return True

    main = next((
        node for node in Document(source).nodes if visible_main(node)
    ), None)
    if main is None:
        raise ValueError(f"{relative}: expected a visible main for the translation notice")
    source = source[:main.open_end] + f'<aside class="container translation-notice" lang="{notice_lang}" dir="{notice_dir}">{escape(notice)}</aside>' + source[main.open_end:]
    return source


class FigureDocument:
    """Read standalone SVG as XML, retaining source spans for localized edits."""

    def __init__(self, source):
        self.source = source
        self.nodes = []
        self.stylesheets = []
        parser = expat.ParserCreate("utf-8", namespace_separator="}")
        parser.ordered_attributes = True
        data = source.encode("utf-8")
        stack = [Node("document", [], 0, 0, 1)]
        byte = offset = 0
        opening = re.compile(r"""(?:[^>"']|"[^"]*"|'[^']*')*>""")
        attributes = re.compile(r"""([^\s=]+)\s*=\s*("[^"]*"|'[^']*')""")
        aliases = {
            "http://www.w3.org/XML/1998/namespace}base": "xml:base",
            "http://www.w3.org/1999/xlink}href": "xlink:href",
        }

        def position():
            nonlocal byte, offset
            current = parser.CurrentByteIndex
            offset += len(data[byte:current].decode("utf-8"))
            byte = current
            return offset

        def append(node):
            parent = stack[-1]
            left = parent.children[-1].end if parent.children else parent.open_end
            if left < node.start:
                parent.children.append((left, node.start))
            parent.children.append(node)
            self.nodes.append(node)

        def start(name, pairs):
            left = position()
            match = opening.match(source, left)
            if not match or not source.startswith("<", left):
                raise ValueError(f"Expected explicit SVG element on line {parser.CurrentLineNumber}")
            uri, _, local = name.rpartition("}")
            svg = uri in ("", "http://www.w3.org/2000/svg")
            attrs = {aliases.get(key, key): value for key, value in zip(pairs[::2], pairs[1::2])}
            node = Node(local.lower() if svg else name, attrs, left, match.end(), parser.CurrentLineNumber,
                        parent=stack[-1], namespace="svg" if svg else uri)
            spans = [
                (item.start(2), item.end(2), "")
                for item in attributes.finditer(source, left, match.end())
                if item[1] != "xmlns" and not item[1].startswith("xmlns:")
            ]
            explicit_names = list(attrs)[:len(spans)]
            node.attribute_spans = dict(zip(explicit_names, spans, strict=True))
            append(node)
            stack.append(node)
            node.css = [] if node.tag == "style" and is_css_style(attrs) else None

        def text(value):
            if len(stack) > 1 and stack[-1].css is not None:
                stack[-1].css.append(value)

        def end(name):
            node = stack.pop()
            if source.startswith("/>", node.open_end - 2):
                return
            node.end_start = position()
            node.end = source.index(">", node.end_start) + 1
            left = node.children[-1].end if node.children else node.open_end
            if left < node.end_start:
                node.children.append((left, node.end_start))
            if node.css and not any("xml:base" in ancestor.attrs for ancestor in (*stack, node)):
                self.stylesheets.append((node.open_end, node.end_start, "".join(node.css)))

        def comment(value):
            left = position()
            append(Node("!--", [], left, source.index("-->", left) + 3, parser.CurrentLineNumber, parent=stack[-1]))

        parser.StartElementHandler = start
        parser.CharacterDataHandler = text
        parser.EndElementHandler = end
        parser.CommentHandler = comment
        try:
            parser.Parse(data, True)
        except expat.ExpatError as error:
            raise ValueError(f"Invalid SVG: {error}") from error


FIGURE_HREF_ELEMENTS = frozenset(name.lower() for name in SVG_FILE_ELEMENTS) | {
    "a", "use", "lineargradient", "radialgradient", "pattern", "textpath", "mpath",
}


def has_xml_base(node):
    while node is not None:
        if "xml:base" in node.attrs:
            return True
        node = node.parent
    return False


def figure_resource_edits(document, path, site, code, figures, *, resolve_target=None):
    output = site / localized_figure_path(path.relative_to(site), code)
    if resolve_target is None:
        resolve_target = reference_target(site)
    for left, right, source in document.stylesheets:
        updated = rewrite_stylesheet_urls(source, lambda value: relative_reference(
            value, path, output, site, (), code, (), resolve_target=resolve_target,
        ))
        if updated != source:
            yield left, right, escape(updated, quote=False)
    for node in document.nodes:
        if not node.attribute_spans:
            continue
        has_href = node.tag in FIGURE_HREF_ELEMENTS
        style = node.attrs.get("style") if "style" in node.attribute_spans else None
        paints = SVG_URL_PRESENTATION_ATTRIBUTES.intersection(node.attribute_spans) if node.namespace == "svg" else set()
        if not has_href and not style and not paints:
            continue
        if has_xml_base(node):
            continue
        if style:
            updated = rewrite_declaration_urls(style, lambda value: relative_reference(
                value, path, output, site, (), code, (), resolve_target=resolve_target,
            ))
            if updated != style:
                yield attribute_edit(node, "style", updated)
        if paints:
            yield from presentation_edits(node, lambda value: relative_reference(
                value, path, output, site, (), code, (), resolve_target=resolve_target,
            ))
        if not has_href:
            continue
        for name in ("href", "xlink:href"):
            value = node.attrs.get(name) if name in node.attribute_spans else None
            if not value or value.lstrip().startswith("/"):
                continue
            localized = figures if node.tag == "use" else ()
            target = relative_reference(value, path, output, site, (), code, localized, resolve_target=resolve_target)
            if target != value:
                yield attribute_edit(node, name, target)


def build_translations(root, destination, finalize=None):
    """Build one clean publish directory from English sources and versioned PO catalogs."""
    site = root / "website/public"
    if destination.resolve() != (root / "website/_site").resolve():
        raise ValueError("Generated output must be website/_site")
    inventory = languages(root)
    catalogs = {}

    def collect_messages(language, template, catalog):
        messages, _ = checked_catalog(root, language, template, catalog=catalog)
        catalogs[language["code"]] = messages

    template = extract_catalogs(root, check=True, inspect_catalog=collect_messages, inventory=inventory)
    pages = reading_pages(site)
    editions = inventory[1:]
    figure_paths = figure_files(site) if editions else []
    checked_parents = set()
    for language in editions:
        code = language["code"]
        routes = [localized_path(path.relative_to(site), code) for path in pages]
        routes.extend(localized_figure_path(path.relative_to(site), code) for path in figure_paths)
        for route in routes:
            for parent in reversed(route.parents):
                if parent in checked_parents:
                    continue
                checked_parents.add(parent)
                directory = site / parent
                if not directory.is_dir() and (directory.exists() or directory.is_symlink()):
                    raise ValueError(f"Translation directory blocked by website/public/{parent.as_posix()}")
            if (site / route).exists() or (site / route).is_symlink():
                raise ValueError(f"Translation would overwrite website/public/{route.as_posix()}")
    units = list(runtime_units(root))
    figure_documents = {}
    authored = {
        path: inspect_page_translation(root, path, template, units=units, figure_documents=figure_documents)
        for path in pages
    }
    page_languages = {
        path.relative_to(site).as_posix(): {"en"} | {
            code for code, messages in catalogs.items() if page.required <= messages.keys()
        }
        for path, page in authored.items()
    }
    suggestions = {"en": (SUGGESTION_OFFER, SUGGESTION_DISMISS)}
    for code, messages in catalogs.items():
        offer, dismiss = (messages.get(("runtime", text)) for text in (SUGGESTION_OFFER, SUGGESTION_DISMISS))
        if offer and dismiss:
            suggestions[code] = offer, dismiss
    directory = Path(mkdtemp(prefix=".i18n-", dir=root / "website"))
    primary_error = None
    try:
        staging = directory / "site"
        shutil.copytree(site, staging, ignore=shutil.ignore_patterns("__pycache__"))
        for path in pages:
            relative = path.relative_to(site).as_posix()
            output = staging / relative
            output.write_text(replace_language_markup(authored[path].source, root, relative, "en", page_languages[relative], suggestions, inventory=inventory), encoding="utf-8")
        figure_sources = {}
        figure_routes = {path.relative_to(site).as_posix() for path in figure_paths}
        resolve_target = reference_target(site)
        for path in figure_paths:
            document = figure_documents.pop(path.resolve(), None)
            if document is None:
                document = FigureDocument(path.read_text(encoding="utf-8"))
            source = document.source
            resources = list(figure_resource_edits(document, path, site, editions[0]["code"], figure_routes, resolve_target=resolve_target))
            if resources:
                source = apply_edits(source, resources)
                document = FigureDocument(source)
            spans = [
                (key, node.open_end, node.end_start, slots)
                for key, node, slots in figure_units(source, path.name, document=document)
            ]
            figure_sources[path] = source, spans
        for language in editions:
            messages = catalogs[language["code"]]
            available = {relative for relative, codes in page_languages.items() if language["code"] in codes}
            for path, (source, spans) in figure_sources.items():
                edits = [
                    (start, end, restore_inline(messages[key], slots))
                    for key, start, end, slots in spans
                    if key in messages
                ]
                translated = apply_edits(source, edits)
                output = staging / localized_figure_path(path.relative_to(site), language["code"])
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(translated, encoding="utf-8")
            for path, page in authored.items():
                relative = path.relative_to(site).as_posix()
                output = staging / localized_path(relative, language["code"])
                output.parent.mkdir(parents=True, exist_ok=True)
                rendered = (
                    render_page(
                        root, path, language, messages, available, figure_routes, page_languages[relative], suggestions,
                        runtime_labels=page.runtime_labels, inventory=inventory, authored=page, resolve_target=resolve_target,
                    )
                    if relative in available
                    else render_fallback(
                        root, path, language, page_languages[relative], messages, suggestions,
                        inventory=inventory, source=page.source, resolve_target=resolve_target,
                    )
                )
                output.write_text(rendered, encoding="utf-8")
            fallback_count = len(pages) - len(available)
            if fallback_count:
                print(f"{language['code']}: {fallback_count} English fallback pages, marked noindex; run translations status.")
        print(f"Prepared {len(pages) * len(inventory)} reading pages in {len(inventory)} languages.")
        if finalize is not None:
            finalize(staging)
        has_previous = destination.exists()
        if destination.is_symlink() or (has_previous and not destination.is_dir()):
            raise NotADirectoryError(f"Website preview path {destination} must be a real directory")
        if not has_previous:
            staging.rename(destination)
            return
        previous = destination.with_name(directory.name + "-previous")
        try:
            destination.rename(previous)
            staging.rename(destination)
        except BaseException as error:
            if previous.exists():
                published = not staging.exists() and destination.is_dir()
                try:
                    if published:
                        shutil.rmtree(previous)
                    elif not destination.exists():
                        previous.rename(destination)
                except OSError as failure:
                    state = "Preview published" if published else "Preview restore failed"
                    error.add_note(f"{state}. Check backup at {previous}: {failure}")
            raise
        try:
            shutil.rmtree(previous)
        except KeyboardInterrupt as error:
            error.add_note(f"Preview published. Backup cleanup interrupted at {previous}.")
            raise
        except OSError as error:
            raise OSError(f"Preview published. Cannot remove backup at {previous}: {error}") from error
    except BaseException as error:
        primary_error = error
        raise
    finally:
        remove_publication_staging(directory, primary_error, "Preview", "Preview published.")
