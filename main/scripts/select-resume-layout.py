"""Select resume layout validation from the checked-out PR merge's first parent."""

import subprocess
from pathlib import Path


RESUME_INPUTS = (
    ".github/workflows/portfolio-integrity.yml",
    ".codex/skills/resume-site-sync/scripts/",
    "main/src/data/resume*.mjs",
    "main/scripts/check-resume-layout.py",
    "main/scripts/select-resume-layout.py",
    "main/scripts/test_resume_layout*.py",
    "main/scripts/generate-resume-assets.mjs",
    "main/scripts/resume-*",
    "main/scripts/fixtures/resume-*",
    "main/public/waffyAhmedResume.pdf",
    "main/public/resume-preview*",
)


def resume_layout_changed(repo):
    # Disabling rename detection compares both the old and new paths as changes.
    diff = subprocess.run([
        "git", "diff", "--quiet", "--no-ext-diff", "--no-renames",
        "HEAD^1", "HEAD", "--", *RESUME_INPUTS,
    ], cwd=repo, stderr=subprocess.PIPE, text=True)
    if diff.returncode not in (0, 1):
        raise RuntimeError(f"Cannot select resume layout validation: {diff.stderr.strip()}")
    return diff.returncode == 1


if __name__ == "__main__":
    repo = Path(__file__).resolve().parents[2]
    print("true" if resume_layout_changed(repo) else "false")
