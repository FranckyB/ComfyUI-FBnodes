"""Exact, base-model-independent merging of ordinary LoRA factors."""

from dataclasses import dataclass
import math

import numpy as np
import torch


@dataclass(frozen=True)
class MergedLora:
    tensors: dict[str, torch.Tensor]


def ema_betas(count, mode, sigma_rel, beta, beta2):
    if count < 2:
        raise ValueError("EMA merge requires at least two checkpoints")
    if mode == "sigma_rel":
        if not isinstance(sigma_rel, (int, float)) or isinstance(sigma_rel, bool) or not math.isfinite(sigma_rel) or not 0.0001 <= sigma_rel <= 0.288675:
            raise ValueError("sigma_rel must be finite and between 0.0001 and 0.288675")
        t = sigma_rel ** -2
        roots = np.roots([1, 7, 16 - t, 12 - t])
        candidates = roots[np.isreal(roots) & (roots.real >= 0)].real
        if not len(candidates):
            raise ValueError("sigma_rel does not yield a nonnegative EMA gamma")
        gamma = float(candidates.max())
        return [(1 - 1 / t) ** (gamma + 1) for t in range(1, count)]
    if mode not in ("beta", "beta2"):
        raise ValueError(f"Unknown EMA mode: {mode}")
    for label, value in (("beta", beta), ("beta2", beta2)) if mode == "beta2" else (("beta", beta),):
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or not 0 <= value <= 1:
            raise ValueError(f"{label} must be finite and between 0 and 1")
    steps = count - 1
    return [beta + (beta2 - beta) * (i / (steps - 1)) if mode == "beta2" and steps > 1 else beta for i in range(steps)]


def merge_ema_tensors(sources, count, mode, sigma_rel, beta, beta2):
    """Apply Musubi-compatible EMA to matching raw checkpoint tensors."""
    betas = ema_betas(count, mode, sigma_rel, beta, beta2)
    sources = iter(sources)
    try:
        first_label, first = next(sources)
    except StopIteration:
        raise ValueError("EMA merge requires at least two checkpoints") from None
    if not isinstance(first, dict) or not first:
        raise ValueError(f"{first_label}: checkpoint contains no tensors")
    result = {}
    for key, tensor in first.items():
        if not isinstance(tensor, torch.Tensor) or tensor.is_complex():
            raise ValueError(f"{first_label}: unsupported tensor {key}")
        if tensor.is_floating_point() and not torch.isfinite(tensor).all().item():
            raise ValueError(f"{first_label}: nonfinite tensor {key}")
        if key.endswith(".alpha") and tensor.numel() != 1:
            raise ValueError(f"{first_label}: alpha tensor {key} must be scalar")
        result[key] = tensor.detach().to(device="cpu", dtype=torch.float32 if tensor.is_floating_point() else tensor.dtype).clone()
    seen = 1
    for label, tensors in sources:
        if seen > len(betas):
            raise ValueError("More EMA checkpoints supplied than expected")
        apply_ema_checkpoint(result, first_label, label, tensors, betas[seen - 1])
        seen += 1
    if seen != count:
        raise ValueError("Fewer EMA checkpoints supplied than expected")
    return result


def apply_ema_checkpoint(result, first_label, label, tensors, beta):
    if not isinstance(tensors, dict) or tensors.keys() != result.keys():
        missing = sorted(result.keys() - tensors.keys()) if isinstance(tensors, dict) else sorted(result)
        extra = sorted(tensors.keys() - result.keys()) if isinstance(tensors, dict) else []
        raise ValueError(f"{label}: tensor keys differ from {first_label}; missing: {missing[:5]}, extra: {extra[:5]}")
    for key, base in result.items():
        value = tensors[key]
        if not isinstance(value, torch.Tensor) or value.is_complex() or base.shape != value.shape:
            raise ValueError(f"{label}: incompatible shape or dtype for {key}")
        value = value.detach().to(device="cpu")
        if value.is_floating_point() and not torch.isfinite(value).all().item():
            raise ValueError(f"{label}: nonfinite tensor {key}")
        if key.endswith(".alpha"):
            matches = (torch.allclose(base.to(torch.float32), value.to(torch.float32))
                       if base.is_floating_point() or value.is_floating_point() else torch.equal(base, value))
            if not matches:
                raise ValueError(f"{label}: alpha tensor {key} differs from {first_label}")
        elif base.is_floating_point() != value.is_floating_point():
            raise ValueError(f"{label}: incompatible shape or dtype for {key}")
        elif value.is_floating_point():
            result[key] = base * beta + value.to(torch.float32) * (1 - beta)
            if not torch.isfinite(result[key]).all().item():
                raise ValueError(f"{label}: EMA overflow in {key}")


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


MIN_MERGE_WEIGHT = -1
MAX_MERGE_WEIGHT = 2


def valid_merge_weight(weight):
    return (isinstance(weight, (int, float)) and not isinstance(weight, bool)
            and math.isfinite(weight) and MIN_MERGE_WEIGHT <= weight <= MAX_MERGE_WEIGHT)


def merge_lora_tensors(sources):
    """sources: iterable of (label, tensor dictionary, signed linear weight)."""
    collected = {}
    for source, tensors, weight in sources:
        if not valid_merge_weight(weight):
            raise ValueError(f"{source}: weight must be finite and between {MIN_MERGE_WEIGHT} and {MAX_MERGE_WEIGHT}")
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
