"""Read references from authored website formats before resolving their targets."""

import re
from urllib.parse import unquote, urlsplit

import html5lib
from markdown_it import MarkdownIt
from tinycss2 import parse_blocks_contents, parse_component_value_list, parse_stylesheet, serialize
from tinycss2.serializer import serialize_string_value
import yaml

from website import HeadTitleParser, is_css_style, link_relations


HTML_IDREF_TOKENS = re.compile(r"[^ \t\n\r\f]+")


def valid_html_id(identifier):
    return bool(identifier) and not re.search(r"[ \t\n\r\f]", identifier)


class ReferenceMarkdown(MarkdownIt):
    def normalizeLink(self, url):
        return url


_MARKDOWN = ReferenceMarkdown("commonmark").enable("table")
CSS_CONDITION_AT_RULES = frozenset(("supports", "media", "container", "document", "-moz-document"))
_FRONT_MATTER = re.compile(
    r"\A\ufeff?---[ \t]*\r?\n(.*?)^---[ \t]*(?:\r?\n|\Z)",
    re.MULTILINE | re.DOTALL,
)
URL_EDGE_SPACE = "".join(map(chr, range(0x21)))


def _css_component_url_tokens(tokens, *, string_urls=False):
    for token in tokens:
        if (token.type == "url" or (string_urls and token.type == "string")) and token.value:
            yield token
        elif token.type == "function":
            if token.lower_name == "url":
                arguments = [value for value in token.arguments if value.type not in ("comment", "whitespace")]
                if len(arguments) == 1 and arguments[0].type == "string" and arguments[0].value:
                    yield arguments[0]
            else:
                yield from _css_component_url_tokens(
                    token.arguments, string_urls=token.lower_name in ("image-set", "-webkit-image-set", "image")
                )
        elif token.type in ("{} block", "[] block", "() block"):
            yield from _css_component_url_tokens(token.content)


def _css_rule_targets(rules):
    for rule in rules:
        if rule.type == "declaration":
            for token in _css_component_url_tokens(rule.value):
                yield rule.lower_name, token
            continue
        if rule.type not in ("at-rule", "qualified-rule"):
            continue
        keyword = rule.lower_at_keyword if rule.type == "at-rule" else None
        if keyword == "namespace":
            continue
        if keyword == "import":
            first = next((token for token in rule.prelude if token.type not in ("comment", "whitespace")), None)
            if first is not None:
                if first.type == "string" and first.value:
                    yield "@import", first
                elif first.type == "url" or (first.type == "function" and first.lower_name == "url"):
                    for token in _css_component_url_tokens([first]):
                        yield "@import", token
        elif keyword not in CSS_CONDITION_AT_RULES:
            for token in _css_component_url_tokens(rule.prelude):
                yield None, token
        if rule.content is not None:
            yield from _css_rule_targets(parse_blocks_contents(rule.content, skip_comments=True, skip_whitespace=True))


def css_targets(source):
    rules = parse_stylesheet(source, skip_comments=True, skip_whitespace=True)
    for name, token in _css_rule_targets(rules):
        yield (
            token.value,
            name in SVG_URL_PRESENTATION_ATTRIBUTES and name != "cursor",
            name == "@import",
        )


def css_references(source):
    """Yield decoded CSS URL references in source order."""
    for value, _, _ in css_targets(source):
        yield value


def parse_markdown(source):
    """Parse the document body, excluding a leading YAML metadata mapping."""
    front_matter = _FRONT_MATTER.match(source)
    if front_matter:
        try:
            metadata = yaml.compose(front_matter[1], Loader=yaml.SafeLoader)
        except (yaml.YAMLError, RecursionError):
            pass
        else:
            if isinstance(metadata, yaml.MappingNode):
                source = source[front_matter.end():]
    return _MARKDOWN.parse(source)


def reference_attributes(tag):
    attributes = ("href", "xlink:href", "src")
    if tag in ("body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"):
        attributes = (*attributes, "background")
    if tag in ("blockquote", "q", "ins", "del"):
        return (*attributes, "cite")
    if tag == "video":
        return (*attributes, "poster")
    if tag == "object":
        return (*attributes, "data")
    if tag == "form":
        return (*attributes, "action")
    if tag in ("button", "input"):
        return (*attributes, "formaction")
    return attributes


