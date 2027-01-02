"""Review and save H3 shots one at a time, then stitch the approved latents."""

import asyncio
import json
from pathlib import Path
import secrets
import shutil
import tempfile
import uuid

import av
from aiohttp import web
import comfy.model_management as mm
import comfy.utils
import folder_paths
from comfy.cli_args import args
from safetensors import safe_open
from server import PromptServer

from ..py.h3_batch import (
    approvals, context_for, draft_path, inside, latest_stitches, pass_order, project_dir, publish, resolve_link,
    list_projects, read_project, save_project, take_folder, take_history,
)
from ..py.h3_stitch import STITCH_PRESETS, stitch_frame, stitch_video_stream
from ..py.latent_preview import sampler_preview
from ..py.minimax_upscale import recipe_prompt
from .clip_stitcher import stitch_latents
from .minimax_upscale import MiniMaxH3UpscalerPlus, UpscalerValidation
from .save_latent import prepare_package, _thumbnail
from .save_video import _latent_recipe, _load_latent_bundle, _metadata_object
from .video_review import request_review


def _preset_fields():
    schema = MiniMaxH3BatchUpscalerPlus.INPUT_TYPES()
    return {key: spec for group in ("required", "optional") for key, spec in schema[group].items()
            if key not in ("project", "clip_list", "stitch", "audio_fade")}


@PromptServer.instance.routes.get("/fbnodes/h3-batch/projects")
async def batch_projects(request):
    try:
        output = folder_paths.get_output_directory()
        if "name" in request.query:
            data = await asyncio.to_thread(read_project, output, request.query["name"], _preset_fields())
        else:
            data = await asyncio.to_thread(list_projects, output)
        return web.json_response(data)
    except (OSError, ValueError) as exc:
        return web.json_response({"error": str(exc)}, status=400)


@PromptServer.instance.routes.post("/fbnodes/h3-batch/projects")
async def batch_save_project(request):
    try:
        data = await request.json()
        if (not isinstance(data, dict) or not isinstance(data.get("name"), str)
                or data.get("action") not in ("create", "update") or "preset" not in data):
            raise ValueError("Choose a project and its settings.")
        result = await asyncio.to_thread(
            save_project, folder_paths.get_output_directory(), data["name"], _preset_fields(), data["preset"],
            create=data["action"] == "create", revision=data.get("revision"))
        return web.json_response(result)
    except FileExistsError as exc:
        return web.json_response({"error": str(exc)}, status=409)
    except (ValueError, OSError) as exc:
        return web.json_response({"error": str(exc)}, status=400)


def _status(project, files, include_stitches=False):
    output = Path(folder_paths.get_output_directory()).resolve()
    root = project_dir(output, project)
    rows = []
    paths = [Path(file).expanduser().resolve() for file in files]
    for file in files:
        try:
            path = draft_path(file)
            takes = approvals(root, path)
            row = {str(stage): str(take) for stage, take in takes.items() if take}
            rows.append(row)
        except (OSError, ValueError) as exc:
            rows.append({"error": str(exc)})
            continue
        try:
            recipe = _latent_recipe(str(path)) or {}
            if not recipe_prompt(recipe):
                row["error"] = f"{path.name} has no saved prompt. Save the draft with manager_data."
            record = recipe.get("h3_continuity") or {}
            key = resolve_link(path, record, "keystone", output, paths)
            if key:
                row["keystone"] = key.name
                row["key_index"] = paths.index(key) if key in paths else -1
                row["missing"] = [stage for stage, take in approvals(root, key).items() if not take]
        except Exception as exc:
            row["error"] = f"{path.name} · {exc}"
    return {"clips": rows, "stitches": latest_stitches(root)} if include_stitches else rows


@PromptServer.instance.routes.post("/fbnodes/h3-batch/status")
async def batch_status(request):
    try:
        data = await request.json()
        if not isinstance(data, dict) or not isinstance(data.get("project"), str):
            raise ValueError("Choose an output project.")
        files = data.get("files")
        if not isinstance(files, list) or not all(isinstance(f, str) for f in files):
            raise ValueError("Expected a list of latent filenames.")
        result = await asyncio.to_thread(_status, data["project"], files, data.get("include_stitches"))
        return web.json_response(result)
    except (ValueError, OSError) as exc:
        return web.json_response({"error": str(exc)}, status=400)


