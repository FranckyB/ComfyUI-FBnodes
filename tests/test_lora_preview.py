"""The picker and its browser must agree on which sidecar to display."""
import ast
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "nodes" / "path_browser.py"
tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
tree.body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in ("_matching_preview", "_exts_for_kind")]
exec(compile(tree, str(SOURCE), "exec"))


class LoraPreviewTests(unittest.TestCase):
    def test_listing_and_single_lookup(self):
        with TemporaryDirectory() as folder:
            model = Path(folder) / "my model.v2.safetensors"
            model.touch()
            model.with_suffix(".other.mp4").touch()
            for ext in (None, ".avi", ".mov", ".webm", ".mp4", ".webp", ".png"):
                with self.subTest(ext=ext):
                    expected = None
                    if ext:
                        preview = model.with_suffix(ext)
                        preview.touch()
                        expected = str(preview)
                    names = {str(path) for path in Path(folder).iterdir()}
                    self.assertEqual(_matching_preview(str(model)), expected)
                    self.assertEqual(_matching_preview(str(model), names), expected)

    def test_latent_filter_and_preview(self):
        self.assertEqual(_exts_for_kind("latent"), {".latent"})
        self.assertEqual(_matching_preview("output/clip.02.latent", {"output/clip.02.mp4", "output/clip.02.json"}),
                         "output/clip.02.mp4")
