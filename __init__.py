"""
ComfyUI-FBnodes - Utility nodes for ComfyUI
"""

__version__ = "1.6.0"
__author__ = "François Beaudry"
__license__ = "GPL-3.0"

import nodes as comfy_nodes

from .nodes import (
    h3_references,
    ApplyLoraPlus,
    ApplyLTXLoraPlus,
    ClipStitcher,
    CropAudioPlus,
    LoadAudioPlus,
    MonoToStereo,
    GetVideoComponentsPlus,
    FreeMemory,
    IfAny,
    CropImagePlus,
    LoraListPlus,
    MergeLoraPlus,
    OutpaintH3AnchorLatent,
    OutpaintH3Prepare,
    OutpaintStitch,
    LTXReview,
    LTXReviewPreview,
    LoadCheckpointPlus,
    LoadDiffusionModelPlus,
    LoadLoraPlus,
    LoadImagePlus,
    VisualLoraPicker,
    LoadLatentFile,
    MiniMaxH3ContinuityPlus,
    TrimH3OverlapPlus,
    MiniMaxH3UpscalerPlus,
    MiniMaxH3BatchUpscalerPlus,
    GetLatentComponentsPlus,
    LoadLTXLatentFile,
    LoadVideoPlus,
    PromptBatcher,
    SaveImagePlus,
    SaveLatentPlus,
    SaveLatentPlusV2,
    SaveVideoPlus,
    ShowTextPlus,
    SeedPlus,
    SwitchAny,
    SwitchAnyBool,
    VACEStitcher,
    VACEStitcher_Options,
)
from .py import repath_util
from .py.latent_preview import install_latent_preview_hook

# Initialize latent preview hook (with VHS conflict detection)
install_latent_preview_hook()

NODE_CLASS_MAPPINGS = {
    "ApplyLoraPlus": ApplyLoraPlus,
    "ApplyLTXLoraPlus": ApplyLTXLoraPlus,
    "ClipStitcher": ClipStitcher,
    "CropAudioPlus": CropAudioPlus,
    "LoadAudioPlus": LoadAudioPlus,
    "AudioMonoToStereo": MonoToStereo,
    "GetVideoComponentsPlus": GetVideoComponentsPlus,
    "FBFreeMemory": FreeMemory,
    "IfAny": IfAny,
    "CropImagePlus": CropImagePlus,
    "LoraListPlus": LoraListPlus,
    "MergeLoraPlus": MergeLoraPlus,
    "OutpaintH3AnchorLatent": OutpaintH3AnchorLatent,
    "OutpaintH3Prepare": OutpaintH3Prepare,
    "OutpaintStitch": OutpaintStitch,
    "LTXReview": LTXReview,
    "LTXReviewPreview": LTXReviewPreview,
    "LoadCheckpointPlus": LoadCheckpointPlus,
    "LoadDiffusionModelPlus": LoadDiffusionModelPlus,
    "LoadLoraPlus": LoadLoraPlus,
    "LoadImagePlus": LoadImagePlus,
    "VisualLoraPicker": VisualLoraPicker,
    "LoadLatentFile": LoadLatentFile,
    "MiniMaxH3ContinuityPlus": MiniMaxH3ContinuityPlus,
    "TrimH3OverlapPlus": TrimH3OverlapPlus,
    "MiniMaxH3UpscalerPlus": MiniMaxH3UpscalerPlus,
    "MiniMaxH3BatchUpscalerPlus": MiniMaxH3BatchUpscalerPlus,
    "GetLatentComponentsPlus": GetLatentComponentsPlus,
    "LoadLTXLatentFile": LoadLTXLatentFile,
    "LoadVideoPlus": LoadVideoPlus,
    "PromptBatcher": PromptBatcher,
    "SaveImagePlus": SaveImagePlus,
    "SaveLatentPlus": SaveLatentPlus,
    "SaveLatentPlusV2": SaveLatentPlusV2,
    "SaveVideoPlus": SaveVideoPlus,
    "ShowTextPlus": ShowTextPlus,
    "SeedPlus": SeedPlus,
    "SwitchAny": SwitchAny,
    "SwitchAnyBool": SwitchAnyBool,
    "VACEStitcher": VACEStitcher,
    "VACEStitcher_Options": VACEStitcher_Options,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ApplyLoraPlus": "Apply LoRA+",
    "ApplyLTXLoraPlus": "Apply LTX LoRA+",
    "ClipStitcher": "Clip Stitcher",
    "CropAudioPlus": "Crop Audio+",
    "LoadAudioPlus": "Load Audio+",
    "AudioMonoToStereo": "Audio Mono to Stereo",
    "GetVideoComponentsPlus": "Get Video Components+",
    "FBFreeMemory": "Free Memory",
    "IfAny": "If Any",
    "CropImagePlus": "Crop Image+",
    "LoraListPlus": "LoRA List+",
    "MergeLoraPlus": "Merge LoRA+",
    "OutpaintH3AnchorLatent": "Outpaint H3 Anchor Latent",
    "OutpaintH3Prepare": "Outpaint H3 Prepare",
    "OutpaintStitch": "Outpaint Stitch",
    "LTXReview": "Video Review",
    "LTXReviewPreview": "LTX Review Preview (legacy)",
    "LoadCheckpointPlus": "Load Checkpoint+",
    "LoadDiffusionModelPlus": "Load Diffusion Model+",
    "LoadLoraPlus": "Load LoRA+",
    "LoadImagePlus": "Load Image+",
    "VisualLoraPicker": "Visual LoRA Picker+",
    "LoadLatentFile": "Load Latent+",
    "MiniMaxH3ContinuityPlus": "MiniMax H3 Continuity+",
    "TrimH3OverlapPlus": "Trim H3 Overlap+",
    "MiniMaxH3UpscalerPlus": "MiniMax H3 Upscaler+",
    "MiniMaxH3BatchUpscalerPlus": "MiniMax H3 Batch Upscaler+",
    "GetLatentComponentsPlus": "Get Latent Components+",
    "LoadLTXLatentFile": "Load LTX Latent File (legacy)",
    "LoadVideoPlus": "Load Video+",
    "PromptBatcher": "Prompt Batcher",
    "SaveImagePlus": "Save Image+",
    "SaveLatentPlus": "Save Latent+ (legacy)",
    "SaveLatentPlusV2": "Save Latent+",
    "SaveVideoPlus": "Save Video+",
    "ShowTextPlus": "Show as Text",
    "SeedPlus": "Seed+",
    "SwitchAny": "Switch Any",
    "SwitchAnyBool": "If/Else Switch+",
    "VACEStitcher": "VACE Stitcher",
    "VACEStitcher_Options": "VACE Stitcher Options",
}

# Keep one registration per ID when the standalone RefMod Picker loads first.
for node_id, node_class in h3_references.NODE_CLASS_MAPPINGS.items():
    if node_id not in comfy_nodes.NODE_CLASS_MAPPINGS:
        NODE_CLASS_MAPPINGS[node_id] = node_class
        NODE_DISPLAY_NAME_MAPPINGS[node_id] = h3_references.NODE_DISPLAY_NAME_MAPPINGS[node_id]

WEB_DIRECTORY = "./js"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

print("[FBnodes] Nodes registered successfully")
