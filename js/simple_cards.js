/**
 * Card faces for the FBnodes nodes whose face is only their own settings
 * (no other frontend). Each lists its rows; the stock widgets stay hidden
 * and hold the values.
 */

import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { createFileBrowserModal } from "./file_browser.js";
import { button, helpBadge, ICONS } from "./fbui/controls.js";
import { chainCallback, el, keepKeyInField } from "./fbui/dom.js";
import { findWidget, hideInputsInDef } from "./fbui/widgets.js";
import { textPanel } from "./common/text_panel.js";

// Prompt Batcher's prompts come from its text input: the typed ones are ghosted.
const fromInput = (values, node) => values.use_prompt_input === true && node.inputs?.find((input) => input.name === "text")?.link != null;

function latentFileControl(node, card) {
    const field = el("div", "fbui-field");
    const input = el("input", "fbui-text");
    input.type = "text";
    input.spellcheck = false;
    input.placeholder = "Choose a .latent file";
    const current = () => findWidget(node, "file_path")?.value ?? "";
    input.addEventListener("change", () => card.setWidget("file_path", input.value));
    input.addEventListener("keydown", event => {
        keepKeyInField(event);
        if (event.key === "Escape") input.value = current();
        if (event.key === "Enter" || event.key === "Escape") input.blur();
    });
    const browse = button("", {
        icon: ICONS.folder, title: "Browse latent files",
        onClick: () => createFileBrowserModal(current(), path => card.setWidget("file_path", path), "output", {
            navKind: "latent", allowedTypes: ["other"], filterTypeOptions: ["all"],
            videoPreviews: true, showUpTile: true, canDelete: false,
        }),
    });
    browse.setAttribute("aria-label", "Browse latent files");
    field.append(input, browse);
    return {
        element: field,
        sync() {
            const path = current();
            if (document.activeElement !== input && input.value !== path) input.value = path;
            input.title = path;
        },
    };
}

const FIRST_REFERENCE = 7;

function syncImageOutputs(node) {
    if (!node.outputs) return;
    // Keep one spare after the last link. Removing only trailing sockets
    // preserves the position of every reference when a middle link is cut.
    let last = node.outputs.length - 1;
    while (last >= FIRST_REFERENCE && !node.outputs[last].links?.length) last--;
    const length = last + 2;
    while (node.outputs.length > length) node.removeOutput(node.outputs.length - 1);
    while (node.outputs.length < length) {
        node.addOutput(`image_${node.outputs.length - FIRST_REFERENCE + 1}`, "IMAGE");
    }
    const order = findWidget(node, "image_slots");
    if (order) order.value = node.outputs.slice(FIRST_REFERENCE).map(slot => slot.name).join(",");
    const height = node.computeSize?.()?.[1];
    if (height && node.size[1] !== height) node.setSize([node.size[0], height]);
    node.graph?.setDirtyCanvas?.(true, true);
}

function latentDetailRow(key, label, format) {
    const details = node => {
        const loaded = node.properties?.loadedReferences;
        return loaded?.videoDetails?.[key];
    };
    return {
        label,
        when: (_values, node) => Boolean(details(node)),
        control(node) {
            const element = el("span", "fbui-caption");
            return { element, sync() {
                const info = details(node);
                element.textContent = info ? format(info) : "";
                element.title = element.textContent;
            } };
        },
    };
}

function latentSize(info) {
    return `${info.width} × ${info.height} · ${info.frame_count} frames`;
}

function latentTime(info) {
    return `${Number(info.duration).toFixed(2)} s · ${Number(Number(info.fps).toFixed(3))} fps`;
}

function embeddedImageCount(node, card) {
    const element = el("span", "fbui-caption");
    const refresh = () => {
        const saved = node.properties?.loadedReferences;
        element.textContent = saved ? `${saved.names.length} embedded` : "—";
        syncImageOutputs(node);
    };
    const schedule = () => queueMicrotask(refresh);
    chainCallback(node, "onConfigure", schedule);
    chainCallback(node, "onConnectionsChange", schedule);
    chainCallback(node, "onExecuted", message => {
        const names = message?.reference_names?.[0] ?? [];
        node.properties.loadedReferences = { names, videoDetails: message?.video_details?.[0] };
        card.refresh();
        refresh();
    });
    schedule();
    return { element };
}

const LATENT_FILE = [{ widgets: ["file_path"], label: "File", control: latentFileControl }];
const LATENT_COMPONENTS = [
    latentDetailRow("minimax", "H3", latentSize),
    latentDetailRow("minimax", "Native", latentTime),
    latentDetailRow("video", "Video", latentSize),
    latentDetailRow("video", "Time", latentTime),
    { label: "Images", widgets: ["image_slots"], control: embeddedImageCount },
];

