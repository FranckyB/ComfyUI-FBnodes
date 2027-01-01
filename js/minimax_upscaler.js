/** MiniMax H3 Upscaler+ uses a single card. Filtering never changes a saved file path. */
import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { notifyChange } from "./fbui/comfy.js";
import { helpBadge, info, toggleSwitch } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub, scrubSteps } from "./fbui/scrub.js";
import { comboValues, findWidget, hideInputsInDef } from "./fbui/widgets.js";
import { modelMenu } from "./common/model_paths.js";

const OVERRIDES = [
    ["video", "VIDEO"],
    ["manager_data", "MANAGER_DATA"], ["references", "H3_REFMOD_REFERENCES"], ["prompt", "STRING"],
];
const linked = (node, name) => node.inputs?.some(input => input.name === name && input.link != null);
const manual = (values, node) => values.mode === "Manual" || linked(node, "mode");

function syncOverrides(node) {
    if (!node.inputs) return;
    const show = manual({ mode: findWidget(node, "mode")?.value }, node);
    // These are optional, socket-only inputs. Never remove a wire or a widget.
    for (const [name, type] of OVERRIDES) {
        const index = node.inputs.findIndex(input => input.name === name);
        if (show && index < 0) node.addInput(name, type, { shape: globalThis.LiteGraph?.HOLLOW_CIRCLE_SHAPE });
        if (!show && index >= 0 && node.inputs[index].link == null && !node.inputs[index].widget) node.removeInput(index);
    }
    // The schema appends video to preserve saved input names. Keep its visible
    // socket below latent, including when a video wire survives a mode change.
    const video = node.inputs.findIndex(input => input.name === "video");
    const afterLatent = node.inputs.findIndex(input => input.name === "latent") + 1;
    if (video > afterLatent && afterLatent > 0) {
        // LiteGraph looks up wires by index. Capture them before moving the
        // sockets, then shift from the end so the new slot is available.
        const moving = node.inputs.slice(afterLatent, video + 1);
        const links = moving.map((input, i) => input.link == null ? null : node.getInputLink(afterLatent + i));
        node.inputs.splice(afterLatent, moving.length, moving.at(-1), ...moving.slice(0, -1));
        for (let i = moving.length - 2; i >= 0; i--) {
            if (links[i]) links[i].target_slot = afterLatent + i + 1;
        }
        if (links.at(-1)) links.at(-1).target_slot = afterLatent;
        for (let i = afterLatent; i <= video; i++) {
            if (node.inputs[i].slot_index != null) node.inputs[i].slot_index = i;
        }
        node.graph?.setDirtyCanvas?.(true, true);
    }
}

function modeTarget(node, card) {
    const element = el("div", "fbui-field");
    const mode = toggleSwitch({
        words: ["Manual", "Automatic"],
        title: "Automatic uses the saved recipe. Switch off for manual overrides.",
        onPick: automatic => card.setWidget("mode", automatic ? "Automatic" : "Manual"),
    });
    mode.root.style.minWidth = "100px";
    const label = el("span", "fbui-label has-info", "Target");
    label.append(info(["Keeps the source aspect ratio and frame count. Width and height round to multiples of 32."]));
    const widget = findWidget(node, "megapixels");
    const target = makeScrub({
        value: widget.value, min: widget.options.min, max: widget.options.max,
        ...scrubSteps(widget.options), unit: "MP", title: "Target megapixels",
        onChange: value => card.setWidget("megapixels", value, { settle: false }),
        onSettle: notifyChange,
    });
    const field = el("div", "fbui-field");
    field.append(target.root);
    element.append(mode.root, label, field);
    return { element, sync(values) {
        mode.set(values.mode === "Automatic");
        mode.root.disabled = linked(node, "mode");
        field.classList.toggle("linked", linked(node, "megapixels"));
        target.set(values.megapixels);
    } };
}

const FILTERS = { models: "filter_h3", upsamplers: "filter_upsamplers" };

function filterRow(group) {
    return { widget: FILTERS[group], group, label: "File Filter", offText: "All files", onText: "MiniMax / H3",
        title: "Filter files in this section by folder or filename." };
}

function menuFiles(paths, narrow, current) {
    return paths.filter(path => path !== "None" && path !== "(select a file)" &&
        (!narrow || path === current || /minimax|h3/i.test(path)));
}

