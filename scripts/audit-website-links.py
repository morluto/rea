"""Optionally audit external website links; network failures stay distinct from missing targets."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from http.client import HTTPException, InvalidURL
import json
from pathlib import Path
import re
from stat import S_IMODE
import subprocess
import sys
from tempfile import TemporaryDirectory
import xml.etree.ElementTree as ET
from typing import NamedTuple
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote
from urllib.request import Request, urlopen

import idna

from website import authored_markdown, html_documents
from website_references import URL_EDGE_SPACE, css_references, html_references, markdown_references, split_reference, svg_css_references, svg_references, url_path_requires_directory


@lru_cache(maxsize=None)
def github_api(endpoint):
    """Read GitHub evidence through the caller's gh installation and authentication."""
    result = subprocess.run(["gh", "api", endpoint], capture_output=True, encoding="utf-8", timeout=20)
    if result.returncode:
        raise ValueError(result.stderr.strip())
    return json.loads(result.stdout)


class InvalidLink(ValueError):
    """The authored URL cannot identify a target."""


class GitHubTarget(NamedTuple):
    endpoint: str
    release_asset: str | None = None
    is_release: bool = False
    source_route: str | None = None
    is_repository: bool = False


SOURCE_ROUTE_LABELS = {
    "blob": "GitHub blob URL",
    "raw": "Raw GitHub URL",
    "tree": "GitHub tree URL",
}
FILE_SOURCE_ROUTES = {"blob", "raw"}
RAW_FILE_PATH_REQUIRED = "Raw GitHub URL needs a repository, ref, and file path"


def github_contents(repo, parts, source_route, *, requires_directory):
    """Resolve the ref and source path shared by raw, blob and tree URLs."""
    namespace = None
    if len(parts) >= 2 and parts[0] == "refs" and parts[1] in ("heads", "tags"):
        namespace = parts[1]
        parts = parts[2:]
    label = SOURCE_ROUTE_LABELS[source_route]
    requires_file = source_route in FILE_SOURCE_ROUTES
    if requires_file and (len(parts) < 2 or requires_directory):
        if source_route == "raw" and requires_directory:
            raise InvalidLink(RAW_FILE_PATH_REQUIRED)
        raise InvalidLink(f"{label} needs a file path")
    if not parts:
        return None
    ref = parts[0]
    if not ref:
        raise InvalidLink(f"{label} has an empty ref")
    suffix = "/".join(parts)
    if namespace or not re.fullmatch(r"[0-9a-f]{40}", ref):
        scopes = (namespace,) if namespace else ("heads", "tags")
        matches = []
        for scope in scopes:
            inventory = github_api(f"{repo}/git/matching-refs/{scope}/{quote(ref, safe='')}")
            if not isinstance(inventory, list):
                raise ValueError("Unexpected GitHub matching refs response")
            prefix = f"refs/{scope}/"
            for item in inventory:
                full_name = item.get("ref") if isinstance(item, dict) else None
                if not isinstance(full_name, str) or not full_name.startswith(prefix) or full_name == prefix:
                    raise ValueError("Incomplete GitHub matching refs response")
                name = full_name.removeprefix(prefix)
                if suffix == name or suffix.startswith(name + "/"):
                    matches.append(name)
        if matches:
            ref = max(matches, key=len)
    path = suffix[len(ref):].removeprefix("/")
    if requires_file and not path:
        raise InvalidLink(f"{label} needs a file path")
    if namespace:
        ref = f"refs/{namespace}/{ref}"
    endpoint = f"{repo}/contents/{quote(path, safe='/')}?ref={quote(ref, safe='')}"
    return GitHubTarget(endpoint, source_route=source_route)


