"""Collect private GitHub repository activity and publish a local report."""

import argparse
from collections import Counter, defaultdict
import ctypes
from datetime import UTC, datetime, timedelta
import errno
import fcntl
from http.client import IncompleteRead
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from engineering_ai_usage import InvalidUsage, MAX_BYTES, build_ai_usage, parse_usage
from engineering_metrics import PORTFOLIO_REPO, build_report, elapsed, render_markdown, timestamp


API = "https://api.github.com"
ROOT = Path(__file__).resolve().parents[1]
CACHE_VERSION = 1
REPO_NAME = re.compile(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+")
SHA = re.compile(r"[0-9a-f]{40}")
NEXT_LINK = re.compile(r'<([^>]+)>\s*;\s*rel="next"')
DEPLOY_RELEASE = re.compile(r"deploy-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{7}")
WORKFLOW_PATH = re.compile(r"\.github/workflows/[A-Za-z0-9._-]+\.ya?ml")
STATE_LABEL = re.compile(r"[a-z][a-z_]{0,39}")
DETAIL_BATCH = 50
PULL_FIELDS = "... on PullRequest { number mergedAt baseRefOid headRefOid additions deletions }"
ISSUE_FIELDS = """
... on Issue {
    number
    timelineItems(first: 100, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
            __typename
            ... on ClosedEvent { id createdAt url }
            ... on ReopenedEvent { id createdAt }
        }
    }
}
"""
DEPLOYMENT_FIELDS = "... on Deployment { latestStatus { state } }"


class Unavailable(Exception):
    """A source could not be read or reconciled."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def forbidden_detail(error):
    limit = 4096
    try:
        body = error.read(limit)
    except IncompleteRead as truncated:
        return truncated.partial.decode(errors="replace"), True
    except OSError:
        return "", True
    # A bounded read can return early at EOF without raising IncompleteRead.
    try:
        length = int(error.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    interrupted = not error.headers.get("Transfer-Encoding") and len(body) < min(length, limit)
    return body.decode(errors="replace"), interrupted


def read_token():
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if token:
        return token.strip()
    try:
        result = subprocess.run(
            ["gh", "auth", "token", "--hostname", "github.com"],
            check=True, capture_output=True, text=True, timeout=10,
        )
        if result.stdout.strip():
            return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    raise Unavailable("Set GH_TOKEN or GITHUB_TOKEN, or authenticate gh for github.com.")


class GitHub:
    def __init__(self, repo, token, max_wait=60, opener=None, sleep=time.sleep, now=time.time,
                 *, max_requests=4000):
        self.repo = repo
        self.base = f"{API}/repos/{repo}"
        self.token = token
        self.max_wait = max_wait
        self.max_requests = max_requests
        self.requests = 0
        self.waited = 0
        self.blocked_reason = None
        self.open = opener or build_opener(NoRedirect()).open
        self.sleep = sleep
        self.now = now

    def retry_delay(self, status, headers, detail, attempt):
        if status in (403, 429):
            try:
                if headers.get("Retry-After") is not None:
                    return max(1, int(headers["Retry-After"]))
                if headers.get("X-RateLimit-Remaining") == "0":
                    return max(1, int(headers["X-RateLimit-Reset"]) - self.now() + 1)
            except (ValueError, KeyError):
                return 60 * 2 ** attempt
            if status == 429 or "rate limit" in detail.lower():
                return 60 * 2 ** attempt
        if 500 <= status <= 599:
            return 2 ** attempt
        return None

    def get(self, url):
        return self.request(url)

    def nodes(self, ids, fields):
        query = f"query($ids: [ID!]!) {{ nodes(ids: $ids) {{ id __typename {fields} }} }}"
        data, _ = self.request(
            f"{API}/graphql",
            body=json.dumps({"query": query, "variables": {"ids": ids}}).encode(),
        )
        if not isinstance(data, dict) or data.get("errors"):
            raise Unavailable("GitHub GraphQL query failed")
        payload = data.get("data")
        nodes = payload.get("nodes") if isinstance(payload, dict) else None
        if not isinstance(nodes, list) or len(nodes) != len(ids):
            raise Unavailable("Incomplete GitHub GraphQL response")
        return nodes

    def request(self, url, *, body=None):
        if self.blocked_reason:
            raise Unavailable(self.blocked_reason)
        target = urlsplit(url)
        if (target.scheme, target.netloc) != ("https", "api.github.com"):
            raise Unavailable("GitHub pagination left the API origin")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "personalWebsite-engineering-report",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = Request(url, data=body, headers=headers)
        for attempt in range(3):
            if self.requests >= self.max_requests:
                self.blocked_reason = "GitHub request budget exhausted"
                raise Unavailable(self.blocked_reason)
            self.requests += 1
            try:
                with self.open(request, timeout=30) as response:
                    return json.load(response), response.headers.get("Link", "")
            except HTTPError as error:
                with error:
                    detail, interrupted = forbidden_detail(error) if error.code == 403 else ("", False)
                delay = self.retry_delay(error.code, error.headers, detail, attempt)
                throttled = delay is not None and error.code in (403, 429)
                reason = f"GitHub HTTP {error.code}"
                if delay is None and interrupted:
                    delay = 2 ** attempt
                    reason += " response body interrupted"
                if delay is None:
                    if error.code == 401:
                        self.blocked_reason = reason
                    raise Unavailable(reason) from None
                if attempt == 2 or self.waited + delay > self.max_wait:
                    reason += ", retry budget exhausted"
                    if throttled:
                        self.blocked_reason = reason
                    raise Unavailable(reason) from None
                self.waited += delay
                self.sleep(delay)
            except (URLError, OSError, IncompleteRead) as error:
                if isinstance(getattr(error, "reason", error), ssl.SSLCertVerificationError):
                    self.blocked_reason = "GitHub TLS certificate verification failed"
                    raise Unavailable(self.blocked_reason) from None
                delay = 2 ** attempt
                if attempt == 2 or self.waited + delay > self.max_wait:
                    self.blocked_reason = "GitHub connection failed, retry budget exhausted"
                    raise Unavailable(self.blocked_reason) from None
                self.waited += delay
                self.sleep(delay)
            except ValueError:
                raise Unavailable("Invalid GitHub JSON response") from None

    def object(self, endpoint):
        data, _ = self.get(f"{self.base}{endpoint}")
        if not isinstance(data, dict):
            raise Unavailable("Unexpected GitHub object response")
        return data

    def pages(self, endpoint, **params):
        url = f"{self.base}{endpoint}?{urlencode({'per_page': 100, **params})}"
        seen = set()
        while url:
            if url in seen:
                raise Unavailable("GitHub pagination repeated a page")
            seen.add(url)
            data, links = self.get(url)
            yield data
            link = NEXT_LINK.search(links)
            url = link[1] if link else None

    def rows(self, endpoint, **params):
        for page in self.pages(endpoint, **params):
            if not isinstance(page, list):
                raise Unavailable("Unexpected GitHub inventory response")
            yield from page


def nonnegative(value):
    if type(value) is not int or value < 0:
        raise ValueError("Invalid GitHub count")
    return value


def required_timestamp(value):
    result = timestamp(value)
    if result is None:
        raise ValueError("Missing GitHub timestamp")
    return result


def commit_inventory(api, branch):
    head = api.object(f"/branches/{quote(branch, safe='')}")["commit"]["sha"]
    if not SHA.fullmatch(head):
        raise ValueError("Invalid default branch SHA")
    commits = {}
    for row in api.rows("/commits", sha=head):
        sha = row["sha"]
        if not SHA.fullmatch(sha):
            raise ValueError("Invalid commit SHA")
        commits[sha] = {
            "at": required_timestamp(row["commit"]["committer"]["date"]),
            "merge": len(row["parents"]) > 1,
        }
    if head not in commits:
        raise Unavailable("Default branch tip missing from commit inventory")
    return {"branch": branch, "sha": head, "commits": commits}


LOCKFILES = {
    "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock",
    "bun.lock", "bun.lockb",
}
GENERATED = {
    "main/public/ai-summary.txt", "main/public/llms.txt", "main/public/portfolio.json",
    "main/public/sitemap.xml", "main/public/waffyAhmedResume.pdf",
}
GENERATED_DIRS = {"node_modules", "vendor", "dist", "build", "coverage"}


def excluded(path):
    parts = path.split("/")
    return (
        path in GENERATED or parts[-1] in LOCKFILES
        or bool(GENERATED_DIRS.intersection(parts[:-1]))
        or path.startswith("main/public/resume-preview")
    )


def read_churn(api, sha):
    raw = None
    files = {}
    for page in api.pages(f"/commits/{sha}"):
        if page["sha"] != sha:
            raise ValueError("Unexpected commit SHA")
        if raw is None:
            raw = {key: nonnegative(page["stats"][key]) for key in ("additions", "deletions")}
        for row in page["files"]:
            files[row["filename"]] = row
    if len(files) >= 3000:
        raise Unavailable("Commit file listing reached GitHub's 3000-file limit")
    if raw is None:
        raise Unavailable("GitHub omitted commit details")
    eligible = {key: 0 for key in raw}
    eligible_count = 0
    for path, row in files.items():
        if excluded(path) or excluded(row.get("previous_filename", path)):
            continue
        eligible_count += 1
        for key in eligible:
            eligible[key] += nonnegative(row[key])
    return {
        "raw": {**raw, "file_touches": len(files)},
        "eligible": {**eligible, "file_touches": eligible_count},
    }


def git_output(checkout, *args, stdin=None):
    env = {key: value for key, value in os.environ.items() if key not in ("GH_TOKEN", "GITHUB_TOKEN")}
    env.update(GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="", GIT_GRAFT_FILE=os.devnull)
    try:
        return subprocess.run(
            ["git", "--no-replace-objects", "-C", str(checkout), *args],
            input=stdin, capture_output=True, check=True, timeout=60,
            env=env,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        raise Unavailable("Could not read the pinned Git history from the local checkout") from None


def verify_git_history(checkout, inventory):
    if git_output(checkout, "rev-parse", "--is-shallow-repository").strip() != b"false":
        raise Unavailable("Bulk backfill requires a full Git checkout")
    history = git_output(checkout, "rev-list", "--timestamp", "--parents", inventory["sha"], "--")
    observed = {}
    for line in history.decode("ascii").splitlines():
        seconds, sha, *parents = line.split()
        observed[sha] = (int(seconds), len(parents) > 1)
    expected = {
        sha: (int(datetime.fromisoformat(commit["at"]).timestamp()), commit["merge"])
        for sha, commit in inventory["commits"].items()
    }
    if observed != expected:
        raise Unavailable("GitHub commit inventory does not match pinned local history")


def git_churn(checkout, shas):
    output = git_output(
        checkout, "-c", "diff.renameLimit=0", "diff-tree", "--stdin", "--root", "--always",
        "--numstat", "-z", "-r", "-M", "--no-ext-diff", "--no-textconv", "--diff-algorithm=myers",
        stdin=("\n".join(shas) + "\n").encode("ascii"),
    )
    records = iter(output.split(b"\0"))
    record = next(records)
    counts = {}
    for sha in shas:
        if record != sha.encode("ascii"):
            raise Unavailable("Git omitted a commit diff or returned it out of order")
        raw = dict.fromkeys(("additions", "deletions", "file_touches"), 0)
        eligible = raw.copy()
        record = next(records, b"")
        while b"\t" in record:
            additions, deletions, path = record.split(b"\t", 2)
            paths = [path] if path else [next(records, b""), next(records, b"")]
            if not all(paths):
                raise Unavailable("Invalid Git rename record")
            added, deleted = (0, 0) if (additions, deletions) == (b"-", b"-") else (
                nonnegative(int(additions)), nonnegative(int(deletions))
            )
            for totals in (raw, eligible) if not any(excluded(os.fsdecode(p)) for p in paths) else (raw,):
                totals["additions"] += added
                totals["deletions"] += deleted
                totals["file_touches"] += 1
            record = next(records, b"")
        counts[sha] = {"raw": raw, "eligible": eligible}
    if record or next(records, None) is not None or not output.endswith(b"\0"):
        raise Unavailable("Unexpected Git diff records")
    return counts


def pull_inventory(api, node_ids=None):
    pulls = {}
    for row in api.rows("/pulls", state="all", sort="created", direction="asc"):
        number = nonnegative(row["number"])
        state = row["state"]
        created = required_timestamp(row["created_at"])
        closed = required_timestamp(row["closed_at"]) if state == "closed" else None
        merged = timestamp(row["merged_at"])
        if state not in ("open", "closed") or (closed and closed < created) or (merged and not closed):
            raise ValueError("Invalid GitHub pull request state")
        if merged and merged < created:
            raise ValueError("Invalid GitHub pull request chronology")
        pulls[number] = {
            "created": created,
            "closed": closed,
            "merged": merged,
            "base": row["base"]["sha"],
            "head": row["head"]["sha"],
        }
        if node_ids is not None:
            node_ids[number] = row.get("node_id")
    return pulls


def pull_size(api, number, pull):
    detail = api.object(f"/pulls/{number}")
    if (
        timestamp(detail["merged_at"]) != pull["merged"]
        or detail["head"]["sha"] != pull["head"]
        or detail["base"]["sha"] != pull["base"]
    ):
        raise Unavailable("Merged PR revision changed during collection")
    return nonnegative(detail["additions"]) + nonnegative(detail["deletions"])


def issue_inventory(api, node_ids=None):
    issues = {}
    for row in api.rows("/issues", state="all", sort="created", direction="asc"):
        if "pull_request" in row:
            continue
        number = nonnegative(row["number"])
        issues[number] = {
            "created": required_timestamp(row["created_at"]),
            "closed": timestamp(row["closed_at"]),
            "updated": required_timestamp(row["updated_at"]),
            "state": row["state"],
        }
        if node_ids is not None:
            node_ids[number] = row.get("node_id")
    return issues


def issue_events(api, number, issue):
    events = {}
    for row in api.rows(f"/issues/{number}/events"):
        if row["event"] in ("closed", "reopened"):
            events[nonnegative(row["id"])] = [required_timestamp(row["created_at"]), row["event"]]
    ordered = [[event_id, *events[event_id]] for event_id in sorted(
        events, key=lambda event_id: (events[event_id][0], event_id)
    )]
    return validate_issue_events(ordered, issue)


def validate_issue_events(ordered, issue):
    state = "open"
    last_close = None
    previous_at = issue["created"]
    for _, at, event in ordered:
        if at < previous_at or (event == "closed") != (state == "open"):
            raise Unavailable("Issue timeline has inconsistent transitions")
        previous_at = at
        state = "closed" if event == "closed" else "open"
        if state == "closed":
            last_close = at
    if state != issue["state"]:
        raise Unavailable("Issue timeline does not match inventory state")
    if state == "closed":
        inventory_close = required_timestamp(issue["closed"])
        skew = datetime.fromisoformat(last_close) - datetime.fromisoformat(inventory_close)
        # GitHub can emit the close event one second after setting the issue's closed_at.
        if skew not in (timedelta(0), timedelta(seconds=1)):
            raise Unavailable("Issue timeline does not match inventory close timestamp")
    return ordered


def workflow_inventory(api):
    # Restart once if newly visible runs shift pagination during a walk.
    for _ in range(2):
        runs = walk_workflow_runs(api)
        if runs is not None:
            return runs
    raise Unavailable("GitHub workflow run count changed on both inventory walks")


def walk_workflow_runs(api):
    runs = {}
    total = None
    # GitHub caps filtered searches at 1,000 runs. Walk the unfiltered inventory.
    for page in api.pages("/actions/runs"):
        page_total = nonnegative(page["total_count"])
        if total is not None and total != page_total:
            return None
        total = page_total
        if not isinstance(page["workflow_runs"], list):
            raise ValueError("Invalid GitHub workflow inventory")
        for row in page["workflow_runs"]:
            run_id = nonnegative(row["id"])
            workflow_id = nonnegative(row["workflow_id"])
            attempt = nonnegative(row["run_attempt"])
            created = required_timestamp(row["created_at"])
            updated = required_timestamp(row["updated_at"])
            previous = runs.get(run_id)
            if previous is not None and (attempt, updated) <= (previous["attempt"], previous["updated"]):
                continue
            path = row["path"].split("@", 1)[0]
            completed = row["status"] == "completed"
            conclusion = row["conclusion"] or "unknown"
            if not STATE_LABEL.fullmatch(conclusion):
                conclusion = "unknown"
            started = timestamp(row.get("run_started_at"))
            duration = elapsed(started, updated) if completed and started and created <= started <= updated else None
            runs[run_id] = {
                "workflow_id": workflow_id, "path": path if WORKFLOW_PATH.fullmatch(path) else None,
                "created": created, "updated": updated, "attempt": attempt,
                "conclusion": conclusion if completed else None, "seconds": duration,
            }
    if total != len(runs):
        raise Unavailable("GitHub workflow run count changed or pagination was incomplete")
    return runs


def release_inventory(api):
    return {
        nonnegative(row["id"]): {
            "published": required_timestamp(row["published_at"]),
            "deployment_provenance": bool(DEPLOY_RELEASE.fullmatch(row["tag_name"])),
        }
        for row in api.rows("/releases") if not row["draft"]
    }


def deployment_inventory(api, node_ids=None):
    deployments = {}
    for row in api.rows("/deployments"):
        key = nonnegative(row["id"])
        deployments[key] = required_timestamp(row["created_at"])
        if node_ids is not None:
            node_ids[key] = row.get("node_id")
    return deployments


def deployment_state(api, deployment_id):
    latest = None
    state = "unreported"
    for row in api.rows(f"/deployments/{deployment_id}/statuses"):
        revision = (required_timestamp(row["created_at"]), nonnegative(row["id"]))
        if latest is None or revision > latest:
            latest = revision
            state = row["state"]
            if not STATE_LABEL.fullmatch(state):
                raise ValueError("Invalid GitHub deployment state")
    return state


def bulk_reader(keys, load, decode=lambda key, value: value):
    values = {}
    for offset in range(0, len(keys), DETAIL_BATCH):
        batch = keys[offset:offset + DETAIL_BATCH]
        try:
            values.update(load(batch))
        except Unavailable as error:
            values.update(dict.fromkeys(batch, error))
        except (KeyError, ValueError, TypeError):
            values.update(dict.fromkeys(batch, Unavailable("Invalid bulk detail data")))

    def read(key):
        value = values[key]
        if isinstance(value, Unavailable):
            raise Unavailable(str(value))
        return decode(key, value)

    return read


def graph_reader(api, keys, node_ids, kind, fields, decode):
    counts = Counter(node_id for node_id in node_ids.values() if isinstance(node_id, str) and node_id)

    def load(batch):
        nodes = {}
        valid = []
        for key in batch:
            node_id = node_ids[key]
            if not isinstance(node_id, str) or counts[node_id] != 1:
                nodes[key] = Unavailable("Missing or duplicate GitHub node ID")
            else:
                valid.append(key)
        if valid:
            ids = [node_ids[key] for key in valid]
            for key, node_id, node in zip(valid, ids, api.nodes(ids, fields), strict=True):
                if not isinstance(node, dict) or node.get("id") != node_id or node.get("__typename") != kind:
                    node = Unavailable("Missing or mismatched GitHub GraphQL node")
                nodes[key] = node
        return nodes

    return bulk_reader(keys, load, decode)


def graph_pull_size(number, pull, node):
    if (
        nonnegative(node["number"]) != number
        or required_timestamp(node["mergedAt"]) != pull["merged"]
        or node["headRefOid"] != pull["head"]
        or node["baseRefOid"] != pull["base"]
    ):
        raise Unavailable("Merged PR revision changed during collection")
    return nonnegative(node["additions"]) + nonnegative(node["deletions"])


def graph_issue_events(api, number, issue, node):
    if nonnegative(node["number"]) != number:
        raise Unavailable("Issue timeline does not match inventory identity")
    timeline = node["timelineItems"]
    rows = timeline["nodes"]
    total = nonnegative(timeline["totalCount"])
    has_more = total > 100
    if (
        not isinstance(rows, list) or len(rows) != min(total, 100)
        or timeline["pageInfo"]["hasNextPage"] is not has_more
    ):
        raise Unavailable("Incomplete GitHub GraphQL issue timeline")
    if has_more:
        events = issue_events(api, number, issue)
        if len(events) != total:
            raise Unavailable("Issue timeline changed or REST pagination was incomplete")
        return events

    events = []
    node_ids = set()
    close_ids = set()
    for row in rows:
        node_id = row["id"]
        if not isinstance(node_id, str) or not node_id or node_id in node_ids:
            raise Unavailable("Invalid GitHub GraphQL issue event ID")
        node_ids.add(node_id)
        at = required_timestamp(row["createdAt"])
        kind = row["__typename"]
        if kind == "ClosedEvent":
            # Report samples use the numeric event ID from GitHub's permalink.
            match = re.fullmatch(
                rf"https://github\.com/{re.escape(api.repo)}/issues/{number}#event-([1-9][0-9]*)",
                row["url"], re.IGNORECASE | re.ASCII,
            )
            if not match or (event_id := int(match[1])) in close_ids:
                raise Unavailable("Invalid GitHub issue closure URL")
            close_ids.add(event_id)
            events.append([event_id, at, "closed"])
        elif kind == "ReopenedEvent":
            events.append([node_id, at, "reopened"])
        else:
            raise Unavailable("Unexpected GitHub GraphQL issue event")
    return validate_issue_events(events, issue)


def graph_deployment_state(_key, node):
    status = node["latestStatus"]
    if status is None:
        return "unreported"
    state = status["state"]
    if not isinstance(state, str) or not STATE_LABEL.fullmatch(state.lower()):
        raise ValueError("Invalid GitHub deployment state")
    return state.lower()


ALERT_RESOLUTIONS = {"fixed": "fixed_at", "dismissed": "dismissed_at", "auto_dismissed": "auto_dismissed_at"}
ALERT_SEVERITIES = {"critical", "high", "medium", "low", "error", "warning", "note"}


def alert_inventory(api, endpoint):
    alerts = {}
    for row in api.rows(endpoint, sort="created", direction="asc"):
        number = nonnegative(row["number"])
        updated = timestamp(row.get("updated_at"))
        if endpoint == "/code-scanning/alerts":
            rule = row["rule"]
            severity = rule.get("security_severity_level") or rule.get("severity")
        else:
            severity = row["security_vulnerability"].get("severity") or row["security_advisory"].get("severity")
        created = required_timestamp(row["created_at"])
        state = row["state"]
        resolved = None
        if state != "open":
            resolved = timestamp(row.get(ALERT_RESOLUTIONS[state]))
            if resolved is not None and resolved < created:
                resolved = None
        alert = {
            "created": created, "updated": updated, "state": state, "resolved": resolved,
            "severity": severity if severity in ALERT_SEVERITIES else "unknown",
        }
        previous = alerts.get(number)
        if previous is not None and alert != previous:
            # Code scanning records can omit updated_at. Conflicting rows then have no reliable order.
            if updated is None or previous["updated"] is None or updated == previous["updated"]:
                raise Unavailable("GitHub alert changed during pagination")
            if updated < previous["updated"]:
                continue
        alerts[number] = alert
    return alerts


def collect(api, cache, as_of, *, skip_dependabot=False, bulk_checkout=None):
    coverage = {}
    repository_created_at = None
    bulk = bulk_checkout is not None
    pull_ids = {} if bulk else None
    issue_ids = {} if bulk else None
    deployment_ids = {} if bulk else None

    def read_commits(api):
        nonlocal repository_created_at
        metadata = api.object("")
        repository_created_at = required_timestamp(metadata["created_at"])
        commits = commit_inventory(api, metadata["default_branch"])
        if bulk:
            verify_git_history(bulk_checkout, commits)
        return commits

    def inventory(name, load):
        try:
            rows = load(api)
        except (Unavailable, KeyError, ValueError, TypeError) as error:
            coverage[name] = {"status": "unavailable", "expected": None, "collected": 0,
                              "reason": str(error) if isinstance(error, Unavailable) else "Invalid GitHub data"}
            return None
        count = len(rows["commits"] if name == "commits" else rows)
        coverage[name] = {"status": "complete", "expected": count, "collected": count, "reason": None}
        return rows

    def details(name, keys, revision, read, *, preload=None):
        if keys is None:
            coverage[name] = {"status": "unavailable", "expected": None, "collected": 0,
                              "reason": "Inventory unavailable"}
            return None
        if bulk:
            read = preload(keys)
            revision = None
        previous = cache.get(name, {}) if revision is not None else {}
        current = {}
        reasons = defaultdict(int)
        forbidden = False
        for key in keys:
            cached = previous.get(str(key))
            signature = revision(key) if revision is not None else None
            if signature is not None and cached is not None and cached["revision"] == signature:
                current[str(key)] = cached
                continue
            if forbidden and not bulk:
                reasons["GitHub HTTP 403"] += 1
                continue
            try:
                value = read(key)
                current[str(key)] = {"revision": signature, "value": value}
            except (Unavailable, KeyError, ValueError, TypeError) as error:
                reason = str(error) if isinstance(error, Unavailable) else "Invalid GitHub data"
                reasons[reason] += 1
                forbidden = reason == "GitHub HTTP 403"
        if revision is not None:
            cache[name] = current
        coverage[name] = {
            "status": "complete" if len(current) == len(keys) else "partial" if current else "unavailable",
            "expected": len(keys),
            "collected": len(current),
            "reason": "; ".join(f"{reason} ({count})" for reason, count in sorted(reasons.items())) or None,
        }
        return {key: current[str(key)]["value"] for key in keys if str(key) in current}

    commits = inventory("commits", read_commits)
    pulls = inventory("pull_requests", lambda api: pull_inventory(api, pull_ids))
    issues = inventory("issues", lambda api: issue_inventory(api, issue_ids))
    workflow_runs = inventory("workflow_runs", workflow_inventory)
    if workflow_runs:
        coverage["workflow_runs"]["earliest_at"] = min(run["created"] for run in workflow_runs.values())
    releases = inventory("releases", release_inventory)
    deployments = inventory("deployments", lambda api: deployment_inventory(api, deployment_ids))
    alerts = {}
    for name, endpoint in (("code_scanning", "/code-scanning/alerts"), ("dependabot", "/dependabot/alerts")):
        if name == "dependabot" and skip_dependabot:
            coverage[name] = {"status": "not_collected", "expected": None, "collected": 0,
                              "reason": "Dependabot collection was disabled for this run"}
            alerts[name] = None
            continue
        rows = inventory(name, lambda api: alert_inventory(api, endpoint))
        alerts[name] = rows
        undated = sum(row["state"] != "open" and row["resolved"] is None for row in (rows or {}).values())
        if undated:
            coverage[name].update(
                status="partial", collected=len(rows) - undated,
                reason=f"{undated} closed alerts without a usable resolution timestamp",
            )
    churn = details(
        "commit_churn",
        None if commits is None else [
            sha for sha, commit in commits["commits"].items()
            if not commit["merge"] and commit["at"] < as_of
        ],
        lambda sha: sha,
        lambda sha: read_churn(api, sha),
        preload=lambda keys: bulk_reader(keys, lambda batch: git_churn(bulk_checkout, batch)),
    )
    sizes = details(
        "merged_pr_size",
        None if pulls is None else [
            number for number, pull in pulls.items() if pull["merged"] and pull["merged"] < as_of
        ],
        lambda number: [pulls[number][key] for key in ("merged", "base", "head")],
        lambda number: pull_size(api, number, pulls[number]),
        preload=lambda keys: graph_reader(
            api, keys, pull_ids, "PullRequest", PULL_FIELDS,
            lambda number, node: graph_pull_size(number, pulls[number], node),
        ),
    )
    events = details(
        "issue_lifecycle",
        None if issues is None else [number for number, issue in issues.items() if issue["created"] < as_of],
        lambda number: issues[number] if issues[number]["updated"] < as_of else None,
        lambda number: issue_events(api, number, issues[number]),
        preload=lambda keys: graph_reader(
            api, keys, issue_ids, "Issue", ISSUE_FIELDS,
            lambda number, node: graph_issue_events(api, number, issues[number], node),
        ),
    )
    deployment_states = details(
        "deployment_states",
        None if deployments is None else sorted(
            (key for key, created in deployments.items() if created < as_of),
            key=lambda key: (deployments[key], key), reverse=True,
        ),
        None,
        lambda key: deployment_state(api, key),
        preload=lambda keys: graph_reader(
            api, keys, deployment_ids, "Deployment", DEPLOYMENT_FIELDS, graph_deployment_state,
        ),
    )
    activity = {
        "workflow_runs": workflow_runs, "releases": releases, "deployments": deployments,
        "deployment_states": deployment_states, "alerts": alerts,
    }
    return repository_created_at, commits, pulls, issues, churn, sizes, events, activity, coverage


def require_private(path, kind, fd=None):
    info = path.lstat() if fd is None else os.fstat(fd)
    if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise Unavailable(f"Expected owner-only access to {path}")
    if sys.platform != "darwin":
        return
    if fd is not None:
        require_no_macos_acl(path, fd)
        return
    opened = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        require_private(path, kind, opened)
    finally:
        os.close(opened)


def require_no_macos_acl(path, fd):
    # Darwin's ACLs can grant access beyond mode bits, including by inheritance.
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    libc.acl_get_fd.argtypes = [ctypes.c_int]
    libc.acl_get_fd.restype = ctypes.c_void_p
    libc.acl_free.argtypes = [ctypes.c_void_p]
    libc.acl_free.restype = ctypes.c_int
    ctypes.set_errno(0)
    acl = libc.acl_get_fd(fd)
    if acl is not None:
        libc.acl_free(acl)
        raise Unavailable(f"Expected owner-only access without a macOS ACL to {path}")
    # With an open descriptor, Darwin uses ENOENT to report an absent ACL.
    if ctypes.get_errno() != errno.ENOENT:
        raise Unavailable(f"Could not verify macOS ACL for {path}")


def inside_worktree(path):
    return path == ROOT or ROOT in path.parents or any((p / ".git").exists() for p in (path, *path.parents))


def read_ai_usage(path, repo):
    try:
        requested = path.expanduser().absolute()
        # Resolve parent aliases without following a symlink at the file itself.
        path = requested.parent.resolve() / requested.name
        if inside_worktree(Path(os.path.normpath(requested))) or inside_worktree(path):
            raise InvalidUsage("use a private AI usage file outside Git worktrees")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            require_private(path, stat.S_ISREG, stream.fileno())
            if os.fstat(stream.fileno()).st_nlink != 1:
                raise InvalidUsage("AI usage file must have a single filesystem link")
            contents = stream.read(MAX_BYTES + 1)
    except InvalidUsage:
        raise
    except (OSError, RuntimeError, Unavailable, ValueError):
        raise InvalidUsage("could not open an owner-only regular AI usage file without a symlink or macOS ACL") from None
    return parse_usage(contents, repo)


def prepare_output(path):
    # Resolve for the checkout check and use the resolved path for all writes.
    path = path.expanduser().resolve()
    if inside_worktree(path):
        raise Unavailable("Use a private output directory outside Git worktrees.")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    require_private(path, stat.S_ISDIR)
    return path


def write_file(path, contents):
    with path.open("x", encoding="utf-8") as stream:
        require_private(path, stat.S_ISREG, stream.fileno())
        stream.write(contents)


def load_cache(directory, repo, backfill):
    path = directory / "cache.json"
    if backfill or not path.exists():
        return {}
    require_private(path, stat.S_ISREG)
    with path.open(encoding="utf-8") as stream:
        cache = json.load(stream)
    if cache.get("version") != CACHE_VERSION or cache.get("repository") != repo:
        return {}
    return cache["data"]


def publish(directory, repo, cache, report):
    # Readers can resolve current once to consume a matching pair.
    require_private(directory, stat.S_ISDIR)
    snapshot = Path(tempfile.mkdtemp(prefix="snapshot-", dir=directory))
    cache_temp = snapshot / "cache.json"
    link_temp = directory / f".{snapshot.name}-current"
    try:
        require_private(snapshot, stat.S_ISDIR)
        write_file(snapshot / "report.json", json.dumps(report, indent=2) + "\n")
        write_file(snapshot / "report.md", render_markdown(report))
        if cache is not None:
            write_file(cache_temp, json.dumps({"version": CACHE_VERSION, "repository": repo, "data": cache}) + "\n")
        link_temp.symlink_to(snapshot.name, target_is_directory=True)
        if cache is not None:
            os.replace(cache_temp, directory / "cache.json")
        os.replace(link_temp, directory / "current")
    except Exception:
        link_temp.unlink(missing_ok=True)
        shutil.rmtree(snapshot)
        raise


def append_actions_file(variable, content):
    if path := os.environ.get(variable):
        try:
            with Path(path).open("a", encoding="utf-8") as output:
                output.write(content)
        except OSError:
            pass  # Actions metadata must not change the collector's exit status.


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=PORTFOLIO_REPO, help="GitHub owner/name")
    parser.add_argument("--output-dir", type=Path, default=Path.home() / ".local/state/personalwebsite-engineering")
    parser.add_argument("--backfill", action="store_true", help="Re-read all details from GitHub")
    parser.add_argument("--bulk", action="store_true", help="Use local Git history and batched GitHub details for a backfill")
    parser.add_argument("--max-wait", type=int, default=60, help="Total retry sleep budget in seconds")
    parser.add_argument("--max-requests", type=int, default=4000, help="Total GitHub HTTP request budget")
    parser.add_argument("--write-request-summary", action="store_true",
                        help="Append GitHub request usage to GITHUB_STEP_SUMMARY")
    parser.add_argument("--warn-at-requests", type=int,
                        help="Flag request usage at or above this threshold in Actions metadata")
    parser.add_argument("--skip-dependabot", action="store_true", help="Mark Dependabot alerts as not collected")
    parser.add_argument("--ai-usage-file", type=Path, help="Import a private, sanitized AI usage JSON snapshot locally")
    args = parser.parse_args()
    if not REPO_NAME.fullmatch(args.repo) or args.repo.split("/")[1] in (".", ".."):
        parser.error("--repo must be a GitHub owner/name")
    if args.max_wait < 0:
        parser.error("--max-wait must be nonnegative")
    if args.max_requests <= 0:
        parser.error("--max-requests must be positive")
    if args.warn_at_requests is not None:
        if not args.write_request_summary:
            parser.error("--warn-at-requests requires --write-request-summary")
        if not 1 <= args.warn_at_requests <= args.max_requests:
            parser.error("--warn-at-requests must be between 1 and --max-requests")
    if args.bulk and not args.backfill:
        parser.error("--bulk requires --backfill")
    ai_usage = None
    if args.ai_usage_file is not None:
        if os.environ.get("GITHUB_ACTIONS", "").lower() == "true":
            parser.error("--ai-usage-file is local only")
        try:
            ai_usage = read_ai_usage(args.ai_usage_file, args.repo)
        except InvalidUsage as error:
            parser.error(str(error))
    os.umask(0o077)
    api = None
    try:
        api = GitHub(args.repo, read_token(), args.max_wait, max_requests=args.max_requests)
        directory = prepare_output(args.output_dir)
        lock_path = directory / ".lock"
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(lock_fd, "w") as lock:
            require_private(lock_path, stat.S_ISREG, lock.fileno())
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Unavailable("Another collection is using this directory.") from None
            cache = load_cache(directory, args.repo, args.backfill)
            as_of = timestamp(datetime.now(UTC).isoformat(timespec="seconds"))
            data = collect(
                api, cache, as_of, skip_dependabot=args.skip_dependabot,
                bulk_checkout=ROOT if args.bulk else None,
            )
            collected_at = timestamp(datetime.now(UTC).isoformat(timespec="seconds"))
            report = build_report(args.repo, as_of, *data, collected_at=collected_at)
            if ai_usage is not None:
                _, _, pulls, issues, *_ = data
                report["schema_version"] = 3
                report["ai_usage"] = build_ai_usage(report, ai_usage, pulls, issues)
            publish(directory, args.repo, None if args.bulk else cache, report)
        print(f"Report published locally to {directory / 'current'}")
        incomplete = [
            name for name, item in data[-1].items() if item["status"] not in ("complete", "not_collected")
        ]
        if incomplete:
            print(f"Incomplete GitHub coverage: {', '.join(incomplete)}", file=sys.stderr)
            return 3
    except (Unavailable, OSError, ValueError, KeyError, TypeError) as error:
        print(f"Engineering report failed: {error}", file=sys.stderr)
        return 1
    finally:
        if args.write_request_summary and api is not None:
            summary = f"\n**{api.requests} / {api.max_requests}** GitHub API requests used.\n"
            if args.warn_at_requests is not None and api.requests >= args.warn_at_requests:
                summary += f"\n**Warning**\n\nThe engineering report reached the {args.warn_at_requests}-request threshold.\n"
                append_actions_file("GITHUB_OUTPUT", "request_warning=true\n")
            append_actions_file("GITHUB_STEP_SUMMARY", summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())
