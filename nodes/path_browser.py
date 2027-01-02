"""
Shared media path browser API for FBnodes Load+ nodes.

Provides a read-only directory browser that can navigate arbitrary folders
(like the LoRA List browser) plus a path-guarded raw-file route so previews
work for media that lives outside ComfyUI's input/output/temp trees.

Routes:
  GET /fbnodes/path-browser/list?path=&kind=   directory + media file listing
  GET /fbnodes/path-browser/file?path=         serve a single media file
"""

from __future__ import annotations

import asyncio
import io
import os
from typing import List

import folder_paths
import server

from ..py.latent_recipe import recipe_preview
from ..py.lora_utils import LORA_EXTENSIONS
from .save_video import REFERENCE_PREFIX, _is_reference, _latent_recipe, _latent_video_details


_WIN = os.name == "nt"

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
VIDEO_EXTS = {".mp4", ".webm", ".mov", ".avi", ".mkv", ".m4v", ".wmv"}
AUDIO_EXTS = {".wav", ".flac", ".mp3", ".m4a", ".ogg", ".aac", ".opus"}
ALL_MEDIA_EXTS = IMAGE_EXTS | VIDEO_EXTS | AUDIO_EXTS
_MEDIA_META_CACHE = {}


def _safe_abspath(path: str) -> str:
    return os.path.abspath(os.path.expanduser(path))


def _list_drives() -> List[str]:
    if not _WIN:
        return ["/"]
    drives = []
    for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        drive = f"{letter}:\\"
        if os.path.exists(drive):
            drives.append(drive)
    return drives


def _get_default_roots() -> List[str]:
    """Preset roots offered by the browser: input, output, then drive fallbacks."""
    roots: List[str] = []
    for getter in (folder_paths.get_input_directory, folder_paths.get_output_directory):
        try:
            ap = _safe_abspath(getter())
            if os.path.isdir(ap) and ap not in roots:
                roots.append(ap)
        except Exception:
            pass

    if not roots:
        roots = _list_drives()

    return roots


def _exts_for_kind(kind: str) -> set:
    kind = (kind or "media").lower()
    if kind == "image":
        return IMAGE_EXTS
    if kind == "video":
        return VIDEO_EXTS
    if kind == "audio":
        return AUDIO_EXTS
    if kind == "audiovideo":
        return AUDIO_EXTS | VIDEO_EXTS
    if kind == "all":
        return ALL_MEDIA_EXTS
    if kind == "latent":
        return {".latent"}
    if kind == "lora":
        return set(LORA_EXTENSIONS)
    # Default "media" = images + videos.
    return IMAGE_EXTS | VIDEO_EXTS


def _load_hidden_names(directory: str) -> set[str]:
    hidden_names: set[str] = set()
    hidden_file = os.path.join(directory, ".hidden")

    try:
        with open(hidden_file, "r", encoding="utf-8") as handle:
            for raw_line in handle:
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue

                normalized = line.replace("\\", "/")
                while normalized.startswith("./"):
                    normalized = normalized[2:]
                normalized = normalized.strip("/")
                if not normalized:
                    continue

                direct_child = normalized.split("/", 1)[0]
                if direct_child and direct_child not in {".", ".."}:
                    hidden_names.add(direct_child)
    except OSError:
        pass

    return hidden_names


