"""Save a self-contained latent and the references needed for a later pass."""

import logging
import os
import json

import av
import torch
from PIL import Image
import comfy.utils
import folder_paths
from comfy_api.latest import io

from ..py.latent_recipe import enrich_recipe, generation_settings
from ..py.minimax_upscale import collect_media
from .h3_references import REFERENCE_TYPE, reference_groups
from .save_image import expand_name_tokens
from .save_video import (
    GetVideoComponentsPlus, REFERENCE_PREFIX, _detect_latent_format_name,
    _latent_to_file_tensors, _latent_video_details, _recipe_json, _video_details,
)


def _slot(name):
    return int(name.rsplit("_", 1)[1])


def _references(images, videos, soundtracks, audios):
    refs = {}
    for group, prefix, limit in ((images, "image", 9), (videos, "video", 3),
                                 (soundtracks, "video_audio", 3), (audios, "audio", 3)):
        for name, value in (group or {}).items():
            if value is None:
                continue
            index = _slot(name)
            if index < 0 or index >= limit or name != f"ref_{prefix}_{index}":
                raise ValueError(f"Invalid reference slot {name}")
            if prefix == "video_audio" and f"video_{index + 1}" not in refs:
                raise ValueError(f"{name} needs ref_video_{index}. Use ref_audio for standalone sound.")
            refs[f"{prefix}_{index + 1}"] = value
    return refs


def _video_preview(path):
    if not path:
        return None
    try:
        with av.open(path) as container:
            return next(container.decode(video=0)).to_image()
    except (StopIteration, ValueError, OSError, IndexError) as exc:
        logging.warning("[Save Latent+] Could not read the video thumbnail (%s)", exc)
        return None


def _thumbnail(image, video_path):
    picture = _video_preview(video_path) if image is None else None
    if picture is None:
        if image is None:
            return None
        pixels = image[0, :, :, :3].detach().float().clamp(0, 1).mul(255).round().byte().cpu()
        picture = Image.fromarray(pixels.numpy())
    picture.thumbnail((480, 480))
    import numpy as np
    return torch.from_numpy(np.array(picture.convert("RGB")))


def _destination(filename, native, exec_start):
    if not filename or not filename.strip():
        return None, None
    output = folder_paths.get_output_directory()
    filename = filename.strip()
    if os.path.isabs(filename) and folder_paths.is_within_directory(folder_paths.get_temp_directory(), filename):
        # Save Video+ returns a temporary path in preview mode.
        return None, None
    filename = expand_name_tokens(filename, native.get("width", 0), native.get("height", 0), exec_start)
    stem, ext = os.path.splitext(filename)
    is_video = ext.lower() in (".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v")
    if not is_video and ext.lower() != ".latent":
        stem = filename
    directory, base, counter, _, _ = folder_paths.get_save_image_path(stem, output)
    if not base or base in (".", ".."):
        raise ValueError("Enter a filename for the latent.")
    target = os.path.join(directory, base)
    video = target + ext if is_video else None
    if video and not folder_paths.is_within_directory(output, os.path.realpath(video)):
        raise ValueError("Video must be in the output folder.")
    if os.path.lexists(target + ".latent"):
        if is_video:
            raise FileExistsError(f"{target}.latent already exists. Choose a new video name.")
        while os.path.lexists(f"{target}_{counter:05}.latent"):
            counter += 1
        target += f"_{counter:05}"
    return target + ".latent", video if video and os.path.isfile(video) else None


