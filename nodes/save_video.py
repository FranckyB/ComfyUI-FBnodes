"""
Save Video+ Node
A custom node that saves videos with H.264 or H.265 (HEVC) codec with quality control.
Based on ComfyUI's built-in SaveVideo node but with added H.265 codec and CRF quality options.
"""

from __future__ import annotations

import os
import re
import sys
import av
import json
import math
import torch
import safetensors.torch
import folder_paths
import comfy.utils
from fractions import Fraction
from functools import lru_cache
import subprocess
from comfy.cli_args import args
from aiohttp import web

import server
from comfy_api.latest import InputImpl

from .save_image import expand_name_tokens


def _get_cpu_encoder(codec: str) -> str:
    cpu_codec_map = {
        "h264": "libx264",
        "h265": "libx265",
    }
    return cpu_codec_map.get(codec, "libx264")


def _get_nvidia_encoder(codec: str) -> str:
    nvidia_codec_map = {
        "h264": "h264_nvenc",
        "h265": "hevc_nvenc",
    }
    return nvidia_codec_map.get(codec, "h264_nvenc")


def _log(message: str):
    print(f"[SaveVideoPlus] {message}")


def _native_target(video) -> tuple[str, int | None]:
    """Custom encoding off saves through ComfyUI's own encoder, which honours Create Video's
    bit depth, color space, chroma and codec. Returns the extension and CRF:
    unencoded video gets CRF 16 (H.264, 4:2:0 unless set); an encoded one
    keeps its stream, in a .mov when it is ProRes."""
    if isinstance(video, InputImpl.VideoFromComponents):
        return "mp4", 16
    with av.open(video.get_stream_source()) as container:
        prores = container.streams.video[0].codec.canonical_name == "prores"
    return ("mov" if prores else "mp4"), None


def _native_metadata(metadata_dict: dict) -> dict:
    """ComfyUI's encoder JSON-encodes every value; values already held as JSON
    text are decoded first so they are not encoded twice."""
    decoded = {}
    for key, value in metadata_dict.items():
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                pass
        decoded[key] = value
    return decoded


def _temp_preview_path(filename_prefix: str) -> str:
    """Where a preview (Save off) goes: the name after the last /, in temp,
    then _00001, _00002 … when taken."""
    temp_dir = folder_paths.get_temp_directory()
    os.makedirs(temp_dir, exist_ok=True)
    base_filename = os.path.basename(filename_prefix)
    file = f"{base_filename}.mp4"
    if os.path.exists(os.path.join(temp_dir, file)):
        pattern = re.compile(rf"^{re.escape(base_filename)}_?(\d+)\.mp4$")
        existing_counters = [int(match.group(1)) for match in map(pattern.match, os.listdir(temp_dir)) if match]
        file = f"{base_filename}_{max(existing_counters, default=0) + 1:05}.mp4"
    return os.path.join(temp_dir, file)


def _browser_playable(path: str) -> bool:
    """Browsers play 8-bit 4:2:0 H.264 and AV1; anything else needs a preview copy."""
    with av.open(path) as container:
        stream = container.streams.video[0]
        return stream.codec.canonical_name == "av1" or (stream.codec.canonical_name == "h264" and stream.format.name == "yuv420p")


# Channel-count -> latent format, scoped to the model families these tools
# target (Wan / LTX / MiniMax). Within this set the channel counts are
# unambiguous for video latents, so the tag is reliable. Anything outside this
# table is left untagged rather than guessed.
_KNOWN_VIDEO_LATENT_CHANNELS = {
    24: "MiniMaxH3",   # MiniMax H3 / Hailuo video (24ch)
    16: "Wan",         # Wan 2.1 / 2.2 video (16ch)
    128: "LTX",        # LTX / LTXV video (128ch)
}


def _detect_latent_format_name(tensor):
    """
    Infer the latent format family from a latent tensor's channel count.

    Latent dicts don't carry their format. Since these tools only target
    Wan / LTX / MiniMax, we match the channel dimension of video (5D) latents
    against that known set. Returns the family name (e.g. 'MiniMaxH3', 'Wan',
    'LTX') or None if the tensor isn't a recognized video latent.

    Accepts ComfyUI's NestedTensor wrapper (AV latents) - uses the first
    (video) part for channel detection.
    """
    if _is_comfy_nested_tensor(tensor):
        tensor = tensor.tensors[0] if tensor.tensors else None
    if not torch.is_tensor(tensor) or tensor.ndim != 5:
        return None
    return _KNOWN_VIDEO_LATENT_CHANNELS.get(tensor.shape[1])


def _is_comfy_nested_tensor(value):
    """Detect ComfyUI's comfy.nested_tensor.NestedTensor wrapper.

    It's a plain Python class (NOT a torch.Tensor) holding a list of tensors in
    .tensors, with .is_nested = True. torch.is_tensor() returns False for it, so
    it must be detected by shape, not type.
    """
    return (
        getattr(value, "is_nested", False) is True
        and isinstance(getattr(value, "tensors", None), (list, tuple))
    )


def _flatten_latent_tensors(latent, prefix=""):
    """
    Recursively collect tensors from a LATENT-style dict.

    Most latents are flat ({"samples": tensor, ...}), but some models wrap the
    tensors in nested dicts/objects, and ComfyUI's samplers can hand back a
    NestedTensor wrapper. This walks nested dicts and unwraps NestedTensor so any
    latent layout can be saved, using dotted keys for nested entries.
    """
    tensors = {}
    for key, value in latent.items():
        if not isinstance(key, str):
            continue
        full_key = f"{prefix}{key}"
        if torch.is_tensor(value):
            tensors[full_key] = value
        elif _is_comfy_nested_tensor(value):
            inner = [t for t in value.tensors if torch.is_tensor(t)]
            if len(inner) == 1:
                # Common case: a single-sample batch - keep the plain key.
                tensors[full_key] = inner[0]
            else:
                for i, t in enumerate(inner):
                    tensors[f"{full_key}.{i}"] = t
        elif isinstance(value, dict):
            tensors.update(_flatten_latent_tensors(value, prefix=f"{full_key}."))
    return tensors


