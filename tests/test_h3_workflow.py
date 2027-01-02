"""Exercise batch workflow metadata without loading diffusion models or starting ComfyUI."""

import ast
import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
import uuid

import av
from safetensors import safe_open
from safetensors.torch import save_file
import torch


ROOT = Path(__file__).resolve().parents[1]


def batch_functions(output):
    context = {
        **runpy.run_path(str(ROOT / "py/h3_batch.py")),
        **runpy.run_path(str(ROOT / "py/h3_stitch.py")),
        "av": av, "json": json, "safe_open": safe_open, "uuid": uuid, "tempfile": tempfile,
        "UpscalerValidation": object, "args": SimpleNamespace(disable_metadata=False),
        "folder_paths": SimpleNamespace(get_output_directory=lambda: str(output)),
        "PromptServer": SimpleNamespace(instance=Mock()),
        "mm": SimpleNamespace(throw_exception_if_processing_interrupted=lambda: None),
    }
    for file, names in (("save_video.py", {"_metadata_object"}),
                        ("h3_batch.py", {"_draft_workflow", "_stitch", "MiniMaxH3BatchUpscalerPlus"})):
        path = ROOT / "nodes" / file
        tree = ast.parse(path.read_text())
        tree.body = [node for node in tree.body if getattr(node, "name", None) in names]
        exec(compile(tree, str(path), "exec"), context)
    return context


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.batch = batch_functions(self.root)
        self.batch["project_dir"](self.root, "Cut").mkdir(parents=True)
        self.node = self.batch["MiniMaxH3BatchUpscalerPlus"]()
        self.paths = [self.root / f"{n}.latent" for n in range(3)]
        for i, path in enumerate(self.paths):
            save_file({"samples": torch.ones(1)}, path, metadata={
                "workflow": json.dumps({"nodes": [{"id": i}]}),
                "prompt": json.dumps({"1": {"class_type": f"Original{i}"}}),
                "private": "unrelated",
            })
        self.batch["approvals"] = lambda root, draft: {1: draft.with_suffix(".pass1"), 2: None}
        self.settings = {f"{key}_{stage}": 1 for stage in (1, 2) for key in ("megapixels", "steps", "denoise")}
        self.entries = json.dumps([{"file": str(self.paths[i]), "enabled": i != 0} for i in (0, 2, 1)])

    def test_pass_two_uses_original_draft_and_respects_opt_out(self):
        self.batch.update(_latent_recipe=lambda path: {"prompt": "text"}, recipe_prompt=lambda data: data["prompt"],
                          _render_take=Mock())
        for opts in ({}, {"attach_workflow": True}):
            self.node.run("Cut", "Pass 2", False, 0, self.entries, "Off", 0.12, **self.settings, **opts)
            calls = self.batch["_render_take"].call_args_list[-2:]
            for call, i in zip(calls, (2, 1)):
                self.assertEqual(call.args[2], self.paths[i].with_suffix(".pass1"))
                tags = call.args[-1]
                if opts:
                    self.assertEqual(tags["workflow"]["nodes"], [{"id": i}])
                    self.assertEqual(tags["prompt"]["1"]["class_type"], f"Original{i}")
                    self.assertNotIn("private", tags)
                else:
                    self.assertEqual(tags, {})

    def test_stitch_uses_first_enabled_draft_even_for_existing_takes(self):
        def decode(*args, write_frames):
            write_frames(torch.zeros(4, 64, 64, 3), 48000, 2)
            return {"sample_rate": 48000, "waveform": torch.zeros(1, 2, 8000)}

        self.batch["stitch_latents"] = decode
        for enabled, disabled in ((True, False), (False, False), (True, True)):
            self.batch["args"].disable_metadata = disabled
            result = self.node.run("Cut", "Stitch only", False, 0, self.entries, "Pass 1", 0.12,
                                   attach_workflow=enabled, video_vae="v", audio_vae="a", **self.settings)
            data = result["ui"]["h3_batch"][0]
            with av.open(data["movie"]) as movie:
                if enabled and not disabled:
                    self.assertEqual(json.loads(movie.metadata["workflow"]), {"nodes": [{"id": 2}]})
                    self.assertEqual(json.loads(movie.metadata["prompt"])["1"]["class_type"], "Original2")
                    # A latent with no graph can fall back to its same-stem video.
                    fallback = Path(data["movie"]).with_suffix(".latent")
                    save_file({"samples": torch.ones(1)}, fallback, metadata={"workflow": "broken"})
                    self.assertEqual(self.batch["_draft_workflow"](fallback)["workflow"]["nodes"], [{"id": 2}])
                else:
                    self.assertNotIn("workflow", movie.metadata)
                    self.assertNotIn("prompt", movie.metadata)
            self.assertEqual("warning" in data, disabled)
