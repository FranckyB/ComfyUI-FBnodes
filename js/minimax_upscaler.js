/** MiniMax H3 Upscaler+ uses a single card. Filtering never changes a saved file path. */
import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { notifyChange } from "./fbui/comfy.js";
import { helpBadge, info, toggleSwitch } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub, scrubSteps } from "./fbui/scrub.js";
import { comboValues, findWidget, hideInputsInDef } from "./fbui/widgets.js";
import { modelMenu } from "./common/model_paths.js";
import { registerBatch, stitchQualitySetting } from "./common/h3_batch.js";

const OVERRIDES = [
    ["manager_data", "MANAGER_DATA"], ["references", "H3_REFMOD_REFERENCES"], ["prompt", "STRING"],
];
const linked = (node, name) => node.inputs?.some(input => input.name === name && input.link != null);
const manual = (values, node) => values.mode === "Manual" || linked(node, "mode");

function restorePreset(node, info) {
    // Positional workflows saved before Seed was a widget put Mode in its place.
    const seed = findWidget(node, "seed");
    if (!["Automatic", "Manual"].includes(seed?.value)) return;
    const saved = info?.widgets_values;
    if (!Array.isArray(saved)) return;
    const offset = node.widgets.indexOf(seed);
    const names = ["mode", "filter_h3", "turbo_lora", "turbo_strength", "filter_upsamplers"];
    names.forEach((name, i) => {
        const widget = findWidget(node, name);
        if (widget && saved[offset + i] != null) widget.value = saved[offset + i];
    });
    seed.value = 0;
    findWidget(node, "control_after_generate").value = "randomize";
}

function syncOverrides(node) {
    if (!node.inputs) return;
    const show = manual({ mode: findWidget(node, "mode")?.value }, node);
    // Comfy restores sockets saved during development even after their definitions are gone.
    for (let i = node.inputs.length - 1; i >= 0; i--) {
        if (["keystone", "before", "after", "saved_context"].includes(node.inputs[i].name)) node.removeInput(i);
    }
    // Older Automatic workflows omitted the video socket.
    if (!node.inputs.some(input => input.name === "video")) {
        node.addInput("video", "VIDEO", { shape: globalThis.LiteGraph?.HOLLOW_CIRCLE_SHAPE });
    }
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
    { pair: ["seed", "control_after_generate"], label: "Seed", group: "presets" },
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
    settings: [stitchQualitySetting],
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name === "MiniMaxH3BatchUpscalerPlus") return registerBatch(nodeType, nodeData, ROWS);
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
            chainCallback(this, "onConfigure", info => {
                restorePreset(this, info);
                schedule();
            });
            chainCallback(this, "onConnectionsChange", schedule);
            schedule();
            helpBadge(this, [
                "Connect a latent or a video. A latent takes priority in both modes. Video is encoded at 24 fps and keeps its original soundtrack and frame count.",
                "Automatic uses the saved recipe and conditioning. With video alone, it looks for a recipe in the matching latent, JSON or video metadata.",
                "Manual lets you override the prompt, manager data, references and conditioning. Automatic ignores these wires.",
                "Set the seed under Presets. Choose fixed to repeat a run or randomize for a new seed.",
                "Models and Upsamplers have separate file filters. Use Turbo LoRA for a base H3 model that needs acceleration. Active RefMods need H3RefModPicker.",
                "Recommended upscaler and refiner. Click a filename to copy it.",
                ["minimax_h3_latent_upscaler_3d_bf16.safetensors", ""],
                ["open_h3_regenerate_2k_r256pp_bf16.safetensors", ""],
            ]);
        });
    },
});
