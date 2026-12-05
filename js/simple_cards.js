/**
 * Card faces for the FBnodes nodes whose face is only their own settings
 * (no other frontend). Each lists its rows; the stock widgets stay hidden
 * and hold the values.
 */

import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { chainCallback } from "./fbui/dom.js";
import { findWidget, hideInputsInDef } from "./fbui/widgets.js";
import { textPanel } from "./common/text_panel.js";

// Prompt Batcher's prompts come from its text input: the typed ones are ghosted.
const fromInput = (values, node) => values.use_prompt_input === true && node.inputs?.find((input) => input.name === "text")?.link != null;

const LATENT_FILE = [{ widget: "file_path", label: "File", kind: "text" }];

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
            // The received prompts become the typed ones, so they stay to reuse
            // or edit once Prompt input is off.
            if (nodeData.name === "PromptBatcher") chainCallback(this, "onExecuted", (output) => {
                const received = output?.prompt_input?.[0];
                if (typeof received === "string" && received && findWidget(this, "use_prompt_input")?.value === true) card.setWidget("prompts", received);
            });
        });
    },
});
