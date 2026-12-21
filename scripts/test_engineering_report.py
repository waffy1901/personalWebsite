"""Fixture coverage for the private engineering activity report."""

from contextlib import nullcontext, redirect_stderr, redirect_stdout
from email.message import Message
from functools import partial
from http.client import HTTPResponse
import io
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from engineering_ai_usage import InvalidUsage, MAX_BYTES, build_ai_usage, parse_usage
from engineering_metrics import PORTFOLIO_REPO, build_report, distribution, render_markdown, timestamp
from engineering_report import (
    API, GitHub, Unavailable, collect, git_churn, issue_events, main, prepare_output, read_churn,
    verify_git_history, workflow_inventory,
)


SHA_A = "a" * 40
SHA_B = "b" * 40
REPO = "owner/repo"
AS_OF = "2026-02-03T12:00:00Z"
NEW_INVENTORIES = ["/actions/runs", "/releases", "/deployments", "/code-scanning/alerts", "/dependabot/alerts"]
INVENTORIES = ["", "/branches/main", "/commits", "/pulls", "/issues", *NEW_INVENTORIES]


def at(day, hour=0, month=2):
    return f"2026-{month:02d}-{day:02d}T{hour:02d}:00:00Z"


def run(run_id, created, **changes):
    return {
        "id": run_id, "workflow_id": 40, "path": ".github/workflows/check.yml@main",
        "run_attempt": 1, "status": "completed", "conclusion": "success",
        "created_at": created, "run_started_at": created, "updated_at": created,
        **changes,
    }


class Fixture:
    def __init__(self):
        self.calls = []
        self.head = SHA_B
        self.commits = [
            {"sha": SHA_A, "commit": {"committer": {"date": at(31, 23, 1)}}, "parents": []},
            {"sha": SHA_B, "commit": {"committer": {"date": at(1)}}, "parents": [{}, {}]},
        ]
        self.prs = [
            {"number": 1, "state": "closed", "created_at": at(31, 23, 1), "merged_at": at(1), "closed_at": at(1),
             "base": {"sha": SHA_A}, "head": {"sha": SHA_B}},
            {"number": 2, "state": "closed", "created_at": at(1), "merged_at": None, "closed_at": at(2),
             "base": {"sha": SHA_A}, "head": {"sha": SHA_B}},
            {"number": 3, "state": "open", "created_at": at(1), "merged_at": None, "closed_at": None,
             "base": {"sha": SHA_A}, "head": {"sha": SHA_B}},
        ]
        self.issue = {"number": 4, "created_at": at(31, 22, 1), "closed_at": at(2, 2),
                      "updated_at": at(2, 2), "state": "closed"}
        self.more_issues = []
        self.events = [
            {"id": 20, "event": "closed", "created_at": at(1)},
            {"id": 21, "event": "reopened", "created_at": at(2)},
            {"id": 22, "event": "closed", "created_at": at(2, 2)},
        ]
        self.workflow_pages = [{"total_count": 0, "workflow_runs": []}]
        self.releases = []
        self.deployments = []
        self.deployment_states = {}
        self.code_scanning = []
        self.dependabot = []
        self.fail = set()

    def call(self, endpoint):
        self.calls.append(endpoint)
        if endpoint in self.fail:
            raise Unavailable("Fixture source missing")

    def object(self, endpoint):
        self.call(endpoint)
        return {
            "": {"default_branch": "main", "created_at": at(31, 22, 1)},
            "/branches/main": {"commit": {"sha": self.head}},
            "/pulls/1": {**self.prs[0], "additions": 11, "deletions": 2},
        }[endpoint]

    def rows(self, endpoint, **params):
        self.call(endpoint)
        if endpoint == "/commits":
            assert params["sha"] == self.head
        yield from {
            "/commits": self.commits + self.commits[:1],
            "/pulls": self.prs + self.prs[:1],
            "/issues": [{"number": 1, "pull_request": {}}, self.issue, self.issue, *self.more_issues],
            "/issues/4/events": list(reversed(self.events)) + self.events[:1],
            "/releases": self.releases,
            "/deployments": self.deployments,
            "/code-scanning/alerts": self.code_scanning,
            "/dependabot/alerts": self.dependabot,
            **{f"/deployments/{key}/statuses": rows for key, rows in self.deployment_states.items()},
        }[endpoint]

    def pages(self, endpoint, **params):
        self.call(endpoint)
        if endpoint == "/actions/runs":
            assert not params
            yield from self.workflow_pages
            return
        assert endpoint == f"/commits/{SHA_A}"
        yield {
            "sha": SHA_A, "stats": {"additions": 17, "deletions": 4},
            "files": [
                {"filename": "a.js", "additions": 5, "deletions": 4},
                {"filename": "vendor/x.js", "additions": 2, "deletions": 0},
                {"filename": "package-lock.json", "additions": 3, "deletions": 0},
            ],
        }
        yield {"sha": SHA_A, "files": [
            {"filename": "main/public/portfolio.json", "additions": 5, "deletions": 0},
            {"filename": "relocated.js", "previous_filename": "vendor/old.js", "additions": 2, "deletions": 0},
        ]}


class BulkFixture(Fixture):
    repo = REPO

    def __init__(self):
        super().__init__()
        self.prs[0]["node_id"] = "pull-1"
        self.issue["node_id"] = "issue-4"
        self.deployments = [{"id": 10, "node_id": "deployment-10", "created_at": at(1)}]
        self.deployment_states = {10: [{"id": 101, "state": "success", "created_at": at(2)}]}
        self.batches = []
        self.graph = {
            "pull-1": self.pull_node(self.prs[0]),
            "issue-4": {"id": "issue-4", "__typename": "Issue", "number": 4,
                        "timelineItems": self.timeline(self.events)},
            "deployment-10": {"id": "deployment-10", "__typename": "Deployment",
                              "latestStatus": {"state": "SUCCESS"}},
        }

    @staticmethod
    def pull_node(pull):
        return {
            "id": pull["node_id"], "__typename": "PullRequest", "number": pull["number"],
            "mergedAt": pull["merged_at"], "baseRefOid": pull["base"]["sha"], "headRefOid": pull["head"]["sha"],
            "additions": 11, "deletions": 2,
        }

    @staticmethod
    def timeline(events):
        nodes = []
        for event in events[:100]:
            closed = event["event"] == "closed"
            row = {
                "id": f"opaque-{event['id']}", "createdAt": event["created_at"],
                "__typename": "ClosedEvent" if closed else "ReopenedEvent",
            }
            if closed:
                row["url"] = f"https://github.com/{REPO}/issues/4#event-{event['id']}"
            nodes.append(row)
        return {"totalCount": len(events), "pageInfo": {"hasNextPage": len(events) > 100}, "nodes": nodes}

    def nodes(self, ids, _fields):
        self.call("/graphql")
        self.batches.append(ids)
        return [self.graph.get(node_id) for node_id in ids]


class Response(io.BytesIO):
    def __init__(self, data, headers=None):
        super().__init__(json.dumps(data).encode())
        self.headers = headers or {}


def http_error(code, **headers):
    message = Message()
    for name, value in headers.items():
        message[name] = value
    return HTTPError(API, code, "fixture", message, io.BytesIO(b"fixture"))


def clipped_response(*, forbidden=False, retry_after=None, chunked=True):
    if forbidden:
        wire = b"HTTP/1.1 403 Forbidden\r\n"
        if retry_after is not None:
            wire += f"Retry-After: {retry_after}\r\n".encode()
        wire += b"Transfer-Encoding: chunked\r\n\r\n2000\r\n" if chunked else b"Content-Length: 80\r\n\r\n"
        wire += b'{"message":"clipped'
    else:
        wire = b'HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n{"clipped'
    response = HTTPResponse(SimpleNamespace(makefile=lambda *_: io.BytesIO(wire)))
    response.begin()
    if forbidden:
        raise HTTPError(API, response.status, response.reason, response.headers, response)
    return response


