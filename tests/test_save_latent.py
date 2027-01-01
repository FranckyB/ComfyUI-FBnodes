"""Save Latent+ packaging and recipe extraction without a running Comfy server."""

import ast
import io
import json
from pathlib import Path
import runpy
import tempfile
import unittest

import numpy as np
from PIL import Image
from safetensors.torch import save_file
import torch

from test_save_video import load_functions, media, references


ROOT = Path(__file__).resolve().parents[1]
recipe = runpy.run_path(str(ROOT / "py" / "latent_recipe.py"))


def helpers():
    namespace = load_functions()
    namespace["recipe_preview"] = recipe["recipe_preview"]
    namespace.update(torch=torch, Image=Image, io=io, np=np)
    for module, names in (("save_latent", {"_references", "_slot", "_thumbnail", "_video_preview"}),
                          ("path_browser", {"_latent_thumbnail", "_latent_info", "_latent_reference_preview"})):
        path = ROOT / "nodes" / (module + ".py")
        tree = ast.parse(path.read_text(encoding="utf-8"))
        tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
        exec(compile(tree, str(path), "exec"), namespace)
    return namespace


class SaveLatentTests(unittest.TestCase):
    def test_collect_and_unpack(self):
        collect = references["H3CollectReferences"].execute
        unpack = references["H3UnpackReferences"].execute
        self.assertEqual(unpack(collect()[0]), (None,) * 18)
        with self.assertRaisesRegex(ValueError, "ref_video_audio_1"):
            collect(ref_videos={"ref_video_0": "clip"}, ref_video_audios={"ref_video_audio_1": "orphan"})
        entries, = collect({"ref_image_8": "last", "ref_image_0": "first"},
                           {"ref_video_2": "clip"}, {"ref_video_audio_2": "track"}, {"ref_audio_1": "music"})
        self.assertEqual([e["data"] for e in entries], ["first", "last", "clip", "music"])
        self.assertEqual(unpack(entries), ("first",) + (None,) * 7 + ("last", None, None, "clip",
                                           None, None, "track", None, "music", None))

    def test_inspect_saved_recipe_and_reference_frames(self):
        ns = helpers()
        block = {"positive_prompt": "A waterfall", "negative_prompt": "fog",
                 "h3_conditioning": "ref2va", "loras": [{"name": "Slow", "model_strength": 0.6}]}
        data = {"models": {"model_a": block, "model_b": dict(block, loras=[{"name": "B", "active": False}])},
                "refmods": [{"path": "Voice", "kind": "audio", "strength": 0.5}], "workflow": "private"}
        frames = torch.ones(2, 32, 16, 3, dtype=torch.float16)
        frames[1].zero_()
        tensors = ns["_latent_to_file_tensors"]({"samples": torch.zeros(1, 24, 7, 24, 36)},
                   {"image_12": frames[:1], "image_2": frames[:1], "video_1": frames,
                    "audio_1": {"waveform": torch.zeros(1, 2, 50), "sample_rate": 24000}})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sample.latent"
            save_file(tensors, path, metadata={"manager_data": json.dumps(data)})
            info = ns["_latent_info"](path)
            self.assertEqual(info["references"], ["audio_1", "image_2", "image_12", "video_1"])
            self.assertEqual(info["details"]["minimax"]["frame_count"], 22)
            self.assertEqual([p["text"] for p in info["prompts"]], ["A waterfall", "fog"])
            self.assertEqual(info["loras"][0]["strength"], 0.6)
            self.assertFalse(info["loras"][1]["active"])
            self.assertEqual(info["refmods"][0]["kind"], "audio")
            self.assertNotIn("private", json.dumps(info))
            preview = ns["_latent_reference_preview"]
            image = Image.open(io.BytesIO(preview(path, "video_1")))
            self.assertEqual(image.size, (16, 32))
            self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))
            for name in ("audio_1", "image_1", "latent_tensor", "thumbnail", "video_audio_1"):
                self.assertIsNone(preview(path, name))
            path.with_suffix(".json").write_text(json.dumps(data), encoding="utf-8")
            save_file(tensors, path, metadata={"manager_data_sidecar": "json"})
            self.assertEqual(ns["_latent_info"](path), info)
            save_file(tensors, path)
            self.assertEqual(ns["_latent_info"](path)["prompts"], [])

    def test_round_trip_sparse_references_with_shared_audio_and_thumbnail(self):
        ns = helpers()
        frames = torch.rand(4, 12, 16, 3).transpose(1, 2)
        audio = {"waveform": torch.rand(1, 2, 100)[:, :, ::2], "sample_rate": 48000}
        refs = ns["_references"]({"ref_image_8": frames[:1]}, {"ref_video_2": frames},
                                 {"ref_video_audio_2": audio}, {"ref_audio_0": audio})
        tensors = ns["_latent_to_file_tensors"]({"samples": torch.zeros(1, 24, 7, 2, 3)}, refs)
        tensors["fbnodes.reference.thumbnail"] = ns["_thumbnail"](torch.rand(1, 512, 256, 3), None)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "clip.latent"
            save_file(tensors, path)
            cover = ns["_latent_thumbnail"](path)
            self.assertEqual(Image.open(io.BytesIO(cover)).size, (240, 480))
            latent, entries = ns["LoadLatentFile"]().load(path)
            torch.testing.assert_close(media["collect_media"]({}, entries), refs)
            outputs = references["H3UnpackReferences"].execute(entries)
            torch.testing.assert_close((outputs[8], outputs[11], outputs[14], outputs[15]),
                                       (frames[:1], frames, audio, audio))
            slots = "image_1,video_3,video_audio_3,audio_1,image_9,video_audio_1"
            result = ns["GetLatentComponentsPlus"]().get_components(latent, slots)
            self.assertEqual(result["result"][1:5], (48, 32, 22, 24.0))
            self.assertEqual(result["ui"]["embedded_images"], [1])
            self.assertCountEqual(result["ui"]["reference_names"][0], refs)
            torch.testing.assert_close(result["result"][7:], (None, frames, audio, audio, frames[:1], None))
            empty = ns["GetLatentComponentsPlus"]().get_components(None, slots)
            self.assertEqual(empty["result"][7:], (None,) * 6)
            save_file({"fbnodes.reference.thumbnail": torch.zeros(481, 1, 3, dtype=torch.uint8)}, path)
            self.assertIsNone(ns["_latent_thumbnail"](path))

    def test_limits_and_pairing(self):
        ns = helpers()
        self.assertIsNone(ns["_thumbnail"](None, None))
        for groups in (({"ref_image_9": 1}, {}, {}, {}), ({}, {"ref_video_3": 1}, {}, {}),
                       ({}, {"ref_video_1": 1}, {"ref_video_audio_0": 1}, {}), ({}, {}, {}, {"ref_audio_3": 1})):
            with self.assertRaises(ValueError):
                ns["_references"](*groups)

    def test_conditioning_follows_the_selected_positive_branch(self):
        def node(kind, **inputs):
            return {"class_type": kind, "inputs": inputs}

        graph = {
            "save": node("SaveLatentPlus", latent=["sampler", 0]),
            "sampler": node("SamplerCustomAdvanced", guider=["guider", 0]),
            "guider": node("BasicGuider", conditioning=["apply", 0]),
            "apply": node("H3RefModApplySimple", conditioning=["switch", 0]),
            "switch": node("SwitchAnyBool", condition=["flag", 0], on_true=["ref", 0], on_false=["img", 0]),
            "flag": node("PrimitiveBoolean", value=True),
            "ref": node("MiniMaxH3ReferenceToVideo"),
            "img": node("MiniMaxH3ImageToVideo", first_frame=["image", 0]),
        }

        def mode():
            settings = recipe["generation_settings"](graph, "save")
            return settings.get("h3_conditioning")

        self.assertEqual(mode(), "ref2va")
        graph["flag"]["inputs"]["value"] = False
        self.assertEqual(mode(), "i2va")
        graph["img"]["inputs"].clear()
        self.assertEqual(mode(), "t2va")
        graph["flag"] = node("IfAny", value=["image", 0])
        self.assertIsNone(mode())
        graph["sampler"] = node("KSampler", positive=["mods", 0], negative=["img", 0])
        graph["mods"] = node("H3RefModsToVideo")
        self.assertEqual(mode(), "ref2va")

    def test_settings_follow_only_the_sampler_of_the_saved_latent(self):
        def node(kind, **inputs):
            return {"class_type": kind, "inputs": inputs}

        graph = {
            "0": node("KSampler", seed=999, steps=12),
            "1": node("SaveLatentPlus", latent=["2", 1]),
            "2": node("SamplerCustomAdvanced", noise=["3", 0], sampler=["4", 0], sigmas=["5", 0],
                      guider=["6", 0], latent_image=["0", 0]),
            "3": node("RandomNoise", noise_seed=["8", 0]),
            "4": node("KSamplerSelect", sampler_name="er_sde"),
            "5": node("BasicScheduler", scheduler="simple", steps=8, denoise=0.6),
            "6": node("CFGGuider", model=["7", 0], cfg=2.0),
            "7": node("UNETLoader", unet_name="h3.safetensors"),
            "8": node("SeedPlus", seed=123),
        }
        settings = recipe["generation_settings"](graph, "1")
        self.assertEqual(settings, {"model": "h3.safetensors", "loader_type": "unet", "sampler": {
            "steps": 8, "scheduler": "simple", "cfg": 2.0, "denoise": 0.6, "seed": 123, "sampler_name": "er_sde"}})
        original = {"version": 2, "models": {"model_a": {"positive_prompt": "sky", "loras": ["a"]}},
                    "refmods": [{"name": "b"}]}
        data = recipe["enrich_recipe"](original, settings, {"width": 640, "height": 480, "frame_count": 90})
        model = data["models"]["model_a"]
        self.assertEqual(model["resolution"], {"width": 640, "height": 480, "length": 90})
        self.assertEqual(model["sampler"], settings["sampler"])
        self.assertEqual(model["positive_prompt"], "sky")
        self.assertEqual(model["loras"], ["a"])
        self.assertEqual(data["refmods"], [{"name": "b"}])
        self.assertEqual(recipe["generation_settings"](graph, "missing"), {})
        self.assertIsNone(recipe["enrich_recipe"](None, {}, None))