def _latent_to_file_tensors(latent):
    """
    Convert a LATENT-style dict to a safetensors-compatible tensor dict.

    Preserves all top-level tensor keys (for richer formats like LTX), while
    also writing legacy keys expected by older loaders when possible.
    """
    if not isinstance(latent, dict):
        raise TypeError("Latent input must be a dict")

    # Collect tensors, recursing into nested dicts (some models wrap samples).
    tensor_payload = _flatten_latent_tensors(latent)

    if not tensor_payload:
        keys_desc = ", ".join(f"{k}={type(v).__name__}" for k, v in latent.items())
        raise ValueError(
            "Latent dict does not contain any tensor fields "
            f"(top-level entries: {keys_desc or 'none'})"
        )

    # Pick a single primary tensor. Core's LoadLatent reads 'latent_tensor', and
    # our _latent_from_file_tensors accepts either, so we store the big buffer ONCE
    # under 'samples' and do NOT also duplicate it under 'latent_tensor' (two copies
    # would double file size, and aliasing the same buffer trips safetensors'
    # shared-memory error). We normalise to a contiguous 'samples' entry.
    primary_key = None
    for candidate in ("samples", "latent_tensor"):
        if candidate in tensor_payload:
            primary_key = candidate
            break
    if primary_key is None:
        preferred = ("latents", "latent", "video_latent", "video", "z", "samples.0")
        primary_key = next((k for k in preferred if k in tensor_payload), next(iter(tensor_payload)))
        _log(f"LATENT input missing 'samples'; using '{primary_key}' as primary latent tensor")

    # Drop every entry that shares storage with the primary (e.g. unwrapped
    # NestedTensor views samples.0/samples.1 of one buffer) to avoid the
    # safetensors shared-memory error, then normalise to a single canonical key.
    # We use 'latent_tensor' because core ComfyUI LoadLatent reads exactly that,
    # and our own _latent_from_file_tensors accepts it too - one copy on disk.
    primary = tensor_payload[primary_key].contiguous()
    for k in list(tensor_payload.keys()):
        t = tensor_payload[k]
        if torch.is_tensor(t) and t.data_ptr() == primary.data_ptr():
            del tensor_payload[k]

    tensor_payload["latent_tensor"] = primary
    tensor_payload.pop("samples", None)

    if "latent_format_version_0" not in tensor_payload:
        tensor_payload["latent_format_version_0"] = torch.tensor([])

    return tensor_payload


def _latent_from_file_tensors(latent_data):
    """
    Decode safetensors latent payload into a LATENT-style dict.

    - Supports legacy files with latent_tensor.
    - Preserves additional tensor fields (e.g. LTX audio/video tensors).
    """
    if not isinstance(latent_data, dict):
        raise TypeError("Latent file payload must be a dict")

    multiplier = 1.0
    if "latent_format_version_0" not in latent_data:
        multiplier = 1.0 / 0.18215

    out = {}

    # Collect ordered NestedTensor parts written as samples.0/samples.1/... The
    # primary part (samples.0) is stored under 'latent_tensor' (or 'samples').
    nested_parts = {}
    for key, value in latent_data.items():
        if isinstance(key, str) and key.startswith("samples.") and torch.is_tensor(value):
            suffix = key[len("samples."):]
            if suffix.isdigit():
                nested_parts[int(suffix)] = value

    primary_tensor = None
    if torch.is_tensor(latent_data.get("samples")):
        primary_tensor = latent_data["samples"]
    elif torch.is_tensor(latent_data.get("latent_tensor")):
        primary_tensor = latent_data["latent_tensor"]

    if nested_parts:
        # The primary (index 0) part is stored under latent_tensor/samples.
        nested_parts.setdefault(0, primary_tensor)
        parts = [nested_parts[i] for i in sorted(nested_parts)]
        try:
            from comfy.nested_tensor import NestedTensor
            out["samples"] = NestedTensor([p.float() * multiplier for p in parts])
        except Exception:
            # Fallback: if NestedTensor can't be built, expose the video part only.
            out["samples"] = parts[0].float() * multiplier
    elif primary_tensor is not None:
        out["samples"] = primary_tensor.float() * multiplier
    else:
        raise KeyError("Latent file missing both 'samples' and 'latent_tensor'")

    reserved_keys = {"latent_tensor", "latent_format_version_0"}
    for key, value in latent_data.items():
        if key in reserved_keys:
            continue
        if key == "samples":
            continue
        if isinstance(key, str) and key.startswith("samples."):
            # Already folded back into the NestedTensor above.
            continue
        if torch.is_tensor(value):
            out[key] = value

    return out


def _open_with_system_player(path: str):
    if sys.platform.startswith("win"):
        os.startfile(path)  # type: ignore[attr-defined]
        return
    if sys.platform == "darwin":
        subprocess.Popen(["open", path])
        return
    subprocess.Popen(["xdg-open", path])


@server.PromptServer.instance.routes.post("/fbnodes/open-in-player")
async def open_in_player(request):
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400)

    path = data.get("path") if isinstance(data, dict) else None
    if not path or not isinstance(path, str):
        return web.json_response({"ok": False, "error": "Missing path"}, status=400)

    normalized = os.path.realpath(path)
    normalized_cmp = os.path.normcase(normalized)
    if not os.path.isfile(normalized):
        return web.json_response({"ok": False, "error": "File not found"}, status=404)

    allowed_roots = [
        os.path.normcase(os.path.realpath(folder_paths.get_input_directory())),
        os.path.normcase(os.path.realpath(folder_paths.get_output_directory())),
        os.path.normcase(os.path.realpath(folder_paths.get_temp_directory())),
    ]
    if not any(normalized_cmp.startswith(root + os.sep) or normalized_cmp == root for root in allowed_roots):
        return web.json_response({"ok": False, "error": "Path not allowed"}, status=403)

    try:
        _open_with_system_player(normalized)
        return web.json_response({"ok": True})
    except Exception as e:
        return web.json_response({"ok": False, "error": str(e)}, status=500)


@lru_cache(maxsize=2)
def _get_supported_nvenc_pix_fmts(codec: str) -> set[str]:
    encoder = _get_nvidia_encoder(codec)
    try:
        result = subprocess.run(
            ["ffmpeg", "-hide_banner", "-h", f"encoder={encoder}"],
            capture_output=True,
            text=True,
            timeout=5
        )
        if result.returncode != 0:
            return set()

        # Typical format: "Supported pixel formats: yuv420p nv12 ..."
        match = re.search(r"Supported pixel formats:\s*(.+)", result.stdout)
        if not match:
            return set()

        return set(match.group(1).split())
    except Exception:
        return set()


def _get_pixel_format(chroma: str, is_10bit: bool, is_nvidia: bool, codec: str) -> str:
    if not is_nvidia:
        return f"{chroma}p" if not is_10bit else f"{chroma}p10le"

    supported = _get_supported_nvenc_pix_fmts(codec)

    # Preference order by chroma/bit-depth. Pick first actually supported by this NVENC build/device.
    if is_10bit:
        preferred = {
            "yuv420": ["p010le", "p016le", "yuv420p"],
            "yuv422": ["p210le", "p216le", "nv16", "p010le"],
            "yuv444": ["yuv444p10le", "yuv444p10msble", "yuv444p", "p010le"],
        }.get(chroma, ["p010le"])
    else:
        preferred = {
            "yuv420": ["yuv420p", "nv12"],
            "yuv422": ["nv16", "yuv420p"],
            "yuv444": ["yuv444p", "gbrp", "yuv420p"],
        }.get(chroma, ["yuv420p"])

    for pix_fmt in preferred:
        if not supported or pix_fmt in supported:
            return pix_fmt

    # Last-resort fallback when detection fails or device is restrictive.
    return "p010le" if is_10bit else "yuv420p"