def _probe_media_meta(file_path: str, ext: str) -> dict:
    """Probe media metadata (duration, width, height) for audio/video files."""
    if ext not in VIDEO_EXTS and ext not in AUDIO_EXTS:
        return {"duration": None, "width": None, "height": None}

    try:
        st = os.stat(file_path)
        cache_key = (file_path, int(st.st_mtime), int(st.st_size))
    except OSError:
        return {"duration": None, "width": None, "height": None}

    cached = _MEDIA_META_CACHE.get(cache_key)
    if cached is not None:
        return cached

    meta = {"duration": None, "width": None, "height": None}

    try:
        import av

        container = av.open(file_path)
        try:
            if container.duration:
                meta["duration"] = float(container.duration) / 1_000_000.0

            if ext in VIDEO_EXTS:
                stream = next((s for s in container.streams if s.type == "video"), None)
                if stream is not None:
                    if stream.width:
                        meta["width"] = int(stream.width)
                    if stream.height:
                        meta["height"] = int(stream.height)
                    if stream.duration is not None and stream.time_base is not None:
                        meta["duration"] = float(stream.duration * stream.time_base)
                    elif stream.frames and stream.average_rate:
                        fps = float(stream.average_rate)
                        if fps > 0:
                            meta["duration"] = float(stream.frames) / fps
            else:
                stream = next((s for s in container.streams if s.type == "audio"), None)
                if stream is not None and stream.duration is not None and stream.time_base is not None:
                    meta["duration"] = float(stream.duration * stream.time_base)
        finally:
            container.close()
    except Exception:
        pass

    if meta["duration"] is not None and meta["duration"] < 0:
        meta["duration"] = None

    _MEDIA_META_CACHE[cache_key] = meta
    return meta


def _matching_preview(path, names=None):
    """Use the listing's name set to avoid per-model disk probes in large folders."""
    base = os.path.splitext(path)[0]
    for ext in (".png", ".jpg", ".jpeg", ".webp", ".mp4", ".webm", ".mov", ".avi"):
        candidate = base + ext
        if (candidate in names if names is not None else os.path.isfile(candidate)):
            return candidate
    return None


@server.PromptServer.instance.routes.get("/fbnodes/lora-browser/preview")
async def lora_preview(request):
    path = request.query.get("path", "")
    if os.path.splitext(path)[1].lower() not in LORA_EXTENSIONS:
        return server.web.json_response({"preview": None})
    return server.web.json_response({"preview": _matching_preview(path)})


@server.PromptServer.instance.routes.get("/fbnodes/path-browser/list")
async def path_browser_list(request):
    """Read-only browser for directories and media files under any path."""
    try:
        path = request.query.get("path", "").strip()
        kind = request.query.get("kind", "media").strip()
        allowed_exts = _exts_for_kind(kind)
        roots = _get_default_roots()

        if not path:
            return server.web.json_response(
                {"ok": True, "mode": "roots", "roots": roots}
            )

        current = _safe_abspath(path)
        if not os.path.isdir(current):
            return server.web.json_response(
                {"ok": False, "error": "Folder not found"}, status=404
            )

        dirs = []
        files = []
        hidden_names = _load_hidden_names(current)

        try:
            entries = list(os.scandir(current))
        except PermissionError:
            return server.web.json_response(
                {"ok": False, "error": "Access denied"}, status=403
            )

        preview_names = set() if kind in ("lora", "latent") and request.query.get("previews") == "1" else None
        for entry in entries:
            name = entry.name
            if name.startswith(".") or name in hidden_names:
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    dirs.append({"name": name, "path": _safe_abspath(entry.path)})
                elif entry.is_file(follow_symlinks=False):
                    ext = os.path.splitext(name)[1].lower()
                    if preview_names is not None and ext in IMAGE_EXTS | VIDEO_EXTS:
                        preview_names.add(entry.path)
                    if ext in allowed_exts:
                        size = None
                        modified = None
                        duration = None
                        width = None
                        height = None
                        try:
                            st = entry.stat(follow_symlinks=False)
                            size = int(st.st_size)
                            modified = float(st.st_mtime)
                        except OSError:
                            pass

                        media_meta = _probe_media_meta(entry.path, ext)
                        duration = media_meta.get("duration")
                        width = media_meta.get("width")
                        height = media_meta.get("height")

                        files.append(
                            {
                                "name": name,
                                "path": _safe_abspath(entry.path),
                                "size": size,
                                "modified": modified,
                                "duration": duration,
                                "width": width,
                                "height": height,
                            }
                        )
            except OSError:
                continue

        if preview_names is not None:
            for file in files:
                file["preview"] = _matching_preview(file["path"], preview_names)
                if kind == "latent" and not file["preview"]:
                    file["preview"] = file["path"]

        dirs.sort(key=lambda x: x["name"].lower())
        files.sort(key=lambda x: x["name"].lower())

        parent = os.path.dirname(current.rstrip("\\/"))
        parent_path = parent if parent and parent != current else None

        return server.web.json_response(
            {
                "ok": True,
                "mode": "browse",
                "current_path": current,
                "parent_path": parent_path,
                "roots": roots,
                "dirs": dirs,
                "files": files,
            }
        )
    except Exception as e:
        return server.web.json_response({"ok": False, "error": str(e)}, status=500)


