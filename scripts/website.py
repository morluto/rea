"""Maintain shared HTML and run the static website's contributor commands."""

import argparse
from datetime import date
from functools import partial
from html import escape, unescape
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import shutil
from pathlib import Path, PurePosixPath
from string import Template
import subprocess
import sys
import tempfile
from textwrap import indent
from urllib.parse import quote, unquote, unquote_plus, urlsplit, urlunsplit
from zipfile import ZIP_DEFLATED, ZipInfo


SITE_ORIGIN = "https://rea.tools"
NOTES_FIXTURES = {"examples/notes-electron/index.html", "examples/notes-web/index.html"}
FIXTURE_REGIONS = {"examples/notes-web/index.html": ("theme",)}
REDIRECT_RULES_PATH = "_redirects"
REDIRECT_ROUTES = {
    "showcases": ("showcase", "REA showcases"),
    "environments": ("guides/rl-environments", "Build RL environments"),
}
NAVIGATION = (
    ("Get started", "get-started/"),
    ("Showcases", "showcase/"),
    ("Blog", "blog/"),
    ("Guides", "guides/"),
    ("Contributors", "contributors/"),
)


DEFAULT_IMAGE_ALT = "Blue REA lettering beside disassembly, hex data and an agent workflow."
SOCIAL_FIGURES = {
    "showcase/": "docs/assets/rea-showcases.svg",
    "showcase/aegis/": "website/artwork/aegis.svg",
    "showcase/ctf/": "website/public/assets/figures/ctf-mask-equation.svg",
    "showcase/dx-ball/": "website/public/assets/figures/dx-ball-sound-pan-investigation.svg",
    "showcase/notion/": "website/artwork/notion.svg",
    "showcase/th04/": "website/public/assets/figures/th04-bullet-ring.svg",
    "guides/": "website/public/assets/figures/rea-investigation-flow.svg",
    "guides/browser/": "website/artwork/browser-export.svg",
    "guides/javascript/": "website/artwork/electron-export.svg",
    "guides/native/": "website/public/assets/figures/dx-ball-sound-pan-investigation.svg",
    "guides/rl-environments/": "website/artwork/environments.svg",
    "blog/touhou-reconstruction/": "website/public/assets/figures/th04-bullet-ring.svg",
}


def write_download_member(archive, name, contents, *, compresslevel=None):
    """Write a regular download member with reproducible ZIP metadata."""
    entry = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
    entry.create_system = 3
    entry.external_attr = 0o100644 << 16
    archive.writestr(entry, contents, compress_type=ZIP_DEFLATED, compresslevel=compresslevel)


def social_image_path(route):
    source = SOCIAL_FIGURES.get(route)
    return f"assets/share/{Path(source).stem}.png" if source else "assets/rea-social-card.png"


def reject_json_constant(value):
    raise ValueError(f"invalid JSON constant {value}")


def read_contributors(path):
    def unique_fields(pairs):
        fields = {}
        for key, value in pairs:
            if key in fields:
                raise ValueError(f"{path}: duplicate contributor field: {key}")
            fields[key] = value
        return fields

    data = json.loads(
        path.read_text(encoding="utf-8"), object_pairs_hook=unique_fields, parse_constant=reject_json_constant,
    )
    return checked_contributors(data)


def contributor_id(person):
    identity = person.get("id") if isinstance(person, dict) else None
    if type(identity) is not int or identity <= 0:
        raise ValueError("Contributor IDs must be unique positive integers")
    return identity


def checked_contributors(data):
    """Validate the public snapshot once, before rendering or replacing it."""
    if not isinstance(data, dict) or data.get("repository") != "morluto/rea":
        raise ValueError("Contributors must come from morluto/rea")
    if not isinstance(data.get("updated"), str):
        raise ValueError("Contributors need an ISO update date")
    date.fromisoformat(data["updated"])
    revision = data.get("revision")
    if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("Contributors need the source commit SHA")
    people = data.get("contributors")
    if not isinstance(people, list) or not people:
        raise ValueError("Contributors must be a nonempty list")
    ids, logins = set(), set()
    for person in people:
        if not isinstance(person, dict):
            raise ValueError("Invalid contributor record")
        identity, login = contributor_id(person), person.get("login")
        if identity in ids:
            raise ValueError("Contributor IDs must be unique positive integers")
        if not isinstance(login, str) or not login.strip() or login.casefold() in logins:
            raise ValueError("Contributor usernames must be nonempty and unique")
        if login in (".", "..") or "/" in login or "\\" in login:
            raise ValueError("Contributor usernames must be single profile path segments")
        if type(person.get("commits")) is not int or person["commits"] < 1:
            raise ValueError(f"Invalid commit count: {login}")
        if person.get("type") not in ("User", "Bot"):
            raise ValueError(f"Unknown contributor type: {login}")
        for key, host in (("html_url", "github.com"), ("avatar_url", "avatars.githubusercontent.com")):
            value = person.get(key)
            if not isinstance(value, str):
                raise ValueError(f"Missing {key}: {login}")
            url = urlsplit(value)
            if url.scheme != "https" or url.netloc != host or not url.path:
                raise ValueError(f"Invalid public {key}: {login}")
            path = unquote(url.path)
            if key == "avatar_url":
                if "\\" in path or any(segment in (".", "..") for segment in path.split("/")):
                    raise ValueError(f"Invalid public avatar path: {login}")
                if path == "/u" or path.startswith("/u/"):
                    user = re.fullmatch(r"/u/([0-9]+)/?", path)
                    if not user or user[1] != str(identity):
                        raise ValueError(f"Contributor avatar does not match ID: {login}")
            if key == "html_url" and person["type"] == "User":
                if path.rstrip("/").casefold() != "/" + login.casefold():
                    raise ValueError(f"Contributor profile does not match login: {login}")
        ids.add(identity)
        logins.add(login.casefold())
    return data


