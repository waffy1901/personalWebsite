# Main Branch Governance

This document records the protection contract for the default branch. As with
all provider-managed state, the dated readback below is evidence rather than a
permanent guarantee; refresh it before changing settings or relying on it for
closure. Creating or changing the ruleset, exercising a canary pull request,
merging, deploying, releasing, and closing Issue #164 each require their own
direct authorization.

## Dated Baseline

On 2026-10-23, authenticated read-only GitHub API readback showed active
repository ruleset `21251257`, `Protect main quality gates`, targeting
`~DEFAULT_BRANCH`. Issue #164 was closed on 2026-08-23 with its closure
evidence. The ruleset requires pull requests with zero approvals, resolved
threads, and strict required checks; it also blocks deletion and
non-fast-forward updates. Its only bypass actor is the repository-admin role
with `pull_request` mode. The readback also reported
`require_extra_approval_for_unattributed_changes: true`.

This supersedes the 2026-08-28 four-context readback and the 2026-08-23
proposed/no-ruleset baseline, which remain historical context. The October 23
change added only the workflow-lint context under Issue #284; all other
mutable ruleset fields were preserved and independently read back. Effective
rules for `main` matched this ruleset, and classic branch protection returned
HTTP 404 (the ruleset supplies protection). GitHub settings can
drift, so operators must obtain a fresh authenticated readback before any
settings mutation or closure decision.

## Active Ruleset (Dated Readback)

Ruleset `21251257` is actively enforced for the default branch
(`~DEFAULT_BRANCH`) with these settings:

- Require changes through a pull request, with zero required approving reviews.
- Require all review conversations to be resolved before merge.
- Require branches to be up to date before merging (strict status checks).
- Require these five GitHub Actions status checks by exact job name:

  1. `Verify app` from `.github/workflows/dev-ci.yml`, source
     `github-actions`, `integration_id: 15368`
  2. `Pre-merge browser smoke` from `.github/workflows/dev-ci.yml`, source
     `github-actions`, `integration_id: 15368`
  3. `Validate portfolio surfaces` from
     `.github/workflows/portfolio-integrity.yml`, source `github-actions`,
     `integration_id: 15368`
  4. `Audit npm dependencies` from `.github/workflows/npm-audit.yml`, source
     `github-actions`, `integration_id: 15368`
  5. `Lint GitHub Actions workflows` from `.github/workflows/workflow-lint.yml`,
     source `github-actions`, `integration_id: 15368`

- Require native code-scanning results from `CodeQL` with security alerts set
  to `high_or_higher` and non-security alerts set to `errors`.
- Block branch deletion and block force pushes.

Do not add a required Netlify Deploy Preview, Netlify deployment, production
browser, or other third-party status check. The production browser smoke in
`.github/workflows/release-on-deploy.yml` remains an additional advisory lane
after the production deployment and release are created.

Each required status check uses its exact context and the GitHub Actions app
with integration ID `15368`. Job names and workflow paths alone do not pin the
source app: the workflow paths above disambiguate ownership for operators and
reviewers, while `integration_id` prevents another integration from satisfying
a same-named context. The ID and settings record the 2026-10-23 readback; stop
and refresh the evidence if authenticated readback shows provider drift before
mutation.

## Emergency Bypass Policy

The active ruleset grants bypass only to the repository-admin role, with mode set to
`pull_request`. This keeps an auditable pull-request trail while permitting the
solo owner to handle a genuine repository emergency. Do not grant an
always-allow bypass, direct-push bypass, GitHub App bypass, Dependabot bypass,
or other bot/integration bypass.

Use the emergency bypass only when waiting for the normal gate would materially
worsen an active incident or prevent repair of the gate itself. Record the
reason in the pull request. Routine maintenance, dependency updates, and CI
flake are not bypass reasons.

## No-Deadlock Design

Every required workflow reports on every pull request to `main`:

