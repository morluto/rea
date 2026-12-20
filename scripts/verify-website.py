"""Check website references, search metadata and the sole production publisher."""

from functools import cache
from graphlib import CycleError, TopologicalSorter
from lzma import LZMAError
from os import SEEK_END
from pathlib import Path
import json
import re
from stat import S_ISREG
import sys
import unicodedata
from urllib.parse import unquote
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZipFile
from zlib import error as DeflateError

import html5lib
import yaml

from website_references import HTML_IDREF_TOKENS, html_named_anchors, render_markdown, valid_html_id
from website import PageMetadata, NOTES_FIXTURES, SITE_ORIGIN, authored_markdown, guide_edition, html_documents, link_relations, page_url, ranked_contributors, read_contributors, reject_json_constant, social_image_path, sync_pages
from website_i18n import is_language_code, languages
from website_references import (
    css_references,
    css_targets,
    declaration_urls,
    html_references,
    markdown_references,
    parse_markdown,
    reference_attributes,
    refresh_references,
    split_reference,
    url_path_requires_directory,
    srcset_attribute,
    srcset_candidates,
    svg_css_references,
    svg_references,
    svg_css_targets,
    svg_presentation_targets,
    svg_style_targets,
    SVG_FILE_ELEMENTS, SVG_FRAGMENT_ELEMENTS, svg_reference_attributes,
)

INLINE_FRAGMENT_TAGS = frozenset(tag.lower() for tag in SVG_FRAGMENT_ELEMENTS)
INLINE_FILE_TAGS = frozenset(tag.lower() for tag in SVG_FILE_ELEMENTS)
LEGACY_ORIGIN = "morluto.github.io"
RAW_REPOSITORY_ROUTES = {
    "raw.githubusercontent.com": "/morluto/rea/",
    "github.com": "/morluto/rea/raw/",
}
PNG_END_CHUNK = b"\x00\x00\x00\x00IEND\xae\x42\x60\x82"
SITE_TEXT_URL = re.compile(
    r"https?://(?:rea\.tools|morluto\.github\.io)/[^\s<>\"'`]+", re.IGNORECASE
)


def heading_text(tokens):
    """Yield visible heading text from parsed inline tokens."""
    for token in tokens:
        if token.type in ("text", "code_inline"):
            yield token.content
        elif token.type in ("softbreak", "hardbreak"):
            yield " "
        elif token.type == "image":
            yield from heading_text(token.children or ())


def markdown_ids(source):
    """Collect GitHub heading anchors and explicit HTML IDs in local Markdown."""
    tokens = parse_markdown(source)
    parser = HtmlReferences()
    next_suffix = {}
    for index, token in enumerate(tokens):
        if token.type == "html_block":
            parser.feed(token.content)
        elif token.type == "inline":
            for child in token.children or ():
                if child.type == "html_inline":
                    parser.feed(child.content)
        if token.type != "heading_open" or parser.template_depth or parser.cdata_elem is not None:
            continue
        text = "".join(heading_text(tokens[index + 1].children or ())).lower()
        slug = "".join(c for c in text if c in "-_ " or unicodedata.category(c)[0] in "LMN").replace(" ", "-")
        identifier = slug
        while identifier in next_suffix:
            identifier = f"{slug}-{next_suffix[slug]}"
            next_suffix[slug] += 1
        next_suffix[identifier] = 1
    parser.close()
    named_anchors = html_named_anchors(render_markdown(tokens)) if parser.has_named_anchors else ()
    return parser.ids.union(named_anchors, next_suffix)


def split_browser_fragment(fragment):
    literal, _, directive = fragment.partition(":~:")
    return literal, directive or None


def browser_fragment_ids(fragment):
    literal, _ = split_browser_fragment(fragment)
    decoded = unquote(literal)
    return {literal, decoded} if literal and decoded.lower() != "top" else set()


def read_utf8(path, label, errors):
    """Read authored UTF-8 text while reporting failures without stopping verification."""
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        errors.append(f"{label}: cannot read file ({error})")
        return None


def checked_reference(reference, label, errors, *, obsolete_hint=""):
    try:
        url = split_reference(reference)
    except ValueError as error:
        errors.append(f"{label}: invalid URL {reference!r}: {error}")
        return None
    if url.hostname == LEGACY_ORIGIN and (url.path == "/rea" or url.path.startswith("/rea/")):
        errors.append(f"{label}: obsolete website URL: {reference}{obsolete_hint}")
        return None
    return reference, url, url_path_requires_directory(url.path)


def checked_references(references, label, errors, *, obsolete_hint=""):
    """Yield parsed references while recording rejected URLs in encounter order."""
    for reference in references:
        checked = checked_reference(reference, label, errors, obsolete_hint=obsolete_hint)
        if checked is not None:
            yield checked


def checked_path_resolver(errors):
    reported = set()

    @cache
    def resolve(path):
        try:
            return path.resolve(), None
        except (OSError, RuntimeError) as error:
            return None, str(error)

    def target(path, label, reference):
        resolved, failure = resolve(path)
        if failure is not None and (label, reference) not in reported:
            reported.add((label, reference))
            errors.append(f"{label}: cannot resolve local target: {reference} ({failure})")
        return resolved

    return target


