"""MiniMax H3 2D latent inference for Comfy's latent upscale model interface.

Adapted from LBH-123-AI/Comfyui_Minimax_h3_latent_Upscaler (MIT, see
h3_upscale_2d.LICENSE). The checkpoint supplies the spatial block layout,
temporal kernels, scale embedding and optional sharpness conditioning.
"""

import logging

import torch
from torch import nn
import torch.nn.functional as F


SLAB = 8
CHUNK = 32


def _indices(state, prefix):
    return sorted({int(key[len(prefix):].split(".", 1)[0]) for key in state if key.startswith(prefix)})


class SpatialBlock(nn.Module):
    def __init__(self, ops, channels, embedding, state, prefix):
        super().__init__()
        c = channels
        self.in_layers = nn.Sequential(ops.GroupNorm(min(32, c), c), nn.SiLU(), ops.Conv2d(c, c, 3, padding=1))
        self.emb_layers = nn.Sequential(nn.SiLU(), ops.Linear(embedding, c * 2))
        self.out_norm = ops.GroupNorm(min(32, c), c)
        self.out_layers = nn.Sequential(nn.SiLU(), nn.Identity(), ops.Conv2d(c, c, 3, padding=1))
        self.se = None
        if prefix + "se.fc.2.weight" in state:
            mid = state[prefix + "se.fc.2.weight"].shape[0]
            self.se = nn.Module()
            self.se.fc = nn.Sequential(nn.AdaptiveAvgPool2d(1), nn.Flatten(), ops.Linear(c, mid),
                                       nn.SiLU(), ops.Linear(mid, c), nn.Sigmoid())

    def forward(self, x, embedding):
        scale, shift = self.emb_layers(embedding).view(1, -1, 1, 1).chunk(2, dim=1)
        h = self.out_norm(self.in_layers(x))
        h = self.out_layers(h * (1 + scale) + shift)
        if self.se is not None:
            h = h * self.se.fc(h)[:, :, None, None]
        return x + h


