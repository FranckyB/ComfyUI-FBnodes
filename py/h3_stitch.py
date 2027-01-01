"""Assemble H3 shots on one 24 fps timeline without intermediate video encoding."""

from pathlib import Path
import re

import torch


FPS = 24
STITCH_PRESETS = {
    "Draft": {"crf": "23", "preset": "veryfast"},
    "Standard": {"crf": "16"},
    "Final": {"crf": "12", "preset": "slow", "x265-params": "log-level=error"},
}


def stitch_video_stream(output, quality):
    import av

    final = quality == "Final"
    if final:
        if "libx265" not in av.codecs_available or not any(
            fmt.name == "yuv422p10le" for fmt in av.Codec("libx265", "w").video_formats or ()
        ):
            raise ValueError("Final needs libx265 with 10-bit 4:2:2 support. Choose Standard for H.264.")
    video = output.add_stream("libx265" if final else "libx264", rate=FPS)
    video.pix_fmt = "yuv422p10le" if final else "yuv420p"
    video.options = STITCH_PRESETS[quality].copy()
    if final:
        video.codec_context.codec_tag = "hvc1"
        video.codec_context.colorspace = 1  # BT.709 matrix
        video.codec_context.color_primaries = 1  # BT.709
        video.codec_context.color_trc = 13  # sRGB
    return video


def stitch_frame(image, quality):
    import av

    rgb = image[..., :3]
    if quality == "Final":
        # Preserve sub-8-bit gradients until conversion to the encoder's 10-bit format.
        pixels = rgb.float().mul(65535).clamp_(0, 65535).round_().cpu().numpy().astype("uint16")
        frame = av.VideoFrame.from_ndarray(pixels, format="rgb48le")
        return frame.reformat(format="yuv422p10le", dst_colorspace=1)
    pixels = rgb.mul(255).clamp(0, 255).byte().cpu().numpy()
    return av.VideoFrame.from_ndarray(pixels, format="rgb24")


def same_shot(name, path):
    """A saved draft link can point at an upscaled take of that same shot."""
    if not isinstance(name, str) or not name.endswith(".latent"):
        return False
    actual = Path(path).name
    if actual == name:
        return True
    return bool(re.fullmatch(re.escape(name[:-7]) + r"_Upscale(?:_\d{5,})?\.latent", actual))


def join_length(left, right):
    """A held section belongs to both shots, even when only the insert recorded the link."""
    a, b = left["links"], right["links"]
    held = 0
    if same_shot(a.get("after"), right["path"]):
        held = a.get("tail", 0)
    elif same_shot(b.get("before"), left["path"]):
        held = b.get("head", 0)
    if type(held) is not int or held < 0 or held > min(left["frames"], right["frames"]):
        raise ValueError("Invalid H3 overlap. Check the linked clips or disable Saved overlaps.")
    if held:
        removed = left["frames"] - left["end"] + right["start"]
        return max(0, held - removed)
    return min(left["blend"], left["end"] - left["start"] - 1, right["end"] - right["start"] - 1)


def timeline(shots):
    cursor = 0
    for i, shot in enumerate(shots):
        length = shot["end"] - shot["start"]
        overlap = join_length(shots[i - 1], shot) if i else 0
        if length <= 0 or overlap > length or (i and overlap > cursor - shots[i - 1]["offset"]):
            raise ValueError("Trim leaves too few frames for this join. Shorten the trim or disable Saved overlaps.")
        shot["overlap"] = overlap
        shot["offset"] = cursor - overlap
        cursor += length - overlap
    return cursor


def put_clip(target, source, overlap, dissolve):
    """Place a time-first tensor. Centre each dissolve inside the common interval."""
    fade = min(overlap, dissolve)
    if fade < 2:
        fade = 0
    start = (overlap - fade) // 2
    if fade:
        weights = torch.linspace(0, 1, fade, dtype=target.dtype).view(fade, *([1] * (target.ndim - 1)))
        target[start:start + fade].lerp_(source[start:start + fade], weights)
    target[start + fade:].copy_(source[start + fade:])


def fade_edge(data, count, first):
    count = min(count, len(data))
    if count:
        ramp = torch.linspace(0, 1, count, dtype=data.dtype)
        edge = data[:count] if first else data[-count:]
        edge.mul_((ramp if first else ramp.flip(0)).view(count, *([1] * (edge.ndim - 1))))


def assemble(shots, decode, audio_fade, *, write_frames=None):
    """Stream hard cuts to a file or assemble an editable, full-precision VIDEO."""
    if write_frames and any(s["blend"] or s["fade_in"] for s in shots):
        raise ValueError("Streaming H3 cuts only supports saved overlaps.")
    total = timeline(shots)
    frames = waveform = None
    for index, shot in enumerate(shots):
        images, sound = decode(shot["path"])
        rate = int(sound["sample_rate"])
        audio = sound["waveform"].detach().cpu().movedim(-1, 0)
        if waveform is None:
            sample_rate = rate
            size = images.shape[1:]
            if not write_frames:
                frames = torch.empty((total, *size), dtype=images.dtype, device="cpu")
            waveform = torch.empty((round(total * rate / FPS), *audio.shape[1:]), dtype=audio.dtype, device="cpu")
        if sample_rate != rate or waveform.shape[1:] != audio.shape[1:]:
            raise ValueError("H3 clips need matching audio sample rates and channel counts.")
        if images.shape[1:] != size or len(images) < shot["end"]:
            raise ValueError(f"Unexpected H3 video dimensions for {shot['path']}. Check the selected video VAE.")
        start, end = shot["start"], shot["end"]
        offset = shot["offset"]
        stop = offset + end - start
        blend = shots[index - 1]["blend"] if index else 0
        if write_frames:
            # Exactly the same midpoint cuts as put_clip(..., dissolve=0).
            # Keep the audio timeline for crossfades, release each video immediately.
            following = shots[index + 1]["overlap"] if index + 1 < len(shots) else 0
            first_frame = start + shot["overlap"] // 2
            stop_frame = end - following + following // 2
            if stop_frame <= first_frame:
                raise ValueError("Overlapping neighbours leave no frames in this shot.")
            write_frames(images[first_frame:stop_frame], rate, audio.shape[-1])
        else:
            put_clip(frames[offset:stop], images[start:end].detach().cpu(), shot["overlap"], blend)

        # Convert absolute positions, avoiding accumulated rounding drift. H3's
        # 40 Hz audio stream can decode a fraction of a frame short or long.
        first = round(offset * rate / FPS)
        last = round(stop * rate / FPS)
        shared = round((offset + shot["overlap"]) * rate / FPS) - first
        src = round(start * rate / FPS)
        audio = audio[src:src + last - first]
        if len(audio) < last - first:
            audio = torch.cat([audio, audio.new_zeros((last - first - len(audio), *audio.shape[1:]))])
        put_clip(waveform[first:last], audio, shared, round(audio_fade * rate))
        del images, sound, audio

    for shot, field, first in ((shots[0], "fade_in", True), (shots[-1], "blend", False)):
        count = min(shot[field], shot["end"] - shot["start"])
        if frames is not None:
            fade_edge(frames, count, first)
        fade_edge(waveform, round(count * sample_rate / FPS), first)
    return frames, {"waveform": waveform.movedim(0, -1).contiguous(), "sample_rate": sample_rate}
