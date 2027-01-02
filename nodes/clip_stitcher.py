"""
Clip Stitcher Node
Stacks video clips into one.

Each clip keeps the frames from its in point to its out point. Its blend is a
crossfade into the next clip. The last clip's blend fades to black, picture
and audio together.

Whole clips with no fade are passed through as the source files. A cut, a
fade in on the first clip, or a fade out is rendered with ffmpeg into one
video file, so Save Video+ can copy it when Custom encoding is off.
"""

from __future__ import annotations

import json
import os
import subprocess
import uuid
from fractions import Fraction

import av
import folder_paths
from comfy_api.latest import InputImpl

from ..py.minimax_upscale import SELECT, file_choices
from .vace_stitcher import resolve_clip_entry_path


def probe_clip(file_path):
    """fps, size, frame count, codec and whether the file has audio."""
    with av.open(file_path, mode="r") as container:
        stream = container.streams.video[0]
        rate = stream.average_rate or stream.guessed_rate or Fraction(16, 1)
        fps = float(rate)
        codec = stream.codec.canonical_name if stream.codec else ""
        frames = int(stream.frames or 0)
        if frames <= 0 and stream.duration and stream.time_base:
            frames = int(round(float(stream.duration * stream.time_base) * fps))
        audio = next((item for item in container.streams if item.type == "audio"), None)
        sample_rate = 0
        if audio is not None:
            sample_rate = int(getattr(audio, "sample_rate", 0) or getattr(audio, "rate", 0) or audio.codec_context.sample_rate or 0)
        if frames <= 0:
            frames = sum(1 for _ in container.decode(stream))
        return {
            "fps": fps,
            "rate": rate,
            "width": int(stream.codec_context.width or 0),
            "height": int(stream.codec_context.height or 0),
            "frames": frames,
            "codec": codec or "h264",
            "pix_fmt": _pix_fmt(stream),
            "audio": audio is not None,
            "sample_rate": sample_rate or 48000,
        }


def _pix_fmt(stream):
    fmt = getattr(stream, "format", None)
    name = getattr(fmt, "name", None)
    if name:
        return name
    ctx_fmt = getattr(stream.codec_context, "format", None)
    return getattr(ctx_fmt, "name", None) or "yuv420p"


def clip_span(entry, count):
    """[start, end) frames this clip keeps. Trim off, or out_frame 0, runs to the end."""
    if count <= 0:
        return 0, 0
    if not (isinstance(entry, dict) and entry.get("trim")):
        return 0, count
    first = max(0, int(entry.get("in_frame") or 0))
    out = int(entry.get("out_frame") or 0)
    last = count - 1
    stop = last if out <= 0 else min(max(0, out), last)
    return min(first, stop), stop + 1


def blend_frames(entry, fps, fallback):
    """This clip's blend in frames. A missing blend uses the old global value."""
    raw = entry.get("blend") if isinstance(entry, dict) else None
    seconds = float(fallback if raw is None else raw)
    return max(0, int(round(max(0.0, seconds) * float(fps or 0.0))))


def keeps_whole_file(entry):
    """Trim off, or in and out both 0, plays the file as it is stored."""
    if not isinstance(entry, dict) or entry.get("trim") is not True:
        return True
    return int(entry.get("in_frame") or 0) <= 0 and int(entry.get("out_frame") or 0) <= 0


def fade_in_frames(entry, fps):
    """Frames the first clip fades in from black. Missing or zero stays off."""
    raw = entry.get("fade_in") if isinstance(entry, dict) else None
    seconds = 0.0 if raw is None else float(raw)
    return max(0, int(round(max(0.0, seconds) * float(fps or 0.0))))


def can_pass_through(entries, fps, fallback):
    """True when the stack is the source files joined, with nothing mixed or cut."""
    if entries and fade_in_frames(entries[0], fps) > 0:
        return False
    return all(keeps_whole_file(entry) and blend_frames(entry, fps, fallback) == 0 for entry in entries)


def direct_video(paths):
    """A VIDEO Save Video+ can copy when Custom encoding is off."""
    videos = [InputImpl.VideoFromFile(path) for path in paths]
    if len(videos) == 1:
        return videos[0]
    return InputImpl.VideoFromList(videos)


