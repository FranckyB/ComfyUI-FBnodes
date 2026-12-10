/**
 * Load Checkpoint+ / Load Diffusion Model+ / Load LoRA+ (FBnodes): a model
 * list narrowed by a text filter, on one fbui card.
 *
 * The model combo always holds real file paths, so the value is right
 * wherever it goes (a promoted subgraph input, the API prompt); only what is
 * shown is short: the file name without its extension, under its folder
 * (getOptionLabel for ComfyUI's own combos, <optgroup>s on the card).
 *
 * The card stays put inside a subgraph too. A promoted input carries the source
 * widget's visibility with it, which would leave one of our hidden widgets showing
 * nothing on the subgraph node, so the exposed copy is un-hidden as it is handed
 * over - and it then lists the same filtered paths the card is showing.
 */

import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { chainCallback } from "./fbui/dom.js";
import { findWidget, hideInputsInDef } from "./fbui/widgets.js";

const MODEL_WIDGETS = { LoadCheckpointPlus: "ckpt_name", LoadDiffusionModelPlus: "unet_name", LoadLoraPlus: "lora_name" };
const MODEL_LABELS = { ckpt_name: "Checkpoint", unet_name: "Model", lora_name: "LoRA" };
// The inputs these nodes hide behind the card, promotion aside.
const FINDABLE = new Set(["filter", "ckpt_name", "unet_name", "lora_name", "strength_model"]);
const EXTENSION = /\.(safetensors|ckpt|pt|bin|pth|gguf|sft)$/i;
// What earlier versions stored as the value: a display label.
const OLD_HEADER = /^----(.*)----$/;
const OLD_COUNT = /^(.*) \(\d+\)$/;

const parts = (path) => String(path).split(/[\\/]/);
const stem = (path) => parts(path).pop().replace(EXTENSION, "");

function compareModelPaths(left, right) {
    const a = parts(left);
    const b = parts(right);
    const fileA = a.pop();
    const fileB = b.pop();
    // Compare folders separately so a parent's files precede its subfolders.
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const order = a[i].localeCompare(b[i]);
        if (order) return order;
    }
    return a.length - b.length || fileA.localeCompare(fileB);
}

// The folder a path sits in, below the folders every model shares.
function folderOf(path, values) {
    const dirs = parts(path).slice(0, -1);
    let shared = 0;
    const others = values.map((value) => parts(value).slice(0, -1));
    while (shared < dirs.length && others.every((other) => other[shared] === dirs[shared])) shared++;
    return dirs.slice(shared).join(" / ");
}

const splitTerms = (raw) => String(raw || "").toLowerCase().replace(/\band\b/g, " ").split(/[\s,]+/).filter(Boolean);

