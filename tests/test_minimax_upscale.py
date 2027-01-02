"""Tests for the standalone H3 pass, independent of Prompt Manager and model weights."""

from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import torch


helpers = runpy.run_path(str(Path(__file__).resolve().parents[1] / "py" / "minimax_upscale.py"))


class MiniMaxUpscaleTests(unittest.TestCase):
    def test_standalone_sources_and_seed(self):
        root = Path(__file__).resolve().parents[1]
        samplers = SimpleNamespace(KSampler=SimpleNamespace(SAMPLERS=["er_sde"], SCHEDULERS=["sgm_uniform"]))
        modules = {
            "comfy": SimpleNamespace(samplers=samplers), "comfy.samplers": samplers,
            "folder_paths": SimpleNamespace(get_filename_list=lambda _: []),
            "fb.py.minimax_upscale": SimpleNamespace(**helpers),
            "fb.py.h3_continuity": SimpleNamespace(**runpy.run_path(str(root / "py" / "h3_continuity.py"))),
            "fb.nodes.save_video": SimpleNamespace(_latent_recipe=None, _read_latent_file=None, _recipe_json=None,
                                                   _video_details=None, _video_recipe=None),
        }
        with patch.dict(sys.modules, modules):
            node = runpy.run_path(str(root / "nodes" / "minimax_upscale.py"),
                                  run_name="fb.nodes.minimax_upscale")["MiniMaxH3UpscalerPlus"]()
            optional = node.INPUT_TYPES()["optional"]
        self.assertTrue(optional["video"][1]["lazy"])
        self.assertEqual(list(optional)[-3:], ["upscale_method", "upscaler_2d", "sharpness"])
        self.assertEqual(optional["upscale_method"][1]["default"], "2D")
        self.assertEqual(optional["sharpness"][1], {"min": 1, "max": 6, "step": 1, "default": 2})
        self.assertFalse(optional["seed"][1].get("forceInput"))
        self.assertTrue(optional["seed"][1]["control_after_generate"])
        self.assertFalse({"keystone", "before", "after", "saved_context"}.intersection(optional))
        inputs = dict(video=None, manager_data=None, references=None, prompt=None)
        self.assertEqual(node.check_lazy_status(**inputs), ["video"])
        self.assertEqual(node.check_lazy_status(latent={}, **inputs), [])
        self.assertEqual(node.check_lazy_status(mode="Manual", latent={}, **inputs),
                         ["manager_data", "references", "prompt"])
        self.assertEqual(node.check_lazy_status(mode="Manual", video=None), ["video"])

    def test_preset_is_portable_and_refiner_is_optional(self):
        choices = helpers["file_choices"]
        for key, filename in helpers["PRESET"].items():
            path = "another_folder/" + filename
            files, opts = choices(key, ["custom.safetensors", path])
            self.assertEqual(opts["default"], path)
            self.assertIn("custom.safetensors", files)
        self.assertEqual(choices("refiner", ["other.safetensors"])[1]["default"], "None")
        self.assertEqual(choices("upscaler", [])[1]["default"], helpers["SELECT"])
        self.assertEqual(choices("audio_vae", ["minimax_h3_video_vae.safetensors"])[1]["default"],
                         helpers["SELECT"])

    def test_upscaler_checkpoints_are_selected_independently(self):
        choose = helpers["file_choices"]
        two = "H3/minimax_h3_latent_upscaler_2d_bf16.safetensors"
        three = "H3/minimax_h3_latent_upscaler_3d_fp16.safetensors"
        self.assertEqual(choose("upscaler", [two, three])[1]["default"], three)
        self.assertEqual(choose("upscaler_2d", [three, two])[1]["default"], two)
        self.assertEqual(choose("upscaler_2d", [three])[1]["default"], helpers["SELECT"])
        self.assertEqual(choose("upscaler", [two])[1]["default"], helpers["SELECT"])

    def test_defaults_prefer_the_preset_then_the_first_matching_variant(self):
        choices = helpers["file_choices"]
        for key, variant in {
            "model": "MiniMax/H3_fp16.safetensors",
            "clip": "encoders/Qwen3VL_miniMAX-H3_bf16.safetensors",
            "audio_vae": "MiniMax/H3_audio_VAE_mt_fp32.safetensors",
            "video_vae": "MiniMax/H3/vae-video-bf16.safetensors",
            "upscaler": "minimax/h3_Latent_Upscaler_3d_fp16.safetensors",
            "refiner": "minimax/Refiner/open_h3_regenerate_2k_r256pp_fp16.safetensors",
        }.items():
            with self.subTest(key=key):
                files = ["MiniMax-Image/h3_image_vae.safetensors", "MiniMax/other.safetensors",
                         variant, "other/" + variant]
                self.assertEqual(choices(key, files)[1]["default"], variant)
                preset = "custom/" + helpers["PRESET"][key].upper()
                self.assertEqual(choices(key, [*files, preset])[1]["default"], preset)
        wrong = ["MiniMax/H3_audio_vae.safetensors", "MiniMax/H3_image_vae.safetensors"]
        self.assertEqual(choices("video_vae", wrong)[1]["default"], helpers["SELECT"])
        self.assertEqual(choices("refiner", ["MiniMax/H3_Turbo.safetensors"])[1]["default"], "None")

    def test_video_fallback_preserves_audio_and_pads_only_the_tail(self):
        frames = torch.rand(8, 67, 61, 4)
        waveform = torch.rand(1, 1, 16000)
        components = SimpleNamespace(images=frames, audio={"waveform": waveform, "sample_rate": 48000})
        seen = {}

        def encode_frames(rgb):
            seen["frames"] = rgb
            return torch.zeros(1, 24, 7, 4, 4)

        def encode_sound(stereo):
            seen["stereo"] = stereo
            return torch.zeros(1, 32, 2, 37)

        def resample(wave, sr, rate):
            self.assertEqual((sr, rate), (48000, 32000))
            self.assertTrue(torch.equal(wave[:, 0], wave[:, 1]))
            return wave[..., :10667]

        audio = SimpleNamespace(resample=resample)
        modules = {"comfy": SimpleNamespace(audio=audio), "comfy.audio": audio,
                   "comfy_extras.nodes_minimax_h3": SimpleNamespace(temporal_shape=lambda n: (22, 7, 37))}
        vae = SimpleNamespace(encode=encode_frames)
        sound_vae = SimpleNamespace(encode=encode_sound, audio_sample_rate=32000)
        with patch.dict(sys.modules, modules):
            result = helpers["encode_video"](components, vae, sound_vae, 1.0)
            self.assertEqual(result[-1], 8)
            self.assertEqual(result[-2][2], 22)
            self.assertTrue(torch.equal(result[2]["waveform"], waveform))
            self.assertEqual(seen["frames"].shape, (22, 64, 64, 3))
            self.assertTrue(torch.equal(seen["frames"][-1], seen["frames"][7]))
            self.assertEqual(seen["stereo"].shape, (1, 37 * 800, 2))
            self.assertEqual(seen["stereo"][:, 10667:].count_nonzero(), 0)
            components.audio = None
            self.assertIsNone(helpers["encode_video"](components, vae, sound_vae, 1.0)[2])
            self.assertEqual(seen["stereo"].count_nonzero(), 0)

    def test_native_size_and_audio_validation(self):
        size = helpers["target_size"]
        audio = torch.empty(1, 32, 2, 207)
        video = torch.empty(1, 24, 37, 24, 40)
        latent = {"samples": SimpleNamespace(tensors=[video, audio]),
                  "fbnodes": {"video": {"frame_count": 248, "fps": 48}}}
        self.assertEqual(size(latent, 1.0), (1312, 800, 124))
        self.assertEqual(size(latent, 0.9375), (1280, 768, 124))
        latent["samples"].tensors[1] = audio[..., :-1]
        for bad in (latent, None, {"samples": video}):
            with self.assertRaisesRegex(ValueError, "MiniMax"):
                size(bad, 1.0)

    def test_automatic_mode_prefers_saved_conditioning_over_reference_count(self):
        mode = helpers["active_conditioning"]
        pair = {"image_1": 1, "image_2": 2}
        for key in ("t2va", "i2va", "ref2va"):
            self.assertEqual(mode({"h3_conditioning": key}, pair), key)
        self.assertEqual(mode({"upscale": {"conditioning": "Ref to Video"}}, pair), "ref2va")
        self.assertEqual(mode({}, pair), "i2va")
        self.assertEqual(mode({}, {**pair, "image_3": 3}), "ref2va")
        self.assertEqual(mode({}, {"audio_1": "sound"}), "ref2va")
        self.assertEqual(mode({}, {}), "t2va")

    def test_media_override_and_order(self):
        collect = helpers["collect_media"]
        inputs = helpers["reference_inputs"]
        bundle = {"images": {"image_2": "last", "image_1": "first"}}
        self.assertEqual(list(inputs(collect(bundle, None))["ref_images"].values()), ["first", "last"])
        refs = [{"kind": "image", "data": "portrait"}, {"kind": "video", "data": "silent"},
                {"kind": "video", "data": "clip", "audio": "paired"}, {"kind": "audio", "data": "voice"}]
        self.assertEqual(inputs(collect(bundle, refs)), {
            "ref_images": {"ref_image_0": "portrait"},
            "ref_videos": {"ref_video_0": "silent", "ref_video_1": "clip"},
            "ref_video_audios": {"ref_video_audio_1": "paired"},
            "ref_audios": {"ref_audio_0": "voice"},
        })
        with self.assertRaisesRegex(ValueError, "Missing video"):
            inputs({"video_audio_2": "missing"})

    def test_loras_use_registered_files(self):
        stack = helpers["recipe_loras"]
        rows = [{"name": "a", "path": "H3/a.safetensors", "model_strength": 0.4},
                {"name": "missing", "active": False}, {"name": "b", "strength": -0.2}]
        files = ["H3/a.safetensors", "other/a.safetensors", "h3/b.safetensors"]
        self.assertEqual(stack(rows, files), [(files[0], 0.4), (files[2], -0.2)])
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            stack([{"name": "a"}], files)
        with self.assertRaises(ValueError):
            stack([{"name": "/tmp/not-registered.safetensors"}], files)

    def test_refmods_only_need_picker_when_active(self):
        mods = helpers["recipe_mods"]
        self.assertEqual(mods([{"active": False}, {"strength": 0}], {}), [])
        rows = [{"path": "sample", "kind": "video", "strength": 1.25},
                {"path": "sample", "kind": "audio", "member": 1, "strength": 0.3}]
        with self.assertRaisesRegex(ValueError, "H3RefModPicker"):
            mods(rows, {})
        visual, audio = SimpleNamespace(kind="video"), SimpleNamespace(kind="audio")
        loader = SimpleNamespace(recipe_files=lambda: {"sample": "registered"},
                                 recipe_members=lambda name: [visual, audio])
        self.assertEqual(mods(rows, {"H3RefModLoader": loader, "H3RefModApplySimple": object()}),
                         [(visual, 1.0), (visual, 0.25), (audio, 0.3)])
