"""Collect only settings upstream of the latent being saved."""

from collections import deque
import math


def recipe_preview(recipe):
    """Select display fields only. Never send the source graph or raw sidecar."""
    def text(value):
        return value if isinstance(value, str) else ""

    def entries(rows, slot=""):
        for row in rows if isinstance(rows, list) else ():
            if not isinstance(row, dict):
                continue
            path = text(row.get("path")) or text(row.get("name"))
            if not path:
                continue
            try:
                weight = float(row.get("model_strength", row.get("strength", 1)))
            except (TypeError, ValueError, OverflowError):
                weight = None
            yield {"path": path, "kind": slot or text(row.get("kind")),
                   "strength": weight if weight is not None and math.isfinite(weight) else None,
                   "active": row.get("active") is not False}

    recipe = recipe or {}
    models = recipe.get("models")
    models = models if isinstance(models, dict) else {}
    prompts, loras = [], []
    for slot in "abcd":
        block = models.get("model_" + slot)
        if not isinstance(block, dict):
            continue
        for key, label in (("positive_prompt", "Prompt"), ("negative_prompt", "Negative")):
            value = text(block.get(key))
            if value and not any(p["text"] == value and p["label"] == label for p in prompts):
                prompts.append({"label": label, "slot": slot.upper(), "text": value})
        loras.extend(entries(block.get("loras"), slot.upper()))
    primary = models.get("model_a")
    mode = text(primary.get("h3_conditioning")) if isinstance(primary, dict) else ""
    links = recipe.get("h3_continuity")
    continuity = {}
    if isinstance(links, dict):
        for role in ("keystone", "before", "after"):
            if text(links.get(role)):
                continuity[role] = links[role]
        for edge in ("head", "tail"):
            if type(links.get(edge)) is int and links[edge] > 0:
                continuity[edge] = links[edge]
                field = edge + "_redraw"
                if links.get(field) in ("First 17", "Last 17"):
                    continuity[field] = links[field]
    return {"continuity": continuity, "prompts": prompts, "loras": loras, "refmods": list(entries(recipe.get("refmods"))),
            "conditioning": mode, "model": text(primary.get("model")) if isinstance(primary, dict) else ""}


def generation_settings(prompt, unique_id):
    """Follow the nearest sampler and its controls, ignoring other workflow branches."""
    graph = prompt or {}

    def source(link):
        if isinstance(link, list) and len(link) == 2 and isinstance(link[1], int):
            return graph.get(str(link[0]), {})
        return {}

    def scalar(value):
        node = source(value)
        if node.get("class_type") in ("SeedPlus", "PrimitiveInt", "PrimitiveFloat", "PrimitiveString"):
            inputs = node.get("inputs", {})
            value = inputs.get("seed", inputs.get("value"))
        return value if type(value) in (int, float, str) else None

    def boolean(value):
        seen = set()
        while isinstance(value, list):
            node = source(value)
            if not node or id(node) in seen:
                return None
            seen.add(id(node))
            inputs = node.get("inputs", {})
            if node.get("class_type") == "PrimitiveBoolean":
                value = inputs.get("value")
            elif node.get("class_type") == "SwitchAnyBool" and value[1] == 1:
                value = inputs.get("condition")
            else:
                return None
        return value if isinstance(value, bool) else None

    root = graph.get(str(unique_id), {}).get("inputs", {}).get("latent")
    queue = deque([root])
    visited = set()
    sampler = {}
    model = {}
    selected = False
    while queue:
        node = source(queue.popleft())
        if not node or id(node) in visited:
            continue
        visited.add(id(node))
        kind = node.get("class_type")
        inputs = node.get("inputs", {})
        if kind in ("SwitchAnyBool", "ComfySwitchNode"):
            # Only one branch contributes to the run. An unresolved runtime
            # condition is not evidence for either path.
            enabled = boolean(inputs.get("condition", inputs.get("switch")))
            if enabled is not None:
                queue.append(inputs.get("on_true" if enabled else "on_false"))
            continue
        if kind == "MiniMaxH3ContinuityPlus":
            queue.extend([inputs.get("positive"), inputs.get("latent")])
            continue
        if kind == "MiniMaxH3UpscalerPlus":
            # This node already attaches its effective settings to its output.
            continue
        if kind in ("MiniMaxH3ReferenceToVideo", "H3RefModsToVideo"):
            model["h3_conditioning"] = "ref2va"
            continue
        if kind == "MiniMaxH3ImageToVideo":
            keyed = any(inputs.get(key) is not None for key in ("first_frame", "last_frame"))
            model["h3_conditioning"] = "i2va" if keyed else "t2va"
            continue
        if kind in ("KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"):
            if selected:
                continue
            selected = True
            queue.clear()
        if selected:
            for field in ("steps", "cfg", "denoise", "seed", "noise_seed", "sampler_name", "scheduler"):
                value = scalar(inputs.get(field))
                if value is not None:
                    sampler.setdefault("seed" if field == "noise_seed" else field, value)
            for field in ("ckpt_name", "unet_name"):
                name = scalar(inputs.get(field))
                if isinstance(name, str) and name:
                    model.setdefault("model", name)
                    model.setdefault("loader_type", "checkpoint" if field == "ckpt_name" else "unet")
            keys = ("noise", "sampler", "sigmas", "guider", "model", "positive", "conditioning")
        else:
            keys = ("latent", "latent_image", "samples", "value", "input", "av_latent", "video_latent")
        queue.extend(inputs[key] for key in keys if key in inputs)
    if sampler:
        model["sampler"] = sampler
    return model


def enrich_recipe(recipe, settings, info):
    """Merge observed settings into a JSON-safe copy of the v2 recipe."""
    if not recipe and not settings:
        return None
    if not recipe:
        recipe = {"version": 2, "models": {}}
    models = recipe.get("models")
    if not isinstance(models, dict):
        return recipe
    block = models.setdefault("model_a", {})
    for key, value in settings.items():
        if key == "sampler":
            block["sampler"] = {**(block.get("sampler") or {}), **value}
        else:
            block[key] = value
    if info:
        block["resolution"] = {**(block.get("resolution") or {}), "width": info["width"],
                               "height": info["height"], "length": info["frame_count"]}
    return recipe