def _fmt_seconds(frames, fps):
    return f"{(int(frames) / float(fps)):.6f}"


def _fmt_fps(fps):
    numerator = getattr(fps, "numerator", None)
    denominator = getattr(fps, "denominator", None)
    if numerator and denominator:
        return f"{numerator}/{denominator}"
    return f"{float(fps):.6f}"


def stitch_filter(segments, fps, pix_fmt, sample_rate):
    """ffmpeg filter_complex for trimmed clips.

    blend on each clip is a frame count: a crossfade into the next clip, or a
    fade to black on the last clip. fade_in on the first clip fades in from
    black. Returns the graph and its video and audio labels.
    """
    if not segments:
        raise ValueError("Need at least 1 clip")
    pix = pix_fmt or "yuv420p"
    rate = int(sample_rate or 48000)
    fps_text = _fmt_fps(fps)
    parts = []
    durations = []
    for index, seg in enumerate(segments):
        start = int(seg["start"])
        end = int(seg["end"])
        kept = end - start
        if kept <= 0:
            raise ValueError("Clip has no frames")
        durations.append(kept)
        parts.append(
            f"[{index}:v]trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS,"
            f"format={pix},setsar=1,fps={fps_text}[v{index}]"
        )
        dur = _fmt_seconds(kept, fps)
        if seg.get("audio"):
            parts.append(
                f"[{index}:a]atrim=start={_fmt_seconds(start, fps)}:end={_fmt_seconds(end, fps)},"
                f"asetpts=PTS-STARTPTS,apad=whole_dur={dur},atrim=0:{dur},"
                f"aformat=sample_fmts=fltp:channel_layouts=stereo:sample_rates={rate}[a{index}]"
            )
        else:
            parts.append(
                f"anullsrc=sample_rate={rate}:channel_layout=stereo,atrim=0:{dur},asetpts=PTS-STARTPTS[a{index}]"
            )

    vlabel = "v0"
    alabel = "a0"
    opening = max(0, min(int(segments[0].get("fade_in") or 0), durations[0]))
    if opening > 0:
        dur = _fmt_seconds(opening, fps)
        parts.append(f"[v0]fade=t=in:st=0:d={dur}:color=black[v0in]")
        parts.append(f"[a0]afade=t=in:st=0:d={dur}[a0in]")
        vlabel, alabel = "v0in", "a0in"
    acc = durations[0]
    for index in range(1, len(segments)):
        blend = max(0, min(int(segments[index - 1]["blend"]), durations[index - 1], durations[index], acc))
        # xfade needs a frame of the current timeline outside the dissolve.
        if blend >= acc:
            blend = acc - 1
        if blend >= durations[index]:
            blend = durations[index] - 1
        out_v = f"vx{index}"
        out_a = f"ax{index}"
        if blend <= 0:
            parts.append(f"[{vlabel}][v{index}]concat=n=2:v=1:a=0[{out_v}]")
            parts.append(f"[{alabel}][a{index}]concat=n=2:v=0:a=1[{out_a}]")
            acc += durations[index]
        else:
            fade = _fmt_seconds(blend, fps)
            offset = _fmt_seconds(acc - blend, fps)
            parts.append(f"[{vlabel}][v{index}]xfade=transition=fade:duration={fade}:offset={offset}[{out_v}]")
            parts.append(f"[{alabel}][a{index}]acrossfade=d={fade}:c1=tri:c2=tri[{out_a}]")
            acc = acc + durations[index] - blend
        vlabel = out_v
        alabel = out_a

    fade_frames = max(0, min(int(segments[-1]["blend"]), durations[-1], acc))
    if fade_frames > 0:
        parts.append(
            f"[{vlabel}]fade=t=out:st={_fmt_seconds(acc - fade_frames, fps)}:d={_fmt_seconds(fade_frames, fps)}:color=black[vout]"
        )
        parts.append(
            f"[{alabel}]afade=t=out:st={_fmt_seconds(acc - fade_frames, fps)}:d={_fmt_seconds(fade_frames, fps)}[aout]"
        )
        vlabel, alabel = "vout", "aout"
    return ";".join(parts), vlabel, alabel


