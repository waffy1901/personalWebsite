import copy
import importlib.util
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("layout", Path(__file__).with_name("check-resume-layout.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


class ResumeLayoutTests(unittest.TestCase):
    def setUp(self):
        self.lines = [
            {"text": "Led testing and validation", "baseline": 380, "x": 70.8, "right": 200},
            {"text": "using BigQuery and Postman.", "baseline": 392, "x": 70.8, "right": 200},
        ]

    def test_matching_lines(self):
        self.assertEqual(layout.compare_lines(self.lines, self.lines), [])

    def test_same_words_rewrapped_still_fail(self):
        rewrapped = copy.deepcopy(self.lines)
        rewrapped[0]["text"] += " using"
        rewrapped[1]["text"] = "BigQuery and Postman."
        errors = layout.compare_lines(rewrapped, self.lines)
        self.assertTrue(any(error.startswith("Line 1 words differ") for error in errors))
        self.assertTrue(any(error.startswith("Line 2 words differ") for error in errors))

    def test_missing_line_and_changed_word_fail(self):
        self.assertTrue(layout.compare_lines(self.lines[:1], self.lines))
        changed = copy.deepcopy(self.lines)
        changed[0]["text"] = "Led testing"
        self.assertTrue(layout.compare_lines(changed, self.lines))

    def test_shifted_line_fails(self):
        changed = copy.deepcopy(self.lines)
        changed[0]["baseline"] += 2
        self.assertEqual(layout.compare_lines(changed, self.lines), ["Line 1 baseline differs by more than 0.75pt"])
        changed = copy.deepcopy(self.lines)
        changed[1]["x"] += 2
        self.assertEqual(layout.compare_lines(changed, self.lines), ["Line 2 left edge differs by more than 0.25pt"])


@unittest.skipUnless(importlib.util.find_spec("PIL") and shutil.which("pdftoppm"), "requires Pillow and pdftoppm")
class ResumePreviewTests(unittest.TestCase):
    def test_preview_substitution_names_the_same_size_image(self):
        from PIL import Image

        pdf = Path(__file__).with_name("fixtures") / "resume-layout-source.pdf"
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        name = "resume-preview-640.webp"
        variants = [{"src": f"/{name}", "width": 640}]
        rendered = layout.render_preview(pdf, 640, root / "original")
        rendered.save(root / name, lossless=True)
        self.assertEqual(layout.check_previews(pdf, root, variants), ([], []))

        Image.new("RGB", rendered.size, "white").save(root / name, lossless=True)
        self.assertEqual(layout.check_previews(pdf, root, variants), ([], [name]))

        Image.new("RGB", (640, 1), "white").save(root / name, lossless=True)
        errors, pixel_mismatches = layout.check_previews(pdf, root, variants)
        self.assertEqual(pixel_mismatches, [])
        self.assertEqual(len(errors), 1)
        self.assertIn(f"{name} dimensions", errors[0])

        rendered.save(root / name, lossless=True)
        self.assertEqual(layout.check_previews(pdf, root, variants), ([], []))


if __name__ == "__main__":
    unittest.main()
