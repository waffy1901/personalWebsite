import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


spec = importlib.util.spec_from_file_location("selection", Path(__file__).with_name("select-resume-layout.py"))
selection = importlib.util.module_from_spec(spec)
spec.loader.exec_module(selection)


class ResumeLayoutSelectionTests(unittest.TestCase):
    def setUp(self):
        self.repo = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
        self.git("init", "--quiet", "--initial-branch=base", "--template=")
        self.git("config", "user.name", "Resume selection fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.hooksPath", str(self.repo / ".git" / "disabled-hooks"))
        self.preview = self.write("main/public/resume-preview-640.webp", "preview")
        self.document = self.write("main/src/data/resume.mjs", "resume source")
        self.commit()
        self.git("checkout", "--quiet", "-b", "feature")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, env=self.env, check=True, capture_output=True)

    def write(self, path, value):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(value)
        return file

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", "Test change")

    def test_unrelated_pr_skips_even_when_base_changed_resume(self):
        self.write("docs/example.md", "unrelated documentation")
        self.commit()
        self.git("checkout", "--quiet", "base")
        self.document.write_text("updated on base")
        self.commit()
        self.git("merge", "--quiet", "--no-ff", "feature", "-m", "Test merge")
        self.assertFalse(selection.resume_layout_changed(self.repo))

    def test_preview_deletion_runs(self):
        self.preview.unlink()
        self.commit()
        self.assertTrue(selection.resume_layout_changed(self.repo))

    def test_resume_source_modification_runs(self):
        self.document.write_text("updated by the PR")
        self.commit()
        self.assertTrue(selection.resume_layout_changed(self.repo))

    def test_preview_rename_runs_in_either_direction(self):
        archive = self.repo / "archived-preview.webp"
        self.preview.rename(archive)
        self.commit()
        self.assertTrue(selection.resume_layout_changed(self.repo))
        archive.rename(self.preview)
        self.commit()
        self.assertTrue(selection.resume_layout_changed(self.repo))

    def test_missing_parent_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Cannot select resume layout validation"):
            selection.resume_layout_changed(self.repo)


if __name__ == "__main__":
    unittest.main()
