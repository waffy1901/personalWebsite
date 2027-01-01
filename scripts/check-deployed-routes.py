#!/usr/bin/env python3
import argparse
import json
import random
import re
import shlex
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from functools import partial
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit


CURL_MARKER = "__PORTFOLIO_ROUTE_CHECK__"
UNKNOWN_ROUTE = "/__portfolio-route-smoke-missing__"


@dataclass(frozen=True)
class RedirectRule:
    source: str
    destination: str
    status: int


@dataclass(frozen=True)
class CurlResponse:
    status: int
    effective_url: str
    redirect_url: str
    body: str


@dataclass(frozen=True)
class RouteMetadataExpectation:
    path: str
    title: str
    description: str
    canonical_url: str
    image_url: str


class MetadataParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.canonicals = []
        self.descriptions = []
        self.og_urls = []
        self.og_titles = []
        self.og_descriptions = []
        self.og_images = []
        self.og_secure_images = []
        self.robots = []
        self.twitter_titles = []
        self.twitter_descriptions = []
        self.twitter_images = []
        self.titles = []
        self._title_parts = None

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "link" and attributes.get("rel") == "canonical":
            self.canonicals.append(attributes.get("href", ""))
        elif tag == "title":
            self._title_parts = []
        elif tag == "meta":
            property_name = attributes.get("property")
            meta_name = attributes.get("name")
            content = attributes.get("content", "")

            if property_name == "og:url":
                self.og_urls.append(content)
            elif property_name == "og:title":
                self.og_titles.append(content)
            elif property_name == "og:description":
                self.og_descriptions.append(content)
            elif property_name == "og:image":
                self.og_images.append(content)
            elif property_name == "og:image:secure_url":
                self.og_secure_images.append(content)
            elif meta_name == "description":
                self.descriptions.append(content)
            elif meta_name == "robots":
                self.robots.append(content)
            elif meta_name == "twitter:title":
                self.twitter_titles.append(content)
            elif meta_name == "twitter:description":
                self.twitter_descriptions.append(content)
            elif meta_name == "twitter:image":
                self.twitter_images.append(content)

    def handle_endtag(self, tag):
        if tag == "title" and self._title_parts is not None:
            self.titles.append("".join(self._title_parts).strip())
            self._title_parts = None

    def handle_data(self, data):
        if self._title_parts is not None:
            self._title_parts.append(data)

    @property
    def title(self):
        return self.titles[0] if self.titles else ""


