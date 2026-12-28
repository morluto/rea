"""Build public agent discovery and Markdown from their maintained sources."""

from copy import copy
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import quote, urljoin, urlsplit
from zipfile import ZipFile

from bs4 import BeautifulSoup, Comment
from markdownify import MarkdownConverter
import yaml

from website import (
    NOTES_FIXTURES, SITE_ORIGIN, SOCIAL_FIGURES, available_markdown_sidecar, guide_edition, indexable_pages,
    page_route, page_url, social_image_path, write_download_member,
)
from website_references import HTML_IDREF_TOKENS, URL_EDGE_SPACE, preserve_empty_delimiters, valid_html_id


PUBLIC_SKILL_NAME = "reverse-engineer-anything"
DISCOVERY_DIRECTORY = ".well-known/agent-skills"
SKILL_ARCHIVE_PATH = f"{DISCOVERY_DIRECTORY}/{PUBLIC_SKILL_NAME}.zip"
SKILL_INDEX_PATH = f"{DISCOVERY_DIRECTORY}/index.json"
AI_CATALOG_PATH = ".well-known/ai-catalog.json"
ARD_PATH = ".well-known/ard.json"
DISCOVERY_PATHS = (SKILL_ARCHIVE_PATH, SKILL_INDEX_PATH, AI_CATALOG_PATH, ARD_PATH)


SITEMAP_PATH = "sitemap.xml"
GUIDE_INDEX_PATH = "guide-search.json"
NOTES_DOWNLOAD_PATH = "examples/notes-example.zip"


def generated_asset_paths():
    images = {social_image_path(route) for route in SOCIAL_FIGURES}
    images.update(("favicon.ico", "assets/rea-social-card.png"))
    return (SITEMAP_PATH, NOTES_DOWNLOAD_PATH, *DISCOVERY_PATHS, *sorted(images))


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def escape_entity_prefixes(text):
    return re.sub(r"&(?=(?:[a-zA-Z][a-zA-Z0-9]*|#[0-9]+|#[xX][0-9a-fA-F]+);)", "&amp;", text)


def resource_label(text):
    return re.sub(r"[ \t\r\n\f]+", " ", text)


def escape_markdown_label(text):
    return re.sub(r"([\\\[\]])", r"\\\1", text)


def escape_separator_lines(text):
    return re.sub(r"^([ \t]*)(?=(?:=+|--|-(?:[ \t]*-){2,})[ \t]*$)", r"\1\\", text, flags=re.MULTILINE)


