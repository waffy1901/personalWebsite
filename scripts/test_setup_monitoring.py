"""Exercise the entire guided setup with in-memory APIs, fake time and no network."""

from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
import io
import json
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs

import setup_monitoring as m

CAP = "glc_offline_bootstrap"
EMAIL = "private@example.invalid"
HOST = "demo.grafana.net"
SM = "synthetic-monitoring-api-us-east-0.grafana.net"
PROM = "https://prometheus-us-east-0.grafana.net"
BUILTIN = {"type": "prometheus", "uid": "grafanacloud-prom", "isDefault": True,
           "name": "grafanacloud-demo-prom",
           "url": "https://prometheus-us-east-0-local-nlb.internal.grafana.net/api/prom"}
ADMIN = "/api/instances/7/api/serviceaccounts"
POLICY = "/api/v1/accesspolicies?region=prod-us-east-0"
PREFIX = "/apis/rules.alerting.grafana.app/v1beta1/namespaces/stacks-7/alertrules"
AVAILABILITY = PREFIX + "/waffy-home-availability"
LATENCY = PREFIX + "/waffy-home-latency"
OWNER = "/apis/notifications.alerting.grafana.app/v1beta1/namespaces/stacks-7/receivers"
INHIBIT = OWNER.replace("receivers", "inhibitionrules")
PROXY = "/api/datasources/proxy/uid/synthetics/sm"
NOW = 1_800_000_030
VERSION = "1700000000000000000"


def matrix(end, probes=m.PROBES):
    return [{"metric": {"__name__": label, "probe": probe, "instance": m.HOME,
                        "job": m.JOB, "config_version": VERSION},
             "values": [[end - 600 + 120 * i + offset, value] for i in range(5)]}
            for label, value in [("probe_success", "1"), ("probe_duration_seconds", "0.4")]
            for offset, probe in enumerate(probes)]


class FakeCloud:
    def __init__(self):
        self.stack = {"id": 7, "slug": "demo", "url": "https://" + HOST,
                      "regionSyntheticMonitoringApiUrl": "https://" + SM,
                      "hmInstancePromId": 8, "hlInstanceId": 9, "hmInstancePromUrl": PROM,
                      "regionSlug": "prod-us-east-0", "plan": "gcloud", "planName": "Grafana Cloud"}
        self.page = {"items": [self.stack], "total": 1, "pages": 1}
        self.sources = [{"type": "prometheus", "uid": "metrics", "url": PROM + "/api/prom"}]
        self.policies, self.checks, self.calls, self.resources = [], [], [], {}
        self.failure = None
        self.probes = m.PROBES
        self.samples = matrix
        self.snoozes = []
        self.now = NOW
        self.alerts = [{"name": "default"}]

    def wait(self, seconds):
        self.snoozes.append(seconds)
        self.now += seconds

    def connection(self, host, timeout, context):
        self.host = host
        return self

    def request(self, method, path, body, headers):
        if body:
            if headers["Content-Type"].endswith("urlencoded"):
                body = {k: v[0] for k, v in parse_qs(body.decode()).items()}
            else:
                body = json.loads(body)
        token = headers["Authorization"].removeprefix("Bearer ")
        self.calls.append((self.host, path, method, token, deepcopy(body)))
        self.status = 200
        if self.failure and self.failure[:2] == (method, path):
            self.status, self.result = self.failure[2], {"error": CAP + EMAIL}
            return
        self.result = self.reply(path, method, body)

    def reply(self, path, method, body):
        if path == "/api/instances":
            return self.page
        if path == ADMIN:
            return {**body, "id": 10}
        if path == ADMIN + "/10/tokens":
            return {"key": "stack_admin"}
        if path == ADMIN + "/10":
            return {}
        if path == "/api/datasources":
            return self.sources
        if path == POLICY:
            if method == "GET":
                return {"items": self.policies}
            self.policies.append({**body, "id": "policy-id"})
            return self.policies[-1]
        if path == "/api/v1/tokens?region=prod-us-east-0":
            return {**body, "token": "sm_publisher"}
        if path == "/api/v1/register/install":
            return {"accessToken": "sm_disposable"}
        if path.startswith(("/api/v1/", PROXY)):
            route = path.removeprefix("/api/v1").removeprefix(PROXY)
            if route == "/probe/list":
                return [{"id": i + 1, "name": name, "online": True, "public": True}
                        for i, name in enumerate(self.probes)]
            if route == m.CHECKS:
                return self.checks
            if route == "/check/add":
                self.checks = [{**body, "id": 17, "modified": 1700000000}]
                return self.checks[0]
            if route == "/check/update":
                self.checks = [body]
                return body
            if route == "/check/17/alerts":
                if method == "PUT":
                    self.alerts = body["alerts"]
                return {"alerts": self.alerts}
            if route == "/token/delete":
                return {}
        if path in ("/api/datasources/proxy/uid/metrics/api/v1/query",
                    "/api/datasources/proxy/uid/grafanacloud-prom/api/v1/query"):
            query = body["query"]
            kind = "matrix" if query.startswith("{") else "vector"
            if kind == "matrix":
                result = self.samples(int(body["time"]))
            else:
                result = [{"metric": {}, "value": [0, "-6" if "signed majority" in query else "0.4"]}]
            return {"status": "success", "data": {"resultType": kind, "result": result}}
        if path.startswith("/apis/"):
            if method == "POST":
                name = body["metadata"]["name"]
                body["metadata"].update(uid=name, resourceVersion="1")
                self.resources[path + "/" + name] = body
                return body
            if method == "PATCH":
                meta = self.resources[path]["metadata"]
                if body["metadata"]["resourceVersion"] != meta["resourceVersion"]:
                    self.status = 409
                    return {}
                meta["resourceVersion"] = str(int(meta["resourceVersion"]) + 1)
                self.resources[path]["spec"].update(body["spec"])
                return self.resources[path]
            if method == "DELETE":
                return self.resources.pop(path)
            if path in self.resources:
                return self.resources[path]
            return {"items": [obj for k, obj in self.resources.items() if k.startswith(path + "/")]}
        raise RuntimeError("Unexpected API path")

    def getresponse(self):
        return self

    def read(self, limit):
        return json.dumps(self.result).encode()

    def close(self):
        pass