def output_encode(codec, pix_fmt):
    """Container suffix and ffmpeg codec args matching the source picture."""
    name = (codec or "h264").lower()
    pix = pix_fmt or "yuv420p"
    audio = ["-c:a", "aac", "-b:a", "192k"]
    if name == "prores":
        pix = pix if pix.startswith("yuv") else "yuv422p10le"
        return ".mov", ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", pix, *audio]
    if name in ("hevc", "h265"):
        return ".mp4", ["-c:v", "libx265", "-crf", "16", "-preset", "fast", "-pix_fmt", pix, "-tag:v", "hvc1", "-x265-params", "log-level=error", *audio]
    if name == "av1":
        return ".mp4", ["-c:v", "libsvtav1", "-crf", "16", "-pix_fmt", pix, *audio]
    if name in ("vp9", "vp8"):
        return ".webm", ["-c:v", "libvpx-vp9", "-crf", "16", "-b:v", "0", "-pix_fmt", pix, "-c:a", "libopus", "-b:a", "128k"]
    video = ["-c:v", "libx264", "-crf", "16", "-preset", "fast", "-pix_fmt", pix]
    if "444" in pix:
        video += ["-profile:v", "high444"]
    elif "422" in pix:
        video += ["-profile:v", "high422"]
    elif "10" in pix or "12" in pix:
        video += ["-profile:v", "high10"]
    return ".mp4", video + audio


def render_stitch(paths, segments, fps, pix_fmt, sample_rate, codec):
    """Render cuts and fades to one file. The frames are not held in memory."""
    graph, vlabel, alabel = stitch_filter(segments, fps, pix_fmt, sample_rate)
    suffix, encode = output_encode(codec, pix_fmt)
    if suffix in (".mp4", ".mov"):
        encode = [*encode, "-movflags", "+faststart"]
    folder = folder_paths.get_temp_directory()
    os.makedirs(folder, exist_ok=True)
    target = os.path.join(folder, f"clipstitch_{uuid.uuid4().hex}{suffix}")
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    for path in paths:
        cmd += ["-i", path]
    cmd += ["-filter_complex", graph, "-map", f"[{vlabel}]", "-map", f"[{alabel}]", *encode, target]
    print(f"[Clip Stitcher] Rendering {len(paths)} clip(s) with ffmpeg")
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0 or not os.path.isfile(target) or os.path.getsize(target) <= 0:
        if os.path.isfile(target):
            os.remove(target)
        detail = (result.stderr or result.stdout or "ffmpeg failed").strip()
        raise RuntimeError(detail)
    return target


def latent_shot(path):
    """Read only the header for both the trim editor and the renderer."""
    from safetensors import safe_open
    from ..py.h3_stitch import FPS
    from .save_video import _latent_recipe, _latent_video_details

    with safe_open(path, framework="pt", device="cpu") as handle:
        tags = handle.metadata() or {}
        keys = set(handle.keys())
        if not {"latent_tensor", "samples.1"} <= keys:
            raise ValueError(f"Expected a saved H3 audio/video latent in {path}.")
        shape = handle.get_slice("latent_tensor").get_shape()
    native = _latent_video_details({}, {}, video_shape=shape).get("minimax")
    if not native or shape[0] != 1:
        raise ValueError(f"Expected a single MiniMax H3 latent in {path}.")
    count = native["frame_count"]
    # Video-only upscales may have padded the last few frames for H3.
    saved = _latent_video_details(tags, {}).get("video")
    if saved and saved["fps"] == FPS and 0 <= count - saved["frame_count"] < 17:
        count = saved["frame_count"]
    recipe = _latent_recipe(path, tags) or {}
    links = recipe.get("h3_continuity")
    return {"path": path, "frames": count, "size": shape[-2:], "start": 0, "end": count,
            "links": links if isinstance(links, dict) else {}}


