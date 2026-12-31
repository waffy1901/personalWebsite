#!/usr/bin/env python3
import importlib.util
import sys
import types
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event, get_ident
from unittest.mock import call, patch


sys.dont_write_bytecode = True

REPO_ROOT = Path(__file__).resolve().parents[1]
CHECKER_PATH = REPO_ROOT / "scripts" / "check-deployed-routes.py"
MODULE_NAME = "deployed_routes_checker"
SPEC = importlib.util.spec_from_file_location(MODULE_NAME, CHECKER_PATH)
CHECKER = importlib.util.module_from_spec(SPEC)
sys.modules[MODULE_NAME] = CHECKER
SPEC.loader.exec_module(CHECKER)


EXPECTED = CHECKER.RouteMetadataExpectation(
    path="/projects",
    title="Projects | Waffy Ahmed",
    description="Selected software projects.",
    canonical_url="https://waffy.dev/projects/",
    image_url="https://waffy.dev/og-image-v3.jpg",
)


def expected_values(expected):
    return {
        "title": expected.title,
        "description": expected.description,
        "canonical": expected.canonical_url,
        "robots": "index, follow",
        "og:url": expected.canonical_url,
        "og:title": expected.title,
        "og:description": expected.description,
        "og:image": expected.image_url,
        "og:image:secure_url": expected.image_url,
        "twitter:title": expected.title,
        "twitter:description": expected.description,
        "twitter:image": expected.image_url,
    }


def render_tag(label, value):
    if label == "title":
        return f"<title>{value}</title>"
    if label == "canonical":
        return f'<link rel="canonical" href="{value}">'
    if label.startswith("og:"):
        return f'<meta property="{label}" content="{value}">'
    return f'<meta name="{label}" content="{value}">'


def shell_html(expected=EXPECTED, *, overrides=None, omitted=(), duplicated=()):
    overrides = overrides or {}
    omitted = set(omitted)
    duplicated = set(duplicated)
    tags = []

    for label, expected_value in expected_values(expected).items():
        if label in omitted:
            continue
        tag = render_tag(label, overrides.get(label, expected_value))
        tags.append(tag)
        if label in duplicated:
            tags.append(tag)

    return "<html><head>" + "".join(tags) + "</head><body></body></html>"


