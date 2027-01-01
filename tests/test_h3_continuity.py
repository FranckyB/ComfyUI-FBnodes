"""Manual shot continuity with small CPU fixtures and no model weights."""

from pathlib import Path
import runpy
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
        self.assertTrue((audio[..., :37] == 10).all())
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