def latent_cuts(entries):
    from ..py.h3_stitch import FPS, saved_spans
    from safetensors import SafetensorError

    rows, enabled = [], []
    for entry in entries:
        stem = os.path.splitext(resolve_clip_entry_path(entry))[0]
        path = stem + ".latent"
        try:
            shot = latent_shot(path)
        except (OSError, ValueError, SafetensorError):
            rows.append({"missing": True, "path": path})
            if entry.get("enabled", True):
                enabled.append(None)
            continue
        preview = next((stem + ext for ext in (".mp4", ".mov", ".webm", ".avi")
                        if os.path.isfile(stem + ext)), None)
        rows.append({"path": path, "frames": shot["frames"], "fps": FPS, "preview": preview,
                     "start": 0, "end": shot["frames"]})
        if entry.get("enabled", True):
            enabled.append((shot, rows[-1]))

    # A missing file breaks continuity. A disabled row is skipped entirely.
    group = []
    for item in [*enabled, None]:
        if item:
            group.append(item)
        elif group:
            spans = saved_spans([shot for shot, row in group])
            for (_, row), span in zip(group, spans):
                row.update(span)
            group.clear()
    return rows


def stitch_latents(paths, entries, fallback, video_vae, audio_vae, *, write_frames=None):
    import nodes
    from comfy_extras.nodes_audio import VAEDecodeAudio
    from comfy_extras.nodes_video import CreateVideo
    from ..py.h3_continuity import streams
    from ..py.h3_stitch import FPS, assemble, edit_spans
    from .save_video import _read_latent_file

    if not all(name and name != SELECT for name in (video_vae, audio_vae)):
        raise ValueError("Select both MiniMax H3 VAEs in Clip Stitcher.")
    shots, edits = [], []
    size = None
    for path, entry in zip(paths, entries):
        shot = latent_shot(path)
        if size is not None and size != shot["size"]:
            raise ValueError(f"Clip resolution mismatch in {path}. Use drafts or upscales of the same size.")
        size = shot["size"]
        shot.update(blend=blend_frames(entry, FPS, fallback), fade_in=fade_in_frames(entry, FPS))
        shots.append(shot)
        edit = entry.get("h3_trim")
        if not isinstance(edit, dict) and entry.get("trim"):
            start, end = clip_span(entry, shot["frames"])
            edit = {"start": start, "end": end}
        edits.append(edit if isinstance(edit, dict) else {})

    if not write_frames:
        edit_spans(shots, edits)

    video_decoder, = nodes.VAELoader().load_vae(video_vae)
    audio_decoder, = nodes.VAELoader().load_vae(audio_vae)

    def decode(path):
        samples = _read_latent_file(path, references=())[0]
        streams(samples)
        frames, = nodes.VAEDecode().decode(video_decoder, samples)
        audio, = VAEDecodeAudio.execute(audio_decoder, samples).result
        return frames, audio

    images, sound = assemble(shots, decode, 0.12, write_frames=write_frames)
    if write_frames:
        return sound
    video, = CreateVideo.execute(images, FPS, audio=sound, bit_depth=10).result
    return video


