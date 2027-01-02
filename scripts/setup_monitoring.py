"""Interactive, local Grafana Cloud Free bootstrap for the waffy.dev homepage."""

from contextlib import contextmanager, ExitStack
from getpass import getpass, GetPassWarning
from http.client import HTTPSConnection
import json
import math
from pathlib import Path
import re
import secrets
import ssl
import sys
import time
from urllib.parse import urlencode
import warnings

ROOT = Path(__file__).resolve().parents[1] / "config" / "grafana"
HOME = "https://waffy.dev/"
JOB = "waffy-home"
PROBES = ("North Virginia", "Frankfurt", "Singapore")
ALTERNATE_PROBES = ("NorthVirginia", *PROBES[1:])
FREQUENCY_MS = 120_000
TIMEOUT_MS = 10_000
FREE_API_LIMIT = 100_000
PUBLISHER = "waffy-home-sm-publisher"
SCOPES = ["stacks:read", "metrics:write", "logs:write", "traces:write"]
CHECKS = "/check/list?includeAlerts=true"
README = "See docs/monitoring.md for recovery and credential cleanup."


class Stop(Exception):
    """Only fixed messages safe to show in a terminal belong here."""


class PatchConflict(Stop):
    """The server refused this update because of a concurrent change."""


def require(condition, message="Unexpected or incomplete Grafana response."):
    if not condition:
        raise Stop(message)


def identifier(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value))
    return value


def number(value):
    require(type(value) is int and value > 0)
    return value


def hidden(prompt):
    with warnings.catch_warnings():
        warnings.simplefilter("error", GetPassWarning)
        return getpass(prompt)


def owner():
    email = hidden("Private owner email (hidden): ")
    require(len(email) <= 254 and ".." not in email and re.fullmatch(
        r"[a-zA-Z0-9_+%-][a-zA-Z0-9._+%-]{0,63}(?<!\.)@"
        r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}", email),
        "Enter one valid owner email address.")
    require(email == hidden("Re-enter owner email: "), "Owner email did not match.")
    return email


class API:
    """One bearer per verified origin. No redirects, proxies, retries or raw errors."""

    def __init__(self, host, token, prefix=""):
        require(isinstance(token, str) and re.fullmatch(r"[a-zA-Z0-9_+=./~-]+", token),
                "Invalid credential format.")
        self.host, self.token, self.prefix = host, token, prefix

    def __call__(self, path, method="GET", body=None, content="application/json"):
        # An explicit context also avoids SSLKEYLOGFILE in create_default_context.
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_default_certs()
        conn = HTTPSConnection(self.host, timeout=30, context=context)
        headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = content
            body = (urlencode(body) if content.endswith("urlencoded") else json.dumps(body)).encode()
        try:
            conn.request(method, self.prefix + path, body, headers)
            response = conn.getresponse()
            if method == "PATCH" and response.status == 409:
                raise PatchConflict("Grafana refused PATCH (HTTP 409). Inspect both production rules manually.")
            require(200 <= response.status < 300,
                    f"Grafana refused {method} (HTTP {response.status}). Check permissions and API support.")
            data = response.read(8_000_001)
            require(len(data) <= 8_000_000)
            return json.loads(data) if data and method != "DELETE" else None
        finally:
            conn.close()


def discovery(cloud):
    page = cloud("/instances")
    require(page["total"] == page["pages"] == len(page["items"]) == 1,
            "Expected exactly one visible stack.")
    stack = page["items"][0]
    for key in ("id", "hmInstancePromId", "hlInstanceId"):
        number(stack[key])
    identifier(stack["regionSlug"])
    slug = stack["slug"]
    require(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", slug)
            and stack["url"].rstrip("/") == f"https://{slug}.grafana.net"
            and re.fullmatch(r"https://synthetic-monitoring-api(?:-[a-z0-9-]+)?"
                             r"(?:\.aws-ap-northeast-2-0)?\.grafana\.net/?",
                             stack["regionSyntheticMonitoringApiUrl"]),
            "Unrecognized stack or regional Synthetic Monitoring endpoint.")
    trial = stack.get("trial", 0)
    require(type(trial) in (bool, int) and trial in (0, 1), "Unrecognized trial status.")
    plans = {"free", "gcloud", "gcloud-free"}
    names = {"free", "grafana cloud", "grafana cloud free", "cloud free"}
    if trial:
        plans.add("trial")
        names.update({"trial", "grafana cloud trial", "cloud trial", "unlimited usage trial"})
    plan, name = stack["plan"].lower(), stack["planName"].lower()
    require((plan in plans and name in names)
            or (trial and plan == "free-trial" and name == "free trial"),
            "Use a recognized Grafana Cloud Free or trial stack.")
    return stack


