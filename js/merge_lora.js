import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { mountCard } from "./fbui/card.js";
import { notifyChange, toast } from "./fbui/comfy.js";
import { button, ICONS } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub } from "./fbui/scrub.js";
import { ROW_HEIGHT } from "./fbui/theme.js";
import { findWidget } from "./fbui/widgets.js";
import { mergeWeights, weightEdits } from "./common/lora_merge.js";
import { createFileBrowserModal } from "./file_browser.js";
import { basenameOf } from "./path_browser.js";

const NODE_NAME = "MergeLoraPlus";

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
    const status = el("div", "fbui-label", "Run to discover LoRAs and merge equal shares.");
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
            status.textContent = error.message;
            toast(error.message, { severity: "error" });
            return;
        }
        // Existing controls keep pointer capture while a scrub is active.
        if (weights.children.length === entries.length && entries.every((entry, i) => weights.children[i]._path === entry.path)) {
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
                    value: entry.weight, min: -1, max: 1, step: 0.01, fineStep: 0.001, decimals: 4,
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
    const card = mountCard(node, {
        minWidth: 340,
        rows: [
            { section: "LoRA weights" },
            { panel: () => ({ element: weights, sync: syncWeights }), widgets: ["loras", "weights_state"],
                height: () => Math.max(ROW_HEIGHT, Math.min(360, paths.length * ROW_HEIGHT)) },
            { panel: () => ({ element: status }), height: ROW_HEIGHT },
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
        status.textContent = "Run to merge with these weights.";
        card.refresh();
    });
    chainCallback(node, "onExecuted", (message) => {
        if (!Array.isArray(message?.merge_loras)) return;
        paths = message.merge_loras;
        node.properties.fb_merge_loras = [...paths];
        status.textContent = message.saved_path?.[0] ? "Merged and saved." : "Merged in memory; no file written.";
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