def check_repository_links(root):
    """Check local links in website Markdown and current-repository source links."""
    root = root.resolve()
    errors = []

    resolve_target = checked_path_resolver(errors)

    @cache
    def markdown_source(path):
        return read_utf8(path, path.relative_to(root).as_posix(), errors)

    @cache
    def ids_for(path):
        source = markdown_source(path)
        return markdown_ids(source) if source is not None else None

    sources = {}
    for path in authored_markdown(root):
        source = markdown_source(path)
        if source is not None:
            sources[path] = list(markdown_references(source))
    for path in html_documents(root / "website/public"):
        source = read_utf8(path, path.relative_to(root).as_posix(), errors)
        if source is None:
            continue
        sources[path] = html_references(source, include_css=True)
    public = root / "website/public"
    for path in sorted(public.rglob("*.[cC][sS][sS]")):
        source = read_utf8(path, path.relative_to(root).as_posix(), errors)
        if source is not None:
            sources[path] = list(css_references(source))
    for path in sorted(public.rglob("*.[sS][vV][gG]")):
        try:
            document = ET.parse(path).getroot()
        except (OSError, ET.ParseError, LookupError, ValueError) as error:
            errors.append(f"{path.relative_to(root).as_posix()}: cannot check repository links: {error}")
            continue
        sources[path] = list(svg_references(document))
        sources[path].extend(svg_css_references(document))
    for path, references in sources.items():
        label = path.relative_to(root).as_posix()
        for reference, url, requires_directory in checked_references(references, label, errors):
            raw_prefix = RAW_REPOSITORY_ROUTES.get(url.hostname)
            if raw_prefix is not None:
                url = url._replace(path=re.sub(r"^/(?ai:morluto/rea)/", "/morluto/rea/", url.path))
            if raw_prefix is not None and url.path.startswith(raw_prefix):
                match = re.fullmatch(r"(?:refs/heads/)?main(?:/(.*))?", url.path.removeprefix(raw_prefix))
                if match:
                    file_path = unquote(match[1] or "")
                    target = resolve_target(root / file_path, label, reference)
                    if target is None:
                        continue
                    if not file_path or requires_directory or not target.is_relative_to(root) or not target.is_file():
                        errors.append(f"{label}: missing repository file: {reference}")
                continue
            repository_kind = None
            if url.hostname == "github.com":
                match = re.fullmatch(
                    r"/morluto/rea/(?P<kind>blob|tree)/(?P<qualifier>refs/heads/)?main(?:/(?P<path>.*))?",
                    url.path,
                )
                if not match:
                    continue
                repository_kind = match["kind"]
                repository_path = unquote(match["path"] or "")
                if repository_kind == "blob" and not repository_path and match["qualifier"] is None:
                    continue
                target = resolve_target(root / repository_path, label, reference)
            elif url.scheme or url.netloc or path.suffix.lower() != ".md":
                continue
            elif url.path.startswith("/"):
                target = resolve_target(root / unquote(url.path.lstrip("/")), label, reference)
            else:
                target = resolve_target(path.parent / unquote(url.path), label, reference) if url.path else path
            if target is None:
                continue
            if not target.is_relative_to(root) or not target.exists():
                errors.append(f"{label}: missing repository target: {reference}")
            elif repository_kind == "blob" and (requires_directory or not target.is_file()):
                errors.append(f"{label}: missing repository file: {reference}")
            elif (repository_kind == "tree" or requires_directory) and not target.is_dir():
                errors.append(f"{label}: missing repository directory: {reference}")
            elif target.suffix.lower() == ".md" and url.fragment and target.is_file():
                identifiers = browser_fragment_ids(url.fragment)
                if not identifiers:
                    continue
                ids = ids_for(target)
                if ids is not None and identifiers.isdisjoint(ids):
                    errors.append(f"{label}: missing Markdown fragment: {reference}")
    return errors


def link_requires_file(attributes):
    relations = link_relations(attributes)
    if "preload" in relations and (attributes.get("as") or "").lower() in {
        "audio", "font", "image", "script", "style", "track", "video",
    }:
        return True
    return not {
        "stylesheet", "icon", "apple-touch-icon", "apple-touch-icon-precomposed",
        "apple-touch-startup-image", "mask-icon", "manifest", "modulepreload",
    }.isdisjoint(relations)


