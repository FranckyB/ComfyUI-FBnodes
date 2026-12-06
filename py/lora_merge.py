"""Exact, base-model-independent merging of ordinary LoRA factors."""

from dataclasses import dataclass
import math

import torch


@dataclass(frozen=True)
class MergedLora:
    tensors: dict[str, torch.Tensor]


FACTOR_SUFFIXES = (
    (".lora_up.weight", ".lora_down.weight"),
    ("_lora.up.weight", "_lora.down.weight"),
    (".lora_B.weight", ".lora_A.weight"),
    (".lora.up.weight", ".lora.down.weight"),
    (".lora_B", ".lora_A"),
    (".lora_linear_layer.up.weight", ".lora_linear_layer.down.weight"),
    (".lora_B.default.weight", ".lora_A.default.weight"),
)


def standard_modules(tensors, source):
    if not isinstance(tensors, dict) or not tensors:
        raise ValueError(f"{source}: expected a nonempty LoRA tensor dictionary")
    modules = {}
    consumed = set()
    for key, up in tensors.items():
        for up_suffix, down_suffix in FACTOR_SUFFIXES:
            if not key.endswith(up_suffix):
                continue
            module = key[:-len(up_suffix)]
            down_key = module + down_suffix
            if module in modules:
                raise ValueError(f"{source}: ambiguous factor names for {module}")
            if down_key not in tensors:
                raise ValueError(f"{source}: missing paired factor {down_key}")
            down = tensors[down_key]
            for name, tensor in ((key, up), (down_key, down)):
                if not isinstance(tensor, torch.Tensor) or not tensor.is_floating_point():
                    raise ValueError(f"{source}: {name} must be a floating-point tensor")
                if tensor.ndim < 2 or not torch.isfinite(tensor).all().item():
                    raise ValueError(f"{source}: invalid shape or nonfinite values in {name}")
            rank = down.shape[0]
            if rank == 0 or up.shape[1] != rank or any(size == 0 for size in (*up.shape, *down.shape)):
                raise ValueError(f"{source}: incompatible factor ranks/shapes in {module}")
            if up.ndim != down.ndim or any(size != 1 for size in up.shape[2:]):
                raise ValueError(f"{source}: unsupported convolution factors in {module}; up must have a unit kernel")
            alpha_key = module + ".alpha"
            alpha = tensors.get(alpha_key, rank)
            if isinstance(alpha, torch.Tensor):
                if alpha.numel() != 1:
                    raise ValueError(f"{source}: {alpha_key} must be scalar")
                alpha = alpha.item()
            if not isinstance(alpha, (int, float)) or not math.isfinite(alpha):
                raise ValueError(f"{source}: invalid alpha in {module}")
            modules[module] = (up.detach().to(device="cpu", dtype=torch.float32),
                               down.detach().to(device="cpu", dtype=torch.float32), float(alpha) / rank)
            consumed.update((key, down_key))
            if alpha_key in tensors:
                consumed.add(alpha_key)
            break
    unsupported = set(tensors) - consumed
    if unsupported:
        names = ", ".join(sorted(unsupported)[:5])
        raise ValueError(f"{source}: unsupported or unpaired LoRA keys: {names}. Only standard LoRA factors are supported (not DoRA/LoHa/LoKr/mid/reshape).")
    if not modules:
        raise ValueError(f"{source}: no standard LoRA factors found")
    return modules


def merge_lora_tensors(sources):
    """sources: iterable of (label, tensor dictionary, signed linear weight)."""
    collected = {}
    for source, tensors, weight in sources:
        if not isinstance(weight, (int, float)) or isinstance(weight, bool) or not math.isfinite(weight) or not -1 <= weight <= 1:
            raise ValueError(f"{source}: weight must be finite and between -1 and 1")
        if weight == 0:
            continue
        for module, (up, down, scale) in standard_modules(tensors, source).items():
            entries = collected.setdefault(module, [])
            if entries:
                first_up, first_down = entries[0]
                if (up.shape[0], up.shape[2:], down.shape[1:]) != (first_up.shape[0], first_up.shape[2:], first_down.shape[1:]):
                    raise ValueError(f"{source}: incompatible non-rank dimensions for {module}; use LoRAs for the same base model")
            entries.append((up * (weight * scale), down))
    if not collected:
        raise ValueError("No active LoRAs to merge. Supply LoRA paths and at least one nonzero weight.")
    result = {}
    for module, entries in collected.items():
        up = torch.cat([entry[0] for entry in entries], dim=1)
        down = torch.cat([entry[1] for entry in entries], dim=0)
        if not torch.isfinite(up).all().item() or not torch.isfinite(down).all().item():
            raise ValueError(f"Merge overflow in {module}; check source alpha and tensor values")
        result[module + ".lora_up.weight"] = up.contiguous()
        result[module + ".lora_down.weight"] = down.contiguous()
        result[module + ".alpha"] = torch.tensor(down.shape[0], dtype=torch.float32)
    return result
