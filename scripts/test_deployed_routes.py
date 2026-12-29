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
                    head=True,
                ),
                call(
                    "https://preview.example/projects/",
                    10,
                    0,
                    0,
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

    def run_deployed_check(self, fetch):
        origin = "https://preview.example"
        paths = ["/about", "/contact", "/projects"]
        routes = {path: replace(EXPECTED, path=path) for path in ["/", *paths]}
        redirects = [
            CHECKER.RedirectRule("/Projects", "/projects/", 301),
            CHECKER.RedirectRule("/file", "/file.pdf", 301),
        ]
        stderr = StringIO()
        with (
            patch.object(sys, "argv", [str(CHECKER_PATH), "--site-url", origin]),
            patch.object(CHECKER, "load_route_metadata", return_value=routes),
            patch.object(CHECKER, "load_redirect_rules", return_value=(paths, redirects)),
            patch.object(CHECKER, "fetch", new=fetch),
            redirect_stderr(stderr),
        ):
            return CHECKER.main(), stderr.getvalue()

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
            raise RuntimeError(f"Failed {path}")

        status, stderr = self.run_deployed_check(fetch)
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
