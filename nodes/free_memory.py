"""Release unused memory between workflow stages."""

import gc
import logging

from comfy import model_management


class FreeMemory:
    CATEGORY = "FBnodes/Utility"
    FUNCTION = "free_memory"
    DESCRIPTION = (
        "Place between heavy stages to unload models and release unused device memory. "
        "Passes the value through unchanged. Cleanup runs only when the node executes."
    )
    SEARCH_ALIASES = ["free VRAM", "purge VRAM", "unload models", "empty cache"]
    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("value",)

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"value": ("*", {"forceInput": True})}}

    def free_memory(self, value):
        # Collect unreachable tensors before releasing the device allocator's cache.
        for owner, action in ((model_management, "unload_all_models"),
                              (gc, "collect"),
                              (model_management, "soft_empty_cache")):
            try:
                getattr(owner, action)()
            except Exception as exc:
                logging.warning("[FBnodes] Free Memory could not run %s (%s)", action, exc)
        return (value,)