class ClipStitcher:
    """Merge video clips into one with optional cross-dissolve blending."""

    @classmethod
    def INPUT_TYPES(cls):
        vaes = folder_paths.get_filename_list("vae")
        return {
            "required": {
                "source_folder": (["input", "output"], {
                    "tooltip": "Select which folder to browse clips from.",
                }),
                "clip_list": ("STRING", {
                    "default": "[]",
                    "multiline": False,
                    "tooltip": "JSON list of clips (managed by the UI browser widget).",
                }),
                # Kept so a workflow saved with the old length row still loads.
                # The stack editor stores each clip's trim and blend in clip_list.
                "clip_duration": ("FLOAT", {
                    "default": 5.0,
                    "min": 0.0,
                    "max": 600.0,
                    "step": 0.05,
                    "tooltip": "Unused. Each clip's in and out points set its length.",
                }),
                "blend_duration": ("FLOAT", {
                    "default": 0.0,
                    "min": 0.0,
                    "max": 60.0,
                    "step": 0.05,
                    "tooltip": "Blend used for a clip that has none of its own.",
                }),

            },
            "optional": {
                "source_mode": (["Video", "H3 latents"], {"default": "Video"}),
                "video_vae": file_choices("video_vae", vaes),
                "audio_vae": file_choices("audio_vae", vaes),
                # Hidden placeholders keep older workflows' widget positions.
                "saved_overlaps": ("BOOLEAN", {"default": True}),
                "audio_fade": ("FLOAT", {"default": 0.12, "min": 0.0, "max": 5.0, "step": 0.01}),
                "filter_h3": ("BOOLEAN", {"default": True}),
            },
        }

    RETURN_TYPES = ("VIDEO",)
    RETURN_NAMES = ("video",)
    FUNCTION = "execute"
    OUTPUT_NODE = True
    CATEGORY = "FBnodes/Video"
    DESCRIPTION = (
        "Stack clips into one video. Trim each clip, then crossfade it into the next. "
        "The last clip's blend fades to black, picture and audio. "
        "H3 latents start with editable frame cuts from matching Before and After links."
    )

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def execute(self, source_folder, clip_list, clip_duration, blend_duration,
                source_mode="Video", video_vae=None, audio_vae=None, saved_overlaps=True, audio_fade=0.12,
                filter_h3=True):
        try:
            entries = json.loads(clip_list) if isinstance(clip_list, str) else clip_list
        except (json.JSONDecodeError, TypeError):
            entries = []

        if not isinstance(entries, list):
            entries = []

        enabled = [entry for entry in entries if isinstance(entry, dict) and entry.get("enabled", True)]
        if len(enabled) < 1:
            raise ValueError("Need at least 1 enabled clip. Use the Browse button to add clips.")

        clip_files = []
        for entry in enabled:
            full = resolve_clip_entry_path(entry, source_folder)
            if full and source_mode == "H3 latents":
                full = os.path.splitext(full)[0] + ".latent"
            elif full and full.lower().endswith(".latent"):
                raise ValueError("Select H3 latents to decode the .latent files in this list.")
            if not full or not os.path.isfile(full):
                raise FileNotFoundError(f"Clip not found: {full or entry}")
            clip_files.append(full)

        if source_mode == "H3 latents":
            return (stitch_latents(clip_files, enabled, blend_duration, video_vae, audio_vae),)

        ext0 = os.path.splitext(clip_files[0])[1].lower()
        if ext0 not in (".mp4", ".webm", ".mov", ".avi"):
            raise ValueError(f"Unsupported file type: {ext0}. Only video files (.mp4, .webm, .mov, .avi) are supported.")

        infos = [probe_clip(path) for path in clip_files]
        first = infos[0]
        for path, info in zip(clip_files, infos):
            ext = os.path.splitext(path)[1].lower()
            if ext != ext0:
                raise ValueError(f"Clip format mismatch: {os.path.basename(clip_files[0])} is {ext0} but {os.path.basename(path)} is {ext}.")
            if abs(info["fps"] - first["fps"]) > 0.01:
                raise ValueError(f"Clip fps mismatch: {os.path.basename(clip_files[0])} is {first['fps']:.3f} but {os.path.basename(path)} is {info['fps']:.3f}.")
            if info["width"] != first["width"] or info["height"] != first["height"]:
                raise ValueError(
                    f"Clip resolution mismatch: {os.path.basename(clip_files[0])} is {first['width']}x{first['height']} "
                    f"but {os.path.basename(path)} is {info['width']}x{info['height']}."
                )

        fps = float(first["fps"] or 16.0)
        print(f"[Clip Stitcher] {len(clip_files)} clips @ {fps:.3f} fps, {first['width']}x{first['height']}")

        # Nothing was cut or mixed, so the original files go out as the video.
        # Save Video+ then copies them when Custom encoding is off.
        if can_pass_through(enabled, fps, blend_duration):
            print(f"[Clip Stitcher] Passing {len(clip_files)} clip(s) through without re-encoding")
            return (direct_video(clip_files),)

        segments = []
        for entry, info in zip(enabled, infos):
            if info["frames"] <= 0:
                raise ValueError(f"Clip has no frames: {entry.get('file')}")
            start, end = clip_span(entry, info["frames"])
            if end <= start:
                raise ValueError(f"Clip has no frames: {entry.get('file')}")
            segments.append({
                "start": start,
                "end": end,
                "blend": blend_frames(entry, fps, blend_duration),
                "fade_in": fade_in_frames(entry, fps) if not segments else 0,
                "audio": info["audio"],
            })

        sample_rate = next((info["sample_rate"] for info in infos if info["audio"]), 48000)
        target = render_stitch(clip_files, segments, first["rate"], first["pix_fmt"], sample_rate, first["codec"])
        return (InputImpl.VideoFromFile(target),)
