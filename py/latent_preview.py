"""
Latent Preview for Video Sampling - Provides animated previews during KSampler execution for video models.
Based on VideoHelperSuite implementation, with compatibility checks to avoid conflicts.
"""

from PIL import Image
from contextlib import contextmanager
from contextvars import ContextVar
import os
import time
import io
import struct
import weakref
from threading import Thread, Lock
import functools
import math

import torch
import torch.nn.functional as F

from .minimax_upscale import refinement_soundtrack

# Native video rate and nominal temporal stride. H3's actual window uses its
# 17-frame/5-latent grid in preview_window rather than this nominal stride.
_VIDEO_RATE = {
    'Mochi': (24, 6),
    'LTXV': (24, 8),
    'LTXAV': (24, 8),
    'HunyuanVideo': (24, 4),
    'Cosmos1CV8x8x8': (24, 8),
    'Wan21': (16, 4),
    'Wan22': (16, 4),
    'MiniMaxH3Video': (24, 4),
    'MiniMaxH3AV': (24, 4),
}
# Nominal latent frames per second and lowest target preview rate.
RATES_TABLE = {name: fps // step for name, (fps, step) in _VIDEO_RATE.items()}


def preview_rates(model_name):
    """Frame rates this model can play evenly. MiniMax is 6, 12, and 24. Wan is 4, 8, and 16."""
    pair = _VIDEO_RATE.get(model_name)
    if not pair:
        return []
    native, step = pair
    return [native * k // step for k in range(1, step + 1) if step % k == 0]


def round_preview_fps(model_name, requested):
    """Closest rate from preview_rates. A tie keeps the lower one."""
    try:
        asked = float(requested)
    except (TypeError, ValueError):
        asked = 0.0
    if asked != asked or asked <= 0:
        asked = 8.0
    rates = preview_rates(model_name)
    if not rates:
        return max(1, int(round(asked)))
    return min(rates, key=lambda rate: (abs(rate - asked), rate))


def _even_picks(count, want):
    if want >= count:
        return list(range(count))
    if want <= 1:
        return [0]
    last = count - 1
    return [int(round(i * last / (want - 1))) for i in range(want)]


def preview_window(model_name, count, seconds, rate):
    """Leading latent count, playback seconds, and fraction of the full clip's audio."""
    if model_name in ('MiniMaxH3Video', 'MiniMaxH3AV'):
        # H3's valid video grid is 17k+5 decoded frames from 5k+2 latents.
        native = _VIDEO_RATE[model_name][0]
        available = (1 if count == 1 else max(1, (count - 2) // 5 * 17 + 5)) / native
        seconds = min(seconds, available)
        want = 1 if count == 1 else max(0, math.ceil((seconds * native - 5) / 17)) * 5 + 2
    else:
        available = count / float(rate)
        seconds = min(seconds, available)
        want = max(1, math.ceil(seconds * rate))
    return min(count, want), seconds, seconds / available


def frame_picks(count, seconds, model_name, requested):
    """Evenly spaced frames and a playback rate preserving the window's duration."""
    if count <= 0:
        return [], 1.0
    seconds = max(0.05, float(seconds))
    rates = preview_rates(model_name)
    if not rates:
        fps = max(1, int(round(float(requested or 8))))
    else:
        fps = round_preview_fps(model_name, requested)
    picks = _even_picks(count, min(count, max(1, int(round(seconds * fps)))))
    return picks, len(picks) / seconds

# TAESD preview injection, per model family. ComfyUI's get_previewer() warns
# "could not find models/vae_approx/None" for latent formats that don't define
# taesd_decoder_name, and some TAESD checkpoints are variants core can't build
# (taeh3 is a 24ch/patch-2 TAEHV; taeltx is 128ch). Each entry maps a model
# family to the latent-format classes it covers, the default vae_approx file,
# the settings keys for its enable toggle and custom filename, and a help URL.
#
# 'kind':
#   - 'custom': core's VAE/TAESD can't build it, we load it via the built-in
#     tiny-VAE loader. The format gets a placeholder decoder name so core falls
#     back to Latent2RGB silently, and WrappedPreviewer swaps in our decoder.
#   - 'core': core can build it; we set taesd_decoder_name and register the name
#     in ComfyUI's VIDEO_TAES list.
#   - 'flux2': a full or decoder-only TAEF2 checkpoint, loaded with core's
#     DecoderFlux2 to handle packed image latents.
TAESD_INJECTIONS = {
    'minimax': {
        'label': 'MiniMax H3',
        'formats': ['MiniMaxH3Video', 'MiniMaxH3AV', 'MiniMaxH3ImagePreviewFormat'],
        'default_file': 'taeh3',
        'kind': 'custom',
        'enable_key': 'FB_inject_minimax',
        'file_key': 'FB_inject_minimax_file',
        'url': 'https://huggingface.co/Kijai/MiniMax-H3-TAE/tree/main/vae_approx',
        'download_url': 'https://huggingface.co/Kijai/MiniMax-H3-TAE/resolve/bcec7bc2b0e0a277bd0d5c028605590de711bfb6/vae_approx/taeh3.safetensors',
        'download_file': 'taeh3.safetensors',
        'sha256': 'f0f60fa072089997f817402098c2fd90777cb2660dd79cf5df42fc1e3e08e527',
    },
    'ltx': {
        'label': 'LTX',
        'formats': ['LTXV', 'LTXAV'],
        'default_file': 'taeltx2_3',
        'kind': 'custom',
        'enable_key': 'FB_inject_ltx',
        'file_key': 'FB_inject_ltx_file',
        'url': 'https://huggingface.co/Kijai/LTX2.3_comfy/tree/main/vae',
        'download_url': 'https://huggingface.co/Kijai/LTX2.3_comfy/resolve/6d980fde0d330f2fed6ff8dfdfddb06d88a004e5/vae/taeltx2_3.safetensors',
        'download_file': 'taeltx2_3.safetensors',
        'sha256': 'f0773b4e3e57318e6aa4dd4a35e1d16213a5f160fbc0376163f06888bbcbe246',
    },
    'krea2': {
        'label': 'Krea2',
        'formats': ['Krea2PreviewFormat'],
        'default_file': 'TAE_Krea2_AcademiaSD.safetensors',
        'kind': 'custom',
        'enable_key': 'FB_inject_krea2',
        'file_key': 'FB_inject_krea2_file',
        'url': 'https://huggingface.co/AcademiaSD/TAE-Krea-2/tree/main',
        'download_url': 'https://huggingface.co/AcademiaSD/TAE-Krea-2/resolve/e0f159a7d258c01a238144f5a479e3f13d78adca/TAE_Krea2_AcademiaSD.safetensors',
        'download_file': 'TAE_Krea2_AcademiaSD.safetensors',
        'sha256': 'b8330a7f72bde49641f87afbcb0fcb826e10302db7e20ad02f83b8fad31f6025',
    },
    'moss': {
        'label': 'MOSS Image',
        'formats': ['MOSSImagePreviewFormat'],
        'default_file': 'taef2.safetensors',
        'kind': 'flux2',
        'enable_key': 'FB_inject_moss',
        'file_key': 'FB_inject_moss_file',
        'url': 'https://huggingface.co/madebyollin/taef2',
        'download_url': 'https://huggingface.co/madebyollin/taef2/resolve/bd244ebfe4398c84fbf312a2f1c868c676b500e3/taef2.safetensors',
        'download_file': 'taef2.safetensors',
        'sha256': '701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a',
    },
}

def preview_is_video(model_name):
    """Named video formats play a timed window. Krea 2 and other stills are shown once."""
    return model_name in RATES_TABLE


# format class name -> injection family key (for O(1) lookup at preview time)
_FORMAT_TO_INJECTION = {
    fmt: key
    for key, cfg in TAESD_INJECTIONS.items()
    for fmt in cfg['formats']
}

# Global flag to track if we've hooked the previewer
_hook_installed = False
_original_get_previewer = None
_original_prepare_callback = None
_original_guider_sample = None
_routes_ready = False

# Settings the top-bar menu posts. A queued prompt's workflow extra is the
# fallback until the page has posted, and a later post wins on the next step.
_live_settings = {}
_preview_client_revision = 0
_download_lock = Lock()
_download_attempted = set()
_LIVE_KEYS = ("enabled", "seconds", "max_res", "fps", "audio_vae", "ltx_audio_vae", "preview_images", "preview_video", "preview_audio", "paused", "muted")

# filename -> weakref of the VAE the workflow loader already built.
_workflow_vaes = {}
_active_previewer = None
_sampler_preview = ContextVar("fbnodes_sampler_preview", default=True)
_last_clip = None
_review_full_clip = None
_clip_prompt = None
_audio_cache = None


@contextmanager
def sampler_preview(enabled):
    """Gate preview decoding for this render without changing the workflow's preview method."""
    token = _sampler_preview.set(enabled)
    try:
        yield
    finally:
        _sampler_preview.reset(token)


def update_live_settings(data):
    global _live_settings, _preview_client_revision
    if not isinstance(data, dict):
        return
    if data.get("client_ready") is True:
        _preview_client_revision += 1
    merged = dict(_live_settings)
    for key in _LIVE_KEYS:
        if key in data:
            merged[key] = data[key]
    _live_settings = merged


def _num(value, default, lo, hi):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if number != number:
        return default
    return min(hi, max(lo, number))


def _extra_dict(extra_pnginfo):
    try:
        epi = extra_pnginfo[0] if isinstance(extra_pnginfo, list) and extra_pnginfo else extra_pnginfo
        workflow = epi.get("workflow") if isinstance(epi, dict) else None
        extra = workflow.get("extra") if isinstance(workflow, dict) else None
        return extra if isinstance(extra, dict) else {}
    except Exception:
        return {}


def channel_on(value, default=True):
    """A picture or sound switch. Missing stays at the default, which is on."""
    if value is None:
        return default
    return value is not False and value != 0


def review_clip_due(for_review, step, total):
    """Video Review's full clip is written once, on the last sampler step."""
    if not for_review:
        return False
    try:
        step = int(step)
        total = int(total)
    except (TypeError, ValueError):
        return False
    return total > 0 and step + 1 >= total


def review_playback_fps():
    """The frame rate set on Video Review. A latent decode does not have one."""
    try:
        import server
        item = next(iter(server.PromptServer.instance.prompt_queue.currently_running.values()))
        prompt = item[2]
    except Exception:
        return 24.0
    if not isinstance(prompt, dict):
        return 24.0
    for node in prompt.values():
        if not isinstance(node, dict) or node.get("class_type") != "LTXReview":
            continue
        try:
            fps = float((node.get("inputs") or {}).get("fps", 24))
        except (TypeError, ValueError):
            continue
        if fps > 0:
            return fps
    return 24.0


def latent_preview_enabled(extra_pnginfo=None):
    """The Latent preview preference. A live menu post wins over the queued prompt."""
    live = _live_settings
    if isinstance(live, dict) and "enabled" in live:
        enabled = live["enabled"]
    else:
        enabled = _extra_dict(extra_pnginfo).get("PM_latentpreview", True)
    return enabled is not False and enabled != 0


def review_wants_clip(live, workflow_flag):
    """True when Video Review should play the latent preview instead of decoding."""
    if isinstance(live, dict) and "review_use_preview" in live:
        return bool(live["review_use_preview"])
    return bool(workflow_flag)


def review_preview_requested(extra_pnginfo):
    flag = _extra_dict(extra_pnginfo).get("FB_review_use_preview", False)
    return review_wants_clip(_live_settings, flag)


def latest_preview_clip():
    """The full-length preview mp4 written for Video Review."""
    info = _review_full_clip
    if not isinstance(info, dict):
        return None
    path = info.get("path")
    if path and os.path.isfile(path) and os.path.getsize(path) > 0:
        return info
    return None


def review_preview_clip(extra_pnginfo):
    """The mp4 the sampler preview wrote, when Video Review is set to play it."""
    if not review_preview_requested(extra_pnginfo):
        return None
    return latest_preview_clip()


def remember_workflow_vae(name, vae):
    """Keep the VAE object a loader just built, so the preview can reuse it."""
    name = str(name or "").strip()
    if not name or vae is None:
        return
    ref = weakref.ref(vae)
    _workflow_vaes[name] = ref
    base = os.path.basename(name)
    if base:
        _workflow_vaes[base] = ref
    try:
        vae.fb_source_name = name
    except Exception:
        pass


def _workflow_audio_vae(prompt, family):
    """Suggest a filename only if the queued workflow has one clear audio loader."""
    if family not in ("minimax", "ltx") or not isinstance(prompt, dict):
        return ""
    names = set()
    for node in prompt.values():
        if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
            continue
        kind = node.get("class_type")
        inputs = node["inputs"]
        if family == "ltx" and kind == "LTXVAudioVAELoader":
            name = inputs.get("ckpt_name")
        elif kind == "VAELoader":
            name = inputs.get("vae_name")
            if not isinstance(name, str):
                continue
            filename = os.path.basename(name).lower()
            if "audio" not in filename or family not in filename:
                continue
        else:
            continue
        if isinstance(name, str) and name:
            names.add(name)
    return next(iter(names)) if len(names) == 1 else ""


def find_workflow_vae(name):
    """The already-loaded VAE for this filename, or None. Never loads a second copy."""
    name = str(name or "").strip()
    if not name:
        return None
    for key in (name, os.path.basename(name)):
        ref = _workflow_vaes.get(key)
        vae = ref() if ref is not None else None
        if vae is not None:
            return vae
    try:
        import comfy.model_management as model_management
    except Exception:
        return None
    base = os.path.basename(name)
    for loaded in list(getattr(model_management, "current_loaded_models", ())):
        patcher = getattr(loaded, "model", None)
        model = getattr(patcher, "model", None)
        if getattr(model, "fb_source_name", None) in (name, base):
            return model
        init = getattr(patcher, "cached_patcher_init", None)
        if not init or len(init) < 2 or not init[1]:
            continue
        if os.path.basename(str(init[1][0])) == base and getattr(model, "first_stage_model", None) is not None:
            return model
    return None


def slice_audio_latent(latent, fraction):
    """Keep the leading fraction of an audio latent. H3 time is the last dim, LTX time is dim 2."""
    fraction = min(1.0, max(0.0, float(fraction)))
    if fraction >= 1.0 or getattr(latent, "ndim", 0) != 4:
        return latent
    shape = latent.shape
    if shape[1] == 32 and shape[2] == 2:
        keep = max(1, int(round(shape[-1] * fraction)))
        return latent[..., :keep]
    if shape[-1] <= 64 and shape[2] > shape[-1]:
        keep = max(1, int(round(shape[2] * fraction)))
        return latent[:, :, :keep]
    return latent


def _nested_audio(x0):
    if not getattr(x0, "is_nested", False):
        return None
    parts = x0.unbind() if hasattr(x0, "unbind") else getattr(x0, "tensors", None)
    if not parts or len(parts) < 2:
        return None
    return parts[-1]


def _shrink_spatial(latent, ratio, max_res):
    """Downscale a latent so the decoded long side lands on max_res. Never scales up."""
    if not isinstance(ratio, (int, float)) or ratio <= 1 or max_res <= 0:
        return latent
    height, width = int(latent.shape[-2]), int(latent.shape[-1])
    long_side = max(height, width) * float(ratio)
    if long_side <= max_res:
        return latent
    scale = max_res / long_side
    nh = max(1, int(round(height * scale)))
    nw = max(1, int(round(width * scale)))
    if (nh, nw) == (height, width):
        return latent
    flat = latent
    lead = None
    if flat.ndim == 5:
        batch, channels, frames, height, width = flat.shape
        flat = flat.permute(0, 2, 1, 3, 4).reshape(batch * frames, channels, height, width)
        lead = (batch, frames, channels)
    out = F.interpolate(flat, size=(nh, nw), mode="bilinear", align_corners=False)
    if lead is not None:
        batch, frames, channels = lead
        out = out.reshape(batch, frames, channels, nh, nw).permute(0, 2, 1, 3, 4)
    return out


def _current_prompt_id():
    try:
        import server
        item = next(iter(server.PromptServer.instance.prompt_queue.currently_running.values()))
        return item[1]
    except Exception:
        return None


def _note_prompt():
    """Drop the previous run's clip when a new prompt starts sampling."""
    global _clip_prompt, _last_clip, _review_full_clip, _audio_cache
    prompt_id = _current_prompt_id()
    if prompt_id is None or prompt_id == _clip_prompt:
        return
    _clip_prompt = prompt_id
    _last_clip = None
    _review_full_clip = None
    _audio_cache = None


def playback_rate(frame_count, nominal, sample_rate=0, sample_count=0):
    """Frames per second. A longer waveform sets the length. A short one does not speed the picture up."""
    from fractions import Fraction
    frames = max(1, int(frame_count))
    rate = float(nominal or frames)
    if rate <= 0:
        rate = 1.0
    if sample_rate and sample_count:
        audio_seconds = int(sample_count) / float(sample_rate)
        picture_seconds = frames / rate
        if audio_seconds > picture_seconds * 1.05:
            return Fraction(frames * int(sample_rate), max(1, int(sample_count))).limit_denominator(10000)
    return Fraction(rate).limit_denominator(10000)


def _write_preview_clip(frames, fps, audio, filename="fb_latent_preview.mp4", review=False):
    """Write frames to a temp mp4. audio is (channels-first float32, sample rate) or None."""
    global _last_clip, _review_full_clip
    if not frames:
        return None
    import folder_paths
    import numpy as np
    import av

    first = frames[0]
    width = int(first.width) & ~1
    height = int(first.height) & ~1
    width = max(2, width)
    height = max(2, height)
    temp = folder_paths.get_temp_directory()
    os.makedirs(temp, exist_ok=True)
    final = os.path.join(temp, filename)
    part = final + ".part"
    wave, sample_rate = (None, 0) if not audio else audio
    if wave is not None and int(sample_rate or 0) > 0 and wave.shape[-1] > 0 and float(fps or 0) > 0:
        window = len(frames) / float(fps)
        # A slice that missed the time axis can be the whole clip. Keep the window.
        if wave.shape[-1] > int(sample_rate * window * 1.5):
            wave = wave[..., :max(1, int(round(sample_rate * window)))]
    samples = int(wave.shape[-1]) if wave is not None else 0
    # The review clip stays at its rate. A longer waveform must not slow it.
    if review:
        from fractions import Fraction
        rate = Fraction(float(fps) or 1).limit_denominator(10000)
    else:
        rate = playback_rate(len(frames), fps, int(sample_rate or 0), samples)
    try:
        with av.open(part, mode="w", format="mp4", options={"movflags": "faststart"}) as dst:
            stream = dst.add_stream("libx264", rate=rate)
            stream.width = width
            stream.height = height
            stream.pix_fmt = "yuv420p"
            stream.options = {"crf": "28", "preset": "ultrafast"}
            audio_stream = None
            if wave is not None and sample_rate and samples > 0:
                audio_stream = dst.add_stream("aac", rate=int(sample_rate))
            for image in frames:
                if image.size != (width, height):
                    image = image.resize((width, height), Image.BILINEAR)
                frame = av.VideoFrame.from_ndarray(np.asarray(image), format="rgb24")
                frame = frame.reformat(format="yuv420p")
                for packet in stream.encode(frame):
                    dst.mux(packet)
            for packet in stream.encode(None):
                dst.mux(packet)
            if audio_stream is not None:
                clip = np.ascontiguousarray(wave[:2] if wave.shape[0] > 2 else wave, dtype=np.float32)
                if clip.ndim == 1:
                    clip = clip.reshape(1, -1)
                if clip.shape[0] == 1:
                    clip = np.concatenate([clip, clip], axis=0)
                aframe = av.AudioFrame.from_ndarray(clip, format="fltp", layout="stereo")
                aframe.sample_rate = int(sample_rate)
                aframe.pts = 0
                for packet in audio_stream.encode(aframe):
                    dst.mux(packet)
                for packet in audio_stream.encode(None):
                    dst.mux(packet)
        os.replace(part, final)
    except Exception as exc:
        try:
            os.remove(part)
        except OSError:
            pass
        print(f"[FBnodes] Preview clip encode failed: {exc}")
        return None
    info = {"path": final, "fps": float(rate)}
    if review:
        _review_full_clip = info
    else:
        _last_clip = info
    return final


def hook(obj, attr):
    """Decorator to hook/wrap an existing function on an object."""
    def dec(f):
        f = functools.update_wrapper(f, getattr(obj, attr))
        setattr(obj, attr, f)
        return f
    return dec


# Import latent_preview at module level for proper inheritance
import latent_preview as _latent_preview_module
import nodes


def _latent_aspect_ratio(latent):
    shape = getattr(latent, "shape", ())
    if isinstance(shape, (tuple, list)) and len(shape) >= 4 and shape[-2] > 0 and shape[-1] > 0:
        return int(shape[-1]) / int(shape[-2])
    return None


def _sampling_of(model_patcher):
    getter = getattr(model_patcher, "get_model_object", None)
    if getter is None:
        return None
    try:
        return getter("model_sampling")
    except Exception:
        return None


def _refining(sigma, sampling, flow):
    """A pass that starts below the schedule's top refines its input instead of generating."""
    try:
        sigma_max = float(getattr(sampling, "sigma_max", 1.0 if flow else sigma))
    except (TypeError, ValueError):
        sigma_max = sigma
    return sigma < sigma_max * 0.999


def _starting_audio(streams, sigmas, model_patcher, denoise_mask):
    """The input soundtrack at the scale the sampler hands previews, when the pass keeps it.

    Matching that scale lets the audio preview reuse the previous stage's decode.
    """
    audio = _nested_audio(streams)
    if audio is None or sigmas is None or sigmas.numel() == 0 or torch.count_nonzero(audio) == 0:
        return None
    sampling = _sampling_of(model_patcher)
    flow = any(cls.__name__ == "CONST" for cls in type(sampling).__mro__)
    mask = _nested_audio(denoise_mask)
    kept = isinstance(mask, torch.Tensor) and mask.numel() > 0 and float(mask.max()) == 0.0
    if not kept and not _refining(float(sigmas.reshape(-1)[0]), sampling, flow):
        return None
    try:
        scale = float(getattr(sampling, "audio_scale", 1.0)) or 1.0
    except (TypeError, ValueError):
        scale = 1.0
    return audio.float() * scale


def _starting_latent(latent, noise, sigmas, model_patcher, denoise_mask, frames):
    """What the sampler starts from for the leading preview frames, in model space.

    A partial denoise of an existing latent (an upscale or refine pass) shows that latent,
    since sigma shifts make its real first input almost pure noise. A full denoise shows the
    starting noise: flow models exactly as the sampler builds it, others at the model's input scale.
    """
    if getattr(noise, "is_nested", False):
        noise = noise.unbind()[0]
    if getattr(denoise_mask, "is_nested", False):
        denoise_mask = denoise_mask.unbind()[0]
    if sigmas is None or sigmas.numel() == 0 or getattr(noise, "shape", None) != getattr(latent, "shape", None):
        return None
    if latent.ndim != 5:
        return None
    sigma = float(sigmas.reshape(-1)[0])
    noise = noise[:1, :, :frames].float()
    window = latent[:1, :, :frames].float()
    mask = None
    if (isinstance(denoise_mask, torch.Tensor) and denoise_mask.ndim == 5
            and denoise_mask.shape[-2:] == latent.shape[-2:] and denoise_mask.shape[2] in (1, latent.shape[2])):
        mask = denoise_mask[:1, :, :frames].to(window)
    sampling = _sampling_of(model_patcher)
    flow = any(cls.__name__ == "CONST" for cls in type(sampling).__mro__)
    filled = torch.count_nonzero(latent) > 0
    model = getattr(model_patcher, "model", None)
    # Core shifts a non-empty latent into model space; the empty one stays at zero.
    if filled and model is not None:
        window = model.process_latent_in(window)
    device = getattr(model_patcher, "load_device", None)
    if filled and _refining(sigma, sampling, flow):
        return window.to(device) if device is not None else window
    if flow:
        start = sampling.noise_scaling(sigmas.reshape(-1)[:1].to(noise.device), noise, window)
    else:
        start = (noise * sigma + window) / math.sqrt(sigma * sigma + 1.0)
    if mask is not None:
        # Image-to-video keeps its unmasked frames from the first step on.
        start = start * mask + window * (1.0 - mask)
    return start.to(device) if device is not None else start


class WrappedPreviewer(_latent_preview_module.LatentPreviewer):
    """
    Wraps the standard latent previewer to provide animated video previews.
    This class intercepts preview requests and sends frames as an animation
    instead of static images.
    """

    def __init__(self, previewer, rate=8, server_instance=None, model_name=None, max_seconds=5, injection_file=None, inject_enabled=True, max_res=512, playback_fps=8, audio_vae="", ltx_audio_vae="", review_use_preview=False, review_needs_clip=False, preview_video=True, preview_audio=True, preview_images=True):
        # Don't call super().__init__() as we're wrapping an existing previewer
        self.first_preview = True
        self.last_time = 0
        self.c_index = 0
        self.rate = rate
        self.server = server_instance
        self.is_video_taesd = False
        self.model_name = model_name
        # Custom TAESD filename (from settings) for this model's injection, if any.
        self._injection_file = injection_file
        # Whether TAESD injection is enabled for this model (per-model toggle).
        self._inject_enabled = inject_enabled
        # Video-only limit, applied to both the latent decode and displayed image.
        self.max_res = int(_num(max_res, 512, 0, 2048))
        # The same leading time window is re-decoded every sampling step.
        self.max_seconds = max(0.5, float(max_seconds))
        # Values captured when the prompt was queued. A menu post overrides them
        # on the next step via _live_settings.
        self._queued = {
            "enabled": True,
            "seconds": self.max_seconds,
            "max_res": self.max_res,
            "fps": playback_fps,
            "audio_vae": audio_vae or "",
            "ltx_audio_vae": ltx_audio_vae or "",
            "review_use_preview": bool(review_use_preview),
            "preview_video": channel_on(preview_video),
            "preview_images": channel_on(preview_images),
            "preview_audio": channel_on(preview_audio),
        }
        self._audio_latent = None
        self._model_patcher = None
        self._audio_vae_name = ""
        self._audio_failures = self._audio_skip = 0
        self._audio_waiting = False
        self._audio_enabled = False
        self._audio_idle = False
        self._video_idle = False
        self._review_use = False
        # A Video Review node with an open VAE socket needs the file even when
        # the menu option is off. Live settings do not override this.
        self._review_needs = bool(review_needs_clip)
        self._jpeg_loop = False
        self._jpeg_timing = None
        self._suppress_preview = False

        # Check for an override decoder first (e.g. taeh3 for MiniMax) - these are
        # TAESD variants ComfyUI's VAE class can't build, so we load them ourselves.
        # Takes precedence over whatever core produced (typically a Latent2RGB
        # fallback since core can't build the custom decoder either).
        override = self._load_override_decoder(model_name)
        if override is not None:
            self.taesd = override
            self.is_video_taesd = True
        elif hasattr(previewer, 'taesd'):
            self.taesd = previewer.taesd
            # Detect if this is a video TAESD (VAE-based) vs regular TAESD
            # Video TAESDs use a full VAE with first_stage_model
            if hasattr(self.taesd, 'first_stage_model'):
                self.is_video_taesd = True
        elif hasattr(previewer, 'latent_rgb_factors'):
            self.latent_rgb_factors = previewer.latent_rgb_factors
            self.latent_rgb_factors_bias = previewer.latent_rgb_factors_bias
            self.latent_rgb_factors_reshape = getattr(previewer, 'latent_rgb_factors_reshape', None)
        else:
            raise Exception('Unsupported preview type for animated latent previews')

    def _load_override_decoder(self, model_name):
        """Load the selected model-specific tiny preview decoder.
        Returns the decoder object or None if unavailable/not applicable."""
        # Injection disabled for this model - use core's previewer (Latent2RGB).
        if not self._inject_enabled:
            return None

        family_key = _FORMAT_TO_INJECTION.get(model_name)
        if not family_key:
            return None
        cfg = TAESD_INJECTIONS[family_key]
        if cfg.get('kind') not in ('custom', 'flux2'):
            return None

        # Respect the user's chosen ComfyUI preview method. Only inject TAESD when
        # previews are set to TAESD or Auto - if they picked Latent2RGB (or none),
        # don't hijack their preview with our TAESD decoder.
        try:
            from comfy.cli_args import args, LatentPreviewMethod
            if args.preview_method not in (LatentPreviewMethod.TAESD, LatentPreviewMethod.Auto):
                return None
        except Exception:
            pass

        # Custom filename from settings takes precedence; else the default file.
        taesd_name = (self._injection_file or '').strip() or cfg['default_file']
        label = cfg['label']

        _ensure_preview_vae(taesd_name, cfg)
        loader = _load_flux2_taesd if cfg['kind'] == 'flux2' else _load_custom_taesd
        decoder = loader(taesd_name)
        if decoder is not None:
            print(f"[FBnodes] Using TAESD override '{taesd_name}' for {label} latent previews")
        else:
            print(f"[FBnodes] {label} latent preview: '{taesd_name}' not found in models/vae_approx or models/vae. "
                  f"Download it from: {cfg['url']}\n"
                  f"[FBnodes] Falling back to the standard (Latent2RGB) preview. "
                  f"Pick the file from the latent preview menu.")
        return decoder

    def _opt(self, key, default=None):
        live = _live_settings
        if key in live:
            return live[key]
        return self._queued.get(key, default)

    def _apply_live(self):
        """Pull the menu's latest values. Returns False when animated preview is off."""
        if getattr(self, "_client_revision", None) != _preview_client_revision:
            self._client_revision = _preview_client_revision
            self._audio_status_sent = None
            self._jpeg_loop = False
            self._video_started = False
            self._video_idle = False
            self._audio_idle = False
        seconds = _num(self._opt("seconds", self.max_seconds), self.max_seconds, 0.5, 120)
        self.max_seconds = seconds
        max_res = int(_num(self._opt("max_res", self.max_res), self.max_res, 0, 2048))
        if max_res != self.max_res:
            self._lowmem_preview_res = None
            self._temporal_oom_res = None
        self.max_res = max_res
        name = self._audio_name()
        if name != self._audio_vae_name:
            self._audio_vae_name = name
            self._audio_failures = self._audio_skip = 0
            self._audio_waiting = False
        self._audio_enabled = bool(name)
        # The Video Review node sends this with the prompt. The menu no longer owns it.
        self._review_use = bool(self._queued.get("review_use_preview", False))
        self._show_video = channel_on(self._opt("preview_video", True))
        self._show_images = channel_on(self._opt("preview_images", True))
        self._play_audio = channel_on(self._opt("preview_audio", True))
        self._paused = bool(self._opt("paused", False))
        self._muted = bool(self._opt("muted", False))
        enabled = self._opt("enabled", True)
        if enabled is False or enabled == 0:
            return False
        if getattr(self, "_audio_latent", None) is not None:
            self._announce_audio_family()
        return True

    def _announce_audio_family(self):
        # The sampling client needs to know when a previously missing VAE
        # becomes available. A decode error is separate from a lookup failure.
        family = _FORMAT_TO_INJECTION.get(getattr(self, "model_name", None))
        if family not in ("minimax", "ltx") or not getattr(getattr(self, "server", None), "client_id", None):
            return
        active = self._audio_vae_name if self._play_audio and not self._muted and not self._paused else ""
        status = {"family": family, "active_vae": active}
        if active and getattr(self, "_audio_waiting", False):
            status["unavailable"] = True
        expected = getattr(self, "_workflow_audio_vae", "")
        if expected:
            status["workflow_vae"] = expected
        if status != getattr(self, "_audio_status_sent", None):
            self.server.send_sync("fbnodes_preview_audio_family", status, self.server.client_id)
            self._audio_status_sent = status

    def decode_latent_to_preview_image(self, preview_format, x0):
        """
        Main preview method - intercepts the standard preview call and
        converts it to animated frame previews for video latents.
        """
        _note_prompt()
        if not self._apply_live():
            return None

        video = preview_is_video(self.model_name)
        show = self._show_video and not self._paused if video else self._show_images
        hear = self._play_audio and video and not self._paused and not self._muted
        if video and show and not getattr(self, "_video_started", False):
            self._announce_video_idle(x0)
            self._video_started = True
        if video and self._paused:
            if self._show_video:
                self._announce_video_idle(x0)
                self._video_started = True
            elif self._play_audio and self._audio_enabled:
                self._announce_audio_idle(x0)
        elif video:
            self._video_idle = False
        if show or hear:
            self._audio_idle = False
        starting = getattr(self, "_starting", False)
        if starting:
            # Only a kept soundtrack is played before the first step. Video Review wants the result.
            hear = hear and getattr(self, "_audio_latent", None) is not None
        for_review = bool(self._review_use or self._review_needs) and not starting
        if not show and not hear and not for_review:
            if video and not self._paused and self._play_audio and self._muted and self._audio_enabled:
                self._announce_audio_idle(x0)
            return None
        if x0.ndim == 5:
            # Keep batch major for video tensors
            x0 = x0.movedim(2, 1)
            x0 = x0.reshape((-1,) + x0.shape[-3:])

        num_images = x0.size(0)
        if num_images <= 0:
            return None

        whole = x0
        if video:
            # Use the model's temporal grid, capped at the available clip length.
            num_previews, seconds, audio_fraction = preview_window(
                self.model_name, num_images, self.max_seconds, self.rate)
            if starting:
                # The start decodes only the window, but its soundtrack is the whole clip's.
                audio_fraction = getattr(self, "_start_audio_fraction", audio_fraction)
            x0 = whole[:num_previews]
        else:
            # A still model has no timeline. Every latent in the batch is shown.
            num_previews = num_images

        pending = None
        if show:
            # Decode synchronously on the sampling thread (same as ComfyUI core). The
            # clone produces a normal tensor - the sampler's x0 is an inference-mode
            # tensor, and decoding it directly trips "Inference tensors cannot be saved
            # for backward". Users who find the decode cost too high can lower the
            # preview length or disable TAESD injection / animated previews in Settings.
            with torch.no_grad():
                audio = self._decode_preview_audio(audio_fraction) if hear else None
                if not video:
                    if hasattr(self, 'latent_rgb_factors'):
                        frames = self._process_latent2rgb_batch(x0.detach().clone(), limit=False)
                    else:
                        frames = self._process_taesd_batch(x0, limit=False)
                else:
                    if audio is not None:
                        wave, sample_rate = audio
                        if sample_rate:
                            wave = wave[..., :max(1, int(round(seconds * sample_rate)))]
                            audio = wave, sample_rate
                        samples = int(wave.shape[-1]) if getattr(wave, "ndim", 0) else 0
                        if sample_rate and samples:
                            seconds = samples / float(sample_rate)
                    if hasattr(self, 'latent_rgb_factors'):
                        # Only the frames that will play are converted. Indexing copies them.
                        asked = _num(self._opt("fps", 8), 8, 1, 60)
                        picks, playback = frame_picks(num_previews, seconds, self.model_name, asked)
                        frames = self._process_latent2rgb_batch(x0[picks], limit=True)
                    else:
                        frames, playback = self._process_taesd_batch(x0, window_seconds=seconds)
            if not video:
                if frames:
                    self._emit_stills(frames)
            else:
                pending = (frames, playback, audio) if frames else None
        elif hear:
            self._announce_audio_only(audio_fraction, seconds)
        elif video and not self._paused and self._play_audio and self._muted and self._audio_enabled:
            self._announce_audio_idle(x0)

        # The full clip is only for Video Review. Publish the sampler window after it,
        # so this decode cannot replace what the KSampler is playing.
        if video and for_review:
            self._suppress_preview = True
            try:
                self._save_full_review(whole, num_images)
            finally:
                self._suppress_preview = False
        if pending:
            frames, playback, audio = pending
            wrote = _write_preview_clip(frames, playback, audio) if audio is not None else None
            if audio is not None and wrote:
                self.first_preview = False
                self._announce_clip(wrote, playback)
            else:
                self._emit_jpegs(frames, playback)
        return None

    def announce_initial_latent(self, latent, noise=None, sigmas=None, model_patcher=None, denoise_mask=None):
        if not preview_is_video(self.model_name) or not self._apply_live():
            return
        streams = latent
        if _nested_audio(streams) is not None:
            self._announce_audio_family()
        if getattr(latent, "is_nested", False):
            latent = latent.unbind()[0]
        if self._show_video and not self._paused and noise is not None:
            if self._preview_start(latent, noise, sigmas, model_patcher, denoise_mask, streams):
                return
        if self._show_video:
            self._announce_video_idle(latent)
            self._video_started = True
        elif self._play_audio and self._audio_enabled and (self._paused or self._muted):
            self._announce_audio_idle(latent)

    def _preview_start(self, latent, noise, sigmas, model_patcher, denoise_mask, streams=None):
        """Show the sampler's starting point before the first step. False leaves the placeholder."""
        try:
            count = int(latent.shape[2]) if getattr(latent, "ndim", 0) == 5 else 0
            if count <= 0:
                return False
            want, _, fraction = preview_window(self.model_name, count, self.max_seconds, self.rate)
            start = _starting_latent(latent, noise, sigmas, model_patcher, denoise_mask, want)
            if start is None:
                return False
            if getattr(self, "_audio_latent", None) is None:
                self._audio_latent = _starting_audio(streams, sigmas, model_patcher, denoise_mask)
                if self._audio_latent is not None:
                    self._model_patcher = model_patcher
            self._start_audio_fraction = fraction
            self._video_started = True
            self._jpeg_loop = False
            self.first_preview = True
            self._starting = True
            try:
                self.decode_latent_to_preview_image("JPEG", start)
            finally:
                self._starting = False
            if not self.first_preview:
                return True
        except Exception as exc:
            print(f"[FBnodes] Starting noise preview failed: {exc}")
        self._video_started = False
        return False

    def _announce_audio_idle(self, latent=None):
        ratio = _latent_aspect_ratio(latent)
        if self._audio_idle and getattr(self, "_audio_idle_ratio", None) == ratio:
            return
        self._audio_idle = True
        self._audio_idle_ratio = ratio
        self._jpeg_loop = False
        payload = {"id": self.server.last_node_id, "picture": False}
        if ratio is not None:
            payload["aspect_ratio"] = ratio
        self.server.send_sync("PM_latentpreview_clip", payload, self.server.client_id)

    def _announce_video_idle(self, latent=None):
        ratio = _latent_aspect_ratio(latent)
        if getattr(self, "_video_idle", False) and getattr(self, "_video_idle_ratio", None) == ratio:
            return
        self._video_idle = True
        self._video_idle_ratio = ratio
        payload = {"id": self.server.last_node_id, "picture": True, "placeholder": True}
        if ratio is not None:
            payload["aspect_ratio"] = ratio
        self.server.send_sync("PM_latentpreview_clip", payload, self.server.client_id)

    def _announce_audio_only(self, fraction, max_seconds):
        with torch.no_grad():
            audio = self._decode_preview_audio(fraction)
        if audio is None:
            return
        wave, sample_rate = audio
        if sample_rate:
            wave = wave[..., :max(1, int(round(max_seconds * sample_rate)))]
            audio = wave, sample_rate
        samples = int(wave.shape[-1]) if getattr(wave, "ndim", 0) else 0
        seconds = samples / float(sample_rate) if sample_rate and samples else float(self.max_seconds)
        seconds = max(0.05, seconds)
        # A one-frame clip is a one-second window, and the writer trims the waveform to it.
        fps = 8
        count = max(1, int(round(seconds * fps)))
        blank = Image.new("RGB", (16, 16), (16, 19, 23))
        wrote = _write_preview_clip([blank] * count, fps, audio)
        if wrote:
            self.first_preview = False
            self._announce_clip(wrote, fps, picture=False)

    def _decode_frames(self, latent, full=False, limit=True):
        with torch.no_grad():
            if hasattr(self, "latent_rgb_factors"):
                return self._process_latent2rgb_batch(latent.detach().clone(), limit=limit)
            return self._process_taesd_batch(latent, full=full, limit=limit)

    def _save_full_review(self, whole, total_frames):
        """Every decoded frame, picture and audio, through the preview VAE. No size cap.
        Playback rate is the one set on Video Review."""
        if not review_clip_due(True, getattr(self, "_preview_step", None), getattr(self, "_preview_total", None)):
            return
        if whole is None or total_frames <= 0:
            return
        frames = self._decode_frames(whole, full=True, limit=False)
        if not frames:
            return
        audio = self._decode_preview_audio(1.0)
        _write_preview_clip(frames, review_playback_fps(), audio, filename="fb_latent_review.mp4", review=True)

    def _audio_name(self):
        """The audio VAE chosen for this model. An empty name leaves the preview silent."""
        family = _FORMAT_TO_INJECTION.get(self.model_name)
        if family == "ltx":
            key = "ltx_audio_vae"
        elif family == "minimax":
            key = "audio_vae"
        else:
            return ""
        return str(self._opt(key, "") or "").strip()

    def _decode_preview_audio(self, fraction):
        """Waveform for the preview window from the workflow's already-loaded audio VAE."""
        global _audio_cache
        if not self._audio_enabled:
            return None
        # The H3 upscaler already decoded the original audio for export. Its
        # zero mask keeps that track fixed, regardless of the callback's x0.
        if getattr(self, "model_name", None) in ("MiniMaxH3AV", "MiniMaxH3Video"):
            source = refinement_soundtrack(fraction)
            if source is not None:
                return source
        latent = self._audio_latent
        if latent is None:
            return None
        name = self._audio_vae_name
        if not name:
            return None
        if getattr(self, "_audio_skip", 0):
            self._audio_skip -= 1
            return None
        vae = find_workflow_vae(name)
        if vae is None:
            if not self._audio_waiting:
                self._audio_waiting = True
                self._announce_audio_family()
                print(f"[FBnodes] Audio VAE '{name}' is not loaded yet. Audio preview will retry on later sampling steps; load this VAE in the workflow.")
            return None
        if getattr(self, "_audio_waiting", False):
            self._audio_waiting = False
            self._announce_audio_family()
        try:
            scale = 1.0
            patcher = self._model_patcher
            getter = getattr(patcher, "get_model_object", None)
            sampling = getter("model_sampling") if getter else getattr(patcher, "model_sampling", None)
            found = getattr(sampling, "audio_scale", None)
            if found is not None:
                scale = float(found) or 1.0
            # Compare only the requested window and first batch item, unscaled, so a later
            # stage with another sigma shift still matches. The single CPU cache is shared by
            # this prompt's samplers, never retaining a GPU latent.
            z = slice_audio_latent(latent, fraction)[:1].detach()
            if scale != 1.0:
                z = z / scale
            snapshot = z.to(device="cpu", dtype=torch.float32, copy=True)
            key = (_FORMAT_TO_INJECTION.get(self.model_name, self.model_name), name)
            cached = _audio_cache
            # A stage handoff rescales the latent and back, so allow float rounding.
            if (cached is not None and cached["vae"]() is vae and cached["key"] == key
                    and snapshot.shape == cached["latent"].shape
                    and torch.allclose(snapshot, cached["latent"], rtol=1e-4, atol=1e-5)):
                return cached["audio"]
            z = z.clone()
            import comfy.model_management as model_management
            model_management.load_models_gpu(
                [vae.patcher],
                memory_required=vae.memory_used_decode(tuple(z.shape), vae.vae_dtype),
                force_full_load=getattr(vae, "disable_offload", False),
            )
            z = z.to(device=vae.device, dtype=vae.vae_dtype)
            wave = vae.process_output(vae.first_stage_model.decode(z))
            wave = wave[:1].float().cpu()
            if wave.ndim == 3 and wave.shape[-1] < wave.shape[-2]:
                wave = wave.movedim(-1, 1)
            if wave.ndim == 2:
                wave = wave.unsqueeze(1)
            std = torch.std(wave, dim=[1, 2], keepdim=True) * 5.0
            std[std < 1.0] = 1.0
            wave = (wave / std)[0].clamp_(-1, 1).contiguous()
            rate = int(getattr(vae, "audio_sample_rate_output", 0) or getattr(vae, "audio_sample_rate", 0) or getattr(getattr(vae, "first_stage_model", None), "output_sample_rate", 0) or 0)
            if rate <= 0 or wave.numel() == 0:
                return None
            audio = wave.numpy(), rate
            _audio_cache = {"vae": weakref.ref(vae), "key": key, "latent": snapshot, "audio": audio}
            self._audio_failures = 0
            return audio
        except Exception as exc:
            # Retry a transient load/decode failure on the next callback. Space
            # out repeated failures so a broken VAE doesn't stall every step.
            failures = getattr(self, "_audio_failures", 0)
            if not failures:
                print(f"[FBnodes] Audio preview failed, will retry: {exc}")
            self._audio_skip = min(failures, 3)
            self._audio_failures = failures + 1
            return None

    def _announce_clip(self, path, playback, picture=True):
        if self._suppress_preview or os.path.basename(path) != "fb_latent_preview.mp4":
            return
        self._jpeg_loop = False
        payload = {
            "id": self.server.last_node_id,
            "url": f"/view?filename={os.path.basename(path)}&type=temp&t={time.time()}",
            "fps": playback,
        }
        if not picture:
            payload["picture"] = False
        self.server.send_sync("PM_latentpreview_clip", payload, self.server.client_id)

    def _emit_stills(self, frames):
        """Hand the whole batch over. The page cycles it until the next step."""
        if self._suppress_preview:
            return
        if not self._jpeg_loop:
            self._jpeg_loop = True
            self.first_preview = False
            self.server.send_sync('PM_latentpreview', {
                'length': len(frames),
                'video': False,
                'id': self.server.last_node_id,
            })
        total = len(frames)
        for ind, image in enumerate(frames):
            self._send_preview_frame(image, ind, total)

    def _emit_jpegs(self, frames, playback):
        if self._suppress_preview:
            return
        timing = (len(frames), playback)
        if not self._jpeg_loop or self._jpeg_timing != timing:
            self._jpeg_loop = True
            self._jpeg_timing = timing
            self.first_preview = False
            self.server.send_sync('PM_latentpreview', {
                'length': len(frames),
                'rate': playback,
                'id': self.server.last_node_id,
            })
        total = len(frames)
        for ind, image in enumerate(frames):
            self._send_preview_frame(image, ind, total)

    def _process_taesd_batch(self, latent_frames, full=False, window_seconds=None, limit=True):
        """Decode the preview window to PIL frames.

        latent_frames: (N, C, H, W), cloned after optional spatial downscaling.
        window_seconds keeps a temporal decode and returns (frames, playback fps)
        at a rate preserving that window's duration.
        limit decodes above the display resolution when memory permits, then resizes pixels.
        The review clip leaves it off.
        """
        native_frames = latent_frames.detach()
        ratio = getattr(self.taesd, "upscale_ratio", None) if hasattr(self, "taesd") else None
        cap = self.max_res if limit else 0
        larger_decode = (cap > 0 and isinstance(ratio, (int, float)) and ratio > 1
                         and max(native_frames.shape[-2:]) * ratio > cap)
        if larger_decode and getattr(self, "_lowmem_preview_res", None) != self.max_res:
            cap = int(round(cap * 1.5))
        latent_frames = native_frames
        if limit:
            latent_frames = _shrink_spatial(native_frames, ratio, cap)
        images = []
        playback = None
        with torch.no_grad():
            # Tiny-VAE decoders (built-in TAEHV variants / flat TAE) expose decode_video
            # which handles MemBlock temporal state correctly. Use it for the whole
            # batch of frames instead of decoding one at a time.
            temporal_oom = not full and getattr(self, "_temporal_oom_res", None) == cap
            # H3 Image shares the video decoder, but batch items are independent stills.
            if self.is_video_taesd and hasattr(self.taesd, 'decode_video') and not temporal_oom and self.model_name != 'MiniMaxH3ImagePreviewFormat':
                frames = None
                try:
                    # latent_frames is (N, C, H, W) - restack to (1, C, T, H, W)
                    x0_5d = latent_frames.clone().movedim(0, 1).unsqueeze(0)  # (N,C,H,W) -> (1,C,N,H,W)
                    keep_temporal = full or window_seconds is not None
                    select = None
                    if window_seconds is not None:
                        def select(count):
                            # Runs on the decoder's device, so unplayed frames never reach the host.
                            nonlocal playback
                            if self.model_name in ('MiniMaxH3Video', 'MiniMaxH3AV'):
                                count = min(count, max(1, int(round(window_seconds * _VIDEO_RATE[self.model_name][0]))))
                            asked = _num(self._opt("fps", 8), 8, 1, 60)
                            picks, playback = frame_picks(count, window_seconds, self.model_name, asked)
                            return picks
                    frames = self.taesd.decode_video(x0_5d, full=keep_temporal, select=select)  # -> (T, H, W, 3) in 0-1
                    if frames.ndim == 4:
                        if select is not None and playback is None:
                            picks = select(int(frames.shape[0]))
                            frames = frames[picks] if picks else frames[:0]
                        # Per frame, so the full Video Review clip is never widened to float32 at once.
                        for i in range(frames.shape[0]):
                            pixels = frames[i].float().clamp(0, 1).mul_(0xFF).to(device="cpu", dtype=torch.uint8)
                            preview_image = Image.fromarray(pixels.contiguous().numpy())
                            images.append(self._resize_preview(preview_image) if limit else preview_image)
                        frames = None
                        return (images, playback if playback is not None else 1) if window_seconds is not None else images
                except Exception as e:
                    frames = None
                    x0_5d = None
                    images.clear()
                    if isinstance(e, torch.OutOfMemoryError) and not full:
                        self._temporal_oom_res = cap
                        if limit and cap > self.max_res:
                            self._lowmem_preview_res = self.max_res
                            print(f"[FBnodes] Reducing preview decode budget to {self.max_res}px after an out-of-memory failure")
                    print(f"[FBnodes] decode_video preview failed, falling back to per-frame: {e}")

            if limit and cap > self.max_res and getattr(self, "_lowmem_preview_res", None) == self.max_res:
                latent_frames = _shrink_spatial(native_frames, ratio, self.max_res)
                cap = self.max_res

            # For TAESD, decode each frame (don't change this - it works).
            # Frames without temporal state are picked first, so skipped ones are never decoded.
            indices = range(latent_frames.size(0))
            if window_seconds is not None:
                asked = _num(self._opt("fps", 8), 8, 1, 60)
                indices, playback = frame_picks(latent_frames.size(0), window_seconds, self.model_name, asked)
            for i in indices:
                frame_latent = latent_frames[i:i + 1]  # Keep batch dim: (1, C, H, W)
                retry_smaller = False
                try:
                    preview_image = self.decode_single_frame(frame_latent.clone())
                except torch.OutOfMemoryError as e:
                    if full or not limit:
                        raise
                    if cap > self.max_res:
                        self._lowmem_preview_res = self.max_res
                        retry_smaller = True
                        print(f"[FBnodes] Reducing per-frame preview decode budget to {self.max_res}px after an out-of-memory failure: {e}")
                    else:
                        print(f"[FBnodes] Per-frame preview ran out of memory; skipping this sampling step: {e}")
                        return ([], 1) if window_seconds is not None else []
                if retry_smaller:
                    latent_frames = _shrink_spatial(native_frames, ratio, self.max_res)
                    cap = self.max_res
                    try:
                        preview_image = self.decode_single_frame(latent_frames[i:i + 1].clone())
                    except torch.OutOfMemoryError as e:
                        print(f"[FBnodes] Per-frame preview ran out of memory; skipping this sampling step: {e}")
                        return ([], 1) if window_seconds is not None else []
                if preview_image is None:
                    continue
                images.append(self._resize_preview(preview_image) if limit else preview_image)
        if window_seconds is not None:
            return images, playback if playback is not None else 1
        return images

    def _resize_preview(self, preview_image):
        """Downscale a PIL preview so its longest side is at most self.max_res."""
        cap = self.max_res
        if cap <= 0 or (preview_image.width <= cap and preview_image.height <= cap):
            return preview_image
        if preview_image.width > preview_image.height:
            new_width = cap
            new_height = int(cap * preview_image.height / preview_image.width)
        else:
            new_height = cap
            new_width = int(cap * preview_image.width / preview_image.height)
        return preview_image.resize((new_width, new_height), Image.LANCZOS)

    def _send_preview_frame(self, preview_image, ind, leng):
        """Encode and send a single preview frame to the frontend."""
        import server

        message = io.BytesIO()
        message.write((1).to_bytes(length=4, byteorder='big') * 2)
        message.write(ind.to_bytes(length=4, byteorder='big'))
        message.write(struct.pack('16p', self.server.last_node_id.encode('ascii')))
        preview_image.save(message, format="JPEG", quality=95)

        self.server.send_sync(
            server.BinaryEventTypes.PREVIEW_IMAGE,
            message.getvalue(),
            self.server.client_id
        )

    def _process_latent2rgb_batch(self, x0, limit=True):
        """Latent2RGB previews, one PIL image per frame."""
        if self.latent_rgb_factors_reshape is not None:
            x0 = self.latent_rgb_factors_reshape(x0)

        self.latent_rgb_factors = self.latent_rgb_factors.to(dtype=x0.dtype, device=x0.device)
        if self.latent_rgb_factors_bias is not None:
            self.latent_rgb_factors_bias = self.latent_rgb_factors_bias.to(dtype=x0.dtype, device=x0.device)

        # Batch decode: x0 is (N, C, H, W), output is (N, H, W, 3)
        image_tensor = F.linear(x0.movedim(1, -1), self.latent_rgb_factors,
                                bias=self.latent_rgb_factors_bias)

        # Resize if needed
        cap = self.max_res if limit else 0
        if cap > 0 and (image_tensor.size(1) > cap or image_tensor.size(2) > cap):
            image_tensor = image_tensor.movedim(-1, 0)
            if image_tensor.size(2) < image_tensor.size(3):
                height = (cap * image_tensor.size(2)) // image_tensor.size(3)
                image_tensor = F.interpolate(image_tensor, (height, cap), mode='bilinear')
            else:
                width = (cap * image_tensor.size(3)) // image_tensor.size(2)
                image_tensor = F.interpolate(image_tensor, (cap, width), mode='bilinear')
            image_tensor = image_tensor.movedim(0, -1)

        # Convert to uint8 (scale from -1..1 to 0..255)
        previews_ubyte = (((image_tensor + 1.0) / 2.0).clamp(0, 1).mul(0xFF)).to(device="cpu", dtype=torch.uint8)
        return [Image.fromarray(preview.numpy()) for preview in previews_ubyte]

    def decode_single_frame(self, x0):
        """Decode a single TAESD latent frame to PIL Image.
        Only used by _process_taesd_batch().

        Args:
            x0: Latent tensor, shape (1, C, H, W) for images or (1, C, T, H, W) for video

        Returns:
            PIL.Image
        """
        if self.is_video_taesd:
            if x0.ndim == 4:
                x0 = x0.unsqueeze(2)  # (1, C, H, W) -> (1, C, 1, H, W)

            decoded = self.taesd.decode(x0[:1, :, :1])
            if decoded.ndim == 4:
                # Our injected decoders return BCHW; ComfyUI's video VAE returns BTHWC.
                x_sample = decoded[0, :3].movedim(0, -1)
            elif decoded.ndim == 5 and decoded.shape[-1] == 3:
                x_sample = decoded[0, 0]
            else:
                raise ValueError(f"Unexpected video preview decode shape: {tuple(decoded.shape)}")

            # # Apply contrast boost for Wan models (TAESD looks washed out)
            # if self.model_name and self.model_name.startswith('Wan'):
            #     x_sample = self._apply_contrast(x_sample, contrast=1.2, brightness=1.0)

            # Video TAEs output 0-1 range, not -1 to 1
            return self._tensor_to_image(x_sample, do_scale=False)
        else:
            # TAESDPreviewerImpl style: decode(x0[:1])[0].movedim(0, 2)
            x_sample = self.taesd.decode(x0[:1])[0].movedim(0, 2)
            return self._tensor_to_image(x_sample, do_scale=True)

    def _apply_contrast(self, tensor, contrast=1.0, brightness=1.0):
        """Apply contrast and brightness adjustment to a tensor in 0-1 range."""
        # Contrast: (x - 0.5) * contrast + 0.5
        # Brightness: x * brightness
        tensor = (tensor - 0.5) * contrast + 0.5
        tensor = tensor * brightness
        return tensor.clamp(0, 1)

    def _tensor_to_image(self, tensor, do_scale=True):
        """Convert tensor to PIL Image, matching ComfyUI's preview_to_image."""
        if do_scale:
            latents_ubyte = (((tensor + 1.0) / 2.0).clamp(0, 1).mul(0xFF))
        else:
            latents_ubyte = (tensor.clamp(0, 1).mul(0xFF))

        # Blocking copy: we encode immediately, a non_blocking read returns stale/empty host memory.
        latents_ubyte = latents_ubyte.to(device="cpu", dtype=torch.uint8)

        return Image.fromarray(latents_ubyte.numpy())


def _is_taehv_state_dict(sd):
    """Detect the temporal TAEHV checkpoint format (vs flat TAESD-style)."""
    return 'decoder.1.weight' in sd and 'decoder.22.bias' in sd


# ---------------------------------------------------------------------------
# Built-in tiny-VAE loaders (adapted from kjnodes' tiny_vae.py, MIT).
#
# ComfyUI core can't build these:
# - Flat TAE decoders: core's Decoder hardcodes a 64-wide stack with 3 upsamples;
#   anything else (e.g. the 2D taeh3 at 96 wide with 4 upsamples) fails to load.
#   The architecture is recoverable from the checkpoint: keys are positional
#   module indices, so N.conv.0.weight is a Block, N.weight a conv, and the gaps
#   are parameterless modules.
# - TAEHV variants: core's TAEHV only derives patch_size from a fixed channel
#   table with no entry for MiniMax H3's 24 channels / patch 2.
# ---------------------------------------------------------------------------

def _build_flat_tae_decoder(sd):
    """Reconstruct a flat TAESD-style decoder from a positional-index state dict."""
    import torch.nn as nn
    from comfy.taesd.taesd import Block, Clamp, conv

    by_index = {}
    for k, v in sd.items():
        head, _, rest = k.partition(".")
        if not head.isdigit():
            raise ValueError(f"not a flat TAE decoder state dict (unexpected key '{k}')")
        by_index.setdefault(int(head), {})[rest] = v

    modules = []
    for i in range(max(by_index) + 1):
        entry = by_index.get(i)
        if entry is None:
            # index 0 is the input Clamp, 2 the ReLU after the input conv, the rest are upsamples
            modules.append(Clamp() if i == 0 else nn.ReLU() if i == 2 else nn.Upsample(scale_factor=2))
        elif "conv.0.weight" in entry:
            w = entry["conv.0.weight"]
            # only pass the kwarg when it's needed - older ComfyUI has no midblock-GN variant
            if "pool.0.weight" in entry:
                modules.append(Block(w.shape[1], w.shape[0], use_midblock_gn=True))
            else:
                modules.append(Block(w.shape[1], w.shape[0]))
        elif "weight" in entry:
            w = entry["weight"]
            modules.append(conv(w.shape[1], w.shape[0], bias="bias" in entry))
        else:
            raise ValueError(f"unrecognized TAE decoder module at index {i}: {sorted(entry)}")
    return nn.Sequential(*modules)


def _vae_device_dtype(device=None, dtype=None):
    import comfy.model_management

    device = device if device is not None else comfy.model_management.vae_device()
    dtype = dtype if dtype is not None else comfy.model_management.vae_dtype(
        device, [torch.float16, torch.bfloat16])
    return device, dtype


def _place_model(model, device, dtype):
    import torch.nn as nn  # noqa: F401

    model = model.eval().to(device=device, dtype=dtype)
    if torch.device(device).type == "cuda":
        model.to(memory_format=torch.channels_last)
    return model


class _FlatTAEDecoder:
    """Decode-only flat tiny VAE. Output is [0, 1], matching the TAE convention."""

    def __init__(self, sd, device=None, dtype=None):
        # keys may carry a "taesd_decoder."/"decoder." prefix; strip whatever is common
        prefix = ""
        first = next(iter(sd))
        if not first.split(".")[0].isdigit():
            prefix = first.split(".")[0] + "."
            sd = {k[len(prefix):]: v for k, v in sd.items() if k.startswith(prefix)}

        self.device, self.dtype = _vae_device_dtype(device, dtype)
        self.model = _build_flat_tae_decoder(sd)
        self.model.load_state_dict(sd)
        self.model = _place_model(self.model, self.device, self.dtype)

        self.latent_channels = self.model[1].weight.shape[1]
        import torch.nn as nn
        self.upscale_ratio = 2 ** sum(isinstance(m, nn.Upsample) for m in self.model)

    def decode(self, latent):
        """Decode BCHW or the first frame of BCTHW to BCHW, float32 on the input device."""
        if latent.ndim == 5:
            latent = latent[:, :, 0]
        out = self.model(latent.to(device=self.device, dtype=self.dtype))
        return out.to(device=latent.device, dtype=torch.float32)

    def decode_video(self, latent, frame_indices=None, full=False, select=None):
        """[B, C, T, H, W] -> [T, H*ratio, W*ratio, 3]. Decodes one frame at a time.
        select(count) returns the frames to keep; the others are not decoded."""
        x = latent[0]
        indices = range(x.shape[1]) if frame_indices is None else frame_indices
        if select is not None:
            indices = [indices[i] for i in select(len(indices))]
        frames = [self.decode(x[:, t].unsqueeze(0))[0].movedim(0, -1).to(device="cpu") for t in indices]
        return torch.stack(frames, dim=0)


class _Flux2TAEDecoder(_FlatTAEDecoder):
    """TAEF2 consumes unpacked 32-channel latents; ComfyUI samples packed 128-channel ones."""

    def __init__(self, sd, device=None, dtype=None):
        from comfy.taesd.taesd import DecoderFlux2

        if any(key.startswith('decoder.layers.') for key in sd):
            decoder = {}
            for key, value in sd.items():
                if key.startswith('decoder.layers.'):
                    index, _, suffix = key[len('decoder.layers.'):].partition('.')
                    decoder[f'{int(index) + 1}.{suffix}'] = value
            sd = decoder
        else:
            first = next(iter(sd)).split('.')[0]
            if not first.isdigit():
                prefix = first + '.'
                sd = {key[len(prefix):]: value for key, value in sd.items() if key.startswith(prefix)}
        self.device, self.dtype = _vae_device_dtype(device, dtype)
        self.model = DecoderFlux2()
        self.model.load_state_dict(sd)
        self.model = _place_model(self.model, self.device, self.dtype)
        self.latent_channels = 128
        self.upscale_ratio = 16


class _TAEHVDecoder:
    """Temporal tiny VAE (taehv family, incl. MiniMax H3's taeh3), decode only."""

    def __init__(self, sd, device=None, dtype=None):
        from comfy.taesd.taehv import TAEHV, conv

        latent_channels = sd['decoder.1.weight'].shape[1]
        # final conv emits image_channels * patch_size**2
        patch_size = max(1, int(round((sd['decoder.22.bias'].shape[0] / 3) ** 0.5)))

        model = TAEHV(latent_channels=latent_channels)
        # core derives patch_size from the channel count and has no entry for H3's 24;
        # the input/output convs are the only parts of the model that depend on it
        if getattr(model, 'patch_size', None) != patch_size:
            model.patch_size = patch_size
            model.encoder[0] = conv(3 * patch_size ** 2, model.encoder[0].out_channels)
            model.decoder[-1] = conv(model.decoder[-1].in_channels, 3 * patch_size ** 2)
        model.load_state_dict(sd)
        del model.encoder  # decode only, keep it off the device

        self.device, self.dtype = _vae_device_dtype(device, dtype)
        self.model = _place_model(model, self.device, self.dtype)
        self.latent_channels = latent_channels
        # marker so WrappedPreviewer detects this as a video TAESD
        self.first_stage_model = self.model
        self.is_h3 = latent_channels == 24 and patch_size == 2
        # spatial upscale factor (patch embed * decoder upsamples) - lets the
        # previewer downscale the latent to the resolution set in the menu
        import torch.nn as nn
        self.upscale_ratio = patch_size * 2 ** sum(
            isinstance(m, nn.Upsample) for m in self.model.decoder)

    def _decode(self, latent):
        """[B, C, T, H, W] -> CPU [B, 3, T*t_upscale - trim, H*ratio, W*ratio]."""
        out = self.model.decode(latent.to(device=self.device, dtype=self.dtype))
        return out.to(device="cpu", dtype=torch.float32)

    def decode(self, latent):
        """Decode to image. Accepts [B, C, H, W] (adds a T dim) or [B, C, T, H, W]
        (used as-is). Returns [B, 3, H*ratio, W*ratio] for the first frame."""
        if latent.ndim == 4:
            latent = latent.unsqueeze(2)  # [B, C, H, W] -> [B, C, 1, H, W]
        # latent is now [B, C, T, H, W]; decode and take the first temporal frame
        return self._decode(latent)[:, :, 0]

    def decode_video(self, latent, frame_indices=None, full=False, select=None):
        """[B, C, T, H, W] -> CPU [n, H*ratio, W*ratio, 3] in the decoder's dtype.
        select(count) picks decoded frames on the device, so only those are copied to the host."""
        t_total = latent.shape[2]
        n = t_total if frame_indices is None else max(1, min(len(frame_indices), t_total))
        # MemBlock state chains forward, so frames can't be sampled across the clip
        # without decoding everything before them - take a prefix to keep cost bounded
        out = self.model.decode(latent[:1, :, :n].to(device=self.device, dtype=self.dtype))[0]
        count = int(out.shape[1])
        if select is not None:
            picks = select(count)
            if list(picks) != list(range(count)):
                out = out[:, torch.as_tensor(picks, dtype=torch.long, device=out.device)]
        # The sampler window keeps one frame per latent. Video Review keeps every decoded frame.
        elif not full and count > n:
            out = out[:, torch.linspace(0, count - 1, n, device=out.device).round().long()]
        return out.to(device="cpu").movedim(0, -1)


def _preview_vae_path(name):
    """Full path of a preview VAE in vae_approx or vae. Exact path, then basename, then prefix."""
    import os
    import folder_paths
    wanted = (name or "").strip()
    if not wanted:
        return None
    base = os.path.basename(wanted)
    for folder in ("vae_approx", "vae"):
        try:
            files = list(folder_paths.get_filename_list(folder))
        except Exception:
            continue
        match = next((fn for fn in files if fn == wanted or os.path.basename(fn) == base), None)
        if match is None:
            match = next((fn for fn in files if os.path.basename(fn).startswith(base)), None)
        if match is None:
            continue
        full = folder_paths.get_full_path(folder, match)
        if full:
            return full
    return None


def _ensure_preview_vae(name, cfg):
    """Download only a missing, known default, once per process. Custom names stay local."""
    import hashlib
    import tempfile
    import urllib.error
    import urllib.request
    import folder_paths

    if name not in (cfg['default_file'], cfg['download_file']):
        return
    with _download_lock:
        if _preview_vae_path(name) or cfg['download_file'] in _download_attempted:
            return
        _download_attempted.add(cfg['download_file'])
        temporary = None
        try:
            directory = folder_paths.get_folder_paths('vae_approx')[0]
            os.makedirs(directory, exist_ok=True)
            target = os.path.join(directory, cfg['download_file'])
            if os.path.isfile(target):
                return
            print(f"[FBnodes] Downloading {cfg['label']} preview VAE to {target}")
            digest = hashlib.sha256()
            with urllib.request.urlopen(cfg['download_url'], timeout=30) as response:
                with tempfile.NamedTemporaryFile(dir=directory, suffix='.part', delete=False) as output:
                    temporary = output.name
                    while chunk := response.read(1024 * 1024):
                        output.write(chunk)
                        digest.update(chunk)
            if digest.hexdigest() != cfg['sha256']:
                raise ValueError("preview VAE checksum mismatch")
            os.replace(temporary, target)
            temporary = None
            print(f"[FBnodes] Downloaded {cfg['label']} preview VAE")
        except (OSError, ValueError, urllib.error.URLError) as error:
            print(f"[FBnodes] Could not download {cfg['label']} preview VAE: {error}. "
                  f"Standard preview will be used. Install it manually from {cfg['url']} "
                  "or restart ComfyUI to retry.")
        finally:
            if temporary is not None:
                os.unlink(temporary)


def _load_flux2_taesd(name):
    try:
        path = _preview_vae_path(name)
        if path is None:
            return None
        import comfy.utils
        return _Flux2TAEDecoder(comfy.utils.load_torch_file(path, safe_load=True))
    except Exception as error:
        print(f"[FBnodes] Failed to load TAEF2 override '{name}': {error}")
        return None


def _load_custom_taesd(taesd_name):
    """
    Load a TAESD variant that ComfyUI core can't build (e.g. taeh3 for MiniMax H3)
    using the built-in tiny-VAE loaders. Returns a decoder with .decode(),
    .decode_video() and .first_stage_model, or None if the model can't be loaded.
    """
    try:
        full_path = _preview_vae_path(taesd_name)
        if not full_path:
            return None

        import comfy.utils
        sd = comfy.utils.load_torch_file(full_path, safe_load=True)
        if _is_taehv_state_dict(sd):
            return _TAEHVDecoder(sd)
        return _FlatTAEDecoder(sd)

    except Exception as e:
        print(f"[FBnodes] Failed to load TAESD override '{taesd_name}': {e}")
        return None


def inject_taesd_overrides():
    """
    Register TAESD decoder names for latent formats that don't define one, fixing
    ComfyUI's "could not find models/vae_approx/None" warning. Driven by
    TAESD_INJECTIONS. 'custom' formats get a placeholder name so core falls back to
    Latent2RGB silently (WrappedPreviewer swaps in our loader); 'core' formats are
    registered in ComfyUI's VIDEO_TAES list.

    The per-model enable toggle is read at preview time (in the get_previewer hook),
    so the placeholder registration here is harmless even when a model is disabled.
    """
    try:
        import comfy.latent_formats as latent_formats

        video_taes = getattr(_latent_preview_module, 'VIDEO_TAES', None)

        patched = []
        for family_key, cfg in TAESD_INJECTIONS.items():
            taesd_name = cfg['default_file']
            kind = cfg['kind']
            label = cfg['label']

            for format_name in cfg['formats']:
                latent_cls = getattr(latent_formats, format_name, None)
                if latent_cls is None:
                    continue

                # Respect ComfyUI if it already defines a decoder for this format
                if getattr(latent_cls, 'taesd_decoder_name', None):
                    continue

                # Only patch if the TAESD model file is actually present
                if _preview_vae_path(taesd_name) is None:
                    print(f"[FBnodes] {label} latent preview: '{taesd_name}' not found in models/vae_approx or models/vae.")
                    print(f"[FBnodes] The default will download on first use with FBnodes injection enabled. "
                          f"Offline installation: {cfg['url']}")
                    break

                if kind == 'core':
                    # Full video TAEs (VAE-style), loadable by core via TAEHVPreviewerImpl
                    latent_cls.taesd_decoder_name = taesd_name
                    if video_taes is not None and taesd_name not in video_taes:
                        video_taes.append(taesd_name)
                else:
                    # 'custom': core can't build this variant (plain TAESD AND VAE paths
                    # both fail), so give it a placeholder name that won't match any
                    # file. Core finds nothing -> falls back to Latent2RGB silently
                    # (no warning, no crash), and WrappedPreviewer swaps in our loader.
                    # The name is prefixed with '_' so it stays non-matching but still
                    # reads as the intended model (e.g. _taeltx2_3) rather than looking
                    # like an FBnodes-specific artifact in any log line.
                    latent_cls.taesd_decoder_name = '_' + taesd_name

                patched.append(format_name)

        if patched:
            print(f"[FBnodes] TAESD preview override installed for: {', '.join(patched)}")
        return True

    except Exception as e:
        print(f"[FBnodes] Failed to inject TAESD overrides: {e}")
        return False


def _as_preview_nchw(image):
    """VAE.decode returns (B, T, H, W, C). VHS resizes (B, C, H, W)."""
    if image.ndim == 5 and image.shape[-1] in (1, 3, 4):
        image = image[:, 0]
    if image.ndim == 4 and image.shape[-1] in (1, 3, 4) and image.shape[1] > 4:
        return image.movedim(-1, 1)
    if image.ndim == 5:
        return image[:, :, 0]
    return image


class _FrameTaesd:
    """One image per frame. A video VAE reads a batch of frames as time."""

    def __init__(self, taesd):
        self._taesd = taesd

    def decode(self, x):
        if x.ndim == 4 and x.shape[0] > 1:
            return torch.cat([_as_preview_nchw(self._taesd.decode(x[i:i + 1])) for i in range(x.shape[0])], 0)
        return _as_preview_nchw(self._taesd.decode(x))


def _vhs_installed():
    return "VHS_VideoCombine" in nodes.NODE_CLASS_MAPPINGS


def _vhs_safe_previewer(previewer):
    """VHS calls taesd.decode itself and interpolates the result as a still."""
    taesd = getattr(previewer, "taesd", None)
    if getattr(taesd, "latent_dim", None) != 3:
        return previewer
    shim = _FrameTaesd(taesd)
    if hasattr(previewer, "process_previews"):
        previewer.taesd = shim
        return previewer
    return _FrameTaesdPreviewer(previewer, shim)


class _FrameTaesdPreviewer:
    """The previewer with its taesd swapped for the per-frame one; everything
    else (decode_latent_to_preview_image, which core's callback calls) is the
    original's."""

    def __init__(self, previewer, taesd):
        self._previewer = previewer
        self.taesd = taesd

    def __getattr__(self, name):
        return getattr(self._previewer, name)


def _register_image_preview_formats():
    """Give image models independent preview choices without changing shared latent formats."""
    import comfy.supported_models

    for model_name, format_name in (
        ('Krea2', 'Krea2PreviewFormat'),
        ('MOSSImage', 'MOSSImagePreviewFormat'),
        ('MiniMaxH3Image', 'MiniMaxH3ImagePreviewFormat'),
    ):
        model_class = getattr(comfy.supported_models, model_name, None)
        if model_class is None:
            continue
        base_format = model_class.latent_format
        if base_format.__name__ != format_name:
            model_class.latent_format = type(format_name, (base_format,), {})


def _install_vae_memory():
    """Remember VAEs as the workflow loads them, keyed by the loader's filename."""
    import nodes
    loader = nodes.VAELoader.load_vae
    if not getattr(loader, "_fb_vae_memory", False):
        def load_vae(self, vae_name):
            result = loader(self, vae_name)
            remember_workflow_vae(vae_name, result[0] if isinstance(result, tuple) else result)
            return result

        load_vae._fb_vae_memory = True
        nodes.VAELoader.load_vae = load_vae

    try:
        from comfy_extras.nodes_lt_audio import LTXVAudioVAELoader
    except Exception:
        return
    raw = LTXVAudioVAELoader.__dict__.get("execute")
    inner = getattr(raw, "__func__", raw)
    if getattr(inner, "_fb_vae_memory", False):
        return
    original_ltx = LTXVAudioVAELoader.execute

    def execute(cls, ckpt_name):
        result = original_ltx(ckpt_name)
        vae = result[0] if isinstance(result, tuple) else None
        if vae is None:
            args = getattr(result, "args", None)
            vae = args[0] if args else None
        remember_workflow_vae(ckpt_name, vae)
        return result

    execute._fb_vae_memory = True
    LTXVAudioVAELoader.execute = classmethod(execute)


def _register_routes():
    global _routes_ready
    if _routes_ready:
        return
    import server
    from aiohttp import web
    instance = getattr(server.PromptServer, "instance", None)
    if instance is None:
        return

    @instance.routes.post("/fbnodes/latent-preview/settings")
    async def fb_preview_settings(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"ok": False}, status=400)
        update_live_settings(data if isinstance(data, dict) else {})
        return web.json_response({"ok": True})

    @instance.routes.get("/fbnodes/latent-preview/vaes")
    async def fb_preview_vaes(request):
        import folder_paths

        def listed(*folders):
            names = []
            for folder in folders:
                try:
                    names.extend(folder_paths.get_filename_list(folder))
                except Exception:
                    pass
            return sorted(set(names))

        audio = listed("vae", "audio_vae")
        return web.json_response({
            "preview": listed("vae_approx", "vae"),
            "audio": audio,
            "vaes": audio,
        })

    @instance.routes.get("/fbnodes/latent-preview/status")
    async def fb_preview_status(request):
        from comfy.cli_args import args
        method = getattr(_latent_preview_module, "default_preview_method", args.preview_method)
        return web.json_response({"preview_method": method.value})

    _routes_ready = True


def install_latent_preview_hook():
    """
    Install the latent preview hook if:
    1. It's not already installed by us
    2. VideoHelperSuite hasn't already installed it
    """
    global _hook_installed, _original_get_previewer, _original_prepare_callback, _original_guider_sample

    _register_routes()
    _install_vae_memory()

    # Inject TAESD model overrides regardless of hook state - this fixes the
    # core "could not find models/vae_approx/None" warning and is independent
    # of the animated preview hook (also applies when VHS handles previews).
    inject_taesd_overrides()

    if _hook_installed:
        print("[FBnodes] Latent preview hook already installed")
        return True

    try:
        import server
        import comfy.samplers
        serv = server.PromptServer.instance

        _register_image_preview_formats()

        # Store original function
        _original_get_previewer = _latent_preview_module.get_previewer

        @hook(_latent_preview_module, 'get_previewer')
        def get_latent_video_previewer(device, latent_format, *args, **kwargs):
            """Wrapped previewer that checks settings and returns animated previewer if enabled."""
            global _active_previewer
            if not _sampler_preview.get():
                # Keep Comfy's progress and x0 callback, but skip both native and FB previews.
                _active_previewer = None
                return None
            previewer = get_latent_video_previewer.__wrapped__(device, latent_format, *args, **kwargs)

            prompt = None
            try:
                item = next(iter(serv.prompt_queue.currently_running.values()))
                prompt = item[2]
                extra_info = item[3]['extra_pnginfo']['workflow']['extra']
                prev_setting = extra_info.get('PM_latentpreview', False)
            except:
                # For safety since there's lots of keys, any of which can fail
                prev_setting = False
                extra_info = {}

            if not prev_setting or not hasattr(previewer, "decode_latent_to_preview"):
                _active_previewer = None
                # VHS previews by calling taesd.decode and resizing a still; a video
                # VAE hands it a time axis and that resize raises. Only when ours is
                # off, and VHS is installed: workflows keep the flag after removing it.
                if extra_info.get("VHS_latentpreview", False) and _vhs_installed():
                    return _vhs_safe_previewer(previewer)
                return previewer

            model_name = latent_format.__class__.__name__

            # Per-model toggle only disables the custom decoder; the animated wrapper stays.
            family_key = _FORMAT_TO_INJECTION.get(model_name)
            injection_file = None
            inject_enabled = True
            if family_key:
                cfg = TAESD_INJECTIONS[family_key]
                inject_enabled = extra_info.get(cfg['enable_key'], True)
                if inject_enabled:
                    injection_file = extra_info.get(cfg['file_key']) or None

            max_seconds = extra_info.get('FB_preview_seconds', 5)
            max_res = extra_info.get('FB_preview_max_res', 512)

            rate_setting = RATES_TABLE.get(model_name, 8)
            wrapped = WrappedPreviewer(
                previewer, rate_setting, serv, model_name, max_seconds=max_seconds,
                injection_file=injection_file, inject_enabled=inject_enabled, max_res=max_res,
                playback_fps=extra_info.get('FB_preview_fps', 8),
                audio_vae=extra_info.get('FB_preview_audio_vae') or "",
                ltx_audio_vae=extra_info.get('FB_preview_ltx_audio_vae') or "",
                review_use_preview=extra_info.get('FB_review_use_preview', False),
                review_needs_clip=extra_info.get('FB_review_needs_clip', False),
                preview_video=extra_info.get('FB_preview_video', True),
                preview_images=extra_info.get('FB_preview_images', True),
                preview_audio=extra_info.get('FB_preview_audio', True),
            )
            wrapped._workflow_audio_vae = _workflow_audio_vae(prompt, family_key)
            _active_previewer = wrapped
            return wrapped

        _original_prepare_callback = _latent_preview_module.prepare_callback

        @hook(_latent_preview_module, 'prepare_callback')
        def prepare_callback(model, steps, x0_output_dict=None):
            # Core drops every stream but the video before the previewer sees x0.
            # Bind to this sampler, not a previewer created later by another callback.
            callback = prepare_callback.__wrapped__(model, steps, x0_output_dict)
            previewer = _active_previewer

            def wrapped(step, x0, x, total_steps):
                if isinstance(previewer, WrappedPreviewer):
                    previewer._audio_latent = _nested_audio(x0)
                    previewer._model_patcher = model
                    previewer._preview_step = step
                    previewer._preview_total = total_steps
                return callback(step, x0, x, total_steps)

            if isinstance(previewer, WrappedPreviewer):
                wrapped._fb_preview_start = previewer.announce_initial_latent
            return wrapped

        _original_guider_sample = comfy.samplers.CFGGuider.sample

        @hook(comfy.samplers.CFGGuider, 'sample')
        def guider_sample(self, noise, latent_image, sampler, sigmas, denoise_mask=None, callback=None, disable_pbar=False, seed=None):
            start_preview = getattr(callback, "_fb_preview_start", None)
            if start_preview is not None:
                try:
                    start_preview(latent_image, noise, sigmas, self.model_patcher, denoise_mask)
                except Exception as exc:
                    print(f"[FBnodes] Starting preview failed: {exc}")
            return guider_sample.__wrapped__(self, noise, latent_image, sampler, sigmas, denoise_mask, callback, disable_pbar, seed)

        _hook_installed = True
        print("[FBnodes] Latent preview hook installed successfully")
        return True

    except Exception as e:
        print(f"[FBnodes] Failed to install latent preview hook: {e}")
        return False


def uninstall_latent_preview_hook():
    """Restore the original previewer hooks."""
    global _hook_installed, _original_get_previewer, _original_prepare_callback, _original_guider_sample, _active_previewer

    if not _hook_installed or _original_get_previewer is None:
        return

    try:
        _latent_preview_module.get_previewer = _original_get_previewer
        if _original_prepare_callback is not None:
            _latent_preview_module.prepare_callback = _original_prepare_callback
        if _original_guider_sample is not None:
            import comfy.samplers
            comfy.samplers.CFGGuider.sample = _original_guider_sample
        _hook_installed = False
        _original_get_previewer = None
        _original_prepare_callback = None
        _original_guider_sample = None
        _active_previewer = None
        print("[FBnodes] Latent preview hook uninstalled")
    except Exception as e:
        print(f"[FBnodes] Failed to uninstall latent preview hook: {e}")
