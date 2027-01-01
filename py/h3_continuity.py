"""H3 continuity uses native reference conditioning and masked AV samples."""

from pathlib import Path
import re

import torch


ROLES = ("keystone", "before", "after")
HOLDS = ("22", "5", "39", "56", "73")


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


def apply_context(positive, latent, sources, head, tail, hold_audio, *, saved=None, saved_key=None, output=None):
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
    if key is not None:
        positive = add_keystone(positive, key)
        record.setdefault("keystone", "Embedded")
    elif record.get("keystone"):
        raise ValueError("Missing keystone. Connect its latent or disable saved continuity.")

    start = int(head) if record.get("before") else 0
    end = int(tail) if record.get("after") else 0
    if (start and str(start) not in HOLDS) or (end and str(end) not in HOLDS):
        raise ValueError("Choose a valid H3 overlap in frames.")
    if start + end >= frames:
        raise ValueError(f"The two overlaps ({start} + {end}) leave no new frames in this {frames}-frame clip.")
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
    for role, count in (("before", start), ("after", end)):
        if not count:
            continue
        n = hold_length(count)
        ticks = round(count / 24 * 40)
        at_start = role == "before"
        dst = slice(None, n) if at_start else slice(-n, None)
        source = sources.get(role)
        if source is not None:
            src_video, src_audio, length = streams(source)
            if length < count:
                raise ValueError(f"The {role} clip has only {length} frames. Shorten its overlap.")
            if src_video.shape[-2:] != video.shape[-2:]:
                raise ValueError(f"The {role} clip must match the target size "
                                 f"({video.shape[-1]*16} × {video.shape[-2]*16}).")
            src = slice(-n, None) if at_start else slice(None, n)
            video[:, :, dst] = src_video[:, :, src].to(video)
            if hold_audio and not refining:
                dest = slice(None, ticks) if at_start else slice(-ticks, None)
                origin = slice(-ticks, None) if at_start else slice(None, ticks)
                sound[..., dest] = src_audio[..., origin].to(sound)
                am[..., dest] = 0
        # Without a matching upscale, the draft already contains the held
        # frames. Keep their learned upscale until a neighbour is available.
        vm[:, :, dst] = 0
    nested = type(latent["samples"])
    result.update(samples=nested([video, sound]), noise_mask=nested([vm, am]))
    return positive, result, start, end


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

    start, tail = links.get("head", 0), links.get("tail", 0)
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
        audio = dict(audio, waveform=audio["waveform"][..., offset:offset + length])
    alpha = components.alpha
    return replace(components, images=components.images[start:end], audio=audio,
                   alpha=alpha[start:end] if alpha is not None else None)
