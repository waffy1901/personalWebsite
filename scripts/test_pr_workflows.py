#!/usr/bin/env python3
import re
import unittest
from pathlib import Path


WORKFLOWS = Path(__file__).resolve().parents[1] / ".github" / "workflows"
SOURCE = (WORKFLOWS / "portfolio-integrity.yml").read_text(encoding="utf-8")
CLOSEOUT = (WORKFLOWS / "pr-closeout.yml").read_text(encoding="utf-8")


def workflow_section(workflow, key):
    _, _, remainder = workflow.partition(f"\n{key}:\n")
    return re.split(r"\n(?=\S)", remainder, maxsplit=1)[0].strip("\n")


class PullRequestWorkflowTests(unittest.TestCase):
    def test_source_runs_on_all_code_events_and_manual_dispatch(self):
        self.assertEqual(workflow_section(SOURCE, '"on"'),
                         "  pull_request:\n"
                         "    branches:\n"
                         "      - main\n"
                         "    types: [opened, synchronize, reopened]\n"
                         "  workflow_dispatch:")

    def test_closeout_runs_on_code_and_metadata_events_without_path_filters(self):
        self.assertEqual(workflow_section(CLOSEOUT, '"on"'),
                         "  pull_request:\n"
                         "    branches:\n"
                         "      - main\n"
                         "    types: [opened, synchronize, reopened, edited]")

    def test_metadata_edits_cannot_cancel_or_report_the_source_check(self):
        self.assertEqual(workflow_section(SOURCE, "concurrency"),
                         "  group: portfolio-integrity-${{ github.event.pull_request.number || github.ref }}\n"
                         "  cancel-in-progress: true")
        self.assertEqual(workflow_section(CLOSEOUT, "concurrency"),
                         "  group: pr-closeout-${{ github.event.pull_request.number }}\n"
                         "  cancel-in-progress: true")
        for workflow, job, check in ((SOURCE, "integrity", "Validate portfolio surfaces"),
                                     (CLOSEOUT, "preparation", "Validate issue closeout preparation")):
            with self.subTest(check=check):
                jobs = workflow_section(workflow, "jobs")
                self.assertEqual(re.findall(r"^  (\S+):$", jobs, flags=re.MULTILINE), [job])
                self.assertEqual(re.findall(r"^    name: (.+)$", jobs, flags=re.MULTILINE), [check])
                self.assertNotRegex(jobs, r"(?m)^    (if|needs|continue-on-error|permissions):")

    def test_only_metadata_job_runs_read_only_closeout_preparation(self):
        self.assertEqual(workflow_section(SOURCE, "permissions"), "  contents: read")
        self.assertNotIn("--check-pr", SOURCE)
        self.assertEqual(workflow_section(CLOSEOUT, "permissions"),
                         "  contents: read\n"
                         "  pull-requests: read\n"
                         "  issues: read")
        self.assertIn("persist-credentials: false", CLOSEOUT)
        self.assertNotIn("secrets.", CLOSEOUT)
        self.assertNotRegex(CLOSEOUT, r"(?m)^        (if|continue-on-error):")
        self.assertIn("          GITHUB_TOKEN: ${{ github.token }}\n"
                      '        run: python3 scripts/post_deploy_closeout.py --check-pr "$GITHUB_EVENT_PATH"',
                      CLOSEOUT)


if __name__ == "__main__":
    unittest.main()