class LargeKernelBlock(nn.Module):
    def __init__(self, ops, c, kernel):
        super().__init__()
        self.norm = ops.GroupNorm(min(32, c), c)
        self.dw = ops.Conv2d(c, c, kernel, padding=kernel // 2, groups=c)
        self.pw = ops.Conv2d(c, c, 1)

    def forward(self, x, embedding):
        return x + self.pw(self.dw(F.silu(self.norm(x))))


class TemporalBlock(nn.Module):
    def __init__(self, ops, c, state, prefix):
        super().__init__()
        self.norm = ops.GroupNorm(min(32, c), c)

        def temporal(kernel):
            return ops.Conv3d(c, c, (kernel, 1, 1), padding=(kernel // 2, 0, 0), groups=c)

        branches = _indices(state, prefix + "branches.")
        if branches:
            kernels = [state[f"{prefix}branches.{i}.0.weight"].shape[2] for i in branches]
            self.branches = nn.ModuleList(nn.Sequential(temporal(k), ops.Conv3d(c, c, 1)) for k in kernels)
            self.fusion = ops.Conv3d(c * len(kernels), c, 1)
            self.radius = max(kernels) // 2
        else:
            kernel = state[prefix + "dwconv.weight"].shape[2]
            self.dwconv = temporal(kernel)
            self.pwconv = ops.Conv3d(c, c, 1)
            self.radius = kernel // 2

    def forward(self, x):
        # GroupNorm is per frame. Read real neighbours on each side of the slab
        # and delay writes by one slab so we can reuse the input storage.
        step = max(SLAB, self.radius)
        pending = None
        for start in range(0, len(x), step):
            end = min(start + step, len(x))
            lo = max(start - self.radius, 0)
            h = F.silu(self.norm(x[lo:end + self.radius])).transpose(0, 1).unsqueeze(0)
            if hasattr(self, "branches"):
                h = self.fusion(torch.cat([branch(h) for branch in self.branches], dim=1))
            else:
                h = self.pwconv(self.dwconv(h))
            if pending is not None:
                x[start - step:start] = pending
            pending = x[start:end] + h[0, :, start - lo:end - lo].transpose(0, 1)
        x[start:end] = pending
        return x


class Resizer(nn.Module):
    def __init__(self, ops, state):
        super().__init__()
        c, inputs, _, _ = state["resizer.conv_in.weight"].shape
        self.coords = inputs == 26
        self.conv_in = ops.Conv2d(inputs, c, 3, padding=1)
        self.conv_out = ops.Conv2d(c, 24, 3, padding=1)
        self.norm_out = ops.GroupNorm(min(32, c), c)
        dim, features = state["resizer.embed.linear.0.weight"].shape
        self.has_tiers = features == 96
        self.frequencies = 16 if self.has_tiers else features // 4
        self.embed = nn.Module()
        self.embed.linear = nn.Sequential(ops.Linear(features, dim), nn.SiLU(), ops.Linear(dim, dim))
        for side in ("in_blocks", "out_blocks"):
            blocks = nn.ModuleList()
            for index in _indices(state, f"resizer.{side}."):
                prefix = f"resizer.{side}.{index}."
                if prefix + "dw.weight" in state:
                    blocks.append(LargeKernelBlock(ops, c, state[prefix + "dw.weight"].shape[-1]))
                else:
                    blocks.append(SpatialBlock(ops, c, dim, state, prefix))
            setattr(self, side, blocks)

        self.learned_up = nn.Module()
        self.learned_up.branches = nn.ModuleDict()
        for factor in _indices(state, "resizer.learned_up.branches."):
            branch = nn.Module()
            branch.conv = ops.Conv2d(c, c * factor ** 2, 3, padding=1, padding_mode="replicate")
            self.learned_up.branches[str(factor)] = branch
        layers = _indices(state, "resizer.post_up.refine.")
        if layers:
            self.post_up = nn.Module()
            self.post_up.refine = nn.Sequential(*(ops.Conv2d(c, c, 3, padding=1) if i in layers else nn.SiLU()
                                                  for i in range(max(layers) + 1)))

    def embedding(self, x, size, sharpness):
        values = [size[0] / x.shape[-2], size[1] / x.shape[-1]]
        if self.has_tiers:
            values.append(sharpness - 1)
        # Compute the Fourier phases in float32 even on a half-precision model.
        freq = 2.0 ** torch.arange(self.frequencies, device=x.device, dtype=torch.float32)
        phases = torch.tensor(values, device=x.device, dtype=torch.float32)[:, None] * freq
        features = torch.cat([phases.sin(), phases.cos()], dim=1).reshape(1, -1)
        return self.embed.linear(features.to(x.dtype))

    def resize(self, x, size):
        factor = size[0] // x.shape[-2]
        if (str(factor) in self.learned_up.branches and
                size == (x.shape[-2] * factor, x.shape[-1] * factor)):
            x = F.pixel_shuffle(self.learned_up.branches[str(factor)].conv(x), factor)
        else:
            x = F.interpolate(x, size=size, mode="bilinear", align_corners=False)
        if hasattr(self, "post_up"):
            x = x + self.post_up.refine(x)
        return x


class H3Upscaler2D(nn.Module):
    def __init__(self, state, sharpness, dtype, ops=nn):
        super().__init__()
        weight = state.get("resizer.conv_in.weight")
        if weight is None or weight.ndim != 4 or weight.shape[1] not in (24, 26):
            raise ValueError("Choose a MiniMax H3 2D latent upscale checkpoint or switch to 3D.")
        self.dtype = dtype
        self.sharpness = sharpness
        self.resizer = Resizer(ops, state)
        if not self.resizer.in_blocks or not self.resizer.out_blocks:
            raise ValueError("The H3 2D checkpoint is missing spatial blocks.")
        self.temporal_blocks = nn.ModuleList(TemporalBlock(ops, weight.shape[0], state, f"temporal_blocks.{i}.")
                                             for i in range(2))
        # Each reused temporal block grows the context by its kernel radius.
        self.context = sum(t.radius * ((len(blocks) + 1) // 2) for t, blocks in
                           zip(self.temporal_blocks, (self.resizer.in_blocks, self.resizer.out_blocks)))

    def get_dtype(self):
        return self.dtype

    def memory_required(self, shape, size):
        _, _, t, h, w = shape
        frames = min(t, CHUNK + 2 * self.context)
        radius = max(block.radius for block in self.temporal_blocks)
        work = min(t, SLAB + 2 * radius) * (10 if hasattr(self.temporal_blocks[0], "branches") else 5)
        # Only the resize itself holds both the low- and high-resolution feature maps.
        pixels = frames * h * w + (frames + work) * size[1] * size[2]
        return pixels * self.resizer.conv_in.out_channels * self.dtype.itemsize

    def _chunk(self, x, size, embedding):
        r = self.resizer
        t, _, h, w = x.shape
        if r.coords:
            y = torch.linspace(-1, 1, h, device=x.device, dtype=x.dtype)
            u = torch.linspace(-1, 1, w, device=x.device, dtype=x.dtype)
            x = torch.cat([x, y.view(1, 1, h, 1).expand(t, 1, h, w), u.view(1, 1, 1, w).expand(t, 1, h, w)], dim=1)
        x = r.conv_in(x)
        for side, blocks in enumerate((r.in_blocks, r.out_blocks)):
            if side == 1:
                resized = x.new_empty((t, x.shape[1], *size))
                for start in range(0, t, SLAB):
                    resized[start:start + SLAB] = r.resize(x[start:start + SLAB], size)
                x = resized
                del resized
            for index, block in enumerate(blocks):
                for start in range(0, t, SLAB):
                    x[start:start + SLAB] = block(x[start:start + SLAB], embedding)
                if index % 2 == 0:
                    x = self.temporal_blocks[side](x)
        out = x.new_empty((t, 24, *size))
        for start in range(0, t, SLAB):
            out[start:start + SLAB] = r.conv_out(F.silu(r.norm_out(x[start:start + SLAB])))
        return out

    @torch.inference_mode()
    def forward(self, x, size):
        from comfy.ldm.minimax.vae import LATENTS_MEAN, LATENTS_STD

        target = tuple(size[-2:])
        if any(new < old for new, old in zip(target, x.shape[-2:])):
            raise ValueError("H3 2D needs a target at least as large as the source.")
        mean = x.new_tensor(LATENTS_MEAN).view(1, -1, 1, 1)
        std = x.new_tensor(LATENTS_STD).view(1, -1, 1, 1)
        embedding = self.resizer.embedding(x, target, self.sharpness)
        result = x.new_empty((*x.shape[:3], *target))
        for source, dest in zip(x, result):
            frames = source.transpose(0, 1)
            # A short clip fits in one window, including the available context.
            step = len(frames) if len(frames) <= CHUNK + 2 * self.context else CHUNK
            for start in range(0, len(frames), step):
                end = min(start + step, len(frames))
                lo = max(0, start - self.context)
                clip = (frames[lo:end + self.context] - mean) / std
                out = self._chunk(clip, target, embedding)
                dest[:, start:end] = (out[start - lo:end - lo] * std + mean).transpose(0, 1)
        return result


def load_2d(filename, sharpness):
    import comfy.model_management as mm
    import comfy.model_patcher
    import comfy.ops
    import comfy.storage
    import comfy.utils
    import folder_paths

    path = folder_paths.get_full_path_or_raise("latent_upscale_models", filename)
    state = comfy.utils.load_torch_file(path, safe_load=True)
    state = state.get("model", state)
    if any(key.startswith("upscaler.") for key in state):
        state = {k.removeprefix("upscaler."): v for k, v in state.items() if k.startswith("upscaler.")}
    dtype = mm.vae_dtype(allowed_dtypes=[torch.float16, torch.bfloat16, torch.float32])
    try:
        model = H3Upscaler2D(state, sharpness, dtype, comfy.ops.disable_weight_init).to(dtype=dtype).eval()
        mm.archive_model_dtypes(model)
        patcher = comfy.model_patcher.CoreModelPatcher(model, load_device=mm.get_torch_device(),
                    offload_device=mm.unet_offload_device(), fast_disk=comfy.storage.state_dict_fast_disk(state))
        model.load_state_dict(state, strict=True, assign=patcher.is_dynamic())
    except KeyError as exc:
        raise ValueError(f"The H3 2D checkpoint {filename} is missing {exc}.") from exc
    if not model.resizer.has_tiers:
        logging.info("[FBnodes] %s has no sharpness conditioning. Using its trained settings.", filename)
    return patcher
