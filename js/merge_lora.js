import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { mountCard } from "./fbui/card.js";
import { notifyChange, toast } from "./fbui/comfy.js";
import { button, ICONS } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub } from "./fbui/scrub.js";
import { ROW_HEIGHT } from "./fbui/theme.js";
import { findWidget, widgetLinked } from "./fbui/widgets.js";
import { MAX_MERGE_WEIGHT, MIN_MERGE_WEIGHT, mergeWeights, weightEdits } from "./common/lora_merge.js";
import { createFileBrowserModal } from "./file_browser.js";
import { basenameOf } from "./path_browser.js";

const NODE_NAME = "MergeLoraPlus";

const EMA_PRESETS = [
    { label: "Smooth", sigma_rel: 0.25, beta: 0.95, beta2: 0.98, title: "For early convergence and smoother merges" },
    { label: "Anti-overfit", sigma_rel: 0.15, beta: 0.8, beta2: 0.9, title: "For late checkpoints that may be overfitted" },
    { label: "Balanced", sigma_rel: 0.2, beta: 0.9, beta2: 0.95, title: "General starting point" },
];

function setupNode(node) {
    node.properties ??= {};
    let paths = [];
    let signature = "";
    const weights = el("div");
    Object.assign(weights.style, { width: "100%", height: "100%", overflow: "auto" });
    const destination = el("input", "fbui-text");
    destination.type = "text";
    destination.readOnly = true;
    destination.placeholder = "No save destination chosen";
    destination.setAttribute("aria-label", "Save destination");
    const writeWeight = (path, value) => {
        try {
            const edits = weightEdits(findWidget(node, "weights_state").value);
            card.setWidget("weights_state", JSON.stringify({ ...edits, [path]: value }), { settle: false });
        } catch (error) {
            toast(error.message, { severity: "error" });
        }
    };
    const syncWeights = (values) => {
        const next = JSON.stringify([paths, values.weights_state]);
        if (next === signature) return;
        signature = next;
        let entries;
        try {
            entries = mergeWeights(paths, values.weights_state);
        } catch (error) {
            toast(error.message, { severity: "error" });
            return;
        }
        // Existing controls keep pointer capture while a scrub is active.
        if (weights.children.length === entries.length && entries.every((entry, i) => weights.children[i]._path === entry.path && weights.children[i]._scrub)) {
            entries.forEach((entry, i) => weights.children[i]._scrub.set(entry.weight));
        } else {
            weights.replaceChildren();
            for (const entry of entries) {
                const row = el("div", "fbui-row");
                row._path = entry.path;
                const label = el("span", "fbui-label", basenameOf(entry.path));
                label.title = entry.path;
                const control = el("div", "fbui-control");
                const scrub = makeScrub({
                    value: entry.weight, min: MIN_MERGE_WEIGHT, max: MAX_MERGE_WEIGHT, step: 0.01, fineStep: 0.001, decimals: 4,
                    onChange: (value) => writeWeight(entry.path, value), onSettle: notifyChange,
                });
                row._scrub = scrub;
                control.append(scrub.root);
                row.append(label, control);
                weights.append(row);
            }
        }
    };
    const browse = button("Save location...", {
        icon: ICONS.folder, grow: true,
        title: "Choose a destination; writing happens on execution only when Save is on",
        onClick: async () => {
            try {
                let directory = findWidget(node, "save_directory").value;
                if (!directory) {
                    const response = await api.fetchApi("/fbnodes/lora-browser/root");
                    const data = await response.json();
                    if (!response.ok || !data.ok || !data.root) throw new Error(data.error || "Could not find ComfyUI's LoRA folder");
                    directory = data.root;
                }
                createFileBrowserModal("", () => {}, "input", {
                    initialPath: directory, navKind: "lora", custom: null,
                    allowedTypes: ["other"], filterTypeOptions: ["all", "other"], defaultFilter: "other",
                    canDelete: false,
                    saveDestination: {
                        filename: findWidget(node, "save_filename").value,
                        extension: ".safetensors",
                        onSelect: (_path, meta) => {
                            card.setWidget("save_directory", meta.dir, { settle: false });
                            card.setWidget("save_filename", meta.filename);
                        },
                    },
                });
            } catch (error) {
                toast(`Could not choose a save destination: ${error.message}`, { severity: "error" });
            }
        },
    });
    const actions = el("div", "fbui-control");
    actions.append(browse);
    const presets = el("div", "fbui-control");
    const selectedPresets = (raw) => {
        const selected = JSON.parse(raw);
        if (!Array.isArray(selected) || selected.some((name) => !EMA_PRESETS.some((preset) => preset.label === name)) ||
            new Set(selected).size !== selected.length) throw new Error("Invalid EMA preset selection");
        return selected;
    };
    const activePreset = (values) => {
        const selected = selectedPresets(values.ema_presets);
        return EMA_PRESETS.find((preset) => preset.label === selected.at(-1));
    };
    for (const preset of EMA_PRESETS) {
        presets.append(button(preset.label, {
            grow: true, title: preset.title,
            onClick: () => {
                if (widgetLinked(node, "ema") || widgetLinked(node, "ema_mode") || widgetLinked(node, "ema_presets")) {
                    toast("Disconnect the linked EMA toggle, mode, and presets before changing presets.", { severity: "error" });
                    return;
                }
                const mode = findWidget(node, "ema_mode").value;
                const names = mode === "sigma_rel" ? ["sigma_rel"] : mode === "beta" ? ["beta"] : mode === "beta2" ? ["beta", "beta2"] : [];
                if (!names.length) {
                    toast(`Unknown EMA mode: ${mode}`, { severity: "error" });
                    return;
                }
                if (names.some((name) => widgetLinked(node, name))) {
                    toast("Disconnect the linked EMA sliders before applying a preset.", { severity: "error" });
                    return;
                }
                try {
                    const selected = selectedPresets(findWidget(node, "ema_presets").value);
                    const next = selected.includes(preset.label) ? selected.filter((name) => name !== preset.label) : [...selected, preset.label];
                    const displayPreset = EMA_PRESETS.find((item) => item.label === (next.at(-1) ?? selected.at(-1)));
                    for (const name of names) card.setWidget(name, displayPreset[name], { settle: false });
                    card.setWidget("ema_presets", JSON.stringify(next), { settle: false });
                    notifyChange();
                } catch (error) {
                    toast(error.message, { severity: "error" });
                }
            },
        }));
    }
    const presetSync = (values) => {
        let selected;
        try {
            selected = selectedPresets(values.ema_presets);
        } catch (error) {
            toast(error.message, { severity: "error" });
            selected = [];
        }
        Array.from(presets.children).forEach((element, index) => {
            const on = selected.includes(EMA_PRESETS[index].label);
            element.classList.toggle("primary", on);
            element.setAttribute("aria-pressed", String(on));
        });
    };
    const emaSlider = (name, max) => ({
        widget: name, label: name, widgets: [name],
        control: () => {
            const scrub = makeScrub({
                value: Number(findWidget(node, name).value), min: name === "sigma_rel" ? 0.0001 : 0, max,
                step: 0.05, fineStep: 0.001, decimals: 4,
                onChange: (value) => card.setWidget(name, value, { settle: false }), onSettle: notifyChange,
            });
            return { element: scrub.root, sync: (values) => {
                let preset;
                try {
                    preset = activePreset(values);
                } catch (error) {
                    scrub.root.inert = true;
                    scrub.root.style.opacity = "0.5";
                    scrub.root.setAttribute("aria-disabled", "true");
                    toast(error.message, { severity: "error" });
                    return;
                }
                const locked = Boolean(preset);
                scrub.root.inert = locked;
                scrub.root.style.opacity = locked ? "0.5" : "";
                scrub.root.setAttribute("aria-disabled", String(locked));
                scrub.set(locked ? preset[name] : Number(values[name]));
            } };
        },
    });
    const card = mountCard(node, {
        minWidth: 340,
        rows: [
            { widget: "ema", label: "EMA merge", info: [
                "On: merge training checkpoints using EMA.",
                "Order affects the result: files are sorted by",
                "modification date, oldest first, not list order.",
                "Check dates: copying files can change them.",
                "Off: merge LoRAs using individual weights.",
            ] },
            { widget: "ema_mode", label: "EMA mode", kind: "segment",
                labels: { sigma_rel: "sigma", beta: "beta", beta2: "interp." },
                titles: { sigma_rel: "sigma_rel: power-function EMA", beta: "Constant beta", beta2: "Interpolated beta to beta2" },
                when: (values) => values.ema },
            { ...emaSlider("sigma_rel", 0.288675), when: (values) => values.ema && values.ema_mode === "sigma_rel" },
            { ...emaSlider("beta", 1), when: (values) => values.ema && values.ema_mode !== "sigma_rel" },
            { ...emaSlider("beta2", 1), when: (values) => values.ema && values.ema_mode === "beta2" },
            { section: "Presets", when: (values) => values.ema },
            { panel: () => ({ element: presets, sync: presetSync }), widgets: ["ema_presets"], height: ROW_HEIGHT, when: (values) => values.ema },
            { section: "LoRA weights", when: (values) => !values.ema },
            { panel: () => ({ element: weights, sync: syncWeights }), widgets: ["loras", "weights_state"],
                height: () => Math.max(ROW_HEIGHT, Math.min(360, paths.length * ROW_HEIGHT)),
                when: (values) => !values.ema },
            { widget: "save", label: "Save", info: ["Off: merge in memory only.", "On: save on execution, even without an output connected."] },
            { widget: "save_precision", label: "Save precision", labels: { float32: "fp32" } },
            { widget: "allow_overwrite", label: "Allow overwrite" },
            { panel: () => ({ element: destination, sync: (values) => {
                const path = values.save_directory ? `${values.save_directory}/${values.save_filename}` : "";
                destination.value = path;
                destination.title = path || destination.placeholder;
            } }), height: ROW_HEIGHT, widgets: ["save_directory", "save_filename"] },
            { panel: () => ({ element: actions }), height: ROW_HEIGHT },
        ],
    });
    chainCallback(node, "onConfigure", () => {
        paths = Array.isArray(node.properties.fb_merge_loras) ? node.properties.fb_merge_loras.filter((path) => typeof path === "string") : [];
        signature = "";
        card.refresh();
    });
    chainCallback(node, "onExecuted", (message) => {
        if (!Array.isArray(message?.merge_loras)) return;
        paths = message.merge_loras;
        node.properties.fb_merge_loras = [...paths];
        card.refresh();
    });
}

app.registerExtension({
    name: "FBnodes.MergeLoraPlus",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        chainCallback(nodeType.prototype, "onNodeCreated", function () { setupNode(this); });
    },
});