- `dev-ci.yml` has no path filter and its two required jobs use only
  repository contents and the local Vite preview.
- `portfolio-integrity.yml` has no path filter. The Issue #392 split keeps
  its required source check on `opened`, `synchronize`, and `reopened` events.
- The protected `pull_request_target` trigger in `npm-audit.yml` has no path filter.
- `codeql.yml` has no pull-request path filter.
- `workflow-lint.yml` has no path filter, job or step conditionals, or job
  dependencies. Its exact required job runs with read-only contents access,
  checkout credential persistence disabled, and no secret references.

The pre-merge browser job and npm audit job use read-only repository access,
do not require secrets, and do not depend on Netlify. These properties let them
run for documentation-only and Dependabot pull requests without a privileged
bot bypass. `release-on-deploy.yml` runs only after a push to `main`, so it must
not be configured as a pre-merge requirement.

## PR closeout check rollout (Issue #392)

The [PR closeout workflow](../.github/workflows/pr-closeout.yml) owns
`Validate issue closeout preparation`. The job runs with read-only access on
every `opened`, `synchronize`, `reopened`, and `edited` event for PRs to `main`.
Its separate concurrency group lets a PR edit update preparation without
cancelling or replacing a pending, failed, or successful
`Validate portfolio surfaces` job. Both jobs run without path filters or job
conditions. `Portfolio integrity` retains manual dispatch for source checks.

On 2026-12-19, read-only ruleset and effective-rule readback still showed the
five contexts above with strict checks and GitHub Actions integration `15368`.
Promote the separate preparation check before retiring combined coverage.
Each hosted canary, settings change, and merge requires separate authorization.

1. Bootstrap `pr-closeout.yml` on its own while the combined `portfolio-integrity.yml`
   still runs preparation on PR edits. Verify the new check runs on a representative
   PR to `main`. Read back its exact name, workflow path, app slug and integration
   ID from authenticated GitHub data. Keep the old check required throughout.
2. Add `Validate issue closeout preparation` from `github-actions` (`15368`) to
   ruleset `21251257` with a separate settings grant. Read back the complete
   ruleset and the effective rules for `main`. Confirm all five existing checks,
   the new check, strict enforcement, and the remaining protections. Refresh any
   open PR that needs the newly required result with a new head or a reopen.
3. After that readback, review the split that removes the preparation step and
   `edited` trigger from `Portfolio integrity`. Keep both checks required and
   obtain hosted evidence before merging the split. On a PR to `main`, record
   both exact job names, producing workflow paths, head and tested merge SHA,
   run and attempt IDs, and conclusions. Exercise open, head update, and reopen
   events. Include documentation-only and Dependabot PRs to confirm both real
   jobs report without secrets or actor exemptions.
4. On the same head, introduce an issue reference that has neither a changed
   contract nor a manual disposition. Verify that the preparation job fails
   and blocks merge while a successful source check remains unchanged. Add a
   valid manual disposition and verify preparation passes. While a source check
   is pending, and separately after a real source check has failed, edit the
   description and verify that preparation gets a new run while the source run,
   attempt, and result remain in place. A passing preparation result must never
   clear the source gate.

Retargeting a PR to `main` is an `edited` event and starts preparation. If a
source result for the new merge target is missing, reopen the PR or push a head
update to start source CI. Confirm both required results for the new target
before merging.

For comparable before/after heads, record the number of jobs started by these
workflows and each job's start and completion time. The combined lane starts one
job on a code event or a description edit. The split starts two jobs on a code
event and only the preparation job on a description edit. Record the runtime
of each job, combined runner time, and elapsed time until both required results
are available on code events. For description edits, record preparation runtime
and verify zero source jobs started. Include workflow run links and separate
queue time from job runtime when reporting results.