def _latent_info(path):
    """Inspect the safetensors header without loading samples or reference media."""
    from safetensors import safe_open

    with safe_open(path, framework="pt", device="cpu") as handle:
        metadata = handle.metadata() or {}
        keys = set(handle.keys())
        shape = handle.get_slice("latent_tensor").get_shape() if "latent_tensor" in keys else None
        refs = [key[len(REFERENCE_PREFIX):] for key in keys if key.startswith(REFERENCE_PREFIX)]
        refs = [name for name in refs if _is_reference(name)]
    info = recipe_preview(_latent_recipe(path, metadata))
    info["references"] = sorted(refs, key=lambda name: (name.rsplit("_", 1)[0], len(name), name))
    info["details"] = _latent_video_details(metadata, {}, video_shape=shape)
    info["cover"] = REFERENCE_PREFIX + "thumbnail" in keys
    stem = os.path.splitext(path)[0]
    info["video_preview"] = next((stem + ext for ext in (".mp4", ".mov", ".webm", ".avi")
                                  if os.path.isfile(stem + ext)), None)
    return info


@server.PromptServer.instance.routes.get("/fbnodes/path-browser/latent-info")
async def latent_info(request):
    path = os.path.realpath(_safe_abspath(request.query.get("path", "").strip()))
    if not path.lower().endswith(".latent"):
        return server.web.Response(status=400)
    if not os.path.isfile(path):
        return server.web.Response(status=404)
    try:
        info = await asyncio.to_thread(_latent_info, path)
        info["modified"] = os.path.getmtime(path)
    except Exception:
        return server.web.Response(status=422)
    return server.web.json_response(info, headers={"Cache-Control": "no-store"})


@server.PromptServer.instance.routes.post("/fbnodes/path-browser/latent-cuts")
async def latent_cuts(request):
    from .clip_stitcher import latent_cuts as read_cuts

    try:
        entries = await request.json()
        if not isinstance(entries, list) or any(
            not isinstance(row, dict) or not isinstance(row.get("file"), str) or not row["file"]
            for row in entries
        ):
            return server.web.Response(status=400)
        rows = await asyncio.to_thread(read_cuts, entries)
    except (TypeError, ValueError):
        return server.web.Response(status=422)
    return server.web.json_response(rows, headers={"Cache-Control": "no-store"})