def ranked_contributors(data):
    return sorted(data["contributors"], key=lambda person: (-person["commits"], person["login"].casefold()))


def sized_avatar(address, size):
    """Ask GitHub for an avatar at display size instead of its full upload."""
    url = urlsplit(address)
    fields = [field for field in url.query.split("&") if field and unquote_plus(field.partition("=")[0]) != "s"]
    fields.append(f"s={size}")
    return urlunsplit(url._replace(query="&".join(fields)))


def contributor_block(root):
    """Render equal-sized profile links from the checked GitHub snapshot."""
    path = root / "website/public/contributors/people.json"
    data = read_contributors(path)
    cards = []
    for person in ranked_contributors(data):
        login = escape(person["login"], quote=True)
        profile = escape(person["html_url"], quote=True)
        avatar = escape(sized_avatar(person["avatar_url"], 112), quote=True)
        cards.append(
            f'  <li data-contributor="{login}"><a class="contributor-card" href="{profile}">\n'
            f'    <img src="{avatar}" alt="" width="56" height="56" loading="lazy" decoding="async" referrerpolicy="no-referrer" />\n'
            f'    <span dir="ltr">@{login}</span>\n'
            '  </a></li>'
        )
    template = root / "website/templates/contributors.html.tmpl"
    return indent(Template(template.read_text(encoding="utf-8")).substitute(
        cards="\n".join(cards),
    ), "        ")


def github_json(*arguments):
    result = subprocess.run(["gh", "api", *arguments], capture_output=True, encoding="utf-8", check=True)
    return json.loads(result.stdout)


def collect_contributors():
    """Count each GitHub profile once per commit on a fixed revision of main."""
    revision = github_json("repos/morluto/rea/git/ref/heads/main")["object"]["sha"]
    commits = subprocess.run(
        ["gh", "api", "--paginate", f"repos/morluto/rea/commits?sha={revision}&per_page=100",
         "--jq", ".[] | {sha, author: (.author | if type == \"object\" then {id,login,type,html_url,avatar_url} else . end)} | @json"],
        capture_output=True, encoding="utf-8", check=True,
    )
    primary = {}
    for line in commits.stdout.splitlines():
        commit = json.loads(line)
        if commit["sha"] in primary:
            raise ValueError("Duplicate commit in GitHub commit history")
        primary[commit["sha"]] = commit["author"]
    if revision not in primary:
        raise ValueError("Incomplete GitHub commit history: missing pinned revision")

    query = """query($revision: GitObjectID!, $endCursor: String) {
      repository(owner: "morluto", name: "rea") {
        object(oid: $revision) { ... on Commit {
          history(first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes { oid authors(first: 100) { totalCount nodes {
              user { id: databaseId login type: __typename html_url: url avatar_url: avatarUrl }
            } } }
          }
        } }
      }
    }"""
    pages = github_json("graphql", "--paginate", "--slurp", "-F", f"revision={revision}", "-f", f"query={query}")
    people = {}
    for number, page in enumerate(pages, 1):
        if page.get("errors"):
            raise ValueError(f"Incomplete GitHub contributor attribution: GraphQL errors on page {number}")
        history = page["data"]["repository"]["object"]["history"]
        expect_more = number < len(pages)
        if history.get("pageInfo", {}).get("hasNextPage") is not expect_more:
            raise ValueError(f"Incomplete GitHub commit history: inconsistent pagination on page {number}")
        for commit in history["nodes"]:
            sha, authors = commit["oid"], commit["authors"]
            if sha not in primary or authors["totalCount"] != len(authors["nodes"]):
                raise ValueError(f"Incomplete GitHub commit attribution at {sha}")
            profiles = {contributor_id(node["user"]): node["user"] for node in authors["nodes"] if node["user"] is not None}
            author = primary.pop(sha)
            if author is not None:
                profiles[contributor_id(author)] = author
            for identity, profile in profiles.items():
                person = people.setdefault(identity, {**profile, "commits": 0})
                if author and identity == author["id"]:
                    person["type"] = author["type"]
                person["commits"] += 1
    if primary:
        raise ValueError("Incomplete GitHub commit history")
    data = checked_contributors({
        "repository": "morluto/rea", "revision": revision, "updated": date.today().isoformat(),
        "contributors": list(people.values()),
    })
    data["contributors"] = ranked_contributors(data)
    return data