class DeployedRoutesTest(unittest.TestCase):
    def validate(self, html, request_url="https://preview.example/projects/"):
        failures = []
        CHECKER.validate_shell_metadata(
            request_url,
            CHECKER.parse_metadata(html),
            EXPECTED,
            failures,
        )
        return failures

    def test_exact_route_metadata_passes_for_preview_origin(self):
        self.assertEqual(self.validate(shell_html()), [])

    def test_every_exact_field_rejects_wrong_missing_and_duplicate_values(self):
        for label in expected_values(EXPECTED):
            cases = {
                "wrong": shell_html(overrides={label: "wrong-but-nonempty"}),
                "missing": shell_html(omitted={label}),
                "duplicate": shell_html(duplicated={label}),
            }

            for case_name, html in cases.items():
                with self.subTest(field=label, case=case_name):
                    failures = self.validate(html)
                    self.assertEqual(len(failures), 1)
                    self.assertIn(f" {label} mismatch:", failures[0])

    def test_check_shell_rejects_wrong_nonempty_title(self):
        response = CHECKER.CurlResponse(
            status=200,
            effective_url="https://preview.example/projects/",
            redirect_url="",
            body=shell_html(overrides={"title": "Home | Waffy Ahmed"}),
        )
        args = types.SimpleNamespace(timeout=10, retries=0, retry_delay=0)
        failures = []

        with patch.object(CHECKER, "fetch", return_value=response) as fetch_mock:
            CHECKER.check_shell(
                "https://preview.example",
                "/projects/",
                EXPECTED,
                args,
                failures,
            )

        fetch_mock.assert_called_once_with(
            "https://preview.example/projects/",
            10,
            0,
            0,
            diagnostics=None,
            follow=False,
        )
        self.assertEqual(len(failures), 1)
        self.assertIn(" title mismatch:", failures[0])

    def test_canonical_route_requires_slashless_301_and_direct_trailing_200(self):
        responses = [
            CHECKER.CurlResponse(
                status=301,
                effective_url="https://preview.example/projects",
                redirect_url="https://preview.example/projects/",
                body="",
            ),
            CHECKER.CurlResponse(
                status=200,
                effective_url="https://preview.example/projects/",
                redirect_url="",
                body=shell_html(),
            ),
        ]
        args = types.SimpleNamespace(timeout=10, retries=0, retry_delay=0)
        failures = []

        with patch.object(CHECKER, "fetch", side_effect=responses) as fetch_mock:
            CHECKER.check_canonical_route(
                "https://preview.example",
                "/projects",
                EXPECTED,
                args,
                failures,
            )

        self.assertEqual(failures, [])
        self.assertEqual(
            fetch_mock.call_args_list,
            [
                call(
                    "https://preview.example/projects",
                    10,
                    0,
                    0,
                    diagnostics=None,
                    head=True,
                ),
                call(
                    "https://preview.example/projects/",
                    10,
                    0,
                    0,
                    diagnostics=None,
                    follow=False,
                ),
            ],
        )

    def test_canonical_route_rejects_a_redirect_from_the_trailing_path(self):
        responses = [
            CHECKER.CurlResponse(
                status=301,
                effective_url="https://preview.example/projects",
                redirect_url="https://preview.example/projects/",
                body="",
            ),
            CHECKER.CurlResponse(
                status=301,
                effective_url="https://preview.example/projects/",
                redirect_url="https://preview.example/projects//",
                body="",
            ),
        ]
        args = types.SimpleNamespace(timeout=10, retries=0, retry_delay=0)
        failures = []

        with patch.object(CHECKER, "fetch", side_effect=responses):
            CHECKER.check_canonical_route(
                "https://preview.example",
                "/projects",
                EXPECTED,
                args,
                failures,
            )

        self.assertEqual(len(failures), 1)
        self.assertIn(
            "Expected HTTP 200 from https://preview.example/projects/",
            failures[0],
        )

    def test_legacy_redirect_targets_the_canonical_route_in_one_hop(self):
        rule = CHECKER.RedirectRule("/Projects", "/projects/", 301)
        responses = [
            CHECKER.CurlResponse(
                status=301,
                effective_url="https://preview.example/Projects",
                redirect_url="https://preview.example/projects/",
                body="",
            ),
            CHECKER.CurlResponse(
                status=200,
                effective_url="https://preview.example/projects/",
                redirect_url="",
                body=shell_html(),
            ),
        ]
        args = types.SimpleNamespace(timeout=10, retries=0, retry_delay=0)
        failures = []

        with patch.object(CHECKER, "fetch", side_effect=responses):
            CHECKER.check_legacy_redirect(
                "https://preview.example",
                rule,
                {"/projects": EXPECTED},
                args,
                failures,
            )

        self.assertEqual(failures, [])

    def run_deployed_check(self, fetch, *options):
        origin = "https://preview.example"
        paths = ["/about", "/contact", "/projects"]
        routes = {path: replace(EXPECTED, path=path) for path in ["/", *paths]}
        redirects = [
            CHECKER.RedirectRule("/Projects", "/projects/", 301),
            CHECKER.RedirectRule("/file", "/file.pdf", 301),
        ]
        stderr = StringIO()
        with (
            patch.object(sys, "argv", [str(CHECKER_PATH), "--site-url", origin, *options]),
            patch.object(CHECKER, "load_route_metadata", return_value=routes),
            patch.object(CHECKER, "load_redirect_rules", return_value=(paths, redirects)),
            patch.object(CHECKER, "fetch", new=fetch),
            redirect_stderr(stderr),
        ):
            return CHECKER.main(), stderr.getvalue()

    def test_only_redirect_heads_default_to_short_retries_and_cli_overrides_apply(self):
        def response(command, **kwargs):
            url = command[-1]
            head = "--head" in command
            legacy = url.endswith("/Projects")
            destination = "https://preview.example/projects/" if legacy else url + "/"
            status = 301 if head else 200
            body = "" if head else shell_html()
            if url.endswith(CHECKER.UNKNOWN_ROUTE):
                status = 404
                body = '<title>Page not found</title><meta name="robots" content="noindex,nofollow">'
            fields = {
                "http_code": str(status),
                "url_effective": destination if "--location" in command else url,
                "redirect_url": destination if head else "",
                "time_namelookup": "0.001", "time_connect": "0.002",
                "time_appconnect": "0.003", "time_starttransfer": "0.004",
                "time_total": "0.005", "http_version": "2", "num_connects": "1",
            }
            metadata = command[command.index("--write-out") + 1]
            for name, value in fields.items():
                metadata = metadata.replace(f"%{{{name}}}", value)
            metadata = metadata.replace("%header{retry-after}", "")
            return types.SimpleNamespace(returncode=0, stdout=(body + metadata).encode())

        for options in ([], ["--timeout", "9", "--retries", "0", "--retry-delay", "0"]):
            with (
                self.subTest(options=options),
                patch.object(CHECKER.subprocess, "run", side_effect=response) as run,
                redirect_stdout(StringIO()),
            ):
                self.assertEqual(self.run_deployed_check(CHECKER.fetch, *options), (0, ""))
                commands = [args[0] for args, _ in run.call_args_list]
                self.assertEqual(len(commands), 10)
                self.assertEqual(sum("--head" in cmd for cmd in commands), 4)
                self.assertEqual(sum("--location" in cmd for cmd in commands), 1)
                for cmd in commands:
                    head = "--head" in cmd
                    timeout = "9" if options else "5" if head else "30"
                    self.assertEqual(cmd[cmd.index("--max-time") + 1], timeout)
                    self.assertFalse(any(flag.startswith("--retry") for flag in cmd))
                    self.assertEqual(cmd[:2], ["curl", "--disable"])

    @staticmethod
    def curl(code=0, status=200, body=b"complete", retry_after=""):
        fields = (f"{status:03}", "https://preview.example/projects/", "",
                  "0.1", "0.2", "0.3", "0", "5.001", "2", "1", retry_after)
        metadata = "\n" + CHECKER.CURL_MARKER + "\t".join(fields)
        return types.SimpleNamespace(returncode=code, stderr=b"secret error",
                                     stdout=body + metadata.encode())

    def test_fresh_process_recovers_without_partial_data_or_secret_diagnostics(self):
        url = "https://user:secret@preview.example/projects?key=secret"
        for code in (6, 7, 16, 18, 28, 52, 55, 56, 92):
            with (
                self.subTest(code=code),
                patch.object(CHECKER.subprocess, "run", side_effect=[
                    self.curl(code, 0, b"secret partial\xe2"), self.curl(),
                ]) as run,
                patch.object(CHECKER.time, "sleep") as sleep,
            ):
                logs = []
                response = CHECKER.fetch(url, 9, 1, 2, diagnostics=logs)
                self.assertEqual(response.body, "complete")
                self.assertEqual(run.call_count, 2)
                self.assertEqual(run.call_args_list[0].args, run.call_args_list[1].args)
                self.assertNotIn("--retry", run.call_args.args[0])
                sleep.assert_called_once_with(2)
                self.assertEqual(len(logs), 1)
                self.assertNotIn("secret", logs[0])
                self.assertIn(f"GET /projects: attempt 1/2 curl exit {code}", logs[0])
                self.assertIn("HTTP 000 protocol=2 new_connections=1", logs[0])
                self.assertIn("dns=0.1s connect=0.2s tls=0.3s first_byte=0s total=5.001s", logs[0])
                self.assertIn("attempt 2/2 curl exit 0 HTTP 200", logs[0])

    def test_exhaustion_respects_default_budgets_and_explicit_limits(self):
        for head, options, attempts, budget in (
            (True, (None, None, None), 3, 17),
            (False, (None, None, None), 4, 135),
            (True, (3, 4, 2), 5, 23),
            (False, (9, 0, 0), 1, 9),
        ):
            result = types.SimpleNamespace(returncode=28, stdout=b"secret partial response")
            with (
                self.subTest(head=head, options=options),
                patch.object(CHECKER.subprocess, "run", return_value=result) as run,
                patch.object(CHECKER.time, "monotonic", return_value=0),
                patch.object(CHECKER.time, "sleep") as sleep,
                self.assertRaises(RuntimeError) as caught,
            ):
                CHECKER.fetch("https://preview.example/projects?secret", *options, head=head)
            self.assertEqual(run.call_count, attempts)
            self.assertEqual(run.call_args.kwargs["timeout"], budget)
            self.assertEqual(sleep.call_count, attempts - 1)
            self.assertIn(f"attempt {attempts}/{attempts} curl exit 28", str(caught.exception))
            self.assertNotIn("secret", str(caught.exception))

    def test_head_retry_cannot_start_at_thirteen_seconds_even_after_sleep_overruns(self):
        with (
            patch.object(CHECKER.time, "monotonic", side_effect=[0, 0, 5, 6, 11, 13]),
            patch.object(CHECKER.random, "uniform", return_value=1),
            patch.object(CHECKER.time, "sleep") as sleep,
            patch.object(CHECKER.subprocess, "run", return_value=self.curl(28, 0)) as run,
            self.assertRaisesRegex(RuntimeError, "request deadline reached"),
        ):
            CHECKER.fetch("https://preview.example/projects", None, None, None, head=True)
        self.assertEqual(sleep.call_args_list, [call(1), call(1)])
        self.assertEqual([args.kwargs["timeout"] for args in run.call_args_list], [17, 11])

    def test_hard_deadline_discards_subprocess_timeout_without_another_retry(self):
        url = "https://user:secret@preview.example/projects?secret"
        timeout = CHECKER.subprocess.TimeoutExpired(["curl", url], 135, output=b"secret partial")
        with (
            patch.object(CHECKER.subprocess, "run", side_effect=timeout) as run,
            patch.object(CHECKER.time, "sleep") as sleep,
            self.assertRaisesRegex(RuntimeError, "attempt 1/4 exceeded request deadline") as caught,
        ):
            CHECKER.fetch(url, None, None, None)
        run.assert_called_once()
        sleep.assert_not_called()
        self.assertNotIn("secret", str(caught.exception))

    def test_only_transient_http_statuses_retry_and_retry_after_is_bounded(self):
        url = "https://preview.example/projects/"
        for status in (408, 429, 500, 502, 503, 504):
            with (
                self.subTest(status=status),
                patch.object(CHECKER.subprocess, "run", side_effect=[
                    self.curl(status=status, body=b"partial", retry_after="3"), self.curl()]),
                patch.object(CHECKER.time, "sleep") as sleep,
            ):
                self.assertEqual(CHECKER.fetch(url, 4, 1, 1).body, "complete")
                sleep.assert_called_once_with(3)
        with (
            patch.object(CHECKER.subprocess, "run", return_value=self.curl(
                status=429, retry_after="999")) as run,
            patch.object(CHECKER.time, "sleep") as sleep,
            self.assertRaisesRegex(RuntimeError, "retry delay exceeds"),
        ):
            CHECKER.fetch(url, None, None, None, head=True)
        sleep.assert_not_called()
        run.assert_called_once()
        with (
            patch.object(CHECKER.subprocess, "run", return_value=self.curl(status=503)) as run,
            self.assertRaisesRegex(RuntimeError, "attempt 2/2 curl exit 0 HTTP 503"),
        ):
            CHECKER.fetch(url, 3, 1, 0)
        self.assertEqual(run.call_count, 2)

    def test_no_retry_on_nontransient_status_trust_redirect_or_parse_errors(self):
        url = "https://preview.example/projects/"
        for status in (301, 401, 403, 404, 501):
            with patch.object(CHECKER.subprocess, "run", return_value=self.curl(status=status)) as run:
                self.assertEqual(CHECKER.fetch(url, 5, 3, 0).status, status)
                run.assert_called_once()
        for result in (self.curl(60), self.curl(47), self.curl(body=b"\xff"),
                       types.SimpleNamespace(returncode=0, stdout=b"secret body")):
            with (patch.object(CHECKER.subprocess, "run", return_value=result) as run,
                  self.assertRaises(RuntimeError) as caught):
                CHECKER.fetch(url, 5, 3, 0)
            run.assert_called_once()
            self.assertNotIn("secret", str(caught.exception))

    def test_404_still_requires_dedicated_title_and_robots(self):
        args = types.SimpleNamespace(timeout=10, retries=3, retry_delay=0)
        failures = []
        with patch.object(CHECKER.subprocess, "run", return_value=self.curl(
                status=404, body=b"<title>secret</title>")) as run:
            CHECKER.check_unknown_route("https://preview.example", args, failures)
        run.assert_called_once()
        self.assertEqual(len(failures), 2)
        self.assertNotIn("secret", str(failures))

    def test_four_workers_report_all_failures_in_route_order(self):
        workers = set()
        first_batch = Barrier(4, timeout=5)
        legacy_started = Event()

        def fetch(url, *args, **kwargs):
            workers.add(get_ident())
            path = url.removeprefix("https://preview.example")
            if path == "/Projects":
                legacy_started.set()
            elif path != CHECKER.UNKNOWN_ROUTE:
                first_batch.wait()
                # Force the home failure to arrive after a canonical failure.
                if path == "/":
                    self.assertTrue(legacy_started.wait(timeout=5))
            kwargs["diagnostics"].append(path)
            raise RuntimeError(f"Failed {path}")

        stdout = StringIO()
        with redirect_stdout(stdout):
            status, stderr = self.run_deployed_check(fetch)
        self.assertEqual(stdout.getvalue().splitlines(), [
            "/", "/about", "/contact", "/projects", "/Projects", CHECKER.UNKNOWN_ROUTE,
        ])
        self.assertEqual(status, 1)
        self.assertEqual(len(workers), 4)
        self.assertEqual(stderr.splitlines(), [
            "Deployed route validation failed:",
            "- Failed /",
            "- Failed /about",
            "- Failed /contact",
            "- Failed /projects",
            "- Failed /Projects",
            f"- Failed {CHECKER.UNKNOWN_ROUTE}",
        ])

    def test_unexpected_worker_exception_propagates(self):
        def fetch(url, *args, **kwargs):
            if url.endswith("/Projects"):
                raise ValueError("unexpected worker error")
            raise RuntimeError("ordinary fetch failure")

        with self.assertRaisesRegex(ValueError, "unexpected worker error"):
            self.run_deployed_check(fetch)

    def test_source_metadata_inventory_matches_canonical_rewrites(self):
        canonical_routes, local_redirects = CHECKER.load_redirect_rules(REPO_ROOT)
        route_metadata = CHECKER.load_route_metadata(REPO_ROOT)

        self.assertEqual(
            CHECKER.validate_route_inventory(canonical_routes, route_metadata),
            [],
        )
        self.assertEqual(
            route_metadata["/projects"].canonical_url,
            "https://waffy.dev/projects/",
        )
        self.assertIn(
            CHECKER.RedirectRule("/Projects", "/projects/", 301),
            local_redirects,
        )


