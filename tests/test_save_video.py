"""Save Video+ Auto: saving through ComfyUI's own encoder."""

import ast
import json
import math
import os
from pathlib import Path
import re
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[1] / "nodes" / "save_video.py"


# Exercise the real reference conversion without loading the ComfyUI server.
io_stub = SimpleNamespace(ComfyNode=object, Image=object, Audio=object, NodeOutput=lambda *args: args)
with patch.dict("sys.modules", {"comfy_api.latest": SimpleNamespace(io=io_stub)}):
    references = runpy.run_path(str(SOURCE.with_name("h3_references.py")))
media = runpy.run_path(str(SOURCE.parents[1] / "py" / "minimax_upscale.py"))


class FakeComponents:
    pass


def load_functions():
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    module = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ("_load_latent_bundle", "_linked_references", "_video_details", "_latent_video_details", "_is_reference", "_reference_results", "_reference_tensors", "_read_latent_file", "_flatten_latent_tensors", "_is_comfy_nested_tensor", "_latent_to_file_tensors", "_latent_from_file_tensors", "_native_target", "_native_metadata", "_temp_preview_path", "_latent_recipe", "_sidecar_recipe", "_video_recipe", "_recipe_from_tags", "_metadata_object", "_recipe_json", "_log")], type_ignores=[])
    module.body[:0] = [node for node in tree.body if isinstance(node, ast.Assign)
                       and getattr(node.targets[0], "id", "") in ("SCHEMA_REFERENCES", "REFERENCE_PREFIX")]
    module.body.extend(node for node in tree.body if isinstance(node, ast.ClassDef)
                       and node.name in ("ReferenceOutputTypes", "LoadLatentFile", "GetLatentComponentsPlus"))
    namespace = {"math": math, "json": json, "os": os, "re": re, "InputImpl": SimpleNamespace(VideoFromComponents=FakeComponents)}
    namespace.update(reference_entries=references["reference_entries"], reference_inputs=media["reference_inputs"])
    exec(compile(module, str(SOURCE), "exec"), namespace)
    return namespace


class NativeSaveTests(unittest.TestCase):
    functions = load_functions()

    def test_unencoded_video_gets_crf_16(self):
        self.assertEqual(self.functions["_native_target"](FakeComponents()), ("mp4", 16))

    def test_json_text_is_not_encoded_twice(self):
        metadata = self.functions["_native_metadata"]({"workflow": json.dumps({"nodes": []}), "prompt": {"1": {}}, "note": "plain"})
        self.assertEqual(metadata, {"workflow": {"nodes": []}, "prompt": {"1": {}}, "note": "plain"})