function fileRow(name, label, group) {
    return { widgets: [name], label, group, control(node, card) {
        const widget = findWidget(node, name);
        const select = el("select", "fbui-select");
        let previous, filtered, selected;
        function sync() {
            const paths = comboValues(widget);
            const narrow = findWidget(node, FILTERS[group])?.value !== false;
            const current = widget.value;
            if (paths === previous && narrow === filtered && selected === current) return;
            previous = paths;
            filtered = narrow;
            selected = current;
            const pinned = paths.filter(path => path === "None" || path === "(select a file)");
            const files = menuFiles(paths, narrow, current);
            // Keep a custom selection visible even if it lives outside the filtered folders.
            if (current && !pinned.includes(current) && !files.includes(current)) files.push(current);
            const list = document.createDocumentFragment();
            for (const value of pinned) list.append(new Option(value, value));
            let heading;
            for (const item of modelMenu(files)) {
                if (item.folder && heading?.label !== item.folder) {
                    heading = el("optgroup");
                    heading.label = item.folder;
                    list.append(heading);
                }
                const option = new Option(item.label, item.value);
                option.title = item.value;
                (item.folder ? heading : list).append(option);
            }
            select.replaceChildren(list);
            select.value = current;
            select.title = current;
        }
        select.addEventListener("pointerdown", sync);
        select.addEventListener("change", () => card.setWidget(name, select.value));
        return { element: select, sync };
    } };
}

const ROWS = [
    { widgets: ["mode", "megapixels"], label: "Mode", control: modeTarget },
    { widget: "conditioning", label: "Conditioning", kind: "segment", when: manual },
    { group: "presets", label: "Presets" },
    { widget: "steps", label: "Steps", group: "presets" },
    { widget: "denoise", label: "Denoise", group: "presets" },
    { widget: "sampler_name", label: "Sampler", kind: "select", group: "presets" },
    { widget: "scheduler", label: "Scheduler", kind: "select", group: "presets" },
    { pair: ["shift_video", "shift_audio"], label: "Shift", prefixes: ["Video", "Audio"], group: "presets" },
    { group: "models", label: "Models" },
    filterRow("models"),
    fileRow("model", "Model", "models"),
    fileRow("clip", "CLIP", "models"),
    fileRow("video_vae", "Video VAE", "models"),
    fileRow("audio_vae", "Audio VAE", "models"),
    fileRow("turbo_lora", "Turbo LoRA", "models"),
    { widget: "turbo_strength", label: "Strength", group: "models",
        when: (values, node) => values.turbo_lora !== "None" || linked(node, "turbo_lora") },
    { group: "upsamplers", label: "Upsamplers" },
    filterRow("upsamplers"),
    fileRow("upscaler", "Upscaler", "upsamplers"),
    fileRow("refiner", "Refiner LoRA", "upsamplers"),
    { widget: "refiner_strength", label: "Strength", group: "upsamplers",
        when: (values, node) => values.refiner !== "None" || linked(node, "refiner") },
];

app.registerExtension({
    name: "FBnodes.MiniMaxH3UpscalerPlus",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "MiniMaxH3UpscalerPlus") return;
        hideInputsInDef(nodeData, ROWS.flatMap(row => row.pair ?? row.widgets ?? (row.widget ? [row.widget] : [])));
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            this.properties ??= {};
            this.properties.fbui_open_presets ??= true;
            const card = mountCard(this, { minWidth: 430, rows: ROWS });
            let scheduled = false;
            const schedule = () => {
                if (scheduled) return;
                scheduled = true;
                queueMicrotask(() => {
                    scheduled = false;
                    syncOverrides(this);
                    card.refresh();
                });
            };
            chainCallback(findWidget(this, "mode"), "callback", schedule);
            chainCallback(this, "onConfigure", schedule);
            chainCallback(this, "onConnectionsChange", schedule);
            schedule();
            helpBadge(this, [
                "Automatic uses the latent's recipe, references and saved conditioning. Existing manual wires stay connected but are ignored.",
                "For older files with just one or two images, Automatic treats them as keyframes. Choose Manual to use them as references instead.",
                "Manual accepts a video when no latent is supplied. Frames are treated as 24 fps. The video keeps its audio and frame count. The latent may have extra frames for H3.",
                "A latent takes priority over video. With video alone, the node looks for a saved recipe. Connect manager_data to override it.",
                "Leave seed disconnected for a new random seed each run.",
                "Models and Upsamplers have separate file filters. Use Turbo LoRA for a base H3 model that needs acceleration. Active RefMods need H3RefModPicker.",
                "Recommended upscaler and refiner. Click a filename to copy it.",
                ["minimax_h3_latent_upscaler_3d_bf16.safetensors", ""],
                ["open_h3_regenerate_2k_r256pp_bf16.safetensors", ""],
            ]);
        });
    },
});