@lru_cache(maxsize=2)
def _detect_nvidia_encoder(codec: str) -> tuple[str, bool]:
    """
    Detect if NVIDIA encoder is available for the given codec.
    Returns (codec_name, is_nvidia) tuple.
    
    Args:
        codec: "h264" or "h265"
    
    Returns:
        (codec_name, is_nvidia) - e.g., ("h264_nvenc", True) or ("libx264", False)
    """
    nvidia_codec_map = {
        "h264": "h264_nvenc",
        "h265": "hevc_nvenc",
    }
    
    nvidia_name = nvidia_codec_map.get(codec)
    cpu_name = _get_cpu_encoder(codec)
    
    if not nvidia_name:
        return (cpu_name, False)
    
    try:
        # Try to detect NVIDIA encoder by attempting to create a dummy context
        # This is a safe way to check without actually encoding
        result = subprocess.run(
            ["ffmpeg", "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            timeout=5
        )
        if nvidia_name in result.stdout:
            print(f"[SaveVideoPlus] NVIDIA encoder detected: {nvidia_name}")
            return (nvidia_name, True)
    except Exception as e:
        print(f"[SaveVideoPlus] Could not detect NVIDIA encoder: {e}")
    
    # Fallback to CPU encoder
    return (cpu_name, False)


class SaveVideoPlus:
    """
    Save video with H.264 or H.265 codec and quality control.
    Takes VIDEO input (with audio support) and saves workflow metadata.
    Clone of ComfyUI's SaveVideo with H.265 and CRF quality control added.
    """

    CODECS = ["h264", "h265"]
    CHROMA_SUBSAMPLING = ["yuv420", "yuv422", "yuv444"]

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "video": ("VIDEO", {"tooltip": "The video to save."}),
                "filename_prefix": ("STRING", {
                    "default": "Vids/%date%/vid_%time%",
                    "tooltip": "Where to save. / makes subfolders; %date% (26-11-22), %time% (14-05-09), %yy% (or %year%) %month% %day% %hour% %minute% %second%, %width% %height%, %elapsed% (seconds the run took) and %date:format% are filled in."
                }),
                "codec": (cls.CODECS, {
                    "default": "h264",
                    "tooltip": "Video codec.\nh264 = 8-bit, better compatibility.\nh265/HEVC = 10-bit, better compression & gradients."
                }),
                "chroma": (cls.CHROMA_SUBSAMPLING, {
                    "default": "yuv420",
                    "tooltip": "Chroma subsampling.\nyuv420 = most compatible.\nyuv422 = better color for video editing.\nyuv444 = best color, no chroma loss.\n"
                }),
                "crf": ("INT", {
                    "default": 18,
                    "min": 0,
                    "max": 51,
                    "step": 1,
                    "tooltip": "Constant Rate Factor (quality).\nLower = better quality, larger file.\n0 = lossless\n18-23 = high quality\n28+ = lower quality.\nRecommended: 18-28."
                }),
                "save": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Save to output folder.\nOff = preview only (saves to temp with fast encoding)."
                }),
                "save_latent": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Save latent alongside the video.\nOff = don't save the connected latent."
                }),
                "browser_compat": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "When ON, non-browser-compatible clips get an auto-generated H.264 preview for UI playback.\nWhen OFF, UI uses the original file and may not preview in browser."
                }),
                "auto_play": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "UI preview behavior: when ON, the Save Video+ preview starts playback automatically when a new video is displayed."
                }),
            },
            "optional": {
                "latent": ("LATENT", {"tooltip": "Optional latent to save alongside the video (same filename with .latent extension)."}),
                "metadata": ("STRING", {"forceInput": True, "tooltip": "Optional metadata JSON string to embed in the video (e.g. from VACE Stitcher)."}),
                "exec_start": ("STRING", {
                    "default": "",
                    "tooltip": "Unix timestamp stamped by the UI when Execute is pressed. Enables %elapsed% in filename_prefix (workflow generation seconds, excluding save/encode)."
                }),
                "custom_encoding": ("BOOLEAN", {
                    "default": False,
                    "tooltip": "On: encode with codec, chroma and crf above.\nOff (auto): save with ComfyUI's own encoder, using the incoming video's settings (Create Video's bit depth, color space, chroma and codec). Not set there: h264, yuv420, CRF 16."
                }),
            },
            "hidden": {
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO"
            },
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("filename",)
    FUNCTION = "save_video"
    OUTPUT_NODE = True
    CATEGORY = "FBnodes/Video"
    DESCRIPTION = "Saves video with H.264 or H.265 codec and quality control. Includes audio and workflow metadata."

    @staticmethod
    def _patch_embedded_workflow_saved_path(metadata_dict, new_path):
        """Return a copy of metadata_dict whose embedded workflow JSON points this
        SaveVideoPlus node's 'last saved' references at new_path.

        The workflow JSON is captured by ComfyUI at execution start, when the node
        still knows only the previously-saved video's path. We rewrite the node's
        own properties._lastSavedVideoPath and the _fbSaveVideoLastResult widget
        (widgets_values entry that is a JSON string with a "path" key) so the
        dropped-back-in workflow self-references the file it lives in.
        """
        if not isinstance(metadata_dict, dict) or not new_path:
            return metadata_dict

        patched = dict(metadata_dict)
        for key in ("workflow", "prompt"):
            raw = patched.get(key)
            data = raw
            if isinstance(raw, str):
                try:
                    data = json.loads(raw)
                except (json.JSONDecodeError, TypeError):
                    continue  # not JSON; leave untouched
            if not isinstance(data, dict):
                continue

            changed = False
            nodes = data.get("nodes")
            if isinstance(nodes, list):
                for n in nodes:
                    if not isinstance(n, dict) or n.get("type") != "SaveVideoPlus":
                        continue
                    props = n.get("properties")
                    if isinstance(props, dict) and "_lastSavedVideoPath" in props:
                        props["_lastSavedVideoPath"] = new_path
                        changed = True
                    wv = n.get("widgets_values")
                    if isinstance(wv, list):
                        for i, val in enumerate(wv):
                            if isinstance(val, str) and '"path"' in val and "needsExternal" in val:
                                try:
                                    parsed = json.loads(val)
                                except (json.JSONDecodeError, TypeError):
                                    continue
                                if isinstance(parsed, dict) and "path" in parsed:
                                    parsed["path"] = new_path
                                    wv[i] = json.dumps(parsed)
                                    changed = True

            if changed:
                # Re-encode: the container writer re-stringifies non-str values,
                # but keeping a str here preserves the original shape exactly.
                patched[key] = json.dumps(data)

        return patched

    def save_video(self, video, filename_prefix, codec, chroma, crf, save, save_latent, browser_compat=True, auto_play=True, latent=None, metadata=None, prompt=None, extra_pnginfo=None, exec_start="", custom_encoding=False):
        # Nothing came in (e.g. Video Review with review off).
        if video is None:
            return {"ui": {}, "result": ("",)}

        width, height = video.get_dimensions()
        filename_prefix = expand_name_tokens(filename_prefix, width, height, exec_start)

        # Preview of a video that is already encoded and plays in the browser:
        # its streams are copied to temp as they are, no frames decoded.
        if not save and not isinstance(video, InputImpl.VideoFromComponents):
            file_path = _temp_preview_path(filename_prefix)
            video.save_to(file_path)
            if _browser_playable(file_path):
                _log(f"Preview without encoding: {file_path}")
                return {
                    "ui": {
                        "images": [{"filename": os.path.basename(file_path), "subfolder": "", "type": "temp"}],
                        "animated": (True,),
                        "saved_video_path": (file_path,),
                        "needs_external_player": (False,),
                    },
                    "result": (file_path,),
                }
            os.remove(file_path)

        # Bit depth determined by codec: h264=8-bit, h265=10-bit
        is_10bit = (codec == "h265")

        # Get video components (images, audio, frame_rate)
        components = video.get_components()
        images = components.images
        audio = components.audio
        frame_rate = components.frame_rate

        native = save and not custom_encoding
        ext, native_crf = _native_target(video) if native else ("mp4", None)

        # Preview mode: save to temp with fast encoding
        if not save:
            file_path = _temp_preview_path(filename_prefix)
            file = os.path.basename(file_path)
            subfolder = ""
            output_type = "temp"
            # Override to fast settings for preview
            codec = "h264"
            codec_name, is_nvidia_preview = _detect_nvidia_encoder("h264")
            is_10bit = False
            pixel_format = _get_pixel_format("yuv420", is_10bit, is_nvidia_preview, codec)
            crf = 23
            preset = "fast" if is_nvidia_preview else "veryfast"
            is_nvidia = is_nvidia_preview
        else:
            output_type = "output"
            codec_name, is_nvidia = _detect_nvidia_encoder(codec)
            preset = "fast" if is_nvidia else "medium"
            pixel_format = _get_pixel_format(chroma, is_10bit, is_nvidia, codec)

            # Get output path
            full_output_folder, filename, counter, subfolder, filename_prefix = folder_paths.get_save_image_path(
                filename_prefix,
                folder_paths.get_output_directory(),
                width,
                height
            )

            # Build filename - add counter only if file already exists
            file = f"{filename}.{ext}"
            file_path_test = os.path.join(full_output_folder, file)
            if os.path.exists(file_path_test):
                # File exists, find next available counter
                pattern = re.compile(rf"^{re.escape(filename)}_?(\d+)\.{ext}$")
                existing_counters = []
                if os.path.isdir(full_output_folder):
                    for f in os.listdir(full_output_folder):
                        match = pattern.match(f)
                        if match:
                            existing_counters.append(int(match.group(1)))
                # Start from 1 if no counters found, otherwise next available
                next_counter = max(existing_counters, default=0) + 1
                file = f"{filename}_{next_counter:05}.{ext}"

            file_path = os.path.join(full_output_folder, file)

            # Save latent if connected and enabled (only when saving to output)
            if save_latent and latent is not None:
                latent_file = os.path.splitext(file_path)[0] + '.latent'
                # Prepare latent metadata
                prompt_info = json.dumps(prompt) if prompt else ""
                latent_metadata = {"prompt": prompt_info}
                if extra_pnginfo:
                    for x in extra_pnginfo:
                        latent_metadata[x] = json.dumps(extra_pnginfo[x])
                # Save the latent
                latent_output = _latent_to_file_tensors(latent)

                # Record which latent format this was, so a loader elsewhere can
                # tell what model family produced it. Stored as safetensors string
                # metadata (ignored by core LoadLatent, so fully compatible).
                primary = latent_output.get("samples")
                if primary is None:
                    primary = latent_output.get("latent_tensor")
                fmt_name = _detect_latent_format_name(primary)
                if fmt_name:
                    latent_metadata["latent_format"] = fmt_name
                    _log(f"Tagged latent with format '{fmt_name}'")

                if os.path.exists(latent_file):
                    os.remove(latent_file)
                comfy.utils.save_torch_file(latent_output, latent_file, metadata=latent_metadata)

        # Build metadata dict for MP4 container
        metadata_dict = {}
        if not args.disable_metadata:
            parsed = None
            if metadata:
                # A connected JSON object replaces the workflow metadata. An empty
                # string, from a stitch that found no tags, keeps the normal workflow.
                try:
                    parsed = json.loads(metadata)
                except (json.JSONDecodeError, TypeError):
                    parsed = None
            if isinstance(parsed, dict) and parsed:
                metadata_dict.update(parsed)
            else:
                if extra_pnginfo is not None:
                    metadata_dict.update(extra_pnginfo)
                if prompt is not None:
                    metadata_dict["prompt"] = prompt

        # QoL: the embedded workflow was captured at execution start, so the
        # SaveVideoPlus node's own "last saved" pointers reference the PREVIOUS
        # video. Patch them to the file we are about to write so a dropped-in
        # video's workflow points to itself, not to an older clip.
        if not args.disable_metadata:
            metadata_dict = self._patch_embedded_workflow_saved_path(metadata_dict, file_path)

        # Prepare frame rate as fraction
        frame_rate_frac = Fraction(round(float(frame_rate) * 1000), 1000)

        def _encode_video_to_path(target_path: str, selected_codec_name: str, selected_is_nvidia: bool):
            selected_pixel_format = _get_pixel_format(chroma, is_10bit, selected_is_nvidia, codec)
            method = "nvidia" if selected_is_nvidia else "cpu"
            _log(
                f"Encoding video: method={method}, encoder={selected_codec_name}, pix_fmt={selected_pixel_format}, "
                f"codec={codec}, chroma={chroma}, path={target_path}"
            )
            with av.open(target_path, mode='w', options={'movflags': 'use_metadata_tags'}) as output:
                # Add metadata
                if metadata_dict:
                    for key, value in metadata_dict.items():
                        output.metadata[key] = json.dumps(value) if not isinstance(value, str) else value

                # Create video stream
                video_stream = output.add_stream(selected_codec_name, rate=frame_rate_frac)
                video_stream.width = width
                video_stream.height = height
                video_stream.pix_fmt = selected_pixel_format

                # Set encoding options - different for NVIDIA vs CPU
                if selected_is_nvidia:
                    # NVIDIA encoder options
                    # Use cq/rc for wider compatibility across ffmpeg NVENC builds.
                    video_stream.options = {
                        'cq': str(crf),
                        'rc': 'vbr',
                    }
                    if codec == "h265":
                        video_stream.options['tag'] = 'hvc1'
                else:
                    # CPU encoder options (libx264/libx265)
                    video_stream.options = {
                        'crf': str(crf),
                        'preset': preset,
                    }

                    # For H.265, add tag for Apple/browser compatibility
                    if codec == "h265":
                        video_stream.options['tag'] = 'hvc1'
                        video_stream.options['x265-params'] = 'log-level=error'

                # Create audio stream if audio is present
                audio_stream = None
                audio_sample_rate = 1
                if audio is not None:
                    audio_sample_rate = int(audio['sample_rate'])
                    audio_stream = output.add_stream('aac', rate=audio_sample_rate)

                # Encode video frames
                for frame_tensor in images:
                    if is_10bit:
                        # Convert tensor to 16-bit for 10-bit encoding
                        img = (frame_tensor[..., :3] * 65535).clamp(0, 65535).to(torch.int16).cpu().numpy().astype('uint16')
                        frame = av.VideoFrame.from_ndarray(img, format='rgb48le')
                    else:
                        # Convert tensor to 8-bit
                        img = (frame_tensor[..., :3] * 255).clamp(0, 255).byte().cpu().numpy()
                        frame = av.VideoFrame.from_ndarray(img, format='rgb24')

                    # IMPORTANT: Explicitly reformat frame to target pixel format
                    frame = frame.reformat(format=selected_pixel_format)

                    # Encode and mux
                    for packet in video_stream.encode(frame):
                        output.mux(packet)

                # Flush video encoder
                for packet in video_stream.encode(None):
                    output.mux(packet)

                # Encode audio if present
                if audio_stream is not None and audio is not None:
                    waveform = audio['waveform']
                    # Trim audio to match video duration
                    waveform = waveform[:, :, :math.ceil((audio_sample_rate / float(frame_rate)) * images.shape[0])]

                    # FFmpeg's AAC encoder fails with EINVAL on NaN/Inf/huge samples.
                    waveform = waveform.float()
                    if not torch.isfinite(waveform).all():
                        _log("Audio contains NaN/Inf samples; replacing them so AAC encoding can proceed")
                    waveform = torch.nan_to_num(waveform, nan=0.0, posinf=1.0, neginf=-1.0).clamp(-1.0, 1.0).cpu()

                    # Create audio frame
                    layout = 'mono' if waveform.shape[1] == 1 else 'stereo'
                    frame = av.AudioFrame.from_ndarray(
                        waveform.movedim(2, 1).reshape(1, -1).float().numpy(),
                        format='flt',
                        layout=layout
                    )
                    frame.sample_rate = audio_sample_rate
                    frame.pts = 0

                    # Encode audio
                    for packet in audio_stream.encode(frame):
                        output.mux(packet)

                    # Flush audio encoder
                    for packet in audio_stream.encode(None):
                        output.mux(packet)

        if native:
            _log(f"Saving with ComfyUI's encoder: path={file_path}")
            video.save_to(file_path, metadata=_native_metadata(metadata_dict) or None, crf=native_crf)
        else:
            try:
                _encode_video_to_path(file_path, codec_name, is_nvidia)
            except Exception as e:
                if is_nvidia:
                    fallback_codec = _get_cpu_encoder(codec)
                    print(f"[SaveVideoPlus] NVIDIA encoder failed ({e}). Falling back to {fallback_codec}.")
                    _encode_video_to_path(file_path, fallback_codec, False)
                else:
                    raise

        # Only H.264 is reliably browser-playable. Chrome/Edge cannot decode H.265
        # (even yuv420), so ALL h265 needs a browser-compatible preview or the
        # still-frame + external-player path. Previously h265+yuv420 was wrongly
        # treated as directly playable, producing a blank player.
        if not save or (_browser_playable(file_path) if native else codec == "h264"):
            # Browser can play this directly (or it's already a preview)
            return {
                "ui": {
                    "images": [{"filename": file, "subfolder": subfolder, "type": output_type}],
                    "animated": (True,),
                    "saved_video_path": (file_path,),
                    "needs_external_player": (False,),
                },
                "result": (file_path,),
            }
        elif not browser_compat:
            # Respect user choice and do not generate a browser-compatible transcode.
            return {
                "ui": {
                    "images": [{"filename": file, "subfolder": subfolder, "type": output_type}],
                    "animated": (True,),
                    "saved_video_path": (file_path,),
                    "needs_external_player": (True,),
                },
                "result": (file_path,),
            }
        else:
            # Create a browser-compatible h264 preview in temp folder
            temp_dir = folder_paths.get_temp_directory()
            preview_file = os.path.splitext(os.path.basename(file))[0] + ".mp4"
            # preview_file = f"preview_{counter:05}_{width}x{height}.mp4"
            preview_path = os.path.join(temp_dir, preview_file)

            # Use NVIDIA encoder for preview if available
            preview_codec, preview_is_nvidia = _detect_nvidia_encoder("h264")

            def _transcode_preview_from_file(source_path: str, target_path: str, selected_codec_name: str, selected_is_nvidia: bool):
                target_dir = os.path.dirname(target_path)
                if target_dir:
                    os.makedirs(target_dir, exist_ok=True)
                method = "nvidia" if selected_is_nvidia else "cpu"
                _log(
                    f"Transcoding preview from encoded file (PyAV): method={method}, encoder={selected_codec_name}, "
                    f"source={source_path}, target={target_path}"
                )

                with av.open(source_path) as source, av.open(target_path, mode='w', format='mp4') as output:
                    src_video = next((s for s in source.streams if s.type == 'video'), None)
                    if src_video is None:
                        raise RuntimeError("Source file has no video stream")

                    src_rate = src_video.average_rate if src_video.average_rate is not None else frame_rate_frac
                    out_video = output.add_stream(selected_codec_name, rate=src_rate)
                    out_video.width = int(getattr(src_video, 'width', 0) or width)
                    out_video.height = int(getattr(src_video, 'height', 0) or height)
                    out_video.pix_fmt = 'yuv420p'

                    if selected_is_nvidia:
                        out_video.options = {'cq': '23', 'rc': 'vbr'}
                    else:
                        out_video.options = {'crf': '23', 'preset': 'fast'}

                    src_audio = next((s for s in source.streams if s.type == 'audio'), None)
                    out_audio = None
                    resampler = None
                    if src_audio is not None:
                        sample_rate = int(getattr(src_audio, 'rate', 0) or 44100)
                        channels = int(getattr(src_audio, 'channels', 0) or 2)
                        layout = 'mono' if channels <= 1 else 'stereo'
                        out_audio = output.add_stream('aac', rate=sample_rate)
                        resampler = av.audio.resampler.AudioResampler(
                            format='fltp',
                            layout=layout,
                            rate=sample_rate,
                        )

                    # PyAV decode(video=...) expects the Nth video stream (0-based),
                    # not the container-wide stream index. 
                    for frame in source.decode(video=0):
                        frame = frame.reformat(format='yuv420p')
                        for packet in out_video.encode(frame):
                            output.mux(packet)

                    for packet in out_video.encode(None):
                        output.mux(packet)

                    if src_audio is not None and out_audio is not None:
                        # Re-open source for audio decode so we don't depend on decoder state
                        # after the video pass has already consumed the first handle.
                        with av.open(source_path) as audio_source:
                            audio_stream = next((s for s in audio_source.streams if s.type == 'audio'), None)
                            if audio_stream is not None:
                                for frame in audio_source.decode(audio_stream):
                                    converted = resampler.resample(frame) if resampler is not None else frame
                                    frames = converted if isinstance(converted, list) else [converted]
                                    for audio_frame in frames:
                                        if audio_frame is None:
                                            continue
                                        for packet in out_audio.encode(audio_frame):
                                            output.mux(packet)

                        if resampler is not None:
                            try:
                                tail = resampler.resample(None)
                            except Exception:
                                tail = None
                            if tail is not None:
                                tail_frames = tail if isinstance(tail, list) else [tail]
                                for audio_frame in tail_frames:
                                    if audio_frame is None:
                                        continue
                                    for packet in out_audio.encode(audio_frame):
                                        output.mux(packet)

                        for packet in out_audio.encode(None):
                            output.mux(packet)

            def _transcode_preview_with_ffmpeg(source_path: str, target_path: str, selected_codec_name: str, selected_is_nvidia: bool) -> bool:
                target_dir = os.path.dirname(target_path)
                if target_dir:
                    os.makedirs(target_dir, exist_ok=True)
                method = "nvidia" if selected_is_nvidia else "cpu"
                cmd = [
                    "ffmpeg",
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    source_path,
                    "-map",
                    "0:v:0",
                    "-map",
                    "0:a?",
                    "-movflags",
                    "use_metadata_tags",
                    "-map_metadata",
                    "0",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:v",
                    selected_codec_name,
                ]

                if selected_is_nvidia:
                    cmd.extend(["-rc", "vbr", "-cq", "23"])
                else:
                    cmd.extend(["-crf", "23", "-preset", "fast"])

                cmd.extend(["-c:a", "aac", target_path])
                _log(
                    f"Transcoding preview from encoded file (ffmpeg): method={method}, encoder={selected_codec_name}, "
                    f"source={source_path}, target={target_path}"
                )

                try:
                    result = subprocess.run(cmd, capture_output=True, text=True)
                    if result.returncode == 0 and os.path.exists(target_path):
                        return True
                    if result.stderr:
                        _log(f"ffmpeg preview transcode failed: {result.stderr.strip()}")
                except Exception as e:
                    _log(f"ffmpeg preview transcode exception: {e}")

                return False

            def _encode_preview_to_path(target_path: str, selected_codec_name: str, selected_is_nvidia: bool):
                target_dir = os.path.dirname(target_path)
                if target_dir:
                    os.makedirs(target_dir, exist_ok=True)
                method = "nvidia" if selected_is_nvidia else "cpu"
                _log(f"Encoding preview: method={method}, encoder={selected_codec_name}, path={target_path}")
                with av.open(target_path, mode='w', format='mp4') as preview_output:
                    preview_stream = preview_output.add_stream(selected_codec_name, rate=frame_rate)
                    preview_stream.width = width
                    preview_stream.height = height
                    preview_stream.pix_fmt = 'yuv420p'

                    # Set preview encoding options
                    if selected_is_nvidia:
                        preview_stream.options = {'cq': '23', 'rc': 'vbr'}
                    else:
                        preview_stream.options = {'crf': '23', 'preset': 'fast'}

                    # Add audio stream if we have audio
                    preview_audio_stream = None
                    if audio is not None:
                        preview_audio_stream = preview_output.add_stream('aac', rate=int(audio['sample_rate']))

                    for img_tensor in images:
                        frame_np = (img_tensor[..., :3] * 255).clamp(0, 255).byte().cpu().numpy()
                        frame = av.VideoFrame.from_ndarray(frame_np, format='rgb24')
                        frame = frame.reformat(format='yuv420p')
                        for packet in preview_stream.encode(frame):
                            preview_output.mux(packet)

                    for packet in preview_stream.encode(None):
                        preview_output.mux(packet)

                    # Encode audio for preview
                    if audio is not None and preview_audio_stream is not None:
                        waveform = audio['waveform']
                        preview_sample_rate = int(audio['sample_rate'])
                        # Trim audio to match video duration
                        waveform = waveform[:, :, :math.ceil((preview_sample_rate / float(frame_rate)) * images.shape[0])]
                        waveform = torch.nan_to_num(waveform.float(), nan=0.0, posinf=1.0, neginf=-1.0).clamp(-1.0, 1.0).cpu()

                        layout = 'mono' if waveform.shape[1] == 1 else 'stereo'
                        frame = av.AudioFrame.from_ndarray(
                            waveform.movedim(2, 1).reshape(1, -1).float().numpy(),
                            format='flt',
                            layout=layout
                        )
                        frame.sample_rate = preview_sample_rate
                        frame.pts = 0
                        for packet in preview_audio_stream.encode(frame):
                            preview_output.mux(packet)
                        for packet in preview_audio_stream.encode(None):
                            preview_output.mux(packet)

            try:
                if not _transcode_preview_with_ffmpeg(file_path, preview_path, preview_codec, preview_is_nvidia):
                    _transcode_preview_from_file(file_path, preview_path, preview_codec, preview_is_nvidia)
            except Exception as e:
                if preview_is_nvidia:
                    print(f"[SaveVideoPlus] NVIDIA preview transcode failed ({e}). Falling back to libx264.")
                    try:
                        if not _transcode_preview_with_ffmpeg(file_path, preview_path, 'libx264', False):
                            _transcode_preview_from_file(file_path, preview_path, 'libx264', False)
                    except Exception as e2:
                        print(f"[SaveVideoPlus] libx264 preview transcode failed ({e2}). Falling back to tensor encode.")
                        _encode_preview_to_path(preview_path, 'libx264', False)
                else:
                    print(f"[SaveVideoPlus] Preview transcode failed ({e}). Falling back to tensor encode.")
                    _encode_preview_to_path(preview_path, 'libx264', False)

            return {
                "ui": {
                    "images": [{"filename": preview_file, "subfolder": "", "type": "temp"}],
                    "animated": (True,),
                    "saved_video_path": (file_path,),
                    "preview_filename": (preview_file,),
                    "needs_external_player": (False,),
                },
                "result": (file_path,),
            }


