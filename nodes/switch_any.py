"""
ComfyUI Switch Any - A universal switch node with named inputs.
Selects one of up to 10 inputs to pass through. Non-selected inputs are
stripped from the execution graph so they are never evaluated by ComfyUI.
"""

import re


def _coerce_bool(value):
    """Normalize booleans from UI/runtime values (bool/int/str)."""
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    if isinstance(value, (list, tuple, set, dict)):
        return len(value) > 0

    numel = getattr(value, "numel", None)
    if callable(numel):
        try:
            return int(numel()) > 0
        except Exception:
            return True

    size = getattr(value, "size", None)
    if callable(size):
        try:
            sized = size()
            if isinstance(sized, tuple):
                total = 1
                for dim in sized:
                    total *= int(dim)
                return total > 0
        except Exception:
            return True

    shape = getattr(value, "shape", None)
    if shape is not None:
        try:
            total = 1
            for dim in shape:
                total *= int(dim)
            return total > 0
        except Exception:
            return True

    return bool(value)


def parse_names(names_str, count):
    """Split a names string by comma or semicolon into a list of *count* names."""
    parts = re.split(r"[;,]", names_str)
    parts = [p.strip() for p in parts if p.strip()]
    # Pad with defaults if the user provided fewer names than count
    result = []
    for i in range(count):
        if i < len(parts):
            result.append(parts[i])
        else:
            result.append(f"Input {i + 1}")
    return result


class SwitchAny:
    """Universal switch node that passes through one of up to 10 named inputs."""

    @classmethod
    def INPUT_TYPES(cls):
        default_names = [f"Input {i + 1}" for i in range(10)]
        return {
            "required": {
                "select": (default_names, {"default": default_names[0]}),
                "num_inputs": ("INT", {
                    "default": 2, "min": 1, "max": 10, "step": 1,
                    "tooltip": "Number of active inputs (1-10)"
                }),
                "names": ("STRING", {
                    "default": "",
                    "placeholder": "WAN; FLUX; SDXL  (comma or semicolon separated)",
                    "tooltip": "Custom names for each input, separated by comma or semicolon"
                }),
            },
            "optional": {
                **{
                    f"input_{i + 1}": ("*", {"lazy": True})
                    for i in range(10)
                },
            },
        }

    CATEGORY = "FBnodes/Utility"
    DESCRIPTION = "A Universal switch with up to 10 named inputs. With True Lazy Evaluation, only the selected input is evaluated. Other inputs are completely ignored by ComfyUI, allowing you to switch between different branches of your workflow without any performance cost from the inactive branches."
    RETURN_TYPES = ("*", "INT")
    RETURN_NAMES = ("output", "index")
    FUNCTION = "switch"
    OUTPUT_NODE = True

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def check_lazy_status(self, select, num_inputs=2, names="", **kwargs):
        """Only request the single selected input — everything else stays dormant."""
        name_list = parse_names(names, num_inputs)
        for i, name in enumerate(name_list):
            if name == select:
                key = f"input_{i + 1}"
                # Only request if actually connected
                if key not in kwargs:
                    return []
                return [key]
        # Fallback: first input
        if "input_1" not in kwargs:
            return []
        return ["input_1"]

    def switch(self, select, num_inputs=2, names="", **kwargs):
        name_list = parse_names(names, num_inputs)
        for i, name in enumerate(name_list):
            if name == select:
                value = kwargs.get(f"input_{i + 1}")
                return (value, i + 1)
        return (None, 1)


# Distinguishes "this socket was not passed" from a connected value that is None.
_UNSET = object()


class SwitchAnyBool:
    """Boolean switch node — passes through the on_true or on_false input based on a toggle.

    Either input may be left unconnected. The selected side then returns None.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "condition": ("BOOLEAN", {"default": True}),
            },
            "optional": {
                "on_true": ("*", {"lazy": True}),
                "on_false": ("*", {"lazy": True}),
            },
        }

    CATEGORY = "FBnodes/Utility"
    DESCRIPTION = "Boolean switch with true/false inputs. Only the active branch is evaluated. A disconnected branch returns None."
    RETURN_TYPES = ("*", "BOOLEAN")
    RETURN_NAMES = ("output", "bool")
    FUNCTION = "switch"
    OUTPUT_NODE = True

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def check_lazy_status(self, condition, on_true=_UNSET, on_false=_UNSET, **kwargs):
        condition = _coerce_bool(condition)
        chosen = "on_true" if condition else "on_false"
        value = on_true if condition else on_false
        # Unconnected: do not ask Comfy to evaluate a socket that has no link.
        if value is _UNSET:
            return []
        # Connected, but the lazy link has not been evaluated yet.
        if value is None:
            return [chosen]
        return []

    def switch(self, condition, on_true=None, on_false=None, **kwargs):
        condition = _coerce_bool(condition)
        # Explicitly force the inactive branch to None.
        on_true = on_true if condition else None
        on_false = on_false if not condition else None
        value = on_true if condition else on_false
        return (value, condition)


class IfAny:
    """Return a boolean based on whether an optional any-type input is truthy."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "optional": {
                "value": ("*", {
                    "forceInput": True,
                    "tooltip": "Any optional input. Returns true for truthy values and false for empty, None, 0, or disconnected input."
                }),
            },
        }

    CATEGORY = "FBnodes/Utility"
    DESCRIPTION = "Return a boolean based on whether an any-type input is present/truthy. Useful for checking whether an image, latent, text, or other value is connected."
    RETURN_TYPES = ("BOOLEAN",)
    RETURN_NAMES = ("bool",)
    FUNCTION = "check"
    OUTPUT_NODE = False

    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True

    def check(self, value=None):
        return (_coerce_bool(value),)