class SetupTest(unittest.TestCase):
    def setUp(self):
        self.cloud = FakeCloud()
        connection = patch.object(m, "HTTPSConnection", self.cloud.connection)
        connection.start()
        self.addCleanup(connection.stop)

    def cli(self, answers=(), args=None, secrets=(CAP, EMAIL, EMAIL), tty=True, expected=0):
        output = io.StringIO()
        with redirect_stderr(output), redirect_stdout(output), \
                patch.object(m.sys.stdin, "isatty", return_value=tty), \
                patch.object(m.sys.stderr, "isatty", return_value=tty), \
                patch.object(m, "getpass", side_effect=secrets), \
                patch("builtins.input", side_effect=answers), \
                patch.object(m.time, "time", side_effect=lambda: self.cloud.now), \
                patch.object(m.time, "sleep", self.cloud.wait):
            result = m.main(["--apply"] if args is None else args)
        log = output.getvalue()
        for value in (CAP, EMAIL, "sm_publisher", "sm_disposable", "stack_admin"):
            self.assertNotIn(value, log)
        self.assertEqual(result, expected, log)
        return log

    def test_discovery_only(self):
        for trial, name, candidate in (
                (0, "Cloud Free", "Free"), (False, "Grafana Cloud Free", "Free"),
                (1, "Grafana Cloud", "trial"), (True, "Cloud Free", "trial"),
                (1, "Cloud Trial", "trial"), (True, "Unlimited Usage Trial", "trial")):
            with self.subTest(trial=trial, name=name):
                self.cloud.stack.update(trial=trial, planName=name)
                self.cloud.calls.clear()
                log = self.cli(args=[], secrets=[CAP])
                self.assertIn("Discovery only", log)
                self.assertIn(f"{candidate} stack candidate", log)
                self.assertIn("66,960", log)
                self.assertIn("100,000", log)
                self.assertIn("33,040", log)
                self.assertEqual(self.cloud.calls, [("grafana.com", "/api/instances", "GET", CAP, None)])

    def test_no_piped_credentials_or_secret_arguments(self):
        self.cli(tty=False, expected=1)
        self.cli(args=[CAP], expected=1)
        self.cli(secrets=["invalid"], expected=1)
        self.assertEqual(self.cloud.calls, [])

    def test_auth_failure_redirect_and_error_body_are_never_followed_or_printed(self):
        for code in (301, 307, 401, 403, 500):
            self.cloud.failure = ("GET", "/api/instances", code)
            self.assertIn(str(code), self.cli(expected=1))
        self.assertEqual(len(self.cloud.calls), 5)

    def test_missing_ambiguous_paid_and_unsafe_stack(self):
        for field, value in (("planName", "Pro"), ("plan", "paid"),
                             ("url", "https://demo.grafana.net@host.invalid"),
                             ("regionSyntheticMonitoringApiUrl", "http://" + SM),
                             ("regionSyntheticMonitoringApiUrl", "https://" + SM + ".invalid")):
            with patch.dict(self.cloud.stack, {field: value}):
                self.cli(expected=1)
        for field, value in (("total", 0), ("total", 2), ("pages", 2), ("items", [])):
            with patch.dict(self.cloud.page, {field: value}):
                self.cli(expected=1)
        self.assertTrue(all(c[2] == "GET" for c in self.cloud.calls))

    def test_malformed_or_inconsistent_trial_and_paid_plan(self):
        for value in (None, "1", "false", 1.0, 2, -1, [], {}):
            with self.subTest(trial=value), patch.dict(self.cloud.stack, trial=value):
                self.assertIn("Unrecognized trial status", self.cli(expected=1))
        for fields in ({"planName": "Cloud Trial"}, {"trial": False, "planName": "Unlimited Usage Trial"},
                       {"trial": 0, "plan": "trial"}, {"trial": 1, "planName": "Pro"},
                       {"trial": True, "plan": "paid"}, {"trial": 1, "planName": "Unknown"}):
            with self.subTest(fields=fields), patch.dict(self.cloud.stack, fields):
                self.assertIn("recognized Grafana Cloud", self.cli(expected=1))
        self.assertTrue(all(c[2] == "GET" for c in self.cloud.calls))

    def test_free_trial_requires_matching_plan_and_affirmative_flag(self):
        self.cloud.stack.update(plan="free-trial", planName="Free Trial")
        for fields in ({"trial": 1}, {"trial": True, "plan": "FREE-TRIAL", "planName": "FREE TRIAL"}):
            with self.subTest(fields=fields), patch.dict(self.cloud.stack, fields):
                self.assertIn("trial stack candidate", self.cli(args=[], secrets=[CAP]))
        for fields in ({}, {"trial": 0}, {"trial": False}, {"trial": "1"},
                       {"trial": 1, "planName": "Cloud Free"}, {"trial": 1, "planName": "Pro"},
                       {"trial": 1, "plan": "paid"}, {"trial": 1, "plan": "gcloud"}):
            with self.subTest(fields=fields), patch.dict(self.cloud.stack, fields):
                self.cli(args=[], secrets=[CAP], expected=1)
        self.assertTrue(all(c[2] == "GET" for c in self.cloud.calls))

    def test_trial_full_setup_at_exact_free_limit(self):
        self.cloud.stack.update(trial=1, planName="Cloud Free")
        log = self.cli(["33040", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"])
        self.assertIn("trial stack candidate", log)
        self.assertIn("100,000 API test executions", log)
        self.assertIn("Remaining under the Free limit: 0.", log)
        self.assertTrue(self.cloud.checks[0]["enabled"])
        self.assertIn("Both production rules enabled", log)
        self.assertEqual(self.cloud.calls[-1][1:3], (ADMIN + "/10", "DELETE"))

    def test_unknown_or_excess_usage_blocks_all_writes(self):
        for trial in (0, True):
            self.cloud.stack["trial"] = trial
            for amount in ("", "unknown", "-1", "0.5", "1e3", "33,040", "33041"):
                with self.subTest(trial=trial, amount=amount):
                    log = self.cli([amount, "APPLY", "NEW"], expected=1)
                    self.assertIn("exceed" if amount == "33041" else "whole number", log)
        self.assertTrue(all(c[2] == "GET" for c in self.cloud.calls))

    def test_schedule_rounding_and_over_budget_guard(self):
        with patch.object(m, "FREQUENCY_MS", 180_001), patch.object(m, "TIMEOUT_MS", 60_000):
            self.assertEqual(m.scheduled_executions(2), 29_760)
            self.assertIn("44,640", self.cli(args=[], secrets=[CAP]))
            with patch.object(m, "TIMEOUT_MS", 60_001):
                self.assertEqual(m.scheduled_executions(2), 59_520)
                self.assertIn("89,280", self.cli(args=[], secrets=[CAP]))
        with patch.object(m, "FREQUENCY_MS", 60_000):
            self.assertIn("scheduled check exceeds", self.cli(["0", "APPLY"], expected=1))
        with patch.object(m, "TIMEOUT_MS", 60_001):
            for args in ([], ["--apply"]):
                self.assertIn("scheduled check exceeds", self.cli(["0", "APPLY", "NEW"], args, expected=1))
        self.assertTrue(all(c[2] == "GET" for c in self.cloud.calls))

    def test_invalid_email_or_missing_confirmation(self):
        for email in ("a", "a@example.invalid;other@example.invalid", "a@x.de\nb@x.de"):
            self.cli(secrets=[CAP, email, email], expected=1)
        self.cli(secrets=[CAP, EMAIL, "different"], expected=1)
        self.assertIn("Setup declined", self.cli(["0", ""], expected=1))
        self.assertTrue(all(c[2] == "GET" for c in self.cloud.calls))

    def test_complete_setup_scopes_separation_recovery_and_test_cleanup(self):
        self.cli(["0", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"])
        c = self.cloud
        for host, path, method, token, body in c.calls:
            self.assertEqual(token, {"grafana.com": CAP, HOST: "stack_admin",
                                     SM: "sm_publisher" if path.endswith("/install") else "sm_disposable"}[host])
            self.assertNotIn(CAP, str(body))
            self.assertNotIn("routingtrees", path)
        self.assertEqual(c.policies[0]["realms"], [{"type": "stack", "identifier": "7"}])
        self.assertCountEqual(c.policies[0]["scopes"], ["stacks:read", "metrics:write", "logs:write", "traces:write"])
        self.assertEqual(c.calls[2][4]["secondsToLive"], 3600)
        self.assertEqual(c.calls[-1][1:3], (ADMIN + "/10", "DELETE"))
        self.assertTrue(any(p[1:3] == ("/api/v1/token/delete", "DELETE") for p in c.calls))
        self.assertFalse(any("test" in path for path in c.resources))
        self.assertEqual(c.snoozes, [1140])
        check, = c.checks
        self.assertTrue(check["enabled"])
        self.assertEqual((check["frequency"], check["timeout"], check["probes"]), (120000, 10000, [1, 2, 3]))
        self.assertEqual(check["settings"]["http"]["validStatusCodes"], [200])
        self.assertEqual(c.alerts, [])
        contacts = {body["metadata"]["name"]: body["spec"]["integrations"][0]["version"]
                    for _, path, method, _, body in c.calls if path == OWNER and method == "POST"}
        self.assertEqual(contacts, {"waffy-home-email": "v1", "waffy-home-test-email": "v1"})
        receiver = c.resources[OWNER + "/waffy-home-email"]["spec"]["integrations"][0]
        self.assertEqual(receiver["settings"]["addresses"], EMAIL)
        self.assertFalse(receiver["disableResolveMessage"])
        for name in ("availability", "latency"):
            rule = c.resources[PREFIX + "/waffy-home-" + name]["spec"]
            self.assertFalse(rule["paused"])
            self.assertEqual(rule["execErrState"], "KeepLast")
            self.assertEqual(rule["noDataState"], "KeepLast")
            self.assertEqual(rule["notificationSettings"]["repeatInterval"], "24h")
            self.assertIn(f'config_version="{VERSION}"', rule["expressions"]["A"]["model"]["expr"])
            test = next(c[4]["spec"] for c in c.calls if c[1] == PREFIX and
                        c[2] == "POST" and c[4]["metadata"]["name"] == "waffy-home-test-" + name)
            self.assertEqual(test["labels"]["environment"], "test")
            self.assertEqual(test["notificationSettings"]["repeatInterval"], "4m")
            self.assertNotIn("START", test["expressions"]["A"]["model"]["expr"])
        availability = c.resources[PREFIX + "/waffy-home-availability"]["spec"]
        self.assertEqual(availability["expressions"]["B"]["model"]["conditions"][0]["unloadEvaluator"],
                         {"type": "lt", "params": [-3.5]})
        inhibitions = {body["metadata"]["name"]: body["spec"]
                       for _, path, method, _, body in c.calls if path == INHIBIT and method == "POST"}
        for env, prefix, title in (("production", "waffy-home", "Waffy"),
                                   ("test", "waffy-home-test", "TestWaffy")):
            inhibit = inhibitions[prefix + "-suppression"]
            self.assertEqual(inhibit["equal"], ["service", "environment"])
            for side, name, severity in (("source_matchers", "Availability", "critical"),
                                         ("target_matchers", "Latency", "warning")):
                self.assertEqual(inhibit[side], [
                    {"label": "alertname", "type": "=", "value": title + name},
                    {"label": "environment", "type": "=", "value": env},
                    {"label": "service", "type": "=", "value": m.JOB},
                    {"label": "severity", "type": "=", "value": severity},
                ])

    def test_changed_inhibition_matcher_rejected_on_resume(self):
        self.cli(["0", "APPLY", "NEW", ""])
        inhibit = self.cloud.resources[INHIBIT + "/waffy-home-suppression"]["spec"]
        inhibit["target_matchers"][0]["value"] = "OtherAlert"
        self.assertIn("Existing resource conflicts", self.cli(["0", "APPLY", "RESUME"], expected=1))
        self.assertFalse(any(c[2] == "PATCH" for c in self.cloud.calls))

    def test_north_virginia_alias_used_in_all_selectors_and_resume(self):
        self.cloud.probes = ("NorthVirginia", "Frankfurt", "Singapore")
        self.cloud.samples = lambda end: matrix(end, self.cloud.probes)
        self.cli(["0", "APPLY", "NEW", ""])
        self.cli(["0", "APPLY", "RESUME", "SEND", "VERIFIED", "ENABLE"])
        for name in ("availability", "latency"):
            rule = self.cloud.resources[PREFIX + "/waffy-home-" + name]["spec"]
            expression = rule["expressions"]["A"]["model"]["expr"]
            template = (m.ROOT / (name + ".promql")).read_text()
            self.assertEqual(expression, template.replace("North Virginia", "NorthVirginia")
                             .replace('config_version="1"', f'config_version="{VERSION}"'))
            self.assertFalse(rule["paused"])

    def test_ambiguous_or_nonexact_probe_names_stop_before_check_creation(self):
        for names in (("North Virginia", "NorthVirginia"), ("northvirginia",), ("North Virginia ",)):
            with self.subTest(names=names):
                self.cloud = FakeCloud()
                self.cloud.probes = names + m.PROBES[1:]
                with patch.object(m, "HTTPSConnection", self.cloud.connection):
                    self.assertIn("offline or ambiguous", self.cli(["0", "APPLY", "NEW"], expected=1))
                self.assertFalse(self.cloud.checks)

    def test_mixed_or_mismatched_probe_labels_stop_before_alerts(self):
        self.cloud.probes = ("NorthVirginia", "Frankfurt", "Singapore")
        self.assertIn("Unexpected probe labels", self.cli(["0", "APPLY", "NEW"], expected=1))
        self.assertFalse(any(path.startswith(PREFIX) for path in self.cloud.resources))
        data = matrix(NOW, self.cloud.probes)
        data[0]["metric"]["probe"] = "North Virginia"
        with self.assertRaisesRegex(m.Stop, "Unexpected probe labels"):
            m.samples(data, NOW, self.cloud.probes)

    def test_paused_resume_then_already_active(self):
        self.cli(["0", "APPLY", "NEW", ""])
        self.assertTrue(self.cloud.resources[PREFIX + "/waffy-home-latency"]["spec"]["paused"])
        for name in ("availability", "latency"):
            spec = self.cloud.resources[PREFIX + "/waffy-home-" + name]["spec"]
            spec["notificationSettings"]["repeatInterval"] = "1d"
            spec["expressions"]["A"]["relativeTimeRange"]["from"] = "10m0s"
        before = len(self.cloud.calls)
        self.assertIn("exceed", self.cli(["33041", "APPLY", "RESUME"], expected=1))
        self.assertEqual(len(self.cloud.calls), before + 1)
        self.cli(["33040", "APPLY", "RESUME", "SEND", "VERIFIED", "ENABLE"])
        self.assertIn("already active", self.cli(["0", "APPLY", "RESUME"]))
        self.assertEqual(len(self.cloud.policies), 1)
        self.assertEqual(sum(c[1].endswith("/check/add") for c in self.cloud.calls), 1)

    def test_duration_aliases_are_limited_to_the_expected_rule_fields(self):
        rule = m.alerts("metrics", "", EMAIL, ["", ""])[-1]
        for path, requested, actual in (
                (("notificationSettings", "repeatInterval"), "24h", "2d"),
                (("notificationSettings", "repeatInterval"), "4m", "1d"),
                (("expressions", "A", "relativeTimeRange", "from"), "10m", "10m1s"),
                (("expressions", "A", "relativeTimeRange", "from"), "5m", "10m0s"),
                (("notificationSettings", "groupInterval"), "24h", "1d"),
                (("expressions", "A", "relativeTimeRange", "to"), "10m", "10m0s")):
            with self.subTest(path=path, actual=actual):
                expected, saved = deepcopy(rule), deepcopy(rule)
                for obj, value in ((expected, requested), (saved, actual)):
                    field = obj["spec"]
                    for key in path[:-1]:
                        field = field[key]
                    field[path[-1]] = value
                self.assertFalse(m.matches(saved, expected))

    def test_unconfirmed_delivery_and_failed_activation_leave_production_paused(self):
        self.cli(["0", "APPLY", "NEW", "SEND", ""])
        self.cloud.failure = ("PATCH", PREFIX + "/waffy-home-latency", 409)
        self.cli(["0", "APPLY", "RESUME", "SEND", "VERIFIED", "ENABLE"], expected=1)
        for path, obj in self.cloud.resources.items():
            self.assertNotIn("-test", path)
            if path.startswith(PREFIX):
                self.assertTrue(obj["spec"]["paused"])

    def test_lost_activation_response_pauses_both_rules_and_can_resume(self):
        self.check_interrupted_activation(applied=True)

    def test_ignored_activation_pauses_both_rules_and_can_resume(self):
        self.check_interrupted_activation(applied=False)

    def check_interrupted_activation(self, applied):
        reply = self.cloud.reply

        def interrupt(path, method, body):
            if path == LATENCY and method == "PATCH" and not body["spec"]["paused"]:
                if applied:
                    reply(path, method, body)
                    raise TimeoutError(CAP + EMAIL)
                return self.cloud.resources[path]  # Acknowledged, but still paused.
            return reply(path, method, body)

        with patch.object(self.cloud, "reply", interrupt):
            log = self.cli(["0", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"], expected=1)
        self.assertIn("Interrupted or invalid" if applied else "Readback mismatch", log)
        rules = [self.cloud.resources[p]["spec"] for p in (AVAILABILITY, LATENCY)]
        self.assertEqual([rule["paused"] for rule in rules], [True, True])
        writes = [(p, body["spec"]["paused"]) for _, p, method, _, body in self.cloud.calls
                  if method == "PATCH"]
        expected = [(AVAILABILITY, False), (LATENCY, False)]
        if applied:
            expected.append((LATENCY, True))
        self.assertEqual(writes, expected + [(AVAILABILITY, True)])
        self.cli(["0", "APPLY", "RESUME", "SEND", "VERIFIED", "ENABLE"])
        self.assertEqual([rule["paused"] for rule in rules], [False, False])

    def test_activation_recovery_skips_changed_rule_and_still_pauses_other_rule(self):
        for field, key, value in (("metadata", "uid", "replacement"), ("spec", "title", "Edited")):
            with self.subTest(key=key):
                cloud = FakeCloud()
                reply = cloud.reply

                def change_rule(path, method, body):
                    result = reply(path, method, body)
                    if path == LATENCY and method == "PATCH":
                        result[field][key] = value
                    return result

                with patch.object(m, "HTTPSConnection", cloud.connection), patch.object(cloud, "reply", change_rule):
                    log = self.cli(["0", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"], expected=1)
                self.assertIn("Readback mismatch", log)
                self.assertIn("Inspect both production rules manually", log)
                self.assertTrue(cloud.resources[AVAILABILITY]["spec"]["paused"])
                self.assertEqual(sum(c[1:3] == (LATENCY, "PATCH") for c in cloud.calls), 1)

    def test_recovery_verifies_pause_and_preserves_original_failure(self):
        self.cloud.failure = ("PATCH", LATENCY, 409)
        reply = self.cloud.reply

        def ignore_pause(path, method, body):
            if path == AVAILABILITY and method == "PATCH" and body["spec"]["paused"]:
                return self.cloud.resources[path]
            return reply(path, method, body)

        with patch.object(self.cloud, "reply", ignore_pause):
            log = self.cli(["0", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"], expected=1)
        self.assertIn("HTTP 409", log)
        self.assertIn("Recovery incomplete", log)
        self.assertIn("Inspect both production rules manually", log)

    def test_admin_cleanup_failure_preserves_activation_conflict(self):
        self.cloud.failure = ("PATCH", LATENCY, 409)
        reply = self.cloud.reply

        def fail_cleanup(path, method, body):
            if path == ADMIN + "/10" and method == "DELETE":
                self.cloud.status = 503
                return {"error": CAP + EMAIL}
            return reply(path, method, body)

        with patch.object(self.cloud, "reply", fail_cleanup):
            log = self.cli(["0", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"], expected=1)
        self.assertIn("Grafana refused PATCH (HTTP 409)", log)
        self.assertIn("Inspect both production rules manually", log)
        self.assertIn("Check and remove the temporary admin service account manually", log)
        self.assertEqual(sum(c[1:3] == (ADMIN + "/10", "DELETE") for c in self.cloud.calls), 1)
        self.assertTrue(self.cloud.resources[AVAILABILITY]["spec"]["paused"])
        self.assertEqual(sum(c[1:3] == (LATENCY, "PATCH") for c in self.cloud.calls), 1)

    def test_admin_cleanup_failure_alone_fails_setup(self):
        self.cloud.failure = ("DELETE", ADMIN + "/10", 503)
        log = self.cli(["0", "APPLY", "NEW", ""], expected=1)
        self.assertIn("Grafana refused DELETE (HTTP 503)", log)
        self.assertIn("Check and remove the temporary admin service account manually", log)
        self.assertEqual(sum(c[1:3] == (ADMIN + "/10", "DELETE") for c in self.cloud.calls), 1)

    def test_conflicting_activation_does_not_undo_another_writer(self):
        reply = self.cloud.reply

        def race(path, method, body):
            result = reply(path, method, body)
            if path == LATENCY and method == "PATCH" and not body["spec"]["paused"]:
                # A concurrent writer applied the same change first. Our PATCH was rejected.
                self.cloud.status = 409
            return result

        with patch.object(self.cloud, "reply", race):
            log = self.cli(["0", "APPLY", "NEW", "SEND", "VERIFIED", "ENABLE"], expected=1)
        self.assertIn("HTTP 409", log)
        self.assertIn("Inspect both production rules manually", log)
        self.assertTrue(self.cloud.resources[AVAILABILITY]["spec"]["paused"])
        self.assertFalse(self.cloud.resources[LATENCY]["spec"]["paused"])
        self.assertEqual(sum(c[1:3] == (LATENCY, "PATCH") for c in self.cloud.calls), 1)

    def test_existing_proxy_avoids_registration_and_conflicts_abort(self):
        self.cloud.sources.append({"type": "synthetic-monitoring-datasource", "uid": "synthetics"})
        self.cli(["0", "APPLY", ""])
        self.cli(["0", "APPLY", ""])
        self.cloud.checks[0]["target"] = "https://other.invalid/"
        self.cli(["0", "APPLY"], expected=1)
        self.assertEqual(self.cloud.policies, [])
        self.assertEqual(sum(c[1].endswith("/check/add") for c in self.cloud.calls), 1)
        self.assertFalse(any(c[0] == SM for c in self.cloud.calls))

    def test_partial_failure_revokes_credentials_and_refuses_second_install(self):
        self.cloud.failure = ("GET", "/api/v1/probe/list", 500)
        self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertEqual([c[1] for c in self.cloud.calls[-2:]], ["/api/v1/token/delete", ADMIN + "/10"])
        self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertEqual(len(self.cloud.policies), 1)
        self.assertEqual(self.cloud.calls[-1][1], ADMIN + "/10")

    def test_occupied_receiver_blocks_installation_before_any_billable_check(self):
        self.cloud.resources[OWNER + "/unrelated"] = m.resource(
            m.RECEIVER, "unrelated", {"title": "waffy-home-email"})
        self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertFalse(self.cloud.policies or self.cloud.checks)
        self.assertEqual(self.cloud.calls[-1][1], ADMIN + "/10")

    def test_wrong_datasource_path_and_ambiguous_prometheus_abort_before_installation(self):
        for url in (PROM + "/api/prom/another", PROM + ".other.invalid", PROM):
            self.cloud.sources = [{"type": "prometheus", "uid": "other", "url": url}]
            if url == PROM:
                self.cloud.sources.append({"type": "prometheus", "uid": "same", "url": PROM})
            self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertFalse(self.cloud.policies or self.cloud.checks)

    def test_builtin_prometheus_alias_uses_stack_proxy_despite_unrelated_source(self):
        self.cloud.sources = [{"type": "prometheus", "uid": "other", "url": "https://other.invalid"},
                              BUILTIN]
        self.cli(["0", "APPLY", "NEW", ""])
        queries = [(host, path) for host, path, *_ in self.cloud.calls if path.endswith("/api/v1/query")]
        self.assertTrue(queries)
        self.assertEqual(set(queries), {(HOST, "/api/datasources/proxy/uid/grafanacloud-prom/api/v1/query")})
        self.assertTrue(all(host in ("grafana.com", HOST, SM) for host, *_ in self.cloud.calls))

    def test_invalid_or_ambiguous_builtin_prometheus_alias_stops_before_installation(self):
        url = BUILTIN["url"]
        for field, value in (("url", url.replace("us-east-0", "us-west-0")),
                             ("url", url.replace(".grafana.net", ".grafana.net.invalid")),
                             ("url", url + "/other"), ("url", url.replace("https:", "http:")),
                             ("uid", "other"), ("name", "grafanacloud-other-prom"),
                             ("isDefault", False), ("isDefault", 1), ("type", "loki")):
            with self.subTest(field=field, value=value):
                self.cloud.sources = [{**BUILTIN, field: value}]
                self.assertIn("Expected one Grafana Cloud Prometheus", self.cli(["0", "APPLY"], expected=1))
        public, = FakeCloud().sources
        for sources in ([BUILTIN, public], [BUILTIN, BUILTIN]):
            self.cloud.sources = sources
            self.assertIn("Expected one Grafana Cloud Prometheus", self.cli(["0", "APPLY"], expected=1))
        self.cloud.sources = [BUILTIN]
        self.cloud.stack["hmInstancePromUrl"] = PROM + ".invalid"
        self.assertIn("Expected one Grafana Cloud Prometheus", self.cli(["0", "APPLY"], expected=1))
        self.assertFalse(self.cloud.policies or self.cloud.checks)

    def test_interrupted_service_token_and_synthetic_cleanup(self):
        self.cloud.failure = ("POST", ADMIN + "/10/tokens", 403)
        self.cli(["0", "APPLY"], expected=1)
        self.assertEqual(self.cloud.calls[-1][1:3], (ADMIN + "/10", "DELETE"))
        self.cloud.failure = ("DELETE", "/api/v1/token/delete", 500)
        self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertEqual(self.cloud.calls[-1][1:3], (ADMIN + "/10", "DELETE"))

    def test_changed_config_version_or_unavailable_test_api_stops_before_activation(self):
        def wrong_version(end):
            values = matrix(end)
            for series in values:
                series["metric"]["config_version"] = "1"
            return values
        self.cloud.samples = wrong_version
        self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertFalse(any(path.startswith(PREFIX) for path in self.cloud.resources))
        self.cloud.samples = matrix
        self.cli(["0", "APPLY", "RESUME", ""])
        self.cloud.failure = ("POST", PREFIX, 403)
        self.cli(["0", "APPLY", "RESUME", "SEND"], expected=1)
        self.assertFalse(any("-test" in path for path in self.cloud.resources))
        self.assertFalse(any(c[2] == "PATCH" for c in self.cloud.calls))

    def test_delayed_samples_then_conflicting_existing_recipient(self):
        self.cloud.samples = lambda end: matrix(end) if end > NOW else []
        self.cli(["0", "APPLY", "NEW", ""])
        self.assertTrue(self.cloud.snoozes)
        self.cli(["0", "APPLY", "RESUME"], secrets=[CAP, "other@example.invalid", "other@example.invalid"], expected=1)
        self.assertFalse(any(c[2] == "PATCH" for c in self.cloud.calls))

    def test_bad_labels_and_unpaired_samples(self):
        for key in ("probe", "job", "instance", "config_version"):
            data = matrix(NOW)
            data[0]["metric"][key] = "wrong"
            with self.assertRaises(m.Stop):
                m.samples(data, NOW)
        data = matrix(NOW)
        data[0]["values"][0][0] += 1
        with self.assertRaises(m.Stop):
            m.samples(data, NOW)
        self.cloud.samples = lambda end: []
        self.cli(["0", "APPLY", "NEW"], expected=1)
        self.assertFalse(any(path.startswith(PREFIX) for path in self.cloud.resources))


if __name__ == "__main__":
    unittest.main()