def github_target(url):
    """Identify the endpoint and the target kind the authored route requires."""
    parts = [unquote(part) for part in url.path.strip("/").split("/")]
    raw_host = url.hostname == "raw.githubusercontent.com"
    raw_parts = None
    if raw_host:
        raw_parts = parts[2:]
    elif parts[2:3] == ["raw"]:
        raw_parts = parts[3:]
    if raw_parts is not None and len(raw_parts) < 2:
        raise InvalidLink(RAW_FILE_PATH_REQUIRED)
    if len(parts) < 2:
        return None
    if not raw_host and len(parts) == 2 and parts[0] in {
        "apps", "collections", "enterprise", "features", "marketplace", "orgs", "sponsors", "topics",
    }:
        return None
    repo = f"repos/{quote(parts[0], safe='')}/{quote(parts[1], safe='')}"
    if raw_parts is not None:
        return github_contents(repo, raw_parts, "raw", requires_directory=url_path_requires_directory(url.path))
    if len(parts) == 2:
        return GitHubTarget(repo, is_repository=True)
    kind = parts[2]
    if kind in ("blob", "tree"):
        return github_contents(repo, parts[3:], kind, requires_directory=url_path_requires_directory(url.path))
    if kind in ("issues", "pull") and len(parts) == 4 and parts[3].isdigit():
        return GitHubTarget(f"{repo}/{'pulls' if kind == 'pull' else 'issues'}/{parts[3]}")
    if kind == "commit" and len(parts) == 4:
        return GitHubTarget(f"{repo}/commits/{quote(parts[3], safe='')}")
    if kind == "releases":
        if parts[3:4] == ["download"] or parts[3:5] == ["latest", "download"]:
            if len(parts) < 6 or url_path_requires_directory(url.path):
                raise InvalidLink("GitHub release download needs a file path")
            if not parts[4]:
                raise InvalidLink("GitHub release download needs a tag")
        if parts[3:] == ["latest"]:
            return GitHubTarget(f"{repo}/releases/latest", is_release=True)
        if parts[3:5] == ["latest", "download"]:
            if len(parts) != 6:
                raise InvalidLink("Latest release download needs a single asset name")
            return GitHubTarget(f"{repo}/releases/latest", release_asset=parts[5], is_release=True)
        if len(parts) >= 5 and parts[3] == "tag":
            tag = "/".join(parts[4:])
        elif len(parts) >= 6 and parts[3] == "download":
            tag = "/".join(parts[4:-1])
        else:
            return None
        return GitHubTarget(
            f"{repo}/releases/tags/{quote(tag, safe='')}",
            is_release=True, release_asset=parts[-1] if parts[3] == "download" else None,
        )
    return None


class AuthoredReference(NamedTuple):
    source: str
    url: str


def link_report(value, references, outcome):
    if outcome is None:
        return None
    result = {"url": value, "sources": sorted({reference.source for reference in references})}
    if any(reference.url != value for reference in references):
        result["authored_references"] = [
            {"source": reference.source, "url": reference.url}
            for reference in sorted(references)
        ]
    return {**result, **outcome}


