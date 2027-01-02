"""Manually link saved H3 clips without taking over the prompt or sampler."""

import folder_paths

from ..py.h3_continuity import HOLDS, apply_context, context_model, trim_components


class MiniMaxH3ContinuityPlus:
    CATEGORY = "FBnodes/Latent"
    RETURN_TYPES = ("CONDITIONING", "LATENT", "INT", "INT", "MODEL")
    RETURN_NAMES = ("positive", "latent", "trim_start", "trim_end", "model")
    FUNCTION = "prepare"
    DESCRIPTION = (
        "Route the H3 model, conditioning and latent through this node before sampling. Load saved AV latents "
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
                "after": ("LATENT", {"tooltip": "Anchor the ending to the next shot."}),
                "model": ("MODEL", {"tooltip": "Connect the output model to your guider for context noise and keystone protection."}),
            },
        }

    def prepare(self, positive, latent, head, tail, hold_audio, keystone=None, before=None, after=None, model=None):
        sources = {"keystone": keystone, "before": before, "after": after}
        values = apply_context(positive, latent, sources, head, tail, hold_audio,
                               output=folder_paths.get_output_directory(), protected=model is not None,
                               head_redraw="Last 17", tail_redraw="First 17")
        return (*values, context_model(model, values[1]))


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
        return {
            "required": {"video": ("VIDEO",), "latent": ("LATENT",)},
            "optional": {
                "next_clip": ("LATENT", {"tooltip": "Remove the ending this next shot redraws."}),
                "previous_clip": ("LATENT", {"tooltip": "Remove the opening redrawn by a preceding insert."}),
            },
        }

    def trim(self, video, latent, next_clip=None, previous_clip=None):
        from comfy_api.latest import InputImpl

        links = dict((latent.get("fbnodes") or {}).get("continuity") or {})
        for neighbour, edge, opposite, placement in (
            (next_clip, "tail", "head", "Last 17"), (previous_clip, "head", "tail", "First 17")
        ):
            if neighbour and not links.get(edge):
                other = (neighbour.get("fbnodes") or {}).get("continuity") or {}
                if other.get(opposite + "_redraw") == placement:
                    links[edge] = 17
        if not links.get("head") and not links.get("tail"):
            return (video,)
        components = trim_components(video.get_components(), links)
        return (InputImpl.VideoFromComponents(
            components, bit_depth=video.get_bit_depth(), color_space=video.get_color_space(),
            chroma_subsampling=video.get_chroma_subsampling()),)