class HtmlReferences(PageMetadata):
    """Collect document IDs and references without fetching external URLs."""

    def __init__(self):
        super().__init__()
        self.ids = set()
        self.foreign_ids = set()
        self.has_named_anchors = False
        self.named_anchors = ()
        self.references = []
        self.duplicate_ids = []
        self.invalid_ids = []
        self.canonicals = []
        self.lang = None
        self.direction = None
        self.translation_fallback = False
        self.alternates = {}
        self.h1_count = 0
        self.text = []
        self.copy_targets = []
        self.textless_ids = {}
        self.aria_targets = []
        self.owner_by_id = {}
        self.ownership_errors = []
        self.form_targets = []
        self.unsupported_lists = []
        self.header_ids = {}
        self.header_targets = []
        self.header_errors = []
        self.image_maps = set()
        self.duplicate_maps = set()
        self.image_map_targets = []
        self.dialog_ids = set()
        self.command_targets = []
        self.popover_targets = []
        self.popover_ids = set()
        self.form_ids = set()
        self.datalist_ids = set()
        self.non_labelable_ids = set()
        self.empty_asset_attributes = []
        self.style_references = []
        self.presentation_targets = []
        self.stylesheets = set()

    def handle_element_start(self, tag, attrs):
        inside_template = self.template_depth > 0
        namespace = super().handle_element_start(tag, attrs)
        if inside_template:
            return
        attributes = dict(attrs)
        if namespace == "html" and tag == "link" and "stylesheet" in link_relations(attributes) and (href := attributes.get("href")):
            self.stylesheets.add(href)
        if tag == "html":
            self.lang = attributes.get("lang")
            self.direction = attributes.get("dir")
            self.translation_fallback = attributes.get("data-translation-fallback") == "true"
        if tag == "h1":
            self.h1_count += 1
        input_type = (attributes.get("type") or "").lower()
        if namespace == "svg" and tag in INLINE_FILE_TAGS:
            selected = "href" if "href" in attributes else "xlink:href"
            if selected in attributes and not (attributes[selected] or "").strip(" \t\n\r\f"):
                self.empty_asset_attributes.append((tag, selected))
        uses_src = tag in {"img", "script", "video", "audio", "source", "track", "embed", "iframe", "frame"} or (
            tag == "input" and input_type == "image"
        )
        for attribute, applies in (
            ("src", uses_src),
            ("href", tag == "link"),
            ("poster", tag == "video"),
            ("data", tag == "object"),
        ):
            if applies and attribute in attributes and not (attributes[attribute] or "").strip(" \t\n\r\f"):
                self.empty_asset_attributes.append((tag, attribute))
                del attributes[attribute]
        if tag == "a" and attributes.get("name"):
            self.has_named_anchors = True
        identifier = attributes.get("id")
        if namespace == "html" and "id" in attributes and not valid_html_id(identifier):
            self.invalid_ids.append(identifier or "")
        if identifier is not None:
            if identifier in self.ids:
                self.duplicate_ids.append(identifier)
            elif namespace != "html":
                self.foreign_ids.add(identifier)
                self.non_labelable_ids.add(identifier)
            elif (
                "-" not in tag
                and tag not in ("button", "meter", "output", "progress", "select", "textarea")
                and (tag != "input" or input_type == "hidden")
            ):
                self.non_labelable_ids.add(identifier)
            self.ids.add(identifier)
        selected_fragment_href = None
        elements = self._elements.elements
        if namespace == "svg" and tag in INLINE_FRAGMENT_TAGS:
            selected_fragment_href = "href" if "href" in attributes else "xlink:href"
        for attribute in reference_attributes(tag):
            reference = attributes.get(attribute)
            if reference is not None:
                asset = (attribute == "src" and tag in {"img", "video", "audio", "track", "source", "script"}
                         or attribute == "src" and tag == "input" and input_type == "image"
                         or attribute in {"poster", "background"}
                         or namespace == "svg" and tag in INLINE_FILE_TAGS and attribute in {"href", "xlink:href"}
                         or attribute == "href" and tag == "link"
                         and link_requires_file(attributes))
                svg_target = attribute == selected_fragment_href
                self.references.append((reference, svg_target, not (asset or svg_target)))
        candidate_attribute = srcset_attribute(tag, attributes)
        if candidate_attribute is not None and candidate_attribute in attributes:
            found_candidate = False
            for reference, _, _ in srcset_candidates(attributes[candidate_attribute]):
                found_candidate = True
                self.references.append((reference, False, False))
            if not found_candidate:
                self.empty_asset_attributes.append((tag, candidate_attribute))
        self.references.extend((reference, False, True) for reference in refresh_references(tag, attrs))
        if namespace == "svg":
            self.presentation_targets.extend(svg_presentation_targets(attributes))
        if style := attributes.get("style"):
            if namespace == "svg":
                self.presentation_targets.extend(svg_style_targets(style))
            else:
                self.style_references.extend(declaration_urls(style))
        if namespace == "html":
            if identifier and (tag == "template" or tag in self._elements.HTML_VOID_ELEMENTS):
                self.textless_ids[identifier] = tag
            if tag == "map":
                names = {value for value in (identifier, attributes.get("name")) if value}
                self.duplicate_maps.update(self.image_maps & names)
                self.image_maps.update(names)
            if tag == "img" and "usemap" in attributes:
                self.image_map_targets.append(attributes["usemap"] or "")
            if tag in ("td", "th"):
                table = next((element for element in reversed(elements) if element[:2] == ("table", "html")), None)
                if tag == "th" and identifier:
                    self.header_ids[identifier] = table
            if tag in ("td", "th") and attributes.get("headers"):
                seen = set()
                for target in HTML_IDREF_TOKENS.findall(attributes["headers"]):
                    if target in seen:
                        self.header_errors.append(f"repeated {tag}[headers] target: {target}")
                    elif tag == "th" and target == identifier:
                        self.header_errors.append(f"th[headers] references itself: {target}")
                    else:
                        self.header_targets.append((tag, identifier, target, table))
                    seen.add(target)
            if identifier and "popover" in attributes:
                self.popover_ids.add(identifier)
            if "popovertarget" in attributes and (
                tag == "button" or (tag == "input" and input_type in {"button", "image", "reset", "submit"})
            ):
                self.popover_targets.append(attributes["popovertarget"] or "")
            if tag == "dialog" and identifier:
                self.dialog_ids.add(identifier)
            if tag == "button" and "commandfor" in attributes:
                command = (attributes.get("command") or "").lower()
                self.command_targets.append((command, attributes["commandfor"] or ""))
            if tag == "form" and identifier:
                self.form_ids.add(identifier)
            if tag == "datalist" and identifier:
                self.datalist_ids.add(identifier)
            if tag in ("button", "fieldset", "input", "object", "output", "select", "textarea") and "form" in attributes:
                self.form_targets.append((f"{tag}[form]", attributes["form"] or ""))
            if tag == "label" and "for" in attributes:
                self.form_targets.append(("label[for]", attributes["for"] or ""))
            if tag == "output" and attributes.get("for"):
                for target in HTML_IDREF_TOKENS.findall(attributes["for"]):
                    self.form_targets.append(("output[for]", target))
            if tag == "input" and "list" in attributes:
                target = attributes["list"] or ""
                if input_type in ("hidden", "password", "checkbox", "radio", "file", "submit", "image", "reset", "button"):
                    self.unsupported_lists.append((input_type, target))
                else:
                    self.form_targets.append(("input[list]", target))
        if "data-copy" in attributes:
            self.copy_targets.append(attributes["data-copy"] or "")
        if active := attributes.get("aria-activedescendant"):
            self.aria_targets.append(("aria-activedescendant", active))
        for attribute in (
            "aria-labelledby", "aria-describedby", "aria-controls", "aria-owns",
            "aria-details", "aria-errormessage", "aria-flowto",
        ):
            if value := attributes.get(attribute):
                for target in HTML_IDREF_TOKENS.findall(value):
                    self.aria_targets.append((attribute, target))

    def collect_ownership(self, source):
        if not any(name == "aria-owns" for name, _ in self.aria_targets):
            return
        parents = {}
        pending = [(html5lib.parse(source, scripting=False), None)]
        while pending:
            node, ancestor = pending.pop()
            identifier = node.get("id")
            if identifier and ancestor:
                parents[identifier] = ancestor
            owner = identifier or ancestor
            for target in dict.fromkeys(HTML_IDREF_TOKENS.findall(node.get("aria-owns") or "")):
                if target == identifier:
                    self.ownership_errors.append(f"aria-owns references its own element: {target}")
                elif target in self.owner_by_id:
                    self.ownership_errors.append(f"multiple aria-owns owners for: {target}")
                else:
                    self.owner_by_id[target] = owner
            if node.tag != "{http://www.w3.org/1999/xhtml}template":
                pending.extend((child, owner) for child in reversed(node))
        for child, parent in parents.items():
            self.owner_by_id.setdefault(child, parent)

    def ownership_cycles(self):
        visited = set()
        for start in self.owner_by_id:
            current = start
            chain = set()
            while current in self.owner_by_id and current not in visited:
                chain.add(current)
                visited.add(current)
                current = self.owner_by_id[current]
            if current in chain:
                yield current

    def handle_stylesheet(self, text):
        for reference, fragment, imported in css_targets(text):
            self.presentation_targets.append((reference, fragment))
            if imported:
                self.stylesheets.add(reference)

    def handle_head_tag(self, tag, attrs):
        super().handle_head_tag(tag, attrs)
        if tag != "link":
            return
        attributes = dict(attrs)
        relations = link_relations(attributes)
        if "alternate" in relations and attributes.get("hreflang"):
            language = attributes["hreflang"].lower()
            if language in self.alternates:
                self.duplicate_ids.append("hreflang:" + language)
            self.alternates[language] = attributes.get("href") or ""
        if "canonical" in relations:
            self.canonicals.append(attributes.get("href") or "")

    def handle_page_text(self, data):
        self.text.append(data)


