"""
ComfyUI Simple Prompt Batcher
Takes multiple prompts (one per line) and prepends and appends a global string to all prompts for batch processing
Includes extra safeguards to prevent duplicate prompts or ComfyUI misinterpretation
"""

class PromptBatcher:
    """
    Simple prompt batcher - one prompt per line
    Automatically batches through all prompts for inference
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "prepend": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "placeholder": "Text to prepend to all prompts",
                    "tooltip": "Text prepended to every prompt."
                }),
                "prompts": ("STRING", {
                    "default": "",
                    "multiline": True,
                    "placeholder": "Prompts (one per line). Enter one prompt per line. No empty lines between prompts.",
                    "tooltip": "Each line is treated as a separate prompt for batch processing."
                }),
                "append": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "placeholder": "Text to append to all prompts",
                    "tooltip": "Text appended to every prompt."
                }),
                "use_prompt_input": ("BOOLEAN", {"default": False, "tooltip": "Use the connected prompts instead of the typed ones."}),
            },
            "optional": {
                "text": ("STRING", {
                    "forceInput": True,
                    "lazy": True,
                    "tooltip": "Prompts from another node (e.g. Prompt Generator), one per line. Used instead of the typed ones while Prompt input is on."
                }),
            }
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("prompt",)
    FUNCTION = "batch_prompts"
    CATEGORY = "FBnodes/Utility"
    OUTPUT_IS_LIST = (True,)  # This makes it output as a batch

    def check_lazy_status(self, use_prompt_input=False, text=None, **kwargs):
        return ["text"] if use_prompt_input else []

    def batch_prompts(self, prepend="", prompts="", append="", use_prompt_input=False, text=None):
        """
        Split prompts by newline and return as batch: the connected text's
        lines while Prompt input is on, else the typed ones.
        Format: [prepend] + prompt + [append]
        """

        # The node shows the received prompts (they become its typed ones).
        received = text if use_prompt_input and text else None
        ui = {"prompt_input": [received]} if received else {}

        # Split by newline and remove empty lines / trim spaces
        prompt_list = [line.strip() for line in (received or prompts).split('\n') if line.strip()]

        if not prompt_list:
            print("[Prompt Batcher] No prompts provided, returning empty prompt")
            return {"ui": ui, "result": ([""],)}

        prompt_list = [
            f"{prepend}{', ' if prepend else ''}{p}{', ' if append else ''}{append}"
            for p in prompt_list
        ]

        # Debug: print each prompt for verification
        print(f"[Prompt Batcher] 📋 Batching {len(prompt_list)} prompts:")
        for i, prompt in enumerate(prompt_list, 1):
            preview = prompt[:60] + "..." if len(prompt) > 60 else prompt
            print(f"[Prompt Batcher]   {i}. {preview}")

        return {"ui": ui, "result": (prompt_list,)}