class ReadingMarkdown(MarkdownConverter):
    class Options(MarkdownConverter.Options):
        autolinks = False

    def escape(self, text, parent_tags):
        if text and ("\\" in text or "[" in text or "]" in text):
            text = escape_markdown_label(text)
        text = super().escape(text, parent_tags)
        text = escape_entity_prefixes(text)
        text = re.sub(r"^([ \t]*)>", r"\1&gt;", text, flags=re.MULTILINE)
        text = re.sub(r"^([ \t]*)(?=#{1,6}(?:[ \t]|$))", r"\1\\", text, flags=re.MULTILINE)
        text = text.replace("`", r"\`")
        text = re.sub(r"^([ \t]*)(?=~{3,})", r"\1\\", text, flags=re.MULTILINE)
        if parent_tags.isdisjoint(("h1", "h2", "h3", "h4", "h5", "h6")):
            text = re.sub(r"^([ \t]*)([0-9]{1,9}[.)]|[+-])(?=[ \t]|$)",
                          lambda m: m[1] + m[2][:-1] + "\\" + m[2][-1], text, flags=re.MULTILINE)
            if "p" not in parent_tags:
                text = escape_separator_lines(text)
        if text.endswith("!"):
            text = text[:-1] + r"\!"
        return text.replace("<", "&lt;")

    def convert_soup(self, main):
        inline_code = ("code", "kbd", "samp")
        if main.find(inline_code, hidden=True) is not None:
            main = copy(main)
        for code in main.find_all(inline_code):
            if code.parent is None or code.find_parent("pre") is not None:
                continue
            while (sibling := code.next_sibling) is not None:
                if isinstance(sibling, Comment) or sibling.name == "wbr":
                    sibling.extract()
                elif sibling.name in inline_code:
                    code.extend(list(sibling.extract().contents))
                else:
                    break
        return super().convert_soup(main)

    def convert_img(self, el, text, parent_tags):
        if not parent_tags.isdisjoint(("th", "td")) or ("a" in parent_tags and el.get("alt")):
            parent_tags = parent_tags - {"_inline"}
        return super().convert_img(el, text, parent_tags)

    def convert_p(self, el, text, parent_tags):
        if "_inline" not in parent_tags:
            text = escape_separator_lines(text)
        return super().convert_p(el, text, parent_tags)

    def convert_hN(self, n, el, text, parent_tags):
        if "_inline" not in parent_tags:
            text = re.sub(r"(?<!\S)(#+)\s*$", r"\\\1", text)
            if self.options["heading_style"].lower() == "atx" and el.find(("code", "kbd", "samp")) is not None:
                line = re.sub(r"\r\n?|\n", " ", text.strip())
                return f"\n\n{'#' * max(1, min(6, n))} {line}\n\n"
        return super().convert_hN(n, el, text, parent_tags)

    def convert_a(self, el, text, parent_tags):
        if not text.strip() and el.get("href") and (label := (el.get("aria-label") or "").strip()):
            text = self.escape(resource_label(label), parent_tags)
        return super().convert_a(el, text, parent_tags)

    def convert_th(self, el, text, parent_tags):
        return super().convert_th(el, text.replace("|", r"\|"), parent_tags)

    def convert_td(self, el, text, parent_tags):
        return super().convert_td(el, text.replace("|", r"\|"), parent_tags)

    def process_text(self, el, parent_tags=None):
        if parent_tags and "pre" not in parent_tags and not parent_tags.isdisjoint(("code", "kbd", "samp")):
            return str(el)
        return super().process_text(el, parent_tags)

    def convert_code(self, el, text, parent_tags):
        if "_noformat" in parent_tags:
            return text
        # Fold code span line endings before Markdown can parse them as block boundaries.
        text = re.sub(r"\r\n?|\n", " ", text)
        if text == text.strip():
            return super().convert_code(el, text, parent_tags)
        longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
        delimiter = "`" * (longest + 1)
        padding = " " if text.strip(" ") else ""
        return f"{delimiter}{padding}{text}{padding}{delimiter}"

    convert_kbd = convert_samp = convert_code

    def convert_br(self, el, text, parent_tags):
        if "pre" in parent_tags:
            return "\n"
        return super().convert_br(el, text, parent_tags)

    def convert_pre(self, el, text, parent_tags):
        longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
        fence = "`" * max(3, longest + 1)
        code = text.removesuffix("\n")
        return f"\n\n{fence}\n{code}\n{fence}\n\n"


def remove_hidden_descendants(node):
    for hidden in node.select("[hidden]"):
        if hidden.parent is not None:
            hidden.decompose()


def section_payload(main, canonical):
    """Reuse the reading page's cleaned markup and absolute resource URLs."""
    converter = ReadingMarkdown(heading_style="ATX", bullets="-")
    sections = {}
    remove_hidden_descendants(main)
    for section in main.select("section.article-section[id]"):
        if not section.find("h2", recursive=False):
            continue
        if not valid_html_id(section["id"]):
            raise ValueError(f"Invalid copyable section ID {section['id']!r} on {canonical}")
        if section["id"] in sections:
            raise ValueError(f"Duplicate copyable section ID {section['id']!r} on {canonical}")
        source = canonical + "#" + quote(section["id"], safe="")
        sections[section["id"]] = converter.convert_soup(section).strip() + "\n\n" + source
    if not sections:
        return ""
    payload = json.dumps(sections, ensure_ascii=False).replace("<", "\\u003c").replace("/", "\\/")
    return f'<script type="application/json" id="section-markdown">{payload}</script>\n'


