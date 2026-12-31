"""Prepare downloads, the sitemap and the sharing image for the static website."""

from io import BytesIO
from pathlib import Path
import json
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urljoin
import xml.etree.ElementTree as ET
from zipfile import ZipFile

from website import (
    HeadOnlyMetadata, REDIRECT_ROUTES, REDIRECT_RULES_PATH, SOCIAL_FIGURES, SITE_ORIGIN,
    head_meta_keys, html_documents, indexable_pages, page_url, write_download_member,
)
from website_agents import NOTES_DOWNLOAD_PATH, SITEMAP_PATH, generated_asset_paths, prepare_discovery, prepare_markdown
from website_references import URL_EDGE_SPACE, preserve_empty_delimiters


EXAMPLE_FILES = (
    "package.json",
    "main.js",
    "preload.js",
    "renderer.js",
    "csv.js",
    "index.html",
)


def prepare_sitemap(site, paths=None):
    """Discover HTML routes automatically, excluding pages marked noindex."""
    namespace = "http://www.sitemaps.org/schemas/sitemap/0.9"
    ET.register_namespace("", namespace)
    sitemap = ET.Element(f"{{{namespace}}}urlset")
    if paths is None:
        paths = (path for path, _, _ in indexable_pages(site))
    for path in paths:
        entry = ET.SubElement(sitemap, f"{{{namespace}}}url")
        ET.SubElement(
            entry, f"{{{namespace}}}loc"
        ).text = page_url(site, path)
    ET.indent(sitemap, space="  ")
    ET.ElementTree(sitemap).write(
        site / SITEMAP_PATH, encoding="utf-8", xml_declaration=True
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
    destination = site / NOTES_DOWNLOAD_PATH
    with TemporaryDirectory(dir=destination.parent) as directory:
        staged = Path(directory) / destination.name
        staged.write_bytes(contents.getvalue())
        staged.replace(destination)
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


def breadcrumb_list(source, url):
    """Describe the page's visible breadcrumb trail, in its own language, for search results."""
    from bs4 import BeautifulSoup, Comment

    def inactive(node):
        if (
            node.name in ("template", "script", "style")
            or (node.name == "dialog" and not node.has_attr("open"))
            or node.has_attr("hidden")
            or (node.get("aria-hidden") or "").lower() == "true"
        ):
            return True
        for parent in node.parents:
            if parent.name != "details" or parent.has_attr("open"):
                continue
            summary = parent.find("summary", recursive=False)
            if summary is None or (node is not summary and summary not in node.parents):
                return True
        return False

    document = BeautifulSoup(source, "html5lib")
    trail = next(
        (
            node for node in document.find_all("p", class_="breadcrumb")
            if not inactive(node) and not any(inactive(parent) for parent in node.parents)
        ),
        None,
    )
    if trail is None:
        return None
    for hidden in trail.find_all(inactive):
        if hidden.parent is not None:
            hidden.decompose()
    for image in trail.find_all("img", alt=True):
        image.replace_with(image["alt"])
    for line_break in trail.find_all("br"):
        line_break.replace_with(" ")
    links = [
        (link, name) for link in trail.find_all("a", href=True)
        if (name := " ".join(link.get_text().split()) or " ".join(link.get("aria-label", "").split()))
    ]
    if not links:
        return None
    parts = []
    cursor = links[-1][0]
    while cursor is not trail:
        parts.extend(
            node.get_text() if hasattr(node, "get_text") else str(node)
            for node in cursor.next_siblings if not isinstance(node, Comment)
        )
        cursor = cursor.parent
    following = "".join(parts)
    current = " ".join(following.split()).lstrip("/ ").strip()
    if not current and len(links) > 1 and (links[-1][0].get("aria-current") or "").lower() == "page":
        _, current = links.pop()
    if not current:
        return None
    items = []
    for link, name in links:
        reference = link["href"].strip(URL_EDGE_SPACE)
        destination = urljoin(url, reference).replace(" ", "%20")
        items.append({"name": name, "item": preserve_empty_delimiters(reference, destination)})
    items.append({"name": current})
    return {
        "@type": "BreadcrumbList",
        "itemListElement": [{"@type": "ListItem", "position": n, **item} for n, item in enumerate(items, 1)],
    }


class SharingHeadParser(HeadOnlyMetadata):
    """Collect the active metadata used by search images and redirect pages."""

    def __init__(self, source):
        self.lang = None
        self.meta_tags = []
        super().__init__(source, finalize=False)

    def handle_element_start(self, tag, attrs):
        if (
            tag == "html" and self.lang is None and self.head_end_position is None
            and not self.body_started and not self.template_depth
        ):
            self.lang = dict(attrs).get("lang") or ""
        super().handle_element_start(tag, attrs)

    def handle_head_tag(self, tag, attrs):
        super().handle_head_tag(tag, attrs)
        if tag == "meta":
            attributes = {name: value or "" for name, value in attrs}
            name, property_key = head_meta_keys(attributes)
            if property_key.startswith("og:") or name.startswith("twitter:"):
                self.meta_tags.append((property_key, attributes))


def prepare_search_images(site):
    from website_i18n import publish_files

    pending = {}
    for path in html_documents(site):
        source = path.read_text(encoding="utf-8")
        head = SharingHeadParser(source)
        end = head.head_end_offset(source)
        if end is None:
            continue
        if "og:image" not in head.properties:
            continue
        fields = {}
        for key in ("og:image", "og:url", "og:title", "og:type", "og:description"):
            values = head.properties.get(key, ())
            if len(values) > 1:
                raise ValueError(f"{path.relative_to(site).as_posix()}: duplicate sharing metadata: {key}")
            if values:
                fields[key] = values[0]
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
        pending[path] = (source[:end] + markup + source[end:]).encode("utf-8")
    publish_files(site, pending, label="Search metadata", prefix=".search-")


def prepare_redirects(site):
    """Publish permanent Cloudflare redirects and equivalent static Pages links."""
    from bs4 import BeautifulSoup

    redirects = site / REDIRECT_RULES_PATH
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
        if destination.noindex:
            raise ValueError(f"Cannot publish permanent redirect /{alias}/ to noindex destination /{target}/")
        sharing = "\n".join(str(serializer.new_tag("meta", attrs=attrs)) for _, attrs in destination.meta_tags)
        pages[directory] = (
            f'<!doctype html><html lang="en"><head><meta charset="utf-8">\n'
            f'<title>{title}</title><meta name="robots" content="noindex">\n'
            f'<link rel="canonical" href="{SITE_ORIGIN}/{target}/">\n'
            f'{sharing}\n<meta http-equiv="refresh" content="0; url=../{target}/"></head>\n'
            f'<body><h1><a href="../{target}/">{title}</a></h1></body></html>\n'
        )
    from website_i18n import publish_files

    pending = {directory / "index.html": markup.encode("utf-8") for directory, markup in pages.items()}
    pending[redirects] = ("\n".join(rules) + "\n").encode("utf-8")
    try:
        publish_files(site, pending, label="Redirect", prefix=".redirect-")
    except BaseException as error:
        for directory in pages:
            try:
                directory.rmdir()
            except FileNotFoundError:
                pass
            except OSError as cleanup:
                error.add_note(f"Redirect directory retained at {directory}: {cleanup}")
        raise


def prepare_assets(site):
    """Finish the shared publish artifact before it replaces the current preview."""
    from rcssmin import cssmin
    for name in generated_asset_paths():
        target = site / name
        if target.exists() or target.is_symlink():
            raise FileExistsError(f"Generated output would overwrite {name}")
    stylesheet = site / "assets/styles.css"
    stylesheet.write_text(cssmin(stylesheet.read_text(encoding="utf-8")), encoding="utf-8")
    prepare_search_images(site)
    prepare_redirects(site)
    prepare_images(site)
    prepare_notes_example(site)
    prepare_discovery(Path(__file__).resolve().parent.parent, site)
    indexable_paths = prepare_markdown(site)
    prepare_sitemap(site, indexable_paths)


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    from website_i18n import build_translations
    build_translations(root, root / "website/_site", finalize=prepare_assets)