@PromptServer.instance.routes.post("/fbnodes/h3-batch/takes")
async def batch_takes(request):
    try:
        data = await request.json()
        if (not isinstance(data, dict) or not isinstance(data.get("project"), str)
                or not isinstance(data.get("file"), str) or data.get("stage") not in (1, 2)
                or ("select" in data and not isinstance(data["select"], str))):
            raise ValueError("Choose a draft and a pass.")
        root = project_dir(Path(folder_paths.get_output_directory()).resolve(), data["project"])
        draft = draft_path(data["file"])
        result = await asyncio.to_thread(take_history, root, draft, data["stage"], data.get("select"))
        return web.json_response(result)
    except (ValueError, OSError) as exc:
        return web.json_response({"error": str(exc)}, status=400)


def _draft_workflow(draft):
    """Read the original graph without loading tensors or decoding video."""
    def extract(tags):
        tags = {k.lower(): v for k, v in tags.items()}
        comment = _metadata_object(tags.get("comment")) or {}
        workflow = _metadata_object(tags.get("workflow")) or _metadata_object(comment.get("workflow"))
        if not workflow or not isinstance(workflow.get("nodes"), list):
            return {}
        prompt = _metadata_object(tags.get("prompt")) or _metadata_object(comment.get("prompt"))
        return {"workflow": workflow, **({"prompt": prompt} if prompt else {})}

    with safe_open(str(draft), framework="pt", device="cpu") as handle:
        metadata = extract(handle.metadata() or {})
    if metadata:
        return metadata
    # Standalone latent packages can have the workflow only in the matching video.
    for suffix in (".mp4", ".mov", ".webm", ".avi", ".mkv"):
        movie = draft.with_suffix(suffix)
        if not movie.is_file():
            continue
        try:
            with av.open(str(movie)) as source:
                metadata = extract(source.metadata)
            if metadata:
                return metadata
        except (av.FFmpegError, OSError, ValueError):
            continue
    return {}


def _save_take(folder, stage, stem, movie, latent, recipe, *, requeued=False):
    def write(tmp):
        name = stem + "_Upscale"
        path = tmp / (name + ".mp4")
        shutil.copyfile(movie, path)
        bundle = latent["fbnodes"]
        tensors, metadata = prepare_package(latent, bundle["images"], recipe, None, None,
                                            bundle["video"], _thumbnail(None, str(path)))
        target = tmp / (name + ".latent")
        comfy.utils.save_torch_file(tensors, str(target), metadata=metadata)
        mm.throw_exception_if_processing_interrupted()
        return target.name

    return publish(folder, stage, write, requeued=requeued)


def _render_take(draft, stage, source, folder, record, sources, settings, preview, review, timeout,
                 unique_id, graph_id, progress, workflow_tags):
    latent = _load_latent_bundle(str(source))
    bundle = latent["fbnodes"]
    bundle["continuity"] = record
    if not recipe_prompt(bundle.get("manager_data") or {}):
        raise ValueError(f"{source.name} has no saved prompt. Save a draft with manager_data first.")
    while True:
        mm.throw_exception_if_processing_interrupted()
        seed = secrets.randbits(50)
        progress("Generating", seed)
        with sampler_preview(preview):
            video, refined, recipe = MiniMaxH3UpscalerPlus().upscale(
                latent=latent, conditioning="Image to Video", batch_sources=sources, seed=seed, **settings)
        # Use the same browser-playable file for review and publication. The next
        # pass and final stitch read full precision tensors, never this MP4.
        temp = Path(folder_paths.get_temp_directory())
        temp.mkdir(parents=True, exist_ok=True)
        movie = temp / f"h3_preview_{uuid.uuid4().hex}.mp4"
        try:
            video.save_to(str(movie), bit_depth=8, crf=16, metadata={"manager_data": recipe, **workflow_tags})
            del video
            mm.throw_exception_if_processing_interrupted()
            if review:
                progress("Review", seed)
                decision = request_review(str(movie), unique_id, graph_id, 24, timeout, "cancel",
                                          batch_label=f"Pass {stage} · {draft.stem}")
                if decision == "requeue":
                    _save_take(folder, stage, draft.stem, str(movie), refined, recipe, requeued=True)
                    del refined, recipe
                    continue
                if decision != "proceed":
                    raise mm.InterruptProcessingException()
            return _save_take(folder, stage, draft.stem, str(movie), refined, recipe)
        finally:
            movie.unlink(missing_ok=True)


