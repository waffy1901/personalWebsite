#!/usr/bin/env python3
"""Execute the real automatic-release shell with synthetic, offline providers."""
import importlib.util
import copy
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.dont_write_bytecode = True
from test_netlify_published_deploy import (  # noqa: E402
    COMMIT, CREATED, DEPLOY, OTHER, SITE, URL, deployment, site,
)
from check_netlify_deploy_state import NO_CONTENT_CHANGE_ERROR_MESSAGE  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / '.github/workflows/release-on-deploy.yml'
TOKEN = 'synthetic-token-do-not-disclose'
SITE_ENDPOINT = f'https://api.netlify.com/api/v1/sites/{SITE}'
LIST_ENDPOINT = SITE_ENDPOINT + '/deploys?production=true&per_page=100'
DEPLOY_ENDPOINT = f'https://api.netlify.com/api/v1/deploys/{DEPLOY}'


def job_lines(job):
    lines = WORKFLOW.read_text().splitlines()
    start = lines.index(f'  {job}:') + 1
    end = next((i for i in range(start, len(lines))
                if lines[i].strip() and not lines[i].startswith('    ')), len(lines))
    return lines[start:end]


def extract(step, key='run'):
    lines = WORKFLOW.read_text().splitlines()
    start = lines.index(f'      - name: {step}')
    for index in range(start + 1, len(lines)):
        if lines[index].startswith('      - name: '):
            break
        if lines[index].strip() == f'{key}: |':
            indent = len(lines[index]) - len(lines[index].lstrip())
            block = []
            for line in lines[index + 1:]:
                if line and len(line) - len(line.lstrip()) <= indent:
                    break
                block.append(line)
            return textwrap.dedent('\n'.join(block)) + '\n'
    raise AssertionError(f'Missing literal {key} for {step}')


RESOLVER = extract('Resolve Netlify production deploy')
GUARD = extract('Recheck published deployment before release')
INVENTORY = extract('Check deployment release inventory', 'script')
RELEASE = extract('Create GitHub release', 'script')

# Fake curl refuses all unknown URLs, enforces API timeouts, and repeats the
# last scripted response. No request can fall through to a real provider.
FAKE_CURL = r'''
import json, os, pathlib, sys
args = sys.argv[1:]
assert args[args.index('--connect-timeout') + 1] == '5'
assert args[args.index('--max-time') + 1] == '15'
url = args[-1]
root = pathlib.Path(os.environ['FIXTURE_ROOT'])
with (root / 'requests').open('a') as log:
    log.write(url + '\n')
responses = json.loads((root / 'responses.json').read_text())
assert url in responses, 'Unexpected URL'
counts_file = root / 'counts.json'
counts = json.loads(counts_file.read_text()) if counts_file.exists() else {}
index = counts.get(url, 0)
counts[url] = index + 1
counts_file.write_text(json.dumps(counts))
sequence = responses[url]
response = sequence[min(index, len(sequence) - 1)]
if isinstance(response, dict) and '_curl_exit' in response:
    sys.exit(response['_curl_exit'])
if isinstance(response, dict) and '_raw' in response:
    sys.stdout.write(response['_raw'])
else:
    json.dump(response, sys.stdout)
'''


