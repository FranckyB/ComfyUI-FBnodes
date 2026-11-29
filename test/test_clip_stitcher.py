"""Clip Stitcher: the frames a clip keeps, and the ffmpeg graph for a cut or fade."""

import ast
import json
from pathlib import Path
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "nodes" / "clip_stitcher.py"
FUNCS = (
    "clip_span", "blend_frames", "fade_in_frames", "keeps_whole_file", "can_pass_through",
    "_fmt_seconds", "_fmt_fps", "stitch_filter", "output_encode", "first_metadata",
)


def load_funcs():
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    module = ast.Module(
        body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in FUNCS],
        type_ignores=[],
    )
    namespace = {"json": json}
    exec(compile(module, str(SOURCE), "exec"), namespace)
    return tuple(namespace[name] for name in ("clip_span", "blend_frames", "can_pass_through", "stitch_filter", "output_encode", "first_metadata"))


class ClipSpanTests(unittest.TestCase):
    clip_span, blend_frames, can_pass_through, stitch_filter, output_encode, first_metadata = (staticmethod(fn) for fn in load_funcs())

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
        self.assertFalse(self.can_pass_through([{"fade_in": 0.5, "blend": 0}], 24, 0))
        self.assertTrue(self.can_pass_through([{"blend": 0}, {"fade_in": 1, "blend": 0}], 24, 0))

    def test_crossfade_then_fade_to_black(self):
        graph, video, audio = self.stitch_filter([
            {"start": 0, "end": 48, "blend": 12, "audio": True},
            {"start": 0, "end": 48, "blend": 24, "audio": False},
        ], 24, "yuv420p", 48000)
        self.assertIn("xfade=transition=fade:duration=0.500000:offset=1.500000", graph)
        self.assertIn("acrossfade=d=0.500000:c1=tri:c2=tri", graph)
        self.assertIn("anullsrc=sample_rate=48000:channel_layout=stereo", graph)
        self.assertIn("fade=t=out:st=2.500000:d=1.000000:color=black", graph)
        self.assertIn("afade=t=out:st=2.500000:d=1.000000", graph)
        self.assertEqual((video, audio), ("vout", "aout"))
        self.assertNotIn("fade=t=in", graph)

    def test_first_clip_fades_in(self):
        graph, video, audio = self.stitch_filter([
            {"start": 0, "end": 48, "blend": 0, "fade_in": 12, "audio": True},
        ], 24, "yuv420p", 48000)
        self.assertIn("[v0]fade=t=in:st=0:d=0.500000:color=black[v0in]", graph)
        self.assertIn("[a0]afade=t=in:st=0:d=0.500000[a0in]", graph)
        self.assertEqual((video, audio), ("v0in", "a0in"))

    def test_hard_cut_uses_concat(self):
        graph, video, audio = self.stitch_filter([
            {"start": 3, "end": 9, "blend": 0, "audio": True},
            {"start": 0, "end": 10, "blend": 0, "audio": True},
        ], 24, "yuv420p", 48000)
        self.assertIn("trim=start_frame=3:end_frame=9", graph)
        self.assertIn("concat=n=2:v=1:a=0", graph)
        self.assertNotIn("xfade", graph)
        self.assertNotIn("fade=t=out", graph)
        self.assertEqual((video, audio), ("vx1", "ax1"))

    def test_encode_follows_the_source_codec(self):
        suffix, args = self.output_encode("hevc", "yuv420p10le")
        self.assertEqual(suffix, ".mp4")
        self.assertIn("libx265", args)
        self.assertIn("yuv420p10le", args)
        suffix, args = self.output_encode("prores", "yuv422p10le")
        self.assertEqual(suffix, ".mov")
        self.assertIn("prores_ks", args)
        suffix, args = self.output_encode("h264", "yuv420p")
        self.assertEqual(suffix, ".mp4")
        self.assertIn("libx264", args)
        self.assertNotIn("-profile:v", args)

    def test_metadata_is_the_first_clip_that_has_any(self):
        self.assertEqual(self.first_metadata([{}, {"workflow": "{\"nodes\": []}"}]), json.dumps({"workflow": "{\"nodes\": []}"}))
        self.assertEqual(self.first_metadata([{}, {}]), "")


if __name__ == "__main__":
    unittest.main()