def checked_png_info(path, label, kind, *, expected_size=None):
    from PIL import Image

    try:
        with path.open("rb") as stream, Image.open(stream, formats=["PNG"]) as image:
            if expected_size is not None and image.size != expected_size:
                width, height = expected_size
                raise ValueError(f"{kind} must be a {width} × {height} PNG: {label}")
            image.verify()
            stream.seek(-len(PNG_END_CHUNK), SEEK_END)
            if stream.read(len(PNG_END_CHUNK)) != PNG_END_CHUNK:
                raise ValueError(f"{kind} PNG has an invalid end chunk: {label}")
            with Image.open(stream, formats=["PNG"]) as pixels:
                pixels.load()
                return pixels.info
    except (OSError, SyntaxError, Image.DecompressionBombError) as error:
        raise ValueError(f"{kind} PNG is invalid: {label}: {error}") from error


def check_contributor_grid(directory):
    people = ranked_contributors(read_contributors(directory / "people.json"))
    from website_contributor_grid import grid_size
    info = checked_png_info(directory / "avatars.png", "contributors/avatars.png", "Contributor grid",
                            expected_size=grid_size(len(people)))
    if info.get("contributor_ids") != ",".join(str(p["id"]) for p in people):
        raise ValueError("Contributor grid differs from the directory; refresh contributors.")


