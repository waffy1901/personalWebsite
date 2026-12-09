#!/usr/bin/env python3
import json
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "semantic-release.yml"
EXPECTED_COMMIT = "a" * 40
OTHER_COMMIT = "b" * 40
WORKFLOW_COMMIT = "c" * 40
SITE_ID = "synthetic-site-id"
SITE_NAME = "portfolio"
DEPLOY_ID = "deploy123"
OTHER_DEPLOY_ID = "deploy456"
DEPLOY_URL = f"https://{DEPLOY_ID}--{SITE_NAME}.netlify.app"
ALIAS_URL = f"https://main--{SITE_NAME}.netlify.app"
REPO_URL = "https://github.example/example/portfolio"
TAG = "deploy-20261001T000000Z-aaaaaaa"
OTHER_TAG = "deploy-20261002T000000Z-aaaaaaa"
SYNTHETIC_TOKEN = "synthetic-netlify-token"


def extract_literal_block(step_name, key):
    lines = WORKFLOW_PATH.read_text(encoding="utf-8").splitlines()
    marker = f"      - name: {step_name}"
    step_start = lines.index(marker)

    key_suffix = f"{key}: |"
    for index in range(step_start + 1, len(lines)):
        line = lines[index]
        if line.startswith("      - name: "):
            break
        if line.lstrip() == key_suffix:
            indentation = len(line) - len(line.lstrip())
            block = []
            for candidate in lines[index + 1:]:
                if candidate and len(candidate) - len(candidate.lstrip()) <= indentation:
                    break
                block.append(candidate)
            return textwrap.dedent("\n".join(block)).rstrip() + "\n"

    raise AssertionError(f"Missing {key}: | in workflow step: {step_name}")


LOAD_VERIFIER = extract_literal_block("Load Netlify verifier from the workflow revision", "run")
NETLIFY_LOOKUP = extract_literal_block("Verify current Netlify production deploy", "run")
PROVENANCE_SCRIPT = extract_literal_block("Require matching deployment provenance release", "script")
PUBLISH_SCRIPT = extract_literal_block("Publish semantic release", "script")

NODE_HARNESS = r"""
const fs = require('node:fs');
const source = fs.readFileSync(0, 'utf8');
const releases = JSON.parse(fs.readFileSync(process.env.RELEASE_FIXTURE_PATH, 'utf8'));
const outputs = {};
let created = null;
const mark = (event) => fs.appendFileSync(process.env.TRACE, `${event}\n`);
const repos = {
  listReleases() {},
  listPullRequestsAssociatedWithCommit() {},
  async createRelease(request) {
    mark('publish');
    created = request;
    return { data: { html_url: 'https://github.example/example/portfolio/releases/tag/v0.1.0' } };
  },
};
const github = {
  rest: { repos },
  async paginate(operation) {
    if (operation === repos.listReleases) return releases;
    if (operation === repos.listPullRequestsAssociatedWithCommit) {
      mark('notes');
      return [{ number: 1, title: 'Change', html_url: 'https://github.example/example/portfolio/pull/1' }];
    }
    throw new Error('Unexpected GitHub API operation');
  },
};
const context = {
  repo: { owner: 'example', repo: 'portfolio' },
  serverUrl: 'https://github.example',
  runId: 123,
};
const core = { setOutput: (name, value) => { outputs[name] = value; } };
const execute = new Function(
  'require', 'github', 'context', 'core',
  `return (async () => {\n${source}\n})();`,
);
execute(require, github, context, core)
  .then(() => process.stdout.write(JSON.stringify({ outputs, created })))
  .catch((error) => {
    process.stderr.write(error.message);
    process.exitCode = 1;
  });
"""


def published_deploy(**fields):
    return {
        "id": DEPLOY_ID,
        "site_id": SITE_ID,
        "state": "ready",
        "commit_ref": EXPECTED_COMMIT,
        "deploy_ssl_url": ALIAS_URL,
        "ssl_url": f"https://{SITE_NAME}.netlify.app",
        "context": "production",
        "skipped": None,
        **fields,
    }


def site(**fields):
    return {"id": SITE_ID, "name": SITE_NAME, "published_deploy": published_deploy(), **fields}


def deploy_release(tag=TAG, deploy_id=DEPLOY_ID, deploy_url=DEPLOY_URL):
    return {
        "tag_name": tag,
        "target_commitish": EXPECTED_COMMIT,
        "draft": False,
        "prerelease": False,
        "html_url": f"{REPO_URL}/releases/tag/{tag}",
        "body": (
            f"Automated release for deployment commit {EXPECTED_COMMIT}.\n\n"
            "- Branch: main\n"
            f"- Netlify deploy: {deploy_url}\n"
            f"- Netlify deploy ID: {deploy_id}\n\n"
            "## What's Changed\n"
        ),
    }