class RecipeTests(unittest.TestCase):
    def test_embedded_separate_and_legacy_recipes(self):
        from safetensors.torch import save_file
        import torch
        functions = load_functions()
        recipe = {"version": 2, "models": {"model_a": {"positive_prompt": "été", "loras": [{"name": "a"}]}},
                  "refmods": [{"path": "duet", "member": 0, "strength": 1.25}]}
        encoded = functions["_recipe_json"]({**recipe, "MODEL": object()})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "video.latent"
            tensors = {"latent_tensor": torch.ones(1)}
            save_file(tensors, path, metadata={"manager_data": encoded})
            self.assertEqual(functions["_latent_recipe"](path), recipe)
            self.assertEqual(functions["_video_recipe"](path.with_suffix(".mp4")), recipe)
            save_file(tensors, path, metadata={"manager_data_sidecar": "json"})
            self.assertIsNone(functions["_latent_recipe"](path))
            path.with_suffix(".json").write_text(encoded, encoding="utf-8")
            self.assertEqual(functions["_latent_recipe"](path), recipe)
            self.assertEqual(functions["_video_recipe"](path.with_suffix(".mp4")), recipe)
            save_file(tensors, path)
            self.assertIsNone(functions["_latent_recipe"](path))

    def test_direct_recipe_and_workflow_fallback(self):
        from unittest.mock import patch
        read = load_functions()["_recipe_from_tags"]
        recipe = {"version": 2, "models": {"model_a": {"positive_prompt": "exact"}}}
        self.assertEqual(read({"MANAGER_DATA": json.dumps(recipe)}), recipe)
        self.assertIsNone(read({"comment": "plain text"}))
        workflow = {"nodes": [{"id": 1}]}
        prompt = {"1": {"class_type": "CLIPTextEncode"}}
        tags = {"manager_data": "broken", "comment": json.dumps({"workflow": json.dumps(workflow), "prompt": prompt})}
        registry = {}
        with patch.dict("sys.modules", nodes=SimpleNamespace(NODE_CLASS_MAPPINGS=registry)):
            self.assertIsNone(read(tags))
            registry["RecipeExtractor"] = SimpleNamespace(recipe_from_metadata=lambda p, w: (p, w))
            self.assertEqual(read(tags), (prompt, workflow))

    def test_in_memory_video_metadata_and_file_priority(self):
        read = load_functions()["_video_recipe"]
        embedded = {"models": {"model_a": {"positive_prompt": "from video"}}}
        tags = {"manager_data": json.dumps(embedded)}
        self.assertEqual(read(None, tags), embedded)
        self.assertIsNone(read(None, {}))
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "source.mp4"
            override = {"models": {"model_a": {"positive_prompt": "sidecar"}}}
            video.with_suffix(".json").write_text(json.dumps(override), encoding="utf-8")
            self.assertEqual(read(video, tags), override)

    def test_corrupt_sidecars_fall_through_to_the_next_source(self):
        from unittest.mock import MagicMock
        functions = load_functions()
        functions["av"] = MagicMock()
        embedded = {"version": 2, "models": {"model_a": {"positive_prompt": "embedded"}}}
        sidecar = {"version": 2, "models": {"model_a": {"positive_prompt": "edited"}}}
        functions["av"].open.return_value.__enter__.return_value.metadata = {"manager_data": json.dumps(embedded)}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "video.mp4"
            path.touch()
            path.with_suffix(".latent").write_bytes(b"bad header")
            path.with_suffix(".json").write_text(json.dumps(sidecar))
            self.assertEqual(functions["_video_recipe"](path), sidecar)
            functions["av"].open.assert_not_called()
            path.with_suffix(".json").write_text("broken")
            self.assertEqual(functions["_video_recipe"](path), embedded)

    def test_video_recipe_without_latent(self):
        lookup = load_functions()["_video_recipe"]
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "clip.01.mp4"
            self.assertIsNone(lookup(video))
            self.assertIsNone(lookup(""))
            for data in ["broken", '{"nodes": []}', '[]']:
                video.with_suffix(".json").write_text(data)
                self.assertIsNone(lookup(video))
            recipe = {"version": 2, "models": {"model_a": {"positive_prompt": "hello"}}}
            video.with_suffix(".json").write_text(json.dumps(recipe))
            self.assertEqual(lookup(video), recipe)


class TempPreviewTests(unittest.TestCase):
    def test_missing_temp_directory_is_created_and_existing_files_are_kept(self):
        with tempfile.TemporaryDirectory() as root:
            temp_dir = Path(root) / "missing" / "temp"
            functions = load_functions()
            functions["folder_paths"] = SimpleNamespace(get_temp_directory=lambda: str(temp_dir))
            for name in ("clip.mp4", "clip_00001.mp4", "clip_00002.mp4"):
                path = Path(functions["_temp_preview_path"]("folder/clip"))
                self.assertEqual(path, temp_dir / name)
                path.write_bytes(b"mock video")
            self.assertEqual(len(list(temp_dir.iterdir())), 3)



