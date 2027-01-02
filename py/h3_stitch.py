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


def join_plan(left, right):
    """Return the shared duration and the first incoming frame inside it."""
    a, b = left["links"], right["links"]
    after = same_shot(a.get("after"), right["path"])
    before = same_shot(b.get("before"), left["path"])
    # Both sides can name one another after retakes. The new take points
    # to the actual selected folder, while the older take names a past one.
    if after and before:
        folders = b.get("folders")
        folder = folders.get("before") if isinstance(folders, dict) else None
        if isinstance(folder, str) and Path(left["path"]).parent.as_posix().endswith("/" + folder):
            after = False
    if after or before:
        links, edge = (a, "tail") if after else (b, "head")
        held = links.get(edge, 0)
        placement = links.get(edge + "_redraw")
        redraw = 17 if placement else 0
        if (type(held) is not int or held < 0 or placement not in (None, "First 17", "Last 17")
                or held + redraw > min(left["frames"], right["frames"])):
            raise ValueError("Invalid H3 overlap. Check the linked clips.")
        if held:
            removed = left["frames"] - left["end"] + right["start"]
            overlap = max(0, held + redraw - removed)
            # H3 blends adjacent decode windows at the edges of the hold.
            # Cut halfway through the remaining held frames, excluding redraws,
            # so the incoming clip plays its own transition into new motion.
            first = (17 if placement == "First 17" else 0) - right["start"]
            last = min(overlap, max(0, first + held))
            first = min(overlap, max(0, first))
            return overlap, (first + last) // 2
    return 0, 0


def saved_spans(shots):
    """Split each complete hold at the Batch cut. End points are exclusive."""
    spans = [{"start": 0, "end": shot["frames"]} for shot in shots]
    for i in range(1, len(shots)):
        overlap, cut = join_plan(shots[i - 1], shots[i])
        spans[i - 1]["end"] -= overlap - cut
        spans[i]["start"] = cut
    return spans


def edit_spans(shots, edits):
    """Apply Clip Stitcher overrides once, leaving untouched joins to Batch assembly."""
    if not any(edits) and not any(shot["blend"] for shot in shots[:-1]):
        return  # Identical to Batch, including audio across back-to-back holds.
    defaults = saved_spans(shots)
    for shot, span, edit in zip(shots, defaults, edits):
        end = min(shot["frames"], max(1, int(edit.get("end", span["end"]))))
        start = max(0, int(edit.get("start", span["start"])))
        # A new neighbour can move an automatic point past a manual one.
        # Give the edited edge priority and keep at least one frame.
        start = min(start, shot["frames"] - 1)
        if "end" in edit:
            start = min(start, end - 1)
        shot.update(start=start, end=max(start + 1, end))

    lengths = [shot["end"] - shot["start"] for shot in shots]
    for i in range(1, len(shots)):
        left, right = shots[i - 1], shots[i]
        # Keep the full overlap for the original audio crossfade only if both
        # visible cut points still match. A manual join uses the exact bounds.
        shared = left["frames"] - defaults[i - 1]["end"] + defaults[i]["start"]
        if (not left["blend"] and left["end"] == defaults[i - 1]["end"]
                and right["start"] == defaults[i]["start"]
                and min(left["frames"] - left["start"], right["end"]) >= shared):
            left["end"] = left["frames"]
            right["start"] = 0
        else:
            right["dissolve"] = max(0, min(left["blend"], lengths[i - 1] - 1, lengths[i] - 1))


def timeline(shots):
    cursor = 0
    for i, shot in enumerate(shots):
        length = shot["end"] - shot["start"]
        if "dissolve" in shot:
            overlap, cut = shot["dissolve"], 0
        else:
            overlap, cut = join_plan(shots[i - 1], shot) if i else (0, 0)
        if length <= 0 or overlap > length or (i and overlap > cursor - shots[i - 1]["offset"]):
            raise ValueError("Trim leaves too few frames for this join. Shorten the trim.")
        shot["overlap"] = overlap
        shot["cut"] = cut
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
    """Stream to a file or assemble an editable, full-precision VIDEO."""
    if write_frames and (shots[-1]["blend"] or shots[0]["fade_in"]):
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
        cut = shot["cut"]
        if write_frames:
            following = shots[index + 1] if index + 1 < len(shots) else None
            first_frame = start + cut
            stop_frame = end - (following["overlap"] - following["cut"] if following else 0)
            if stop_frame <= first_frame:
                raise ValueError("Overlapping neighbours leave no frames in this shot.")
            write_frames(images[first_frame:stop_frame], rate, audio.shape[-1])
        else:
            blend = shot.get("dissolve", 0)
            if blend:
                weights = torch.linspace(0, 1, blend + 2, dtype=frames.dtype)[1:-1]
                frames[offset:offset + blend].lerp_(images[start:start + blend].detach().cpu(),
                                                    weights.view(blend, 1, 1, 1))
            skip = cut + blend
            frames[offset + skip:stop].copy_(images[start + skip:end].detach().cpu())

        # Convert absolute positions, avoiding accumulated rounding drift. H3's
        # 40 Hz audio stream can decode a fraction of a frame short or long.
        first = round(offset * rate / FPS)
        last = round(stop * rate / FPS)
        shared = round((offset + shot["overlap"]) * rate / FPS) - first
        src = round(start * rate / FPS)
        audio = audio[src:src + last - first]
        if len(audio) < last - first:
            audio = torch.cat([audio, audio.new_zeros((last - first - len(audio), *audio.shape[1:]))])
        put_clip(waveform[first:last], audio, shared, shared if shot.get("dissolve") else round(audio_fade * rate))
        del images, sound, audio

    for shot, field, first in ((shots[0], "fade_in", True), (shots[-1], "blend", False)):
        count = min(shot[field], shot["end"] - shot["start"])
        if frames is not None:
            fade_edge(frames, count, first)
        fade_edge(waveform, round(count * sample_rate / FPS), first)
    return frames, {"waveform": waveform.movedim(0, -1).contiguous(), "sample_rate": sample_rate}