def check_search_metadata(site, pages, unreadable=(), *, resolve_target=None, edition_codes=None, rtl_codes=None):
    """Verify route-specific canonicals, sharing assets and the generated sitemap."""
    errors = []
    if resolve_target is None:
        resolve_target = checked_path_resolver(errors)
    indexable = set()
    if rtl_codes is None:
        rtl_codes = {"ar", "fa"}
    unreadable_urls = {page_url(site, path) for path in unreadable}
    titles = set()
    previews = {"assets/rea-social-card.png"}
    for path, page in pages.items():
        label = path.relative_to(site).as_posix()
        title = page.titles[0].strip() if len(page.titles) == 1 else ""
        if not title:
            errors.append(f"{label}: needs exactly one nonempty head title")
        first = path.relative_to(site).parts[0]
        localized = first in edition_codes if edition_codes is not None else is_language_code(first)
        expected_language = first if localized else "en"
        page_language = (page.lang or "").lower()
        if page.translation_fallback:
            if page_language != "en" or not page.noindex:
                errors.append(f"{label}: English translation fallback needs lang=en and noindex")
        elif page_language != expected_language.lower():
            errors.append(f"{label}: needs lang={expected_language} and exactly one h1")
        if page.h1_count != 1:
            errors.append(f"{label}: needs exactly one h1")
        if expected_language in rtl_codes and not page.translation_fallback and (page.direction or "").lower() != "rtl":
            errors.append(f"{label}: needs dir=rtl")
        if label in NOTES_FIXTURES and not page.noindex:
            errors.append(
                f"{label}: example application must have a head noindex directive"
            )
        if page.noindex:
            continue
        url = page_url(site, path)
        indexable.add(url)
        if page.canonicals != [url]:
            errors.append(f"{label}: needs exactly one head canonical for {url}")
        title_identity = (page_language, title)
        if title_identity in titles:
            errors.append(f"{label}: duplicate search title {title!r}")
        titles.add(title_identity)
        descriptions = page.meta.get("description", [])
        description = descriptions[0].strip() if len(descriptions) == 1 else ""
        if not description:
            errors.append(f"{label}: needs exactly one nonempty head description")
        relative = path.relative_to(site)
        if localized:
            relative = Path(*relative.parts[1:])
        route = relative.as_posix().removesuffix("index.html")
        preview = social_image_path(route)
        previews.add(preview)
        expected_og = {
            "og:type": "article" if route.startswith("blog/") and route != "blog/" else "website",
            "og:site_name": "REA",
            "og:title": title,
            "og:description": description,
            "og:url": url,
            "og:image": f"{SITE_ORIGIN}/{preview}",
            "og:image:type": "image/png",
            "og:image:width": "1200",
            "og:image:height": "630",
        }
        expected_twitter = {
            "twitter:card": "summary_large_image",
            "twitter:title": title,
            "twitter:description": description,
            "twitter:image": expected_og["og:image"],
        }
        for collection, expected in (
            (page.properties, expected_og),
            (page.meta, expected_twitter),
        ):
            for key, value in expected.items():
                if collection.get(key) != [value]:
                    errors.append(
                        f"{label}: {key} must appear once and match {value!r}"
                    )
        for collection, key in (
            (page.properties, "og:image:alt"),
            (page.meta, "twitter:image:alt"),
        ):
            values = collection.get(key, [])
            if len(values) != 1 or not values[0].strip():
                errors.append(f"{label}: needs exactly one nonempty {key}")
        if page.alternates:
            if page.alternates.get(page_language) != url:
                errors.append(f"{label}: hreflang must include its own canonical")
            english_url = page_url(site, site / relative)
            if page_language != "en" and page.alternates.get("en") != english_url:
                errors.append(f"{label}: hreflang=en must point to {english_url}")
            if "x-default" in page.alternates and page.alternates["x-default"] != page.alternates.get("en"):
                errors.append(f"{label}: hreflang x-default must match the English edition")
            for language, target in page.alternates.items():
                try:
                    parsed = split_reference(target)
                except ValueError as error:
                    errors.append(f"{label}: invalid hreflang URL {target!r}: {error}")
                    continue
                if parsed.scheme != "https" or parsed.netloc != "rea.tools":
                    errors.append(f"{label}: hreflang needs absolute rea.tools URLs")
                    continue
                target_path = resolve_target(site / unquote(parsed.path).lstrip("/"), label, target)
                if target_path is None:
                    continue
                if target_path.is_dir():
                    target_path /= "index.html"
                if target_path in unreadable:
                    continue
                other = pages.get(target_path)
                if other is None or other.noindex or other.alternates != page.alternates:
                    errors.append(f"{label}: nonreciprocal or nonindexable hreflang: {target}")
                elif language != "x-default" and (other.lang or "").lower() != language:
                    errors.append(f"{label}: hreflang={language} points to lang={other.lang}")

    sitemap_path = site / "sitemap.xml"
    try:
        sitemap = ET.parse(sitemap_path).getroot()
    except (OSError, ET.ParseError, LookupError, ValueError) as error:
        errors.append(
            f"sitemap.xml: cannot read sitemap ({error}); run scripts/prepare-website.py"
        )
    else:
        namespace = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
        urls = [entry.findtext(f"{namespace}loc") for entry in sitemap]
        if sitemap.tag != f"{namespace}urlset" or any(
            entry.tag != f"{namespace}url" for entry in sitemap
        ):
            errors.append("sitemap.xml: needs a sitemap-protocol urlset")
        listed = set(urls)
        if len(urls) != len(listed) or not indexable <= listed <= (indexable | unreadable_urls):
            errors.append(
                "sitemap.xml: must contain each indexable page once, using its rea.tools URL"
            )
        if (sitemap.text or "").strip() or any(
            (entry.text or "").strip() or (entry.tail or "").strip()
            or len(entry) != 1 or entry[0].tag != f"{namespace}loc"
            or len(entry[0]) or (entry[0].tail or "").strip()
            for entry in sitemap
        ):
            errors.append(
                "sitemap.xml: keep entries to loc; do not invent lastmod or add priority/changefreq"
            )

    robots_path = site / "robots.txt"
    if robots_path.is_file():
        robots = read_utf8(robots_path, "robots.txt", errors)
    else:
        robots = None
        errors.append("robots.txt: authored crawl rules are missing")
    if robots is not None:
        directives = []
        for line in robots.splitlines():
            value = line.split("#", 1)[0].strip()
            if value:
                key, separator, content = value.partition(":")
                directives.append(
                    (key.lower(), content.strip()) if separator else (value, "")
                )
        expected = [
            ("user-agent", "*"),
            ("allow", "/"),
            ("sitemap", f"{SITE_ORIGIN}/sitemap.xml"),
        ]
        if directives != expected:
            errors.append(
                "robots.txt: expected crawl access and one absolute rea.tools sitemap directive"
            )

    for preview in sorted(previews):
        image = site / preview
        if not image.is_file():
            errors.append(f"Social preview PNG is missing: {preview}; run scripts/prepare-website.py")
            continue
        try:
            checked_png_info(image, preview, "Social preview", expected_size=(1200, 630))
        except ValueError as error:
            errors.append(str(error))
    return len(indexable), errors


