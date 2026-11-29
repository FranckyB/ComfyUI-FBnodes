"""Clip Stitcher: the frames a clip keeps, and its blend in frames."""

import ast
from pathlib import Path
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "nodes" / "clip_stitcher.py"


def load_funcs():
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    module = ast.Module(
        body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ("clip_span", "blend_frames", "keeps_whole_file", "can_pass_through")],
        type_ignores=[],
    )
    namespace = {}
    exec(compile(module, str(SOURCE), "exec"), namespace)
    return namespace["clip_span"], namespace["blend_frames"], namespace["can_pass_through"]


class ClipSpanTests(unittest.TestCase):
    clip_span, blend_frames, can_pass_through = (staticmethod(fn) for fn in load_funcs())

    def test_trim_off_keeps_the_whole_clip(self):
        self.assertEqual(self.clip_span({"trim": False, "in_frame": 4, "out_frame": 8}, 20), (0, 20))

    def test_out_zero_runs_to_the_end(self):
        self.assertEqual(self.clip_span({"trim": True, "in_frame": 3, "out_frame": 0}, 20), (3, 20))

    def test_in_and_out_are_inclusive(self):
        self.assertEqual(self.clip_span({"trim": True, "in_frame": 3, "out_frame": 8}, 20), (3, 9))

    def test_blend_uses_the_clip_then_the_old_global(self):
        self.assertEqual(self.blend_frames({"blend": 0.5}, 24, 1.0), 12)
        self.assertEqual(self.blend_frames({}, 24, 0.5), 12)
        self.assertEqual(self.blend_frames({"blend": 0}, 24, 0.5), 0)

    def test_pass_through_is_whole_files_with_no_blend(self):
        whole = {"trim": False, "in_frame": 4, "out_frame": 8, "blend": 0}
        self.assertTrue(self.can_pass_through([whole, {"blend": 0}], 24, 0))
        self.assertTrue(self.can_pass_through([{"trim": True, "in_frame": 0, "out_frame": 0, "blend": 0}], 24, 0))
        self.assertFalse(self.can_pass_through([{"trim": True, "in_frame": 3, "out_frame": 8, "blend": 0}], 24, 0))
        self.assertFalse(self.can_pass_through([{"blend": 0.5}], 24, 0))
        self.assertFalse(self.can_pass_through([{}], 24, 0.5))


if __name__ == "__main__":
    unittest.main()
