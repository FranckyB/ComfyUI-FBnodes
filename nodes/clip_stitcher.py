"""
Clip Stitcher Node
Stacks video clips into one.

Each clip keeps the frames from its in point to its out point. Its blend is a
crossfade into the next clip. The last clip's blend fades to black, picture
and audio together.

Reuses the VACE Stitcher's video/audio loading helpers.
"""

from __future__ import annotations

import json
import os

import torch
import av

from comfy_api.latest import InputImpl

from .vace_stitcher import (
    load_video_file,
    load_video_audio,
    resolve_clip_entry_path,
    _to_stereo_waveform,
    _resample_waveform_linear,
)


def _probe_video(file_path: str):
    """Return (fps, width, height, frame_count) for a video file."""
    with av.open(file_path, mode='r') as container:
        stream = container.streams.video[0]
        fps = 0.0
        if stream.average_rate:
            fps = float(stream.average_rate)
        elif stream.guessed_rate:
            fps = float(stream.guessed_rate)
        width = int(stream.codec_context.width or 0)
        height = int(stream.codec_context.height or 0)
        return fps, width, height


def _extract_audio_window(payload, start_frame: int, end_frame: int, samples_per_frame: float, seg_samples: int) -> torch.Tensor:
    """Extract audio samples matching [start_frame, end_frame), padding with silence."""
    start_sample = int(round(start_frame * samples_per_frame))
    end_sample = int(round(end_frame * samples_per_frame))
    if payload is None or "waveform" not in payload:
        return torch.zeros((1, 2, seg_samples), dtype=torch.float32)
    w = payload["waveform"]
    channels = w.shape[-2]
    total = w.shape[-1]
    if start_sample >= total:
        return torch.zeros((1, channels, seg_samples), dtype=w.dtype, device=w.device)
    if end_sample <= 0:
        return torch.zeros((1, channels, seg_samples), dtype=w.dtype, device=w.device)
    pre_pad = max(0, -start_sample)
    post_pad = max(0, end_sample - total)
    s = max(0, start_sample)
    e = min(total, end_sample)
    chunk = w[..., s:e]
    if pre_pad > 0:
        chunk = torch.cat([torch.zeros((1, channels, pre_pad), dtype=w.dtype, device=w.device), chunk], dim=-1)
    if post_pad > 0:
        chunk = torch.cat([chunk, torch.zeros((1, channels, post_pad), dtype=w.dtype, device=w.device)], dim=-1)
    # Trim/pad to exact seg_samples length.
    if chunk.shape[-1] > seg_samples:
        chunk = chunk[..., :seg_samples]
    elif chunk.shape[-1] < seg_samples:
        chunk = torch.nn.functional.pad(chunk, (0, seg_samples - chunk.shape[-1]))
    return chunk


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


def can_pass_through(entries, fps, fallback):
    """True when the stack is the source files joined, with nothing mixed or cut."""
    return all(keeps_whole_file(entry) and blend_frames(entry, fps, fallback) == 0 for entry in entries)


def direct_video(paths):
    """A VIDEO Save Video+ can copy when Custom encoding is off."""
    videos = [InputImpl.VideoFromFile(path) for path in paths]
    if len(videos) == 1:
        return videos[0]
    return InputImpl.VideoFromList(videos)