def probe_url(value):
    """Classify confirmed missing links separately from blocked or unsupported probes."""
    result = {}
    try:
        url = split_reference(value)
        if url.scheme not in ("http", "https"):
            return None
        host, port = url.hostname, url.port
        authored_netloc = url.netloc
        if not host.isascii():
            host = idna.encode(host, uts46=True).decode("ascii")
            userinfo, at, _ = authored_netloc.rpartition("@")
            hostport = host if port is None else f"{host}:{port}"
            url = url._replace(netloc=f"{userinfo}{at}{hostport}")
    except ValueError as error:
        return dict(result, status="broken", reason=f"Invalid URL: {error}")
    if host in ("rea.tools", "localhost", "127.0.0.1", "::1"):
        return None

    try:
        default_port = 443 if url.scheme == "https" else 80
        if host in ("github.com", "raw.githubusercontent.com") and port in (None, default_port):
            target = github_target(url)
            if target is None:
                return dict(result, status="unknown", reason="GitHub UI route; check in a browser")
            data = github_api(target.endpoint)
            if target.source_route is None and not isinstance(data, dict):
                return dict(result, status="unknown", reason="Expected a GitHub API object")
            if target.is_repository and (
                data.get("private") is True or data.get("visibility") in ("private", "internal")
            ):
                return dict(result, status="broken", reason="GitHub repository is not publicly accessible")
            if target.source_route is not None:
                label = SOURCE_ROUTE_LABELS[target.source_route]
                if isinstance(data, list):
                    kind = "dir"
                elif isinstance(data, dict):
                    kind = data.get("type")
                else:
                    kind = None
                if kind not in ("dir", "file", "symlink", "submodule"):
                    return dict(result, status="unknown", reason="Unexpected GitHub Contents response")
                if kind == "dir" and target.source_route in FILE_SOURCE_ROUTES:
                    return dict(result, status="broken", reason=f"{label} points to a directory")
                if isinstance(data, dict) and (kind == "submodule" or data.get("submodule_git_url")):
                    return dict(result, status="broken", reason=f"{label} points to a submodule")
                if target.source_route == "tree" and kind == "symlink":
                    return dict(result, status="unknown", reason=f"{label} points to a symlink, directory unconfirmed")
                if target.source_route == "tree" and kind == "file":
                    return dict(result, status="broken", reason=f"{label} points to a file")
            if target.is_release and data.get("draft") is True:
                return dict(result, status="broken", reason="Link points to an unpublished draft release")
            if target.release_asset is not None:
                assets = data.get("assets") if isinstance(data, dict) else None
                if not isinstance(assets, list):
                    return dict(result, status="unknown", reason="Missing GitHub release asset inventory")
                matches = [
                    asset for asset in assets
                    if isinstance(asset, dict) and asset.get("name") == target.release_asset
                ]
                if not matches:
                    names = (asset.get("name") if isinstance(asset, dict) else None for asset in assets)
                    if not all(isinstance(name, str) and name for name in names):
                        return dict(result, status="unknown", reason="Incomplete GitHub release asset names")
                    return dict(result, status="broken", reason="Release asset is missing")
                if not any(asset.get("state") == "uploaded" for asset in matches):
                    return dict(result, status="unknown", reason="GitHub release asset upload is unconfirmed")
            return dict(result, status="ok", via="gh api", endpoint=target.endpoint)
        if url.netloc != authored_netloc or not url.path.isascii() or not url.query.isascii():
            def encode_match(match):
                return quote(match[0], safe="")

            empty_query = not url.query and value.partition("#")[0].endswith("?")
            value = url._replace(
                path=re.sub(r"[^\x00-\x7f]+", encode_match, url.path),
                query=re.sub(r"[^\x00-\x7f]+", encode_match, url.query),
                fragment="",
            ).geturl()
            if empty_query:
                value += "?"
        request = Request(value, headers={
            "User-Agent": "REA-Website-Verifier/1.0 (+https://github.com/morluto/rea)",
        })
        with urlopen(request, timeout=15) as response:
            return dict(result, status="ok", http_status=response.status, final_url=response.url)
    except HTTPError as error:
        reason = str(error)
        try:
            error.close()
        except (HTTPException, OSError) as failure:
            reason += f"; cannot close response: {failure}"
        return dict(result, status="broken" if error.code in (404, 410) else "unknown", reason=reason)
    except (InvalidURL, InvalidLink) as error:
        return dict(result, status="broken", reason=f"Invalid URL: {error}")
    except ValueError as error:
        missing = re.search(r"\bHTTP (?:404|410)\b", str(error))
        return dict(result, status="broken" if missing else "unknown", reason=str(error))
    except (HTTPException, OSError, URLError, TimeoutError, subprocess.TimeoutExpired) as error:
        return dict(result, status="unknown", reason=str(error))


class ExternalLinkDiscovery(NamedTuple):
    links: dict[str, set[AuthoredReference]]
    skipped_sources: list[dict[str, str]]