class ReleaseWorkflowTest(unittest.TestCase):
    def run_shell(self, script, responses, overrides=None):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            fake_bin = root / 'bin'
            fake_bin.mkdir()
            (root / 'responses.json').write_text(json.dumps(responses))
            (root / 'output').write_text('')
            (root / 'requests').write_text('')
            (root / 'sleeps').write_text('')
            curl = fake_bin / 'curl'
            curl.write_text(f'#!{sys.executable}\n' + FAKE_CURL)
            curl.chmod(0o755)
            sleep = fake_bin / 'sleep'
            sleep.write_text('#!/bin/sh\n[ "$1" = 20 ] || exit 2\nprintf "20\\n" >> "$FIXTURE_ROOT/sleeps"\n')
            sleep.chmod(0o755)
            environment = {**os.environ, 'PATH': f'{fake_bin}{os.pathsep}{os.environ["PATH"]}',
                           'FIXTURE_ROOT': str(root), 'GITHUB_OUTPUT': str(root / 'output'),
                           'PYTHONDONTWRITEBYTECODE': '1', 'EXPECTED_COMMIT': COMMIT,
                           'NETLIFY_SITE_ID': SITE, 'NETLIFY_AUTH_TOKEN': TOKEN,
                           'NETLIFY_DEPLOY_ID': DEPLOY, 'NETLIFY_DEPLOY_URL': URL, 'NETLIFY_CREATED_AT': CREATED,
                           **(overrides or {})}
            result = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', script],
                                    cwd=ROOT, env=environment, capture_output=True,
                                    text=True, check=False, timeout=90)
            self.assertNotIn(TOKEN, result.stdout + result.stderr)
            self.assertNotIn('private-response-marker', result.stdout + result.stderr)
            return (result, (root / 'output').read_text(),
                    (root / 'requests').read_text().splitlines(),
                    (root / 'sleeps').read_text().splitlines())

    def resolve(self, published=None, attempts=None, selected=None, overrides=None):
        return self.run_shell(RESOLVER, {
            LIST_ENDPOINT: attempts if attempts is not None else [[deployment()]],
            DEPLOY_ENDPOINT: selected if selected is not None else [deployment()],
            SITE_ENDPOINT: published if published is not None else [site()],
        }, overrides)

    def guard(self, response=None, overrides=None):
        return self.run_shell(GUARD, {SITE_ENDPOINT: [site() if response is None else response]}, overrides)

    def assert_failed_without_outputs(self, result):
        process, output, _, _ = result
        self.assertNotEqual(process.returncode, 0, process.stdout + process.stderr)
        self.assertEqual(output, '')

    def test_exact_published_target_succeeds_with_immutable_outputs(self):
        process, output, requests, sleeps = self.resolve()
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(output, f'deployed=true\ndeploy_url={URL}\ndeploy_id={DEPLOY}\ncreated_at={CREATED}\n')
        self.assertEqual(requests, [LIST_ENDPOINT, SITE_ENDPOINT])
        self.assertEqual(sleeps, [])

    def test_creation_timestamp_is_validated_and_bound_to_the_final_guard(self):
        for value in (None, 12, '', '2026-02-30T00:00:00Z', CREATED + '\ndeployed=false'):
            with self.subTest(value=value):
                response = site(published_deploy=deployment(created_at=value))
                self.assert_failed_without_outputs(self.resolve(published=[response]))
                self.assert_failed_without_outputs(self.guard(response))
        changed = site(published_deploy=deployment(created_at='2026-10-09T23:54:32.999Z'))
        self.assert_failed_without_outputs(self.guard(changed))

    def test_ready_target_alone_times_out_for_different_id_even_same_sha(self):
        for fields in ({'id': OTHER}, {'id': OTHER, 'commit_ref': 'b' * 40}):
            with self.subTest(fields=fields):
                result = self.resolve(published=[site(published_deploy=deployment(**fields))])
                self.assert_failed_without_outputs(result)
                self.assertIn('Timed out', result[0].stdout)
                self.assertEqual(result[2].count(LIST_ENDPOINT), 1)
                self.assertEqual(result[2].count(DEPLOY_ENDPOINT), 44)
                self.assertEqual(result[2].count(SITE_ENDPOINT), 45)
                self.assertEqual(len(result[3]), 44)

    def test_delayed_publication_retains_selected_id_over_newer_skipped_attempt(self):
        process, output, requests, sleeps = self.resolve(
            attempts=[[deployment()], [deployment(id=OTHER, skipped=True)]],
            published=[site(published_deploy=deployment(id=OTHER)), site()])
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn(f'deploy_id={DEPLOY}', output)
        self.assertEqual(requests, [LIST_ENDPOINT, SITE_ENDPOINT, DEPLOY_ENDPOINT, SITE_ENDPOINT])
        self.assertEqual(sleeps, ['20'])

    def test_building_target_retained_until_ready_and_published(self):
        process, output, requests, _ = self.resolve(attempts=[[deployment(state='building')]])
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn('deployed=true', output)
        self.assertEqual(requests, [LIST_ENDPOINT, DEPLOY_ENDPOINT, SITE_ENDPOINT])

    def test_target_behind_newer_unrelated_skip_is_selected(self):
        process, output, _, _ = self.resolve(attempts=[[
            deployment(id=OTHER, commit_ref='b' * 40, skipped=True), deployment()]])
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn(f'deploy_id={DEPLOY}', output)

    def test_exact_skipped_and_no_content_signals_exit_without_release(self):
        for attempt in (deployment(skipped=True), deployment(state='error', skipped=None,
                        error_message=NO_CONTENT_CHANGE_ERROR_MESSAGE)):
            process, output, requests, sleeps = self.resolve(attempts=[[attempt]])
            self.assertEqual(process.returncode, 0, process.stderr)
            self.assertEqual(output, 'deployed=false\ndeploy_url=\ndeploy_id=\n')
            self.assertEqual(requests, [LIST_ENDPOINT])
            self.assertEqual(sleeps, [])

    def test_genuine_failure_is_not_skip(self):
        for attempt in (deployment(state='error', error_message='Build command failed'),
                        deployment(state='rejected'), deployment(state='error',
                        error_message=NO_CONTENT_CHANGE_ERROR_MESSAGE + ' ')):
            self.assert_failed_without_outputs(self.resolve(attempts=[[attempt]]))

    def test_wrong_site_and_malformed_attempt_fail_closed(self):
        for field, value in (('site_id', 'wrong-site'), ('id', None), ('state', None),
                             ('commit_ref', 'A' * 40), ('context', 'deploy-preview'),
                             ('id', 'x\ndeployed=true')):
            self.assert_failed_without_outputs(self.resolve(attempts=[[deployment(**{field: value})]]))
        for raw in ('', '{', '{"private":"private-response-marker"', '[NaN]',
                    '[{"id":"a","id":"b"}]'):
            self.assert_failed_without_outputs(self.resolve(attempts=[{'_raw': raw}]))

    def test_missing_malformed_and_wrong_site_pointer_fail_both_gates(self):
        invalid = [site(id='wrong-site'), site(name=None), site(name='x\ndeployed=true'),
                   site(published_deploy=None), {}, {'_raw': ''}, {'_raw': '{'},
                   {'_raw': '{"id":1,"id":2}'}, {'_raw': '{"id":NaN}'}]
        for field, value in (('site_id', 'wrong-site'), ('id', None), ('commit_ref', None),
                             ('state', None), ('state', 'error'), ('skipped', True),
                             ('context', None), ('id', 'a\ndeployed=true')):
            invalid.append(site(published_deploy=deployment(**{field: value})))
        for response in invalid:
            with self.subTest(response=response):
                self.assert_failed_without_outputs(self.resolve(published=[response]))
                self.assert_failed_without_outputs(self.guard(response))

    def test_selected_endpoint_cannot_substitute_identity(self):
        for selected in (deployment(id=OTHER), deployment(commit_ref='b' * 40),
                         deployment(site_id='wrong-site'), []):
            self.assert_failed_without_outputs(self.resolve(
                attempts=[[deployment(state='building')]], selected=[selected]))

    def test_api_errors_are_bounded_and_never_emit_success(self):
        for code in (22, 28):
            for response in (
                self.resolve(attempts=[{'_curl_exit': code}]),
                self.resolve(published=[{'_curl_exit': code}]),
                self.guard({'_curl_exit': code}),
            ):
                self.assert_failed_without_outputs(response)
                self.assertLessEqual(len(response[2]), 2)
                self.assertEqual(response[3], [])
        self.assertIn('    timeout-minutes: 40', WORKFLOW.read_text().split('  release:')[0])

    def test_final_guard_requires_same_identity_and_url_without_waiting(self):
        process, _, requests, sleeps = self.guard()
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(requests, [SITE_ENDPOINT])
        self.assertEqual(sleeps, [])
        for published in (deployment(id=OTHER), deployment(id=OTHER, commit_ref='b' * 40),
                          deployment(id='c' * 24, commit_ref='c' * 40)):
            result = self.guard(site(published_deploy=published))
            self.assert_failed_without_outputs(result)
            self.assertEqual(result[2], [SITE_ENDPOINT])
            self.assertEqual(result[3], [])
        self.assert_failed_without_outputs(self.guard(site(name='renamed-site')))
        self.assert_failed_without_outputs(self.guard(overrides={'NETLIFY_DEPLOY_URL': 'https://main--portfolio.netlify.app'}))

    def test_parallel_verification_jobs_both_gate_deploy_resolution(self):
        app = job_lines('verify')
        netlify = job_lines('verify_netlify')
        for job in (app, netlify):
            self.assertFalse(any(line.startswith('    needs:') for line in job))
            self.assertFalse(any('continue-on-error:' in line for line in job))
        for command in ('npm run lint', 'npm test', 'npm run build'):
            self.assertIn(f'        run: {command}', app)
        lint = (ROOT / '.github/workflows/workflow-lint.yml').read_text()
        for fixture in ('netlify_deploy_state', 'netlify_published_deploy', 'release_on_deploy_workflow'):
            command = f'python3 scripts/test_{fixture}.py'
            self.assertIn(command, '\n'.join(netlify))
            self.assertNotIn(command, '\n'.join(app))
            self.assertIn(command, lint)
        resolver = job_lines('resolve_deploy')
        self.assertIn('    needs: [verify, verify_netlify]', resolver)
        self.assertFalse(any(line.startswith('    if:') for line in resolver))
        self.assertIn('    needs: resolve_deploy', job_lines('release'))
        self.assertIn("    if: needs.resolve_deploy.outputs.deployed == 'true'", job_lines('release'))

    def test_production_smoke_runs_four_workers_after_release(self):
        smoke = job_lines('production-browser-smoke')
        self.assertIn('    needs: release', smoke)
        self.assertIn('    continue-on-error: true', smoke)
        self.assertIn('        run: npx playwright install --with-deps --only-shell chromium', smoke)
        self.assertIn('        run: npm run test:e2e:production -- --workers=4 --fully-parallel', smoke)
        upload = smoke.index('      - name: Upload browser failure evidence')
        self.assertEqual(smoke[upload + 1],
                         "        if: failure() || hashFiles('main/test-results/**/trace.zip') != ''")
        self.assertIn('            main/test-results/', smoke[upload:])

    def test_workflow_wires_http_checks_and_guard(self):
        source = WORKFLOW.read_text()
        steps = [line.strip()[8:] for line in source.splitlines() if line.startswith('      - name: ')]
        self.assertEqual(steps[steps.index('Create GitHub release') - 1],
                         'Recheck published deployment before release')
        checks = extract('Validate immutable deployment')
        for checker in ('routes', 'security-headers', 'artifacts'):
            self.assertIn(f'python3 scripts/check-deployed-{checker}.py --repo "$GITHUB_WORKSPACE" --site-url "$SITE_URL"', checks)
        for step in ('Validate deployed routes', 'Validate deployed security headers',
                     'Validate deployed artifacts', 'Validate legacy Netlify domain redirect'):
            self.assertIn(step, steps)
        self.assertIn('deploy_id: ${{ steps.resolve.outputs.deploy_id }}', source)
        self.assertEqual(steps[steps.index('Create GitHub release') - 2], 'Check deployment release inventory')
        self.assertIn('RELEASE_PLAN: ${{ steps.inventory.outputs.result }}', source)
        self.assertIn('created_at: ${{ steps.resolve.outputs.created_at }}', source)
        for variable, output in (('NETLIFY_DEPLOY_URL', 'deploy_url'), ('NETLIFY_DEPLOY_ID', 'deploy_id'),
                                 ('NETLIFY_CREATED_AT', 'created_at')):
            self.assertEqual(source.count(f'{variable}: ${{{{ needs.resolve_deploy.outputs.{output} }}}}'), 3)

    def create_release(self, deploy_url=URL, deploy_id=DEPLOY, created_at=CREATED, *, scenarios=False):
        result = subprocess.run(
            ['node', 'scripts/test_deployment_release.cjs'], cwd=ROOT,
            input=json.dumps({'inventory': INVENTORY, 'release': RELEASE, 'scenarios': scenarios}),
            capture_output=True, text=True, check=False,
            env={**os.environ, 'EXPECTED_COMMIT': COMMIT, 'NETLIFY_DEPLOY_ID': deploy_id,
                 'NETLIFY_DEPLOY_URL': deploy_url, 'NETLIFY_CREATED_AT': created_at})
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_publication_reconciliation_scenarios(self):
        self.assertEqual(self.create_release(scenarios=True)['tag_name'], 'deploy-20261009T235432Z-aaaaaaa')

    def test_actual_release_script_records_id_and_immutable_url(self):
        release = self.create_release()
        self.assertEqual(release['target_commitish'], COMMIT)
        self.assertIn(f'- Netlify deploy: {URL}', release['body'])
        self.assertIn(f'- Netlify deploy ID: {DEPLOY}', release['body'])
        self.assertFalse(release['draft'])
        self.assertEqual(release['make_latest'], 'false')

    def evidence_cli(self, packet):
        script = ROOT / '.codex/skills/portfolio-deployment-verifier/scripts/verify_deployment_evidence.py'
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'packet.json'
            path.write_text(json.dumps(packet))
            return subprocess.run([sys.executable, '-B', str(script), '--packet', str(path)],
                                  capture_output=True, text=True, check=False,
                                  env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1'})

    def producer_evidence(self, raw_fields):
        attempt = deployment(**raw_fields)
        capture = site(published_deploy=attempt)
        process, output, _, _ = self.resolve(published=[capture], attempts=[[attempt]])
        self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
        outputs = dict(line.split('=', 1) for line in output.splitlines())
        self.assertEqual(outputs, {'deployed': 'true', 'deploy_id': DEPLOY, 'deploy_url': URL, 'created_at': CREATED})
        final, _, _, _ = self.guard(capture, overrides={
            'NETLIFY_DEPLOY_URL': outputs['deploy_url'], 'NETLIFY_DEPLOY_ID': outputs['deploy_id'],
            'NETLIFY_CREATED_AT': outputs['created_at']})
        self.assertEqual(final.returncode, 0, final.stdout + final.stderr)
        release = self.create_release(outputs['deploy_url'], outputs['deploy_id'], outputs['created_at'])
        repository = 'waffy1901/personalWebsite'
        release['html_url'] = f"https://github.com/{repository}/releases/tag/{release['tag_name']}"
        return {'target_sha': COMMIT, 'site_id': SITE,
                'site_before': {'captured_at': '2026-10-10T00:00:00Z', 'site': copy.deepcopy(capture)},
                'site_after': {'captured_at': '2026-10-10T00:01:00Z', 'site': copy.deepcopy(capture)},
                'target_attempt': copy.deepcopy(attempt),
                'workflow': {'id': 42, 'run_attempt': 1,
                             'path': '.github/workflows/release-on-deploy.yml',
                             'repository': {'full_name': repository}, 'head_sha': COMMIT,
                             'head_branch': 'main', 'event': 'push', 'status': 'completed',
                             'conclusion': 'success',
                             'html_url': f'https://github.com/{repository}/actions/runs/42'},
                'release': release,
                'resolved_tag': {'tag_name': release['tag_name'], 'commit_sha': COMMIT}}

    def test_actual_producer_to_evidence_cli_accepts_alias_and_missing_raw_urls(self):
        alias = 'https://main--portfolio.netlify.app'
        for raw_fields in ({'deploy_ssl_url': URL}, {'deploy_ssl_url': alias}, {},
                           {'deploy_ssl_url': None, 'ssl_url': None},
                           {'ssl_url': 'https://portfolio.netlify.app'}):
            with self.subTest(raw_fields=raw_fields):
                packet = self.producer_evidence(raw_fields)
                result = self.evidence_cli(packet)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                evidence = json.loads(result.stdout)
                self.assertEqual(evidence['classification'], 'exact_target')
                self.assertTrue(evidence['provenance_verified'])
                self.assertFalse(evidence['live_behavior_verified'])
                self.assertEqual(evidence['published_after']['immutable_url'], URL)

    def test_actual_release_evidence_cli_rejects_altered_urls_and_identity(self):
        original = self.producer_evidence({'deploy_ssl_url': 'https://main--portfolio.netlify.app'})
        cases = []
        for suffix in ('.attacker.test', ':443', ':8443', '/other', '?preview=1', '#other'):
            packet = copy.deepcopy(original)
            packet['release']['body'] = packet['release']['body'].replace(URL, URL + suffix)
            cases.append((f'release-url-{suffix}', packet))
        for field, value in (('site_id', 'other-site'), ('id', OTHER), ('context', 'deploy-preview')):
            packet = copy.deepcopy(original)
            for key in ('site_before', 'site_after'):
                packet[key]['site']['published_deploy'][field] = value
            cases.append((f'published-{field}', packet))
        for field, value in (('id', 'other-site'), ('name', 'other-site'), ('name', None)):
            packet = copy.deepcopy(original)
            for key in ('site_before', 'site_after'):
                packet[key]['site'][field] = value
            cases.append((f'site-{field}-{value}', packet))
        # The producer deliberately ignores raw URLs; the evidence consumer must
        # still reject malformed captured values instead of hiding them behind
        # the valid canonical URL emitted by those actual producer steps.
        for field in ('deploy_ssl_url', 'ssl_url'):
            cases.append((f'malformed-{field}', self.producer_evidence({field: 'https://bad/path'})))
        for label, packet in cases:
            with self.subTest(case=label):
                result = self.evidence_cli(packet)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertIn('Invalid deployment evidence:', result.stderr)

    def test_identical_ten_public_artifacts_do_not_establish_frontend_identity(self):
        path = ROOT / 'scripts/check-deployed-artifacts.py'
        spec = importlib.util.spec_from_file_location('artifact_counterexample', path)
        artifacts = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = artifacts
        spec.loader.exec_module(artifacts)
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / 'target'
            serving = Path(temporary) / 'serving'
            target.mkdir()
            serving.mkdir()
            for artifact in artifacts.ARTIFACTS:
                body = (ROOT / 'main/public' / artifact.path).read_bytes()
                (target / artifact.path).write_bytes(body)
                (serving / artifact.path).write_bytes(body)
            for name, wanted, actual in (('app.js', b'console.log("target")', b'console.log("other")'),
                                         ('app.css', b'body{color:blue}', b'body{color:red}')):
                (target / name).write_bytes(wanted)
                (serving / name).write_bytes(actual)
                self.assertNotEqual((target / name).read_bytes(), (serving / name).read_bytes())
            compared = []
            for artifact in artifacts.ARTIFACTS:
                request = f'https://waffy.dev/{artifact.path}'
                response = artifacts.HttpResponse(200, request, '', artifact.content_type,
                                                   (serving / artifact.path).read_bytes())
                self.assertEqual(artifacts.validate_artifact_response(
                    artifact, (target / artifact.path).read_bytes(), response, request), [])
                compared.append(artifact.path)
            self.assertEqual(len(compared), 10)
        published_other = site(published_deploy=deployment(id=OTHER, commit_ref='b' * 40))
        self.assert_failed_without_outputs(self.resolve(published=[published_other]))
        self.assert_failed_without_outputs(self.guard(published_other))


def run_group(names):
    # Each child uses the standard unittest CLI with its own process state.
    return subprocess.run([sys.executable, __file__, *names], check=False).returncode


def run_parallel():
    # Balance the full polling timeouts against the many shorter fixtures.
    timeouts = ['ReleaseWorkflowTest.test_ready_target_alone_times_out_for_different_id_even_same_sha']
    identity = [
        'ReleaseWorkflowTest.test_identical_ten_public_artifacts_do_not_establish_frontend_identity',
        'ReleaseWorkflowTest.test_missing_malformed_and_wrong_site_pointer_fail_both_gates',
    ]
    discovered = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    remaining = [test.id().removeprefix(f'{__name__}.') for suite in discovered for test in suite]
    for name in timeouts + identity:
        remaining.remove(name)

    groups = [timeouts, identity, remaining]
    with ThreadPoolExecutor(max_workers=3) as pool:
        statuses = list(pool.map(run_group, filter(bool, groups)))
    return int(any(statuses))


if __name__ == '__main__':
    if len(sys.argv) == 1:
        raise SystemExit(run_parallel())
    unittest.main()
