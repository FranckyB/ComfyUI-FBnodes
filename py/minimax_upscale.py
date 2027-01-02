"""MiniMax H3 upscale settings and conversion from FBnodes latent packages."""

import math
from contextlib import contextmanager
from contextvars import ContextVar


_refinement_sound = ContextVar("fbnodes_h3_refinement_sound", default=None)


@contextmanager
def preview_soundtrack(sound):
    """Expose this pass's already decoded, locked soundtrack to its sampler callbacks."""
    token = _refinement_sound.set(sound)
    try:
        yield
    finally:
        _refinement_sound.reset(token)


def refinement_soundtrack(fraction):
    sound = _refinement_sound.get()
    if sound is None:
        return None
    wave = sound["waveform"][0]
    count = max(1, round(wave.shape[-1] * fraction))
    return wave[..., :count].detach().float().cpu().contiguous().numpy(), int(sound["sample_rate"])


# Prefer these basenames, regardless of the local subfolder or file extension.
PRESET = {
    "model": "minimax_h3_fi2va_pruned_int8_convrot.safetensors",
    "upscaler_2d": "minimax_h3_latent_upscaler_2d_conv_v1_fp16.safetensors",
    "upscaler": "minimax_h3_latent_upscaler_3d_bf16.safetensors",
    "refiner": "open_h3_regenerate_2k_r256pp_bf16.safetensors",
    "video_vae": "minimax_h3_video_vae_int8_convrot.safetensors",
    "audio_vae": "minimax_h3_audio_vae_fp32.safetensors",
    "clip": "qwen3vl_32b_minimax_h3_int8_convrot.safetensors",
}
MATCH_TERMS = {
    "model": ("minimax", "h3"),
    "clip": ("minimax", "h3"),
    "video_vae": ("minimax", "h3", "video", "vae"),
    "audio_vae": ("minimax", "h3", "audio", "vae"),
    "upscaler_2d": ("h3", "2d"),
    "upscaler": ("h3", "latent", "upscal"),
    "refiner": ("h3", "regenerate", "2k"),
}
FOLDERS = {"model": "diffusion_models", "upscaler": "latent_upscale_models",
           "upscaler_2d": "latent_upscale_models",
           "refiner": "loras", "video_vae": "vae", "audio_vae": "vae", "clip": "text_encoders"}
SELECT = "(select a file)"


def file_choices(key, files):
    """Prefer H3 files, keeping custom names selectable without a naming requirement."""
    preferred = PRESET[key].rsplit(".", 1)[0]

    def rank(path):
        path = path.lower().replace("\\", "/")
        filename = path.rsplit("/", 1)[-1]
        if filename.rsplit(".", 1)[0] == preferred:
            return 0
        if "image" in path or "music" in path:
            return 3
        if (key == "video_vae" and "audio" in filename) or (key == "audio_vae" and "video" in filename):
            return 3
        if key == "upscaler" and "2d" in filename:
            return 3
        if key == "upscaler_2d" and "2d" in path and "minimax" in path:
            return 1
        if all(term in path for term in MATCH_TERMS[key]):
            return 1
        # Custom H3 checkpoints may only identify the family in their folder.
        if key in ("model", "clip") and ("minimax" in path or "h3" in path):
            return 2
        return 3

    files = sorted(files, key=rank)
    match = files[0] if files and rank(files[0]) < 3 else None
    if key == "refiner":
        return (["None", *files], {"default": match or "None"})
    if not match:
        files.insert(0, SELECT)
    return (files, {"default": files[0]})


def prepare_frames(images, frame_count):
    """Fit RGB frames to H3's canvas and repeat only the final frame for temporal padding."""
    import torch
    import torch.nn.functional as F

    if images.ndim != 4 or min(images.shape) < 1 or images.shape[-1] not in (3, 4):
        raise ValueError("Images must be a non-empty batch of RGB or RGBA video frames.")
    frames = images[..., :3]
    size = tuple(max(32, round(axis / 32) * 32) for axis in frames.shape[1:3])
    if size != frames.shape[1:3]:
        frames = F.interpolate(frames.movedim(-1, 1), size=size, mode="bilinear",
                               align_corners=False).movedim(1, -1)
    extra = frame_count - len(frames)
    if extra > 0:
        frames = torch.cat((frames, frames[-1:].expand(extra, -1, -1, -1)))
    return frames


