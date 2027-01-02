# Homepage monitoring and owner email

[Issue #452](https://github.com/waffy1901/personalWebsite/issues/452) covers one
Grafana Cloud Free HTTP check and two Grafana-managed rules for `https://waffy.dev/`.
The files here support offline testing. Saving them in Git creates no checks,
rules or email routes. All account steps below are for a separately approved
rollout. Keep recipient details, private links, credentials, account identifiers
and raw exports out of Git and public evidence.

## Guided setup from one token

Use Python 3.9+ and npm at the repository root. No dependency installation,
local state file, GitHub secret or change to the website is needed. Run
`rtk npm run test:monitoring` for offline API simulations. These tests use
fake credentials and a simulated clock. They cannot establish that a live
stack supports the APIs or that mail arrives.

For an approved rollout, allow about 35 minutes in a private terminal.

1. Use a Grafana Cloud account with **one Free stack**, including a stack
   with an active trial. Grafana can report `plan="free-trial"` and
   `planName="Free Trial"` with `trial=1` or `trial=true`. Apply the Free limits
   from day one, even if the trial shows unlimited usage. Verify the budget
   below, including existing usage.
   Use a new installation with no other checks. Avoid concurrent setup or configuration
   changes. The guided path requires the stack's Cloud Prometheus data source,
   Grafana Alertmanager and the beta [alert rule](https://grafana.com/docs/grafana-cloud/learn-and-build/developer-resources/api-reference/http-api/alert-rules/)
   and [notification](https://grafana.com/docs/grafana-cloud/learn-and-build/developer-resources/api-reference/http-api/alert-notifications/)
   APIs.
2. In the **Grafana Cloud Portal**, select the single-stack organization,
   then **Security > Access Policies > Create access policy**. Choose the
   organization realm for this temporary
   [Cloud Access Policy](https://grafana.com/docs/grafana-cloud/platform/security-and-account-management/security-and-access/authentication-and-permissions/access-policies/create-access-policies/).
   The stack's Administration page only creates stack policies. Grant only
   `stacks:read`, `stack-service-accounts:write`, `accesspolicies:read` and
   `accesspolicies:write`. Choose **Add token** with the shortest expiry covering
   this session (about one hour). If there is no hourly option, choose the
   earliest valid explicit expiration date. This is a powerful bootstrap credential
   that can create other credentials. Enter it **only at the hidden prompt**.
   Never paste it into chat, a command line, an environment file or a report.
3. Run either command below. The first is optional and reads only stack
   inventory. It reports the Free or trial candidate, the projected check
   usage and the remaining Free allowance before other activity. The second
   repeats discovery and asks for the private owner inbox twice and your
   usage estimate before any changes. Use a real interactive terminal. In this
   repository `rtk env` preserves the terminal for the hidden prompts.

   ```sh
   rtk env npm run monitoring:setup
   rtk env npm run monitoring:setup -- --apply
   ```

   On macOS, if Python has an empty CA trust store and the system bundle
   exists at `/etc/ssl/cert.pem`, use it for this command. Keep TLS verification
   enabled. Append `-- --apply` for guided setup.

   ```sh
   rtk env SSL_CERT_FILE=/etc/ssl/cert.pem npm run monitoring:setup
   ```

4. Enter the other billable Grafana Synthetic Monitoring API test executions
   already used plus those planned for the current billing month, including
   manual tests. Exclude the `waffy-home` schedule, which setup reserves in
   full on every run. Enter `0` only if there is no other usage. Leave the
   answer blank if uncertain. Setup stops before any writes if the count is
   unknown, invalid or would put the total above 100,000.

   Check billing yourself because Grafana may report a generic Cloud plan.
   Confirm the intended stack and all Free limits below, including Netlify
   headroom, with `APPLY` only when the projected usage fits. Setup creates
   a temporary Admin service account with a one-hour token. An existing
   [Synthetic Monitoring data source](https://github.com/grafana/gcx/blob/main/docs/rfcs/2026-06-25-synthetic-monitoring-dual-mode-transport.md)
   is used through its proxy. With no proxy, confirm `NEW` **only on a stack
   that has never had Synthetics installed**. Registration can replace a
   tenant's publisher. Setup creates a dedicated [stack publisher](https://github.com/grafana/terraform-provider-grafana/blob/main/docs/resources/synthetic_monitoring_installation.md)
   with `stacks:read`, `metrics:write`, `logs:write` and `traces:write`.
   Synthetic Monitoring retains this key for ongoing ingestion. The bootstrap
   token goes only to grafana.com.

   Setup requires exactly one matching Prometheus data source. For the built-in
   internal alias, it checks the exact cluster from the public HTTPS origin,
   the `-local-nlb.internal.grafana.net/api/prom` suffix, the stack-specific
   name, the built-in UID and the default flag. It queries metrics through
   the stack's proxy by UID.
5. The check starts consuming usage during setup. Wait for five complete
   healthy rounds, up to 16 minutes. Setup compares both instant query
   previews with the raw paired samples and checks the observed configuration
   against the [agent's check version](https://github.com/grafana/synthetic-monitoring-agent/blob/main/pkg/pb/synthetic_monitoring/checks_extra.go).
   The probe inventory can list `North Virginia` or `NorthVirginia`. Setup pins
   the exact spelling in both queries and requires matching sample labels.
   Ambiguous listings or mixed spellings stop setup.
   It creates the contact point, inhibition and **paused production rules**.
   It routes each rule directly to its receiver with the grouping below.
   The default policy tree stays unchanged.
6. Type `SEND` only when authorized to send real TEST email. The command runs
   the fixed simulations below with four-minute reminders, in a separate
   folder with test labels, a test receiver and test inhibition. Watch history
   and the inbox for 19 minutes. Confirm both firing and resolved pairs, no
   warning reminder during critical, resumed delivery and working diagnostics
   with `VERIFIED`. Temporary copies are removed. After checking the timing
   and usage below, type `ENABLE` only with production approval. Setup checks
   the samples and settings again, then enables and reads back both rules.
   Declining any email step leaves the production rules paused.
7. Revoke the bootstrap token and remove its temporary policy after each
   session, including failed sessions. Verify that all temporary setup tokens
   are revoked. Keep the dedicated publisher while the check runs.

### Resume or recover a partial setup

- Repeat the apply command with the same inbox and an updated usage estimate.
  Setup reuses matching checks and resources. With no proxy, `RESUME` requires an existing scoped
  publisher, the saved check identity in the Waffy Homepage folder and a
  matching live metric version. Verify the unchanged check settings yourself
  first. Registration is never repeated to retrieve a lost token. A completed
  setup skips further test sends. Conflicts require inspection.
- An interrupted request may already have taken effect. Check Grafana before
  retrying. Pause the check to stop usage and inspect both rule states if
  activation failed. The two updates are separate. On failure, setup checks
  each attempted rule independently, pauses matching active rules and verifies
  the result. It leaves replacements, changed settings and conflicting writes
  alone. If recovery is incomplete, inspect both rules and confirm they are
  paused before resuming. Remove only this run's
  leftover `waffy-home-test` rules, inhibition, contact and empty TEST folder.
  Verify removal of `waffy-setup-*` service accounts and temporary Synthetics
  access tokens. Cleanup runs on normal exits and handled errors but may fail
  after a disconnect, forced termination or expired credential.
- If registration stopped before recording the check, inspect Synthetics and
  the `waffy-home-sm-publisher` policy and token. For a registered installation
  with no checks, open **Testing & synthetics > Synthetics** and select
  **Get started** if prompted to reconnect it. Verify the existing installation
  and its Synthetic Monitoring data source before rerunning. Never re-register
  an existing installation from the script. For a confirmed unused publisher, revoke its token and
  remove only that policy. Never replace a publisher in use. If the stack's
  API versions, labels or permissions differ, follow the manual steps below
  with the rules paused.

## Test the queries locally

Run from the repository root with Python 3 and [promtool](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/)
3.13.7 on PATH. The [fixtures](../config/grafana/alerts.test.yml) reuse each
query with a YAML anchor. Check both anchors against the source files before
testing. To refresh the anchors after a query edit, add `--write` after the
lone `-` on the first line, then review the diff and rerun without it.

```sh
rtk proxy python3 - <<'PY' && rtk promtool test rules config/grafana/alerts.test.yml
from pathlib import Path
from textwrap import indent
import sys

root = Path("config/grafana")
tests = root / "alerts.test.yml"
original = text = tests.read_text()
for name in ("availability", "latency"):
    marker = f"      - expr: &{name} |\n"
    start = text.index(marker) + len(marker)
    end = text.index("        eval_time:", start)
    query = (root / f"{name}.promql").read_text()
    text = text[:start] + indent(query, " " * 10) + text[end:]
if "--write" in sys.argv:
    tests.write_text(text)
elif text != original:
    sys.exit("Fixture queries differ from the .promql files")
PY
```

These tests check instant query values and empty results. Verify state transitions,
inhibition and inbox delivery separately before enabling production alerts.

## Check capacity and collect samples

1. Confirm the intended Free or trial stack, owner inbox and permissions for
   Synthetic Monitoring, alert rules, notification policies and the inhibition API. Save
   prior settings privately. Inspect existing checks and routes for overlap.
2. Setup calculates the maximum billable API test executions for one check over
   31 days. It rounds the run count up for each probe and the timeout up to
   whole [billable minutes](https://grafana.com/docs/grafana-cloud/platform/pricing-and-usage/synthetic-monitoring/).
   Three probes every two minutes at a 10-second timeout give
   `3 x 720 x 31 = 66,960` executions. The [Free allowance](https://grafana.com/pricing/)
   of **100,000 per month** leaves **33,040** before other usage.

   Check **Cost Management and Billing > Usage** for the account-wide totals.
   Setup adds your estimate of other API tests to its projection. You must
   verify projected metrics (10,000 active series and the applicable data
   points per minute limit), logs (50 GB/month) and Netlify request and
   transfer headroom yourself. Stop if any budget is uncertain or insufficient.
   Setup checks capacity once per run. Recheck actual usage during the trial,
   after it ends and whenever activity changes. Keep the Free plan.
3. In **Testing & synthetics > Synthetics**, create or reuse one
   [HTTP check](https://grafana.com/docs/grafana-cloud/observe-and-act/testing/synthetic-monitoring/create-checks/checks/http/)
   named `waffy-home`. Use GET, the exact homepage URL, 120-second frequency,
   10-second timeout, required TLS, certificate validation on, valid codes
   **200 only** and redirects off. Leave authentication, body, cache busting and
   extra histograms off. Use North Virginia (US), Frankfurt (Germany) and
   Singapore [public probes](https://grafana.com/docs/grafana-cloud/observe-and-act/testing/synthetic-monitoring/create-checks/public-probes/).
   Clear [per-check alerts](https://grafana.com/docs/grafana-cloud/observe-and-act/testing/synthetic-monitoring/configure-alerts/configure-per-check-alerts/),
   including the default failed-check alert. Keep both new rules paused.
4. Collect at least five complete rounds. In Explore, inspect the raw
   [metrics](https://grafana.com/docs/grafana-cloud/observe-and-act/testing/synthetic-monitoring/analyze-results/check-metrics/)
   `probe_success{job="waffy-home"}` and `probe_duration_seconds{job="waffy-home"}`.
   Compare sample timestamps with execution starts in the logs. Confirm one
   outcome per probe per round, exact success/duration timestamp pairs and
   ingestion within the grace period. **The probe strings and `config_version="1"`
   are fixture values.** Verify `job` and `instance`, then pin all selectors to
   the three observed probe labels and one current configuration. Escape regex
   metacharacters. Repeat this verification after every check edit. Test private
   substitutions in a local copy with matching fixture labels.

## Configure the two rules

Use the stack's Prometheus data source, **Instant** query A and a
[Threshold condition](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/fundamentals/alert-rules/queries-conditions/)
on A. Evaluate every 30 seconds with pending and keep-firing periods both zero.
For **both** No Data and Error/timeout choose
[Keep Last State](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/fundamentals/alert-rule-evaluation/nodata-and-error-states/).
Each query produces at most one unlabeled result. Set fixed labels
`service=waffy-home`, `environment=production` and the severity below.

| Rule name and query A | Severity | Fire | Recover |
| --- | --- | --- | --- |
| [WaffyAvailability](../config/grafana/availability.promql) | `critical` | Above 3.5 | Custom recovery below -3.5 |
| [WaffyLatency](../config/grafana/latency.promql) | `warning` | Above 2 seconds | Default recovery at or below 2 seconds |

**Timing.** Each round runs from an even UTC minute up to the next even minute,
excluding that endpoint. The inner `[2m] offset 1ms` includes a start at exactly
the first boundary. Subqueries use a 2-minute grid with 30 seconds of ingestion
grace. At 12:04:30 UTC the availability rounds start at 12:00 and 12:02.
Repeated evaluations still use those same rounds until 12:06:30. Verify
[Prometheus 3 left-open ranges](https://prometheus.io/docs/prometheus/latest/migration/)
on the actual data source. Preview just before, at and after the grace boundary.
`[4m:2m]` must include exactly two steps and `[10m:2m]` five. If timing, labels
or query behavior differ, leave the rules paused and retest any adjustment.

**Availability.** DNS, connection, TLS, timeout and unexpected status failures
produce `probe_success=0`. Each probe has one vote. Missing, repeated or invalid
outcomes supply none. Each round contributes +2 or +3 for a failed majority,
-2 or -3 for a successful majority, otherwise zero. A sum of +4 to +6 means
two consecutive failed majorities, even if the pair changes. A sum of -4 to -6
confirms two healthy majorities. All other sums hold the previous state, including
zero on total data loss. Durations never gate these votes.

**Latency.** Divide the total elapsed probe seconds for successful executions
by their count over five rounds. This measures HTTP elapsed time independently
of browser rendering. Every round needs a reported outcome. Every success needs
one finite, nonnegative duration at the same timestamp. Ignore failed durations.
Repeated or unpaired data, gaps and fewer than two fresh successes in the latest
round produce an empty result. This holds the prior state even when old slow
samples expire. A missing region alone can leave two valid votes.

## Route and verify email

Use one private [email contact point](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/configure-notifications/manage-contact-points/)
with resolved messages enabled. Guided setup uses direct per-rule routing.
For manual policy-based routing instead, use a child policy matching the exact
service and environment above and `alertname=~"^(WaffyAvailability|WaffyLatency)$"`.
Keep the default route unchanged and disable sibling continuation for this match.
[Group](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/fundamentals/notifications/group-alert-notifications/)
by `service`, `environment` and `alertname`. Start with group wait 30s, group
interval 1m and repeat interval 24h. Measure actual inbox delay.

Set each rule's `diagnostics` annotation to its private check detail URL and use
these [summary annotations](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/alerting-rules/templates/reference/).
Keep observations out of identity labels.

- Availability - `Signed votes {{ $values.A.Value }} over two rounds (+4 to +6 down, -4 to -6 up, otherwise inconclusive).`
- Latency - `Successful 10-minute mean {{ $values.A.Value }} s (warning above 2 s).`

Use a [notification message](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/configure-notifications/template-notifications/reference/)
such as the following and verify both firing and resolved previews.

```gotemplate
{{ range .Alerts }}
{{ .Status }} {{ .Labels.alertname }} https://waffy.dev/
{{ .Annotations.summary }}
Started {{ .StartsAt.UTC }}{{ if eq .Status "resolved" }} Resolved {{ .EndsAt.UTC }}{{ end }}
{{ .Annotations.diagnostics }}
{{ end }}
```

Both rules must use the same Alertmanager. Configure
[inhibition](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/configure-notifications/inhibition-rules/)
through the [beta InhibitionRule API](https://grafana.com/docs/grafana-cloud/learn-and-build/developer-resources/api-reference/http-api/alert-notifications/#inhibition-rules).
Use exact `=` matchers for `service=waffy-home` and `environment=production`
on **both** sides. Add `alertname=WaffyAvailability` and `severity=critical`
to `source_matchers`, `alertname=WaffyLatency` and `severity=warning` to
`target_matchers`. Set `equal` to `[service, environment]`. Read back the saved
rule. Keep production paused if this scope or suppression cannot be verified.

With approval for test sends, use rule copies in a separate folder with
`environment=test`, matching isolated policy and inhibition, the intended inbox
and a TEST subject. Replay controlled inputs without disrupting production.
Feed changing inputs to **fixed** queries. Editing rules between steps can
reset alert state and invalidate recovery tests.

If only final decisions can be simulated, use these two instant queries in
the test copies. Replace every `START` with the same future Unix timestamp in
seconds before saving. Allow time for both rules to evaluate normally first.
These simulations test state and delivery only. Retain the offline results.

```promql
# Availability starts healthy, fires at +3m, holds at +6m, loses data
# at +9m and recovers at +12m.
(vector(-4) and (vector(time() - START) < 180 or vector(time() - START) >= 720))
or (vector(4) and ((vector(time() - START) >= 180) < 360))
or (vector(0) and ((vector(time() - START) >= 360) < 540))
```

```promql
# Latency warns at START, loses data during critical, resumes at +12m
# and recovers at +15m.
(vector(2) and (vector(time() - START) < 0 or vector(time() - START) >= 900))
or (vector(2.001) and ((vector(time() - START) >= 0) < 180))
or (vector(2.001) and ((vector(time() - START) >= 720) < 900))
```

To exercise reminder suppression during the overlap, repeat with a 4-minute
repeat interval on the test policy only. Keep the production interval at 24h.

| Test | Expected result |
| --- | --- |
| One failed region, one failed round, or failures separated by a gap | No critical email |
| Two failed majorities, data loss or query error, then two healthy majorities | One critical email, no early recovery, then one resolution |
| Brief spike averaging 0.8 s, then 2.000, 2.001, missing and 2.000 s | One warning above 2 s, hold on missing, one resolution at 2 s |
| Open warning followed by critical, including repeated evaluations | No warning notifications during critical. Verify resumption or recovery with fresh data and unrelated routes unaffected |

Check rule history, repeated evaluations, send times and redacted inbox receipt
for both pairs. A contact-point test alone is insufficient. Remove temporary
resources. After approval to activate, read back production settings and
recheck usage. For [manual verification](quality-and-verification-policy.md#closure-contract),
record dated sanitized settings, query tests, PR checks, deployment provenance,
each probe's URL, cadence, TLS, status and elapsed time, account budget and
observed usage, message timestamps and remaining gaps against the issue.

## Investigate, adjust or roll back

- Compare probe timelines, DNS, TLS, HTTP status and elapsed phases with Netlify
  status and the last verified deploy. Check raw timestamps, current configuration
  and rule history even when quiet. Keep Last State can conceal monitoring loss.
- Silence only the affected rule's exact labels to retain observations. Pause
  evaluation to edit a threshold. Update its annotation and boundary cases,
  rerun the tests and preview the new behavior. Recheck five full rounds before
  resuming. Pause the check itself if usage is at risk.
- To roll back, pause these rules, restore prior settings and remove only this
  rollout's resources. Confirm unrelated routes still work.
