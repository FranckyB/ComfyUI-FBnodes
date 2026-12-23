"""Seed — the number on the node is the seed it outputs."""


class SeedPlus:
    """Integer seed. Random and New are applied in the browser before queue."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "seed": ("INT", {
                    "default": 0,
                    "min": 0,
                    "max": 1125899906842624,
                    "tooltip": "The seed this node outputs. With Random on, a new one is picked before each queue and shown here.",
                }),
                "randomize": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Pick a new seed before every queue. The number shown is the one that runs.",
                }),
            },
        }

    RETURN_TYPES = ("INT",)
    RETURN_NAMES = ("SEED",)
    FUNCTION = "main"
    CATEGORY = "FBnodes/Utility"
    DESCRIPTION = "Outputs a seed. Random picks a new number before each queue; the field shows the one that runs. New picks one now."

    def main(self, seed=0, randomize=True):
        # randomize is handled before the prompt is sent, so the value that
        # arrives here is already the seed that should run and be saved.
        return (int(seed),)