def fit_waveform(waveform, samples):
    """Keep timing unchanged, padding short tracks with silence."""
    if waveform.shape[-1] < samples:
        import torch.nn.functional as F
        return F.pad(waveform, (0, samples - waveform.shape[-1]))
    return waveform[..., :samples]


def encode_video(components, vae, sound_vae, megapixels):
    """Encode a VIDEO as one H3 clip. Keep the original waveform for playback and export."""
    import torch
    import comfy.audio
    from comfy_extras.nodes_minimax_h3 import temporal_shape

    images = components.images
    if images is None or images.ndim != 4 or not len(images):
        raise ValueError("The connected video has no frames to upscale.")
    count, height, width = images.shape[:3]
    length, steps, audio_steps = temporal_shape(count)
    encoded = vae.encode(prepare_frames(images, length))
    if encoded.ndim != 5 or encoded.shape[:3] != (1, 24, steps):
        raise ValueError("Select an H3 video VAE with a video encoder for the Video input.")

    # H3 uses stereo at 40 audio tokens per second. Its audio encoder rounds
    # up, so fit the waveform to the exact token count before encoding.
    rate = getattr(sound_vae, "audio_sample_rate", 32000)
    samples = round(audio_steps * rate / 40)
    audio = components.audio
    if audio is None:
        waveform = torch.zeros(1, 2, samples)
        sound = None
    else:
        sr = int(audio["sample_rate"])
        original = fit_waveform(audio["waveform"][:1], round(count * sr / 24))
        sound = {"waveform": original, "sample_rate": sr}
        waveform = original[:, :2]
        if waveform.shape[1] == 1:
            waveform = waveform.expand(-1, 2, -1)
        if sr != rate:
            waveform = comfy.audio.resample(waveform, sr, rate)
        waveform = fit_waveform(waveform, samples)
    track = sound_vae.encode(waveform.movedim(1, -1))
    if track.shape != (1, 32, 2, audio_steps):
        raise ValueError("Select an H3 audio VAE for the Video input.")
    w, h = target_dimensions(width, height, megapixels)
    return {"samples": encoded}, {"samples": track}, sound, (w, h, length), count


def target_dimensions(width, height, megapixels):
    scale = math.sqrt(megapixels * 1024 * 1024 / (width * height))
    return max(32, round(width * scale / 32) * 32), max(32, round(height * scale / 32) * 32)


def target_size(latent, megapixels):
    """Match ImageScaleToTotalPixels at a 32-pixel step, without allocating an image."""
    streams = getattr(latent.get("samples"), "tensors", None) if latent else None
    if not streams or len(streams) != 2:
        raise ValueError("Connect a MiniMax H3 video and audio latent from Load Latent+.")
    video, audio = streams
    if video.ndim != 5 or video.shape[1] != 24 or audio.ndim != 4 or audio.shape[1:3] != (32, 2):
        raise ValueError("Expected a MiniMax H3 AV latent.")
    time, h, w = video.shape[-3:]
    if time < 2 or (time - 2) % 5 or not h or not w:
        raise ValueError("Invalid MiniMax H3 temporal or spatial dimensions.")
    frames = 5 + (time - 2) // 5 * 17
    if audio.shape[-1] != round(frames / 24 * 40) or video.shape[0] != 1 or audio.shape[0] != 1:
        raise ValueError("Expected one MiniMax H3 clip with matching video and audio lengths.")
    return (*target_dimensions(w, h, megapixels), frames)


def active_conditioning(block, media):
    """Use the recorded source node. Older files can only give partial clues."""
    mode = block.get("h3_conditioning")
    if mode in ("t2va", "i2va", "ref2va"):
        return mode
    previous = (block.get("upscale") or {}).get("conditioning")
    if previous == "Ref to Video":
        return "ref2va"
    if previous != "Image to Video" and any(key not in ("image_1", "image_2") for key in media):
        return "ref2va"
    return "i2va" if media else "t2va"


