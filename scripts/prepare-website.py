"""Prepare downloads, the sitemap and the sharing image for the static website."""

from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path
import json
import re
import sys
from urllib.parse import urljoin
import xml.etree.ElementTree as ET
from zipfile import ZipFile

from website import (
    HeadTitleParser, REDIRECT_ROUTES, SOCIAL_FIGURES, SITE_ORIGIN,
    head_meta_keys, indexable_pages, page_url, write_download_member,
)
from website_agents import prepare_discovery, prepare_markdown


EXAMPLE_FILES = (
    "package.json",
    "main.js",
    "preload.js",
    "renderer.js",
    "csv.js",
    "index.html",
)


def prepare_sitemap(site):
    """Discover HTML routes automatically, excluding pages marked noindex."""
    namespace = "http://www.sitemaps.org/schemas/sitemap/0.9"
    ET.register_namespace("", namespace)
    sitemap = ET.Element(f"{{{namespace}}}urlset")
    for path, _, _ in indexable_pages(site):
        entry = ET.SubElement(sitemap, f"{{{namespace}}}url")
        ET.SubElement(
            entry, f"{{{namespace}}}loc"
        ).text = page_url(site, path)
    ET.indent(sitemap, space="  ")
    ET.ElementTree(sitemap).write(
        site / "sitemap.xml", encoding="utf-8", xml_declaration=True
    )
    print(f"Prepared sitemap.xml ({len(sitemap)} indexable pages).")