class LoadLatentFile:
    """
    Load a latent from a file path.
    Companion to SaveVideoPlus for loading latents saved alongside videos.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "file_path": ("STRING", {
                    "default": "",
                    "tooltip": "Path to the .latent file to load (LTX audio/video latents included)."
                })
            }
        }

    RETURN_TYPES = ("LATENT",)
    FUNCTION = "load"
    CATEGORY = "FBnodes/Latent"
    DESCRIPTION = "Load a latent from a file. Use with Save Video+ to reload saved latents."

    def load(self, file_path):
        if not file_path or not os.path.exists(file_path):
            raise FileNotFoundError(f"Latent file not found: {file_path}")

        # Load the latent file
        latent = safetensors.torch.load_file(file_path, device="cpu")

        samples = _latent_from_file_tensors(latent)
        return (samples,)

    @classmethod
    def IS_CHANGED(cls, file_path):
        if not file_path or not os.path.exists(file_path):
            return ""
        return os.path.getmtime(file_path)

    @classmethod
    def VALIDATE_INPUTS(cls, file_path):
        if file_path and not os.path.exists(file_path):
            return f"Latent file not found: {file_path}"
        return True


class LoadLTXLatentFile(LoadLatentFile):
    """Kept for older workflows: Load Latent File keeps the LTX audio/video
    tensors too."""

    DEPRECATED = True


class MonoToStereo:
    """
    Convert mono audio to stereo by duplicating the channel.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "audio": ("AUDIO", {"tooltip": "Mono audio input to convert to stereo."}),
            }
        }

    RETURN_TYPES = ("AUDIO",)
    FUNCTION = "convert"
    CATEGORY = "FBnodes/Audio"
    DESCRIPTION = "Convert mono audio to stereo by duplicating the single channel to left and right."

    def convert(self, audio):
        waveform = audio['waveform']
        sample_rate = audio['sample_rate']

        # Check if already stereo (or more)
        if waveform.shape[1] >= 2:
            # Already stereo, return as-is
            return (audio,)

        # Duplicate mono channel to create stereo: (batch, 1, samples) -> (batch, 2, samples)
        stereo_waveform = waveform.repeat(1, 2, 1)

        return ({"waveform": stereo_waveform, "sample_rate": sample_rate},)