def prepare_discovery(root, site):
    """Publish the complete skill, including its relative reference documents."""
    source = root / ".agents/skills" / PUBLIC_SKILL_NAME
    manifest = source / "SKILL.md"
    skill = manifest.read_bytes()
    reader = Path(__file__).with_name("read-authored-skill-manifest.mjs")
    result = subprocess.run(["node", str(reader)], input=skill, capture_output=True)
    if result.returncode != 0:
        raise ValueError(result.stderr.decode("utf-8").strip())
    metadata = json.loads(result.stdout)
    name, description = metadata["name"], metadata["description"]
    if name != source.name:
        raise ValueError(f"Public skill name {name!r} must match its folder {source.name!r}")
    artifact = site / SKILL_ARCHIVE_PATH
    contents = BytesIO()
    with ZipFile(contents, "w") as archive:
        for path in [manifest, *sorted(source.glob("references/**/*.md"))]:
            relative = path.relative_to(source)
            write_download_member(archive, f"{name}/{relative.as_posix()}", skill if path == manifest else path.read_bytes())
    from website_i18n import publish_files
    payload = contents.getvalue()
    pending = {artifact: payload}
    artifact_url = f"{SITE_ORIGIN}/{SKILL_ARCHIVE_PATH}"
    pending[site / SKILL_INDEX_PATH] = json_bytes({
        "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        "skills": [{
            "name": name, "type": "archive", "description": description,
            "url": artifact_url,
            "digest": "sha256:" + hashlib.sha256(payload).hexdigest(),
        }],
    })
    entry = {
        "identifier": f"urn:air:rea.tools:skill:{name}",
        "displayName": "REA reverse engineering skill",
        "description": description,
        "type": "application/zip",
        "url": artifact_url,
    }
    pending[site / AI_CATALOG_PATH] = json_bytes({
        "specVersion": "1.0",
        "host": {"displayName": "REA", "documentationUrl": f"{SITE_ORIGIN}/get-started/"},
        "entries": [entry],
    })
    pending[site / ARD_PATH] = json_bytes({"entries": [{
        **entry,
        "representativeQueries": [
            "Explain how a feature works in a shipped executable using REA.",
            "Trace an Electron application's behavior back to its packaged JavaScript.",
            "Build an AgentEnv bundle from a web application capture.",
        ],
    }]})
    publish_files(site, pending, label="Discovery file", prefix=".discovery-")
    print("Prepared agent skill archive, discovery index, AI Catalog and ARD manifest.")


def label_text(node, *, visible_only=False):
    if node.name == "img":
        return node.get("alt", "")
    if node.select_one("br, [hidden], img[alt]"):
        node = copy(node)
        if visible_only:
            remove_hidden_descendants(node)
        for image in node.select("img[alt]"):
            image.replace_with(image["alt"])
        for line_break in node.find_all("br"):
            line_break.replace_with(" ")
    return " ".join(node.get_text().split())


