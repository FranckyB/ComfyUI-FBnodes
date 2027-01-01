"""H3 edit timing and dissolves without loading model weights."""

from pathlib import Path
import runpy
import unittest

import torch


stitch = runpy.run_path(str(Path(__file__).resolve().parents[1] / "py" / "h3_stitch.py"))
assemble = stitch["assemble"]
timeline = stitch["timeline"]


def shot(name, **changes):
    return {"path": f"/shots/{name}.latent", "links": {}, "frames": 56, "start": 0, "end": 56,
            "blend": 0, "fade_in": 0, **changes}


def decode(path):
    value = float({"left": 0, "middle": 1, "right": 2}[Path(path).stem])
    return torch.full((56, 2, 2, 3), value), {
        "waveform": torch.full((1, 2, 56000), value), "sample_rate": 24000,
    }


class StitchH3Tests(unittest.TestCase):
    def test_final_preserves_fine_gradients_and_encodes_hevc_422(self):
        import io
        import av

        if "libx265" not in av.codecs_available:
            self.skipTest("libx265 unavailable")
        image = torch.linspace(0, 1, 1024).view(1, 1024, 1).expand(64, -1, 3)
        frame = stitch["stitch_frame"](image, "Final")
        self.assertEqual(frame.format.name, "yuv422p10le")
        self.assertGreater(torch.frombuffer(frame.planes[0], dtype=torch.int16)[:frame.width].unique().numel(), 256)
        movie = io.BytesIO()
        with av.open(movie, "w", format="mp4") as output:
            stream = stitch["stitch_video_stream"](output, "Final")
            stream.width, stream.height = frame.width, frame.height
            output.mux(stream.encode(frame))
            output.mux(stream.encode(None))
        movie.seek(0)
        with av.open(movie) as saved:
            video = saved.streams.video[0]
            self.assertEqual(video.codec_context.name, "hevc")
            self.assertEqual(video.codec_context.codec_tag, "hvc1")
            self.assertEqual(next(saved.decode(video)).format.name, "yuv422p10le")

    def test_insert_and_audio_only_dissolve(self):
        links = {"before": "left.latent", "head": 22, "after": "right.latent", "tail": 5}
        shots = [shot("left"), shot("middle", links=links), shot("right")]
        frames, audio = assemble(shots, decode, 0.12)
        self.assertEqual([s["offset"] for s in shots], [0, 34, 85])
        self.assertEqual(len(frames), 141)
        self.assertEqual(frames[:, 0, 0, 0].unique().tolist(), [0, 1, 2])
        wave = audio["waveform"]
        self.assertEqual(wave.shape, (1, 2, 141000))
        self.assertTrue(torch.equal(wave[0, 0], wave[0, 1]))
        self.assertEqual(float(wave[0, 0, 43560]), 0)
        self.assertAlmostEqual(float(wave[0, 0, 45000]), 0.5, places=3)
        self.assertAlmostEqual(float(wave[0, 0, 87500]), 1.5, places=3)
        self.assertEqual(float(wave[0, 0, -1]), 2)

    def test_batch_stream_matches_clip_stitcher_frames_and_sound(self):
        shots = [shot("left"), shot("middle", links={"before": "left.latent", "head": 5}),
                 shot("right", links={"before": "middle.latent", "head": 22})]
        expected, sound = assemble(shots, decode, 0.12)
        chunks = []

        def write(frames, rate, channels):
            self.assertEqual((rate, channels), (24000, 2))
            chunks.append(frames)

        frames, audio = assemble(shots, decode, 0.12, write_frames=write)
        self.assertIsNone(frames)
        self.assertTrue(torch.equal(torch.cat(chunks), expected))
        self.assertTrue(torch.equal(sound["waveform"], audio["waveform"]))

    def test_upscale_counters_trim_and_reorder(self):
        left = shot("left_Upscale_00001", end=52)
        right = shot("right_Upscale", start=3, links={"before": "left.latent", "head": 22})
        self.assertEqual(timeline([left, right]), 56 * 2 - 22)
        self.assertEqual(right["overlap"], 15)
        self.assertEqual(timeline([right, left]), 52 + 53)
        self.assertEqual(timeline([shot("other"), right]), 56 + 53)
        self.assertEqual(timeline([shot("left"), {**right, "start": 22}]), 56 + 34)

    def test_blend_inside_hold_does_not_reduce_duration_twice(self):
        shots = [shot("left", blend=5), shot("middle", links={"before": "left.latent", "head": 22})]
        frames, audio = assemble(shots, decode, 0)
        self.assertEqual(len(frames), 90)
        self.assertAlmostEqual(float(frames[44, 0, 0, 0]), .5)
        self.assertEqual(audio["waveform"].unique().tolist(), [0, 1])

    def test_manual_dissolve_and_fade_to_black(self):
        frames, sound = assemble([shot("middle", fade_in=4, blend=6), shot("right", blend=6)], decode, .5)
        self.assertEqual(len(frames), 106)
        self.assertEqual(frames[0].max(), 0)
        self.assertEqual(frames[-1].max(), 0)
        self.assertEqual(sound["waveform"].shape[-1], 106000)
        self.assertEqual(sound["waveform"][0, 0, -1], 0)
        self.assertAlmostEqual(float(sound["waveform"][0, 0, 53000]), 1.5, places=3)

    def test_sample_rounding_over_many_clips_and_short_audio(self):
        def short(path):
            return torch.ones(56, 1, 1, 3), {"waveform": torch.ones(1, 2, 74000), "sample_rate": 32000}

        frames, sound = assemble([shot("left", end=55) for _ in range(11)], short, 0.1)
        self.assertEqual(len(frames), 605)
        self.assertEqual(sound["waveform"].shape[-1], round(605 * 32000 / 24))
        _, padded = assemble([shot("left")], short, 0)
        self.assertEqual(padded["waveform"].shape[-1], round(56 * 32000 / 24))
        self.assertEqual(padded["waveform"][0, 0, -1], 0)

    def test_partial_join_cannot_run_past_the_trimmed_clip(self):
        with self.assertRaisesRegex(ValueError, "too few frames"):
            timeline([shot("left", start=49), shot("right", links={"before": "left.latent", "head": 22})])