def remove_publication_staging(directory, primary_error, label, completed):
    try:
        shutil.rmtree(directory)
    except (OSError, KeyboardInterrupt) as cleanup:
        detail = f"{label} staging cleanup stopped at {directory}: {cleanup!r}"
        if primary_error is None:
            cleanup.add_note(f"{completed} {detail}")
            raise
        primary_error.add_note(detail)


def refresh_contributors(root):
    """Replace the snapshot only after both sources have been collected and checked."""
    site = root / "website"
    path = site / "public/contributors/people.json"
    destination = path.with_name("avatars.png")
    for candidate in (site, site / "public", path.parent, path, destination):
        if candidate.is_symlink():
            raise ValueError(f"Refusing to refresh contributors through a link: {candidate}")
    data = collect_contributors()
    directory = Path(tempfile.mkdtemp(dir=site, prefix=f".{path.name}-"))
    discard_staging = True
    primary_error = None
    try:
        staged = directory / path.name
        staged.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        from website_contributor_grid import write_avatar_grid
        grid = directory / destination.name
        write_avatar_grid(data["contributors"], grid)
        previous = directory / "previous.png"
        if destination.exists():
            shutil.copyfile(destination, previous)
        try:
            grid.replace(destination)
            staged.replace(path)
        except BaseException as error:
            if grid.exists() or not staged.exists():
                raise
            discard_staging = False
            try:
                if previous.exists():
                    previous.replace(destination)
                else:
                    destination.unlink()
            except (OSError, KeyboardInterrupt) as restore:
                error.add_note(f"Contributor grid restore failed. Recovery files at {directory}: {restore!r}")
            else:
                discard_staging = True
            raise
    except BaseException as error:
        primary_error = error
        raise
    finally:
        if discard_staging:
            remove_publication_staging(directory, primary_error, "Contributor", "Contributor files were published.")
    print(f"Refreshed {len(data['contributors'])} contributors.")


def html_documents(site):
    return sorted(site.rglob("*.[hH][tT][mM][lL]"))


def authored_markdown(root):
    """Discover website documentation while excluding local environments and vendors."""
    site = root / "website"
    return [
        path for path in sorted(site.rglob("*.[mM][dD]"))
        if path.is_file() and not any(part.startswith(".") or part in ("node_modules", "__pycache__")
                   for part in path.relative_to(site).parts)
        and "_site" not in path.relative_to(site).parts
    ]


def head_meta_keys(attributes):
    """Read case-insensitive metadata keys while keeping names and properties distinct."""
    return (attributes.get("name") or "").lower(), (attributes.get("property") or "").lower()


def link_relations(attributes):
    """Read the case-insensitive relation tokens of a parsed link."""
    return re.findall(r"[^ \t\n\r\f]+", (attributes.get("rel") or "").lower())


HTML_RAW_TEXT = (*HTMLParser.CDATA_CONTENT_ELEMENTS, "xmp", "iframe", "noembed", "noframes")
HTML_TEXT_WITH_ENTITIES = ("title", "textarea")


class ElementContext:
    FOREIGN_HTML_STARTS = frozenset((
        "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 "
        "head hr i img li listing menu meta nobr ol p pre ruby s small span strong "
        "strike sub sup table tt u ul var"
    ).split())
    HTML_VOID_ELEMENTS = frozenset((
        "area base basefont bgsound br col embed frame hr img input keygen link "
        "meta param source track wbr"
    ).split())

    def __init__(self):
        self.elements = []

    @staticmethod
    def _accepts_html(element, tag):
        name, namespace, html_integration = element
        if html_integration or namespace == "html":
            return True
        if namespace != "math":
            return False
        if name == "annotation-xml":
            return tag == "svg"
        return name in ("mi", "mo", "mn", "ms", "mtext") and tag not in ("mglyph", "malignmark")

    def namespace_for(self, tag, attrs):
        if self.elements and not self._accepts_html(self.elements[-1], tag):
            if tag in self.FOREIGN_HTML_STARTS or (
                tag == "font" and any(name in ("color", "face", "size") for name, _ in attrs)
            ):
                return "html"
            return self.elements[-1][1]
        return tag if tag in ("svg", "math") else "html"

    def start(self, tag, attrs, self_closing):
        namespace = self.namespace_for(tag, attrs)
        if namespace == "html":
            while self.elements and not self._accepts_html(self.elements[-1], tag):
                self.elements.pop()
            if tag != "template" and tag not in self.HTML_VOID_ELEMENTS:
                self.elements.append((tag, namespace, False))
        elif not self_closing:
            html_integration = (
                namespace == "svg" and tag in ("foreignobject", "desc", "title")
            ) or (
                namespace == "math" and tag == "annotation-xml"
                and (dict(attrs).get("encoding") or "").lower() in ("text/html", "application/xhtml+xml")
            )
            self.elements.append((tag, namespace, html_integration))
        return namespace

    def end(self, tag):
        for index in range(len(self.elements) - 1, -1, -1):
            if self.elements[index][0] == tag:
                del self.elements[index:]
                return False
        return tag == "template"


def first_attributes(attrs):
    seen = set()
    unique = []
    for name, value in attrs:
        if name not in seen:
            seen.add(name)
            unique.append((name, value))
    return unique


