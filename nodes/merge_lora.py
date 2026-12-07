"""Merge LoRA List+ entries in memory, with optional safetensors export."""

import json
import os
from pathlib import Path
import re
import tempfile

import comfy.lora_convert
import comfy.utils
import folder_paths
import torch
from safetensors.torch import save_file

from ..py.lora_merge import MAX_MERGE_WEIGHT, MIN_MERGE_WEIGHT, MergedLora, merge_ema_tensors, merge_lora_tensors, valid_merge_weight

EMA_PRESETS = {
    "Smooth": (0.25, 0.95, 0.98),
    "Anti-overfit": (0.15, 0.8, 0.9),
    "Balanced": (0.2, 0.9, 0.95),
}


def parse_ema_presets(state):
    try:
        selected = json.loads(state)
    except (ValueError, TypeError) as error:
        raise ValueError("EMA presets must be a JSON array") from error
    if not isinstance(selected, list) or any(not isinstance(item, str) or item not in EMA_PRESETS for item in selected) or len(set(selected)) != len(selected):
        raise ValueError("EMA presets must contain unique known preset names")
    return selected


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
        if not valid_merge_weight(weight):
            raise ValueError(f"Invalid merge weight for {path}: expected {MIN_MERGE_WEIGHT} to {MAX_MERGE_WEIGHT}")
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


def ema_sources(loras):
    if not isinstance(loras, str):
        raise ValueError("EMA checkpoints must be newline-separated paths from LoRA List+")
    labels = [line.strip() for line in loras.splitlines() if line.strip()]
    if len(labels) < 2:
        raise ValueError("EMA merge requires at least two checkpoints")
    sources = []
    identities = set()
    for label in labels:
        path = source_path(label)
        stat = os.stat(path)
        identity = (stat.st_dev, stat.st_ino)
        if identity in identities:
            raise ValueError(f"EMA checkpoint occurs more than once: {label}")
        identities.add(identity)
        sources.append((label, path, stat.st_mtime_ns, stat.st_size))
    sources.sort(key=lambda source: source[2])
    if any(a[2] == b[2] for a, b in zip(sources, sources[1:])):
        raise ValueError("EMA checkpoint modification times must be distinct to establish chronological order")
    steps = [re.search(r"step[_-]?0*(\d+)", Path(path).name, re.IGNORECASE) for _, path, _, _ in sources]
    if all(steps):
        numbers = [int(match.group(1)) for match in steps]
        if any(a >= b for a, b in zip(numbers, numbers[1:])):
            raise ValueError("EMA checkpoint step numbers conflict with modification-time order")
    return sources


def save_destination(directory, filename):
    name = filename.strip()
    if not name or name in (".", "..") or any(char in name for char in '/\\<>:"|?*') or any(ord(char) < 32 for char in name) or name.endswith((".", " ")):
        raise ValueError("Save filename must be a valid filename, not a path")
    if not name.lower().endswith(".safetensors"):
        name += ".safetensors"
    if not directory.strip():
        raise ValueError("Choose a save folder with Save location before enabling Save")
    return Path(directory).expanduser().resolve() / name


def validate_destination(destination, overwrite, sources):
    if any(destination.resolve() == Path(path).resolve() or
           (destination.exists() and os.path.exists(path) and os.path.samefile(destination, path))
           for path in sources):
        raise ValueError("Cannot overwrite a source LoRA")
    if destination.exists() and not overwrite:
        raise FileExistsError(f"Destination already exists: {destination}. Enable Allow overwrite or choose another name.")