def _stitch(root, drafts, takes, stage, settings, quality, workflow_tags):
    paths = []
    for draft in drafts:
        approved = takes[draft][stage]
        if not approved:
            raise ValueError(f"Approve Pass {stage} of {draft.name} before stitching.")
        paths.append(str(approved))
    target = inside(root, f"Stitch_Pass{stage}_{quality}_{uuid.uuid4().hex[:10]}.mp4")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        staged = Path(tmp) / target.name
        options = {"movflags": "use_metadata_tags"} if workflow_tags else {}
        with av.open(str(staged), "w", options=options) as output:
            for key, value in workflow_tags.items():
                output.metadata[key] = json.dumps(value)
            video = stitch_video_stream(output, quality)
            audio = None

            def encode(frames, rate, channels):
                nonlocal audio
                if audio is None:
                    video.height, video.width = frames.shape[1:3]
                    audio = output.add_stream("aac", rate=rate, layout={1: "mono", 2: "stereo"}[channels])
                    if quality == "Final":
                        audio.bit_rate = 256_000 if channels == 2 else 128_000
                for image in frames:
                    mm.throw_exception_if_processing_interrupted()
                    output.mux(video.encode(stitch_frame(image, quality)))

            sound = stitch_latents(paths, [{} for _ in paths], 0, settings["video_vae"],
                                   settings["audio_vae"], write_frames=encode)
            output.mux(video.encode(None))
            wave = sound["waveform"][0].float().contiguous().numpy()
            frame = av.AudioFrame.from_ndarray(wave, format="fltp", layout=audio.layout.name)
            frame.sample_rate = sound["sample_rate"]
            frame.pts = 0
            output.mux(audio.encode(frame))
            output.mux(audio.encode(None))
        mm.throw_exception_if_processing_interrupted()
        staged.rename(target)
    return str(target)


