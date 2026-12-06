"""Merge LoRA List+ entries in memory, with optional safetensors export."""

import json
import math
import os
from pathlib import Path
import tempfile

import comfy.lora_convert
import comfy.utils
import folder_paths
import torch
from safetensors.torch import save_file

from ..py.lora_merge import MergedLora, merge_lora_tensors


def merge_entries(loras, weights_state):
    if not isinstance(loras, str):
        raise ValueError("LoRAs must be newline-separated paths from LoRA List+")
    paths = list(dict.fromkeys(line.strip() for line in loras.splitlines() if line.strip()))
    if not paths:
        raise ValueError("LoRA list is empty. Enable at least one entry in LoRA List+.")
    edits = json.loads(weights_state)
    if not isinstance(edits, dict):
        raise ValueError("Merge weights must be a JSON object keyed by LoRA path")
    for path, weight in edits.items():
        if not isinstance(weight, (int, float)) or isinstance(weight, bool) or not math.isfinite(weight) or not -1 <= weight <= 1:
            raise ValueError(f"Invalid merge weight for {path}: expected -1 to 1")
    return [(path, edits.get(path, 1 / len(paths))) for path in paths]


def source_path(path):
    resolved = existing_source(path)
    if resolved:
        return resolved
    raise FileNotFoundError(f"Merge LoRA+: source LoRA not found: {path}")


def existing_source(path):
    candidate = Path(path).expanduser()
    if candidate.is_file():
        return str(candidate.resolve())
    resolved = folder_paths.get_full_path("loras", path)
    if resolved and os.path.isfile(resolved):
        return os.path.realpath(resolved)
    return None


def save_destination(directory, filename):
    name = filename.strip()
    if not name or name in (".", "..") or any(char in name for char in '/\\<>:"|?*') or any(ord(char) < 32 for char in name) or name.endswith((".", " ")):
        raise ValueError("Save filename must be a valid filename, not a path")
    if not name.lower().endswith(".safetensors"):
        name += ".safetensors"
    if not directory.strip():
        raise ValueError("Choose a save folder with Save location before enabling Save")
    return Path(directory).expanduser().resolve() / name


def save_merged(tensors, destination, precision, overwrite, sources, metadata):
    if any(destination.resolve() == Path(path).resolve() or
           (destination.exists() and os.path.exists(path) and os.path.samefile(destination, path))
           for path in sources):
        raise ValueError("Cannot overwrite a source LoRA")
    if destination.exists() and not overwrite:
        raise FileExistsError(f"Destination already exists: {destination}. Enable Allow overwrite or choose another name.")
    dtype = {"float32": torch.float32, "fp16": torch.float16, "bf16": torch.bfloat16}[precision]
    exported = {key: tensor.to(dtype=dtype).contiguous() for key, tensor in tensors.items()}
    if any(not torch.isfinite(tensor).all().item() for tensor in exported.values()):
        raise ValueError(f"Merge values overflow {precision}; save as fp32")
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".fbnodes-merge-", suffix=".safetensors", dir=destination.parent)
    os.close(fd)
    try:
        save_file(exported, temporary, metadata=metadata)
        if overwrite:
            os.replace(temporary, destination)
        else:
            # Publishing with a hard link fails atomically if another writer
            # created the destination after our initial existence check.
            os.link(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return str(destination)


class MergeLoraPlus:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "loras": ("STRING", {"default": "", "multiline": True, "forceInput": True}),
            "weights_state": ("STRING", {"default": "{}", "multiline": True}),
            "save": ("BOOLEAN", {"default": False}),
            "save_directory": ("STRING", {"default": ""}),
            "save_filename": ("STRING", {"default": "merged_lora.safetensors"}),
            "allow_overwrite": ("BOOLEAN", {"default": False}),
            "save_precision": (["bf16", "fp16", "float32"], {"default": "fp16"}),
        }}

    CATEGORY = "FBnodes/Model"
    DESCRIPTION = "Merge LoRA List+ with signed per-file weights. Outputs an in-memory LoRA for Apply LoRA+ or Apply LTX LoRA+. Save on execution is optional."
    RETURN_TYPES = ("LORA",)
    RETURN_NAMES = ("lora",)
    FUNCTION = "merge"
    OUTPUT_NODE = True

    @classmethod
    def IS_CHANGED(cls, loras, weights_state, save, **kwargs):
        # ComfyUI fingerprints linked inputs before upstream outputs exist.
        # Recompute in that case to detect files changed outside the workflow.
        if save or loras is None or weights_state is None:
            return float("nan")
        signature = []
        for path, weight in merge_entries(loras, weights_state):
            if weight != 0:
                stat = os.stat(source_path(path))
                signature.append((path, weight, stat.st_mtime_ns, stat.st_size))
        return tuple(signature)

    def merge(self, loras, weights_state="{}", save=False, save_directory="",
              save_filename="merged_lora.safetensors", allow_overwrite=False, save_precision="fp16"):
        entries = merge_entries(loras, weights_state)
        active = [(path, source_path(path), weight) for path, weight in entries if weight != 0]
        if save_precision not in ("float32", "fp16", "bf16"):
            raise ValueError(f"Unsupported save precision: {save_precision}")
        destination = save_destination(save_directory, save_filename) if save else None
        def loaded():
            for label, path, weight in active:
                tensors = comfy.utils.load_torch_file(path, safe_load=True)
                yield label, comfy.lora_convert.convert_lora(tensors), weight
        tensors = merge_lora_tensors(loaded())
        saved_path = ""
        if save:
            saved_path = save_merged(tensors, destination, save_precision, allow_overwrite,
                                     [resolved for path, _ in entries if (resolved := existing_source(path))],
                                     {"fbnodes_merge_method": "weighted_rank_concatenation",
                                      "fbnodes_merge_sources": json.dumps([{"path": path, "weight": weight} for _, path, weight in active])})
        return {"ui": {"merge_loras": [path for path, _ in entries],
                       "merge_weights": [weight for _, weight in entries],
                       "saved_path": [saved_path]},
                "result": (MergedLora(tensors),)}
