"""
ComfyUI-FBnodes - nodes subpackage
"""
from .save_video import SaveVideoPlus, LoadLatentFile, GetLatentComponentsPlus, LoadLTXLatentFile, MonoToStereo, GetVideoComponentsPlus
from . import h3_references
from .save_latent import SaveLatentPlus, SaveLatentPlusV2
from .h3_continuity import MiniMaxH3ContinuityPlus, TrimH3OverlapPlus
from .minimax_upscale import MiniMaxH3UpscalerPlus
from .free_memory import FreeMemory
from .switch_any import IfAny, SwitchAny, SwitchAnyBool
from .apply_lora import ApplyLoraPlus, ApplyLTXLoraPlus
from .load_image import LoadImagePlus
from .visual_lora_picker import VisualLoraPicker
from .load_audio import LoadAudioPlus
from .crop_audio import CropAudioPlus
from .load_video import LoadVideoPlus
from .load_models_plus import LoadCheckpointPlus, LoadDiffusionModelPlus, LoadLoraPlus
from .vace_stitcher import VACEStitcher, VACEStitcher_Options
from .clip_stitcher import ClipStitcher
from .show_text import ShowTextPlus
from .seed import SeedPlus
from .save_image import SaveImagePlus
from .crop_image import CropImagePlus
from .lora_list import LoraListPlus
from .merge_lora import MergeLoraPlus
from .prompt_batcher import PromptBatcher
from .video_review import LTXReview, LTXReviewPreview
from .outpaint import OutpaintH3AnchorLatent, OutpaintH3Prepare, OutpaintStitch
from . import path_browser
from .h3_batch import MiniMaxH3BatchUpscalerPlus