def is_css_style(attributes):
    return (attributes.get("type") or "").lower() in ("", "text/css")


class HeadTitleParser(HTMLParser):
    """Track active head scope and collect title text for authored pages."""

    AFTER_HEAD_CONTENT = {"base", "basefont", "bgsound", "link", "meta", "title", "noframes", "script", "style", "template"}
    HEAD_CONTENT = AFTER_HEAD_CONTENT | {"noscript"}
    TEXT_WITH_ENTITIES = HTML_TEXT_WITH_ENTITIES
    CDATA_CONTENT_ELEMENTS = (*HTML_RAW_TEXT, *TEXT_WITH_ENTITIES)

    def __init__(self):
        super().__init__()
        self.in_head = False
        self.body_started = False
        self._templates = []
        self._elements = ElementContext()
        self._html_style_is_css = False
        self._svg_style = None
        self.in_title = False
        self.titles = []
        self.implicit_head_start_position = None
        self.head_end_position = None
        self.body_end_position = None
        self.html_end_position = None

    @property
    def template_depth(self):
        return len(self._templates)

    def _start_template_content(self, tag, attrs, self_closing):
        namespace = self._templates[-1].start(tag, attrs, self_closing)
        if namespace == "html" and tag == "template":
            self._templates.append(ElementContext())
        return namespace

    def handle_starttag(self, tag, attrs):
        self.handle_element_start(tag, first_attributes(attrs))

    def handle_element_start(self, tag, attrs):
        if self._templates:
            return self._start_template_content(tag, attrs, self_closing=False)
        namespace = self._elements.start(tag, attrs, self_closing=False)
        self._finish_popped_svg_style()
        if tag == "style":
            css = is_css_style(dict(attrs))
            if namespace == "html":
                self._html_style_is_css = css
            elif namespace == "svg" and css and self._svg_style is None:
                self._svg_style = (len(self._elements.elements), self._elements.elements[-1], [])
        if tag == "template" and namespace != "html":
            return namespace
        if not self.body_started:
            before_head_end = self.head_end_position is None
            head_content = self.HEAD_CONTENT if before_head_end else self.AFTER_HEAD_CONTENT
            if tag in head_content or (tag == "head" and before_head_end):
                if before_head_end and not self.in_head and tag != "head":
                    self.implicit_head_start_position = self.getpos()
                self.in_head = True
            elif tag not in ("html", "head"):
                self._start_body()
        if tag == "template":
            self._templates.append(ElementContext())
            return namespace
        if self.in_head and tag == "title":
            self.in_title = True
            self.titles.append("")
        if self.in_head:
            self.handle_head_tag(tag, attrs)
        return namespace

    def handle_startendtag(self, tag, attrs):
        attrs = first_attributes(attrs)
        if self._templates:
            namespace = self._start_template_content(tag, attrs, self_closing=True)
            if namespace == "html" and tag in self.CDATA_CONTENT_ELEMENTS:
                self.set_cdata_mode(tag)
        elif (
            (tag == "template" or tag in self.CDATA_CONTENT_ELEMENTS)
            and self._elements.namespace_for(tag, attrs) == "html"
        ):
            self.handle_element_start(tag, attrs)
            if tag != "template":
                self.set_cdata_mode(tag)
        else:
            namespace = self._elements.namespace_for(tag, attrs)
            self.handle_element_start(tag, attrs)
            if namespace != "html" or tag in self._elements.HTML_VOID_ELEMENTS:
                self.handle_endtag(tag)

    def set_cdata_mode(self, elem, *args, **kwargs):
        """Enter text mode only for HTML elements, not foreign SVG or MathML names."""
        context = self._templates[-1] if self._templates else self._elements
        if not context.elements or context.elements[-1][:2] != (elem, "html"):
            return
        super().set_cdata_mode(elem, *args, **kwargs)

    def handle_head_tag(self, tag, attrs):
        pass

    def _start_body(self):
        self._close_head()
        self.body_started = True

    def _close_head(self):
        if self.in_head and self.head_end_position is None:
            self.head_end_position = self.getpos()
        self.in_head = False

    def handle_endtag(self, tag):
        if self._templates:
            if self._templates[-1].end(tag):
                self._templates.pop()
            return
        self._elements.end(tag)
        self._finish_popped_svg_style()
        if tag == "body" and self.body_end_position is None:
            self.body_end_position = self.getpos()
        if tag == "html" and self.html_end_position is None:
            self.html_end_position = self.getpos()
        if tag == "head":
            self._close_head()
        if tag == "title":
            self.in_title = False

    def _finish_popped_svg_style(self):
        if self._svg_style is not None:
            depth, element, _ = self._svg_style
            elements = self._elements.elements
            if len(elements) < depth or elements[depth - 1] is not element:
                self._finish_svg_style()

    def _finish_svg_style(self):
        _, _, parts = self._svg_style
        self._svg_style = None
        self.handle_stylesheet("".join(parts))

    def close(self):
        super().close()
        if self._svg_style is not None:
            self._finish_svg_style()

    def unknown_decl(self, data):
        if self._svg_style is not None and not self.template_depth and data.startswith("CDATA["):
            self._svg_style[2].append(data.removeprefix("CDATA["))

    def handle_stylesheet(self, text):
        pass

    def handle_data(self, data):
        if self.template_depth:
            return
        if self._svg_style is not None:
            self._svg_style[2].append(data)
            return
        if self.cdata_elem == "style":
            if self._html_style_is_css:
                self.handle_stylesheet(data)
            return
        if any(
            tag in ("script", "style") for tag, _, _ in self._elements.elements
        ):
            return
        if data.startswith("\ufeff") and self.getpos() == (1, 0):
            data = data[1:]
        if self.cdata_elem in self.TEXT_WITH_ENTITIES:
            data = unescape(data)
        if self.in_title:
            self.titles[-1] += data
        elif not self.body_started and self.cdata_elem is None and data.strip(" \t\r\n\f"):
            self._start_body()
        self.handle_page_text(data)

    def handle_page_text(self, data):
        pass

    def head_end_offset(self, source):
        """Locate the explicit or implicit head boundary in the same source."""
        return self.end_offset(source, self.head_end_position)

    def body_end_offset(self, source):
        """HTML permits omitting both the body and document end tags."""
        position = self.body_end_position or self.html_end_position
        return self.end_offset(source, position) if position else len(source)

    @staticmethod
    def end_offset(source, position):
        if position is None:
            return None
        line, column = position
        preceding = source.split("\n", line - 1)[:-1]
        return sum(len(part) + 1 for part in preceding) + column