function setupNode(node, name) {
    const filter = findWidget(node, "filter");
    const model = findWidget(node, name);
    const options = model.options;
    let all = [...(Array.isArray(options.values) ? options.values : [])];
    let shown = all;
    // This combo's exposed copy on a subgraph node, once there is one.
    let exposed = null;

    // A short name; the folder joins it where two files share one.
    options.getOptionLabel = (value) => {
        if (!value) return value;
        const short = stem(value);
        const twin = shown.some((other) => other !== value && stem(other) === short);
        const folder = twin ? folderOf(value, shown) : "";
        return folder ? `${short} (${folder})` : short;
    };

    // ComfyUI's refresh (R) hands the combo a new full list: keep it as the
    // list to filter.
    let internal = false;
    let values = shown;
    Object.defineProperty(options, "values", {
        get: () => values,
        set(next) {
            values = next;
            if (internal) return;
            all = [...(Array.isArray(next) ? next : [])];
            queueMicrotask(applyFilter);
        },
        enumerable: true,
        configurable: true,
    });

    function applyFilter() {
        const terms = splitTerms(filter.value);
        const matching = terms.length ? all.filter((path) => terms.every((term) => path.toLowerCase().includes(term))) : all;
        shown = [...(matching.length ? matching : all)].sort(compareModelPaths);
        internal = true;
        options.values = shown;
        internal = false;
        // A model the filter hides gives way to the first shown; a missing one
        // stays, so the run (or the remap tool) can name it.
        if (all.includes(model.value) && !shown.includes(model.value)) model.value = shown[0];
        node._fb?.card?.refresh?.();
        // A subgraph input exposed from this combo shows the same list.
        if (exposed) {
            const box = exposed.options;
            if (box) {
                box.values = shown;
                // Re-assigning the options is what re-derives its stored visibility.
                exposed.options = box;
            }
        }
        node.setDirtyCanvas?.(true, true);
    }

    // An older workflow saved the display label: find its file again.
    function adoptOldValue() {
        const value = model.value;
        if (typeof value !== "string" || !value || all.includes(value)) return;
        const header = OLD_HEADER.exec(value);
        const wanted = (OLD_COUNT.exec(value)?.[1] ?? value).toLowerCase();
        const found = header
            ? all.find((path) => folderOf(path, all).replace(/ \/ /g, " - ") === header[1])
            : all.find((path) => stem(path).toLowerCase() === wanted);
        if (found) model.value = found;
    }

    // A subgraph hands the input it exposes the source widget's visibility
    // (only the "already connected" suppression is reset), so one of our hidden
    // widgets promotes to an input that renders nothing on the subgraph node.
    // The card stays on the node; the exposed copy is told it is visible.
    function adoptExposed(detail) {
        const widget = detail?.widget;
        if (!widget || !FINDABLE.has(widget.name) || findWidget(node, widget.name) !== widget) return;
        const host = detail?.subgraphNode;
        if (!host) return;
        const interior = host.subgraph;
        const slot = host.inputs?.find((input) => {
            const exposedSlot = input._subgraphSlot;
            if (!exposedSlot) return false;
            return (exposedSlot.linkIds ?? []).some((id) => {
                const link = interior?.getLink?.(id);
                const resolved = link?.resolve?.(interior);
                return resolved?.inputNode === node && resolved?.input?.name === widget.name;
            });
        });
        const promoted = slot?._widget ?? host.widgets?.find((item) => item.name === slot?.name);
        const box = promoted?.options;
        if (!box) return;
        box.hidden = false;
        // Writing the options object back is what re-derives its stored visibility.
        promoted.options = box;
        if (widget === model) exposed = promoted;
    }

    chainCallback(filter, "callback", applyFilter);
    chainCallback(node, "onConfigure", () => {
        adoptOldValue();
        applyFilter();
    });
    // The subgraph announces every input it hands over; by then the node knows
    // its own graph, which is where that announcement is made.
    chainCallback(node, "onAdded", () => {
        const events = node.graph?.events;
        if (!events || node._fb.listening) return;
        node._fb.listening = true;
        events.addEventListener("widget-promoted", (event) => adoptExposed(event.detail));
    });

    node._fb = { listening: false };
    const rows = [
        { widget: "filter", label: "Filter", kind: "text", title: "Show only models whose path holds every word (e.g. sdxl anime)" },
        {
            widget: name, label: MODEL_LABELS[name], kind: "select",
            labels: (value) => options.getOptionLabel(value),
            groups: (value) => folderOf(value, shown) || null,
        },
    ];
    if (name === "lora_name") rows.push({ widget: "strength_model", label: "Strength" });
    node._fb.card = mountCard(node, { minWidth: 200, rows });
    applyFilter();
}

app.registerExtension({
    name: "FBnodes.LoadModelsPlus",
    beforeRegisterNodeDef(nodeType, nodeData) {
        const name = MODEL_WIDGETS[nodeData.name];
        if (!name) return;
        hideInputsInDef(nodeData, ["filter", name, "strength_model"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            setupNode(this, name);
        });
    },
});