class MiniMaxH3BatchUpscalerPlus(UpscalerValidation):
    CATEGORY = "FBnodes/Latent"
    FUNCTION = "run"
    OUTPUT_NODE = True
    RETURN_TYPES = ()
    DESCRIPTION = "Upscale, review and stitch a sequence of MiniMax H3 latent packages."

    @classmethod
    def INPUT_TYPES(cls):
        base = MiniMaxH3UpscalerPlus.INPUT_TYPES()
        shared = {**base["required"], **base["optional"]}
        fields = {
            "project": ("STRING", {"default": "Sequence"}),
            "run_mode": (["Pass 1", "Both", "Pass 2", "Stitch only"],),
            "review": ("BOOLEAN", {"default": True}),
            "timeout": ("INT", {"default": 120, "min": 0, "max": 3600}),
        }
        for stage, mp, steps, denoise in ((1, 0.4, 4, 0.75), (2, 1.0, 2, 0.35)):
            for name, default in (("megapixels", mp), ("steps", steps), ("denoise", denoise)):
                kind, opts = shared[name]
                fields[f"{name}_{stage}"] = (kind, {**opts, "default": default})
        for name in ("sampler_name", "scheduler", "shift_video", "shift_audio", "filter_h3",
                     "model", "clip", "video_vae", "audio_vae", "turbo_lora", "turbo_strength",
                     "filter_upsamplers", "upscaler", "refiner", "refiner_strength"):
            fields[name] = shared[name]
        fields.update({
            "clip_list": ("STRING", {"default": "[]", "socketless": True}),
            # Retain widget slots for saved graphs. Only the per-pass button queues a cut.
            "stitch": (["Off", "Pass 1", "Pass 2"],),
            "audio_fade": ("FLOAT", {"default": 0.12, "min": 0.0, "max": 10.0, "step": 0.01}),
        })
        return {
            "required": fields,
            "optional": {
                "preview": ("BOOLEAN", {"default": True}),
                "stitch_quality": (list(STITCH_PRESETS), {"default": "Standard"}),
                **{key: shared[key] for key in ("upscale_method", "upscaler_2d", "sharpness")},
                "attach_workflow": ("BOOLEAN", {"default": False}),
            },
            "hidden": {"unique_id": "UNIQUE_ID", "extra_pnginfo": "EXTRA_PNGINFO"},
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def run(self, project, run_mode, review, timeout, clip_list, stitch, audio_fade,
            unique_id=None, extra_pnginfo=None, preview=True, stitch_quality="Standard",
            attach_workflow=False, **settings):
        output = Path(folder_paths.get_output_directory()).resolve()
        root = project_dir(output, project)
        entries = json.loads(clip_list)
        # The Pass dropdown submits a one-off request with the original timeline
        # for neighbour holds. The saved widget always remains an ordinary list.
        target = None
        if isinstance(entries, dict):
            if run_mode not in ("Pass 1", "Pass 2") or not isinstance(entries.get("target"), str):
                raise ValueError("Choose a clip and one pass.")
            target = draft_path(entries["target"])
            entries = entries.get("clips")
        if not isinstance(entries, list) or not all(isinstance(e, dict) and isinstance(e.get("file"), str)
                                                    for e in entries):
            raise ValueError("Use Add clips to choose draft latents.")
        entries = [e for e in entries if e.get("enabled") is not False]
        if target:
            entries = [e for e in entries if Path(e["file"]).is_file()]
        drafts = [draft_path(e["file"]) for e in entries]
        if target and target not in drafts:
            raise ValueError("Enable the clip before generating it.")
        if not drafts or len(set(drafts)) != len(drafts):
            raise ValueError("Enable one or more distinct H3 draft latents.")
        stages = {"Pass 1": (1,), "Both": (1, 2), "Pass 2": (2,), "Stitch only": ()}[run_mode]
        if not stages and stitch == "Off":
            raise ValueError("Click Stitch under the desired pass in the clip list.")
        graph_id = str(((extra_pnginfo or {}).get("workflow") or {}).get("id") or "")
        if review and stages and not graph_id:
            raise ValueError("Review needs a workflow tab. Disable Review for API runs.")
        takes = {path: approvals(root, path) for path in drafts}
        redo = {path: e.get("redo") or {} for path, e in zip(drafts, entries)}
        records, links = {}, {}
        if stages:
            target_index = drafts.index(target) if target else None
            for index, path in enumerate(drafts):
                # Only a following continuation can supply an inferred tail.
                neighbour = target is not None and target != path
                if neighbour and (index != target_index + 1 or not takes[path][stages[0]]):
                    links[path] = {}
                    continue
                recipe = _latent_recipe(str(path)) or {}
                if not neighbour and not recipe_prompt(recipe):
                    raise ValueError(f"{path.name} has no saved prompt. Save a draft with manager_data first.")
                record = recipe.get("h3_continuity") or {}
                records[path] = record
                roles = ("before",) if neighbour else ("keystone", "before", "after")
                links[path] = {role: resolve_link(path, record, role, output, drafts) for role in roles}
                if neighbour:
                    continue
                for other in links[path].values():
                    if other and other not in takes:
                        takes[other] = approvals(root, other)
        server = PromptServer.instance

        def report(status, seed=None, message=None):
            server.send_sync("fbnodes.h3_batch", {
                "graph_id": graph_id, "node_id": str(unique_id), "project": project,
                "file": str(path), "stage": stage, "status": status, "seed": seed, "message": message,
            }, server.client_id)

        missing_workflows = set()

        def workflow_for(draft):
            if not attach_workflow:
                return {}
            tags = {} if args.disable_metadata else _draft_workflow(draft)
            if not tags:
                missing_workflows.add(draft.name)
            return tags

        options = {i: {name: settings.pop(f"{name}_{i}") for name in ("megapixels", "steps", "denoise")}
                   for i in (1, 2)}
        models = {}
        generated = 0
        for stage in stages:
            if target:
                if stage == 2 and not takes[target][1]:
                    raise ValueError(f"{target.name} needs an approved Pass 1 first.")
                order = [target]
            else:
                order = pass_order(drafts, stage, links, takes, redo)
            for path in order:
                source = path if stage == 1 else takes[path][1]
                folder = take_folder(root, path) if stage == 1 else source.parent
                record, sources = context_for(path, stage, drafts, records, links, takes, redo,
                                              warn=lambda message: report("Warning", message=message))
                try:
                    _render_take(path, stage, source, folder, record, sources,
                                 {**settings, **options[stage], "batch_models": models},
                                 preview, review, timeout, unique_id, graph_id, report, workflow_for(path))
                finally:
                    report("Refresh")
                takes[path] = approvals(root, path)
                generated += 1

        models.clear()
        movie = ""
        if not stages:
            movie = _stitch(root, drafts, takes, int(stitch[-1]), settings, stitch_quality,
                            workflow_for(drafts[0]))
        result = {"project": project, "generated": generated, "movie": movie}
        if missing_workflows:
            result["warning"] = "Workflow not attached. " + (
                "ComfyUI metadata is disabled." if args.disable_metadata else
                "No original workflow found for " + ", ".join(sorted(missing_workflows)))
        return {"ui": {"h3_batch": [result]}, "result": ()}