def scheduled_executions(probe_count):
    """Bound one HTTP check over 31 days, rounding up runs and billable minutes."""
    frequency = number(FREQUENCY_MS)
    timeout = number(TIMEOUT_MS)
    runs = (31 * 86_400_000 + frequency - 1) // frequency
    minutes = (timeout + 59_999) // 60_000
    total = runs * number(probe_count) * minutes
    require(total <= FREE_API_LIMIT, "The scheduled check exceeds the Free API execution limit.")
    return total


def confirm_usage(candidate, scheduled):
    other = input("Other Grafana Synthetic Monitoring API test executions used plus planned this "
                  "billing month, including manual tests. Exclude the waffy-home schedule already "
                  "reserved. Enter 0 if none, leave blank if unknown: ")
    require(re.fullmatch(r"[0-9]+", other), "Enter a known, nonnegative whole number of executions.")
    total = scheduled + int(other)
    require(total <= FREE_API_LIMIT, "Projected API executions exceed the Free monthly limit.")
    print(f"Projected monthly total: {total:,} API test executions. "
          f"Remaining under the Free limit: {FREE_API_LIMIT - total:,}.")
    require(input(f"Confirm the intended {candidate} stack. Verify total projected usage including "
                  "other activity fits Free limits (10,000 active metric series, Free data points "
                  "per minute limit, 50 GB logs/month) and Netlify request and transfer headroom. "
                  "Ignore temporary trial allowances. If uncertain, stop. Start setup [APPLY]: ")
            == "APPLY", "Setup declined.")


@contextmanager
def admin(cloud, stack):
    name = "waffy-setup-" + secrets.token_hex(6)
    path = f"/instances/{stack['id']}/api/serviceaccounts"
    account = cloud(path, "POST", {"name": name, "role": "Admin"})
    require(account["name"] == name)
    path += "/" + str(number(account["id"]))
    completed = False
    try:
        token = cloud(path + "/tokens", "POST", {"name": name, "secondsToLive": 3600})
        yield API(stack["slug"] + ".grafana.net", token["key"])
        completed = True
    finally:
        print("Removing temporary stack service account.")
        try:
            cloud(path, "DELETE")
        except BaseException:
            print("Cleanup failed. Check and remove the temporary admin service account manually.",
                  file=sys.stderr)
            if completed:  # Otherwise preserve the original token or provisioning failure.
                raise


@contextmanager
def synthetic(cloud, stack, grafana, sources, previous):
    proxies = [d for d in sources if d["type"] == "synthetic-monitoring-datasource"]
    if proxies:
        # Grafana injects its own SM token server-side. Never re-register on proxy errors.
        require(len(proxies) == 1, "Ambiguous Synthetic Monitoring installation.")
        prefix = "/api/datasources/proxy/uid/" + identifier(proxies[0]["uid"]) + "/sm"
        yield API(grafana.host, grafana.token, prefix)
        return

    region = "?region=" + stack["regionSlug"]
    path = "/v1/accesspolicies" + region
    policies = cloud(path)
    realm = {"type": "stack", "identifier": str(stack["id"])}
    publishers = [p for p in policies["items"] if p["name"] == PUBLISHER]
    require(not policies.get("metadata", {}).get("pagination", {}).get("nextPage")
            and not any("synthetic-monitoring" in p["name"] for p in policies["items"]),
            "Possible existing installation or partial setup. Do not register again.")
    if previous:
        require(len(publishers) == 1 and sorted(publishers[0]["scopes"]) == sorted(SCOPES)
                and len(publishers[0]["realms"]) == 1
                and realm.items() <= publishers[0]["realms"][0].items(),
                "No matching installation. Do not register again.")
        require(input("No SM proxy. Verify the same single unmodified check, probes and no "
                      "built-in alerts in Synthetics before resuming [RESUME]: ") == "RESUME",
                "Resume declined.")
        yield None
        return
    require(not publishers, "Partial setup. Inspect the existing publisher and Synthetics.")
    require(input("No SM proxy found. Confirm this stack has NEVER had Synthetics installed "
                  "and create its publisher [NEW]: ") == "NEW", "Installation declined.")
    policy = cloud(path, "POST", {"name": PUBLISHER, "scopes": SCOPES, "realms": [realm]})
    require(policy["name"] == PUBLISHER and sorted(policy["scopes"]) == sorted(SCOPES)
            and len(policy["realms"]) == 1 and realm.items() <= policy["realms"][0].items(),
            "Publisher scope mismatch.")
    publisher = cloud("/v1/tokens" + region, "POST",
                      {"name": PUBLISHER, "accessPolicyId": identifier(policy["id"])})
    require(publisher["token"] != cloud.token and publisher["accessPolicyId"] == policy["id"])
    host = stack["regionSyntheticMonitoringApiUrl"].rstrip("/").split("://")[1]
    installed = API(host, publisher["token"], "/api/v1")("/register/install", "POST", {
        "stackId": stack["id"], "metricsInstanceId": stack["hmInstancePromId"],
        "logsInstanceId": stack["hlInstanceId"]})
    client = API(host, installed["accessToken"], "/api/v1")
    try:
        yield client
    finally:
        print("Revoking temporary Synthetic Monitoring access token.")
        client("/token/delete", "DELETE")


