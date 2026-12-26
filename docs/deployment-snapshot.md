# Deployment snapshot

The [deployment case study](https://waffy.dev/case-studies/verified-deployment-pipeline/)
reads [one reviewed JSON file](../main/src/data/deploymentSnapshot.json). Refresh it
manually when republishing the case study. A build validates the file locally and
preserves the capture time. The page marks the capture and the last full pass
independently as stale after seven days, using the reader's clock at page load.

## Refresh

Use public [GitHub releases](https://github.com/waffy1901/personalWebsite/releases)
and [Actions runs](https://github.com/waffy1901/personalWebsite/actions).
Copy only the fields listed below. Keep logs, raw responses, owner reports, account
details, deployment IDs and credentials out of the file. The page constructs
links from the repository name and reviewed identifiers.

1. Set `snapshotAt` to the actual capture time in UTC (`YYYY-MM-DDTHH:mm:ssZ`).
   Use the seven complete UTC dates immediately before that date.
2. Replace `releases` with the published `deploy-*` releases whose tag timestamps
   fall in the window, newest first. Check that the tag resolves to the full commit
   and that the release identifies the matching
   [Create deployment release](../.github/workflows/release-on-deploy.yml) run and
   attempt. Record `tag`, the lowercase 40-character `sha` and numeric `runId`.
   Exclude milestones, skipped publishes and runs without a deployment release.
3. For each matching attempt, set `buildSeconds` to the elapsed seconds of the
   **Build** step in **Verify app**. Set `workflowSeconds` to the interval from
   the earliest job start to the last job completion, including advisory browser
   smoke. Use whole seconds from the recorded timestamps. Use `null` for each
   unavailable measurement. The page computes each median from its own measured
   sample and shows the count.
4. Replace `health` with seven entries in chronological order, one per UTC day.
   Review scheduled [Production health](../.github/workflows/deployed-security-headers.yml)
   runs and their individual job steps. Exclude manual runs. Record the numeric
   `runId`, `observedAt` in UTC and `checks` as described below. Use the completion
   time of the last observed check, or the workflow stop time if it stopped before
   checks. For a full pass, use the completion of **Check production artifacts**.
5. Use `null` for a day only when the public inventory confirms no scheduled run.
   If the window cannot be reconciled, including multiple samples on a day or a
   run spanning two dates, leave that series empty (`[]`) to show unavailable
   evidence. Keep the previous snapshot intact if the sources have expired.

For checks that ran, use an object with `routes`, `headers` and `artifacts` in
workflow order. Each value is `success`, `failure`, `interrupted`, `skipped` or
`unavailable`. After a non-success, later steps must be `skipped`. Record a
`failure` only for an observed check failure. Before any probes, use a single
`checks` value of `infrastructure` for a setup error, `interrupted` for a
cancellation, or `unavailable` when step evidence is missing. A workflow result
alone cannot establish an HTTP outcome.

## Review

Reconcile the public links, dates, timing intervals and check outcomes against
the source records. For the December 19-25, 2026 window,
[release run 51674034719](https://github.com/waffy1901/personalWebsite/actions/runs/51674034719)
measured one second for Build and 207 seconds across jobs.
[Health run 51840734658](https://github.com/waffy1901/personalWebsite/actions/runs/51840734658)
completed all three checks at 20:04:52 UTC on December 25.

Run `npm run generate:public -- --check`, `npm run lint`, `npm run test` and
`npm run build` from the repository root. The [validator](../main/scripts/validate-deployment-snapshot.mjs)
rejects unknown fields, malformed identifiers, invalid dates and inconsistent
measurements before bundling. Inspect the JSON diff and the built case study
chunk for private fields. Open both histories on a phone and desktop preview
with analytics blocked. Check that the links match the reviewed records and
that the freshness labels match the capture and last full pass.