class ClipStitcher:
    """Merge video clips into one with optional cross-dissolve blending."""

    @classmethod
    def INPUT_TYPES(cls):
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
        }

    RETURN_TYPES = ("VIDEO",)
    RETURN_NAMES = ("video",)
    FUNCTION = "execute"
    OUTPUT_NODE = True
    CATEGORY = "FBnodes/Video"
    DESCRIPTION = (
        "Stack clips into one video. Trim each clip, then crossfade it into the next. "
        "The last clip's blend fades to black, picture and audio."
    )

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def execute(self, source_folder, clip_list, clip_duration, blend_duration):
        # ── Parse clip list and resolve paths ──
        try:
            entries = json.loads(clip_list) if isinstance(clip_list, str) else clip_list
        except (json.JSONDecodeError, TypeError):
            entries = []

        if not isinstance(entries, list):
            entries = []

        enabled = [e for e in entries if isinstance(e, dict) and e.get("enabled", True)]
        if len(enabled) < 1:
            raise ValueError("Need at least 1 enabled clip. Use the Browse button to add clips.")

        clip_files = []
        for entry in enabled:
            full = resolve_clip_entry_path(entry, source_folder)
            if not full or not os.path.isfile(full):
                raise FileNotFoundError(f"Clip not found: {full or entry}")
            clip_files.append(full)

        # ── Validate compatibility (format/fps/resolution) ──
        ext0 = os.path.splitext(clip_files[0])[1].lower()
        if ext0 not in ('.mp4', '.webm', '.mov', '.avi'):
            raise ValueError(f"Unsupported file type: {ext0}. Only video files (.mp4, .webm, .mov, .avi) are supported.")

        fps0, w0, h0 = _probe_video(clip_files[0])
        for f in clip_files[1:]:
            ext = os.path.splitext(f)[1].lower()
            if ext != ext0:
                raise ValueError(f"Clip format mismatch: {os.path.basename(clip_files[0])} is {ext0} but {os.path.basename(f)} is {ext}.")
            fps, w, h = _probe_video(f)
            if abs(fps - fps0) > 0.01:
                raise ValueError(f"Clip fps mismatch: {os.path.basename(clip_files[0])} is {fps0:.3f} but {os.path.basename(f)} is {fps:.3f}.")
            if w != w0 or h != h0:
                raise ValueError(f"Clip resolution mismatch: {os.path.basename(clip_files[0])} is {w0}x{h0} but {os.path.basename(f)} is {w}x{h}.")

        fps = float(fps0 or 16.0)
        print(f"[Clip Stitcher] {len(clip_files)} clips @ {fps:.3f} fps, {w0}x{h0}")

        # Nothing was cut or mixed, so the original files go out as the video.
        # Save Video+ then copies them when Custom encoding is off.
        if can_pass_through(enabled, fps, blend_duration):
            print(f"[Clip Stitcher] Passing {len(clip_files)} clip(s) through without re-encoding")
            return (direct_video(clip_files),)

        # ── Load clip pixels ──
        clip_pixels = [load_video_file(f) for f in clip_files]  # each (T, H, W, 3) float32

        # ── Load + normalize clip audio ──
        clip_audio = []
        first_audio_sr = None
        for f in clip_files:
            waveform, sample_rate = load_video_audio(f)
            if waveform is None:
                clip_audio.append(None)
                continue
            if first_audio_sr is None:
                first_audio_sr = int(sample_rate)
            clip_audio.append({"waveform": waveform.to(torch.float32).contiguous(), "sample_rate": int(sample_rate)})

        target_sr = int(first_audio_sr or 44100)
        for i, payload in enumerate(clip_audio):
            if payload is None:
                continue
            w = payload["waveform"]
            sr = int(payload["sample_rate"])
            if sr != target_sr:
                w = _resample_waveform_linear(w, sr, target_sr)
            clip_audio[i] = {"waveform": _to_stereo_waveform(w).contiguous(), "sample_rate": target_sr}

        # Each clip contributes its trimmed window. Its blend overlaps the next
        # clip; the last blend fades that clip out to black.
        samples_per_frame = target_sr / fps
        segments = []
        audio_segments = []
        blends = []
        for entry, pixels, payload in zip(enabled, clip_pixels, clip_audio):
            start, end = clip_span(entry, int(pixels.shape[0]))
            if end <= start:
                raise ValueError(f"Clip has no frames: {entry.get('file')}")
            segments.append(pixels[start:end])
            seg_samples = max(1, int(round((end - start) * samples_per_frame)))
            audio_segments.append(_extract_audio_window(payload, start, end, samples_per_frame, seg_samples))
            blends.append(blend_frames(entry, fps, blend_duration))

        images = segments[0]
        for i in range(1, len(segments)):
            nxt = segments[i]
            n = min(blends[i - 1], segments[i - 1].shape[0], nxt.shape[0], images.shape[0])
            if n <= 0:
                images = torch.cat([images, nxt], dim=0)
                continue
            alpha = torch.linspace(0.0, 1.0, n, dtype=images.dtype, device=images.device).view(n, 1, 1, 1)
            mixed = (1.0 - alpha) * images[-n:] + alpha * nxt[:n]
            images = torch.cat([images[:-n], mixed, nxt[n:]], dim=0)

        fade = min(blends[-1], segments[-1].shape[0], images.shape[0])
        if fade > 0:
            ramp = torch.zeros(fade, dtype=images.dtype, device=images.device) if fade == 1 else torch.linspace(1.0, 0.0, fade, dtype=images.dtype, device=images.device)
            images = torch.cat([images[:-fade], images[-fade:] * ramp.view(fade, 1, 1, 1)], dim=0)

        audio_w = audio_segments[0]
        for i in range(1, len(audio_segments)):
            nxt = audio_segments[i]
            frames = min(blends[i - 1], segments[i - 1].shape[0], segments[i].shape[0])
            n = min(int(round(frames * samples_per_frame)), audio_w.shape[-1], nxt.shape[-1])
            if n <= 0:
                audio_w = torch.cat([audio_w, nxt], dim=-1)
                continue
            alpha = torch.linspace(0.0, 1.0, n, dtype=audio_w.dtype, device=audio_w.device).view(1, 1, n)
            mixed = (1.0 - alpha) * audio_w[..., -n:] + alpha * nxt[..., :n]
            audio_w = torch.cat([audio_w[..., :-n], mixed, nxt[..., n:]], dim=-1)
        fade_samples = min(int(round(fade * samples_per_frame)), audio_w.shape[-1])
        if fade_samples > 0:
            ramp = torch.zeros(fade_samples, dtype=audio_w.dtype, device=audio_w.device) if fade_samples == 1 else torch.linspace(1.0, 0.0, fade_samples, dtype=audio_w.dtype, device=audio_w.device)
            audio_w = torch.cat([audio_w[..., :-fade_samples], audio_w[..., -fade_samples:] * ramp.view(1, 1, fade_samples)], dim=-1)
        audio_out = {"waveform": audio_w.contiguous(), "sample_rate": target_sr}

        # ── Build the output VIDEO at 10-bit via ComfyUI's CreateVideo ──
        video = self._create_video(images, fps, audio_out)

        return (video,)

    @staticmethod
    def _create_video(images, fps, audio_out):
        """Build a VIDEO from frames/audio at 10-bit using ComfyUI's CreateVideo node."""
        try:
            import nodes as comfy_nodes
            cls = comfy_nodes.NODE_CLASS_MAPPINGS.get("CreateVideo")
            if cls is None:
                raise RuntimeError("CreateVideo node not available")
            out = cls.execute(images=images, fps=float(fps), audio=audio_out, bit_depth=10)
            return out.result[0] if hasattr(out, "result") else out[0]
        except Exception as e:
            raise RuntimeError(f"[Clip Stitcher] Could not build output video: {e}") from e