def check(sm, previous):
    probes = sm("/probe/list")
    ids, names = [], []
    for name, alternate in zip(PROBES, ALTERNATE_PROBES):
        found = [p for p in probes if p["name"] in (name, alternate) and p["public"]]
        require(len(found) == 1 and found[0]["online"], "Required public probe missing, offline or ambiguous.")
        ids.append(number(found[0]["id"]))
        names.append(found[0]["name"])
    require(len(set(ids)) == len(PROBES) == 3)
    scheduled_executions(len(ids))
    spec = {"job": JOB, "target": HOME, "frequency": FREQUENCY_MS, "timeout": TIMEOUT_MS,
            "probes": ids, "enabled": False, "alertSensitivity": "none",
            "basicMetricsOnly": True, "labels": [{"name": "managed_by", "value": "waffy452"}],
            "settings": {"http": {"ipVersion": "V4", "method": "GET",
                                   "noFollowRedirects": True, "failIfNotSSL": True,
                                   "validStatusCodes": [200], "tlsConfig": {"insecureSkipVerify": False}}}}
    existing = sm(CHECKS)
    require(isinstance(existing, list) and len(existing) <= 1,
            "Existing checks require a separate usage review.")
    require(not previous or existing, "Previous check missing. Inspect before replacing it.")
    record = existing[0] if existing else sm("/check/add", "POST", spec)
    check_id = number(record["id"])
    alerts = f"/check/{check_id}/alerts"
    if not existing:
        sm(alerts, "PUT", {"alerts": []})
    require(sm(alerts)["alerts"] in ([], None), "Built-in check alerts must be disabled.")
    spec["enabled"] = True
    if not existing:
        sm("/check/update", "POST", {**record, **spec})
    saved, = sm(CHECKS)
    http = saved["settings"]["http"]
    require(saved["id"] == check_id and sorted(saved["probes"]) == sorted(ids)
            and all(saved.get(k) == v for k, v in spec.items() if k not in ("probes", "settings"))
            and all(http.get(k) == v for k, v in spec["settings"]["http"].items() if k != "tlsConfig")
            and not any(http.get("tlsConfig", {}).values())
            and not any(v for k, v in http.items() if k not in spec["settings"]["http"])
            and not saved.get("alerts") and sm(alerts)["alerts"] in ([], None),
            "Check conflicts with expected configuration. Inspect it before proceeding.")
    print("Verified active HTTPS check and disabled built-in alerts.")
    # Mirrors Check.ConfigVersion in the SM agent. Require an independent metrics match.
    return check_id, str(int(float(saved["modified"]) * 1_000_000_000)), tuple(names)


