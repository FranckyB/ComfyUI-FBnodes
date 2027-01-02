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
import { findWidget, hideInputsInDef, hideWidget } from "./fbui/widgets.js";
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

const REFERENCE_GROUPS = [
    ["image", "IMAGE", Infinity], ["video", "IMAGE", 3],
    ["video_audio", "AUDIO", 3], ["audio", "AUDIO", 3],
];

function syncImageOutputs(node) {
    if (!node.outputs) return;
    // Append only at the end. LiteGraph updates link indices on removal.
    for (const [prefix, type, limit] of REFERENCE_GROUPS) {
        const slots = node.outputs.slice(FIRST_REFERENCE).filter(slot =>
            slot.name.slice(0, slot.name.lastIndexOf("_")) === prefix);
        let last = slots.length - 1;
        while (last >= 0 && !slots[last].links?.length) last--;
        const count = Math.min(limit, last + 2);
        while (slots.length > count) node.removeOutput(node.outputs.indexOf(slots.pop()));
        for (let i = slots.length; i < count; i++) node.addOutput(prefix + "_" + (i + 1), type);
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
    { label: "References", widgets: ["image_slots"], control: embeddedImageCount },
];

const CARDS = {
    MiniMaxH3ContinuityPlus: [
        { widget: "head", label: "Before hold", kind: "select", title: "Frames held from the previous shot" },
        { widget: "tail", label: "After hold", kind: "select", title: "Frames held from the next shot" },
        { widget: "hold_audio", label: "Hold audio", title: "Keep audio across the whole overlap, including redrawn frames." },
    ],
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
    SaveLatentPlus: [{ widget: "filename", kind: "text", label: "Filename", info: [
        ["%date% %time%", "Current date and time"], ["%width% %height%", "Latent dimensions when known"],
        ["%elapsed%", "Elapsed seconds"],
    ] }],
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
    MiniMaxH3ContinuityPlus: 330,
    ApplyLoraPlus: 200,
    ApplyLTXLoraPlus: 200,
    SwitchAnyBool: 190,
    OutpaintStitch: 190,
    OutpaintH3Prepare: 200,
    SaveLatentPlus: 340,
    GetLatentComponentsPlus: 280,
    LoadLTXLatentFile: 240,
    VACEStitcher_Options: 260,
};

app.registerExtension({
    name: "FBnodes.SimpleCards",
    beforeRegisterNodeDef(nodeType, nodeData) {
        const cardName = nodeData.name === "SaveLatentPlusV2" ? "SaveLatentPlus" : nodeData.name;
        const rows = CARDS[cardName];
        if (!rows) return;
        hideInputsInDef(nodeData, rows.flatMap((row) => row.pair ?? row.widgets ?? (row.widget ? [row.widget] : [])));
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            if (nodeData.name === "MiniMaxH3ContinuityPlus") {
                helpBadge(this, [
                    "Send model and positive through Continuity+ to the guider, and latent to the sampler. The model connection enables context noise and restores the held frames.",
                    "Before anchors the opening. After anchors the ending. Keystone temporarily supplies the first held frame during sampling.",
                    "Each connected side adds 17 frames to its hold for the transition. With 22 held, Before redraws the last 17 of a 39-frame overlap. After redraws the first 17.",
                    "Match the draft sizes. The two overlaps must leave room for new frames. Use Trim H3 Overlap+ on a separate branch for editing.",
                    "Enable Data in Save Video+ and connect the sampled latent to keep these links for H3 Batch Upscaler+.",
                ]);
            }
            if (cardName === "SaveLatentPlus") {
                hideWidget(findWidget(this, "exec_start"));
                helpBadge(this, [
                    "Connect filename from Save Video+ or type a name under the output folder. Preview-only video saves skip the package.",
                    ...(nodeData.name === "SaveLatentPlusV2" ? [
                        "Connect Collect H3 References to save images, video and audio. Leave references disconnected to keep media already in the latent.",
                    ] : []),
                    "Use the first two images for first and last frames. Pair video soundtracks by slot number. Reference video frames retain their original precision and can make large files.",
                    "Thumbnail is optional. Otherwise a connected saved video supplies the cover.",
                ]);
            }
            const card = mountCard(this, {
                minWidth: MIN_WIDTHS[cardName] ?? 200,
                rows,
            });
            if (nodeData.name === "GetLatentComponentsPlus") {
                helpBadge(this, [
                    "Connect latent from Load Latent+ or Get Video Components+. You can wire the image outputs before running the workflow.",
                    "Video shows the saved clip settings. When they differ or are unavailable, H3 shows the size and frame count from the MiniMax latent at its native 24 fps.",
                    "Connect frame_count to MiniMax length. For an upscale, use the target dimensions for conditioning. Width and height here describe the source latent.",
                    "Connect a reference output to reveal the next one. Missing references return None. Video outputs are frame batches. Match video_audio to video by number.",
                    "image_1 and image_2 correspond to the first two saved images. Use them for first and last frames.",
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
