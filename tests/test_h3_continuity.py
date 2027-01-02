"""Manual shot continuity with small CPU fixtures and no model weights."""

from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import patch
from tempfile import TemporaryDirectory
import unittest

import torch


PY_DIR = Path(__file__).resolve().parents[1] / "py"
helpers = runpy.run_path(str(PY_DIR / "h3_continuity.py"))
apply_context = helpers["apply_context"]
matching_upscale = helpers["matching_upscale"]
upscale_prefix = helpers["upscale_prefix"]


class Pair:
    def __init__(self, parts):
        self.tensors = parts


def clip(name, value, width=6, steps=17):
    frames = 5 + (steps - 2) // 5 * 17
    video = torch.arange(steps).view(1, 1, -1, 1, 1).expand(1, 24, -1, 4, width).float() + value
    audio = torch.full((1, 32, 2, round(frames / 24 * 40)), float(value))
    return {"samples": Pair([video, audio]), "fbnodes": {"source_path": f"/clips/{name}.latent"}}


class ContinuityTests(unittest.TestCase):
    def test_bridge_holds_opposite_ends_and_preserves_inputs(self):
        target = clip("new", 0)
        original = [[None, {"minimax_refs": [{"kind": "audio"}]}]]
        sources = {"before": clip("left", 10), "after": clip("right", 20), "keystone": clip("key", 30)}
        positive, result, start, end = apply_context(original, target, sources, "22", "5", True)
        self.assertEqual((start, end), (22, 5))
        self.assertEqual(result["fbnodes"]["continuity"], {
            "before": "left.latent", "after": "right.latent", "keystone": "key.latent",
            "head": 22, "tail": 5, "hold_audio": True,
        })
        refs = positive[0][1]["minimax_refs"]
        self.assertEqual(len(original[0][1]["minimax_refs"]), 1)
        self.assertEqual(len(refs), 2)
        self.assertIs(refs[-1]["latent"], result["fbnodes"]["keystone"])
        self.assertTrue((refs[-1]["latent"] == 30).all())
        video, audio = result["samples"].tensors
        self.assertEqual(video[0, 0, :, 0, 0].tolist(), [*range(20, 27), *range(7, 15), 20, 21])
        # The source is 93 ticks long. Frame 34 starts at tick 57, leaving
        # 36 real ticks. Independently rounding a 22-frame span gives 37.
        self.assertTrue((audio[..., :36] == 10).all())
        self.assertTrue((audio[..., 36] == 0).all())
        self.assertTrue((audio[..., -8:] == 20).all())
        vm, am = result["noise_mask"].tensors
        self.assertEqual(vm[0, 0, :, 0, 0].tolist(), [0]*7 + [1]*8 + [0]*2)
        self.assertTrue(torch.equal(am.bool(), audio == 0))
        self.assertNotIn("continuity", target["fbnodes"])
        self.assertEqual(target["samples"].tensors[0].max(), 16)
        self.assertEqual(target["samples"].tensors[1].max(), 0)

    def test_first_shot_and_one_sided_joins(self):
        base = clip("current", 0)
        _, first, head, tail = apply_context([], base, {}, 22, 22, True)
        self.assertEqual((head, tail), (0, 0))
        self.assertIs(first["samples"], base["samples"])
        self.assertNotIn("noise_mask", first)
        for role, expected in (("before", (22, 0)), ("after", (0, 22))):
            _, out, head, tail = apply_context([], base, {role: clip("other", 4)}, 22, 22, False)
            self.assertEqual((head, tail), expected)
            self.assertTrue(out["noise_mask"].tensors[1].all())
            self.assertEqual(out["samples"].tensors[1].max(), 0)

    def test_refinement_uses_embedded_key_and_draft_edge_and_locks_audio(self):
        base = clip("draft", 3)
        video, sound = base["samples"].tensors
        base["noise_mask"] = Pair([torch.ones_like(video), torch.zeros_like(sound)])
        saved = {"keystone": "key.latent", "before": "left.latent", "after": "right.latent"}
        key = video[:, :, :1]
        positive, out, _, _ = apply_context([[None, {}]], base, {"before": clip("replacement", 40)},
                                             22, 5, True, saved=saved, saved_key=key)
        self.assertIs(positive[0][1]["minimax_refs"][0]["latent"], key)
        scaled, audio = out["samples"].tensors
        self.assertEqual(scaled[:, :, 0].min(), 50)
        self.assertTrue(torch.equal(scaled[:, :, -2:], video[:, :, -2:]))
        self.assertFalse(out["noise_mask"].tensors[0][:, :, -2:].any())
        self.assertFalse(out["noise_mask"].tensors[1].any())
        self.assertTrue(torch.equal(audio, sound))
        self.assertEqual(saved["before"], "left.latent")

    def test_continuity_node_automatically_places_redraws_for_any_hold(self):
        modules = {"folder_paths": SimpleNamespace(get_output_directory=lambda: "/clips"),
                   "fb.py.h3_continuity": SimpleNamespace(**helpers)}
        with patch.dict(sys.modules, modules):
            node = runpy.run_path(str(PY_DIR.parent / "nodes" / "h3_continuity.py"),
                                  run_name="fb.nodes.h3_continuity")["MiniMaxH3ContinuityPlus"]()
        inputs = node.INPUT_TYPES()
        self.assertEqual(set(inputs["optional"]), {"keystone", "before", "after", "model"})
        for field in ("head", "tail"):
            self.assertEqual(inputs["required"][field][0], ["5", "22", "39", "56", "73"])
            self.assertEqual(inputs["required"][field][1]["default"], "22")
        for head, tail in (("22", "22"), ("5", "39")):
            _, result, start, end, _ = node.prepare([], clip("draft", 0, steps=37), head, tail, True,
                                                    before=clip("left", 10), after=clip("right", 20))
            saved = result["fbnodes"]["continuity"]
            self.assertEqual((saved["head_redraw"], saved["tail_redraw"]), ("Last 17", "First 17"))
            self.assertEqual((start, end), (int(head), int(tail)))

    def test_redraw_copies_aligned_video_and_full_audio_window_at_both_ends(self):
        base = clip("draft", 0, steps=37)
        left = clip("left", 100, steps=42)
        right = clip("right", 200, steps=32)
        for src in (left, right):
            audio = src["samples"].tensors[1]
            audio.copy_(torch.arange(audio.shape[-1]))
        sources = {"before": left, "after": right}
        _, out, head, tail = apply_context([], base, sources, 22, 22, True, head_redraw="Last 17", tail_redraw="First 17")
        self.assertEqual((head, tail), (22, 22))
        record = out["fbnodes"]["continuity"]
        self.assertEqual((record["head_redraw"], record["tail_redraw"]), ("Last 17", "First 17"))
        video, audio = out["samples"].tensors
        self.assertTrue(torch.equal(video[:, :, :7], left["samples"].tensors[0][:, :, -12:-5]))
        self.assertTrue(torch.equal(video[:, :, -7:], right["samples"].tensors[0][:, :, 5:12]))
        self.assertTrue(torch.equal(video[:, :, 7:-7], base["samples"].tensors[0][:, :, 7:-7]))
        self.assertTrue(torch.equal(audio[..., :65], left["samples"].tensors[1][..., -65:]))
        self.assertTrue(torch.equal(audio[..., -65:], right["samples"].tensors[1][..., :65]))
        vm, am = out["noise_mask"].tensors
        self.assertEqual(vm[0, 0, :, 0, 0].tolist(), [0]*7 + [1]*23 + [0]*7)
        self.assertEqual(am[0, 0, 0].tolist(), [0]*65 + [1]*77 + [0]*65)
        _, up, _, _ = apply_context([], base, sources, 22, 22, True, saved=record)
        self.assertTrue(torch.equal(up["samples"].tensors[0], video))
        self.assertTrue(torch.equal(up["samples"].tensors[1], base["samples"].tensors[1]))
        with self.assertRaisesRegex(ValueError, "leave no new frames"):
            apply_context([], clip("short", 0), sources, 22, 22, True, head_redraw="Last 17", tail_redraw="First 17")

    def test_drop_first_on_both_windows_holds_only_frames_18_through_39(self):
        base = clip("draft", 0, steps=37)
        sources = {"before": clip("left", 100), "after": clip("right", 200)}
        _, out, front, back = apply_context([], base, sources, 22, 22, True,
                                            head_redraw="First 17", tail_redraw="First 17")
        self.assertEqual((front, back), (39, 22))
        video, _ = out["samples"].tensors
        self.assertTrue(torch.equal(video[:, :, :5], base["samples"].tensors[0][:, :, :5]))
        self.assertTrue(torch.equal(video[:, :, 5:12], sources["before"]["samples"].tensors[0][:, :, -7:]))
        self.assertTrue(torch.equal(video[:, :, -7:], sources["after"]["samples"].tensors[0][:, :, 5:12]))
        vm, am = out["noise_mask"].tensors
        self.assertEqual(vm[0, 0, :, 0, 0].tolist(), [1]*5 + [0]*7 + [1]*18 + [0]*7)
        self.assertFalse(am[..., :65].any())
        self.assertFalse(am[..., -65:].any())
        rec = out["fbnodes"]["continuity"]
        _, up, _, _ = apply_context([], base, sources, 22, 22, True, saved=rec)
        self.assertTrue(torch.equal(up["samples"].tensors[0], video))

    def test_context_wrapper_keeps_temporary_noise_and_keystone_out_of_both_outputs(self):
        class Model:
            def clone(self):
                return Model()

            def remove_wrappers_with_key(self, *args):
                pass

            def add_wrapper_with_key(self, kind, name, fn):
                self.wrapper = fn

        def unpack(tensor, shapes):
            return [part.reshape(shape) for part, shape in
                    zip(tensor.split([s.numel() for s in shapes]), shapes)]

        modules = {"comfy.patcher_extension": SimpleNamespace(WrappersMP=SimpleNamespace(OUTER_SAMPLE=1)),
                   "comfy.utils": SimpleNamespace(unpack_latents=unpack)}
        base = clip("draft", 0, steps=37)
        sources = {role: clip(role, value) for role, value in (("before", 10), ("after", 30), ("keystone", 50))}
        pos, out, _, _ = apply_context([[None, {}]], base, sources, 22, 22, True, head_redraw="Last 17", tail_redraw="First 17", protected=True)
        self.assertEqual(pos[0][1], {})
        with patch.dict(sys.modules, modules):
            model = helpers["context_model"](Model(), out)
        shapes = [t.shape for t in out["samples"].tensors]
        clean = torch.cat([t.flatten() for t in out["samples"].tensors])
        mask = torch.cat([t.flatten() for t in out["noise_mask"].tensors])
        previews = []

        def execute(noise, latent, sampler, sigmas, temp_mask, callback, **kwargs):
            self.assertTrue((unpack(latent, shapes)[0][:, :, :1] == 50).all())
            vm, am = unpack(temp_mask, shapes)
            ramp = [0, 1, 0.8, 0.6, 0.4, 0.2, 0]
            torch.testing.assert_close(vm[0, 0, :, 0, 0], torch.tensor(ramp + [1]*23 + ramp[::-1]))
            self.assertTrue(torch.equal(am, out["noise_mask"].tensors[1]))
            changed = latent + 100
            callback(0, changed, None, 1)
            self.assertTrue(torch.equal(changed, latent + 100))
            return changed

        result = model.wrapper(execute, None, clean, None, None, mask,
                               lambda step, x0, x, total: previews.append(x0), latent_shapes=shapes)
        expected = out["samples"].tensors[0].clone()
        expected[:, :, 7:-7] += 100
        for value in (result, previews[0]):
            self.assertTrue(torch.equal(unpack(value, shapes)[0], expected))
        self.assertTrue(torch.equal(unpack(clean, shapes)[0], out["samples"].tensors[0]))
        self.assertTrue(torch.equal(unpack(mask, shapes)[0], out["noise_mask"].tensors[0]))

    def test_upscale_without_neighbour_keeps_draft_and_only_locks_saved_edge(self):
        base = clip("draft", 3, steps=22)
        video, sound = base["samples"].tensors
        base["noise_mask"] = Pair([torch.full_like(video, 0.5), torch.zeros_like(sound)])
        _, out, _, _ = apply_context([], base, {}, 39, 5, True, saved={"before": "left.latent"})
        self.assertTrue(torch.equal(out["samples"].tensors[0], video))
        mask = out["noise_mask"].tensors[0]
        self.assertEqual(mask[0, 0, :, 0, 0].tolist(), [0]*12 + [0.5]*10)

    def test_overlap_noise_matches_neighbour_without_reseeding_new_motion_or_audio(self):
        class Noise:
            seed = 17

            def generate_noise(self, latent):
                return Pair([torch.full_like(t, 3) for t in latent["samples"].tensors])

        base = clip("draft", 0, steps=37)
        sources = {"before": clip("left", 10, steps=22), "after": clip("right", 30, steps=12)}
        _, out, _, _ = apply_context([], base, sources, 22, 22, True, head_redraw="Last 17", tail_redraw="First 17")
        info = {role: (seed, sources[role]["samples"].tensors[0].shape)
                for role, seed in (("before", 0), ("after", 42))}
        noise = helpers["OverlapNoise"](Noise(), info)
        state = torch.get_rng_state()
        video, audio = noise.generate_noise(out).tensors
        self.assertTrue(torch.equal(state, torch.get_rng_state()))
        self.assertEqual(noise.seed, 17)
        for role, (seed, shape) in info.items():
            expected = torch.randn(shape, generator=torch.Generator().manual_seed(seed))
            if role == "before":
                self.assertTrue(torch.equal(video[:, :, :12], expected[:, :, -12:]))
            else:
                self.assertTrue(torch.equal(video[:, :, -12:], expected[:, :, :12]))
        self.assertTrue((video[:, :, 12:-12] == 3).all())
        self.assertTrue((audio == 3).all())

    def test_invalid_overlap_or_mismatched_resolution(self):
        for other, message in [(clip("short", 1, steps=2), "only 5"), (clip("wide", 1, width=8), "target size")]:
            with self.assertRaisesRegex(ValueError, message):
                apply_context([], clip("draft", 0), {"before": other}, 22, 22, False)
        with self.assertRaisesRegex(ValueError, "no new frames"):
            apply_context([], clip("new", 0), {"before": clip("a", 1), "after": clip("b", 2)}, 39, 22, True)

    def test_sibling_lookup_and_output_folder(self):
        with TemporaryDirectory() as root:
            folder = Path(root) / "shots"
            folder.mkdir()
            draft = folder / "bridge.latent"
            first = folder / "a_Upscale.latent"
            newer = folder / "a_Upscale_00001.latent"
            self.assertIsNone(matching_upscale(draft, "a.latent"))
            first.touch()
            self.assertEqual(matching_upscale(draft, "a.latent"), first)
            newer.touch()
            (folder / "a_Upscale_00002.latent").symlink_to(first)
            self.assertEqual(matching_upscale(draft, "a.latent"), newer)
            for name in ("../shots/a.latent", "c:\\shots\\a.latent", str(folder / "a.latent"), "a.mp4"):
                self.assertIsNone(matching_upscale(draft, name))
            self.assertEqual(upscale_prefix(draft, root, "other/example"), "shots/bridge_Upscale")
            self.assertEqual(upscale_prefix(draft, folder / "out", "other/example"), "other/bridge_Upscale")

    def test_dated_output_folders_stay_inside_output(self):
        resolve = helpers["linked_upscale"]
        with TemporaryDirectory() as root:
            output = Path(root) / "output"
            folder = output / "yesterday"
            folder.mkdir(parents=True)
            left = clip("left", 4)
            left["fbnodes"]["source_path"] = str(folder / "left.latent")
            _, result, _, _ = apply_context([], clip("draft", 0), {"before": left}, 22, 5, True, output=output)
            record = result["fbnodes"]["continuity"]
            self.assertEqual(record["folders"], {"before": "yesterday"})
            draft = output / "today" / "draft.latent"
            match = folder / "left_Upscale.latent"
            match.touch()
            self.assertEqual(resolve(draft, record, "before", output), match)
            (Path(root) / match.name).touch()
            (output / "escape").symlink_to(root, target_is_directory=True)
            for unsafe in ("..", "escape", root):
                record["folders"]["before"] = unsafe
                self.assertIsNone(resolve(draft, record, "before", output))

    def test_recipe_follows_current_conditioning_only(self):
        settings = runpy.run_path(str(PY_DIR / "latent_recipe.py"))["generation_settings"]
        graph = {
            "1": {"inputs": {"latent": ["2", 0]}},
            "2": {"class_type": "SamplerCustomAdvanced", "inputs": {"guider": ["3", 0]}},
            "3": {"class_type": "BasicGuider", "inputs": {"conditioning": ["4", 0]}},
            "4": {"class_type": "MiniMaxH3ContinuityPlus", "inputs": {"before": ["5", 1], "positive": ["6", 0]}},
            "5": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {}},
            "6": {"class_type": "H3RefModsToVideo", "inputs": {}},
        }
        self.assertEqual(settings(graph, "1")["h3_conditioning"], "ref2va")

    def test_editor_cut_keeps_audio_and_alpha_in_step(self):
        from dataclasses import make_dataclass

        parts = make_dataclass("Components", ["images", "frame_rate", "audio", "alpha"])
        sound = {"sample_rate": 24000, "waveform": torch.arange(56000).view(1, 1, -1)}
        full = parts(torch.arange(56), 24, sound, torch.arange(56))
        cut = helpers["trim_components"](full, {"head": 22, "tail": 5})
        self.assertEqual(cut.images.tolist(), list(range(22, 51)))
        self.assertTrue(torch.equal(cut.images, cut.alpha))
        self.assertEqual(cut.audio["waveform"].shape[-1], 29000)
        self.assertEqual(cut.audio["waveform"][0, 0, 0], 22000)
        self.assertEqual(full.audio["waveform"].shape[-1], 56000)
        full.audio = full.alpha = None
        self.assertEqual(len(helpers["trim_components"](full, {"head": 5}).images), 51)
        with self.assertRaises(ValueError):
            helpers["trim_components"](full, {"head": 56})