class GitHubTests(unittest.TestCase):
    def test_graphql_shares_request_and_retry_budget_with_rest(self):
        responses = iter([http_error(502), Response({"data": {"nodes": [{"id": "fixture-id"}]}})])
        requests, waits = [], []

        def open_response(request, **kwargs):
            requests.append(request)
            response = next(responses)
            if isinstance(response, HTTPError):
                raise response
            return response

        github = GitHub(REPO, "fixture", opener=open_response, sleep=waits.append, max_requests=2)
        self.assertEqual(github.nodes(["fixture-id"], "... on Issue { number }"), [{"id": "fixture-id"}])
        self.assertEqual(waits, [1])
        for request in requests:
            self.assertEqual((request.full_url, request.get_method()), (f"{API}/graphql", "POST"))
            self.assertEqual(json.loads(request.data)["variables"], {"ids": ["fixture-id"]})
        with self.assertRaisesRegex(Unavailable, "request budget exhausted"):
            github.object("")

    def test_graphql_rejects_errors_and_truncated_nodes(self):
        for payload, reason in (
            ({"data": {"nodes": [{"id": "fixture-id"}]}, "errors": [{"message": "private diagnostic"}]},
             "GitHub GraphQL query failed"),
            ({"data": {"nodes": []}}, "Incomplete GitHub GraphQL response"),
        ):
            with self.subTest(reason=reason):
                github = GitHub(REPO, "fixture", opener=lambda *args, **kwargs: Response(payload))
                with self.assertRaisesRegex(Unavailable, f"^{reason}$"):
                    github.nodes(["fixture-id"], "... on Issue { number }")

    def test_pagination_keeps_params_and_rejects_off_origin(self):
        requests = []
        second = f"{API}/repositories/123/commits?page=2"

        def open_response(request, **kwargs):
            requests.append(request)
            next_url = second if len(requests) == 1 else "https://evil.invalid/token"
            return Response([len(requests)], {"Link": f'<{next_url}>; rel="next"'})

        github = GitHub(REPO, "fixture-secret", opener=open_response)
        with self.assertRaisesRegex(Unavailable, "left the API origin"):
            list(github.rows("/commits", sha=SHA_A))
        self.assertEqual(len(requests), 2)
        self.assertIn(f"sha={SHA_A}", requests[0].full_url)
        self.assertIn("per_page=100", requests[0].full_url)
        self.assertEqual(requests[1].full_url, second)
        self.assertEqual(requests[1].get_header("Authorization"), "Bearer fixture-secret")

    def test_pagination_rejects_loop(self):
        def open_response(request, **kwargs):
            return Response([1], {"Link": f'<{request.full_url}>; rel="next"'})

        github = GitHub(REPO, "fixture", opener=open_response)
        with self.assertRaisesRegex(Unavailable, "repeated a page"):
            list(github.rows("/issues"))

    def test_workflow_pages_use_unfiltered_inventory_and_keep_latest_attempt(self):
        requests = []
        second = f"{API}/repositories/123/actions/runs?per_page=100&page=2"
        original = run(101, at(1), conclusion="failure", updated_at=at(1, 1))
        rerun = {**original, "run_attempt": 2, "conclusion": "success",
                 "run_started_at": at(2), "updated_at": at(2, 2)}

        def open_response(request, **kwargs):
            requests.append(request.full_url)
            if len(requests) == 1:
                return Response({"total_count": 2, "workflow_runs": [rerun]}, {"Link": f'<{second}>; rel="next"'})
            return Response({"total_count": 2, "workflow_runs": [original, run(102, at(2))]})

        github = GitHub(REPO, "fixture", opener=open_response)
        runs = workflow_inventory(github)
        self.assertEqual(requests, [f"{API}/repos/{REPO}/actions/runs?per_page=100", second])
        self.assertEqual(set(runs), {101, 102})
        self.assertEqual(runs[101]["attempt"], 2)
        self.assertEqual(runs[101]["seconds"], 7200)
        self.assertEqual(runs[101]["conclusion"], "success")

    def test_workflow_inventory_restarts_from_page_one_and_discards_stale_rows(self):
        first = f"{API}/repos/{REPO}/actions/runs?per_page=100"
        second = f"{API}/repositories/123/actions/runs?per_page=100&page=2"
        third = f"{API}/repositories/123/actions/runs?per_page=100&page=3"
        responses = iter([
            Response({"total_count": 2, "workflow_runs": [run(999, at(1))]},
                     {"Link": f'<{second}>; rel="next"'}),
            Response({"total_count": 3, "workflow_runs": [run(998, at(1))]},
                     {"Link": f'<{third}>; rel="next"'}),
            Response({"total_count": 3, "workflow_runs": [run(103, at(2)), run(102, at(2))]},
                     {"Link": f'<{second}>; rel="next"'}),
            Response({"total_count": 3, "workflow_runs": [run(101, at(1))]}),
        ])
        requests = []

        def open_response(request, **kwargs):
            requests.append(request.full_url)
            return next(responses)

        github = GitHub(REPO, "fixture", opener=open_response, max_requests=4)
        self.assertEqual(set(workflow_inventory(github)), {101, 102, 103})
        self.assertEqual(requests, [first, second, first, second])
        self.assertEqual(github.requests, 4)

    def test_workflow_inventory_stops_on_second_change_or_request_budget(self):
        second = f"{API}/repositories/123/actions/runs?per_page=100&page=2"
        for budget, expected_requests, reason in (
            (10, 4, "count changed on both inventory walks"),
            (2, 2, "request budget exhausted"),
        ):
            with self.subTest(budget=budget):
                totals = iter([2, 3, 3, 4])

                def open_response(request, **kwargs):
                    return Response({"total_count": next(totals), "workflow_runs": []},
                                    {"Link": f'<{second}>; rel="next"'})

                github = GitHub(REPO, "fixture", opener=open_response, max_requests=budget)
                with self.assertRaisesRegex(Unavailable, reason):
                    workflow_inventory(github)
                self.assertEqual(github.requests, expected_requests)

    def test_workflow_inventory_does_not_restart_for_malformed_rows_or_api_error(self):
        for response, failure in (
            (Response({"total_count": 1, "workflow_runs": [run(None, at(1))]}), ValueError),
            (http_error(404), Unavailable),
        ):
            with self.subTest(failure=failure):
                def open_response(request, **kwargs):
                    if isinstance(response, HTTPError):
                        raise response
                    return response

                github = GitHub(REPO, "fixture", opener=open_response)
                with self.assertRaises(failure):
                    workflow_inventory(github)
                self.assertEqual(github.requests, 1)

    def test_alert_pagination_follows_cursor_links(self):
        requests = []
        endpoint = "/dependabot/alerts"
        second = f"{API}/repositories/123{endpoint}?after=next-cursor"

        def open_response(request, **kwargs):
            requests.append(request.full_url)
            if len(requests) == 1:
                return Response([{"number": 1}], {"Link": f'<{second}>; rel="next"'})
            return Response([{"number": 2}])

        github = GitHub(REPO, "fixture", opener=open_response)
        self.assertEqual(list(github.rows(endpoint)), [{"number": 1}, {"number": 2}])
        self.assertEqual(requests, [f"{API}/repos/{REPO}{endpoint}?per_page=100", second])

    def test_request_budget_bounds_retries_and_later_pages(self):
        requests = []
        waits = []

        def open_response(request, **kwargs):
            requests.append(request.full_url)
            if len(requests) == 1:
                raise http_error(502)
            return Response([1], {"Link": f'<{API}/repositories/123/issues?page=2>; rel="next"'})

        github = GitHub(REPO, "fixture", opener=open_response, sleep=waits.append, max_requests=2)
        with self.assertRaisesRegex(Unavailable, "request budget exhausted"):
            list(github.rows("/issues"))
        with self.assertRaisesRegex(Unavailable, "request budget exhausted"):
            github.object("")
        self.assertEqual(waits, [1])
        self.assertEqual(requests, [f"{API}/repos/{REPO}/issues?per_page=100"] * 2)

    def test_retry_after_and_primary_reset(self):
        responses = iter([
            http_error(429, **{"Retry-After": "3"}),
            http_error(403, **{"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "104"}),
            Response({}),
        ])
        waits = []

        def open_response(request, **kwargs):
            result = next(responses)
            if isinstance(result, Exception):
                raise result
            return result

        github = GitHub(REPO, "fixture", opener=open_response, sleep=waits.append, now=lambda: 100)
        self.assertEqual(github.object(""), {})
        self.assertEqual(waits, [3, 5])

    def test_global_throttle_auth_and_tls_exhaustion(self):
        examples = [
            (http_error(429, **{"Retry-After": "120"}), "retry budget"),
            (http_error(401), "HTTP 401"),
            (URLError(ssl.SSLCertVerificationError()), "TLS certificate"),
        ]
        for error, message in examples:
            with self.subTest(message=message):
                calls = []

                def fail(request, **kwargs):
                    calls.append(request)
                    raise error

                github = GitHub(REPO, "fixture", opener=fail, sleep=lambda _: self.fail("should not sleep"))
                for path in ("", "/pulls"):
                    with self.assertRaisesRegex(Unavailable, message):
                        github.object(path)
                self.assertEqual(len(calls), 1)

    def test_forbidden_is_not_a_rate_limit(self):
        def fail(request, **kwargs):
            raise http_error(403)

        github = GitHub(REPO, "fixture", opener=fail, sleep=lambda _: self.fail("should not sleep"))
        with self.assertRaisesRegex(Unavailable, "^GitHub HTTP 403$"):
            github.object("")
        self.assertIsNone(github.blocked_reason)

    def test_retries_clipped_success_and_forbidden_bodies(self):
        cases = [({}, 1), ({"forbidden": True, "retry_after": 3}, 3),
                 ({"forbidden": True}, 1), ({"forbidden": True, "chunked": False}, 1)]
        for options, delay in cases:
            with self.subTest(options=options):
                waits = []
                responses = iter([lambda: clipped_response(**options), lambda: Response({})])
                github = GitHub(REPO, "fixture", opener=lambda *_args, **_kwargs: next(responses)(),
                                sleep=waits.append)
                self.assertEqual(github.object(""), {})
                self.assertEqual(waits, [delay])

    def test_retries_connection_reset_in_forbidden_body(self):
        error = http_error(403)
        responses = iter([error, Response({})])
        waits = []

        def open_response(request, **kwargs):
            response = next(responses)
            if response is error:
                raise error
            return response

        github = GitHub(REPO, "fixture", opener=open_response, sleep=waits.append)
        with patch.object(error, "read", side_effect=ConnectionResetError()):
            self.assertEqual(github.object(""), {})
        self.assertEqual(waits, [1])


class BulkGitTests(unittest.TestCase):
    def test_pinned_history_counts_roots_empty_commits_renames_and_binary_files(self):
        with TemporaryDirectory() as directory:
            checkout = Path(directory) / "checkout"
            checkout.mkdir()

            def git(*args, cwd=checkout):
                return subprocess.check_output(
                    ["git", "-C", str(cwd), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                     "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", *args],
                    env={**os.environ, "GIT_AUTHOR_DATE": at(1), "GIT_COMMITTER_DATE": at(1)},
                ).decode().strip()

            git("init", "--quiet", "--initial-branch=main")
            (checkout / "vendor").mkdir()
            (checkout / "vendor/old.txt").write_text("moved\n")
            (checkout / "data").write_bytes(b"\0binary")
            odd_name = "\tline\nbreak.txt"
            (checkout / odd_name).write_text("one\ntwo\n")
            git("add", ".")
            git("commit", "--quiet", "-m", "root")
            root = git("rev-parse", "HEAD")
            git("mv", "vendor/old.txt", "moved.txt")
            (checkout / odd_name).write_text("one\nthree\nfour\n")
            git("add", ".")
            git("commit", "--quiet", "-m", "changes")
            changed = git("rev-parse", "HEAD")
            git("commit", "--quiet", "--allow-empty", "-m", "empty")
            empty = git("rev-parse", "HEAD")
            git("commit", "--quiet", "--allow-empty", "-m", "after the pinned tip")
            commits = {sha: {"at": at(1), "merge": False} for sha in (root, changed, empty)}
            inventory = {"sha": empty, "commits": commits}
            verify_git_history(checkout, inventory)
            self.assertEqual(git_churn(checkout, [empty, root, changed]), {
                root: {
                    "raw": {"additions": 3, "deletions": 0, "file_touches": 3},
                    "eligible": {"additions": 2, "deletions": 0, "file_touches": 2},
                },
                changed: {
                    "raw": {"additions": 2, "deletions": 1, "file_touches": 2},
                    "eligible": {"additions": 2, "deletions": 1, "file_touches": 1},
                },
                empty: {kind: {"additions": 0, "deletions": 0, "file_touches": 0}
                        for kind in ("raw", "eligible")},
            })
            with self.assertRaisesRegex(Unavailable, "does not match"):
                verify_git_history(checkout, {**inventory, "commits": {empty: commits[empty]}})
            with self.assertRaisesRegex(Unavailable, "Could not read the pinned Git history"):
                verify_git_history(checkout, {**inventory, "sha": "0" * 40})
            shallow = Path(directory) / "shallow"
            git("clone", "--quiet", "--depth=1", checkout.as_uri(), str(shallow))
            with self.assertRaisesRegex(Unavailable, "requires a full Git checkout"):
                verify_git_history(shallow, inventory)


class BulkReportTests(unittest.TestCase):
    def setUp(self):
        self.api = BulkFixture()
        self.cache = {"commit_churn": {"sentinel": "existing REST cache"}}

    def collect(self):
        with patch("engineering_report.verify_git_history"), patch(
            "engineering_report.git_churn", return_value={
                SHA_A: {
                    "raw": {"additions": 17, "deletions": 4, "file_touches": 5},
                    "eligible": {"additions": 5, "deletions": 4, "file_touches": 1},
                },
            }
        ) as churn:
            report = build_report(REPO, AS_OF, *collect(self.api, self.cache, AS_OF, bulk_checkout=Path("/git")))
            churn.assert_called_once_with(Path("/git"), [SHA_A])
        self.assertEqual(self.cache, {"commit_churn": {"sentinel": "existing REST cache"}})
        return report

    def test_bulk_matches_rest_report_and_closure_sample_ids(self):
        bulk = self.collect()
        self.assertEqual(self.api.calls, INVENTORIES + ["/graphql"] * 3)
        rest = build_report(REPO, AS_OF, *collect(self.api, {}, AS_OF))
        self.assertEqual(bulk, rest)
        self.assertEqual(bulk["samples"]["issue_closures"][0]["event_id"], 22)

    def test_growing_history_uses_bounded_batches_for_all_detail_sources(self):
        for i in range(1000):
            number = 100 + i
            pull = {**self.api.prs[0], "number": number, "node_id": f"pull-{number}"}
            self.api.prs.append(pull)
            self.api.graph[pull["node_id"]] = self.api.pull_node(pull)
            issue_id = f"issue-{number}"
            self.api.more_issues.append({
                **self.api.issue, "number": number, "node_id": issue_id, "state": "open", "closed_at": None,
            })
            self.api.graph[issue_id] = {
                "id": issue_id, "__typename": "Issue", "number": number, "timelineItems": self.api.timeline([]),
            }
            dep_id = f"deployment-{number}"
            self.api.deployments.append({"id": number, "node_id": dep_id, "created_at": at(1)})
            self.api.graph[dep_id] = {"id": dep_id, "__typename": "Deployment", "latestStatus": None}
        report = self.collect()
        self.assertEqual(self.api.calls, INVENTORIES + ["/graphql"] * 63)
        self.assertEqual([len(batch) for batch in self.api.batches], ([50] * 20 + [1]) * 3)
        for source in ("merged_pr_size", "issue_lifecycle", "deployment_states"):
            self.assertEqual(report["coverage"][source], {
                "status": "complete", "expected": 1001, "collected": 1001, "reason": None,
            })

    def test_missing_stale_or_invalid_details_are_incomplete(self):
        self.api.graph["pull-1"]["headRefOid"] = SHA_A
        self.api.graph["issue-4"]["timelineItems"]["totalCount"] += 1
        self.api.graph["deployment-10"]["latestStatus"]["state"] = 17
        self.api.deployments.append({"id": 11, "node_id": "not-found", "created_at": at(1)})
        self.api.deployments.append({"id": 12, "created_at": at(1)})
        report = self.collect()
        for source in ("merged_pr_size", "issue_lifecycle", "deployment_states"):
            self.assertEqual(report["coverage"][source]["status"], "unavailable")
        states = report["coverage"]["deployment_states"]
        self.assertIn("Missing or mismatched GitHub GraphQL node", states["reason"])
        self.assertIn("Missing or duplicate GitHub node ID", states["reason"])
        self.assertEqual(states["expected"], 3)
        self.assertEqual(self.api.calls, INVENTORIES + ["/graphql"] * 3)

    def test_invalid_closure_permalink_is_rejected(self):
        self.api.graph["issue-4"]["timelineItems"]["nodes"][0]["url"] = (
            "https://github.com/owner/wrong-repo/issues/4#event-20"
        )
        reason = self.collect()["coverage"]["issue_lifecycle"]["reason"]
        self.assertIn("Invalid GitHub issue closure URL", reason)

    def test_oversized_timeline_reads_complete_rest_history(self):
        self.api.events = [
            {"id": i, "created_at": at(2, 2), "event": "closed" if i % 2 else "reopened"}
            for i in range(1, 102)
        ]
        self.api.graph["issue-4"]["timelineItems"] = self.api.timeline(self.api.events)
        report = self.collect()
        self.assertEqual(self.api.calls, INVENTORIES + ["/graphql", "/graphql", "/issues/4/events", "/graphql"])
        issues = report["rollups"]["lifetime"]["issues"]
        self.assertEqual((issues["closed"], issues["reopened"], issues["outstanding_end"]), (51, 50, 0))
        self.assertEqual(report["samples"]["issue_closures"][0]["event_id"], 101)
        # Losing the oldest close/reopen pair can preserve the final state and timestamp.
        self.api.events = self.api.events[2:]
        coverage = self.collect()["coverage"]["issue_lifecycle"]
        self.assertEqual(coverage["status"], "unavailable")
        self.assertIn("REST pagination was incomplete", coverage["reason"])


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.api = Fixture()
        self.cache = {}

    def collect(self, as_of=AS_OF, *, repo=REPO):
        return build_report(repo, as_of, *collect(self.api, self.cache, as_of))

    def test_rollups_windows_denominators_and_issue_reopens(self):
        report = self.collect()
        monthly = report["rollups"]["monthly"]
        january, february = monthly
        self.assertEqual(january["end"], february["start"])
        self.assertTrue(february["partial"])
        self.assertEqual(february["end"], AS_OF)
        self.assertEqual(january["delivery"]["prs_opened"], 1)
        self.assertEqual(february["delivery"]["prs_merged"], 1)
        self.assertEqual(february["delivery"]["prs_closed_unmerged"], 1)
        self.assertEqual(february["delivery"]["time_to_merge"], distribution([3600], "seconds"))
        self.assertEqual(february["delivery"]["merged_pr_size"], {
            **distribution([13], "lines"),
            "buckets": {"0-49": 1, "50-199": 0, "200-499": 0, "500+": 0},
        })
        self.assertEqual(january["issues"]["outstanding_end"], 1)
        self.assertEqual(february["issues"], {
            "opened": 0, "closed": 2, "reopened": 1, "outstanding_end": 0,
            "resolution_time": distribution([7200, 7200], "seconds"),
        })
        daily = report["rollups"]["daily"]
        self.assertEqual([window["contribution"]["commits"] for window in daily], [1, 1, 0, 0])
        self.assertEqual(report["rollups"]["weekly"][-1]["start"], at(2))
        lifetime = report["rollups"]["lifetime"]
        self.assertEqual(lifetime["contribution"], {
            "commits": 2, "non_merge_commits": 1, "active_days": 2,
            "churn": {
                "raw": {"additions": 17, "deletions": 4, "file_touches": 5},
                "eligible": {"additions": 5, "deletions": 4, "file_touches": 1},
            },
        })
        self.assertEqual(report["samples"]["issue_closures"][0]["event_id"], 22)
        markdown = render_markdown(report)
        for expected in ("month to date", "small sample", "Source coverage", "/issues/4#event-22"):
            self.assertIn(expected, markdown)

    def test_incremental_reuses_details_and_reconciles_force_push_and_issue_revision(self):
        first = self.collect()
        self.api.calls.clear()
        second = self.collect()
        self.assertEqual(first, second)
        self.assertEqual(self.api.calls, INVENTORIES)

        self.api.commits = self.api.commits[1:]
        self.api.issue.update(state="open", closed_at=None, updated_at=at(3))
        self.api.events.append({"id": 23, "event": "reopened", "created_at": at(3)})
        changed = self.collect()["rollups"]["lifetime"]
        self.assertEqual(changed["contribution"]["commits"], 1)
        self.assertEqual(changed["issues"]["outstanding_end"], 1)
        self.assertEqual(changed["issues"]["reopened"], 2)
        self.assertIn("/issues/4/events", self.api.calls)
        self.assertEqual(self.cache["commit_churn"], {})

    def test_pr_state_and_cached_size_after_permission_failure(self):
        self.collect()
        old_closed_at = self.api.prs[1]["closed_at"]
        self.api.prs[1].update(state="open", closed_at=old_closed_at)
        reopened = self.collect()["rollups"]["lifetime"]["delivery"]
        self.assertEqual(reopened["prs_closed_unmerged"], 0)

        self.api.prs[1].update(state="closed", merged_at=old_closed_at)
        self.api.prs.reverse()
        original_object = self.api.object

        def with_forbidden_size(endpoint):
            if endpoint == "/pulls/2":
                raise Unavailable("GitHub HTTP 403")
            return original_object(endpoint)

        self.api.object = with_forbidden_size
        report = self.collect()
        self.assertEqual(report["coverage"]["merged_pr_size"]["collected"], 1)
        self.assertEqual(report["rollups"]["lifetime"]["delivery"]["prs_merged"], 2)
        self.assertIsNone(report["rollups"]["lifetime"]["delivery"]["merged_pr_size"])
        self.assertEqual(self.cache["merged_pr_size"]["1"]["value"], 13)

    def test_windows_entirely_before_history_are_unavailable(self):
        earliest_week = self.collect()["rollups"]["weekly"][0]
        self.assertFalse(earliest_week["history_available"])
        self.assertIsNone(earliest_week["contribution"]["commits"])
        self.assertIsNone(earliest_week["issues"]["outstanding_end"])
        self.assertIsNone(earliest_week["delivery"]["prs_merged"])

    def test_unsafe_issue_revision_is_fetched_again(self):
        self.api.issue["updated_at"] = AS_OF
        self.collect()
        self.api.calls.clear()
        self.collect(as_of=at(3, 13))
        self.assertIn("/issues/4/events", self.api.calls)

    def test_missing_details_and_missing_inventory_are_unavailable(self):
        self.api.fail = {f"/commits/{SHA_A}", "/issues/4/events", "/pulls"}
        report = self.collect()
        january, february = report["rollups"]["monthly"]
        self.assertEqual(january["contribution"]["commits"], 1)
        self.assertIsNone(january["contribution"]["churn"])
        self.assertEqual(february["contribution"]["churn"]["raw"]["additions"], 0)
        self.assertIsNone(february["delivery"]["prs_merged"])
        self.assertIsNone(february["issues"]["closed"])
        self.assertIsNone(february["issues"]["outstanding_end"])
        self.assertEqual(january["issues"]["opened"], 1)
        self.assertEqual(report["coverage"]["issue_lifecycle"]["status"], "unavailable")

    def test_repository_creation_anchors_empty_inventories_when_branch_is_forbidden(self):
        calls = []

        def open_response(request, **kwargs):
            path = request.selector.split("?", 1)[0].removeprefix(f"/repos/{REPO}")
            calls.append(path)
            if path == "/branches/main":
                raise http_error(403)
            if not path:
                return Response({"default_branch": "main", "created_at": at(31, 22, 1)})
            if path == "/actions/runs":
                return Response({"total_count": 0, "workflow_runs": []})
            return Response([])

        self.api = GitHub(REPO, "fixture", opener=open_response, sleep=lambda _: self.fail("should not sleep"))
        report = self.collect()
        lifetime = report["rollups"]["lifetime"]
        self.assertEqual(calls, ["", "/branches/main", "/pulls", "/issues", *NEW_INVENTORIES])
        self.assertEqual(report["repository_created_at"], at(31, 22, 1))
        self.assertEqual(report["coverage"]["commits"]["reason"], "GitHub HTTP 403")
        self.assertTrue(lifetime["history_available"])
        self.assertEqual(lifetime["contribution"], dict.fromkeys(("commits", "non_merge_commits", "active_days", "churn")))
        self.assertEqual(lifetime["delivery"]["prs_opened"], 0)
        self.assertEqual(lifetime["delivery"]["prs_merged"], 0)
        self.assertEqual(lifetime["issues"]["opened"], 0)
        self.assertEqual(lifetime["issues"]["outstanding_end"], 0)

    def test_bad_issue_transition_fails(self):
        self.api.events.pop()
        issue = {"created": at(31, 22, 1), "state": "closed", "closed": at(2, 2)}
        with self.assertRaisesRegex(Unavailable, "does not match"):
            issue_events(self.api, 4, issue)

    def test_close_event_may_lag_inventory_by_one_second(self):
        self.api.events[-1]["created_at"] = "2026-02-02T02:00:01Z"
        report = self.collect()
        self.assertEqual(report["coverage"]["issue_lifecycle"]["status"], "complete")
        latest = report["samples"]["issue_closures"][0]
        self.assertEqual(latest["closed_at"], "2026-02-02T02:00:01Z")
        self.assertEqual(latest["seconds"], 7201)

        for outside_tolerance in ("2026-02-02T02:00:02Z", "2026-02-02T01:59:59Z"):
            with self.subTest(outside_tolerance=outside_tolerance):
                self.api.events[-1]["created_at"] = outside_tolerance
                with self.assertRaisesRegex(Unavailable, "does not match inventory close timestamp"):
                    issue_events(self.api, 4, {"created": at(31, 22, 1), "state": "closed", "closed": at(2, 2)})

    def test_empty_interval_and_nearest_rank(self):
        report = self.collect(as_of=at(1))
        february = report["rollups"]["monthly"][-1]
        self.assertTrue(february["partial"])
        self.assertEqual(february["start"], february["end"])
        self.assertEqual(february["delivery"]["prs_merged"], 0)
        self.assertEqual(february["delivery"]["time_to_merge"], distribution([], "seconds"))
        self.assertEqual(distribution(range(1, 11), "lines")["p90"], 9)
        self.assertEqual(distribution(range(1, 11), "lines")["median"], 5.5)
        self.assertEqual(timestamp("2026-01-31T19:00:00-05:00"), at(1))

    def test_commit_cap_does_not_report_truncated_churn(self):
        class BigCommit:
            def pages(self, _endpoint):
                yield {"sha": SHA_A, "stats": {"additions": 1, "deletions": 0},
                       "files": [{"filename": f"src/{n}"} for n in range(3000)]}

        with self.assertRaisesRegex(Unavailable, "3000-file limit"):
            read_churn(BigCommit(), SHA_A)

    def test_workflow_outcomes_time_windows_and_denominators(self):
        rows = [
            run(101, "2026-01-31T18:00:00-05:00", run_attempt=2, run_started_at=at(1), updated_at=at(1, 1)),
            run(102, at(1), conclusion="failure", updated_at="2026-02-01T00:01:00Z"),
            run(103, at(1, 1), workflow_id=50, conclusion="cancelled", run_started_at=None),
            run(104, at(2), workflow_id=50, status="in_progress", conclusion=None, path="unsafe|label"),
            run(105, AS_OF),
        ]
        self.api.workflow_pages = [{"total_count": len(rows), "workflow_runs": rows}]
        report = self.collect()
        january, february = report["rollups"]["monthly"]
        january_runs = january["ci_cd"]["workflow_runs"]
        february_runs = february["ci_cd"]["workflow_runs"]
        self.assertEqual(january_runs["by_conclusion"], {"success": 1})
        self.assertEqual(january_runs["duration"], distribution([3600], "seconds"))
        self.assertEqual(february_runs["total"], 3)
        self.assertEqual(february_runs["by_conclusion"], {"cancelled": 1, "failure": 1})
        self.assertEqual(february_runs["duration"], distribution([60], "seconds"))
        self.assertEqual(february_runs["unfinished"], 1)
        self.assertEqual(february_runs["by_workflow"]["50"], {
            "total": 2, "unfinished": 1, "by_conclusion": {"cancelled": 1},
            "duration": distribution([], "seconds"),
            "path": None, "latest_run_url": f"https://github.com/{REPO}/actions/runs/104",
        })
        self.assertIsNone(report["rollups"]["weekly"][0]["ci_cd"]["workflow_runs"])
        self.assertEqual(report["rollups"]["daily"][-1]["ci_cd"]["workflow_runs"]["total"], 0)
        lifetime = report["rollups"]["lifetime"]["ci_cd"]["workflow_runs"]
        self.assertEqual(lifetime["total"], 4)
        self.assertEqual(lifetime["duration"], distribution([60, 3600], "seconds"))
        self.assertEqual(report["coverage"]["workflow_runs"]["earliest_at"], at(31, 23, 1))
        markdown = render_markdown(report)
        self.assertIn("[Workflow #50]", markdown)
        self.assertNotIn("unsafe|label", markdown)

    def test_incomplete_workflow_pagination_does_not_become_a_count(self):
        self.api.workflow_pages = [{"total_count": 2, "workflow_runs": [run(101, at(1))]}]
        report = self.collect()
        self.assertEqual(report["coverage"]["workflow_runs"]["status"], "unavailable")
        self.assertIn("pagination", report["coverage"]["workflow_runs"]["reason"])
        self.assertIsNone(report["rollups"]["lifetime"]["ci_cd"]["workflow_runs"])
        self.assertEqual(self.api.calls.count("/actions/runs"), 1)

    def test_release_provenance_and_latest_deployment_state(self):
        deploy_release = {
            "id": 11, "draft": False, "tag_name": "deploy-20260201T000000Z-a1b2c3d", "published_at": at(1),
        }
        self.api.releases = [
            deploy_release, deploy_release,
            {"id": 12, "draft": False, "tag_name": "v1.2.3", "published_at": at(31, 23, 1)},
            {"id": 13, "draft": True, "tag_name": "v2.0.0", "published_at": None},
        ]
        first_deployment = {"id": 21, "created_at": at(1)}
        self.api.deployments = [first_deployment, first_deployment, {"id": 22, "created_at": at(2)}]
        self.api.deployment_states = {
            21: [
                {"id": 30, "created_at": at(1), "state": "pending"},
                {"id": 32, "created_at": at(1, 1), "state": "success"},
                {"id": 31, "created_at": at(1, 1), "state": "failure"},
            ],
            22: [],
        }
        report = self.collect(repo=PORTFOLIO_REPO)
        january, february = report["rollups"]["monthly"]
        self.assertEqual(january["ci_cd"]["releases"], {"published": 1, "deployment_provenance": 0})
        self.assertEqual(february["ci_cd"]["releases"], {"published": 1, "deployment_provenance": 1})
        self.assertEqual(february["ci_cd"]["deployments"], {"created": 2, "by_state": {"success": 1, "unreported": 1}})
        self.assertNotIn("deployment_states", self.cache)

        self.api.fail.add("/deployments/22/statuses")
        partial = self.collect()
        self.assertEqual(partial["coverage"]["deployment_states"]["status"], "partial")
        self.assertEqual(partial["rollups"]["monthly"][-1]["ci_cd"]["releases"], {
            "published": 1, "deployment_provenance": None,
        })
        self.assertEqual(partial["rollups"]["monthly"][-1]["ci_cd"]["deployments"], {"created": 2, "by_state": None})
        self.assertEqual(partial["rollups"]["monthly"][0]["ci_cd"]["deployments"], {"created": 0, "by_state": {}})

    def test_alert_openings_resolutions_severity_and_reopened_state(self):
        dismissed = {"number": 1, "created_at": at(31, 23, 1), "updated_at": at(1),
                     "state": "dismissed", "dismissed_at": at(1),
                     "rule": {"security_severity_level": "high", "severity": "error"}}
        self.api.code_scanning = [
            {**dismissed, "state": "open", "updated_at": at(2)}, dismissed,
            {"number": 2, "created_at": at(1), "state": "fixed", "fixed_at": at(2),
             "rule": {"severity": "warning"}},
        ]
        self.api.dependabot = [
            {"number": 1, "created_at": at(31, 23, 1), "updated_at": at(1), "state": "fixed", "fixed_at": at(1),
             "security_vulnerability": {"severity": "critical"}, "security_advisory": {"severity": "high"}},
            {"number": 2, "created_at": at(2), "updated_at": at(2), "state": "auto_dismissed",
             "auto_dismissed_at": at(2), "security_vulnerability": {}, "security_advisory": {"severity": "low"}},
        ]
        report = self.collect()
        january, february = report["rollups"]["monthly"]
        self.assertEqual(january["quality"]["code_scanning"]["opened"], {"total": 1, "by_severity": {"high": 1}})
        self.assertEqual(february["quality"]["code_scanning"]["resolved"], {
            "total": 1, "by_severity": {"warning": 1}, "by_reason": {"fixed": 1},
        })
        self.assertEqual(february["quality"]["dependabot"]["opened"], {"total": 1, "by_severity": {"low": 1}})
        self.assertEqual(february["quality"]["dependabot"]["resolved"], {
            "total": 2, "by_severity": {"critical": 1, "low": 1}, "by_reason": {"auto_dismissed": 1, "fixed": 1},
        })
        self.assertIn("2 (critical 1, low 1)", render_markdown(report))

    def test_conflicting_alerts_without_revision_leave_source_unavailable(self):
        opened = {"number": 1, "created_at": at(1), "state": "open", "rule": {}}
        self.api.code_scanning = [opened, {**opened, "state": "fixed", "fixed_at": at(2)}]
        report = self.collect()
        self.assertIn("changed during pagination", report["coverage"]["code_scanning"]["reason"])
        self.assertIsNone(report["rollups"]["lifetime"]["quality"]["code_scanning"])

    def test_missing_alert_timestamp_preserves_opened_counts(self):
        self.api.code_scanning = [
            {"number": 1, "created_at": at(1), "updated_at": at(2), "state": "dismissed", "rule": {}},
        ]
        report = self.collect()
        january, february = report["rollups"]["monthly"]
        self.assertEqual(report["coverage"]["code_scanning"]["status"], "partial")
        self.assertEqual(january["quality"]["code_scanning"]["resolved"]["total"], 0)
        self.assertEqual(february["quality"]["code_scanning"]["opened"], {"total": 1, "by_severity": {"unknown": 1}})
        self.assertIsNone(february["quality"]["code_scanning"]["resolved"])

    def test_empty_and_missing_phase_two_sources_are_distinct(self):
        self.api.fail = {"/releases", "/dependabot/alerts", "/deployments"}
        report = self.collect()
        lifetime = report["rollups"]["lifetime"]
        self.assertEqual(lifetime["ci_cd"]["workflow_runs"], {
            "total": 0, "unfinished": 0, "by_conclusion": {},
            "duration": distribution([], "seconds"), "by_workflow": {},
        })
        self.assertIsNone(lifetime["ci_cd"]["releases"])
        self.assertIsNone(lifetime["ci_cd"]["deployments"])
        self.assertIsNone(lifetime["quality"]["dependabot"])
        self.assertEqual(lifetime["quality"]["code_scanning"]["opened"]["total"], 0)
        self.assertEqual(report["coverage"]["dependabot"]["status"], "unavailable")
        self.assertEqual(report["coverage"]["code_scanning"]["status"], "complete")

    def test_rejects_checkout_output(self):
        with self.assertRaisesRegex(Unavailable, "outside Git worktrees"):
            prepare_output(Path(__file__).resolve().parent / "report")


def usage_record(start="2026-02-01", end="2026-02-02", **changes):
    return {"source": "synthetic-export", "provider": "synthetic-provider", "scope": "account",
            "start": start, "end": end, "metrics": {"sessions": 1}, **changes}


def usage_json(*records):
    return json.dumps({"schema_version": 1, "records": records}).encode("utf-8")


def linked_record(kind, number, **changes):
    return usage_record(scope="repository", repository=REPO, work_item={
        "url": f"https://github.com/{REPO}/{kind}/{number}", "origin": "source_recorded",
    }, **changes)


class AIUsageTests(unittest.TestCase):
    def build_usage(self, records, *, failures=(), as_of="2026-03-03T12:00:00Z"):
        api = Fixture()
        api.fail.update(failures)
        data = collect(api, {}, as_of)
        report = build_report(REPO, as_of, *data)
        _, _, pulls, issues, *_ = data
        return build_ai_usage(report, parse_usage(usage_json(*records), REPO), pulls, issues)

    def test_rollups_keep_scopes_models_and_metric_coverage_separate(self):
        records = [
            usage_record("2026-01-31", "2026-02-03", metrics={"input_tokens": 4}),
            usage_record("2026-02-03", "2026-02-04", metrics={"input_tokens": 0, "output_tokens": 9}),
            usage_record("2026-02-05", "2026-02-06", source="second-export", metrics={"input_tokens": 3}),
            usage_record("2026-02-08", "2026-02-10", metrics={"input_tokens": 5}),
            usage_record("2026-03-03", "2026-03-04"),
            usage_record(model="synthetic-model"),
            usage_record("2026-02-01", "2026-03-01", scope="repository", repository=REPO),
            usage_record("2026-03-01", "2026-03-03", scope="repository", repository=REPO),
            usage_record("2026-02-01", "2026-03-01", scope="repository", repository=REPO, model="synthetic-model"),
        ]
        usage = self.build_usage(records)
        self.assertEqual(usage, self.build_usage(reversed(records)))
        self.assertEqual(usage["excluded"], {"after_cutoff": 1, "unresolved_work_item": 0})
        account, model, repo, repo_model = usage["series"]
        self.assertEqual([(row["scope"], row["model"]) for row in usage["series"]], [
            ("account", None), ("account", "synthetic-model"),
            ("repository", None), ("repository", "synthetic-model"),
        ])
        self.assertEqual(model["rollups"]["lifetime"]["metrics"]["sessions"], 1)
        self.assertEqual(account["observations"][2]["source"], "second-export")
        daily, weekly, monthly, lifetime = (account["rollups"][key] for key in ("daily", "weekly", "monthly", "lifetime"))
        self.assertEqual([row["start"] for row in daily], ["2026-02-03", "2026-02-05"])
        self.assertEqual(daily[0]["metrics"]["input_tokens"], 0)
        self.assertEqual(daily[0]["metrics"]["output_tokens"], 9)
        self.assertIsNone(daily[0]["metrics"]["total_tokens"])
        self.assertEqual([(row["start"], row["end"], row["covered_days"]) for row in weekly], [
            ("2026-02-02", "2026-02-09", 2),
        ])
        self.assertIsNone(weekly[0]["metrics"]["output_tokens"])
        self.assertEqual(len(monthly), 1)
        self.assertEqual(monthly[0]["covered_days"], 4)
        self.assertEqual(monthly[0]["record_count"], 3)
        self.assertIsNone(monthly[0]["repository_prs_merged"])
        self.assertEqual(monthly[0]["metrics"]["input_tokens"], 8)
        self.assertEqual((lifetime["start"], lifetime["end"], lifetime["covered_days"], lifetime["record_count"]),
                         ("2026-01-31", "2026-02-10", 7, 4))
        self.assertEqual(lifetime["metrics"]["input_tokens"], 12)
        self.assertEqual(repo["rollups"]["lifetime"]["end"], "2026-03-03")
        self.assertEqual([row["repository_prs_merged"] for row in repo["rollups"]["monthly"]], [1, None])
        self.assertEqual(repo_model["rollups"]["monthly"][0]["repository_prs_merged"], 1)

    def test_work_item_uses_the_matching_inventory_and_excludes_unavailable_rows(self):
        records = [linked_record("pull", 1, end="2026-03-01"), linked_record("issues", 4),
                   linked_record("issues", 1), linked_record("pull", 4), linked_record("issues", 55),
                   linked_record("issues", 55, start="2026-03-03", end="2026-03-04"),
                   usage_record("2026-02-01", "2026-03-01", scope="repository", repository=REPO)]
        usage = self.build_usage(records)
        self.assertEqual(usage["excluded"], {"after_cutoff": 1, "unresolved_work_item": 3})
        self.assertEqual([row["work_item"] for row in usage["series"]], [
            None, {"url": f"https://github.com/{REPO}/issues/4", "origin": "source_recorded"},
            {"url": f"https://github.com/{REPO}/pull/1", "origin": "source_recorded"},
        ])
        self.assertEqual([row["rollups"]["lifetime"]["metrics"]["sessions"] for row in usage["series"]], [1, 1, 1])
        self.assertIsNone(usage["series"][2]["rollups"]["monthly"][0]["repository_prs_merged"])
        unavailable = self.build_usage(records, failures=("/pulls",))
        self.assertEqual(unavailable["excluded"]["unresolved_work_item"], 4)
        self.assertEqual(len(unavailable["series"]), 2)
        self.assertIsNone(unavailable["series"][0]["rollups"]["monthly"][0]["repository_prs_merged"])
        at_cutoff = linked_record("pull", 3, start="2026-01-31", end="2026-02-01")
        usage = self.build_usage([at_cutoff], as_of=at(1))
        self.assertEqual(usage["excluded"], {"after_cutoff": 0, "unresolved_work_item": 1})
        self.assertEqual(usage["series"], [])

    def test_parser_rejects_unknown_versions_duplicate_keys_and_invalid_records(self):
        rejected = [
            b'{"schema_version":1,"schema_version":1,"records":[]}',
            b'{"schema_version":2,"records":[]}',
            b'{"schema_version":true,"records":[]}',
            b'{"schema_version":1,"records":[{"metrics":{"sessions":1,"sessions":2}}]}',
            b'{"schema_version":1,"records":[],"secret":"synthetic-marker"}',
            b"\xff", b"[" * 2000, b" " * (MAX_BYTES + 1),
            usage_json(usage_record(metrics={"sessions": -1})),
            usage_json(usage_record(metrics={"sessions": True})),
            usage_json(usage_record(metrics={"sessions": 1.0})),
            usage_json(usage_record(metrics={"sessions": 10**12 + 1})),
            usage_json(usage_record(metrics={"prompts": 1})),
            usage_json(usage_record(metrics={})),
            usage_json(usage_record(start="2026-02-30")),
            usage_json(usage_record(start="2026-02-01T00:00:00Z")),
            usage_json(usage_record(end="2026-02-01")),
            usage_json(usage_record(source="synthetic-marker\n")),
            usage_json(usage_record(model="https://example.com/synthetic-marker")),
            usage_json(usage_record(repository=REPO)),
            usage_json(usage_record(scope="repository")),
            usage_json(usage_record(scope="repository", repository="other/repo")),
            usage_json(linked_record("pull", "1?synthetic-marker")),
            usage_json(linked_record("pull", "1#synthetic-marker")),
            usage_json(linked_record("pull", 1, prompt="synthetic-marker")),
            usage_json(usage_record(scope="repository", repository=REPO, work_item={
                "url": f"https://github.com/{REPO}/pull/1", "origin": "inferred",
            })),
            usage_json(usage_record(scope="repository", repository=REPO, work_item={
                "url": f"https://github.com/{REPO}/pull/1", "origin": "source_recorded", "note": "synthetic-marker",
            })),
            usage_json(usage_record(scope="repository", repository=REPO, work_item={
                "url": "https://github.com/other/repo/pull/1", "origin": "source_recorded",
            })),
        ]
        for index, document in enumerate(rejected):
            with self.subTest(index=index), self.assertRaises(InvalidUsage) as error:
                parse_usage(document, REPO)
            self.assertNotIn("synthetic-marker", str(error.exception))

    def test_overlap_is_rejected_across_sources_including_identical_windows(self):
        first = usage_record("2026-02-01", "2026-02-04")
        for second in (first, usage_record("2026-02-03", "2026-02-05", source="another-export")):
            with self.assertRaisesRegex(InvalidUsage, "overlap"):
                parse_usage(usage_json(first, second), REPO)


class CLITests(unittest.TestCase):
    def run_report(self, directory, api, *options, actions=False):
        args = ["engineering_report.py", "--repo", REPO, "--output-dir", str(directory), *options]
        github = patch("engineering_report.GitHub", return_value=api) if api is not None else nullcontext()
        with patch("sys.argv", args), patch.dict(os.environ, {"GITHUB_ACTIONS": str(actions).lower()}), patch(
            "engineering_report.read_token", return_value="fixture-secret"
        ) as token, github, redirect_stdout(io.StringIO()) as stdout, redirect_stderr(io.StringIO()) as stderr:
            old_mask = os.umask(0o077)
            try:
                try:
                    status = main()
                except SystemExit as error:
                    status = error.code
                    token.assert_not_called()
                return status, stdout.getvalue(), stderr.getvalue()
            finally:
                os.umask(old_mask)

    def test_cli_request_summary_uses_attempts_and_configured_budget(self):
        responses = {
            "": {"default_branch": "main", "created_at": at(1)},
            "/branches/main": {"commit": {"sha": SHA_B}},
            "/commits": [{"sha": SHA_B, "commit": {"committer": {"date": at(1)}}, "parents": [{}, {}]}],
            "/actions/runs": {"total_count": 0, "workflow_runs": []},
            "/deployments": [{"id": 1, "node_id": "private-node", "created_at": at(1)}],
        }
        graphql = {"data": {"nodes": [
            {"id": "private-node", "__typename": "Deployment", "latestStatus": {"state": "success"}},
        ]}}
        for budget, fail_publication, expected_status, expected_attempts in (
            (17, False, 0, 11),
            (2, False, 3, 2),
            (17, True, 1, 11),
        ):
            with self.subTest(budget=budget, status=expected_status), TemporaryDirectory() as directory:
                output = Path(directory) / "private-report"
                summary = Path(directory) / "summary.md"
                summary.write_text("Previous summary\n")
                requests = []
                waits = []

                def open_response(request, **kwargs):
                    requests.append(request.get_method())
                    if len(requests) == 1:
                        raise http_error(502)
                    if request.full_url == f"{API}/graphql":
                        return Response(graphql)
                    path = request.selector.split("?", 1)[0].removeprefix(f"/repos/{REPO}")
                    return Response(responses.get(path, []))

                publication = (
                    patch("engineering_report.publish", side_effect=OSError("private diagnostic"))
                    if fail_publication else nullcontext()
                )
                github = partial(GitHub, opener=open_response, sleep=waits.append)
                with patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(summary)}), patch(
                    "engineering_report.GitHub", side_effect=github
                ), patch("engineering_report.verify_git_history"), publication:
                    status, _, stderr = self.run_report(
                        output, None, "--backfill", "--bulk", "--skip-dependabot",
                        "--max-requests", str(budget), "--write-request-summary", actions=True,
                    )
                self.assertEqual(status, expected_status)
                self.assertEqual(waits, [1])
                self.assertEqual(len(requests), expected_attempts)
                self.assertEqual(requests.count("POST"), 0 if expected_status == 3 else 1)
                self.assertEqual(summary.read_text(), "Previous summary\n\n"
                                 f"**{expected_attempts} / {budget}** GitHub API requests used.\n")
                if expected_status == 3:
                    report = json.loads((output / "current" / "report.json").read_text())
                    self.assertEqual(report["coverage"]["commits"]["reason"], "GitHub request budget exhausted")
                if fail_publication:
                    self.assertIn("private diagnostic", stderr)

    def test_cli_request_warning_preserves_collection_status_and_private_data(self):
        for attempts, expected_status, expected_warning in (
            (399, 0, False),
            (400, 0, True),
            (401, 0, True),
            (800, 0, True),
            (400, 1, True),
            (800, 3, True),
        ):
            with self.subTest(attempts=attempts, status=expected_status), TemporaryDirectory() as directory:
                output = Path(directory) / "private-report"
                summary = Path(directory) / "summary.md"
                summary.write_text("Previous summary\n")
                step_output = Path(directory) / "step-output"
                api = Fixture()
                api.requests, api.max_requests = attempts, 800
                if expected_status == 3:
                    api.fail.add("/releases")
                publication = (
                    patch("engineering_report.publish", side_effect=OSError("private diagnostic"))
                    if expected_status == 1 else nullcontext()
                )
                with patch.dict(os.environ, {
                    "GITHUB_STEP_SUMMARY": str(summary),
                    "GITHUB_OUTPUT": str(step_output),
                }), publication:
                    status, _, stderr = self.run_report(
                        output, api, "--max-requests", "800", "--write-request-summary",
                        "--warn-at-requests", "400", actions=True,
                    )
                self.assertEqual(status, expected_status)
                expected_summary = f"Previous summary\n\n**{attempts} / 800** GitHub API requests used.\n"
                if expected_warning:
                    expected_summary += "\n**Warning**\n\nThe engineering report reached the 400-request threshold.\n"
                    self.assertEqual(step_output.read_text(), "request_warning=true\n")
                else:
                    self.assertFalse(step_output.exists())
                self.assertEqual(summary.read_text(), expected_summary)
                if expected_status == 1:
                    self.assertIn("private diagnostic", stderr)

    def test_cli_request_summary_requires_opt_in_and_known_count(self):
        with TemporaryDirectory() as directory:
            summary = Path(directory) / "summary.md"
            step_output = Path(directory) / "step-output"
            output = Path(directory) / "report"
            api = Fixture()
            api.requests, api.max_requests = 400, 800
            with patch.dict(os.environ, {
                "GITHUB_STEP_SUMMARY": str(summary),
                "GITHUB_OUTPUT": str(step_output),
            }):
                self.assertEqual(self.run_report(output, api, actions=True)[0], 0)
                self.assertFalse(summary.exists())
                self.assertEqual(self.run_report(output, api, "--write-request-summary", actions=True)[0], 0)
                self.assertEqual(summary.read_text(), "\n**400 / 800** GitHub API requests used.\n")
                summary.unlink()
                with patch("engineering_report.build_opener", side_effect=OSError("private setup diagnostic")):
                    status, _, _ = self.run_report(
                        output, None, "--write-request-summary", "--warn-at-requests", "400", actions=True,
                    )
                    self.assertEqual(status, 1)
                self.assertFalse(summary.exists())
                self.assertFalse(step_output.exists())

    def test_cli_unwritable_actions_metadata_preserves_status(self):
        for unwritable in ("GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY"):
            with self.subTest(unwritable=unwritable), TemporaryDirectory() as directory:
                output = Path(directory) / "report"
                files = {name: str(Path(directory) / name) for name in ("GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY")}
                files[unwritable] = directory
                api = Fixture()
                api.requests, api.max_requests = 400, 800
                with patch.dict(os.environ, files), patch(
                    "engineering_report.publish", side_effect=OSError("private publication diagnostic")
                ):
                    status, _, stderr = self.run_report(
                        output, api, "--write-request-summary", "--warn-at-requests", "400", actions=True,
                    )
                self.assertEqual((status, stderr), (1, "Engineering report failed: private publication diagnostic\n"))
                if unwritable == "GITHUB_STEP_SUMMARY":
                    self.assertEqual(Path(files["GITHUB_OUTPUT"]).read_text(), "request_warning=true\n")
                else:
                    self.assertIn("**Warning**", Path(files["GITHUB_STEP_SUMMARY"]).read_text())

    def test_cli_request_warning_requires_summary_and_within_budget_threshold(self):
        for arguments, diagnostic in (
            (("--warn-at-requests", "400"), "requires --write-request-summary"),
            (("--write-request-summary", "--warn-at-requests", "0"), "must be between 1 and --max-requests"),
            (("--write-request-summary", "--warn-at-requests", "801"), "must be between 1 and --max-requests"),
        ):
            with self.subTest(arguments=arguments), TemporaryDirectory() as directory:
                output = Path(directory) / "report"
                status, _, stderr = self.run_report(output, None, "--max-requests", "800", *arguments)
                self.assertEqual(status, 2)
                self.assertIn(diagnostic, stderr)
                self.assertFalse(output.exists())

    def test_cli_bulk_requires_backfill_before_network_or_output(self):
        api = BulkFixture()
        with TemporaryDirectory() as directory:
            output = Path(directory) / "report"
            status, _, stderr = self.run_report(output, api, "--bulk")
            self.assertEqual(status, 2)
            self.assertIn("--bulk requires --backfill", stderr)
            self.assertEqual(api.calls, [])
            self.assertFalse(output.exists())

    def test_cli_bulk_incomplete_history_preserves_rest_cache_and_exit_contract(self):
        api = BulkFixture()
        with TemporaryDirectory() as directory:
            output = Path(directory)
            self.assertEqual(self.run_report(output, api)[0], 0)
            first = (output / "current").resolve()
            cache = (output / "cache.json").read_bytes()
            with patch("engineering_report.verify_git_history", side_effect=Unavailable("Fixture checkout missing")):
                status, _, stderr = self.run_report(output, api, "--backfill", "--bulk")
            self.assertEqual(status, 3)
            self.assertIn("Incomplete GitHub coverage: commits, commit_churn", stderr)
            current = (output / "current").resolve()
            self.assertNotEqual(current, first)
            report = json.loads((current / "report.json").read_text())
            self.assertEqual(report["coverage"]["commits"]["reason"], "Fixture checkout missing")
            self.assertEqual(report["coverage"]["merged_pr_size"]["status"], "complete")
            self.assertEqual((output / "cache.json").read_bytes(), cache)

    def test_cli_publishes_private_pair_and_reuses_cache(self):
        api = Fixture()
        with TemporaryDirectory() as directory:
            output = Path(directory)
            self.assertEqual(self.run_report(output, api)[0], 0)
            first = (output / "current").resolve()
            api.calls.clear()
            self.assertEqual(self.run_report(output, api)[0], 0)
            current = (output / "current").resolve()
            self.assertNotEqual(first, current)
            self.assertEqual(api.calls, INVENTORIES)
            report = json.loads((current / "report.json").read_text())
            self.assertIn(report["as_of"], (current / "report.md").read_text())
            self.assertEqual(report["schema_version"], 2)
            self.assertNotIn("ai_usage", report)
            self.assertNotIn("Imported AI usage", (current / "report.md").read_text())
            for path in (current, *current.iterdir(), output / "cache.json"):
                self.assertEqual(path.stat().st_mode & 0o077, 0)
            self.assertNotIn("fixture-secret", (output / "cache.json").read_text())

    def test_cli_marks_intentional_dependabot_skip(self):
        api = Fixture()
        api.fail.add("/dependabot/alerts")
        with TemporaryDirectory() as directory:
            output = Path(directory)
            status, _, stderr = self.run_report(output, api, "--skip-dependabot", actions=True)
            self.assertEqual((status, stderr), (0, ""))
            self.assertNotIn("/dependabot/alerts", api.calls)
            report = json.loads((output / "current" / "report.json").read_text())
            self.assertEqual(report["coverage"]["dependabot"]["status"], "not_collected")
            self.assertIsNone(report["rollups"]["lifetime"]["quality"]["dependabot"])

    def test_cli_opt_in_publishes_v3_without_changing_github_collection_or_cache(self):
        api = Fixture()
        with TemporaryDirectory() as directory:
            output = Path(directory) / "report"
            snapshot = Path(directory) / "private-input-name.json"
            snapshot.write_bytes(usage_json(linked_record("pull", 1), usage_record(model="synthetic-model")))
            snapshot.chmod(0o600)
            self.assertEqual(self.run_report(output, api)[0], 0)
            current = output / "current"
            previous = json.loads((current / "report.json").read_text())
            old_cache = (output / "cache.json").read_bytes()
            api.calls.clear()

            status, stdout, stderr = self.run_report(output, api, "--ai-usage-file", os.path.relpath(snapshot))
            self.assertEqual((status, stderr), (0, ""))
            self.assertEqual(api.calls, INVENTORIES)
            self.assertEqual((output / "cache.json").read_bytes(), old_cache)
            report_path = current / "report.json"
            markdown_path = current / "report.md"
            report = json.loads(report_path.read_text())
            markdown = markdown_path.read_text()
            self.assertEqual(report["schema_version"], 3)
            for key in ("sources", "coverage", "samples"):
                self.assertEqual(report[key], previous[key])
            self.assertIn("## Imported AI usage", markdown)
            self.assertIn("`synthetic-export`", markdown)
            self.assertIn(f"[Source-recorded work item](https://github.com/{REPO}/pull/1)", markdown)
            self.assertNotIn(snapshot.name, stdout + markdown + report_path.read_text())
            for path in (report_path, markdown_path):
                self.assertEqual(path.stat().st_mode & 0o077, 0)

            schema_path = Path(__file__).resolve().parents[1] / "docs" / "engineering-report.schema.json"
            schema = json.loads(schema_path.read_text())
            self.assertEqual(set(report), {*schema["required"], *schema["then"]["required"]})
            self.assertEqual(set(report["ai_usage"]), set(schema["$defs"]["ai_usage"]["required"]))
            self.assertEqual(set(report["ai_usage"]["series"][0]), set(schema["$defs"]["ai_series"]["required"]))

            snapshot.write_bytes(usage_json())
            self.assertEqual(self.run_report(output, api, "--ai-usage-file", str(snapshot))[0], 0)
            self.assertIn("AI usage observations are N/A", markdown_path.read_text())
            self.assertEqual(json.loads(report_path.read_text())["ai_usage"]["series"], [])
            self.assertEqual(self.run_report(output, api)[0], 0)
            self.assertEqual(json.loads(report_path.read_text())["schema_version"], 2)
            self.assertNotIn("Imported AI usage", markdown_path.read_text())

    def test_cli_rejects_invalid_files_before_token_output_or_network_access(self):
        api = Fixture()
        with TemporaryDirectory() as directory:
            parent = Path(directory)
            output = parent / "report"
            self.assertEqual(self.run_report(output, api)[0], 0)
            old_entries = sorted(output.iterdir())
            old_current = (output / "current").readlink()
            old_cache = (output / "cache.json").read_bytes()
            api.calls.clear()

            invalid = parent / "synthetic-path-marker-invalid.json"
            invalid.write_bytes(usage_json(usage_record(prompt="synthetic-payload-marker")))
            invalid.chmod(0o600)
            broad = parent / "synthetic-path-marker-broad.json"
            broad.write_bytes(usage_json())
            broad.chmod(0o644)
            symbolic = parent / "synthetic-path-marker-symbolic.json"
            symbolic.symlink_to(invalid)
            hard = parent / "synthetic-path-marker-hardlink.json"
            os.link(invalid, hard)
            fifo = parent / "synthetic-path-marker-pipe"
            os.mkfifo(fifo, 0o600)
            worktree = parent / "other-worktree"
            worktree.mkdir()
            (worktree / ".git").touch()
            inside = worktree / "synthetic-path-marker-worktree.json"
            inside.write_bytes(usage_json())
            inside.chmod(0o600)
            aliased = parent / "alias"
            aliased.symlink_to(worktree, target_is_directory=True)
            malformed = parent / "synthetic-path-marker-malformed.json"
            malformed.write_bytes(invalid.read_bytes())
            malformed.chmod(0o600)

            for path, actions, reason in [
                (malformed, False, "record fields"), (broad, False, "owner-only"),
                (symbolic, False, "symlink"), (hard, False, "single filesystem link"),
                (fifo, False, "regular"), (inside, False, "outside Git worktrees"),
                (aliased / inside.name, False, "outside Git worktrees"),
                (parent / "synthetic-path-marker-missing.json", True, "local only"),
            ]:
                with self.subTest(reason=reason):
                    status, stdout, stderr = self.run_report(output, api, "--ai-usage-file", str(path), actions=actions)
                    self.assertEqual((status, stdout), (2, ""))
                    self.assertIn(reason, stderr)
                    self.assertNotIn("synthetic-path-marker", stderr)
                    self.assertNotIn("synthetic-payload-marker", stderr)
                    self.assertEqual(api.calls, [])
                    self.assertEqual((output / "current").readlink(), old_current)
                    self.assertEqual((output / "cache.json").read_bytes(), old_cache)
                    self.assertEqual(sorted(output.iterdir()), old_entries)

    @unittest.skipUnless(sys.platform == "darwin", "requires real macOS ACL enforcement")
    def test_cli_refuses_ai_usage_input_with_macos_acl(self):
        with TemporaryDirectory() as directory:
            parent = Path(directory)
            output = parent / "report"
            snapshot = parent / "fixture.json"
            snapshot.write_bytes(usage_json())
            snapshot.chmod(0o600)
            subprocess.run(["/bin/chmod", "+a", "everyone allow read", snapshot], check=True)
            acl = subprocess.check_output(["/bin/ls", "-lbe", snapshot])
            self.assertIn(b"allow read", acl)

            api = Fixture()
            status, stdout, stderr = self.run_report(output, api, "--ai-usage-file", str(snapshot))
            self.assertEqual((status, stdout), (2, ""))
            self.assertIn("macOS ACL", stderr)
            self.assertEqual(api.calls, [])
            self.assertFalse(output.exists())

    def test_cli_partial_publication_and_bad_arguments_have_distinct_statuses(self):
        for options, expected_waits in (({}, [1, 2]), ({"forbidden": True, "retry_after": 2}, [2, 2])):
            with self.subTest(options=options), TemporaryDirectory() as directory:
                output = Path(directory)
                self.assertEqual(self.run_report(output, Fixture())[0], 0)
                first = (output / "current").readlink()
                cache = (output / "cache.json").read_bytes()
                waits = []
                requests = []

                def open_response(request, **kwargs):
                    requests.append(request.full_url)
                    return clipped_response(**options)

                api = GitHub(REPO, "fixture", opener=open_response, sleep=waits.append)
                self.assertEqual(self.run_report(output, api, "--max-wait", "-1")[0], 2)
                self.assertEqual((output / "current").readlink(), first)
                self.assertEqual((output / "cache.json").read_bytes(), cache)
                self.assertEqual(requests, [])

                status, stdout, stderr = self.run_report(output, api)
                self.assertEqual(status, 3)
                self.assertIn("Report published", stdout)
                self.assertIn("Incomplete GitHub coverage", stderr)
                self.assertEqual(waits, expected_waits)
                self.assertEqual(requests, [f"{API}/repos/{REPO}"] * 3)
                current = output / "current"
                self.assertNotEqual(current.readlink(), first)
                report = json.loads((current / "report.json").read_text())
                self.assertEqual(report["coverage"]["commits"]["status"], "unavailable")
                self.assertIn("retry budget exhausted", report["coverage"]["commits"]["reason"])
                self.assertIn(report["as_of"], (current / "report.md").read_text())

    @unittest.skipUnless(sys.platform == "darwin", "requires real macOS ACL inheritance")
    def test_cli_refuses_inherited_acl_before_writing(self):
        with TemporaryDirectory(dir="/private/tmp") as parent:
            parent = Path(parent)
            parent.chmod(0o755)
            subprocess.run(["/bin/chmod", "+a", "everyone allow list,search,file_inherit,directory_inherit",
                            parent], check=True)
            output = parent / "private\noutput"
            output.mkdir(mode=0o700)
            subprocess.run(["/usr/bin/xattr", "-w", "com.example.fixture", "fixture", output], check=True)
            acl = subprocess.check_output(["/bin/ls", "-ldbe", output])
            self.assertIn(b"inherited allow", acl)
            self.assertEqual(output.stat().st_mode & 0o777, 0o700)

            api = Fixture()
            status, stdout, stderr = self.run_report(output, api)
            self.assertEqual(status, 1)
            self.assertEqual(stdout, "")
            self.assertIn("macOS ACL", stderr)
            self.assertEqual(api.calls, [])
            self.assertEqual(list(output.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