def load_route_metadata(repo_root):
    exporter_path = repo_root / "main" / "scripts" / "export-route-metadata.mjs"
    result = subprocess.run(
        [
            "node",
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            str(exporter_path),
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    if result.returncode != 0:
        detail = result.stderr.strip() or "unknown Node error"
        raise ValueError(f"Could not load route metadata from {exporter_path}: {detail}")

    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise ValueError(
            f"Could not parse route metadata from {exporter_path}: {error}"
        ) from error

    if not isinstance(payload, dict):
        raise ValueError(f"{exporter_path} must emit a JSON object.")

    image_url = payload.get("imageUrl")
    routes = payload.get("routes")
    if not isinstance(image_url, str) or not image_url:
        raise ValueError(f"{exporter_path} must emit a nonempty imageUrl.")
    if not isinstance(routes, list) or not routes:
        raise ValueError(f"{exporter_path} must emit a nonempty routes list.")

    expectations = {}
    required_fields = ("path", "title", "description", "canonicalUrl")
    for index, route in enumerate(routes):
        if not isinstance(route, dict):
            raise ValueError(f"{exporter_path} route {index} must be a JSON object.")

        for field in required_fields:
            if not isinstance(route.get(field), str) or not route[field]:
                raise ValueError(
                    f"{exporter_path} route {index} must include nonempty {field}."
                )

        path = route["path"]
        if not path.startswith("/"):
            raise ValueError(f"{exporter_path} has invalid route path {path!r}.")
        if path in expectations:
            raise ValueError(f"{exporter_path} has duplicate route path {path!r}.")

        expectations[path] = RouteMetadataExpectation(
            path=path,
            title=route["title"],
            description=route["description"],
            canonical_url=route["canonicalUrl"],
            image_url=image_url,
        )

    return expectations


def load_redirect_rules(repo_root):
    redirects_path = repo_root / "main" / "public" / "_redirects"
    canonical_routes = []
    local_redirects = []

    for line_number, raw_line in enumerate(
        redirects_path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue

        parts = shlex.split(line)
        if len(parts) < 3:
            raise ValueError(
                f"{redirects_path}:{line_number} must include source, destination, and status."
            )

        source, destination, raw_status = parts[:3]
        try:
            status = int(raw_status.rstrip("!"))
        except ValueError as error:
            raise ValueError(
                f"{redirects_path}:{line_number} has invalid status {raw_status!r}."
            ) from error

        if (
            status == 200
            and source.startswith("/")
            and "*" not in source
            and destination == f"{source}/index.html"
        ):
            canonical_routes.append(source)
        elif (
            status == 301
            and source.startswith("/")
            and destination.startswith("/")
            and "*" not in source
        ):
            local_redirects.append(RedirectRule(source, destination, status))

    if not canonical_routes:
        raise ValueError(f"{redirects_path} does not define canonical route rewrites.")

    return sorted(set(canonical_routes)), local_redirects


def normalize_site_url(raw_url):
    parsed = urlsplit(raw_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("--site-url must be an absolute HTTP or HTTPS URL.")
    if parsed.username is not None or parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        raise ValueError("--site-url must contain only the site origin.")
    return f"{parsed.scheme}://{parsed.netloc}"


def site_url(origin, path):
    return f"{origin}{path}"


def normalize_route_path(path):
    return "/" if path == "/" else path.rstrip("/")


# DNS/connect, HTTP/2, partial transfer, timeout, empty reply, send/receive.
TRANSIENT_CURL = {5, 6, 7, 16, 18, 28, 52, 55, 56, 92}
TRANSIENT_HTTP = {408, 429, 500, 502, 503, 504}


def retry_after_seconds(header):
    if not header:
        return 0
    if re.fullmatch(r"[0-9]+", header):
        return float(header)
    try:
        return max(0, parsedate_to_datetime(header).timestamp() - time.time())
    except (TypeError, ValueError, OverflowError, OSError):
        return 0


def fetch(url, timeout, retries, retry_delay, *, follow=False, head=False, diagnostics=None):
    default_head = head and timeout is None and retries is None and retry_delay is None
    if timeout is None:
        timeout = 5 if head else 30
    if retries is None:
        retries = 2 if head else 3
    delay_cap = (1 if head else 5) if retry_delay is None else retry_delay
    if timeout <= 0 or retries < 0 or delay_cap < 0:
        raise ValueError("Timeout must be positive and retries and delay nonnegative.")

    # Disable curlrc and internal retries. Each attempt owns a new connection
    # pool, response buffer and timeout, including when following redirects.
    command = [
        "curl", "--disable", "--silent", "--path-as-is",
        "--connect-timeout", "10", "--max-time", str(timeout), "--max-redirs", "10",
    ]
    if follow:
        command.append("--location")
    if head:
        command.append("--head")
    command.extend([
        "--write-out",
        f"\n{CURL_MARKER}%{{http_code}}\t%{{url_effective}}\t%{{redirect_url}}"
        "\t%{time_namelookup}\t%{time_connect}\t%{time_appconnect}"
        "\t%{time_starttransfer}\t%{time_total}\t%{http_version}\t%{num_connects}"
        "\t%header{retry-after}",
        url,
    ])

    request = f"{'HEAD' if head else 'GET'} {urlsplit(url).path}"
    attempts = retries + 1
    start = time.monotonic()
    deadline = start + attempts * timeout + retries * delay_cap
    retry_deadline = start + 13 if default_head else deadline
    records = []
    for attempt in range(1, attempts + 1):
        now = time.monotonic()
        if now >= retry_deadline:
            records.append("request deadline reached")
            break
        try:
            result = subprocess.run(
                command, check=False, capture_output=True, timeout=deadline - now,
            )
        except subprocess.TimeoutExpired:
            records.append(f"attempt {attempt}/{attempts} exceeded request deadline")
            break

        # A failed transfer can end halfway through a UTF-8 sequence.
        body, marker, metadata = result.stdout.rpartition(f"\n{CURL_MARKER}".encode())
        fields = metadata.decode("utf-8", errors="replace").split("\t", 10) if marker else []
        code = result.returncode
        detail = f"attempt {attempt}/{attempts} curl exit {code}"
        status = None
        retry_after = 0
        if (len(fields) == 11 and re.fullmatch(r"[0-9]{3}", fields[0])
                and all(re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", t) for t in fields[3:10])):
            status = int(fields[0])
            dns, connect, tls, first_byte, total, protocol, connections = fields[3:10]
            detail += (
                f" HTTP {fields[0]} protocol={protocol} new_connections={connections}"
                f" dns={dns}s connect={connect}s tls={tls}s first_byte={first_byte}s total={total}s"
            )
            if status in TRANSIENT_HTTP:
                retry_after = retry_after_seconds(fields[10])
        records.append(detail)

        if code:
            if code not in TRANSIENT_CURL:
                break
        elif not status:
            records.append("invalid curl metadata")
            break
        elif status not in TRANSIENT_HTTP:
            try:
                response = CurlResponse(status, fields[1], fields[2], body.decode("utf-8"))
            except UnicodeDecodeError:
                records.append("invalid UTF-8 response")
                break
            if attempt > 1 and diagnostics is not None:
                diagnostics.append(f"{request}: " + "; ".join(records))
            return response

        if attempt == attempts:
            break
        # Respect an explicit fixed delay. Otherwise stagger concurrent workers.
        delay = delay_cap
        if retry_delay is None:
            delay = random.uniform(0.5, 1) * min(delay_cap, 2 ** (attempt - 1))
        delay = max(delay, retry_after)
        if delay >= retry_deadline - time.monotonic():
            records.append("retry delay exceeds request deadline")
            break
        if delay:
            time.sleep(delay)

    raise RuntimeError(f"Could not fetch {request}: " + "; ".join(records))


def parse_metadata(html):
    parser = MetadataParser()
    parser.feed(html)
    return parser


def validate_route_inventory(canonical_routes, route_metadata):
    expected_paths = {"/", *canonical_routes}
    actual_paths = set(route_metadata)
    failures = []

    missing_paths = sorted(expected_paths - actual_paths)
    if missing_paths:
        failures.append(
            "Route metadata is missing canonical paths: " + ", ".join(missing_paths) + "."
        )

    extra_paths = sorted(actual_paths - expected_paths)
    if extra_paths:
        failures.append(
            "Route metadata has paths missing from canonical rewrites: "
            + ", ".join(extra_paths)
            + "."
        )

    return failures


def validate_shell_metadata(location, metadata, expected, failures, *, offline=False):
    exact_values = (
        ("title", metadata.titles, expected.title),
        ("description", metadata.descriptions, expected.description),
        ("canonical", metadata.canonicals, expected.canonical_url),
        ("robots", metadata.robots, "index, follow"),
        ("og:url", metadata.og_urls, expected.canonical_url),
        ("og:title", metadata.og_titles, expected.title),
        ("og:description", metadata.og_descriptions, expected.description),
        ("og:image", metadata.og_images, expected.image_url),
        ("og:image:secure_url", metadata.og_secure_images, expected.image_url),
        ("twitter:title", metadata.twitter_titles, expected.title),
        (
            "twitter:description",
            metadata.twitter_descriptions,
            expected.description,
        ),
        ("twitter:image", metadata.twitter_images, expected.image_url),
    )

    for label, actual_values, expected_value in exact_values:
        if actual_values != [expected_value]:
            actual = repr(actual_values or "<missing>") if offline else f"{len(actual_values)} value(s)"
            failures.append(
                f"{location} {label} mismatch: expected exactly "
                f"{[expected_value]!r}, got {actual}."
            )


def check_built_routes(dist_dir, route_metadata):
    failures = []

    for route, expected in route_metadata.items():
        html_path = dist_dir / route.lstrip("/") / "index.html"
        try:
            html = html_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            failures.append(f"{route} missing HTML file: {html_path}.")
            continue
        except (OSError, UnicodeError) as error:
            failures.append(
                f"{route} could not read HTML file {html_path}: {error}"
            )
            continue

        validate_shell_metadata(route, parse_metadata(html), expected, failures, offline=True)

    return failures


def check_shell(
    origin,
    request_path,
    expected_metadata,
    args,
    failures,
    diagnostics=None,
    *,
    expected_effective_path=None,
    follow=False,
):
    request_url = site_url(origin, request_path)
    expected_effective = site_url(
        origin, expected_effective_path or request_path
    )

    try:
        response = fetch(
            request_url,
            args.timeout,
            args.retries,
            args.retry_delay,
            diagnostics=diagnostics,
            follow=follow,
        )
    except RuntimeError as error:
        failures.append(str(error))
        return

    if response.status != 200:
        failures.append(f"Expected HTTP 200 from {request_url}, got {response.status}.")
        return
    if response.effective_url != expected_effective:
        failures.append(
            f"{request_url} final URL mismatch: expected {expected_effective!r}."
        )

    metadata = parse_metadata(response.body)
    validate_shell_metadata(request_url, metadata, expected_metadata, failures)


def check_canonical_route(origin, route, expected_metadata, args, failures, diagnostics=None):
    slashless_url = site_url(origin, route)
    trailing_path = f"{route}/"
    expected_redirect = site_url(origin, trailing_path)

    try:
        response = fetch(
            slashless_url,
            args.timeout,
            args.retries,
            args.retry_delay,
            diagnostics=diagnostics,
            head=True,
        )
    except RuntimeError as error:
        failures.append(str(error))
        return

    if response.status != 301:
        failures.append(f"Expected HTTP 301 from {slashless_url}, got {response.status}.")
    if response.redirect_url != expected_redirect:
        failures.append(
            f"{slashless_url} redirect mismatch: expected {expected_redirect!r}."
        )

    check_shell(origin, trailing_path, expected_metadata, args, failures, diagnostics)


def check_legacy_redirect(origin, rule, route_metadata, args, failures, diagnostics=None):
    source_url = site_url(origin, rule.source)
    expected_redirect = site_url(origin, rule.destination)
    metadata_path = normalize_route_path(rule.destination)

    try:
        response = fetch(
            source_url,
            args.timeout,
            args.retries,
            args.retry_delay,
            diagnostics=diagnostics,
            head=True,
        )
    except RuntimeError as error:
        failures.append(str(error))
        return

    if response.status != rule.status:
        failures.append(
            f"Expected HTTP {rule.status} from {source_url}, got {response.status}."
        )
    if response.redirect_url != expected_redirect:
        failures.append(
            f"{source_url} redirect mismatch: expected {expected_redirect!r}."
        )

    if metadata_path in route_metadata:
        check_shell(
            origin,
            rule.source,
            route_metadata[metadata_path],
            args,
            failures,
            diagnostics,
            expected_effective_path=rule.destination,
            follow=True,
        )


def check_unknown_route(origin, args, failures, diagnostics=None):
    unknown_url = site_url(origin, UNKNOWN_ROUTE)

    try:
        response = fetch(
            unknown_url,
            args.timeout,
            args.retries,
            args.retry_delay,
            diagnostics=diagnostics,
        )
    except RuntimeError as error:
        failures.append(str(error))
        return

    if response.status != 404:
        failures.append(f"Expected HTTP 404 from {unknown_url}, got {response.status}.")
        return

    metadata = parse_metadata(response.body)
    robots = ",".join(metadata.robots).lower()
    if "noindex" not in robots or "nofollow" not in robots:
        failures.append(
            f"{unknown_url} must include noindex and nofollow robots directives."
        )
    if "page not found" not in metadata.title.lower():
        failures.append(
            f"{unknown_url} must serve the dedicated 404 shell."
        )


def collect_failures(check):
    failures = []
    diagnostics = []
    check(failures, diagnostics)
    return failures, diagnostics


def report_failures(mode, failures):
    print(f"{mode} route validation failed:", file=sys.stderr)
    for failure in failures:
        print(f"- {failure}", file=sys.stderr)
    return 1


def main():
    parser = argparse.ArgumentParser(
        description=(
            "Validate deployed routes or built route metadata "
            "against main/public/_redirects."
        )
    )
    parser.add_argument(
        "--repo",
        default=".",
        help="Repository root containing main/public/_redirects.",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--site-url",
        default="https://waffy.dev",
        help="Deployed site origin to check (default: %(default)s).",
    )
    mode.add_argument(
        "--dist-dir",
        type=Path,
        help="Check build output offline. Relative paths use the working directory.",
    )
    parser.add_argument("--timeout", type=int, help="Seconds per attempt (HEAD 5, GET 30).")
    parser.add_argument("--retries", type=int, help="Retries per request (HEAD 2, GET 3).")
    parser.add_argument("--retry-delay", type=int, help=(
        "Fixed seconds between retries instead of jittered backoff (HEAD cap 1, GET cap 5). "
        "Retry-After can extend waits within the request deadline."
    ))
    args = parser.parse_args()
    if args.timeout is not None and args.timeout <= 0:
        parser.error("--timeout must be positive")
    if (args.retries or 0) < 0 or (args.retry_delay or 0) < 0:
        parser.error("--retries and --retry-delay must be nonnegative")

    repo_root = Path(args.repo).resolve()
    try:
        if args.dist_dir is None:
            origin = normalize_site_url(args.site_url)
        canonical_routes, local_redirects = load_redirect_rules(repo_root)
        route_metadata = load_route_metadata(repo_root)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1

    failures = validate_route_inventory(canonical_routes, route_metadata)
    if failures:
        mode_label = "Built" if args.dist_dir is not None else "Deployed"
        return report_failures(mode_label, failures)

    if args.dist_dir is not None:
        failures = check_built_routes(args.dist_dir, route_metadata)
        if failures:
            return report_failures("Built", failures)
        print(f"Built route metadata is valid for {len(route_metadata)} routes.")
        return 0

    canonical_route_set = set(canonical_routes)
    app_redirects = [
        rule
        for rule in local_redirects
        if normalize_route_path(rule.destination) in canonical_route_set
    ]
    checks = [partial(check_shell, origin, "/", route_metadata["/"], args)]
    checks.extend(
        partial(check_canonical_route, origin, route, route_metadata[route], args)
        for route in canonical_routes
    )
    checks.extend(
        partial(check_legacy_redirect, origin, rule, route_metadata, args)
        for rule in app_redirects
    )
    checks.append(partial(check_unknown_route, origin, args))

    # Keep each redirect and its shell together. map yields results in input order.
    with ThreadPoolExecutor(max_workers=4) as pool:
        for route_failures, diagnostics in pool.map(collect_failures, checks):
            for record in diagnostics:
                print(record)
            failures.extend(route_failures)

    if failures:
        return report_failures("Deployed", failures)

    print(
        "Deployed routes are healthy: "
        f"home, {len(canonical_routes)} canonical routes, "
        f"{len(app_redirects)} legacy app redirects, and the unknown-route 404."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
