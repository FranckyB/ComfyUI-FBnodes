"""CPU merge, export and in-memory application regression tests."""

import importlib.util
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from safetensors import safe_open
from safetensors.torch import load_file, save_file
import torch


ROOT = Path(__file__).resolve().parents[1]


def load_module(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def load_subjects():
    package = "_fbmerge_tests"
    modules = {name: types.ModuleType(name) for name in (
        package, package + ".py", package + ".nodes", package + ".py.lora_utils",
        package + ".py.h3_adaln", "comfy", "comfy.sd", "comfy.lora", "comfy.utils",
        "comfy.lora_convert", "folder_paths",
    )}
    for name in (package, package + ".py", package + ".nodes", "comfy"):
        modules[name].__path__ = []
    for name in ("sd", "lora", "utils", "lora_convert"):
        setattr(modules["comfy"], name, modules["comfy." + name])
    modules["comfy.utils"].load_torch_file = lambda path, safe_load: load_file(path)
    modules["comfy.lora_convert"].convert_lora = lambda tensors: tensors
    modules["folder_paths"].get_full_path = lambda kind, path: None
    modules[package + ".py.lora_utils"].resolve_lora_path = lambda path: (None, False)
    modules[package + ".py.h3_adaln"].fix_model = lambda model, mode: (model, {"status": "none"})
    modules[package + ".py.h3_adaln"].format_report = str
    with patch.dict(sys.modules, modules):
        math_module = load_module(package + ".py.lora_merge", "py/lora_merge.py")
        node_module = load_module(package + ".nodes.merge_lora", "nodes/merge_lora.py")
        apply_module = load_module(package + ".nodes.apply_lora", "nodes/apply_lora.py")
    return math_module, node_module, apply_module


merge_math, merge_node, apply_node = load_subjects()


def lora(rank=2, alpha=None, module="layer", conv=False, seed=1):
    generator = torch.Generator().manual_seed(seed)
    up_shape = (3, rank, 1, 1) if conv else (3, rank)
    down_shape = (rank, 4, 3, 3) if conv else (rank, 4)
    tensors = {
        module + ".lora_up.weight": torch.randn(up_shape, generator=generator),
        module + ".lora_down.weight": torch.randn(down_shape, generator=generator),
    }
    if alpha is not None:
        tensors[module + ".alpha"] = torch.tensor(float(alpha))
    return tensors


def delta(tensors, module="layer"):
    up = tensors[module + ".lora_up.weight"]
    down = tensors[module + ".lora_down.weight"]
    alpha = tensors.get(module + ".alpha", down.shape[0])
    return up.flatten(1) @ down.flatten(1) * (alpha / down.shape[0])


class MergeMathTests(unittest.TestCase):
    def test_exact_average_and_signed_different_ranks_alphas(self):
        for weight in (0.5, -0.5):
            a, b = lora(2, 1), lora(4, 8, seed=2)
            originals = {key: tensor.clone() for key, tensor in a.items()}
            result = merge_math.merge_lora_tensors([("a", a, 0.5), ("b", b, weight)])
            torch.testing.assert_close(delta(result), delta(a) * 0.5 + delta(b) * weight)
            self.assertEqual(result["layer.lora_down.weight"].shape[0], 6)
            self.assertEqual(result["layer.alpha"].item(), 6)
            for key in a:
                torch.testing.assert_close(a[key], originals[key])
            reverse = merge_math.merge_lora_tensors([("b", b, weight), ("a", a, 0.5)])
            torch.testing.assert_close(delta(result), delta(reverse))

    def test_convolution_and_missing_modules(self):
        a, b = lora(2, conv=True), lora(3, conv=True, seed=2)
        b.update(lora(1, module="extra", seed=3))
        result = merge_math.merge_lora_tensors([("a", a, 0.5), ("b", b, 0.5)])
        torch.testing.assert_close(delta(result), 0.5 * (delta(a) + delta(b)))
        torch.testing.assert_close(delta(result, "extra"), delta(b, "extra") * 0.5)

    def test_standard_naming_forms(self):
        tensors = lora()
        for up, down in merge_math.FACTOR_SUFFIXES:
            renamed = {"layer" + up: tensors["layer.lora_up.weight"],
                       "layer" + down: tensors["layer.lora_down.weight"]}
            result = merge_math.merge_lora_tensors([("alias", renamed, 1)])
            torch.testing.assert_close(delta(result), delta(tensors))

    def test_zero_skips_invalid_payload_and_all_zero_is_error(self):
        result = merge_math.merge_lora_tensors([("skip", {}, 0), ("a", lora(), 1)])
        torch.testing.assert_close(delta(result), delta(lora()))
        with self.assertRaisesRegex(ValueError, "No active"):
            merge_math.merge_lora_tensors([("skip", {}, 0)])

    def test_unsupported_and_invalid_inputs_are_explicit(self):
        for key in ("layer.dora_scale", "layer.hada_w1_a", "layer.lokr_w1",
                    "layer.lora_mid.weight", "layer.reshape_weight", "layer.diff"):
            tensors = lora()
            tensors[key] = torch.ones(1)
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "unsupported"):
                merge_math.merge_lora_tensors([("bad.safetensors", tensors, 1)])
        tensors = lora()
        del tensors["layer.lora_down.weight"]
        with self.assertRaisesRegex(ValueError, "missing paired"):
            merge_math.merge_lora_tensors([("bad", tensors, 1)])
        for weight in (1.1, -1.1, math.nan):
            with self.assertRaisesRegex(ValueError, "weight"):
                merge_math.merge_lora_tensors([("a", lora(), weight)])
        tensors = lora()
        tensors["layer.lora_up.weight"][0, 0] = math.inf
        with self.assertRaisesRegex(ValueError, "nonfinite"):
            merge_math.merge_lora_tensors([("bad", tensors, 1)])
        tensors = lora()
        tensors["layer.lora_up.weight"] = torch.ones(7, 2)
        with self.assertRaisesRegex(ValueError, "non-rank"):
            merge_math.merge_lora_tensors([("a", lora(), 0.5), ("b", tensors, 0.5)])


class MergeNodeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.a, self.b = self.folder / "a.safetensors", self.folder / "b.safetensors"
        save_file(lora(2, 1), self.a)
        save_file(lora(3, 6, seed=2), self.b)
        self.paths = f"{self.a}\n{self.b}"
        self.node = merge_node.MergeLoraPlus()

    def test_standalone_first_run_and_save_disabled_no_files(self):
        result = self.node.merge(self.paths)
        self.assertTrue(self.node.OUTPUT_NODE)
        self.assertEqual(self.node.RETURN_TYPES, ("LORA",))
        self.assertEqual(result["ui"]["merge_weights"], [0.5, 0.5])
        self.assertEqual(len(list(self.folder.iterdir())), 2)
        self.assertIsInstance(result["result"][0], merge_math.MergedLora)
        torch.testing.assert_close(delta(result["result"][0].tensors),
                                   (delta(load_file(self.a)) + delta(load_file(self.b))) / 2)

    def test_api_edits_zero_and_invalid_json(self):
        result = self.node.merge(self.paths, json.dumps({str(self.a): -1, str(self.b): 0}))
        torch.testing.assert_close(delta(result["result"][0].tensors), -delta(load_file(self.a)))
        result = self.node.merge(f"{self.a}\nmissing-file", '{"missing-file":0}')
        self.assertEqual(result["ui"]["merge_weights"], [0.5, 0])
        for state in ("[]", "{", '{"a": 2}', '{"a": true}'):
            with self.subTest(state=state), self.assertRaises(ValueError):
                self.node.merge(self.paths, state)
        with self.assertRaises(FileNotFoundError):
            self.node.merge("missing-file")

    def test_cache_tracks_files_and_save_enabled_is_always_changed(self):
        before = self.node.IS_CHANGED(self.paths, "{}", False)
        stat = self.a.stat()
        os.utime(self.a, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1000000))
        self.assertNotEqual(before, self.node.IS_CHANGED(self.paths, "{}", False))
        self.assertTrue(math.isnan(self.node.IS_CHANGED(self.paths, "{}", True)))
        self.assertTrue(math.isnan(self.node.IS_CHANGED(None, "{}", False)))
        self.assertTrue(math.isnan(self.node.IS_CHANGED(self.paths, None, False)))

    def test_input_schema_is_fixed_and_defaults_are_non_saving(self):
        required = self.node.INPUT_TYPES()["required"]
        self.assertEqual(list(required), ["loras", "weights_state", "save", "save_directory",
                                         "save_filename", "allow_overwrite", "save_precision"])
        self.assertTrue(required["loras"][1]["forceInput"])
        self.assertFalse(required["save"][1]["default"])
        self.assertFalse(required["allow_overwrite"][1]["default"])
        self.assertEqual(required["save_precision"][1]["default"], "fp16")
        self.assertEqual(required["save_precision"][0], ["bf16", "fp16", "float32"])

    def test_default_export_is_fp16_but_in_memory_stays_float32(self):
        result = self.node.merge(self.paths, save=True, save_directory=str(self.folder), save_filename="default")
        self.assertEqual(load_file(self.folder / "default.safetensors")["layer.lora_up.weight"].dtype, torch.float16)
        self.assertEqual(result["result"][0].tensors["layer.lora_up.weight"].dtype, torch.float32)

    def test_save_roundtrip_precision_metadata_overwrite_and_source_protection(self):
        out = self.folder / "new"
        for precision, dtype in (("float32", torch.float32), ("fp16", torch.float16), ("bf16", torch.bfloat16)):
            result = self.node.merge(self.paths, save=True, save_directory=str(out),
                                     save_filename=precision, save_precision=precision)
            path = out / (precision + ".safetensors")
            self.assertEqual(result["ui"]["saved_path"], [str(path)])
            self.assertEqual(load_file(path)["layer.lora_up.weight"].dtype, dtype)
            self.assertEqual(result["result"][0].tensors["layer.lora_up.weight"].dtype, torch.float32)
            with safe_open(path, framework="pt") as file:
                self.assertIn("weighted_rank_concatenation", file.metadata()["fbnodes_merge_method"])
            with self.assertRaises(FileExistsError):
                self.node.merge(self.paths, save=True, save_directory=str(out), save_filename=precision)
            self.node.merge(self.paths, save=True, save_directory=str(out), save_filename=precision, allow_overwrite=True)
        with self.assertRaisesRegex(ValueError, "source"):
            self.node.merge(self.paths, save=True, save_directory=str(self.folder),
                            save_filename=self.a.name, allow_overwrite=True)
        self.assertEqual(list(out.glob(".fbnodes-merge-*")), [])

    def test_invalid_destinations_and_failed_write_cleanup(self):
        for name in ("../evil", "", "..", "a/b", "a\\b", "a:bad"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.node.merge(self.paths, save=True, save_directory=str(self.folder), save_filename=name)
        with patch.object(merge_node, "save_file", side_effect=OSError("disk failure")):
            with self.assertRaisesRegex(OSError, "disk failure"):
                self.node.merge(self.paths, save=True, save_directory=str(self.folder), save_filename="failed")
        self.assertFalse((self.folder / "failed.safetensors").exists())
        self.assertEqual(list(self.folder.glob(".fbnodes-merge-*")), [])
        with patch.object(merge_node.os, "link", side_effect=FileExistsError("race")):
            with self.assertRaises(FileExistsError):
                self.node.merge(self.paths, save=True, save_directory=str(self.folder), save_filename="race")
        self.assertEqual(list(self.folder.glob(".fbnodes-merge-*")), [])

    def test_excluded_sources_and_hardlinks_cannot_be_overwritten(self):
        edits = json.dumps({str(self.b): 0})
        with self.assertRaisesRegex(ValueError, "source"):
            self.node.merge(self.paths, edits, save=True, save_directory=str(self.folder),
                            save_filename=self.b.name, allow_overwrite=True)
        alias = self.folder / "alias.safetensors"
        os.link(self.a, alias)
        with self.assertRaisesRegex(ValueError, "source"):
            self.node.merge(self.paths, save=True, save_directory=str(self.folder),
                            save_filename=alias.name, allow_overwrite=True)

    def test_registered_relative_sources_and_fuzzy_names_not_guessed(self):
        with patch.object(merge_node.folder_paths, "get_full_path", side_effect=lambda kind, path: str(self.a) if path == "sub/a.safetensors" else None):
            result = self.node.merge("sub/a.safetensors")
            torch.testing.assert_close(delta(result["result"][0].tensors), delta(load_file(self.a)))
            with self.assertRaises(FileNotFoundError):
                self.node.merge("a-partial-name")


class ApplyMergedTests(unittest.TestCase):
    def test_apply_global_strength_h3_and_zero(self):
        payload = merge_math.MergedLora(lora())
        node = apply_node.ApplyLoraPlus()
        model, output, fixed = object(), object(), object()
        with patch.object(apply_node.comfy.sd, "load_lora_for_models", create=True, return_value=(output, None)) as load:
            self.assertEqual(node.apply_stack(model, payload, 0), (model,))
            load.assert_not_called()
            with patch.object(node, "_fix_h3_adaln", return_value=fixed):
                self.assertEqual(node.apply_stack(model, payload, -0.5, True), (fixed,))
            load.assert_called_once_with(model, None, payload.tensors, -0.5, 0)

    def test_legacy_input_coercion_unchanged(self):
        coerce = apply_node.ApplyLoraPlus._coerce_lora_stack
        self.assertEqual(coerce("a\nb"), [("a", 1), ("b", 1)])
        self.assertEqual(coerce([("a", 0.5)]), [("a", 0.5)])
        self.assertEqual(coerce({"a": [("a", 0.5)], "b": [("b", -1)]}), [("a", 0.5), ("b", -1)])

    def test_ltx_selects_audio_video_other_strengths(self):
        class Model:
            model = object()
            def clone(self):
                return Model()
            def add_patches(self, patches, strength):
                self.patches, self.strength = patches, strength
        adapters = {key: types.SimpleNamespace(weights=(torch.ones(3, 2), torch.ones(2, 4), 2, None, None, None))
                    for key in ("audio_attn.weight", "attn.weight", "other.weight")}
        payload = merge_math.MergedLora(lora())
        with patch.object(apply_node.comfy.lora, "model_lora_keys_unet", create=True, return_value={}), \
             patch.object(apply_node.comfy.lora, "load_lora", create=True, return_value=adapters):
            output, = apply_node.ApplyLTXLoraPlus().apply_stack_ltx(Model(), payload, 0.5, -1, 0)
        self.assertEqual(output.strength, 1)
        self.assertEqual(output.patches["audio_attn.weight"].weights[2], -2)
        self.assertEqual(output.patches["attn.weight"].weights[2], 1)
        self.assertNotIn("other.weight", output.patches)


if __name__ == "__main__":
    unittest.main()