def srcset_attribute(tag, attributes):
    if tag in ("img", "source"):
        return "srcset"
    if tag == "link" and "preload" in link_relations(attributes) and (attributes.get("as") or "").lower() == "image":
        return "imagesrcset"
    return None


def srcset_candidates(value):
    """Yield each image candidate with its authored span, excluding descriptors."""
    if not value:
        return
    space = " \t\n\f\r"
    position = 0
    while position < len(value):
        while position < len(value) and (value[position] in space or value[position] == ","):
            position += 1
        if position >= len(value):
            return
        start = position
        while position < len(value) and value[position] not in space:
            position += 1
        reference = value[start:position]
        if reference.endswith(","):
            reference = reference.rstrip(",")
        else:
            in_parens = False
            while position < len(value):
                character = value[position]
                if character == "," and not in_parens:
                    break
                if character in "()":
                    in_parens = character == "("
                position += 1
        if reference:
            yield reference, start, start + len(reference)


def srcset_references(tag, attributes):
    for reference, _, _ in srcset_candidates(attributes.get(srcset_attribute(tag, attributes))):
        yield reference


def refresh_target(tag, attrs):
    if tag != "meta" or (attrs.get("http-equiv") or "").lower() != "refresh":
        return None
    content = attrs.get("content") or ""
    delay_pattern = r"[ \t\n\f\r]*\.?[0-9][0-9.]*[ \t\n\f\r]*"
    prefix = re.match(delay_pattern + r"(?:[;,]|(?<=[ \t\n\f\r]))", content)
    if not prefix:
        return None
    target = content[prefix.end():]
    match = re.match(r"[ \t\n\f\r]*(?:url[ \t\n\f\r]*=[ \t\n\f\r]*)?", target, re.IGNORECASE)
    start = match.end()
    if start >= len(target):
        return None
    end = len(target)
    if target[start] in ("'", '"'):
        closing = target.find(target[start], start + 1)
        if closing != -1:
            end = closing
        start += 1
    if start == end:
        return None
    offset = prefix.end()
    return offset + start, offset + end, target[start:end]


def refresh_references(tag, attrs):
    """Yield the URL carried by an HTML meta refresh directive."""
    target = refresh_target(tag, dict(attrs))
    if target is not None:
        yield target[2]


class _ReferenceParser(HeadTitleParser):
    def __init__(self, *, include_css=False):
        super().__init__()
        self.references = []
        self.include_css = include_css

    def handle_element_start(self, tag, attrs):
        namespace = super().handle_element_start(tag, attrs)
        if not self.template_depth:
            self.references.extend(
                value for key, value in attrs
                if key in reference_attributes(tag) and value
                and not (namespace == "html" and key == "xlink:href")
            )
            attributes = dict(attrs)
            self.references.extend(srcset_references(tag, attributes))
            self.references.extend(refresh_references(tag, attrs))
            if self.include_css and namespace == "svg":
                self.references.extend(svg_presentation_urls(attributes))
            if self.include_css and (style := attributes.get("style")):
                self.references.extend(declaration_urls(style))

    def handle_stylesheet(self, text):
        if self.include_css:
            self.references.extend(css_references(text))


def html_references(source, *, include_css=False):
    parser = _ReferenceParser(include_css=include_css)
    parser.feed(source)
    parser.close()
    return parser.references


def markdown_references(source):
    """Yield active references in authored order."""
    yield from html_references(render_markdown(parse_markdown(source)), include_css=True)


def render_markdown(tokens):
    return _MARKDOWN.renderer.render(tokens, _MARKDOWN.options, {})


SVG_FRAGMENT_ELEMENTS = (
    "use", "linearGradient", "radialGradient", "pattern", "textPath", "mpath", "feImage",
    "animate", "animateMotion", "animateTransform", "set", "filter",
)
SVG_FRAGMENT_TAGS = frozenset(f"{{http://www.w3.org/2000/svg}}{tag}" for tag in SVG_FRAGMENT_ELEMENTS)

SVG_FILE_ELEMENTS = ("image", "feImage", "script")
SVG_FILE_TAGS = frozenset(f"{{http://www.w3.org/2000/svg}}{tag}" for tag in SVG_FILE_ELEMENTS)


