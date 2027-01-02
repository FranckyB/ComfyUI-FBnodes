"""Upscale a MiniMax H3 AV latent with a learned 2D or 3D upscaler."""

import json
import secrets

import comfy.samplers
import folder_paths
import torch

from ..py.minimax_upscale import (
    FOLDERS, SELECT, active_conditioning, collect_media, encode_video, file_choices, fit_waveform, recipe_loras, recipe_mods, recipe_prompt,
    preview_soundtrack, reference_inputs, target_size,
)
from ..py.h3_continuity import OverlapNoise, apply_context, context_model, streams
from .save_video import _latent_recipe, _read_latent_file, _recipe_json, _video_details, _video_recipe


class UpscalerValidation:
    @classmethod
    def VALIDATE_INPUTS(cls, upscaler=None, upscaler_2d=None):
        # Comfy would otherwise reject a missing file for the inactive method.
        # Resolve only the selected file at execution, after links are known.
        return True


class MiniMaxH3UpscalerPlus(UpscalerValidation):
    CATEGORY = "FBnodes/Latent"
    RETURN_TYPES = ("VIDEO", "LATENT", "MANAGER_DATA")
    RETURN_NAMES = ("video", "latent", "manager_data")
    FUNCTION = "upscale"
    DESCRIPTION = (
        "Connect Load Latent+ to restore a MiniMax H3 clip, prompt, LoRAs and references. "
        "Without a latent, the node encodes the video input at 24 fps. "
        "Manual mode lets you override conditioning, the recipe and references. "
        "The original audio and frame count are preserved."
    )

    @classmethod
    def INPUT_TYPES(cls):
        def files(key):
            try:
                names = folder_paths.get_filename_list(FOLDERS[key])
            except KeyError:
                names = []
            return file_choices(key, names)

        return {
            "required": {
                "conditioning": (["Image to Video", "Ref to Video"],),
                "megapixels": ("FLOAT", {"default": 1.0, "min": 0.01, "max": 16.0, "step": 0.01}),
                "model": files("model"),
                "upscaler": files("upscaler"),
                "refiner": files("refiner"),
                "refiner_strength": ("FLOAT", {"default": 0.6, "min": -10.0, "max": 10.0, "step": 0.01}),
                "steps": ("INT", {"default": 2, "min": 1, "max": 200}),
                "denoise": ("FLOAT", {"default": 0.35, "min": 0.01, "max": 1.0, "step": 0.01}),
                "sampler_name": (comfy.samplers.KSampler.SAMPLERS, {"default": "er_sde"}),
                "scheduler": (comfy.samplers.KSampler.SCHEDULERS, {"default": "sgm_uniform"}),
                "shift_video": ("FLOAT", {"default": 12.0, "min": 0.01, "max": 100.0, "step": 0.01}),
                "shift_audio": ("FLOAT", {"default": 3.0, "min": 0.01, "max": 100.0, "step": 0.01}),
                "clip": files("clip"),
                "video_vae": files("video_vae"),
                "audio_vae": files("audio_vae"),
            },
            "optional": {
                "latent": ("LATENT", {"tooltip": "Takes priority over video in both modes."}),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff, "control_after_generate": True}),
                "manager_data": ("MANAGER_DATA", {"lazy": True, "tooltip": "Manual mode replaces the embedded recipe."}),
                "references": ("H3_REFMOD_REFERENCES", {"lazy": True, "tooltip": "Manual mode uses Collect H3 References."}),
                "prompt": ("STRING", {"forceInput": True, "lazy": True, "tooltip": "Manual mode replaces just the prompt."}),
                "mode": (["Automatic", "Manual"], {"default": "Automatic"}),
                "filter_h3": ("BOOLEAN", {"default": True}),
                "turbo_lora": (["None", *folder_paths.get_filename_list("loras")], {"default": "None"}),
                "turbo_strength": ("FLOAT", {"default": 1.0, "min": -10.0, "max": 10.0, "step": 0.01}),
                "filter_upsamplers": ("BOOLEAN", {"default": True}),
                "video": ("VIDEO", {"lazy": True, "tooltip": "Encoded at 24 fps only when no latent is supplied."}),
                "upscale_method": (["3D", "2D"], {"default": "2D"}),
                "upscaler_2d": files("upscaler_2d"),
                "sharpness": ("INT", {"default": 2, "min": 1, "max": 6, "step": 1}),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **inputs):
        # Comfy supplies a placeholder for a linked seed during cache checks.
        return False if "seed" in inputs else float("nan")

    def check_lazy_status(self, mode="Automatic", **inputs):
        keys = ["manager_data", "references", "prompt"] if mode == "Manual" else []
        if inputs.get("latent") is None:
            keys.append("video")
        return [key for key in keys if key in inputs and inputs[key] is None]

    def upscale(self, conditioning, megapixels, model, upscaler, refiner, refiner_strength,
                steps, denoise, sampler_name, scheduler, shift_video, shift_audio,
                clip, video_vae, audio_vae, latent=None, manager_data=None, references=None, prompt=None,
                mode="Automatic", filter_h3=True, turbo_lora="None", turbo_strength=1.0,
                seed=None, filter_upsamplers=True, video=None, upscale_method="2D",
                upscaler_2d=SELECT, sharpness=2, *, batch_sources=None, batch_models=None):
        import nodes
        from comfy_extras import nodes_custom_sampler as sampling
        from comfy_extras.nodes_audio import VAEDecodeAudio
        from comfy_extras.nodes_hunyuan import LatentUpscaleModelLoader
        from comfy_extras.nodes_lt import LTXVConcatAVLatent, LTXVSeparateAVLatent
        from comfy_extras.nodes_minimax_h3 import (
            MiniMaxH3ImageToVideo, MiniMaxH3LatentUpscaleWithModel, MiniMaxH3ReferenceToVideo, MiniMaxH3SigmaShift,
        )
        from comfy_extras.nodes_video import CreateVideo
        from comfy_api.input_impl import VideoFromFile

        if latent is None and video is None:
            raise ValueError("Connect a MiniMax H3 latent or a video.")
        use_2d = upscale_method == "2D"
        if use_2d:
            upscaler = upscaler_2d
        if not upscaler or upscaler == SELECT:
            raise ValueError(f"Select a MiniMax H3 {upscale_method} model from latent_upscale_models.")
        if upscaler not in folder_paths.get_filename_list(FOLDERS["upscaler"]):
            raise ValueError(f"Missing {upscale_method} upscaler in latent_upscale_models: {upscaler}")
        for key, file in (("model", model), ("clip", clip),
                          ("video_vae", video_vae), ("audio_vae", audio_vae)):
            if file == SELECT:
                raise ValueError(f"Select a MiniMax H3 {key} from {FOLDERS[key]}.")
        bundle = (latent or {}).get("fbnodes") or {}
        if mode == "Automatic":
            manager_data = references = prompt = None
        source = manager_data if manager_data is not None else bundle.get("manager_data")
        if latent is None:
            components = video.get_components()
            if manager_data is None:
                # Reading a stream source from a generated VIDEO can trigger a full encode.
                path = video.get_stream_source() if isinstance(video, VideoFromFile) else None
                source = _video_recipe(path if isinstance(path, str) else None, getattr(components, "metadata", None))
        recipe = json.loads(_recipe_json(source)) if source else {"version": 2, "models": {}}
        block = recipe.setdefault("models", {}).setdefault("model_a", {})
        text = prompt if prompt is not None else recipe_prompt(recipe)
        media = collect_media(bundle, references)
        if mode == "Automatic":
            source_mode = active_conditioning(block, media)
            conditioning = "Ref to Video" if source_mode == "ref2va" else "Image to Video"
        elif conditioning == "Ref to Video":
            source_mode = "ref2va"
        else:
            source_mode = "i2va" if any(k in media for k in ("image_1", "image_2")) else "t2va"
        # Match Prompt Manager V2 -> Apply LoRA+ when the prompt uses multiple stacks.
        rows = list(block.get("loras") or [])
        if recipe.get("_source") == "PromptManager":
            for slot in ("model_b", "model_c", "model_d"):
                rows.extend(recipe["models"].get(slot, {}).get("loras") or [])
        loras = recipe_loras(rows, folder_paths.get_filename_list("loras")) if rows else []
        mods = recipe_mods(recipe.get("refmods", []), nodes.NODE_CLASS_MAPPINGS)

        if latent is not None:
            width, height, length = target_size(latent, megapixels)
            count = length
            visual, audio = LTXVSeparateAVLatent.execute({"samples": latent["samples"]}).result
            if "sample_rate" in latent:
                audio["sample_rate"] = latent["sample_rate"]

        def load(key, loader):
            # Cache only unpatched loaders for this queue item. Each shot still
            # gets its own conditioning, LoRAs, RefMods and sampler state.
            if batch_models is None:
                return loader()
            if key not in batch_models:
                batch_models[key] = loader()
            return batch_models[key]

        vae, = load("video", lambda: nodes.VAELoader().load_vae(video_vae))
        sound_vae, = load("audio", lambda: nodes.VAELoader().load_vae(audio_vae))
        if latent is None:
            visual, audio, sound, (width, height, length), count = encode_video(components, vae, sound_vae, megapixels)
            del components
        else:
            sound, = VAEDecodeAudio.execute(sound_vae, audio).result

        # Scale the video stream alone. Keep the source audio masked throughout refinement.
        if use_2d:
            from ..py.h3_upscale_2d import load_2d
            scaler = load("upscaler_2d", lambda: load_2d(upscaler, sharpness))
        else:
            scaler, = load("upscaler", lambda: LatentUpscaleModelLoader.execute(upscaler).result)
        scaled, = MiniMaxH3LatentUpscaleWithModel.execute(scaler, visual, width, height).result
        # Only the batch planner can supply approved neighbours for this pass.
        sources = {}
        neighbour_noise = {}
        for role, path in (batch_sources or {}).items():
            neighbour = _read_latent_file(str(path), references=())[0]
            neighbour["fbnodes"] = {"source_path": str(path)}
            neighbour_shape = streams(neighbour)[0].shape
            if role != "keystone":
                # Keep fresh seeds for retakes while matching an existing
                # same-size neighbour, even from an earlier Comfy session.
                if neighbour_shape[-2:] == scaled["samples"].shape[-2:]:
                    saved_recipe = _latent_recipe(str(path)) or {}
                    sampler_info = saved_recipe.get("models", {}).get("model_a", {}).get("sampler", {})
                    neighbour_seed = sampler_info.get("seed")
                    if type(neighbour_seed) is int and 0 <= neighbour_seed < 2**64:
                        neighbour_noise[role] = (neighbour_seed, neighbour_shape)
                neighbour, = MiniMaxH3LatentUpscaleWithModel.execute(scaler, neighbour, width, height).result
            sources[role] = neighbour
            del neighbour
        del scaler, visual
        masked_audio = dict(audio, noise_mask=torch.zeros_like(audio["samples"]))
        joint, = LTXVConcatAVLatent.execute(scaled, masked_audio).result

        encoder, = load("clip", lambda: nodes.CLIPLoader().load_clip(clip, type="minimax"))
        if conditioning == "Ref to Video":
            positive = MiniMaxH3ReferenceToVideo.execute(
                encoder, text, width, height, length, vae=vae, audio_vae=sound_vae,
                **reference_inputs(media)).result[0]
        else:
            positive = MiniMaxH3ImageToVideo.execute(
                encoder, vae, text, width, height, length,
                first_frame=media.get("image_1") if source_mode == "i2va" else None,
                last_frame=media.get("image_2") if source_mode == "i2va" else None).result[0]
        del encoder, sound_vae
        if mods:
            apply = nodes.NODE_CLASS_MAPPINGS["H3RefModApplySimple"]
            positive, = apply.execute(positive, mods=mods).result

        recipe.pop("h3_continuity", None)
        context = {}
        if batch_sources is not None:
            saved = bundle.get("continuity") or {}
            positive, joint, _, _ = apply_context(
                positive, joint, sources, saved.get("head") or 22, saved.get("tail") or 22,
                saved.get("hold_audio", True), saved=saved, output=folder_paths.get_output_directory(),
                saved_key=bundle.get("keystone"), protected=True)
            context = joint["fbnodes"]
            if context.get("continuity"):
                recipe["h3_continuity"] = context["continuity"]
        del sources

        diffusion, = load("model", lambda: nodes.UNETLoader().load_unet(model, "default"))
        diffusion, = MiniMaxH3SigmaShift.execute(diffusion, shift_video, shift_audio).result
        if turbo_lora != "None" and turbo_strength:
            diffusion, = nodes.LoraLoaderModelOnly().load_lora_model_only(diffusion, turbo_lora, turbo_strength)
        for name, strength in loras:
            diffusion, = nodes.LoraLoaderModelOnly().load_lora_model_only(diffusion, name, strength)
        sigmas, = sampling.BasicScheduler.execute(diffusion, scheduler, steps, denoise).result
        if refiner != "None" and refiner_strength:
            diffusion, = nodes.LoraLoaderModelOnly().load_lora_model_only(diffusion, refiner, refiner_strength)
        if batch_sources is not None:
            diffusion = context_model(diffusion, joint)
        guider, = sampling.BasicGuider.execute(diffusion, positive).result
        if seed is None:
            seed = secrets.randbits(50)  # Keep the saved seed within Seed+'s range.
        noise, = sampling.RandomNoise.execute(seed).result
        if neighbour_noise:
            noise = OverlapNoise(noise, neighbour_noise)
        sampler, = sampling.KSamplerSelect.execute(sampler_name).result
        # Keep the preview on the padded H3 timeline without stretching the source.
        preview = sound
        if sound is not None and count != length:
            preview = dict(sound, waveform=fit_waveform(sound["waveform"], round(length * sound["sample_rate"] / 24)))
        with preview_soundtrack(preview):
            sampled = sampling.SamplerCustomAdvanced.execute(noise, guider, sampler, sigmas, joint).result[0]
        # Keep the exact source audio, even if the sampler cast the masked stream.
        refined, = LTXVConcatAVLatent.execute({"samples": sampled["samples"]}, audio).result
        frames, = nodes.VAEDecode().decode(vae, refined)
        output, = CreateVideo.execute(frames[:count], 24, audio=sound, bit_depth=10).result

        block.update({
            "h3_conditioning": source_mode,
            "family": "minimax_h3", "positive_prompt": text, "model": model, "loader_type": "unet",
            "clip": [clip], "clip_type": "minimax", "vae": video_vae,
            "resolution": {"width": width, "height": height, "length": length, "batch_size": 1},
            "sampler": {"steps": steps, "denoise": denoise, "seed": seed, "sampler_name": sampler_name,
                        "scheduler": scheduler, "cfg": 1.0},
            "upscale": {"conditioning": conditioning, "megapixels": megapixels, "upscaler": upscaler,
                        "upscale_method": upscale_method, **({"sharpness": sharpness} if use_2d else {}),
                        "turbo_lora": turbo_lora, "turbo_strength": turbo_strength,
                        "refiner": refiner, "refiner_strength": refiner_strength, "audio_vae": audio_vae,
                        "shift_video": shift_video, "shift_audio": shift_audio},
        })
        refined["fbnodes"] = {**context, "upscale_of": bundle.get("source_path"), "images": media, "manager_data": recipe, "format": "MiniMaxH3",
                              "video": _video_details(width, height, count, 24)}
        return output, refined, recipe