def guide_object(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError(f"duplicate guide field {key!r}")
        fields[key] = value
    return fields


def guide_fragment(page, value):
    fragment, directive = split_browser_fragment(value)
    if page and fragment not in page.ids and fragment not in page.named_anchors:
        fragment = unquote(fragment)
        if fragment.lower() == "top" and fragment not in page.ids and fragment not in page.named_anchors:
            fragment = ""
    return fragment, directive


def check_guide_index(path, site, pages, errors, check_local_reference, check_fragment):
    label = path.relative_to(site).as_posix()
    source = read_utf8(path, label, errors)
    if source is None:
        return
    try:
        guides = json.loads(source, parse_constant=reject_json_constant, object_pairs_hook=guide_object)
    except RecursionError:
        errors.append(f"{label}: JSON nesting exceeds the decoder limit")
        return
    except ValueError as error:
        errors.append(f"{label}: invalid JSON: {error}")
        return
    if not isinstance(guides, list):
        errors.append(f"{label}: expected a list of guides")
        return
    routes = set()
    targets = set()
    for position, guide in enumerate(guides, 1):
        if not (
            isinstance(guide, dict)
            and all(isinstance(guide.get(key), str) and guide[key].strip() for key in ("title", "path"))
            and isinstance(guide.get("sections"), list)
            and all(isinstance(pair, list) and len(pair) == 2 and all(isinstance(s, str) and s.strip() for s in pair)
                    for pair in guide["sections"])
        ):
            errors.append(f"{label}: invalid guide at position {position}")
            continue
        route = guide["path"]
        repeated = route in routes
        if repeated:
            errors.append(f"{label}: duplicate guide path: {route}")
        routes.add(route)
        checked = checked_reference(route, label, errors)
        if checked is None:
            continue
        url = checked[1]
        if url.scheme or url.netloc:
            errors.append(f"{label}: expected an edition-relative HTML guide: {route}")
            continue
        target = check_local_reference(path, label, *checked, document_links=True)
        if target is not None:
            page = pages.get(target)
            if page is not None and page.noindex:
                errors.append(f"{label}: search result points to a noindex page: {route}")
            language = page.lang if page else None
            edition = guide_edition(site, target, language)
            if (not target.is_relative_to(path.parent) or target.suffix.lower() != ".html"
                    or (language and edition != path.parent)):
                errors.append(f"{label}: expected an edition-relative HTML guide: {route}")
                continue
            destination = (target, url.query, guide_fragment(page, url.fragment))
            if destination in targets and not repeated:
                errors.append(f"{label}: duplicate guide path: {route}")
            targets.add(destination)
            sections = set()
            section_links = (f"{route}#{fragment}" for _, fragment in guide["sections"])
            for reference, section_url, _ in checked_references(section_links, label, errors):
                key = guide_fragment(page, section_url.fragment)
                if key in sections:
                    errors.append(f"{label}: duplicate guide section: {reference}")
                sections.add(key)
                check_fragment(target, label, reference, section_url.fragment)


def check_site(site, *, edition_codes=None, rtl_codes=None):
    """Check assets, HTML fragment destinations and SVG syntax."""
    site = site.resolve()
    errors = []
    resolve_target = checked_path_resolver(errors)

    def local_target(path, label, reference, url):
        if url.hostname == "rea.tools":
            if url.scheme != "https" or url.netloc != "rea.tools":
                errors.append(f"{label}: website URL must use {SITE_ORIGIN}: {reference}")
                return None
            return resolve_target(site / unquote(url.path).lstrip("/"), label, reference)
        if url.scheme or url.netloc:
            return None
        if url.path.startswith("/"):
            errors.append(f"{label}: use a relative site reference: {reference}")
            return None
        return resolve_target(path.parent / unquote(url.path), label, reference) if url.path else path

    pages = {}
    unreadable = set()
    references = 0
    sprite_links = []
    stylesheet_links = {}
    stylesheet_fragments = {}

    def check_local_reference(path, label, reference, url, requires_directory, *, document_links=False):
        nonlocal references
        target = local_target(path, label, reference, url)
        if target is None:
            return
        references += 1
        if not target.is_relative_to(site):
            errors.append(f"{label}: reference leaves the website: {reference}")
            return
        if document_links and target.is_dir():
            target /= "index.html"
        elif requires_directory:
            errors.append(f"{label}: missing local target: {reference}")
            return
        if not target.is_file():
            errors.append(f"{label}: missing local target: {reference}")
            return
        if document_links:
            check_fragment(target, label, reference, url.fragment)
        return target

    def check_fragment(target, label, reference, fragment):
        if target in pages:
            identifiers = browser_fragment_ids(fragment)
            if (
                identifiers
                and identifiers.isdisjoint(pages[target].ids)
                and identifiers.isdisjoint(pages[target].named_anchors)
            ):
                errors.append(f"{label}: missing HTML fragment: {reference}")

    def check_local_references(path, label, raw_references):
        for reference in checked_references(raw_references, label, errors):
            check_local_reference(path, label, *reference)

    def check_svg_fragment(target, label, reference, fragment, *, document_links=False):
        if not document_links and target in pages and fragment not in pages[target].ids:
            errors.append(f"{label}: missing HTML fragment: {reference}")
        sprite_links.append((label, reference, target, fragment))

    def check_reference(path, label, reference, checks_svg_fragment, *, document_links=True,
                        stylesheet=False, in_stylesheet=False, obsolete_hint=""):
        nonlocal references
        checked = checked_reference(reference, label, errors, obsolete_hint=obsolete_hint)
        if checked is None:
            return
        _, url, _ = checked
        if in_stylesheet and checks_svg_fragment and reference.startswith("#"):
            references += 1
            if url.fragment:
                stylesheet_fragments.setdefault(path, set()).add((reference, unquote(url.fragment)))
            return
        target = check_local_reference(path, label, *checked, document_links=document_links)
        if target is None:
            return
        if stylesheet and target.suffix.lower() == ".css":
            stylesheet_links.setdefault(path, set()).add(target)
        if checks_svg_fragment and url.fragment:
            check_svg_fragment(target, label, reference, unquote(url.fragment), document_links=document_links)

    for path in html_documents(site):
        label = path.relative_to(site).as_posix()
        source = read_utf8(path, label, errors)
        if source is None:
            unreadable.add(path)
            continue
        parser = HtmlReferences()
        parser.feed(source)
        parser.close()
        parser.collect_ownership(source)
        pages[path] = parser
        if parser.has_named_anchors:
            parser.named_anchors = html_named_anchors(source)
    index = site / "index.html"
    if index not in pages and index not in unreadable:
        errors.append(f"{site}/index.html is missing; run scripts/prepare-website.py")

    checked_indexes = set()
    for path, page in pages.items():
        label = path.relative_to(site).as_posix()
        if "guide-search" in page.meta:
            edition = guide_edition(site, path, page.lang)
            expected = edition / "guide-search.json"
            values = page.meta["guide-search"]
            if len(values) != 1 or not values[0].strip():
                errors.append(f"{label}: expected one nonempty guide-search URL")
            else:
                checked = checked_reference(values[0], label, errors)
                if checked is None or check_local_reference(path, label, *checked) != expected:
                    errors.append(f"{label}: guide-search must point to {expected.relative_to(site).as_posix()}")
                elif expected not in checked_indexes:
                    checked_indexes.add(expected)
                    check_guide_index(expected, site, pages, errors, check_local_reference, check_fragment)
        for identifier in page.invalid_ids:
            errors.append(f"{label}: invalid HTML ID {identifier!r}")
        for identifier in page.duplicate_ids:
            errors.append(f"{label}: duplicate ID {identifier!r}")
        for tag, attribute in page.empty_asset_attributes:
            errors.append(f"{label}: empty {attribute} on <{tag}>")
        errors.extend(f"{label}: {error}" for error in page.ownership_errors)
        for identifier in page.ownership_cycles():
            errors.append(f"{label}: aria-owns cycle involving {identifier}")
        for attribute, target in page.aria_targets:
            if target not in page.ids:
                errors.append(f"{label}: missing {attribute} target: {target}")
        for kind, target in page.unsupported_lists:
            errors.append(f"{label}: input[list] does not apply to type={kind}: {target}")
        for attribute, target in page.form_targets:
            if not target.strip(" \t\n\r\f"):
                errors.append(f"{label}: empty form association {attribute}")
            elif target not in page.ids:
                errors.append(f"{label}: missing form association {attribute}: {target}")
            elif attribute == "label[for]" and target in page.non_labelable_ids:
                errors.append(f"{label}: form association {attribute} requires a labelable element: {target}")
            elif attribute.endswith("[form]") and target not in page.form_ids:
                errors.append(f"{label}: form association {attribute} requires a form: {target}")
            elif attribute == "input[list]" and target not in page.datalist_ids:
                errors.append(f"{label}: form association {attribute} requires a datalist: {target}")
        errors.extend(f"{label}: {error}" for error in page.header_errors)
        header_graph = TopologicalSorter()
        for tag, identifier, target, table in page.header_targets:
            if target not in page.ids:
                errors.append(f"{label}: missing {tag}[headers] target: {target}")
            elif target not in page.header_ids:
                errors.append(f"{label}: {tag}[headers] requires a header cell: {target}")
            elif page.header_ids[target] is not table:
                errors.append(f"{label}: {tag}[headers] requires a header in the same table: {target}")
            elif tag == "th" and identifier:
                header_graph.add(identifier, target)
        try:
            header_graph.prepare()
        except CycleError as error:
            errors.append(f"{label}: th[headers] cycle involving {', '.join(sorted(set(error.args[1])))}")
        for name in sorted(page.duplicate_maps):
            errors.append(f"{label}: duplicate image map: #{name}")
        for target in page.image_map_targets:
            if not target.startswith("#") or len(target) == 1:
                errors.append(f"{label}: invalid usemap: {target!r}")
            elif target[1:] not in page.image_maps:
                errors.append(f"{label}: missing image map: {target}")
        for command, target in page.command_targets:
            if not target:
                errors.append(f"{label}: empty commandfor")
            elif target not in page.ids:
                errors.append(f"{label}: missing commandfor target: {target}")
            elif command in ("show-modal", "close", "request-close") and target not in page.dialog_ids:
                errors.append(f"{label}: {command} commandfor requires a dialog: {target}")
            elif command in ("show-popover", "hide-popover", "toggle-popover") and target in page.foreign_ids:
                errors.append(f"{label}: {command} commandfor requires an HTML element: {target}")
        for target in page.popover_targets:
            if not target:
                errors.append(f"{label}: empty popovertarget")
            elif target not in page.ids:
                errors.append(f"{label}: missing popovertarget target: {target}")
            elif target not in page.popover_ids:
                errors.append(f"{label}: popovertarget requires a popover element: {target}")
        for identifier in page.copy_targets:
            if not identifier:
                errors.append(f"{label}: empty copy target")
            elif identifier not in page.ids:
                errors.append(f"{label}: missing copy target: {identifier}")
            elif identifier in page.textless_ids:
                errors.append(f"{label}: copy target {identifier} cannot supply textContent: <{page.textless_ids[identifier]}>")
        text_urls = [match.group().rstrip(".,;)") for match in SITE_TEXT_URL.finditer(" ".join(page.text))]
        for reference, checks_svg_fragment, document_links in page.references + [(url, False, True) for url in text_urls]:
            check_reference(path, label, reference, checks_svg_fragment, document_links=document_links,
                            stylesheet=reference in page.stylesheets,
                            obsolete_hint="; use rea.tools")
        for reference, checks_fragment in page.presentation_targets:
            check_reference(path, label, reference, checks_fragment, document_links=False,
                            stylesheet=reference in page.stylesheets)
        check_local_references(path, label, page.style_references)

    for path in sorted(site.rglob("*.[cC][sS][sS]")):
        label = path.relative_to(site).as_posix()
        source = read_utf8(path, label, errors)
        if source is not None:
            for reference, checks_fragment, imported in css_targets(source):
                check_reference(path, label, reference, checks_fragment, document_links=False,
                                stylesheet=imported, in_stylesheet=True)

    svg_ids = {}
    for path in sorted(site.rglob("*.[sS][vV][gG]")):
        label = path.relative_to(site).as_posix()
        try:
            document = ET.parse(path)
            if document.getroot().tag != "{http://www.w3.org/2000/svg}svg":
                errors.append(f"{label}: expected an svg root in the SVG namespace")
                continue
        except (OSError, ET.ParseError, LookupError, ValueError) as error:
            errors.append(f"{label}: invalid SVG XML: {error}")
            continue
        root_element = document.getroot()
        identifiers = set()
        for element in root_element.iter():
            identifier = element.get("id")
            if identifier is None:
                continue
            if not HTML_IDREF_TOKENS.fullmatch(identifier):
                errors.append(f"{label}: invalid SVG ID {identifier!r}")
            if identifier in identifiers:
                errors.append(f"{label}: duplicate SVG ID {identifier!r}")
            identifiers.add(identifier)
        svg_ids[path] = identifiers
        for reference, checks_svg_fragment, asset in svg_reference_attributes(root_element):
            check_reference(path, label, reference, checks_svg_fragment, document_links=not asset)
        for reference, checks_fragment, imported in svg_css_targets(root_element):
            check_reference(path, label, reference, checks_fragment, document_links=False, stylesheet=imported)

    for path in (*pages, *svg_ids):
        pending = sorted(stylesheet_links.get(path, ()), reverse=True)
        seen = set()
        while pending:
            sheet = pending.pop()
            if sheet in seen:
                continue
            seen.add(sheet)
            pending.extend(sorted(stylesheet_links.get(sheet, ()), reverse=True))
            label = f"{path.relative_to(site)} (stylesheet {sheet.relative_to(site)})"
            for reference, fragment in sorted(stylesheet_fragments.get(sheet, ())):
                check_svg_fragment(path, label, reference, fragment)
    for label, reference, target, fragment in sprite_links:
        if target in svg_ids and fragment not in svg_ids[target]:
            errors.append(f"{label}: missing SVG fragment: {reference}")
    indexable, metadata_errors = check_search_metadata(
        site, pages, unreadable, resolve_target=resolve_target, edition_codes=edition_codes, rtl_codes=rtl_codes,
    )
    errors.extend(metadata_errors)
    return len(pages), references, indexable, errors


class WorkflowLoader(yaml.SafeLoader):
    yaml_implicit_resolvers = {
        initial: [rule for rule in rules if rule[0] != "tag:yaml.org,2002:bool"]
        for initial, rules in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }

    def compose_mapping_node(self, anchor):
        node = super().compose_mapping_node(anchor)
        seen = set()
        for key, _ in node.value:
            if key.tag == "tag:yaml.org,2002:str":
                if key.value in seen:
                    raise ValueError(f"Duplicate workflow key {key.value!r} at line {key.start_mark.line + 1}")
                seen.add(key.value)
        return node


def check_publisher(root):
    """Detect a second Pages action that could replace the website."""
    expected = root / ".github/workflows/website-pages.yml"
    workflows = root / ".github/workflows"
    errors = []
    publishers = []
    try:
        paths = sorted(workflows.iterdir())
    except OSError as error:
        return [f"Cannot scan {workflows.relative_to(root)} for Pages publishers: {error}"]
    for path in paths:
        if path.suffix not in (".yml", ".yaml"):
            continue
        try:
            workflow = yaml.load(path.read_text(encoding="utf-8"), Loader=WorkflowLoader)
        except (OSError, ValueError, OverflowError, RecursionError, yaml.YAMLError) as error:
            errors.append(f"Cannot check publisher in {path.relative_to(root)}: {error}")
            continue
        jobs = workflow.get("jobs") if isinstance(workflow, dict) else None
        if not isinstance(jobs, dict):
            continue
        deployments = sum(
            isinstance(step, dict) and str(step.get("uses", "")).strip().lower().startswith("actions/deploy-pages@")
            for job in jobs.values() if isinstance(job, dict) and isinstance(job.get("steps"), list)
            for step in job["steps"]
        )
        if deployments > 1:
            errors.append(f"{path.relative_to(root)}: found {deployments} deployment steps for Pages")
        if deployments:
            publishers.append(path)
    if publishers != [expected] and (publishers or not errors):
        actual = ", ".join(str(path.relative_to(root)) for path in publishers) or "none"
        errors.append(f"Pages must have one publisher, website-pages.yml; found: {actual}")
    return errors


def check_example_archive(site):
    """Verify the downloadable ZIP contains the current six source files."""
    from stat import FILE_ATTRIBUTE_DIRECTORY

    def is_regular_file(path):
        try:
            return S_ISREG(path.stat().st_mode)
        except (FileNotFoundError, NotADirectoryError):
            return False

    source = site / "examples/notes-electron"
    expected = {
        f"notes-example/{name}": source / name
        for name in (
            "package.json",
            "main.js",
            "preload.js",
            "renderer.js",
            "csv.js",
            "index.html",
        )
    }
    path = site / "examples/notes-example.zip"
    try:
        if not is_regular_file(path):
            return ["Notes example ZIP is missing; run python3 scripts/prepare-website.py."]
        with ZipFile(path) as archive:
            if sorted(archive.namelist()) != sorted(expected):
                return [
                    "Notes example ZIP must contain exactly the six files in notes-example/."
                ]
            errors = []
            for name, original in expected.items():
                try:
                    member = archive.getinfo(name)
                    if (member.external_attr & FILE_ATTRIBUTE_DIRECTORY
                            or (member.create_system == 3 and not S_ISREG(member.external_attr >> 16))):
                        errors.append(f"Notes example ZIP needs a regular file: {name}")
                    archived = archive.read(name)
                except (DeflateError, LZMAError, EOFError, OSError, UnicodeDecodeError) as error:
                    archived = None
                    errors.append(f"Notes example ZIP cannot be read: {name}: {error}")
                except (BadZipFile, RuntimeError) as error:
                    archived = None
                    errors.append(f"Notes example ZIP cannot be read: {error}")
                try:
                    if not is_regular_file(original):
                        errors.append(f"Notes example ZIP has missing source: {name}")
                        continue
                    current = original.read_bytes()
                except OSError as error:
                    errors.append(f"Notes example ZIP cannot read source: {name}: {error}")
                else:
                    if archived is not None and archived != current:
                        errors.append(f"Notes example ZIP has stale source: {name}")
            return errors
    except (BadZipFile, RuntimeError, OSError, UnicodeDecodeError) as error:
        return [f"Notes example ZIP cannot be read: {error}"]


def main():
    """Run the same checks locally, on website PRs and before publishing."""
    root = Path(__file__).resolve().parent.parent
    editions = languages(root)[1:]
    pages, references, indexable, errors = check_site(
        root / "website/_site",
        edition_codes={language["code"] for language in editions},
        rtl_codes={language["code"] for language in editions if language["dir"] == "rtl"},
    )
    errors.extend(check_example_archive(root / "website/_site"))
    errors.extend(check_publisher(root))
    errors.extend(check_repository_links(root))
    try:
        sync_pages(root, check=True)
        check_contributor_grid(root / "website/_site/contributors")
    except (OSError, ValueError, KeyError) as error:
        errors.append(str(error))
    if errors:
        print("Website checks failed:\n" + "\n".join(errors), file=sys.stderr)
        return 1
    print(
        f"Verified {pages} HTML pages, {references} local references, SVG XML and the example ZIP."
    )
    print(
        f"Verified search/sharing metadata, robots.txt and the sitemap for {indexable} indexable pages."
    )
    print("website-pages.yml is the sole GitHub Pages publisher.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