def indexable_pages(site, excluded=()):
    """Yield indexable HTML and its parsed head in path order."""
    for path in html_documents(site):
        if path.relative_to(site).as_posix() in excluded:
            continue
        source = path.read_text(encoding="utf-8")
        metadata = PageMetadata()
        metadata.feed(source)
        if not metadata.noindex:
            yield path, source, metadata


class PageMetadata(HeadTitleParser):
    """Read the authored title, description and indexing policy from the head."""

    def __init__(self):
        super().__init__()
        self.meta = {}
        self.properties = {}
        self.noindex = False

    @property
    def descriptions(self):
        return self.meta.get("description", [])

    def handle_head_tag(self, tag, attrs):
        if tag != "meta":
            return
        attributes = dict(attrs)
        name, property_key = head_meta_keys(attributes)
        content = attributes.get("content") or ""
        for key, collection in ((name, self.meta), (property_key, self.properties)):
            if key:
                collection.setdefault(key, []).append(content)
        if name in ("robots", "googlebot"):
            self.noindex |= bool(
                set(content.lower().replace(",", " ").split()) & {"noindex", "none"}
            )


class BodyStarted(Exception):
    pass


class HeadOnlyMetadata(PageMetadata):
    """Read head fields and their insertion point without walking the body."""

    def __init__(self, source, *, finalize):
        super().__init__()
        try:
            self.feed(source)
            if finalize:
                self.close()
        except BodyStarted:
            pass

    def _start_body(self):
        super()._start_body()
        raise BodyStarted


def guide_edition(site, path, language):
    parts = path.parent.relative_to(site).parts
    language = (language or "").lower()
    return site / parts[0] if parts and language not in ("", "en") and parts[0].lower() == language else site


def page_route(site, path):
    """Map an HTML file to its encoded public route relative to the site root."""
    route = path.relative_to(site).as_posix()
    if path.name == "index.html":
        route = route.removesuffix("index.html")
    return quote(route, safe="/")


def page_url(site, path):
    """Return the canonical public URL of an authored HTML file."""
    return f"{SITE_ORIGIN}/{page_route(site, path)}"


class SyncMetadata(PageMetadata):
    def __init__(self, source):
        super().__init__()
        self.source = source
        self.markers = set()
        self.feed(source)
        self.close()
        for values in (self.titles, self.descriptions):
            values[:] = [value.replace("\r\n", "\n").replace("\r", "\n") for value in values]

    def handle_comment(self, data):
        if not self.template_depth and data.startswith(" website:"):
            self.markers.add(self.end_offset(self.source, self.getpos()))