On 2026-12-16, PR #422 recorded two pre-split runs on head
`59c13f2c1bd1c4b84fffe2861399af2a09501174`. The first run had one job and ran for
66 seconds. A description edit on the same head at 15:16:36 UTC was followed
by a second run of the full job for 63 seconds with 19 seconds of queue time.
[PR #422](https://github.com/waffy1901/personalWebsite/pull/422),
[first run](https://github.com/waffy1901/personalWebsite/actions/runs/49830063037),
[second run](https://github.com/waffy1901/personalWebsite/actions/runs/49830459735).

Local routing and closeout fixtures are covered by
`python3 scripts/test_pr_workflows.py` and `python3 scripts/test_post_deploy_closeout.py`.
Hosted canary results and effective protection require authenticated readback.

## Protected npm audit rollout (Issue #396)

The [audit workflow](../.github/workflows/npm-audit.yml) uses
`pull_request_target` for all PRs into `main`, including documentation-only
and Dependabot changes. It checks out the protected event revision, fetches
the public base repository's PR ref without checking it out, and requires
the fetched commit to equal the event head. A moved ref fails that run.
Use the run for the new head. The Monday 14:18 UTC schedule and manual runs
on `main` audit the protected revision itself.

The [input reader](../main/scripts/prepare-npm-audit.mjs) reads only regular
`main/package.json` and `main/package-lock.json` blobs. It checks the v3
lock's root declarations and direct dependencies. Workspace layouts,
shrinkwrap and new local links require separate review. The current
minimatch adapter uses its lock metadata. No adapter code is copied.
An isolated temporary directory gets the dependency fields, lock data,
[protected checker](../main/scripts/check-npm-audit.mjs) and
[protected exceptions](../main/scripts/npm-audit-exceptions.json). The
checker runs directly with scripts disabled, a fresh home, the public npm
registry and no install or shared npm cache. Changes to the checker or
exceptions take effect only after reaching `main`. Normal PR CI still
checks installability separately.

The migration PR has one temporary `pull_request` path because the target
trigger first needs to land on `main`. Only the same-repository
`codex/issue-396-protected-npm-audit` branch qualifies. Its reviewed YAML
requires the legacy workflow blob on the PR base and unchanged dependency
inputs, then runs both real checks from that base. Other branches cannot
receive the required name from this bridge. This run proves migration
compatibility only.

After rollout, retain authenticated evidence for Issue #396.

1. For regular, documentation-only and Dependabot PRs, match the exact head
   and logged policy SHA to the check suite, job, workflow path, event
   (`pull_request_target`), protected workflow revision and run attempt.
   Verify the real audit step ran and exactly one required result appeared.
   Record the next scheduled run and its audited SHA separately.
2. Refresh [ruleset 21251257](https://github.com/waffy1901/personalWebsite/rules/21251257)
   and the effective rules for `main`. Verify strict checks still require
   `Audit npm dependencies` from `github-actions` (15368). The app and job
   name alone cannot identify a workflow within GitHub Actions. Investigate
   duplicate names, missing results or mismatched provenance before merge.
3. Remove the temporary `pull_request` trigger, branch checks, base override,
   migration shell path and corresponding fixtures in a reviewed follow-up.
   Restore the literal job name and keep the protected checks unchanged.

Local regression checks are `npm run lint:workflows` and
`npm --prefix main test -- scripts/check-npm-audit.test.mjs scripts/prepare-npm-audit.test.mjs`.
Hosted execution and effective protection require the separate evidence above.

## Historical Issue #164 Bootstrap And Proof Sequence

The following sequence records the original four-context Issue #164 process.
Its browser canary and closure evidence remain historical; the separate
workflow-lint promotion procedure follows below. Each phase required the
named human grant:

1. Merge the reviewed repository PR only after a separate `MERGE_PR` grant that
   names its exact reviewed SHA and acknowledges the automatic Netlify deploy,
   verification, deploy tag, GitHub Release, and advisory production-browser
   consequences.
2. Confirm a representative pull request has reported all four exact job names,
   verify each check run's app slug is `github-actions`, refresh its
   app/integration ID, and confirm CodeQL has produced results. Do not configure
   a context or integration ID that has not appeared together in GitHub's
   authenticated check-run readback.
3. With a separate settings-mutation grant, change the active ruleset only as
   explicitly authorized. Immediately read it back by authenticated API and
   verify its target, active enforcement, bypass actors/modes, pull-request
   settings, strict required checks and their integration IDs, CodeQL
   thresholds, deletion rule, and force-push rule. Also inspect all rules
   applying to `main` for unexpected layering.
4. With separate authorization, open a non-production canary pull request.
   Introduce an intentionally failing browser assertion, prove that
   `Pre-merge browser smoke` fails and merge is blocked, then restore the
   assertion, prove all requirements pass, and leave the canary unmerged unless
   merge is separately authorized. The canary must use localhost, intercept
   GA4/GTM and Formspree, submit no form, and create no production traffic.
5. Exercise a documentation-only change and a representative Dependabot pull
   request, or use equivalent authenticated check-run evidence, to confirm all
   required contexts report instead of remaining pending.
6. Record dated authenticated settings, check-run, canary, and release evidence
   in Issue #164. Closing the issue or changing its project state requires a
   separate `CLOSE_WORK_ITEM` grant after every acceptance criterion is proven.

If any exact context is absent, CodeQL is not configured for the target, an
unexpected rule layers onto `main`, or the canary cannot prove both blocked and
restored states, stop and repair the repository workflow or revise the active
settings through a new reviewed change before retaining the gate.

## Workflow-Lint Promotion Proof

Issue #284 adds the fifth context without changing the existing four, strict
checks, native CodeQL thresholds, pull-request settings, merge methods, or
admin-only pull-request bypass. Before a future promotion or repair, refresh
the settings and exact emitted check name/app pair; obtain authorization for
the specific settings change and any canary publication.

Use an ordinary, unmerged PR to prove enforcement. Add a temporary
`workflow_dispatch`-only canary containing an intentional static shell lint
error; never dispatch it. Keep `workflow-lint.yml` valid and unchanged so it
can report the failed required context. At that exact head, wait for the
other four required contexts and native CodeQL to pass, confirm the branch is
current, and record blocked normal mergeability. Remove only the canary in a
new ordinary commit, then record all five contexts and native CodeQL passing
and restored normal mergeability at the new head. Preserve both immutable
heads, base/merge refs, check IDs/apps/URLs, and merge-state readbacks. Do not
attempt a merge or exercise the admin bypass as part of this test.

The restored governance PR must have a documentation-only final diff. Any
unrelated failure, base drift, or other blocking condition limits attribution
to workflow lint and must be resolved or explicitly recorded before claiming
the negative and restored proof. Local static lint alone is insufficient.
Issue #284 evidence and any later closure remain separate from the historical
Issue #164 record; no acceptance checkbox or project state is changed without
its own direct authorization.

## Evidence Checklist

Retain the following immutable or dated evidence:

- the reviewed PR URL, base-tip SHA, merge-base SHA, and exact head SHA;
- successful check-run IDs, conclusions, app slugs, and app/integration IDs for
  the five named jobs, plus CodeQL results;
- the authenticated ruleset JSON and the effective rules applying to `main`;
- canary PR URL and failing/restored head SHAs with mergeability readback;
- documentation-only and Dependabot reporting evidence;
- the separately authorized merge/release workflow and exact deployed commit,
  if a merge occurs; and
- residual gaps and the explicit closure authorization, if Issue #164 closes.

Local lint, unit, build, audit, and Playwright results prove repository behavior
only. They do not prove GitHub ruleset enforcement, hosted-runner behavior,
Netlify deployment, production behavior, or acceptance-criteria closure.

## GitHub References

- [Available rules for rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
- [Rulesets REST API](https://docs.github.com/en/rest/repos/rules)
- [Code scanning merge protection](https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/manage-your-configuration/set-merge-protection)