def index_guide(site, edition, path, main, indexes):
    """Return the index URL relative to this guide, including on project Pages."""
    parts = path.parent.relative_to(edition).parts
    if not parts or parts[0] not in {"guides", "get-started", "first-investigation", "faq"}:
        return ""
    for title in main.select("h1:not([hidden], [hidden] *)"):
        if title_text := label_text(title, visible_only=True):
            break
    else:
        return ""
    target = edition / GUIDE_INDEX_PATH
    if edition not in indexes and (target.exists() or target.is_symlink()):
        raise ValueError(f"Generated guide index would overwrite {target.relative_to(site)}")
    route = page_route(edition, path)
    sections = {}
    owners = {}
    for heading in main.select("section[id] > h2:not([hidden], [hidden] *)"):
        identifier = heading.parent["id"]
        if not identifier or not (label := label_text(heading, visible_only=True)):
            continue
        if owners.setdefault(identifier, heading.parent) is not heading.parent:
            raise ValueError(f"Duplicate guide section ID {identifier!r} on {route}")
        sections.setdefault(identifier, [label, quote(identifier, safe="")])
    if parts in {("get-started",), ("faq",)}:
        for summary in main.select("details[id] > summary:not([hidden], [hidden] *)"):
            identifier = summary.parent["id"]
            if not identifier or not (label := label_text(summary, visible_only=True)):
                continue
            if owners.setdefault(identifier, summary.parent) is not summary.parent:
                raise ValueError(f"Duplicate guide section ID {identifier!r} on {route}")
            sections.setdefault(identifier, [label, quote(identifier, safe="")])
    indexes.setdefault(edition, []).append({
        "title": title_text, "path": route, "sections": list(sections.values()),
    })
    return "../" * len(parts) + GUIDE_INDEX_PATH