def shared_blocks(root, path, source, *, templates=None, inventory=None, metadata=None):
    """Render shared regions while keeping the page's body and metadata authored."""
    site = root / "website/public"
    if metadata is None:
        metadata = PageMetadata()
        metadata.feed(source)
    for name, values in (("title", metadata.titles), ("description", metadata.descriptions)):
        if len(values) != 1 or not values[0].strip():
            raise ValueError(f"{path.relative_to(site)}: needs one nonempty head {name}")
    depth = len(path.relative_to(site).parent.parts)
    base = "../" * depth or "./"
    route = page_route(site, path)
    links = []
    for label, destination in NAVIGATION:
        attributes = ' class="nav-start"' if destination == "get-started/" else ""
        if route == destination:
            attributes += ' aria-current="page"'
        elif route.startswith(destination):
            attributes += ' aria-current="true"'
        links.append(f'      <a href="{base}{destination}"{attributes}>{label}</a>')
    values = {
        "base": base,
        "navigation": "\n" + "\n".join(links) + "\n    ",
        "canonical": escape(page_url(site, path), quote=True),
        "origin": SITE_ORIGIN,
        "image": f"{SITE_ORIGIN}/{social_image_path(route)}",
        "image_alt": escape(metadata.titles[0], quote=True) if route in SOCIAL_FIGURES else DEFAULT_IMAGE_ALT,
        "og_type": "article" if route.startswith("blog/") and route != "blog/" else "website",
        "title": escape(metadata.titles[0].strip(), quote=True),
        "description": escape(metadata.descriptions[0].strip(), quote=True),
    }
    from website_i18n import language_markup
    selector, alternates = language_markup(root, path.relative_to(site).as_posix(), inventory=inventory)
    values["language_picker"] = indent(selector, "      ") if not metadata.noindex else ""
    values["alternates"] = alternates if not metadata.noindex else ""
    if templates is None:
        templates = {}
    blocks = {}
    for name in ("sharing", "theme", "header", "footer"):
        if name not in templates:
            template_path = root / "website/templates" / f"{name}.html.tmpl"
            templates[name] = Template(template_path.read_text(encoding="utf-8"))
        blocks[name] = indent(templates[name].substitute(values), "    ")
    if route == "contributors/":
        blocks["contributors"] = contributor_block(root)
    return blocks


def sync_pages(root, check=False):
    """Update shared regions, or reject drift without changing any authored file."""
    site = root / "website/public"
    from website_i18n import languages
    inventory = languages(root)
    changes = []
    templates = {}
    for path in html_documents(site):
        relative = path.relative_to(site).as_posix()
        if relative in NOTES_FIXTURES and relative not in FIXTURE_REGIONS:
            continue
        with path.open(encoding="utf-8", newline="") as stream:
            original = stream.read()
        source = original
        metadata = SyncMetadata(original)
        blocks = shared_blocks(root, path, original, templates=templates, inventory=inventory, metadata=metadata)
        if relative in FIXTURE_REGIONS:
            blocks = {name: blocks[name] for name in FIXTURE_REGIONS[relative]}
        regions = []
        for name, block in blocks.items():
            start = re.compile(rf"    <!-- website:{name}:start -->(\r\n|\r|\n)")
            end = f"    <!-- website:{name}:end -->"
            markers = [m for m in start.finditer(source) if m.start() + 4 in metadata.markers]
            ends = [m.start() for m in re.finditer(re.escape(end), source) if m.start() + 4 in metadata.markers]
            if len(markers) != 1 or len(ends) != 1:
                raise ValueError(f"{path.relative_to(site)}: needs one {name} region; use new-page for a new reading page")
            marker = markers[0]
            right = ends[0]
            if right < marker.end():
                raise ValueError(f"{path.relative_to(site)}: {name} region is out of order")
            regions.append((marker.end(), right, block.replace("\n", marker[1])))
        boundary = len(original)
        for left, right, block in sorted(regions, reverse=True):
            if right > boundary:
                raise ValueError(f"{relative}: shared regions overlap")
            source = source[:left] + block + source[right:]
            boundary = left
        if source != original:
            changes.append((path, source))
    if check and changes:
        names = ", ".join(str(path.relative_to(site)) for path, _ in changes)
        raise ValueError(f"Shared HTML is stale: {names}. Run python3 scripts/website.py sync and commit the updated pages.")
    if not check:
        from website_i18n import publish_files
        publish_files(site.parent, {path: source.encode("utf-8") for path, source in changes},
                      label="Page", prefix=".sync-")
    print(f"{'Checked' if check else 'Synced'} shared HTML ({len(changes)} pages changed).")
    return [path for path, _ in changes]


def available_markdown_sidecar(site, path):
    sidecar = path.with_suffix(".md")
    if sidecar.exists() or sidecar.is_symlink():
        raise ValueError(f"Generated Markdown would overwrite {sidecar.relative_to(site).as_posix()}")
    return sidecar


def check_draft_download(site, path):
    download = available_markdown_sidecar(site, path)
    for sibling in path.parent.glob("index.[hH][tT][mM][lL]"):
        if sibling != path and sibling.is_file():
            raise ValueError(f"{sibling.relative_to(site)} already reserves {download.relative_to(site)}")


