"""Read references from authored website formats before resolving their targets."""

from html.parser import HTMLParser
import re
from urllib.parse import unquote, urlsplit

import html5lib
from markdown_it import MarkdownIt
import yaml


class ReferenceMarkdown(MarkdownIt):
    def normalizeLink(self, url):
        return url


_MARKDOWN = ReferenceMarkdown("commonmark").enable("table")
_FRONT_MATTER = re.compile(
    r"\A\ufeff?---[ \t]*\r?\n(.*?)^---[ \t]*(?:\r?\n|\Z)",
    re.MULTILINE | re.DOTALL,
)


def parse_markdown(source):
    """Parse the document body, excluding a leading YAML metadata mapping."""
    front_matter = _FRONT_MATTER.match(source)
    if front_matter:
        try:
            metadata = yaml.compose(front_matter[1], Loader=yaml.SafeLoader)
        except yaml.YAMLError:
            pass
        else:
            if isinstance(metadata, yaml.MappingNode):
                source = source[front_matter.end():]
    return _MARKDOWN.parse(source)


def reference_attributes(tag):
    return ("href", "src", "poster") if tag == "video" else ("href", "src")


def html_references(source):
    references = []

    class Links(HTMLParser):
        def handle_starttag(self, tag, attrs):
            references.extend(value for key, value in attrs if key in reference_attributes(tag) and value)

    parser = Links()
    parser.feed(source)
    parser.close()
    return references


def markdown_references(source):
    """Yield link and image destinations as Markdown would interpret them."""
    def destinations(tokens):
        for token in tokens:
            if token.type == "link_open":
                yield token.attrGet("href")
            elif token.type == "image":
                yield token.attrGet("src")
            elif token.type in ("html_block", "html_inline"):
                yield from html_references(token.content)
            if token.children:
                yield from destinations(token.children)

    return destinations(parse_markdown(source))


def render_markdown(tokens):
    return _MARKDOWN.renderer.render(tokens, _MARKDOWN.options, {})


def html_named_anchors(source):
    document = html5lib.parse(source, scripting=True)
    anchors = set()

    def collect(node, inside_template=False):
        namespace = "{http://www.w3.org/1999/xhtml}"
        if node.tag == namespace + "template":
            inside_template = True
        elif not inside_template and node.tag == namespace + "a":
            if name := node.get("name"):
                anchors.add(name)
        for child in node:
            collect(child, inside_template)

    collect(document)
    return anchors


def split_reference(value):
    url = urlsplit(value)
    if url.scheme in ("http", "https") or (not url.scheme and url.netloc):
        if not url.hostname:
            raise ValueError("missing hostname")
        _ = url.port
    if "\x00" in unquote(url.path):
        raise ValueError("embedded null byte in URL path")
    return url


def local_reference(value):
    """Select relative paths for translation; leave malformed links to verification."""
    try:
        url = split_reference(value)
    except ValueError:
        return None
    if url.scheme or url.netloc or not url.path:
        return None
    return url