def save_merged(tensors, destination, precision, overwrite, sources, metadata):
    validate_destination(destination, overwrite, sources)
    dtype = {"float32": torch.float32, "fp16": torch.float16, "bf16": torch.bfloat16}[precision]
    exported = {key: tensor.to(dtype=dtype if tensor.is_floating_point() else tensor.dtype).contiguous() for key, tensor in tensors.items()}
    if any(tensor.is_floating_point() and not torch.isfinite(tensor).all().item() for tensor in exported.values()):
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
            "save_precision": (["bf16", "fp16", "float32"], {"default": "float32"}),
            "ema": ("BOOLEAN", {"default": False}),
            "ema_mode": (["sigma_rel", "beta", "beta2"], {"default": "sigma_rel"}),
            "sigma_rel": ("FLOAT", {"default": 0.2, "min": 0.0001, "max": 0.288675, "step": 0.001}),
            "beta": ("FLOAT", {"default": 0.9, "min": 0.0, "max": 1.0, "step": 0.001}),
            "beta2": ("FLOAT", {"default": 0.95, "min": 0.0, "max": 1.0, "step": 0.001}),
            "ema_presets": ("STRING", {"default": "[]"}),
        }}

    CATEGORY = "FBnodes/Model"
    DESCRIPTION = "Merge LoRA List+ with signed weights or checkpoint EMA. Outputs an in-memory LoRA for Apply LoRA+ or Apply LTX LoRA+. Save on execution is optional."
    RETURN_TYPES = ("LORA",)
    RETURN_NAMES = ("lora",)
    OUTPUT_IS_LIST = (True,)
    FUNCTION = "merge"
    OUTPUT_NODE = True

    @classmethod
    def IS_CHANGED(cls, loras, weights_state, save, **kwargs):
        # ComfyUI fingerprints linked inputs before upstream outputs exist.
        # Recompute in that case to detect files changed outside the workflow.
        if save or loras is None or weights_state is None or kwargs.get("ema") is None and "ema" in kwargs:
            return float("nan")
        if kwargs.get("ema", False):
            return tuple((label, path, mtime, size) for label, path, mtime, size in ema_sources(loras))
        signature = []
        for path, weight in merge_entries(loras, weights_state):
            if weight != 0:
                stat = os.stat(source_path(path))
                signature.append((path, weight, stat.st_mtime_ns, stat.st_size))
        return tuple(signature)

    def merge(self, loras, weights_state="{}", save=False, save_directory="",
              save_filename="merged_lora.safetensors", allow_overwrite=False, save_precision="float32",
              ema=False, ema_mode="sigma_rel", sigma_rel=0.2, beta=0.9, beta2=0.95, ema_presets="[]"):
        if save_precision not in ("float32", "fp16", "bf16"):
            raise ValueError(f"Unsupported save precision: {save_precision}")
        destination = save_destination(save_directory, save_filename) if save else None
        if ema:
            selected = parse_ema_presets(ema_presets)
            sources = ema_sources(loras)
            entries = [(label, None) for label, _, _, _ in sources]
            source_paths = [path for _, path, _, _ in sources]
            plans = selected or [None]
            destinations = []
            if save:
                destinations = [destination.with_name(f"{destination.stem}_{preset}{destination.suffix}") if preset else destination for preset in plans]
                for target in destinations:
                    validate_destination(target, allow_overwrite, source_paths)
            saved_paths = []
            results = []
            for index, preset in enumerate(plans):
                settings = EMA_PRESETS[preset] if preset else (sigma_rel, beta, beta2)
                merged = merge_ema_tensors(
                    ((label, comfy.utils.load_torch_file(path, safe_load=True)) for label, path, _, _ in sources),
                    len(sources), ema_mode, *settings)
                results.append(MergedLora(merged))
                if save:
                    metadata = {"fbnodes_merge_method": "post_hoc_ema",
                                "fbnodes_merge_sources": json.dumps(source_paths),
                                "fbnodes_ema_settings": json.dumps({"mode": ema_mode, "sigma_rel": settings[0], "beta": settings[1], "beta2": settings[2], "preset": preset})}
                    saved_paths.append(save_merged(merged, destinations[index], save_precision, allow_overwrite, source_paths, metadata))
        else:
            entries = merge_entries(loras, weights_state)
            active = [(path, source_path(path), weight) for path, weight in entries if weight != 0]
            def loaded():
                for label, path, weight in active:
                    tensors = comfy.utils.load_torch_file(path, safe_load=True)
                    yield label, comfy.lora_convert.convert_lora(tensors), weight
            tensors = merge_lora_tensors(loaded())
            results = [MergedLora(tensors)]
            metadata = {"fbnodes_merge_method": "weighted_rank_concatenation",
                        "fbnodes_merge_sources": json.dumps([{"path": path, "weight": weight} for _, path, weight in active])}
        if not ema:
            saved_paths = []
        if save and not ema:
            saved_paths.append(save_merged(tensors, destination, save_precision, allow_overwrite,
                                     [resolved for path, _ in entries if (resolved := existing_source(path))],
                                     metadata))
        return {"ui": {"merge_loras": [path for path, _ in entries],
                       "merge_weights": [weight for _, weight in entries],
                       "saved_path": saved_paths or [""]},
                "result": (results,)}