class BuiltRoutesTest(unittest.TestCase):
    def setUp(self):
        temp_dir = TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        self.dist_dir = Path(temp_dir.name)
        self.home = replace(
            EXPECTED,
            path="/",
            title="Home | Waffy Ahmed",
            description="Engineering portfolio.",
            canonical_url="https://waffy.dev/",
        )
        self.case_study = replace(
            EXPECTED,
            path="/case-studies/sample",
            title="Sample case study | Waffy Ahmed",
            description="How a sample system works.",
            canonical_url="https://waffy.dev/case-studies/sample/",
        )
        self.home_html = self.dist_dir / "index.html"
        self.home_html.write_text(shell_html(self.home), encoding="utf-8")
        self.case_study_html = self.dist_dir / "case-studies/sample/index.html"
        self.case_study_html.parent.mkdir(parents=True)
        self.case_study_html.write_text(shell_html(self.case_study), encoding="utf-8")

    def run_check(self):
        argv = [str(CHECKER_PATH), "--dist-dir", str(self.dist_dir)]
        routes = {route.path: route for route in (self.home, self.case_study)}
        stdout, stderr = StringIO(), StringIO()
        with (
            patch.object(sys, "argv", argv),
            patch.object(CHECKER, "load_route_metadata", return_value=routes),
            patch.object(
                CHECKER, "load_redirect_rules", return_value=([self.case_study.path], [])
            ),
            patch.object(CHECKER, "fetch") as fetch_mock,
            redirect_stdout(stdout),
            redirect_stderr(stderr),
        ):
            status = CHECKER.main()

        fetch_mock.assert_not_called()
        return status, stdout.getvalue(), stderr.getvalue()

    def test_built_home_and_nested_route_pass_offline(self):
        status, stdout, stderr = self.run_check()

        self.assertEqual(status, 0)
        self.assertIn("valid for 2 routes", stdout)
        self.assertEqual(stderr, "")

    def test_missing_html_fails_for_home_and_nested_routes(self):
        for route, html_path in (
            (self.case_study, self.case_study_html),
            (self.home, self.home_html),
        ):
            with self.subTest(route=route.path):
                html_path.unlink()
                status, _, stderr = self.run_check()

                self.assertEqual(status, 1)
                self.assertIn(f"{route.path} missing HTML file", stderr)
                self.assertIn(str(html_path), stderr)
                html_path.write_text(shell_html(route), encoding="utf-8")

    def test_wrong_and_duplicate_metadata_each_fail_offline(self):
        cases = (
            (
                "og:title",
                shell_html(self.case_study, overrides={"og:title": self.home.title}),
            ),
            ("canonical", shell_html(self.case_study, duplicated=("canonical",))),
        )
        for field, html in cases:
            with self.subTest(field=field):
                self.case_study_html.write_text(html, encoding="utf-8")
                status, _, stderr = self.run_check()

                self.assertEqual(status, 1)
                self.assertIn(f"{self.case_study.path} {field} mismatch", stderr)


if __name__ == "__main__":
    unittest.main()
