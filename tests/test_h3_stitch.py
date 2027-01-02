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

    def test_insert_cuts_inside_both_holds_and_preserves_audio(self):
        links = {"before": "left.latent", "head": 22, "after": "right.latent", "tail": 5}
        shots = [shot("left"), shot("middle", links=links), shot("right")]
        frames, audio = assemble(shots, decode, 0.12)
        self.assertEqual([s["offset"] for s in shots], [0, 34, 85])
        self.assertEqual(len(frames), 141)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*45 + [1]*42 + [2]*54)
        wave = audio["waveform"]
        self.assertEqual(wave.shape, (1, 2, 141000))
        self.assertTrue(torch.equal(wave[0, 0], wave[0, 1]))
        self.assertEqual(float(wave[0, 0, 43560]), 0)
        self.assertAlmostEqual(float(wave[0, 0, 45000]), 0.5, places=3)
        self.assertAlmostEqual(float(wave[0, 0, 87500]), 1.5, places=3)
        self.assertEqual(float(wave[0, 0, -1]), 2)

    def test_editor_defaults_reproduce_batch_and_manual_edges_replace_the_cut_once(self):
        def sequence():
            return [shot("left"), shot("middle", links={"before": "left.latent", "head": 22,
                    "head_redraw": "Last 17", "after": "right.latent", "tail": 22,
                    "tail_redraw": "First 17"}), shot("right")]

        shots = sequence()
        self.assertEqual(stitch["saved_spans"](shots), [
            {"start": 0, "end": 28}, {"start": 11, "end": 45}, {"start": 28, "end": 56}])
        expected, audio = assemble(sequence(), decode, .12)
        stitch["edit_spans"](shots, [{}, {}, {}])
        frames, sound = assemble(shots, decode, .12)
        self.assertTrue(torch.equal(frames, expected))
        self.assertTrue(torch.equal(audio["waveform"], sound["waveform"]))

        shots = sequence()
        stitch["edit_spans"](shots, [{"end": 30}, {"start": 15}, {}])
        frames, sound = assemble(shots, decode, .12)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*30 + [1]*30 + [2]*28)
        self.assertEqual(sound["waveform"].shape[-1], 88000)

    def test_editor_crossfades_picture_and_sound_inside_the_trimmed_ranges(self):
        for linked in (True, False):
            links = {"before": "left.latent", "head": 22} if linked else {}
            shots = [shot("left", blend=3), shot("middle", links=links)]
            stitch["edit_spans"](shots, [{"end": 12}, {"start": 1, "end": 10}])
            frames, sound = assemble(shots, decode, .12)
            self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*9 + [.25, .5, .75] + [1]*6)
            self.assertEqual(sound["waveform"].shape[-1], 18000)
            self.assertAlmostEqual(float(sound["waveform"][0, 0, 10500]), .5, places=3)

    def test_one_frame_blend_and_single_frame_out(self):
        shots = [shot("left", blend=1), shot("right")]
        stitch["edit_spans"](shots, [{}, {}])
        frames, _ = assemble(shots, decode, .12)
        self.assertEqual(frames[55, 0, 0, 0], 1)
        shots = [shot("left")]
        stitch["edit_spans"](shots, [{"end": 1}])
        self.assertEqual(timeline(shots), 1)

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
        self.assertEqual([len(chunk) for chunk in chunks], [53, 43, 45])
        self.assertTrue(torch.equal(torch.cat(chunks), expected))
        self.assertTrue(torch.equal(sound["waveform"], audio["waveform"]))

    def test_retake_counts_both_approved_overlaps_once(self):
        links = {"before": "left.latent", "head": 22, "after": "right.latent", "tail": 22}
        shots = [shot("left"), shot("middle", links=links),
                 shot("right", links={"before": "middle.latent", "head": 22})]
        frames, audio = assemble(shots, decode, 0.12)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*45 + [1]*34 + [2]*45)
        chunks = []
        _, sound = assemble(shots, decode, 0.12, write_frames=lambda chunk, *_: chunks.append(chunk))
        self.assertTrue(torch.equal(torch.cat(chunks), frames))
        self.assertTrue(torch.equal(sound["waveform"], audio["waveform"]))

    def test_redraw_replaces_17_frames_once_and_keeps_sound_in_sync(self):
        for role, name, edge in (("before", "left.latent", "head"), ("after", "right.latent", "tail")):
            links = {role: name, edge: 22, edge + "_redraw": "Last 17" if role == "before" else "First 17"}
            shots = [shot("left", links=links if role == "after" else {}),
                     shot("right", links=links if role == "before" else {})]
            frames, audio = assemble(shots, decode, 0.12)
            chunks = []
            assemble(shots, decode, 0.12, write_frames=lambda chunk, *_: chunks.append(chunk))
            cut = 28 if role == "before" else 45
            self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*cut + [2]*(73 - cut))
            self.assertTrue(torch.equal(torch.cat(chunks), frames))
            self.assertEqual(audio["waveform"].shape[-1], (112 - 39) * 1000)
        shots = [shot("left", end=39), shot("right", start=22, links={
            "before": "left.latent", "head": 22, "head_redraw": "Last 17"})]
        self.assertEqual(timeline(shots), 73)
        self.assertEqual(shots[1]["overlap"], 0)

    def test_drop_first_cuts_halfway_through_the_hold_after_the_redraw(self):
        shots = [shot("left"), shot("right", links={"before": "left.latent", "head": 22,
                                                   "head_redraw": "First 17"})]
        frames, _ = assemble(shots, decode, 0.12)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*45 + [2]*28)

    def test_cut_to_frame_12_keeps_incoming_transition_without_skipping_motion(self):
        def numbered(path):
            frames, audio = decode(path)
            frames.mul_(100).add_(torch.arange(1, 57).view(-1, 1, 1, 1))
            return frames, audio

        shots = [shot("left"), shot("middle", links={"before": "left.latent", "head": 22})]
        frames, sound = assemble(shots, numbered, 0.12)
        expected = [*range(1, 46), *range(112, 157)]
        self.assertEqual(frames[:, 0, 0, 0].tolist(), expected)
        chunks = []
        _, streamed = assemble(shots, numbered, 0.12, write_frames=lambda part, *_: chunks.append(part))
        self.assertTrue(torch.equal(torch.cat(chunks), frames))
        self.assertTrue(torch.equal(streamed["waveform"], sound["waveform"]))

    def test_unlinked_shots_or_redraw_only_start_at_the_first_available_frame(self):
        for links, start in (({}, 0), ({"before": "left.latent", "head": 22,
                                       "head_redraw": "Last 17"}, 22)):
            shots = [shot("left"), shot("middle", start=start, links=links)]
            frames, _ = assemble(shots, decode, 0.12)
            self.assertEqual(frames[:, 0, 0, 0].unique().tolist(), [0, 1])
            self.assertEqual(shots[1]["cut"], 0)

    def test_upscale_counters_trim_and_reorder(self):
        left = shot("left_Upscale_00001", end=52)
        right = shot("right_Upscale", start=3, links={"before": "left.latent", "head": 22})
        self.assertEqual(timeline([left, right]), 56 * 2 - 22)
        self.assertEqual(right["overlap"], 15)
        self.assertEqual(right["cut"], 7)
        self.assertEqual(timeline([right, left]), 52 + 53)
        self.assertEqual(timeline([shot("other"), right]), 56 + 53)
        self.assertEqual(timeline([shot("left"), {**right, "start": 22}]), 56 + 34)

    def test_cut_avoids_both_decode_window_edges(self):
        def edge_decode(path):
            frames, audio = decode(path)
            frames.zero_()
            if Path(path).stem == "left":
                frames[-5:] = 1
            else:
                frames[:5] = 1
                frames[17:22] = torch.linspace(0, 1, 5)[:, None, None, None]
                frames[22:] = 1
            return frames, audio

        shots = [shot("left"), shot("middle", links={"before": "left.latent", "head": 22})]
        frames, _ = assemble(shots, edge_decode, 0.12)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*52 + [0.25, 0.5, 0.75] + [1]*35)

    def test_stored_video_blend_cannot_override_automatic_latent_cut(self):
        shots = [shot("left", blend=5), shot("middle", links={"before": "left.latent", "head": 22})]
        frames, audio = assemble(shots, decode, 0)
        self.assertEqual(len(frames), 90)
        self.assertEqual(frames[:, 0, 0, 0].tolist(), [0]*45 + [1]*45)
        self.assertEqual(audio["waveform"].unique().tolist(), [0, 1])

    def test_unlinked_latents_ignore_video_blend_and_keep_outer_fades(self):
        frames, sound = assemble([shot("middle", fade_in=4, blend=6), shot("right", blend=6)], decode, .5)
        self.assertEqual(len(frames), 112)
        self.assertEqual(frames[0].max(), 0)
        self.assertEqual(frames[-1].max(), 0)
        self.assertEqual(sound["waveform"].shape[-1], 112000)
        self.assertEqual(sound["waveform"][0, 0, -1], 0)
        self.assertEqual(frames[55:57, 0, 0, 0].tolist(), [1, 2])
        self.assertEqual(sound["waveform"][0, 0, 55999:56001].tolist(), [1, 2])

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