def prepare_package(latent, refs, manager_data, prompt, unique_id, info, cover):
    """Shared format for standalone saves and the video/latent pair."""
    bundle = latent.get("fbnodes") or {}
    tensors = _latent_to_file_tensors(latent, refs)
    metadata = {"fbnodes.package_version": "1"}
    fmt = _detect_latent_format_name(tensors["latent_tensor"]) or bundle.get("format")
    if fmt:
        metadata["latent_format"] = fmt
    if info:
        metadata["fbnodes.video_info"] = json.dumps(info)
    native = _latent_video_details({}, latent).get("minimax")
    source = manager_data if manager_data is not None else bundle.get("manager_data")
    settings = generation_settings(prompt, unique_id)
    recipe = enrich_recipe(json.loads(_recipe_json(source)) if source else None, settings, native or info)
    if bundle.get("continuity"):
        recipe = recipe or {"version": 2, "models": {}}
        recipe["h3_continuity"] = bundle["continuity"]
    elif recipe:
        # A reused prompt is not evidence that the new shot used the same neighbours.
        recipe.pop("h3_continuity", None)
    if recipe:
        metadata["manager_data"] = _recipe_json(recipe)
    if cover is not None:
        tensors[REFERENCE_PREFIX + "thumbnail"] = cover
    return tensors, metadata


def _save_schema(node_id, reference_inputs, *, deprecated=False):
    return io.Schema(
        node_id=node_id, display_name="Save Latent+ (legacy)" if deprecated else "Save Latent+",
        category="FBnodes/Latent", is_deprecated=deprecated,
        description="Save a .latent package. Connect Save Video+ filename to use the same folder and name.",
        is_output_node=True, hidden=[io.Hidden.prompt, io.Hidden.unique_id],
        inputs=[
            io.String.Input("filename", default="Latents/%date%/latent_%time%",
                            tooltip="Output name or filename from Save Video+."),
            io.Latent.Input("latent"),
            io.Custom("MANAGER_DATA").Input("manager_data", optional=True),
            *reference_inputs,
            io.Image.Input("thumbnail", optional=True, tooltip="Optional cover image for Load Latent+."),
            io.String.Input("exec_start", default="", optional=True, socketless=True),
        ],
        outputs=[io.String.Output(display_name="filename")],
    )


def _save(filename, latent, manager_data, refs, thumbnail, exec_start, hidden):
    if latent is None:
        raise ValueError("Save Latent+ needs a latent.")
    bundle = latent.get("fbnodes", {})
    native = _latent_video_details({}, latent).get("minimax", {})
    path, video = _destination(filename, native or bundle.get("video") or {}, exec_start)
    if not path:
        return io.NodeOutput("")
    info = bundle.get("video")
    if video:
        fps, width, height, count, _ = GetVideoComponentsPlus._probe_video_metadata(None, video)
        if fps and width and height and count:
            info = _video_details(width, height, count, fps)
    tensors, metadata = prepare_package(latent, refs, manager_data, hidden.prompt,
                                        hidden.unique_id, info, _thumbnail(thumbnail, video))
    comfy.utils.save_torch_file(tensors, path, metadata=metadata)
    return io.NodeOutput(path)


class SaveLatentPlusV2(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return _save_schema("SaveLatentPlusV2", [
            io.Custom(REFERENCE_TYPE).Input("references", optional=True,
                tooltip="Connect Collect H3 References to store images, videos and audio."),
        ])

    @classmethod
    def execute(cls, filename, latent, manager_data=None, references=None, thumbnail=None, exec_start=""):
        refs = collect_media((latent or {}).get("fbnodes") or {}, references)
        return _save(filename, latent, manager_data, refs, thumbnail, exec_start, cls.hidden)


class SaveLatentPlus(io.ComfyNode):
    """Keep the original numbered sockets for workflows with direct media connections."""

    @classmethod
    def define_schema(cls):
        return _save_schema("SaveLatentPlus", reference_groups(), deprecated=True)

    @classmethod
    def execute(cls, filename, latent, manager_data=None, ref_images=None, ref_videos=None,
                ref_video_audios=None, ref_audios=None, thumbnail=None, exec_start=""):
        refs = _references(ref_images, ref_videos, ref_video_audios, ref_audios)
        if not refs:
            refs = (latent or {}).get("fbnodes", {}).get("images", {})
        return _save(filename, latent, manager_data, refs, thumbnail, exec_start, cls.hidden)