const CARDS = {
    CropAudioPlus: [
        { widget: "in_point", label: "In", suffix: "s" },
        { widget: "out_point", label: "Out", suffix: "s", title: "Seconds to stop at; 0 keeps the audio to its end" },
    ],
    PromptBatcher: [
        { widget: "prepend", label: "Prepend", kind: "text", placeholder: "Text before each prompt" },
        { widget: "use_prompt_input", label: "Prompt input", title: "Use the connected prompts instead of the typed ones" },
        { section: "Prompts" },
        { panel: textPanel("prompts", "One prompt per line", { locked: fromInput, lockedPlaceholder: "Waiting for the connected prompts" }), grow: true, height: 120, widgets: ["prompts"] },
        { widget: "append", label: "Append", kind: "text", placeholder: "Text after each prompt" },
    ],
    ApplyLoraPlus: [
        { widget: "strength", label: "Strength" },
        { widget: "h3_adaln_fix", label: "H3 AdaLN", offText: "off", onText: "fix" },
    ],
    ApplyLTXLoraPlus: [
        { widget: "video_strength", label: "Video" },
        { widget: "audio_strength", label: "Audio" },
        { widget: "other_strength", label: "Other" },
    ],
    SwitchAnyBool: [{ widget: "condition", label: "Condition", offText: "false", onText: "true" }],
    OutpaintStitch: [{ widget: "tone_match", label: "Tone match" }],
    OutpaintH3Prepare: [{ widget: "megapixels", label: "Megapixels", suffix: "MP" }],
    LoadLatentFile: LATENT_FILE,
    GetLatentComponentsPlus: LATENT_COMPONENTS,
    LoadLTXLatentFile: LATENT_FILE,
    VACEStitcher_Options: [
        { section: "Frames" },
        { widget: "context_frames", label: "Context" },
        { widget: "replace_frames", label: "Replace" },
        { widget: "new_frames", label: "New" },
        { section: "Sampling" },
        { pair: ["steps_high", "steps_low"], label: "Steps", prefixes: ["High", "Low"] },
        { widget: "cfg", label: "CFG" },
        { widget: "sampler_name", label: "Sampler", kind: "select" },
        { widget: "scheduler", label: "Scheduler", kind: "select" },
        // The frontend adds control_after_generate beside a seed.
        { pair: ["seed", "control_after_generate"], label: "Seed" },
        { widget: "vace_strength", label: "Strength" },
        { section: "Result" },
        { widget: "seamless_loop", label: "Loop" },
        { widget: "crossfade", label: "Crossfade" },
        { widget: "color_match", label: "Color match", title: "Needs the optional color-matcher package" },
        { widget: "decode_batch_size", label: "Decode batch" },
    ],
};

// A short control does not need the wide card. A path or a stack of pairs does.
const MIN_WIDTHS = {
    ApplyLoraPlus: 200,
    ApplyLTXLoraPlus: 200,
    SwitchAnyBool: 190,
    OutpaintStitch: 190,
    OutpaintH3Prepare: 200,
    LoadLatentFile: 240,
    GetLatentComponentsPlus: 280,
    LoadLTXLatentFile: 240,
    VACEStitcher_Options: 260,
};

app.registerExtension({
    name: "FBnodes.SimpleCards",
    beforeRegisterNodeDef(nodeType, nodeData) {
        const rows = CARDS[nodeData.name];
        if (!rows) return;
        hideInputsInDef(nodeData, rows.flatMap((row) => row.pair ?? row.widgets ?? (row.widget ? [row.widget] : [])));
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            const card = mountCard(this, { minWidth: MIN_WIDTHS[nodeData.name] ?? 200, rows });
            if (nodeData.name === "LoadLatentFile") {
                helpBadge(this, ["Connect latent to Get Latent Components+ to read the size, timing, manager data and embedded images. You can pass this single connection into a subgraph."]);
            }
            if (nodeData.name === "GetLatentComponentsPlus") {
                helpBadge(this, [
                    "Connect latent from Load Latent+ or Get Video Components+. You can wire the image outputs before running the workflow.",
                    "Video shows the saved clip settings. When they differ or are unavailable, H3 shows the size and frame count from the MiniMax latent at its native 24 fps.",
                    "Connect frame_count to MiniMax length. For an upscale, use the target dimensions for conditioning. Width and height here describe the source latent.",
                    "When the node runs, Images shows how many reference images the file contains. Run it again after changing files to refresh the count.",
                    "Connecting image_1 reveals image_2, and so on. Missing images return None. Use optional inputs that accept missing images.",
                ]);
            }
            // The received prompts become the typed ones, so they stay to reuse
            // or edit once Prompt input is off.
            if (nodeData.name === "PromptBatcher") chainCallback(this, "onExecuted", (output) => {
                const received = output?.prompt_input?.[0];
                if (typeof received === "string" && received && findWidget(this, "use_prompt_input")?.value === true) card.setWidget("prompts", received);
            });
        });
    },
});