def samples(matrix, end, probes=PROBES):
    """Require fifteen paired, successful executions at their raw sample times."""
    timestamps = {}
    versions = set()
    for series in matrix:
        labels = series["metric"]
        metric, probe = labels["__name__"], labels["probe"]
        version = labels["config_version"]
        require(labels["job"] == JOB and labels["instance"] == HOME and probe in probes
                and metric in {"probe_success", "probe_duration_seconds"}
                and re.fullmatch(r"[0-9]+", version), "Unexpected probe labels.")
        versions.add(version)
        for stamp, raw in series["values"]:
            value = float(raw)
            key = (metric, probe, int(stamp // 120))
            require(end - 600 <= stamp < end and key not in timestamps
                    and math.isfinite(value) and value >= 0, "Duplicate or invalid probe sample.")
            timestamps[key] = (stamp, value)
    if len(timestamps) < 30 or len(versions) != 1:
        return None
    durations = []
    for probe in probes:
        for slot in range(end // 120 - 5, end // 120):
            stamp, ok = timestamps["probe_success", probe, slot]
            other, duration = timestamps["probe_duration_seconds", probe, slot]
            require(stamp == other and ok == 1, "Unpaired or unhealthy probe samples.")
            durations.append(duration)
    return versions.pop(), sum(durations) / len(durations)


def verified_queries(grafana, uid, expected_version, probes):
    path = f"/api/datasources/proxy/uid/{uid}/api/v1/query"

    def query(expression, timestamp, kind):
        result = grafana(path, "POST", {"query": expression, "time": timestamp},
                         "application/x-www-form-urlencoded")
        require(result["status"] == "success" and result["data"]["resultType"] == kind
                and not result.get("warnings"), "Prometheus preview failed.")
        return result["data"]["result"]

    print("Waiting up to 16 minutes for five healthy two-minute rounds.")
    for attempt in range(33):
        end = (int(time.time()) - 30) // 120 * 120
        data = query('{__name__=~"probe_success|probe_duration_seconds",job="waffy-home"}[10m] offset 1ms',
                     end, "matrix")
        # A resume without the SM proxy has only the saved check version and live labels.
        if probes is None:
            observed = {series["metric"]["probe"] for series in data}
            probes = next((names for names in (PROBES, ALTERNATE_PROBES) if names[0] in observed), None)
        result = samples(data, end, probes or PROBES)
        if result:
            break
        if attempt < 32:
            time.sleep(30)
    require(result, "Five complete rounds unavailable. Inspect metrics and ingestion.")
    version, mean = result
    require(version == expected_version, "Check configuration changed. Verify the saved check.")
    queries = []
    for name, expected in (("availability", -6), ("latency", mean)):
        template = (ROOT / (name + ".promql")).read_text()
        selector = 'probe=~"' + "|".join(PROBES) + '"'
        require('config_version="1"' in template and template.count(selector) == template.count("probe=~") > 0,
                "Review the current selector templates.")
        expression = template.replace('config_version="1"', f'config_version="{version}"')
        expression = expression.replace(selector, 'probe=~"' + "|".join(probes) + '"')
        vector = query(expression, end + 30, "vector")
        require(len(vector) == 1 and vector[0]["metric"] == {}
                and math.isclose(float(vector[0]["value"][1]), expected, abs_tol=1e-9),
                "Unexpected Prometheus preview. Leave alerts paused.")
        queries.append(expression)
    return queries


# Use the App Platform APIs. No writes to global routing trees or shared groups.
FOLDER = "Folder"
RULE = "AlertRule"
RECEIVER = "Receiver"
INHIBIT = "InhibitionRule"
VERSIONS = {FOLDER: "folder.grafana.app/v1", RULE: "rules.alerting.grafana.app/v1beta1",
            RECEIVER: "notifications.alerting.grafana.app/v1beta1",
            INHIBIT: "notifications.alerting.grafana.app/v1beta1"}
MESSAGE = """{{ range .Alerts }}
{{ .Status }} {{ .Labels.alertname }} https://waffy.dev/
{{ .Annotations.summary }}
Started {{ .StartsAt.UTC }}{{ if eq .Status "resolved" }} Resolved {{ .EndsAt.UTC }}{{ end }}
{{ .Annotations.diagnostics }}
{{ end }}"""
SUMMARIES = ("Signed votes {{ $values.A.Value }} over two rounds "
             "(+4 to +6 down, -4 to -6 up, otherwise inconclusive).",
             "Successful 10-minute mean {{ $values.A.Value }} s (warning above 2 s).")


def resource(kind, name, spec, folder=None):
    meta = {"name": name}
    if folder:
        meta["annotations"] = {"grafana.app/folder": folder}
    return {"kind": kind, "apiVersion": VERSIONS[kind], "metadata": meta, "spec": spec}


def matches(saved, expected, path=()):
    """Allow generated fields and omitted zero values, never extra integrations."""
    if isinstance(expected, dict):
        if not isinstance(saved, dict):
            return False
        if expected.get("kind") == RULE:
            path = (RULE,)
            spec = saved.get("spec", {})
            settings = spec.get("notificationSettings", {})
            if (spec.get("labels") != expected["spec"]["labels"]
                    or set(spec.get("expressions", {})) != {"A", "B"}
                    or settings.get("muteTimeIntervals") or settings.get("activeTimeIntervals")):
                return False
        if "evaluator" in expected and saved.get("unloadEvaluator") != expected.get("unloadEvaluator"):
            return False
        defaults = {"paused": False, "disableResolveMessage": False, "keepFiringFor": "0s",
                    "for": "0s", "to": "0s", "range": False}
        return all(matches(saved.get(k, defaults.get(k)), v, path + (k,)) for k, v in expected.items())
    if isinstance(expected, list):
        return isinstance(saved, list) and len(saved) == len(expected) and all(
            matches(a, b) for a, b in zip(saved, expected))
    # Grafana serializes these two rule durations in a different form on readback.
    if path == (RULE, "spec", "notificationSettings", "repeatInterval"):
        return saved == expected or (saved, expected) == ("1d", "24h")
    if path == (RULE, "spec", "expressions", "A", "relativeTimeRange", "from"):
        return saved == expected or (saved, expected) == ("10m0s", "10m")
    return saved == expected


class Resources:
    def __init__(self, api, stack_id):
        self.api = api
        self.paths = {kind: f"/apis/{version}/namespaces/stacks-{stack_id}/{kind.lower()}s"
                      for kind, version in VERSIONS.items()}
        self.current = {}
        for kind, path in self.paths.items():
            page = api(path)
            require(not page.get("metadata", {}).get("continue"),
                    "Use a new stack with a small, unambiguous inventory.")
            for item in page["items"]:
                self.current[kind, item["metadata"]["name"]] = item

    def path(self, obj):
        return self.paths[obj["kind"]] + "/" + identifier(obj["metadata"]["name"])

    def preflight(self, objects, temporary=False):
        for obj in objects:
            kind, name = obj["kind"], obj["metadata"]["name"]
            for (other_kind, other_name), saved in self.current.items():
                if kind != other_kind:
                    continue
                if name == other_name:
                    require(not temporary and matches(saved, obj),
                            "Existing resource conflicts with setup. Check the saved settings.")
                elif "title" in obj["spec"]:
                    require(saved["spec"]["title"] != obj["spec"]["title"],
                            "A resource with this title already exists.")

    def verify(self, obj):
        saved = self.api(self.path(obj))
        require(matches(saved, obj), "Readback mismatch. Verify configuration before continuing.")
        return saved

    def ensure(self, obj, cleanup=None):
        key = obj["kind"], obj["metadata"]["name"]
        if key not in self.current:
            created = self.api(self.paths[obj["kind"]], "POST", obj)
            require(created["metadata"]["name"] == key[1])
            if cleanup is not None:
                cleanup.callback(self.remove_test, obj, created["metadata"]["uid"])
        self.current[key] = self.verify(obj)

    def remove_test(self, obj, uid):
        saved = self.verify(obj)
        require(uid and saved["metadata"]["uid"] == uid, "Test resource changed. Inspect manually.")
        self.api(self.path(obj), "DELETE")

    def set_paused(self, saved, paused):
        version = saved["metadata"]["resourceVersion"]
        require(isinstance(version, str) and version)
        self.api(self.path(saved), "PATCH",
                 {"metadata": {"resourceVersion": version}, "spec": {"paused": paused}},
                 "application/merge-patch+json")

    def restore_paused(self, rule, active):
        saved = self.api(self.path(rule))
        if matches(saved, rule):
            return
        require(matches(saved, active))
        self.set_paused(saved, True)
        self.verify(rule)

    def activate(self, rules):
        attempted = []
        try:
            for rule in rules:
                # Bind every readback to the paused rule verified before the delivery test.
                original = self.current[RULE, rule["metadata"]["name"]]
                uid = original["metadata"]["uid"]
                require(isinstance(uid, str) and uid and original["spec"]["paused"] is True)
                rule = {**rule, "metadata": {**rule["metadata"], "uid": uid}}
                saved = self.verify(rule)
                active = {**rule, "spec": {**rule["spec"], "paused": False}}
                # A write can take effect even if the response never arrives.
                attempted.append((rule, active))
                try:
                    self.set_paused(saved, False)
                except PatchConflict:
                    attempted.pop()  # Never undo a competing writer's change.
                    raise
                self.verify(active)
        except BaseException:
            recovered = True
            for rule, active in reversed(attempted):
                try:
                    self.restore_paused(rule, active)
                except BaseException:
                    recovered = False
            if recovered:
                print("Activation interrupted. Check both production rules and pause if necessary.")
            else:
                print("Recovery incomplete. Inspect both production rules manually before retrying.",
                      file=sys.stderr)
            raise


def alerts(uid, link, email, queries, test=False):
    prefix = JOB + ("-test" if test else "")
    env = "test" if test else "production"
    contact = prefix + "-email"
    subject = ("TEST " if test else "") + "{{ .Status }} {{ .CommonLabels.alertname }} https://waffy.dev/"
    receiver = resource(RECEIVER, contact, {"title": contact, "integrations": [
        {"type": "email", "version": "v1", "disableResolveMessage": False,
         "settings": {"addresses": email, "subject": subject, "message": MESSAGE}}]})
    inhibition = {"equal": ["service", "environment"]}
    rules = []
    for i, name in enumerate(("Availability", "Latency")):
        title = ("Test" if test else "") + "Waffy" + name
        labels = {"service": JOB, "environment": env, "severity": "warning" if i else "critical"}
        matcher_labels = {**labels, "alertname": title}
        inhibition["target_matchers" if i else "source_matchers"] = [
            {"label": k, "type": "=", "value": v} for k, v in sorted(matcher_labels.items())]
        condition = {"evaluator": {"type": "gt", "params": [2 if i else 3.5]}}
        if not i:
            condition["unloadEvaluator"] = {"type": "lt", "params": [-3.5]}
        rules.append(resource(RULE, prefix + "-" + name.lower(), {
            "title": title, "paused": not test, "trigger": {"interval": "30s"},
            "for": "0s", "keepFiringFor": "0s", "noDataState": "KeepLast", "execErrState": "KeepLast",
            "labels": labels, "annotations": {"summary": SUMMARIES[i], "diagnostics": link},
            "notificationSettings": {"type": "SimplifiedRouting", "receiver": contact,
                                     "groupBy": ["service", "environment", "alertname"],
                                     "groupWait": "30s", "groupInterval": "1m",
                                     "repeatInterval": "4m" if test else "24h"},
            "expressions": {
                "A": {"datasourceUID": uid, "relativeTimeRange": {"from": "10m", "to": "0s"},
                      "model": {"expr": queries[i], "instant": True, "range": False}},
                "B": {"source": True, "model": {"type": "threshold", "expression": "A",
                                                "conditions": [condition]}}}}, prefix))
    return [receiver, resource(INHIBIT, prefix + "-suppression", inhibition), *rules]


def delivery(resources, uid, link, email):
    if input("Send isolated TEST alerts, reminders and resolutions to the owner [SEND]: ") != "SEND":
        return False
    start = int(time.time()) + 120
    simulated = [
        "(vector(-4) and (vector(time()-START)<180 or vector(time()-START)>=720)) "
        "or (vector(4) and ((vector(time()-START)>=180)<360)) "
        "or (vector(0) and ((vector(time()-START)>=360)<540))",
        "(vector(2) and (vector(time()-START)<0 or vector(time()-START)>=900)) "
        "or (vector(2.001) and ((vector(time()-START)>=0)<180)) "
        "or (vector(2.001) and ((vector(time()-START)>=720)<900))"]
    objects = [resource(FOLDER, JOB + "-test", {"title": "Waffy Homepage TEST"}),
               *alerts(uid, link, email, [q.replace("START", str(start)) for q in simulated], True)]
    resources.preflight(objects, temporary=True)
    with ExitStack() as cleanup:
        for obj in objects:
            resources.ensure(obj, cleanup)
        require(time.time() < start, "Test setup was too slow. Retry delivery verification.")
        print("Follow the runbook timeline in rule history and your inbox. "
              "Allow 19 minutes. Check both firing/resolved pairs and suppression during overlap.")
        time.sleep(start + 1020 - time.time())
        return input("Verified history, delivery, suppression and diagnostic links [VERIFIED]: ") == "VERIFIED"


def provision(cloud, stack, grafana, email):
    sources = grafana("/api/datasources")
    origin = stack["hmInstancePromUrl"].rstrip("/")
    public = re.fullmatch(r"(https://prometheus-[a-z0-9-]+)\.grafana\.net", stack["hmInstancePromUrl"])
    # The built-in source can use a cluster-local alias. Queries still go through the stack proxy.
    alias = public[1] + "-local-nlb.internal.grafana.net/api/prom" if public else None
    metrics = [d for d in sources if d["type"] == "prometheus"
               and (d["url"].rstrip("/") in {origin, origin + "/api/prom"}
                    or (alias and d["url"] == alias and d.get("uid") == "grafanacloud-prom"
                        and d.get("isDefault") is True
                        and d.get("name") == f"grafanacloud-{stack['slug']}-prom"))]
    require(len(metrics) == 1 and metrics[0]["url"].startswith("https://"),
            "Expected one Grafana Cloud Prometheus data source matching this stack.")
    uid = identifier(metrics[0]["uid"])
    resources = Resources(grafana, stack["id"])
    previous = resources.current.get((FOLDER, JOB))
    if previous:
        match = re.fullmatch(r"Waffy Homepage \(check ([1-9][0-9]*), version ([0-9]+)\)",
                             previous["spec"]["title"])
        require(match, "Unknown check identity. Verify the existing installation.")
        check_id, version = match.groups()
    else:
        # Reject occupied names before creating a publisher or starting a billable check.
        resources.preflight(alerts(uid, "", email, ["", ""]), temporary=True)
    probes = None
    with synthetic(cloud, stack, grafana, sources, previous) as sm:
        if sm is not None:
            check_id, version, probes = check(sm, previous)
    folder = resource(FOLDER, JOB, {"title": f"Waffy Homepage (check {check_id}, version {version})"})
    resources.preflight([folder])
    resources.ensure(folder)
    link = f"https://{grafana.host}/a/grafana-synthetic-monitoring-app/checks/{check_id}"
    queries = verified_queries(grafana, uid, version, probes)
    production = alerts(uid, link, email, queries)
    rules = production[-2:]
    if all((RULE, r["metadata"]["name"]) in resources.current and
           not resources.current[RULE, r["metadata"]["name"]]["spec"].get("paused") for r in rules):
        for rule in rules:
            rule["spec"]["paused"] = False
        for obj in production:
            resources.verify(obj)
        print("Both production rules already active and matching. No delivery test sent.")
        return
    resources.preflight(production)
    for obj in production:
        resources.ensure(obj)
    print("Production rules verified and paused. The check is running.")
    if not delivery(resources, uid, link, email):
        print("Delivery unconfirmed. Leaving production paused.")
        return
    if input("Confirm usage, sample timing and approval to enable production email [ENABLE]: ") != "ENABLE":
        print("Leaving production paused.")
        return
    require(verified_queries(grafana, uid, version, probes) == queries, "Check changed during testing.")
    for obj in production:
        resources.verify(obj)
    resources.activate(rules)
    print("Both production rules enabled and read back.")


def main(args):
    try:
        require(args in ([], ["--apply"]), "Usage: npm run monitoring:setup [-- --apply]")
        require(sys.stdin.isatty() and sys.stderr.isatty(), "Use a private interactive terminal.")
        token = hidden("Short-lived Grafana Cloud Access Policy token (hidden): ")
        require(token.startswith("glc_") and len(token) > 12, "Expected a Cloud Access Policy token.")
        cloud = API("grafana.com", token, "/api")
        stack = discovery(cloud)
        slug = stack["slug"]
        hint = slug[:2] + "..." + slug[-1:] if len(slug) > 4 else "***"
        print(f"Target: {hint}.grafana.net", file=sys.stderr)
        candidate = "trial" if stack.get("trial") else "Free"
        scheduled = scheduled_executions(len(PROBES))
        print(f"Found one {candidate} stack candidate. The check projects {scheduled:,} billable "
              f"API test executions in 31 days. Free limit: {FREE_API_LIMIT:,} per month. "
              f"Remaining before other usage: {FREE_API_LIMIT - scheduled:,}.")
        if not args:
            print("Discovery only. No changes. Use --apply for guided setup.")
            return 0
        email = owner()
        confirm_usage(candidate, scheduled)
        with admin(cloud, stack) as grafana:
            provision(cloud, stack, grafana, email)
        return 0
    except Stop as exc:
        print(str(exc), README, file=sys.stderr)
    except (Exception, KeyboardInterrupt):
        print("Interrupted or invalid API response. Inspect partial setup.", README, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