class SemanticReleaseWorkflowTest(unittest.TestCase):
    def setUp(self):
        temporary_directory = self.enterContext(tempfile.TemporaryDirectory())
        self.directory = Path(temporary_directory)
        self.target_checkout = self.directory / "older-target"
        self.target_checkout.mkdir()
        self.response_path = self.directory / "site-response"
        self.output_path = self.directory / "github-output"
        self.releases_path = self.directory / "releases.json"
        self.trace = self.directory / "trace"
        self.trace.touch()
        fake_bin = self.directory / "bin"
        fake_bin.mkdir()
        self.environment = {
            **os.environ,
            "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
            "RUNNER_TEMP": str(self.directory),
            "TRUSTED_REPOSITORY": str(REPO_ROOT),
            "GITHUB_WORKFLOW_SHA": WORKFLOW_COMMIT,
            "GITHUB_OUTPUT": str(self.output_path),
            "FAKE_CURL_RESPONSE": str(self.response_path),
            "RELEASE_FIXTURE_PATH": str(self.releases_path),
            "TRACE": str(self.trace),
            "NETLIFY_AUTH_TOKEN": SYNTHETIC_TOKEN,
            "NETLIFY_SITE_ID": SITE_ID,
            "TARGET_COMMIT": EXPECTED_COMMIT,
            "FAKE_TAG_TARGET": EXPECTED_COMMIT,
            "PREVIOUS_TAG": "",
            "RELEASE_TAG": "v0.1.0",
        }
        fake_git = fake_bin / "git"
        fake_git.write_text(
            "#!/bin/sh\n"
            'case "$1" in\n'
            '  show)\n'
            f'    case "$2" in {WORKFLOW_COMMIT}:scripts/*.py) ;; *) exit 1 ;; esac\n'
            '    exec /bin/cat "$TRUSTED_REPOSITORY/${2#*:}" ;;\n'
            '  rev-parse)\n'
            f'    if [ "$2" != --verify ] || [ "$3" != "refs/tags/{TAG}^{{commit}}" ]; then exit 1; fi\n'
            '    if [ -z "$FAKE_TAG_TARGET" ]; then exit 1; fi\n'
            '    printf "%s\\n" "$FAKE_TAG_TARGET" ;;\n'
            '  *) exit 1 ;;\n'
            'esac\n',
            encoding="utf-8",
        )
        fake_git.chmod(0o755)
        fake_curl = fake_bin / "curl"
        fake_curl.write_text(
            "#!/bin/sh\n"
            'printf "pointer\n" >> "$TRACE"\n'
            f'sample_url="https://api.netlify.com/api/v1/sites/{SITE_ID}"\n'
            f'if [ "$*" != "-fsS --connect-timeout 5 --max-time 15 -H Authorization: Bearer {SYNTHETIC_TOKEN} $sample_url" ]; then exit 1; fi\n'
            'exec /bin/cat "$FAKE_CURL_RESPONSE"\n',
            encoding="utf-8",
        )
        fake_curl.chmod(0o755)
        load = self.run_step(["bash", "-c", LOAD_VERIFIER])
        self.assertEqual(load.returncode, 0, load.stderr)

    def run_step(self, command, **kwargs):
        return subprocess.run(
            command, cwd=self.target_checkout, env=self.environment,
            check=False, capture_output=True, text=True, **kwargs,
        )

    def set_response(self, response):
        if isinstance(response, bytes):
            self.response_path.write_bytes(response)
        else:
            fixture = response if isinstance(response, str) else json.dumps(response)
            self.response_path.write_text(fixture, encoding="utf-8")

    def run_lookup(self, response):
        self.set_response(response)
        self.output_path.write_text("", encoding="utf-8")
        result = self.run_step(["bash", "-c", NETLIFY_LOOKUP])
        output = self.output_path.read_text(encoding="utf-8")
        return result, dict(line.split("=", 1) for line in output.splitlines())

    def assert_lookup_rejected(self, response, message):
        result, output = self.run_lookup(response)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertEqual(output, {})
        self.assertNotIn("do-not-disclose", result.stderr)
        self.assertNotIn(SYNTHETIC_TOKEN, result.stdout + result.stderr)

    def select_release(self, releases):
        self.releases_path.write_text(json.dumps(releases), encoding="utf-8")
        return self.run_step(["node", "-e", NODE_HARNESS], input=PROVENANCE_SCRIPT)

    def prepare_release(self, releases):
        result, output = self.run_lookup(site())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.environment.update(NETLIFY_DEPLOY_ID=output["id"], NETLIFY_DEPLOY_URL=output["url"])
        selection = self.select_release(releases)
        self.assertEqual(selection.returncode, 0, selection.stderr)
        release = json.loads(selection.stdout)["outputs"]
        self.environment.update(DEPLOY_RELEASE_TAG=release["tag"], DEPLOY_RELEASE_URL=release["url"])
        return release

    def test_lookup_uses_immutable_site_name_and_deploy_identity_with_alias_fields(self):
        result, output = self.run_lookup(site())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(output, {"id": DEPLOY_ID, "url": DEPLOY_URL})
        self.assertEqual(self.trace.read_text().splitlines(), ["pointer"])
        self.assertNotIn(SYNTHETIC_TOKEN, result.stdout + result.stderr)

    def test_lookup_does_not_require_a_provider_url(self):
        deploy = published_deploy()
        del deploy["deploy_ssl_url"], deploy["ssl_url"]
        result, output = self.run_lookup(site(published_deploy=deploy))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(output["url"], DEPLOY_URL)

    def test_newer_attempts_and_unpublished_ready_deploys_are_ignored(self):
        for state, skipped in (("building", None), ("error", None), ("ready", True), ("ready", None)):
            decoy = published_deploy(commit_ref=OTHER_COMMIT, state=state, skipped=skipped)
            with self.subTest(state=state, skipped=skipped):
                result, output = self.run_lookup(site(latest_deploy=decoy, deploys=[decoy]))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(output, {"id": DEPLOY_ID, "url": DEPLOY_URL})

    def test_unpublished_ready_target_cannot_replace_published_pointer(self):
        for deployment, message in (
            (published_deploy(commit_ref=OTHER_COMMIT), "commit_ref does not match target_commit"),
            (None, "published_deploy must be an object"),
        ):
            with self.subTest(deployment=deployment):
                self.assert_lookup_rejected(
                    site(published_deploy=deployment, latest_deploy=published_deploy()), message,
                )

    def test_malformed_site_responses_fail_closed(self):
        cases = (
            ("", "site response is not valid JSON"),
            ('{"marker":"do-not-disclose"', "site response is not valid JSON"),
            (b'{"published_deploy":{"state":"rea\x00dy"}}', "site response is not valid JSON"),
            (b'{"published_deploy":"\xff"}', "site response is not valid JSON"),
            ('{"published_deploy":{},"published_deploy":{}}', "duplicate JSON object member"),
            ('{"published_deploy":NaN}', "invalid JSON constant"),
            ('[]', "site response must be an object"),
            ({"marker": "do-not-disclose"}, "published_deploy must be an object"),
        )
        for response, message in cases:
            with self.subTest(message=message):
                self.assert_lookup_rejected(response, message)

    def test_malformed_site_or_deploy_identity_fails_closed(self):
        cases = (
            (site(id="wrong-site"), "site id does not match"),
            (site(name="wrong/site"), "site name is missing or unsafe"),
            (site(name="a" * 60), "immutable deployment hostname exceeds DNS label limit"),
            (site(published_deploy=[]), "published_deploy must be an object"),
            (site(published_deploy=published_deploy(site_id="other")), "deploy site_id does not match"),
            (site(published_deploy=published_deploy(state="building")), "must be ready and non-skipped"),
            (site(published_deploy=published_deploy(state=None)), "deploy state is missing or unsafe"),
            (site(published_deploy=published_deploy(context="branch-deploy")), "context must be production"),
            (site(published_deploy=published_deploy(skipped=True)), "must be ready and non-skipped"),
            (site(published_deploy=published_deploy(skipped="false")), "must be a boolean or null"),
            (site(published_deploy=published_deploy(commit_ref="A" * 40)), "commit_ref is missing or unsafe"),
            (site(published_deploy=published_deploy(commit_ref="a" * 39 + "\n")), "commit_ref is missing or unsafe"),
            (site(published_deploy=published_deploy(id="")), "deployment id is missing or unsafe"),
            (site(published_deploy=published_deploy(id="deploy\nunexpected=value")), "deployment id is missing or unsafe"),
        )
        for response, message in cases:
            with self.subTest(message=message):
                self.assert_lookup_rejected({**response, "marker": "do-not-disclose"}, message)

    def test_selects_exact_deploy_release_among_two_at_the_same_commit(self):
        other = deploy_release(OTHER_TAG, OTHER_DEPLOY_ID, f"https://{OTHER_DEPLOY_ID}--{SITE_NAME}.netlify.app")
        self.assertEqual(self.prepare_release([other, deploy_release()]), {
            "tag": TAG, "url": f"{REPO_URL}/releases/tag/{TAG}",
        })

    def test_missing_mismatched_malformed_and_duplicate_metadata_fail_closed(self):
        exact = deploy_release()
        body = exact["body"]
        cases = (
            [],
            [{**exact, "draft": True}],
            [{**exact, "prerelease": True}],
            [{**exact, "target_commitish": OTHER_COMMIT}],
            [{**exact, "body": body.replace(EXPECTED_COMMIT, OTHER_COMMIT)}],
            [{**exact, "body": body.replace(f"- Netlify deploy ID: {DEPLOY_ID}\n", "")}],
            [{**exact, "body": body.replace(f"- Netlify deploy: {DEPLOY_URL}\n", "")}],
            [{**exact, "body": body + f"- Netlify deploy ID: {DEPLOY_ID}\n"}],
            [{**exact, "body": body + f"- Netlify deploy: {DEPLOY_URL}\n"}],
            [{**exact, "body": body + f"Automated release for deployment commit {OTHER_COMMIT}.\n"}],
            [{**exact, "body": None}],
            [{**exact, "html_url": None}],
            [deploy_release(deploy_id=OTHER_DEPLOY_ID)],
            [deploy_release(deploy_url=ALIAS_URL)],
            [exact, deploy_release(OTHER_TAG)],
        )
        self.environment.update(NETLIFY_DEPLOY_ID=DEPLOY_ID, NETLIFY_DEPLOY_URL=DEPLOY_URL)
        for releases in cases:
            with self.subTest(releases=releases):
                result = self.select_release(releases)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("Expected exactly one published deploy-* release", result.stderr)

    def test_deployment_tag_must_resolve_to_target_commit(self):
        self.environment.update(NETLIFY_DEPLOY_ID=DEPLOY_ID, NETLIFY_DEPLOY_URL=DEPLOY_URL)
        for tag_target in (OTHER_COMMIT, ""):
            with self.subTest(tag_target=tag_target):
                self.environment["FAKE_TAG_TARGET"] = tag_target
                result = self.select_release([deploy_release()])
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_publish_notes_pin_the_verified_deploy_and_check_pointer_after_notes(self):
        self.prepare_release([deploy_release()])
        result = self.run_step(["node", "-e", NODE_HARNESS], input=PUBLISH_SCRIPT)
        self.assertEqual(result.returncode, 0, result.stderr)
        release = json.loads(result.stdout)["created"]
        self.assertEqual(release["target_commitish"], EXPECTED_COMMIT)
        self.assertEqual(release["tag_name"], "v0.1.0")
        self.assertIn(f"- Netlify production deploy: [{DEPLOY_ID}]({DEPLOY_URL})\n", release["body"])
        self.assertIn(f"- Deployment provenance release: [{TAG}]({REPO_URL}/releases/tag/{TAG})\n", release["body"])
        self.assertNotIn(ALIAS_URL, release["body"])
        self.assertEqual(self.trace.read_text().splitlines(), ["pointer", "notes", "pointer", "publish"])

    def test_changed_or_missing_published_pointer_stops_the_release_write(self):
        cases = (
            (site(published_deploy=published_deploy(id=OTHER_DEPLOY_ID)), "no longer publishes the verified deployment"),
            (site(name="renamed"), "no longer publishes the verified deployment"),
            (site(published_deploy=published_deploy(commit_ref=OTHER_COMMIT)), "commit_ref does not match target_commit"),
            (site(published_deploy=None), "published_deploy must be an object"),
            ("", "site response is not valid JSON"),
        )
        self.prepare_release([deploy_release()])
        for replacement, message in cases:
            with self.subTest(replacement=replacement):
                self.trace.write_text("", encoding="utf-8")
                self.set_response(replacement)
                result = self.run_step(["node", "-e", NODE_HARNESS], input=PUBLISH_SCRIPT)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertNotIn(SYNTHETIC_TOKEN, result.stderr)
                self.assertEqual(self.trace.read_text().splitlines(), ["notes", "pointer"])


if __name__ == "__main__":
    unittest.main()