def new_page(root, route, title, description):
    """Create a draft reading page with correct depth, metadata and shared regions."""
    parts = PurePosixPath(route)
    if not route or parts.is_absolute() or ".." in parts.parts or "\\" in route or parts.suffix:
        raise ValueError("Use a relative directory route, such as blog/my-article.")
    site = root / "website/public"
    folded = PurePosixPath(route.casefold())
    alias = folded.parts[0] if folded.parts else ""
    if alias == REDIRECT_RULES_PATH:
        raise ValueError(f"{REDIRECT_RULES_PATH} is reserved for generated redirect rules. Choose another route.")
    if alias in REDIRECT_ROUTES:
        target, _ = REDIRECT_ROUTES[alias]
        raise ValueError(f"{parts.parts[0]}/ is a published redirect to {target}/. Choose another route.")
    from website_agents import GUIDE_INDEX_PATH, generated_asset_paths
    for name in generated_asset_paths():
        if folded.is_relative_to(name.casefold()):
            raise ValueError(f"{name} is a generated file. Choose another route.")
    from website_i18n import languages, localized_path, reading_pages
    inventory = languages(root)
    edition_codes = {language["code"].casefold() for language in inventory[1:]}
    edition_route = PurePosixPath(*folded.parts[1:]) if alias in edition_codes else folded
    markdown_parents = {
        parent for route_path in (folded, edition_route)
        for parent in route_path.parents if parent.suffix == ".md"
    }
    if markdown_parents:
        for page in reading_pages(site):
            download = page.relative_to(site).with_suffix(".md")
            if PurePosixPath(download.as_posix().casefold()) in markdown_parents:
                raise ValueError(f"{download.as_posix()} is a generated Markdown file. Choose another route.")
    if edition_route.is_relative_to(GUIDE_INDEX_PATH):
        raise ValueError(f"{GUIDE_INDEX_PATH} is a generated file. Choose another route.")
    if alias in edition_codes:
        download = site.joinpath(*parts.parts[1:], "index.md")
        for page in reading_pages(site):
            if page.with_suffix(".md") == download:
                raise ValueError(f"{route}/ is a generated translation of {page.relative_to(site)}")
    path = site.joinpath(*parts.parts, "index.html")
    for parent in path.relative_to(site).parents:
        if (site / parent).is_symlink():
            raise ValueError(f"Cannot create a page through a linked directory: {parent}")
    if not path.resolve().is_relative_to(site.resolve()):
        raise ValueError("The new page must stay inside website/public.")
    if path.exists() or path.is_symlink():
        raise ValueError(f"Page already exists: {path.relative_to(site)}")
    check_draft_download(site, path)
    for language in inventory[1:]:
        edition = site / localized_path(path.relative_to(site), language["code"])
        for parent in edition.relative_to(site).parents:
            directory = site / parent
            if directory.is_symlink():
                raise ValueError(f"Cannot publish a page through a linked directory: {parent}")
            if not directory.is_dir() and directory.exists():
                raise ValueError(f"Publishing this page needs a directory at {parent.as_posix()}")
        if edition.exists() or edition.is_symlink():
            raise ValueError(f"Publishing this page would overwrite {edition.relative_to(site).as_posix()}")
        check_draft_download(site, edition)
    base = "../" * len(parts.parts) or "./"
    source = Template((root / "website/templates/page.html").read_text(encoding="utf-8")).substitute(
        title=escape(title, quote=True), description=escape(description, quote=True), base=base,
    )
    blocks = shared_blocks(root, path, source, inventory=inventory)
    for name, block in blocks.items():
        source = source.replace(f"    <!-- website:{name}:start -->\n", f"    <!-- website:{name}:start -->\n{block}")
    path.parent.mkdir(parents=True, exist_ok=True)
    directory = Path(tempfile.mkdtemp(dir=site.parent, prefix=".new-page-"))
    created = f"Created {path.relative_to(root)}."
    primary_error = None
    try:
        staged = directory / path.name
        staged.write_text(source, encoding="utf-8")
        try:
            path.hardlink_to(staged)
        except FileExistsError as error:
            raise ValueError(f"Page already exists: {path.relative_to(site)}") from error
    except BaseException as error:
        primary_error = error
        raise
    finally:
        remove_publication_staging(directory, primary_error, "Draft", created)
    print(f"{created} Write the page, add its index link, then remove the Draft label and noindex directive when ready.")
    return path


def script_command(root, name, arguments=()):
    """Use the active Python environment for the existing preparation and checks."""
    return [sys.executable, str(root / "scripts" / name), *arguments]


def run_script(root, name, arguments=()):
    subprocess.run(script_command(root, name, arguments), cwd=root, check=True)


def check_prepared_site(root, *, install_chromium=False):
    """Run verification and optional browser setup alongside the main regression suite."""
    regressions = subprocess.Popen(script_command(root, "test-website.py"), cwd=root)
    try:
        verification = subprocess.run(script_command(root, "verify-website.py"), cwd=root)
        browser = None
        if install_chromium and not verification.returncode:
            browser = subprocess.run(
                ["./node_modules/.bin/playwright-core", "install", "--with-deps", "--only-shell", "chromium"],
                cwd=root,
            )
        status = regressions.wait()
    except BaseException:
        regressions.kill()
        regressions.wait()
        raise
    verification.check_returncode()
    if status:
        raise subprocess.CalledProcessError(status, regressions.args)
    if browser is not None:
        browser.check_returncode()


def preview_handler(site, prefix):
    """Serve one static directory at root or a Pages prefix, preserving redirects."""
    class Handler(SimpleHTTPRequestHandler):
        def send_head(self):
            route = urlsplit(self.path).path
            if route != prefix.rstrip("/") and not route.startswith(prefix):
                self.send_error(404)
                return None
            return super().send_head()

        def translate_path(self, path):
            route = urlsplit(path).path
            return super().translate_path("/" + route[len(prefix):])

    return partial(Handler, directory=str(site))


