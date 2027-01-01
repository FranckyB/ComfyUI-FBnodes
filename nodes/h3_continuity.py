"""Manually link saved H3 clips without taking over the prompt or sampler."""

import folder_paths

from ..py.h3_continuity import HOLDS, apply_context, trim_components


class MiniMaxH3ContinuityPlus:
    CATEGORY = "FBnodes/Latent"
    RETURN_TYPES = ("CONDITIONING", "LATENT", "INT", "INT")
    RETURN_NAMES = ("positive", "latent", "trim_start", "trim_end")
    FUNCTION = "prepare"
    DESCRIPTION = (
        "Connect the current H3 conditioning and latent before sampling. Load saved AV latents "
        "for a keystone, previous shot, following shot or any combination. Trim counts are in frames."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "positive": ("CONDITIONING",),
                "latent": ("LATENT",),
                "head": (list(HOLDS), {"default": "22"}),
                "tail": (list(HOLDS), {"default": "22"}),
                "hold_audio": ("BOOLEAN", {"default": True}),
            },
            "optional": {
                "keystone": ("LATENT", {"tooltip": "The first frame guides appearance throughout the shot."}),
                "before": ("LATENT", {"tooltip": "Hold this clip's last frames at the start."}),
                "after": ("LATENT", {"tooltip": "Hold this clip's first frames at the end."}),
            },
        }

    def prepare(self, positive, latent, head, tail, hold_audio, keystone=None, before=None, after=None):
        sources = {"keystone": keystone, "before": before, "after": after}
        return apply_context(positive, latent, sources, head, tail, hold_audio,
                             output=folder_paths.get_output_directory())


class TrimH3OverlapPlus:
    CATEGORY = "FBnodes/Video"
    RETURN_TYPES = ("VIDEO",)
    RETURN_NAMES = ("video",)
    FUNCTION = "trim"
    DESCRIPTION = (
        "For editing, remove the repeated frames and matching audio from a full H3 shot. "
        "Use the latent for that same shot. Save the untrimmed video and latent for future passes."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"video": ("VIDEO",), "latent": ("LATENT",)}}

    def trim(self, video, latent):
        from comfy_api.latest import InputImpl

        links = (latent.get("fbnodes") or {}).get("continuity") or {}
        if not links.get("head") and not links.get("tail"):
            return (video,)
        components = trim_components(video.get_components(), links)
        return (InputImpl.VideoFromComponents(
            components, bit_depth=video.get_bit_depth(), color_space=video.get_color_space(),
            chroma_subsampling=video.get_chroma_subsampling()),)