def svg_reference_attributes(root):
    xlink_href = "{http://www.w3.org/1999/xlink}href"
    for element in root.iter():
        selected_href = None
        if element.tag in SVG_FRAGMENT_TAGS:
            selected_href = "href" if "href" in element.attrib else xlink_href
        asset = element.tag in SVG_FILE_TAGS
        for name, value in element.attrib.items():
            if name in ("href", xlink_href, "src") and value:
                yield value, name == selected_href, asset


def svg_references(root):
    """Yield URL-bearing href and src attributes from a parsed SVG document."""
    for value, _, _ in svg_reference_attributes(root):
        yield value


SVG_URL_PRESENTATION_ATTRIBUTES = {
    "clip-path", "cursor", "fill", "filter", "marker", "marker-end",
    "marker-mid", "marker-start", "mask", "stroke",
}


def _declaration_targets(components):
    for item in parse_blocks_contents(components, skip_comments=True, skip_whitespace=True):
        if item.type == "declaration":
            for token in _css_component_url_tokens(item.value):
                yield item.lower_name, token


def _declaration_url_tokens(components):
    for _, token in _declaration_targets(components):
        yield token


def svg_style_targets(style):
    for name, token in _declaration_targets(style):
        yield token.value, name in SVG_URL_PRESENTATION_ATTRIBUTES and name != "cursor"


def declaration_urls(declaration):
    """Yield CSS url() references from one declaration or presentation value."""
    for token in _declaration_url_tokens(declaration):
        yield token.value


def rewrite_declaration_urls(declaration, rewrite):
    components = parse_component_value_list(declaration)
    return _rewrite_urls(declaration, components, _declaration_url_tokens(components), rewrite)


def rewrite_stylesheet_urls(source, rewrite):
    components = parse_component_value_list(source)
    rules = parse_stylesheet(components, skip_comments=True, skip_whitespace=True)
    return _rewrite_urls(source, components, (token for _, token in _css_rule_targets(rules)), rewrite)


def _rewrite_urls(source, components, tokens, rewrite):
    changed = False
    for token in tokens:
        value = rewrite(token.value)
        if value != token.value:
            changed = True
            token.value = value
            quoted = '"' + serialize_string_value(value) + '"'
            token.representation = "url(" + quoted + ")" if token.type == "url" else quoted
    return serialize(components) if changed else source


def svg_presentation_targets(attributes):
    for name, value in attributes.items():
        if name in SVG_URL_PRESENTATION_ATTRIBUTES and value:
            for reference in declaration_urls(f"{name}:{value}"):
                yield reference, name != "cursor"


def svg_presentation_urls(attributes):
    for reference, _ in svg_presentation_targets(attributes):
        yield reference


def svg_css_targets(root):
    namespace = "{http://www.w3.org/2000/svg}"
    html_style = "{http://www.w3.org/1999/xhtml}style"
    for element in root.iter():
        in_svg = element.tag.startswith(namespace)
        if element.tag in (namespace + "style", html_style) and is_css_style(element.attrib):
            yield from css_targets("".join(element.itertext()))
        if style := element.get("style"):
            for reference, fragment in svg_style_targets(style):
                yield reference, fragment, False
        if in_svg:
            for reference, fragment in svg_presentation_targets(element.attrib):
                yield reference, fragment, False


def svg_css_references(root):
    for reference, _, _ in svg_css_targets(root):
        yield reference


def html_named_anchors(source):
    namespace = "{http://www.w3.org/1999/xhtml}"
    anchors = set()
    pending = [html5lib.parse(source, scripting=True)]
    while pending:
        node = pending.pop()
        if node.tag == namespace + "template":
            continue
        if node.tag == namespace + "a" and (name := node.get("name")):
            anchors.add(name)
        pending.extend(node)
    return anchors


def url_path_requires_directory(path):
    if not path:
        return False
    segment = unquote(path.rsplit("/", 1)[-1])
    return segment.rsplit("/", 1)[-1] in ("", ".", "..")


def preserve_empty_delimiters(reference, destination):
    address, marker, fragment = reference.strip(URL_EDGE_SPACE).partition("#")
    if address.endswith("?") and address.count("?") == 1:
        path, separator, suffix = destination.partition("#")
        if "?" not in path:
            destination = path + "?" + separator + suffix
    if marker and not fragment and "#" not in destination:
        destination += "#"
    return destination


def split_reference(value):
    url = urlsplit(value.strip(URL_EDGE_SPACE))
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
    if url.scheme or url.netloc or not url.path or url.path.startswith("/"):
        return None
    return url