def collect_media(bundle, references):
    if references is None:
        return dict(bundle.get("images") or {})
    # Collect H3 References emits ordered entries with soundtracks paired to their video.
    media = {}
    counts = {"image": 0, "video": 0, "audio": 0}
    for entry in references:
        kind = entry["kind"]
        # Retain sparse numbered slots on a Load Latent+ → Save round trip.
        suffix = entry.get("name", "").removeprefix(f"ref_{kind}_")
        index = int(suffix) + 1 if suffix.isdecimal() else counts[kind] + 1
        if f"{kind}_{index}" in media:  # Legacy chained collectors can repeat names.
            index = counts[kind] + 1
        counts[kind] = max(counts[kind], index)
        media[f"{kind}_{index}"] = entry["data"]
        if kind == "video" and entry.get("audio") is not None:
            media[f"video_audio_{index}"] = entry["audio"]
    return media


def reference_inputs(media):
    groups = {}
    for name, value in media.items():
        kind, _, number = name.rpartition("_")
        if kind not in ("image", "video", "video_audio", "audio") or value is None:
            continue
        if kind == "video_audio" and media.get("video_" + number) is None:
            raise ValueError(f"Missing video for {name}.")
        groups.setdefault(f"ref_{kind}s", {})[f"ref_{kind}_{int(number) - 1}"] = value
    # safetensors keys need not be in the order used by the prompt's numbered tags.
    return {key: dict(sorted(items.items(), key=lambda pair: int(pair[0].split("_")[-1])))
            for key, items in groups.items()}


def recipe_loras(rows, available):
    """Resolve recipe names only within Comfy's registered LoRA files."""
    def normalized(name):
        return name.replace("\\", "/").casefold()

    by_path = {normalized(path): path for path in available}
    stack = []
    for row in rows:
        weight = float(row.get("model_strength", row.get("strength", 1)))
        if row.get("active") is False or not weight:
            continue
        name = row.get("path") or row.get("name") or ""
        path = by_path.get(normalized(name))
        if not path:
            stem = normalized(row.get("name") or name).split("/")[-1].removesuffix(".safetensors")
            matches = [file for key, file in by_path.items()
                       if key.split("/")[-1].removesuffix(".safetensors") == stem]
            if len(matches) != 1:
                raise ValueError(f"Recipe LoRA missing or ambiguous: {name}. Select it again or disable it.")
            path = matches[0]
        stack.append((path, weight))
    return stack


def recipe_mods(rows, registry):
    """Restore enabled members only, including separate visual and audio weights."""
    loader = registry.get("H3RefModLoader")
    loaded, stack = {}, []
    for row in rows:
        if row.get("active") is False:
            continue
        weight = min(10.0, max(0.0, float(row.get("strength", 1))))
        if not weight:
            continue
        if not hasattr(loader, "recipe_members") or "H3RefModApplySimple" not in registry:
            raise ValueError("Install or update H3RefModPicker to use the active RefMods in this recipe.")
        path, index = row.get("path"), row.get("member", 0)
        if path not in loaded:
            if path not in loader.recipe_files():
                raise ValueError(f"Missing recipe RefMod: {path}")
            loaded[path] = loader.recipe_members(path)
        members = loaded[path]
        if not 0 <= index < len(members) or members[index].kind != row["kind"]:
            raise ValueError(f"RefMod member has changed: {path} ({index}).")
        stack.extend([(members[index], 1.0)] * int(weight))
        if weight % 1 > 1e-6:
            stack.append((members[index], weight % 1))
    return stack


def recipe_prompt(recipe):
    """Match the primary Prompt Manager prompt without stripping its formatting."""
    models = recipe.get("models") or {}
    primary = (models.get("model_a") or {}).get("positive_prompt")
    if isinstance(primary, str) and primary.strip():
        return primary
    candidates = [recipe.get("positive_prompt"), recipe.get("prompt")]
    candidates.extend(block.get("positive_prompt") for block in models.values() if isinstance(block, dict))
    texts = {text for text in candidates if isinstance(text, str) and text.strip()}
    if len(texts) > 1:
        raise ValueError("This recipe has several prompts and no primary prompt. Select one in Manual mode.")
    return next(iter(texts), "")