def prepare_images(site):
    """Render social previews and the conventional browser icon from their sources."""
    try:
        import cairosvg
    except (ImportError, OSError) as error:
        sys.exit(
            f"Cannot prepare sharing image: {error}. Install website/requirements.txt and native Cairo; see website/README.md."
        )
    from PIL import Image, ImageOps
    root = Path(__file__).resolve().parent.parent
    artwork = root / "website/artwork"

    def render(source, width):
        png = cairosvg.svg2png(url=str(source), output_width=width)
        with Image.open(BytesIO(png)) as image:
            return image.convert("RGBA")

    favicon = render(site / "assets/favicon.svg", 192)
    favicon.save(site / "favicon.ico", sizes=[(n, n) for n in (16, 32, 48, 64, 192)])

    with Image.open(artwork / "rea-social-preview.png") as original:
        default = ImageOps.fit(original.convert("RGB"), (1200, 630), method=Image.Resampling.LANCZOS)
        default.save(site / "assets/rea-social-card.png", optimize=True)

    directory = site / "assets/share"
    directory.mkdir(exist_ok=True)
    for source in sorted(set(SOCIAL_FIGURES.values())):
        figure = ImageOps.contain(render(root / source, 1200), (1200, 630))
        card = Image.new("RGB", (1200, 630), "white")
        card.paste(figure, ((1200 - figure.width) // 2, (630 - figure.height) // 2), figure)
        card.save(directory / (Path(source).stem + ".png"), optimize=True)


def prepare_notes_example(site):
    """Create a ZIP with public source only and reproducible metadata."""
    source = site / "examples/notes-electron"
    contents = BytesIO()
    with ZipFile(contents, "w") as archive:
        for name in EXAMPLE_FILES:
            write_download_member(archive, f"notes-example/{name}", (source / name).read_bytes(), compresslevel=9)
    destination = site / "examples/notes-example.zip"
    destination.write_bytes(contents.getvalue())
    print(f"Prepared examples/notes-example.zip ({len(EXAMPLE_FILES)} files).")


def site_identity(description):
    """Name the site and the product for search engines on the English homepage only."""
    root = f"{SITE_ORIGIN}/"
    return [
        {
            "@type": "WebSite", "url": root,
            "name": "REA", "alternateName": ["Reverse Engineer Anything", "rea.tools"],
        },
        {
            "@type": "SoftwareApplication", "url": root,
            "name": "REA", "alternateName": "Reverse Engineer Anything",
            "description": description,
            "applicationCategory": "DeveloperApplication",
            "operatingSystem": "macOS, Linux, Windows",
            "license": "https://opensource.org/license/mit",
            "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
            "sameAs": [
                "https://github.com/morluto/rea",
                "https://www.npmjs.com/package/rea-agents",
                "https://x.com/reatools",
            ],
        },
    ]


TEMPLATE_START = re.compile(r"<template(?=[\s/>])", re.IGNORECASE)


class SelfClosingTemplateScanner(HeadTitleParser):
    def __init__(self):
        super().__init__()
        self.positions = []

    def handle_startendtag(self, tag, attrs):
        context = self._templates[-1] if self._templates else self._elements
        if tag == "template" and context.namespace_for(tag, attrs) == "html":
            line, column = self.getpos()
            self.positions.append((line, column + self.get_starttag_text().rindex("/")))
        super().handle_startendtag(tag, attrs)


def expand_self_closing_templates(source):
    """Ignore the self-closing flag on HTML template start tags."""
    if not TEMPLATE_START.search(source):
        return source
    scanner = SelfClosingTemplateScanner()
    scanner.feed(source)
    scanner.close()
    if not scanner.positions:
        return source
    line_offsets = [0, *(match.end() for match in re.finditer("\n", source))]
    parts = []
    start = 0
    for line, column in scanner.positions:
        slash = line_offsets[line - 1] + column
        parts.append(source[start:slash])
        start = slash + 1
    parts.append(source[start:])
    return "".join(parts)


def breadcrumb_list(source, url):
    """Describe the page's visible breadcrumb trail, in its own language, for search results."""
    from bs4 import BeautifulSoup, Comment, SoupStrainer
    source = expand_self_closing_templates(source)
    def inactive(name, attrs):
        return name in ("template", "script", "style") or (
            attrs is not None and (
                "hidden" in attrs or (attrs.get("aria-hidden") or "").lower() == "true"
            )
        )

    class BreadcrumbRoots(SoupStrainer):
        def allow_tag_creation(self, nsprefix, name, attrs):
            return inactive(name, attrs) or super().allow_tag_creation(nsprefix, name, attrs)

    candidates = BreadcrumbRoots("p", class_=lambda value: value is not None and "breadcrumb" in str(value).split())
    trails = BeautifulSoup(source, "html.parser", parse_only=candidates)
    trail = next((node for node in trails.find_all("p", class_="breadcrumb", recursive=False)
                  if not inactive(node.name, node.attrs)), None)
    if trail is None:
        return None
    for hidden in trail.find_all(lambda node: inactive(node.name, node.attrs)):
        if hidden.parent is not None:
            hidden.decompose()
    for line_break in trail.find_all("br"):
        line_break.replace_with(" ")
    links = [
        (link, name) for link in trail.find_all("a", href=True)
        if (name := " ".join(link.get_text().split()))
    ]
    if not links:
        return None
    following = "".join(
        node.get_text() if hasattr(node, "get_text") else str(node) for node in links[-1][0].next_siblings
        if not isinstance(node, Comment)
    )
    current = " ".join(following.split()).lstrip("/ ").strip()
    if not current:
        return None
    items = [{"name": name, "item": urljoin(url, link["href"])} for link, name in links]
    items.append({"name": current})
    return {
        "@type": "BreadcrumbList",
        "itemListElement": [{"@type": "ListItem", "position": n, **item} for n, item in enumerate(items, 1)],
    }


class SharingHeadParser(HeadTitleParser):
    """Collect the active metadata used by search images and redirect pages."""

    def __init__(self, source):
        super().__init__()
        self.lang = None
        self.meta_tags = []
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        if (
            tag == "html" and self.lang is None and self.head_end_position is None
            and not self.body_started and not self.template_depth
        ):
            self.lang = dict(attrs).get("lang") or ""
        super().handle_starttag(tag, attrs)

    def handle_head_tag(self, tag, attrs):
        if tag == "meta":
            attributes = {name: value or "" for name, value in attrs}
            name, property_key = head_meta_keys(attributes)
            if property_key.startswith("og:") or name.startswith("twitter:"):
                self.meta_tags.append((property_key, attributes))


def prepare_search_images(site):
    for path in site.rglob("*.html"):
        source = path.read_text(encoding="utf-8")
        head = SharingHeadParser(source)
        end = head.head_end_offset(source)
        if end is None:
            continue
        fields = {key: attrs["content"] for key, attrs in head.meta_tags if "content" in attrs}
        if "og:image" not in fields:
            continue
        missing = [
            key for key in ("og:image", "og:url", "og:title", "og:type")
            if not fields.get(key, "").strip()
        ]
        lang = head.lang
        if not lang or not lang.strip():
            missing.append("<html lang>")
        needs_description = fields.get("og:type") == "article" or fields.get("og:url") == f"{SITE_ORIGIN}/"
        if needs_description and not fields.get("og:description", "").strip():
            missing.append("og:description")
        if missing:
            label = path.relative_to(site).as_posix()
            raise ValueError(f"{label}: incomplete sharing metadata: {', '.join(missing)}")
        url = fields["og:url"]
        data = {
            "@type": "WebPage", "url": url,
            "name": fields["og:title"], "inLanguage": lang,
            "primaryImageOfPage": fields["og:image"],
        }
        breadcrumb = breadcrumb_list(source, url)
        if breadcrumb:
            data["breadcrumb"] = breadcrumb
        if fields["og:type"] == "article":
            data["mainEntity"] = {
                "@type": "BlogPosting", "headline": fields["og:title"],
                "description": fields["og:description"], "image": fields["og:image"],
                "mainEntityOfPage": url,
            }
        if url == f"{SITE_ORIGIN}/":
            data = {"@graph": [data, *site_identity(fields["og:description"])]}
        data = {"@context": "https://schema.org", **data}
        payload = json.dumps(data, ensure_ascii=False).replace("<", "\\u003c")
        markup = f'<script type="application/ld+json">{payload}</script>\n  '
        path.write_text(source[:end] + markup + source[end:], encoding="utf-8")


def prepare_redirects(site):
    """Publish permanent Cloudflare redirects and equivalent static Pages links."""
    from bs4 import BeautifulSoup

    redirects = site / "_redirects"
    if redirects.exists() or redirects.is_symlink():
        raise FileExistsError(f"Cannot overwrite authored redirect rules: {redirects}")
    rules = []
    pages = {}
    serializer = BeautifulSoup("", "html.parser")
    for alias, (target, title) in REDIRECT_ROUTES.items():
        rules.extend(f"/{alias}{suffix} /{target}/ 301" for suffix in ("", "/"))
        directory = site / alias
        if directory.exists() or directory.is_symlink():
            raise FileExistsError(f"Cannot replace existing redirect directory: {directory}")
        destination = SharingHeadParser((site / target / "index.html").read_text(encoding="utf-8"))
        sharing = "\n".join(str(serializer.new_tag("meta", attrs=attrs)) for _, attrs in destination.meta_tags)
        pages[directory] = (
            f'<!doctype html><html lang="en"><head><meta charset="utf-8">\n'
            f'<title>{title}</title><meta name="robots" content="noindex">\n'
            f'<link rel="canonical" href="{SITE_ORIGIN}/{target}/">\n'
            f'{sharing}\n<meta http-equiv="refresh" content="0; url=../{target}/"></head>\n'
            f'<body><h1><a href="../{target}/">{title}</a></h1></body></html>\n'
        )
    for directory, markup in pages.items():
        directory.mkdir()
        (directory / "index.html").write_text(markup, encoding="utf-8")
    redirects.write_text("\n".join(rules) + "\n", encoding="utf-8")


def prepare_assets(site):
    """Finish the shared publish artifact before it replaces the current preview."""
    from rcssmin import cssmin
    stylesheet = site / "assets/styles.css"
    stylesheet.write_text(cssmin(stylesheet.read_text(encoding="utf-8")), encoding="utf-8")
    prepare_search_images(site)
    prepare_redirects(site)
    prepare_images(site)
    prepare_sitemap(site)
    prepare_notes_example(site)
    prepare_discovery(Path(__file__).resolve().parent.parent, site)
    prepare_markdown(site)


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    from website_i18n import build_translations
    build_translations(root, root / "website/_site", finalize=prepare_assets)