class LatentLayoutTests(unittest.TestCase):
    def test_load_latent_none_and_filename_selection(self):
        ns = load_functions()
        loader = ns["LoadLatentFile"]()
        schema = loader.INPUT_TYPES()
        self.assertTrue(loader.OUTPUT_NODE)
        self.assertTrue(schema["optional"]["filename"][1]["forceInput"])
        self.assertFalse(schema["optional"]["use_filename"][1]["default"])
        for name in ("(none)", ""):
            self.assertTrue(loader.VALIDATE_INPUTS(name))
            self.assertEqual(loader.load(name), (None, []))
            self.assertEqual(loader.IS_CHANGED(name), "")
        def loaded(path):
            return {"path": path, "fbnodes": {"images": {}}}
        ns["_load_latent_bundle"] = loaded
        self.assertEqual(loader.load("a.latent", "take.02.mp4", False), (loaded("a.latent"), []))
        self.assertEqual(loader.load("a.latent", "", True), (loaded("a.latent"), []))
        self.assertEqual(loader.load("a.latent", "take.02.mp4", True)["result"], (loaded("take.02.latent"), []))
        self.assertEqual(loader.load("(none)", "b.latent", True)["result"], (loaded("b.latent"), []))


    def test_video_details_and_older_minimax_latents(self):
        import torch
        from safetensors.torch import save_file
        functions = load_functions()
        functions["torch"] = torch
        read = functions["_read_latent_file"]
        samples = torch.zeros(1, 24, 37, 24, 42)
        native = {"width": 672, "height": 384, "frame_count": 124, "fps": 24, "duration": 124 / 24}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "video.latent"
            payload = {"latent_tensor": samples, "latent_format_version_0": torch.tensor([])}
            save_file(payload, path)
            self.assertEqual(read(path)[3], {"minimax": native})
            clip = functions["_video_details"](1344, 768, 248, 47.952)
            save_file(payload, path, metadata={"fbnodes.video_info": json.dumps(clip)})
            self.assertEqual(read(path)[3], {"video": clip, "minimax": native})
            loader = functions["LoadLatentFile"]()
            components = functions["GetLatentComponentsPlus"]()
            latent, refs = loader.load(path)
            self.assertEqual(refs, [])
            self.assertEqual(components.get_components(latent)["result"][1:7], (672, 384, 124, 24.0, 124 / 24, None))
            scaled = {**latent, "samples": torch.zeros(1, 24, 37, 48, 84)}
            self.assertEqual(components.get_components(scaled)["result"][1:4], (1344, 768, 124))
            save_file({"latent_tensor": torch.ones(1)}, path, metadata={"fbnodes.video_info": json.dumps(clip)})
            self.assertEqual(components.get_components(loader.load(path)[0])["result"][1:5], (1344, 768, 248, 47.952))
            save_file(payload, path, metadata={"fbnodes.video_info": json.dumps(native)})
            self.assertEqual(read(path)[3], {"video": native})
            save_file({"latent_tensor": torch.ones(1)}, path, metadata={"fbnodes.video_info": "bad"})
            self.assertEqual(read(path)[3], {})
            self.assertEqual(components.get_components(loader.load(path)[0])["result"][1:7], (None,) * 6)

    def test_missing_latent_returns_zero_video_values_and_empty_references(self):
        components = load_functions()["GetLatentComponentsPlus"]()
        prompt = {"2": {"inputs": {"reference": ["1", 23]}}}
        for kwargs in ({"image_slots": ",".join(f"image_{i}" for i in range(1, 18))},
                       {"prompt": prompt, "unique_id": "1"}):
            with self.subTest(kwargs=kwargs):
                output = components.get_components(None, **kwargs)
                self.assertEqual(output["result"], (None, 0, 0, 0, 0.0, 0.0, None) + (None,) * 17)
                self.assertEqual(output["ui"], {
                    "embedded_images": [0], "reference_names": [[]], "video_details": [{}],
                })

    def test_preconnected_optional_images_keep_number_and_return_none(self):
        import torch
        functions = load_functions()
        functions["torch"] = torch
        components = functions["GetLatentComponentsPlus"]()
        self.assertEqual(components.RETURN_NAMES[7], "image_1")
        slots = ",".join(f"image_{i}" for i in range(1, 15))
        image = torch.rand(1, 3, 4, 3)
        latent = {"samples": torch.zeros(1), "fbnodes": {"images": {"image_2": image}}}
        result = components.get_components(latent, slots)["result"]
        self.assertIsNone(result[7])
        self.assertIs(result[8], image)
        self.assertIsNone(result[19])
        empty = components.get_components({"samples": torch.zeros(1)}, slots)
        self.assertEqual(empty["result"][7:], (None,) * 14)

    def test_sparse_reference_images_keep_precision_and_slot(self):
        import torch
        from safetensors.torch import save_file

        functions = load_functions()
        functions["torch"] = torch
        pack = functions["_latent_to_file_tensors"]
        read = functions["_read_latent_file"]
        samples = {"samples": torch.ones(1)}
        image = torch.rand(1, 7, 11, 3).transpose(1, 2)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "refs.latent"
            save_file(pack(samples, {"image_2": image, "image_27": image}), path)
            latent, entries = functions["LoadLatentFile"]().load(path)
            self.assertEqual([e["name"] for e in entries], ["ref_image_1", "ref_image_26"])
            self.assertFalse(any(key.startswith("fbnodes") for key in pack(latent)))
            result = functions["GetLatentComponentsPlus"]().get_components(latent, "image_2,image_27")
            self.assertEqual(result["ui"]["reference_names"], [["image_2", "image_27"]])
            self.assertTrue(torch.equal(result["result"][8], image))
            restored, refs, _, _ = read(path)
            torch.testing.assert_close(restored, samples)
            self.assertEqual(set(refs), {"image_2", "image_27"})
            refs = functions["_reference_results"](refs, {"image_27"})
            self.assertEqual([i for i, ref in enumerate(refs) if ref is not None], [1, 26])
            self.assertTrue(torch.equal(refs[1], image))
            restored, refs, _, _ = read(path, False, {"image_27"})
            self.assertIsNone(restored)
            self.assertEqual(set(refs), {"image_27"})
            self.assertTrue(torch.equal(refs["image_27"], image))
            save_file(pack(samples), path.with_name("plain.latent"))
            self.assertEqual(read(path.with_name("plain.latent"))[1], {})
        with self.assertRaisesRegex(ValueError, "image_1 needs one"):
            pack(samples, {"image_1": image.expand(2, -1, -1, -1)})

    def test_nested_video_audio_and_strided_masks(self):
        import sys
        from unittest.mock import patch
        import torch
        from safetensors.torch import load, save

        functions = load_functions()
        functions["torch"] = torch
        with patch.object(sys, "path", [*sys.path, str(SOURCE.parents[3])]):
            from comfy.nested_tensor import NestedTensor

            video = torch.arange(96.).reshape(1, 24, 1, 2, 2).transpose(-1, -2)
            audio = torch.zeros(1, 32, 2, 4)
            mask = torch.tensor([0., 1.]).expand(1, 1, 1, 2, 2)
            latent = {"samples": NestedTensor([video, audio]),
                      "noise_mask": NestedTensor([mask, torch.ones(1, 1, 1, 8)[..., ::2]])}
            packed = functions["_latent_to_file_tensors"](latent)
            restored = functions["_latent_from_file_tensors"](load(save(packed)))
            self.assertNotIn("samples.0", packed)
            self.assertFalse(mask.is_contiguous())
            self.assertEqual(set(restored), set(latent))
            for key in latent:
                self.assertIsInstance(restored[key], NestedTensor)
                torch.testing.assert_close(restored[key].tensors, latent[key].tensors)

    def test_flat_latent_with_shared_auxiliary_views(self):
        import torch
        from safetensors.torch import load, save

        functions = load_functions()
        functions["torch"] = torch
        samples = torch.arange(16.)
        latent = {"samples": samples, "noise_mask": samples[:4], "audio": samples[2:8]}
        packed = functions["_latent_to_file_tensors"](latent)
        torch.testing.assert_close(functions["_latent_from_file_tensors"](load(save(packed))), latent)


if __name__ == "__main__":
    unittest.main()