def prepare_markdown(site):
    """Convert rendered reading pages, keeping code and resolving resource URLs."""
    converter = ReadingMarkdown(heading_style="ATX", bullets="-")
    excluded_tags = {"script", "style", "nav", "button", "svg"}
    flow_classes = {"flow-label", "flow-node", "flow-note"}

    def excluded(tag):
        return (
            tag.name in excluded_tags
            or tag.has_attr("data-contributors-search")
            or tag.has_attr("data-contributors-empty")
            or "home-page-nav" in tag.get("class", ())
            or tag.get("aria-hidden", "").lower() == "true"
        )

    indexes = {}
    count = 0
    outputs = []
    sidecars = {}
    indexable_paths = []
    for path, source, metadata in indexable_pages(site):
        indexable_paths.append(path)
        if path.relative_to(site).as_posix() in NOTES_FIXTURES:
            continue
        soup = BeautifulSoup(
            source, "html.parser", on_duplicate_attribute="ignore",
            preserve_whitespace_tags={"pre", "textarea", "code", "kbd", "samp"},
        )
        has_payload_id = any(
            node.find_parent("template") is None for node in soup.find_all(id="section-markdown")
        )
        for template in soup.find_all("template"):
            if template.parent is not None:
                template.decompose()
        main = soup.select_one(
            'main:not([hidden], [hidden] *, [aria-hidden="true" i], [aria-hidden="true" i] *)'
        )
        if main is None:
            continue
        labelled_links = main.select("a[href][aria-labelledby]")
        if labelled_links:
            references = [
                (link, dict.fromkeys(HTML_IDREF_TOKENS.findall(link["aria-labelledby"]))) for link in labelled_links
            ]
            requested = {key for _, keys in references for key in keys}
            labels = {
                node["id"]: (node.get("aria-label") or "").strip() or label_text(node)
                for node in soup.select("[id]") if node["id"] in requested
            }
            for link, keys in references:
                names = (labels.get(key) for key in keys)
                if label := " ".join(filter(None, names)):
                    link["aria-label"] = label
        for link in main.select("a[href]"):
            if (link.get("aria-label") or "").strip():
                continue
            label = ""
            for icon in link.select('svg:not([hidden], [hidden] *, [aria-hidden="true" i], [aria-hidden="true" i] *)'):
                label = (icon.get("aria-label") or "").strip()
                if not label and (title := icon.select_one(':scope > title:not([hidden], [aria-hidden="true" i])')):
                    label = title.get_text(strip=True)
                if label:
                    break
            if label or link.get("title"):
                link["aria-label"] = label or link["title"]
        for node in main.find_all(excluded):
            if node.parent is not None:
                node.decompose()
        sidecar = available_markdown_sidecar(site, path)
        if sidecar in sidecars:
            raise ValueError(
                f"Generated Markdown collision at {sidecar.relative_to(site)}: "
                f"{sidecars[sidecar].relative_to(site)} and {path.relative_to(site)}"
            )
        sidecars[sidecar] = path
        edition = guide_edition(site, path, soup.html.get("lang") if soup.html else None)
        parts = path.relative_to(edition).parts
        index = index_guide(site, edition, path, main, indexes)
        canonical = page_url(site, path)
        for description in main.select(".reading-list li > span"):
            description.name = "div"
        for node in main.find_all(True):
            if node.name == "span" and not flow_classes.isdisjoint(node.get("class", ())):
                node.name = "div"
            elif node.name == "ol" and node.has_attr("start"):
                match = re.match(r"[ \t\n\r\f]*\+?([0-9]+)", node["start"])
                digits = (match[1].lstrip("0") or "0") if match else "1"
                node["start"] = digits if len(digits) <= 9 else "1"
            elif node.name in ("th", "td") and node.has_attr("colspan"):
                match = re.match(r"[ \t\n\r\f]*\+?([0-9]+)", node["colspan"])
                digits = match[1].lstrip("0") if match else ""
                node["colspan"] = str(min(int(digits[:4] or "1"), 1000))
            elif node.name == "img" and node.has_attr("alt"):
                label = escape_entity_prefixes(escape_markdown_label(resource_label(node["alt"])))
                node["alt"] = re.sub(r"([*_`])", r"\\\1", label).replace("<", "&lt;")
            for attribute in ("href", "src"):
                if node.has_attr(attribute):
                    reference = node[attribute].strip(URL_EDGE_SPACE)
                    resource_url = urlsplit(reference)
                    if "//" in resource_url.path and not reference.startswith("/") and not resource_url.scheme:
                        reference = urlsplit(canonical).path.rpartition("/")[0] + "/" + reference
                    destination = urljoin(canonical, reference).replace(" ", "%20")
                    destination = preserve_empty_delimiters(reference, destination)
                    destination = escape_entity_prefixes(destination.replace('\\', "%5C"))
                    node[attribute] = destination.replace("(", r"\(").replace(")", r"\)")
            if node.name in {"a", "img"} and node.get("title"):
                node["title"] = escape_entity_prefixes(resource_label(node["title"]).replace("\\", "\\\\"))
        title = metadata.titles[0] if metadata.titles else "REA"
        header = yaml.safe_dump({"title": title, "url": canonical}, allow_unicode=True, sort_keys=False)
        markdown = converter.convert_soup(main).strip()
        alternate = page_url(site, sidecar)
        links = (
            f'<link rel="alternate" type="text/markdown" href="{alternate}" />\n'
            f'<link rel="ard" type="application/json" href="{SITE_ORIGIN}/{ARD_PATH}" />\n'
            f'<link rel="ai-catalog" type="application/ai-catalog+json" href="{SITE_ORIGIN}/{AI_CATALOG_PATH}" />\n'
            f'<link rel="related" type="application/json" title="Agent skills index" href="{SITE_ORIGIN}/{SKILL_INDEX_PATH}" />\n'
        )
        if index:
            links += f'<meta name="guide-search" content="{index}" />\n'
        head_end = metadata.head_end_offset(source)
        if parts[0] in {"guides", "get-started", "first-investigation", "faq"}:
            body_end = metadata.body_end_offset(source)
            payload = section_payload(main, canonical)
            if payload and has_payload_id:
                raise ValueError(f"Duplicate section-markdown ID on {canonical}")
            source = source[:body_end] + payload + source[body_end:]
        if head_end is not None:
            source = source[:head_end] + links + source[head_end:]
        outputs.append((path, source, sidecar, f"---\n{header}---\n\n{markdown}\n"))
    from website_i18n import publish_files
    pending = {}
    for path, source, sidecar, content in outputs:
        pending[sidecar] = content.encode("utf-8")
        pending[path] = source.encode("utf-8")
        count += 1
    for edition, guides in indexes.items():
        pending[edition / GUIDE_INDEX_PATH] = json_bytes(guides)
    publish_files(site, pending, label="Reading file", prefix=".reading-")
    print(f"Prepared Markdown for {count} reading pages.")
    return indexable_paths