def _latent_reference_preview(path, name):
    """Only read the first frame of a named image or video reference."""
    from PIL import Image
    from safetensors import safe_open

    if not _is_reference(name) or "audio_" in name:
        return None
    with safe_open(path, framework="pt", device="cpu") as handle:
        key = REFERENCE_PREFIX + name
        if key not in handle.keys():
            return None
        view = handle.get_slice(key)
        shape = view.get_shape()
        if (len(shape) != 4 or min(shape) < 1 or shape[3] not in (3, 4)
                or shape[1] * shape[2] > 32 * 1024 * 1024
                or view.get_dtype() not in ("F16", "BF16", "F32", "U8")):
            return None
        frame = view[0]
        # Subsample very large frames before converting to float. Never modify the mapped data.
        step = max(1, max(shape[1:3]) // 768)
        pixels = frame[::step, ::step, :3]
        if view.get_dtype() != "U8":
            pixels = pixels.float().clamp(0, 1).mul(255).round().byte()
        image = Image.fromarray(pixels.contiguous().numpy())
        image.thumbnail((768, 768))
        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", quality=88)
        return buffer.getvalue()


def _latent_thumbnail(path):
    """Read only the bounded RGB preview, never serve the latent itself."""
    from safetensors import safe_open
    from PIL import Image

    with safe_open(path, framework="pt", device="cpu") as handle:
        key = "fbnodes.reference.thumbnail"
        if key not in handle.keys():
            return None
        view = handle.get_slice(key)
        shape = view.get_shape()
        if len(shape) != 3 or shape[2] != 3 or not all(0 < n <= 480 for n in shape) or view.get_dtype() != "U8":
            return None
        buffer = io.BytesIO()
        Image.fromarray(handle.get_tensor(key).numpy()).save(buffer, format="PNG")
        return buffer.getvalue()


@server.PromptServer.instance.routes.get("/fbnodes/path-browser/file")
async def path_browser_file(request):
    """Serve a single media file by absolute path (extension-guarded)."""
    try:
        path = request.query.get("path", "").strip()
        if not path:
            return server.web.json_response(
                {"ok": False, "error": "Missing path"}, status=400
            )

        real_path = os.path.realpath(_safe_abspath(path))

        if not os.path.isfile(real_path):
            return server.web.json_response(
                {"ok": False, "error": "File not found"}, status=404
            )

        # Only ever serve known media extensions, never arbitrary files.
        ext = os.path.splitext(real_path)[1].lower()
        if ext == ".latent":
            reference = request.query.get("reference")
            try:
                if reference:
                    thumbnail = await asyncio.to_thread(_latent_reference_preview, real_path, reference)
                else:
                    thumbnail = await asyncio.to_thread(_latent_thumbnail, real_path)
            except Exception:
                thumbnail = None
            if not thumbnail:
                return server.web.Response(status=404)
            return server.web.Response(body=thumbnail, content_type="image/jpeg" if reference else "image/png",
                                       headers={"Cache-Control": "no-cache"})
        if ext not in ALL_MEDIA_EXTS:
            return server.web.json_response(
                {"ok": False, "error": "Unsupported file type"}, status=403
            )

        headers = {"Cache-Control": "no-cache"}
        return server.web.FileResponse(real_path, headers=headers)
    except Exception as e:
        return server.web.json_response({"ok": False, "error": str(e)}, status=500)


@server.PromptServer.instance.routes.post("/fbnodes/path-browser/delete")
async def path_browser_delete(request):
    """Delete a single media file by absolute path or source + relative filename."""
    try:
        data = await request.json()
        source = (data.get("source") or "").strip().lower()
        filename = (data.get("filename") or "").strip()
        path = (data.get("path") or "").strip()

        if source in ("input", "output") and filename:
            base_dir = (
                folder_paths.get_output_directory()
                if source == "output"
                else folder_paths.get_input_directory()
            )
            file_path = os.path.realpath(
                os.path.join(base_dir, filename.replace("/", os.sep))
            )
            real_base = os.path.realpath(base_dir)
            if not file_path.startswith(real_base):
                return server.web.json_response(
                    {"ok": False, "error": "Invalid path"}, status=403
                )
        elif path:
            file_path = os.path.realpath(_safe_abspath(path))
        else:
            return server.web.json_response(
                {"ok": False, "error": "Missing path"}, status=400
            )

        if not os.path.isfile(file_path):
            return server.web.json_response(
                {"ok": False, "error": "File not found"}, status=404
            )

        ext = os.path.splitext(file_path)[1].lower()
        if ext not in ALL_MEDIA_EXTS:
            return server.web.json_response(
                {"ok": False, "error": "Unsupported file type"}, status=403
            )

        os.remove(file_path)
        return server.web.json_response({"ok": True})
    except Exception as e:
        return server.web.json_response({"ok": False, "error": str(e)}, status=500)
