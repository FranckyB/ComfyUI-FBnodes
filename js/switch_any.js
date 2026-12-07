/**
 * SwitchAny Extension for ComfyUI
 * - Parses the "names" widget (comma/semicolon separated) to populate the "select" dropdown
 * - Keeps one connection per Inputs value, adding and removing the sockets
 * - Strips non-selected inputs from the execution payload so upstream nodes are never evaluated
 */

import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { hideInputsInDef } from "./fbui/widgets.js";

const MAX_INPUTS = 10;

/**
 * Parse a names string the same way Python does.
 */
function parseNames(namesStr, count) {
    const parts = namesStr.split(/[;,]/).map(s => s.trim()).filter(Boolean);
    const result = [];
    for (let i = 0; i < count; i++) {
        result.push(i < parts.length ? parts[i] : `Input ${i + 1}`);
    }
    return result;
}

function switchInputNumber(slot) {
    const match = /^input_(\d+)$/.exec(slot?.name ?? "");
    return match ? Number(match[1]) : 0;
}

// The node is defined with 10 sockets. The canvas draws every one of them,
// so the count has to add and remove sockets. Removing from the end leaves
// the links on the sockets that stay.
function syncSwitchInputs(node, count, names) {
    if (!node.inputs) return;
    const drop = [];
    for (let i = 0; i < node.inputs.length; i++) {
        if (switchInputNumber(node.inputs[i]) > count) drop.push(i);
    }
    for (let i = drop.length - 1; i >= 0; i--) node.removeInput(drop[i]);

    const shape = node.inputs.find((slot) => switchInputNumber(slot))?.shape;
    let changed = drop.length > 0;
    for (let n = 1; n <= count; n++) {
        let slot = node.inputs.find((input) => input.name === `input_${n}`);
        if (!slot) {
            slot = node.addInput(`input_${n}`, "*", shape == null ? undefined : { shape });
            changed = true;
        }
        if (slot) slot.label = names[n - 1];
    }
    if (!changed || !node.computeSize || !node.setSize) return;
    const width = Math.max(node.size?.[0] ?? 0, 260);
    const height = node.computeSize([width, 0])[1];
    if (height) node.setSize([width, height]);
}

app.registerExtension({
    name: "FBnodes.SwitchAny",

    setup() {
        // Strip non-selected inputs from execution payload so ComfyUI never
        // validates or executes upstream nodes that aren't the active selection.
        const originalGraphToPrompt = app.graphToPrompt;
        app.graphToPrompt = async function (...args) {
            const result = await originalGraphToPrompt.apply(this, args);
            if (result?.output) {
                for (const nodeData of Object.values(result.output)) {
                    if (nodeData.class_type !== "SwitchAny") continue;

                    const selected = nodeData.inputs.select;
                    const numInputs = nodeData.inputs.num_inputs ?? 2;
                    const namesStr = nodeData.inputs.names ?? "";
                    const names = parseNames(namesStr, numInputs);

                    let selectedIndex = -1;
                    for (let i = 0; i < names.length; i++) {
                        if (names[i] === selected) {
                            selectedIndex = i + 1;
                            break;
                        }
                    }
                    // Remove every input_* except the selected one
                    for (let i = 1; i <= MAX_INPUTS; i++) {
                        if (i !== selectedIndex) {
                            delete nodeData.inputs[`input_${i}`];
                        }
                    }
                }
            }
            return result;
        };
    },

    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name !== "SwitchAny") return;
        hideInputsInDef(nodeData, ["select", "num_inputs", "names"]);

        // Names fill the Use list, and Inputs decides how many sockets are on the node.
        function refreshSwitchAny(node) {
            const selectWidget = node.widgets?.find(w => w.name === "select");
            const numWidget = node.widgets?.find(w => w.name === "num_inputs");
            const namesWidget = node.widgets?.find(w => w.name === "names");
            if (!numWidget || !namesWidget) return;

            const count = Math.max(1, Math.min(MAX_INPUTS, numWidget.value ?? 2));
            const names = parseNames(namesWidget.value || "", count);

            // Populate the dropdown choices, preserving the current selection.
            // Skip entirely if `select` was converted to an input socket.
            if (selectWidget && selectWidget.options) {
                const prev = selectWidget.value;
                selectWidget.options.values = names;
                if (!names.includes(prev)) {
                    selectWidget.value = names[0];
                }
            }

            syncSwitchInputs(node, count, names);

            node._switchCard?.refresh();
            node.setDirtyCanvas(true, true);
        }

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = onNodeCreated?.apply(this, arguments);
            const node = this;

            node._refreshSwitchAny = () => refreshSwitchAny(node);
            node._switchCard = mountCard(node, {
                minWidth: 260,
                rows: [
                    { widget: "select", label: "Use", kind: "select" },
                    { widget: "num_inputs", label: "Inputs" },
                    { widget: "names", label: "Names", kind: "text", title: "Names for the inputs, separated by commas or semicolons (e.g. WAN; FLUX; SDXL)" },
                ],
            });

            const numWidget = node.widgets.find(w => w.name === "num_inputs");
            const namesWidget = node.widgets.find(w => w.name === "names");

            // Hook callbacks (fire on user edits).
            const origNum = numWidget?.callback;
            if (numWidget) {
                numWidget.callback = function (value) {
                    if (origNum) origNum.apply(this, arguments);
                    refreshSwitchAny(node);
                };
            }
            const origNames = namesWidget?.callback;
            if (namesWidget) {
                namesWidget.callback = function (value) {
                    if (origNames) origNames.apply(this, arguments);
                    refreshSwitchAny(node);
                };
            }

            // Only refresh live when NOT restoring from a workflow - onConfigure
            // handles restoration synchronously.
            if (!node._configuredFromWorkflow) {
                refreshSwitchAny(node);
            }

            return result;
        };

        // Refresh names every time the node is executed.
        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (data) {
            const result = onExecuted?.apply(this, arguments);
            if (this._refreshSwitchAny) this._refreshSwitchAny();
            return result;
        };

        // Restore state on workflow load / page reload / tab switch. Synchronous -
        // no setTimeout - so labels are re-applied before the node renders (this is
        // what fixes subgraphs, where slots are rebuilt from the Python definition).
        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            this._configuredFromWorkflow = true;
            const result = onConfigure?.apply(this, arguments);

            // Re-apply labels/visibility synchronously from the saved widget values.
            refreshSwitchAny(this);

            // Restore the saved select value if it's still a widget.
            const selectWidget = this.widgets?.find(w => w.name === "select");
            if (selectWidget && info.widgets_values) {
                const idx = this.widgets.indexOf(selectWidget);
                const saved = info.widgets_values[idx];
                if (saved && selectWidget.options?.values?.includes(saved)) {
                    selectWidget.value = saved;
                }
            }

            this.setDirtyCanvas(true, true);
            return result;
        };
    }
});