def main():
    """Expose one small command for synchronizing, checking and previewing the site."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sync = commands.add_parser("sync", help="Update shared HTML after editing templates or page metadata")
    sync.add_argument("--check", action="store_true", help="Report drift without rewriting pages")
    check = commands.add_parser("check", help="Check shared HTML, prepare assets, verify links and run regression tests")
    check.add_argument("--install-chromium", action="store_true", help="Also install the Playwright Chromium headless shell and system dependencies for CI")
    commands.add_parser("contributors", help="Refresh the public contributor snapshot using GitHub CLI")
    links = commands.add_parser("links", help="Audit external targets using gh and HTTP; separate from offline checks")
    links.add_argument("--report", help="Write the full external-link JSON report")
    create = commands.add_parser("new-page", help="Create a draft reading page")
    create.add_argument("route")
    create.add_argument("--title", required=True)
    create.add_argument("--description", required=True)
    translations = commands.add_parser("translations", help="Maintain gettext catalogs")
    translations.add_argument("action", choices=("extract", "status", "check"))
    translations.add_argument("--language", help="Check one language, such as zh-CN")
    translations.add_argument("--strict", action="store_true", help="Fail on missing or fuzzy translations")
    serve = commands.add_parser("serve", help="Prepare and preview the static site")
    serve.add_argument("--port", type=int, default=4173)
    serve.add_argument("--reuse-build", action="store_true", help="Serve the existing website/_site without rebuilding")
    serve.add_argument("--base-path", choices=("/", "/rea/"), default="/")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    preview_syncing = False
    try:
        if args.command == "translations":
            if args.action == "extract" and (args.language is not None or args.strict):
                parser.error("--language and --strict apply to translations status or check only. Extract updates all catalogs.")
            if args.language is not None and not args.language.strip():
                parser.error("--language requires a nonempty language code")
            from website_i18n import checked_catalog, extract_catalogs
            if args.action == "extract":
                extract_catalogs(root)
                return 0
            reports = []
            validation_errors = []

            def inspect_catalog(language, template, catalog):
                code = language["code"]
                if args.language and code != args.language:
                    return
                try:
                    messages, missing = checked_catalog(root, language, template, strict=args.strict, catalog=catalog)
                except ValueError as error:
                    validation_errors.append(str(error))
                    return
                reports.append(f"{code}: {len(messages)}/{len(template)} translated; {len(missing)} missing or fuzzy")

            extract_catalogs(root, check=True, inspect_catalog=inspect_catalog)
            for report in reports:
                print(report)
            if validation_errors:
                raise ValueError("\n".join(validation_errors))
            if args.language and not reports:
                raise ValueError(f"Unknown translation language: {args.language}")
        elif args.command == "new-page":
            new_page(root, args.route, args.title, args.description)
        elif args.command == "sync":
            sync_pages(root, check=args.check)
        elif args.command == "contributors":
            refresh_contributors(root)
        elif args.command == "check":
            sync_pages(root, check=True)
            run_script(root, "prepare-website.py")
            check_prepared_site(root, install_chromium=args.install_chromium)
            for name in ("test-website-agents.py", "test-website-files.py", "test-website-head.py", "test-website-links.py"):
                run_script(root, name)
            subprocess.run(
                [
                    "node",
                    "--test",
                    "website/worker.test.mjs",
                    "website/home-art-theme.test.mjs",
                    "website/page-enhancements.test.mjs",
                    "website/language-suggestion.test.mjs",
                    "website/guide-search-casing.test.mjs",
                ],
                cwd=root,
                check=True,
            )
        elif args.command == "links":
            run_script(root, "audit-website-links.py", ["--report", args.report] if args.report else [])
        else:
            if not 0 <= args.port <= 65535:
                parser.error("--port must be between 0 and 65535")
            site = root / "website/_site"
            if args.reuse_build:
                if not (site / "index.html").is_file():
                    raise ValueError("No built website/_site/index.html. Run python3 scripts/website.py serve first.")
            prefix = args.base_path
            handler = preview_handler(site, prefix)
            with ThreadingHTTPServer(("127.0.0.1", args.port), handler) as server:
                if args.reuse_build:
                    print("Serving the existing website/_site; source changes are not rebuilt.", flush=True)
                else:
                    preview_syncing = True
                    sync_pages(root)
                    preview_syncing = False
                    run_script(root, "prepare-website.py")
                print(f"Preview: http://127.0.0.1:{server.server_port}{prefix}", flush=True)
                try:
                    server.serve_forever()
                except KeyboardInterrupt:
                    return 0
    except (OSError, ValueError, KeyError) as error:
        print(str(error), file=sys.stderr)
        for note in getattr(error, "__notes__", ()):
            print(note, file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        if error.stderr:
            print(error.stderr, file=sys.stderr)
        return error.returncode
    except KeyboardInterrupt as error:
        action = f"Website {args.command}"
        if args.command == "translations" and args.action == "extract":
            action = "Translation extraction"
        elif preview_syncing or args.command == "sync":
            action = "HTML sync"
        elif args.command == "contributors":
            action = "Contributor refresh"
        elif args.command == "new-page":
            action = "Draft creation"
        print(f"{action} interrupted.", file=sys.stderr)
        for note in getattr(error, "__notes__", ()):
            print(note, file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