class GetVideoComponentsPlus:
    """
    Efficient video inspection/extraction node.

    By default this node only probes metadata and returns placeholders for heavy outputs,
    so it does not decode the full video into memory unless explicitly requested.
    """

    IMAGE_OUTPUT_INDEX = 0
    AUDIO_OUTPUT_INDEX = 1
    LATENT_OUTPUT_INDEX = 4
    IMAGE_CHUNK_SIZE = 128

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "video": ("VIDEO", {"tooltip": "The video to extract components from."}),
            },
            "optional": {
                "outputs_used": ("STRING", {"default": "", "tooltip": "The connected outputs (images, audio, latent), kept by the UI so linking one re-runs the node."}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "prompt": "PROMPT",
            },
        }

    RETURN_TYPES = ("IMAGE", "AUDIO", "FLOAT", "STRING", "LATENT", "INT", "INT", "INT", "FLOAT", "VHS_VIDEOINFO")
    RETURN_NAMES = ("images", "audio", "fps", "filepath", "latent", "width", "height", "frame_count", "duration", "video_info")
    FUNCTION = "get_components"
    CATEGORY = "FBnodes/Video"
    DESCRIPTION = "Extract metadata and auto-decode images/audio only when those outputs are connected. video_info is the source file and the loaded clip."

    @staticmethod
    def _empty_image():
        return torch.zeros((1, 1, 1, 3), dtype=torch.float32)

    @staticmethod
    def _get_video_path(video) -> str:
        try:
            source = video.get_stream_source()
            if isinstance(source, str):
                return source
        except Exception as e:
            print(f"[GetVideoComponentsPlus] Could not get video path: {e}")
        return ""

    @staticmethod
    def _load_matching_latent(video_path: str):
        latent = None
        if video_path and os.path.exists(video_path):
            latent_path = os.path.splitext(video_path)[0] + '.latent'
            if os.path.exists(latent_path):
                try:
                    # Surface the recorded latent format tag, if present.
                    fmt = None
                    try:
                        from safetensors import safe_open
                        with safe_open(latent_path, framework="pt") as f:
                            fmt = (f.metadata() or {}).get("latent_format")
                    except Exception:
                        pass

                    latent_data = safetensors.torch.load_file(latent_path, device="cpu")
                    latent = _latent_from_file_tensors(latent_data)

                    if fmt is None and isinstance(latent, dict):
                        fmt = _detect_latent_format_name(latent.get("samples"))
                    if fmt:
                        print(f"[GetVideoComponentsPlus] Loaded latent (format: {fmt}): {os.path.basename(latent_path)}")
                except Exception as e:
                    print(f"[GetVideoComponentsPlus] Could not load latent file: {e}")
        return latent

    @staticmethod
    def _empty_video_info():
        return {
            "source_fps": 0.0,
            "source_frame_count": 0,
            "source_duration": 0.0,
            "source_width": 0,
            "source_height": 0,
            "loaded_fps": 0.0,
            "loaded_frame_count": 0,
            "loaded_duration": 0.0,
            "loaded_width": 0,
            "loaded_height": 0,
        }

    @staticmethod
    def _video_info(source_fps, source_frame_count, source_duration, source_width, source_height,
                    loaded_fps, loaded_frame_count, loaded_duration, loaded_width, loaded_height):
        return {
            "source_fps": float(source_fps),
            "source_frame_count": int(source_frame_count),
            "source_duration": float(source_duration),
            "source_width": int(source_width),
            "source_height": int(source_height),
            "loaded_fps": float(loaded_fps),
            "loaded_frame_count": int(loaded_frame_count),
            "loaded_duration": float(loaded_duration),
            "loaded_width": int(loaded_width),
            "loaded_height": int(loaded_height),
        }

    @staticmethod
    def _loaded_size(video, width, height, images, images_decoded):
        if images_decoded:
            return int(images.shape[2]), int(images.shape[1])
        if video is None:
            return int(width), int(height)
        try:
            rect = video.get_active_crop_rect()
        except Exception:
            rect = None
        if rect:
            return int(rect[2]), int(rect[3])
        return int(width), int(height)

    def _components_result(self, images, audio, fps, video_path, latent, width, height, frame_count, duration, source, video, images_decoded):
        loaded_width, loaded_height = self._loaded_size(video, width, height, images, images_decoded)
        info = self._video_info(*source, fps, frame_count, duration, loaded_width, loaded_height)
        return (images, audio, fps, video_path, latent, width, height, frame_count, duration, info)

    @staticmethod
    def _probe_video_metadata(video, video_path: str):
        fps = 0.0
        width = 0
        height = 0
        frame_count = 0
        duration = 0.0

        if video_path and os.path.exists(video_path):
            try:
                with av.open(video_path) as container:
                    stream = next((s for s in container.streams if s.type == "video"), None)
                    if stream is not None:
                        if stream.average_rate is not None:
                            fps = float(stream.average_rate)
                        width = int(getattr(stream, "width", 0) or 0)
                        height = int(getattr(stream, "height", 0) or 0)
                        frame_count = int(getattr(stream, "frames", 0) or 0)

                        if stream.duration is not None and stream.time_base is not None:
                            duration = float(stream.duration * stream.time_base)
                        elif container.duration is not None:
                            duration = float(container.duration) / float(av.time_base)

                        if frame_count <= 0 and fps > 0.0 and duration > 0.0:
                            frame_count = int(round(duration * fps))
            except Exception as e:
                print(f"[GetVideoComponentsPlus] Metadata probe failed: {e}")

        if (width <= 0 or height <= 0) and video is not None:
            try:
                dims = video.get_dimensions()
                if isinstance(dims, (tuple, list)) and len(dims) >= 2:
                    width = int(dims[0])
                    height = int(dims[1])
            except Exception:
                pass

        return fps, width, height, frame_count, duration

    @staticmethod
    def _decode_images_chunked(video_path: str, chunk_size: int, trim_in: float = 0.0, trim_out: float = 0.0):
        import numpy as np

        chunks = []
        frame_buffer = []
        decoded_frames = 0

        with av.open(video_path) as container:
            stream = next((s for s in container.streams if s.type == "video"), None)
            if stream is None:
                return GetVideoComponentsPlus._empty_image(), 0

            for frame in container.decode(video=stream.index):
                if frame.pts is not None and frame.time_base is not None:
                    t = float(frame.pts * frame.time_base)
                    if t < trim_in:
                        continue
                    if trim_out > trim_in and t >= trim_out:
                        break

                arr = frame.to_ndarray(format="rgb24")
                tensor = torch.from_numpy(arr.astype(np.float32, copy=False) / 255.0)
                frame_buffer.append(tensor)
                decoded_frames += 1

                if len(frame_buffer) >= chunk_size:
                    chunks.append(torch.stack(frame_buffer, dim=0))
                    frame_buffer = []

        if frame_buffer:
            chunks.append(torch.stack(frame_buffer, dim=0))

        if not chunks:
            return GetVideoComponentsPlus._empty_image(), 0

        return torch.cat(chunks, dim=0), decoded_frames

    @staticmethod
    def _decode_audio(video_path: str, trim_in: float = 0.0, trim_out: float = 0.0):
        import numpy as np

        with av.open(video_path) as container:
            stream = next((s for s in container.streams if s.type == "audio"), None)
            if stream is None:
                return None

            sample_rate = int(getattr(stream, "rate", 0) or 0)
            if sample_rate <= 0:
                sample_rate = 44100

            layout_name = None
            if stream.layout is not None:
                layout_name = stream.layout.name
            if not layout_name:
                channels = int(getattr(stream, "channels", 0) or 0)
                layout_name = "mono" if channels <= 1 else "stereo"

            resampler = av.audio.resampler.AudioResampler(
                format="fltp",
                layout=layout_name,
                rate=sample_rate,
            )

            chunks = []
            for frame in container.decode(audio=stream.index):
                resampled = resampler.resample(frame)
                if resampled is None:
                    continue

                frame_list = resampled if isinstance(resampled, list) else [resampled]
                for audio_frame in frame_list:
                    arr = audio_frame.to_ndarray()
                    if arr is None or arr.size == 0:
                        continue

                    if arr.ndim == 1:
                        arr = arr[None, :]
                    elif arr.ndim == 2 and arr.shape[0] > arr.shape[1] and arr.shape[1] <= 8:
                        arr = arr.T

                    chunks.append(arr.astype(np.float32, copy=False))

            # Flush any buffered samples from resampler state.
            try:
                resampled_tail = resampler.resample(None)
            except Exception:
                resampled_tail = None

            if resampled_tail is not None:
                tail_list = resampled_tail if isinstance(resampled_tail, list) else [resampled_tail]
                for audio_frame in tail_list:
                    arr = audio_frame.to_ndarray()
                    if arr is None or arr.size == 0:
                        continue

                    if arr.ndim == 1:
                        arr = arr[None, :]
                    elif arr.ndim == 2 and arr.shape[0] > arr.shape[1] and arr.shape[1] <= 8:
                        arr = arr.T

                    chunks.append(arr.astype(np.float32, copy=False))

        if not chunks:
            return None

        waveform_np = np.concatenate(chunks, axis=1)
        start_sample = int(max(0.0, float(trim_in or 0.0)) * sample_rate)
        end_sample = waveform_np.shape[1]
        if trim_out > trim_in:
            end_sample = min(end_sample, int(float(trim_out) * sample_rate))
        end_sample = max(start_sample, end_sample)
        waveform_np = waveform_np[:, start_sample:end_sample]
        if waveform_np.shape[1] == 0:
            waveform_np = np.zeros((waveform_np.shape[0], 1), dtype=np.float32)

        waveform = torch.from_numpy(waveform_np).unsqueeze(0).contiguous()
        return {"waveform": waveform, "sample_rate": sample_rate}

    @staticmethod
    def _is_output_connected(prompt, unique_id, output_index: int) -> bool:
        if prompt is None or unique_id is None:
            return True

        try:
            uid = str(unique_id)
            for node_data in prompt.values():
                if not isinstance(node_data, dict):
                    continue
                inputs = node_data.get("inputs", {})
                if not isinstance(inputs, dict):
                    continue
                for value in inputs.values():
                    if not isinstance(value, (list, tuple)) or len(value) < 2:
                        continue
                    src_id, src_output = value[0], value[1]
                    if str(src_id) != uid:
                        continue
                    try:
                        if int(src_output) == int(output_index):
                            return True
                    except Exception:
                        continue
        except Exception as e:
            print(f"[GetVideoComponentsPlus] Connection detection failed: {e}")
            return True

        return False

    @staticmethod
    def _get_trim_points(video):
        """(start, end) in seconds of the video's trim; end 0 = to the end."""
        start, duration = video.get_active_trim_window()
        return max(0.0, float(start)), float(start) + float(duration) if duration else 0.0

    def get_components(self, video, outputs_used="", unique_id=None, prompt=None):
        if video is None:
            return (self._empty_image(), None, 0.0, "", None, 0, 0, 0, 0.0, self._empty_video_info())

        video_path = self._get_video_path(video)
        trim_in, trim_out = self._get_trim_points(video)

        fps, width, height, frame_count, duration = self._probe_video_metadata(video, video_path)
        source = (fps, frame_count, duration, width, height)

        # A trimmed video (Load Video+ trim): the clip's own length.
        if trim_in > 0.0 or trim_out > 0.0:
            duration = float(video.get_duration())
            if fps > 0.0:
                frame_count = int(round(duration * fps))

        if outputs_used:
            used = outputs_used.split(",")
            decode_images, decode_audio, load_latent = "images" in used, "audio" in used, "latent" in used
        else:
            # Workflows from before outputs_used, and API prompts.
            decode_images = self._is_output_connected(prompt, unique_id, self.IMAGE_OUTPUT_INDEX)
            decode_audio = self._is_output_connected(prompt, unique_id, self.AUDIO_OUTPUT_INDEX)
            load_latent = self._is_output_connected(prompt, unique_id, self.LATENT_OUTPUT_INDEX)

        latent = self._load_matching_latent(video_path) if load_latent else None

        images = self._empty_image()
        audio = None
        images_decoded = False

        # Fast path: metadata only, no expensive decode.
        if not decode_images and not decode_audio:
            return self._components_result(
                images, audio, fps, video_path, latent, width, height, frame_count, duration, source, video, images_decoded,
            )

        # Prefer Comfy's VIDEO API first for reliability/compatibility.
        decoded_with_comfy = False
        try:
            components = video.get_components()
            fps = float(components.frame_rate)

            if decode_images:
                images = components.images
                frame_count = int(images.shape[0])
                images_decoded = True

            if decode_audio:
                audio = components.audio

            if duration <= 0.0 and fps > 0.0 and frame_count > 0:
                duration = float(frame_count) / float(fps)

            decoded_with_comfy = True
        except Exception as e:
            print(f"[GetVideoComponentsPlus] Comfy VIDEO API failed, trying PyAV fallback: {e}")

        if not decoded_with_comfy and video_path and os.path.exists(video_path):
            try:
                if decode_images:
                    images, decoded_count = self._decode_images_chunked(
                        video_path,
                        self.IMAGE_CHUNK_SIZE,
                        trim_in=trim_in,
                        trim_out=trim_out,
                    )
                    frame_count = decoded_count or frame_count
                    images_decoded = decoded_count > 0
                    if duration <= 0.0 and fps > 0.0 and decoded_count > 0:
                        duration = float(decoded_count) / float(fps)

                if decode_audio:
                    audio = self._decode_audio(video_path, trim_in=trim_in, trim_out=trim_out)

                if (decode_audio and audio is None) or (decode_images and int(frame_count or 0) <= 0):
                    raise RuntimeError("PyAV fallback returned incomplete components")
            except Exception as e:
                raise RuntimeError(f"Could not extract video components (Comfy + PyAV fallback failed): {e}") from e

        return self._components_result(
            images, audio, fps, video_path, latent, width, height, frame_count, duration, source, video, images_decoded,
        )