def external_links(root):
    """Collect authored HTTP candidates and record skipped sources."""
    references = {}
    skipped_sources = []

    def add(value, source):
        authored = value
        value = re.sub(r"[\t\r\n]", "", value.strip(URL_EDGE_SPACE))
        if value.startswith("//") and not value.startswith("///"):
            value = "https:" + value
        if re.match(r"\s*https?:", value, re.IGNORECASE):
            source_path = source.relative_to(root).as_posix()
            references.setdefault(value, set()).add(AuthoredReference(source_path, authored))

    def skip(path, context, error):
        detail = str(error)
        if isinstance(error, OSError) and error.filename is not None:
            detail = error.strerror or type(error).__name__
        skipped_sources.append({
            "source": path.relative_to(root).as_posix(),
            "status": "unknown",
            "reason": f"{context}: {detail}",
        })

    def text_sources(paths):
        for path in paths:
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as error:
                skip(path, "cannot read source", error)
                continue
            yield path, text

    public = root / "website/public"
    for path, text in text_sources(html_documents(public)):
        for value in html_references(text, include_css=True):
            add(value, path)
    for path, text in text_sources(sorted(public.rglob("*.[cC][sS][sS]"))):
        for value in css_references(text):
            add(value, path)
    for path in sorted(public.rglob("*.[sS][vV][gG]")):
        try:
            document = ET.parse(path).getroot()
        except (OSError, ET.ParseError, LookupError, ValueError) as error:
            skip(path, "cannot audit SVG", error)
            continue
        for value in svg_references(document):
            add(value, path)
        for value in svg_css_references(document):
            add(value, path)
    for path, text in text_sources(authored_markdown(root)):
        for value in markdown_references(text):
            add(value, path)
    return ExternalLinkDiscovery(references, skipped_sources)


def audit_links(links):
    """Probe each request URL once per audit, retaining each authored fragment in the report."""
    github_api.cache_clear()
    requests = {value: value.partition("#")[0] for value in links}
    targets = list(dict.fromkeys(requests.values()))
    with ThreadPoolExecutor(max_workers=4) as pool:
        outcomes = dict(zip(targets, pool.map(probe_url, targets), strict=True))
    return [
        report for value, references in links.items()
        if (report := link_report(value, references, outcomes[requests[value]])) is not None
    ]


def main():
    """Run an explicit network audit without making PR checks depend on third-party uptime."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Write the complete JSON report outside public assets")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    if args.report:
        if args.report.is_symlink():
            parser.error("Choose a report file rather than a symbolic link.")
        destination = args.report.resolve()
        for folder in ("public", "_site", "locales", "templates", "artwork"):
            inputs = root / "website" / folder
            if destination.is_relative_to(inputs.resolve()):
                parser.error(f"Keep audit reports outside website/{folder}.")
        if any(path.resolve() == destination for path in authored_markdown(root)):
            parser.error("Choose a report path outside authored website Markdown.")
    discovered = external_links(root)
    results = audit_links(discovered.links)
    if args.report:
        with TemporaryDirectory(dir=destination.parent) as directory:
            staged = Path(directory) / destination.name
            staged.write_text(json.dumps(results + discovered.skipped_sources, indent=2) + "\n", encoding="utf-8")
            try:
                mode = S_IMODE(destination.stat().st_mode)
            except FileNotFoundError:
                pass
            else:
                staged.chmod(mode)
            staged.replace(destination)
    counts = {status: sum(item["status"] == status for item in results) for status in ("ok", "broken", "unknown")}
    print(f"External links: {counts['ok']} reachable, {counts['broken']} broken, {counts['unknown']} need manual verification.")
    print("GitHub checks establish target existence; external fragment IDs are not checked.")
    for item in results:
        if item["status"] != "ok":
            print(f"{item['status']}: {item['url']} — {item['reason']}")
    if discovered.skipped_sources:
        print(f"Skipped source files: {len(discovered.skipped_sources)}")
        for source in discovered.skipped_sources:
            print(f"{source['status']}: {source['source']} — {source['reason']}")
    return 1 if counts["broken"] or discovered.skipped_sources else 0


if __name__ == "__main__":
    sys.exit(main())
