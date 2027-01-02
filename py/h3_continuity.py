"""H3 continuity uses native reference conditioning and masked AV samples."""

from pathlib import Path
import re

import torch


ROLES = ("keystone", "before", "after")
HOLDS = ("5", "22", "39", "56", "73")
REDRAW = ("Off", "First 17", "Last 17")


def streams(latent):
    pair = getattr(latent.get("samples"), "tensors", ())
    if len(pair) != 2:
        raise ValueError("Continuity needs a MiniMax H3 video and audio latent.")
    video, audio = pair
    if (video.ndim != 5 or video.shape[:2] != (1, 24) or video.shape[2] < 2
            or (video.shape[2] - 2) % 5 or any(size % 2 for size in video.shape[-2:])):
        raise ValueError("Expected a single H3 clip with dimensions aligned to 32 pixels.")
    frames = 5 + (video.shape[2] - 2) // 5 * 17
    if audio.shape != (1, 32, 2, round(frames / 24 * 40)):
        raise ValueError("H3 video and audio lengths do not match.")
    return video, audio, frames


def clip_name(source):
    path = source.get("fbnodes", {}).get("source_path")
    return Path(path).name if path else "Connected latent"


def hold_length(frames):
    return 2 + 5 * ((int(frames) - 5) // 17)


def add_keystone(positive, image):
    # An image reference adds a separate block. The boundary frames remain
    # untouched, including when both ends of a bridge are already locked.
    if image is None:
        return positive
    if image.ndim != 5 or image.shape[:3] != (1, 24, 1) or any(n % 2 for n in image.shape[-2:]):
        raise ValueError("Invalid H3 keystone image.")
    ref = {"kind": "image", "latent": image, "latent_h": image.shape[-2], "latent_w": image.shape[-1]}
    return [[tokens, {**meta, "minimax_refs": [*meta.get("minimax_refs", []), ref]}]
            for tokens, meta in positive]


def apply_context(positive, latent, sources, head, tail, hold_audio, *, saved=None, saved_key=None,
                  output=None, head_redraw="Off", tail_redraw="Off", protected=False):
    """Copy overlap regions once. During refinement the whole source soundtrack stays locked."""
    video, sound, frames = streams(latent)
    refining = saved is not None
    record = dict(saved or {})
    folders = dict(record["folders"]) if isinstance(record.get("folders"), dict) else {}
    key = saved_key
    for role, source in sources.items():
        if source is None:
            continue
        record[role] = clip_name(source)
        folders.pop(role, None)
        path = source.get("fbnodes", {}).get("source_path")
        if path and output:
            parent = Path(path).resolve().parent
            root = Path(output).resolve()
            if parent.is_relative_to(root):
                folders[role] = parent.relative_to(root).as_posix()
    if folders:
        record["folders"] = folders
    else:
        record.pop("folders", None)
    if sources.get("keystone") is not None:
        key = streams(sources["keystone"])[0][:, :, :1].detach().clone()
    start = int(head) if record.get("before") else 0
    end = int(tail) if record.get("after") else 0
    if (start and str(start) not in HOLDS) or (end and str(end) not in HOLDS):
        raise ValueError("Choose a valid H3 overlap in frames.")
    for edge, count, placement in (("head", start, head_redraw), ("tail", end, tail_redraw)):
        field = edge + "_redraw"
        if refining:
            placement = record.get(field, "Off")
        if placement not in REDRAW:
            raise ValueError("Invalid H3 redraw placement.")
        if count and placement != "Off":
            record[field] = placement
        else:
            record.pop(field, None)
    front = start + (17 if "head_redraw" in record else 0)
    back = end + (17 if "tail_redraw" in record else 0)
    if front + back >= frames:
        raise ValueError(f"The two overlaps ({front} + {back}) leave no new frames in this {frames}-frame clip. "
                         "Shorten the holds or increase the clip length.")
    if key is not None:
        # With a model wrapper, the keystone temporarily occupies the first
        # held slot. No extra image reference changes the prompt numbering.
        if not (protected and start and record.get("head_redraw") != "First 17"
                and key.shape == video[:, :, :1].shape):
            positive = add_keystone(positive, key)
        record.setdefault("keystone", "Embedded")
    elif record.get("keystone"):
        raise ValueError("Missing keystone. Connect its latent or disable saved continuity.")

    bundle = dict(latent.get("fbnodes") or {})
    result = dict(latent, fbnodes=bundle)
    if key is not None:
        bundle["keystone"] = key
    if record:
        record.update(head=start, tail=end, hold_audio=bool(hold_audio))
        bundle["continuity"] = record
    if not (start or end):
        return positive, result, start, end

    video = video.clone()
    if hold_audio and not refining:
        sound = sound.clone()
    mask = latent.get("noise_mask")
    if mask is None:
        vm, am = torch.ones_like(video), torch.ones_like(sound)
    else:
        vm, am = (part.expand_as(target).clone() for part, target in zip(mask.tensors, (video, sound)))
    for role, dst, src in _overlaps(record):
        at_start = role == "before"
        count = front if at_start else back
        source = sources.get(role)
        if source is not None:
            src_video, src_audio, length = streams(source)
            if length < count:
                raise ValueError(f"The {role} clip has only {length} frames. Shorten its overlap.")
            if src_video.shape[-2:] != video.shape[-2:]:
                raise ValueError(f"The {role} clip must match the target size "
                                 f"({video.shape[-1]*16} × {video.shape[-2]*16}).")
            video[:, :, dst] = src_video[:, :, src].to(video)
            if hold_audio and not refining:
                # The audio spans the entire window, including the redraw.
                ticks = round(count * 40 / 24)
                offset = round((length - count) * 40 / 24) if at_start else 0
                ticks = min(ticks, src_audio.shape[-1] - offset)
                dest = slice(None, ticks) if at_start else slice(-ticks, None)
                sound[..., dest] = src_audio[..., offset:offset + ticks].to(sound)
                am[..., dest] = 0
        # The latent always carries hard holds. Temporary context noise is
        # scoped to the sampler, so bypassing the model cannot leak it.
        vm[:, :, dst] = 0
    nested = type(latent["samples"])
    result.update(samples=nested([video, sound]), noise_mask=nested([vm, am]))
    trim_start, trim_end = trim_counts(record)
    return positive, result, trim_start, trim_end


def trim_counts(record):
    head = record.get("head", 0)
    tail = record.get("tail", 0)
    if record.get("head_redraw") == "First 17":
        head += 17
    if record.get("tail_redraw") == "Last 17":
        tail += 17
    return head, tail


def _overlaps(record, *, full=False):
    """Match the two timelines. Five temporal samples span a 17-frame redraw."""
    for role, field in (("before", "head"), ("after", "tail")):
        if not record.get(role) or not record.get(field):
            continue
        held = hold_length(record[field])
        redraw = record.get(field + "_redraw")
        window = held + (5 if redraw else 0)
        start = 5 if not full and redraw == "First 17" else 0
        end = window - 5 if not full and redraw == "Last 17" else window
        head = slice(start, end)
        tail = slice(start - window, end - window or None)
        yield (role, head, tail) if role == "before" else (role, tail, head)


class OverlapNoise:
    """Reuse the neighbour's initial video noise only over the shared timeline."""

    def __init__(self, noise, neighbours):
        self.noise = noise
        self.seed = noise.seed
        self.neighbours = neighbours

    def generate_noise(self, latent):
        result = self.noise.generate_noise(latent)
        video = result.tensors[0]
        for role, dst, src in _overlaps(latent["fbnodes"]["continuity"], full=True):
            if role not in self.neighbours:
                continue
            seed, shape = self.neighbours[role]
            # Comfy draws the complete video before audio. Reproduce that
            # draw with a private generator to leave the retake RNG alone.
            generator = torch.Generator(device="cpu").manual_seed(seed)
            previous = torch.randn(shape, generator=generator, device="cpu", dtype=torch.float32)
            video[:, :, dst].copy_(previous[:, :, src])
            del previous
        return result


def context_model(model, prepared):
    """Geiru-style linear context noise and a temporary first-slot keystone."""
    bundle = prepared["fbnodes"]
    record = bundle.get("continuity", {})
    edges = [(role, dst) for role, dst, _ in _overlaps(record)]
    if model is None or not edges:
        return model

    from comfy.patcher_extension import WrappersMP
    from comfy.utils import unpack_latents

    shape = prepared["samples"].tensors[0].shape
    key = bundle.get("keystone") if any(dst.start == 0 for _, dst in edges) else None

    def sample(executor, noise, latent_image, sampler, sigmas, denoise_mask=None, callback=None,
               *args, **kwargs):
        shapes = kwargs.get("latent_shapes")
        if not shapes or len(shapes) != 2 or shapes[0] != shape or denoise_mask is None:
            raise ValueError("Use the model and latent from the same MiniMax H3 Continuity+ node.")

        clean = unpack_latents(latent_image, shapes)[0]
        mask = denoise_mask.clone()
        video_mask = unpack_latents(mask, shapes)[0]
        for role, dst in edges:
            held = video_mask[:, :, dst]
            n = held.shape[2]
            if n > 2:
                # Keep the outer anchor and the sample touching new motion clean.
                ramp = held.new_zeros(n)
                first = 1 if dst.start == 0 or dst.stop is None else 0
                ramp[first:] = torch.linspace(1, 0, n - first, device=held.device, dtype=held.dtype)
                if role == "after":
                    ramp = ramp.flip(0)
                held.copy_(ramp.view(1, 1, n, 1, 1))

        if key is not None and key.shape == clean[:, :, :1].shape:
            latent_image = latent_image.clone()
            unpack_latents(latent_image, shapes)[0][:, :, :1].copy_(key)

        def restore(packed):
            video = unpack_latents(packed, shapes)[0]
            for _, dst in edges:
                video[:, :, dst].copy_(clean[:, :, dst])
            return packed

        def preview(step, x0, x, total):
            # Comfy also publishes the last callback as denoised_output.
            # Never edit the sampler's live prediction.
            return callback(step, restore(x0.clone()), x, total)

        result = executor(noise, latent_image, sampler, sigmas, mask,
                          preview if callback is not None else None, *args, **kwargs)
        return restore(result)

    patched = model.clone()
    name = "fbnodes_h3_continuity"
    patched.remove_wrappers_with_key(WrappersMP.OUTER_SAMPLE, name)
    patched.add_wrapper_with_key(WrappersMP.OUTER_SAMPLE, name, sample)
    return patched


def linked_upscale(path, record, role, output):
    """Resolve across dated output folders, or next to the draft for moved projects."""
    name = record.get(role)
    folders = record.get("folders")
    relative = folders.get(role) if isinstance(folders, dict) else None
    if isinstance(relative, str) and not any(c in relative for c in ("\\", ":", "\0")):
        subdir = Path(relative)
        if not subdir.is_absolute() and ".." not in subdir.parts:
            root = Path(output).resolve()
            folder = root / subdir
            if folder.resolve().is_relative_to(root):
                match = matching_upscale(path, name, folder)
                if match:
                    return match
    return matching_upscale(path, name)


def matching_upscale(path, name, folder=None):
    """Restrict lookups to one folder and an exact basename plus the save counter."""
    if not path or not isinstance(name, str) or not name.endswith(".latent"):
        return None
    if any(c in name for c in ("/", "\\", ":", "\0")):
        return None
    folder = folder or Path(path).resolve().parent
    stem = name[:-7]
    if not stem or stem in (".", "..") or not folder.is_dir():
        return None
    prefix = stem if re.search(r"_Upscale(?:_\d+)?$", stem) else stem + "_Upscale"
    pattern = re.compile(re.escape(prefix) + r"(?:_(\d{5,}))?\.latent")
    candidates = []
    for file in folder.iterdir():
        match = pattern.fullmatch(file.name)
        if match and not file.is_symlink() and file.is_file() and file.resolve() != Path(path).resolve():
            candidates.append((int(match[1] or 0), file))
    return max(candidates, key=lambda pair: pair[0], default=(0, None))[1]


def upscale_prefix(path, output, fallback):
    """Keep a draft and its upscale together when the draft is under output."""
    if not path:
        return fallback
    source = Path(path).resolve()
    target = source.stem + "_Upscale"
    try:
        parent = source.parent.relative_to(Path(output).resolve())
    except ValueError:
        parent = Path(fallback).parent
    return str(parent / target)


def trim_components(components, links):
    """Slice the 24 fps frame and waveform timelines without an intermediate encode."""
    from dataclasses import replace

    start, tail = trim_counts(links)
    count = len(components.images)
    if components.frame_rate != 24:
        raise ValueError("H3 overlaps require the original 24 fps video.")
    if any(type(n) is not int or n < 0 for n in (start, tail)) or start + tail >= count:
        raise ValueError("The saved overlaps do not fit this video.")
    end = count - tail
    audio = components.audio
    if audio is not None:
        rate = int(audio["sample_rate"])
        offset = round(start * rate / 24)
        length = round((end - start) * rate / 24)
        wave = audio["waveform"][..., offset:offset + length]
        if wave.shape[-1] < length:
            wave = torch.nn.functional.pad(wave, (0, length - wave.shape[-1]))
        audio = dict(audio, waveform=wave)
    alpha = components.alpha
    return replace(components, images=components.images[start:end], audio=audio,
                   alpha=alpha[start:end] if alpha is not None else None)
