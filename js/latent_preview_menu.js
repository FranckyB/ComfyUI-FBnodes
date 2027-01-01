// Top-bar preview controls. Values are the same ComfyUI settings the preview
// reads, so a change here is saved with the rest of the preferences and the
// running sampler picks it up on the next step.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el } from "./fbui/dom.js";
import { FONT, T, Z_MENU, ensureKitCss } from "./fbui/theme.js";

const BUTTON_ID = "fbnodes-preview-menu-btn";
const REPATH_ID = "fbnodes-repath-missing-assets-btn";
const COMFY_MENU_MODE_KEY = "Comfy.UseNewMenu";
const MENU_MODE_DISABLED = "Disabled";
const SETUP_KEY = "__fbnodesPreviewMenuSetup";
const BUTTON_KEY = "__fbnodesPreviewMenuButton";
const OFF = "__off__";
const EXTENSION = /\.(safetensors|ckpt|pt|bin|pth|gguf|sft)$/i;

const SETTINGS = {
    enabled: "FBnodes.LatentPreview",
    seconds: "FBnodes.LatentPreviewSeconds",
    maxRes: "FBnodes.PreviewMaxRes",
    fps: "FBnodes.PreviewFps",
    images: "FBnodes.PreviewImages",
    video: "FBnodes.PreviewVideo",
    audio: "FBnodes.PreviewAudio",
};

// Same families as TAESD_INJECTIONS. Video default is the built-in filename;
// Off disables that decoder. Audio Off (an empty name) leaves the preview silent.
const MODELS = [
    { label: "MiniMax", family: "minimax", enable: "FBnodes.InjectMinimax", file: "FBnodes.InjectMinimaxFile", fallback: "taeh3", audio: "FBnodes.PreviewAudioVae" },
    { label: "LTX", family: "ltx", enable: "FBnodes.InjectLtx", file: "FBnodes.InjectLtxFile", fallback: "taeltx2_3", audio: "FBnodes.PreviewLtxAudioVae" },
    { label: "Krea2", enable: "FBnodes.InjectKrea2", file: "FBnodes.InjectKrea2File", fallback: "TAE_Krea2_AcademiaSD.safetensors" },
    { label: "MOSS Image", enable: "FBnodes.InjectMoss", file: "FBnodes.InjectMossFile", fallback: "taef2.safetensors" },
];

const iconUrl = (file) => new URL(file, import.meta.url).href + "?v=1";
const mark = (file) => `<img src="${iconUrl(file)}" alt="" aria-hidden="true" style="display:block;width:100%;height:100%;object-fit:cover;border-radius:2px;"/>`;
const ICON = mark("./preview.png");
const EYE = mark("./preview-eye.png");
const EAR = mark("./preview-ear.png");
const OFF_ICON = mark("./preview-off.png");
const CHIP_EYE = `<img src="${iconUrl("./preview-eye.png")}" alt="" aria-hidden="true"/>`;
const CHIP_EAR = `<img src="${iconUrl("./preview-ear.png")}" alt="" aria-hidden="true"/>`;

const pathParts = (path) => String(path).split(/[\\/]/);
const fileStem = (path) => pathParts(path).pop().replace(EXTENSION, "");

// Folder under the prefix every listed file shares, the same split Load Models+ uses.
function folderOf(path, values) {
    const dirs = pathParts(path).slice(0, -1);
    let shared = 0;
    const others = values.map((value) => pathParts(value).slice(0, -1));
    while (shared < dirs.length && others.every((other) => other[shared] === dirs[shared])) shared++;
    return dirs.slice(shared).join(" / ");
}

let panelClose = null;
let defaultPreviewMethod = null;
let previewStatusError = false;

function previewMethod() {
    const selected = read("Comfy.Execution.PreviewMethod");
    return ["none", "auto", "taesd", "latent2rgb"].includes(selected) ? selected : defaultPreviewMethod;
}

const audioFamilies = new Map();

function previewWarning() {
    const warnings = [methodWarning()];
    let mismatch = false;
    if (featureEnabled() && channels().audio) {
        for (const model of MODELS) {
            const status = audioFamilies.get(model.family);
            if (!status) continue;
            const selected = String(read(model.audio) || "").trim();
            if (!selected) {
                warnings.push(`Select the ${model.label} audio VAE under Preview VAE to hear audio. Load the same VAE in your workflow.`);
                continue;
            }
            const expected = status.workflow_vae;
            const different = expected && pathParts(expected).pop() !== pathParts(selected).pop();
            // An older sampler response must not flag a newly selected file.
            if (!different && !(status.unavailable && status.active_vae === selected)) continue;
            mismatch = true;
            warnings.push(different
                ? `${model.label} audio VAE mismatch. Select ${pathParts(expected).pop()} to match your workflow.`
                : `${model.label} audio VAE ${pathParts(selected).pop()} isn't loaded. Select the same audio VAE as your workflow.`);
        }
    }
    return { text: warnings.filter(Boolean).join(" "), mismatch };
}

function updateWarning(warning, { text, mismatch }) {
    warning.textContent = text;
    warning.hidden = !text;
    warning.style.color = mismatch ? T.dangerInk : T.warnInk;
}

function methodWarning() {
    const method = previewMethod();
    if (method === "none") return "ComfyUI previews are disabled. Enable TAESD (or Auto) in ComfyUI Settings > Execution > Live preview method, then run again.";
    if (method === "latent2rgb") return "Latent2RGB is active. Enable TAESD (or Auto) in ComfyUI Settings > Execution > Live preview method for fast-VAE, true-color previews.";
    if (!method && previewStatusError) return "Could not check ComfyUI's preview method. Check Settings > Execution > Live preview method; TAESD or Auto enables fast-VAE previews.";
    return "";
}

function paintPreviewWarning() {
    const status = previewWarning();
    for (const warning of document.querySelectorAll(".fb-preview-panel .preview-warning")) {
        updateWarning(warning, status);
    }
    for (const button of previewButtons()) paintMenuButton(button);
}

async function refreshPreviewStatus() {
    try {
        const response = await api.fetchApi("/fbnodes/latent-preview/status");
        if (!response.ok) throw new Error(`Preview status request failed (${response.status})`);
        const data = await response.json();
        if (!["none", "auto", "taesd", "latent2rgb"].includes(data.preview_method)) {
            throw new Error("Invalid preview method in server response");
        }
        defaultPreviewMethod = data.preview_method;
        previewStatusError = false;
    } catch (error) {
        defaultPreviewMethod = null;
        previewStatusError = true;
        console.warn("[FBnodes] Could not check the ComfyUI preview method:", error);
    }
    paintPreviewWarning();
}

function read(id) {
    return app.ui?.settings?.getSettingValue?.(id);
}

function featureEnabled() {
    return read(SETTINGS.enabled) !== false;
}

function post() {
    api.fetchApi("/fbnodes/latent-preview/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            enabled: read(SETTINGS.enabled),
            seconds: read(SETTINGS.seconds),
            max_res: read(SETTINGS.maxRes),
            fps: read(SETTINGS.fps),
            audio_vae: read("FBnodes.PreviewAudioVae") || "",
            ltx_audio_vae: read("FBnodes.PreviewLtxAudioVae") || "",
            preview_video: read(SETTINGS.video) !== false,
            preview_images: read(SETTINGS.images) !== false,
            preview_audio: read(SETTINGS.audio) !== false,
        }),
    }).catch(() => {});
}

async function write(id, value) {
    const settings = app.ui?.settings;
    if (!settings) return;
    if (settings.setSettingValueAsync) await settings.setSettingValueAsync(id, value);
    else settings.setSettingValue?.(id, value);
    post();
}

async function writeMany(pairs) {
    const settings = app.ui?.settings;
    if (!settings) return;
    for (const [id, value] of pairs) {
        if (settings.setSettingValueAsync) await settings.setSettingValueAsync(id, value);
        else settings.setSettingValue?.(id, value);
    }
    post();
}

function workflowVaeNames() {
    const names = [];
    const seenGraphs = new Set();
    const seen = new Set();
    const visit = (graph) => {
        if (!graph || seenGraphs.has(graph)) return;
        seenGraphs.add(graph);
        for (const node of graph._nodes || graph.nodes || []) {
            if (!node) continue;
            const type = node.comfyClass || node.type || "";
            for (const widget of node.widgets || []) {
                if (!widget || typeof widget.value !== "string") continue;
                const value = widget.value.trim();
                if (!value || seen.has(value)) continue;
                const audioLoader = type === "LTXVAudioVAELoader" && widget.name === "ckpt_name";
                if (widget.name === "vae_name" || audioLoader) {
                    seen.add(value);
                    names.push(value);
                }
            }
            if (node.subgraph) visit(node.subgraph);
        }
    };
    visit(app.graph);
    return names;
}

async function vaeLists() {
    let preview = [];
    let audio = [];
    try {
        const response = await api.fetchApi("/fbnodes/latent-preview/vaes");
        if (response.ok) {
            const data = await response.json();
            preview = data.preview || [];
            audio = data.audio || data.vaes || [];
        }
    } catch {
        preview = [];
        audio = [];
    }
    return { preview, audio, workflow: workflowVaeNames() };
}

function ensureStyles() {
    if (document.getElementById("fbnodes-preview-menu-css")) return;
    const style = document.createElement("style");
    style.id = "fbnodes-preview-menu-css";
    style.textContent = `
.fb-preview-panel{position:fixed;z-index:${Z_MENU};width:320px;max-height:calc(100vh - 50px);overflow-y:auto;padding:16px 16px 18px;border-radius:10px;background:${T.panel};box-shadow:0 8px 28px rgba(0,0,0,.55);color:${T.inkSoft};font:12px ${FONT}}
.fb-preview-panel h3{margin:0 0 14px;font:600 13px ${FONT};color:${T.ink}}
.fb-preview-panel h3.section{margin:0 0 14px}
.fb-preview-panel .rule{height:1px;margin:16px 0;background:${T.rule}}
.fb-preview-panel .row{display:flex;align-items:center;gap:12px;margin:10px 0}
.fb-preview-panel .row span{flex:1;min-width:0}
.fb-preview-panel .info{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-left:6px;padding:0;border:1px solid ${T.label};border-radius:50%;background:transparent;color:${T.label};font:600 9px/1 ${FONT};cursor:pointer;vertical-align:middle}
.fb-preview-panel .info:hover{color:${T.ink};border-color:${T.ink}}
.fb-preview-panel .note{margin:-2px 0 8px;color:${T.label};font:11px/1.45 ${FONT}}
.fb-preview-panel .preview-warning{margin:-2px 0 12px;overflow-wrap:anywhere;color:${T.warnInk};font:11px/1.45 ${FONT}}
.fb-preview-panel .model .row span{flex:none;width:52px}
.fb-preview-panel input[type="number"],.fb-preview-panel select{width:112px;box-sizing:border-box;border:none;border-radius:6px;background:${T.fill};color:${T.ink};font:inherit;padding:6px 8px}
.fb-preview-panel .model .row select{width:auto;flex:1;min-width:0}
.fb-preview-panel .model-name{margin:0 0 6px;font:600 12px ${FONT};color:${T.ink}}
.fb-preview-panel .toggles{display:flex;gap:8px}
.fb-preview-panel .toggle{flex:1;display:flex;align-items:center;justify-content:center;gap:8px;height:36px;padding:0;border:1px solid transparent;border-radius:6px;background:${T.fill};color:${T.label};font:600 12px ${FONT};cursor:pointer}
.fb-preview-panel .toggle img{width:18px;height:18px;display:block;flex:none;border-radius:4px}
.fb-preview-panel .toggle.on{background:${T.lit};box-shadow:inset 0 0 0 1px ${T.brand};color:${T.litInk}}
.fb-preview-panel .toggle:hover{color:${T.inkHover}}
`;
    document.head.append(style);
}

function previewButtons() {
    return Array.from(document.querySelectorAll(`#${BUTTON_ID}, [data-fbnodes-preview-btn="1"]`));
}

function removeButtons() {
    for (const button of previewButtons()) button.remove();
    if (globalThis[BUTTON_KEY] instanceof HTMLElement && !globalThis[BUTTON_KEY].isConnected) {
        globalThis[BUTTON_KEY] = null;
    }
}

function placeButton(button) {
    const repath = document.getElementById(REPATH_ID);
    if (repath?.parentElement) {
        if (button.previousElementSibling !== repath) repath.after(button);
        return true;
    }
    const menuMode = app.extensionManager?.setting?.get?.(COMFY_MENU_MODE_KEY);
    if (menuMode === MENU_MODE_DISABLED) {
        const queueBtn = document.getElementById("queue-button");
        if (queueBtn) {
            queueBtn.insertAdjacentElement("afterend", button);
            return true;
        }
    }
    const settingsGroup = app.menu?.settingsGroup?.element;
    if (settingsGroup?.parentElement) {
        settingsGroup.before(button);
        return true;
    }
    return false;
}

function styleButton(button) {
    const repath = document.getElementById(REPATH_ID);
    const box = repath ? getComputedStyle(repath) : null;
    const width = box?.width && box.width !== "auto" ? box.width : "30px";
    const height = box?.height && box.height !== "auto" ? box.height : "30px";
    button.style.marginLeft = "4px";
    button.style.marginTop = "0";
    button.style.width = width;
    button.style.minWidth = width;
    button.style.maxWidth = width;
    button.style.height = height;
    button.style.minHeight = height;
    button.style.maxHeight = height;
    button.style.padding = "0";
    button.style.borderRadius = box?.borderRadius || "6px";
    button.style.border = "1px solid rgba(255,255,255,0.22)";
    button.style.background = "rgba(42, 118, 170, 0.35)";
    button.style.color = "#d7ecff";
    button.style.display = "inline-flex";
    button.style.flex = `0 0 ${width}`;
    button.style.alignItems = "center";
    button.style.justifyContent = "center";
    button.style.alignSelf = "center";
    button.style.cursor = "pointer";
    button.style.overflow = "hidden";
    button.style.position = "relative";
}

function channels() {
    return {
        images: read(SETTINGS.images) !== false,
        video: read(SETTINGS.video) !== false,
        audio: read(SETTINGS.audio) !== false,
    };
}

function paintMenuButton(button) {
    const target = button || document.getElementById(BUTTON_ID);
    if (!target) return;
    const { images, video, audio } = channels();
    const picture = images || video;
    const mode = picture && audio ? "both" : images && video ? "picture" : images ? "images" : video ? "video" : audio ? "audio" : "off";
    const { text: warning, mismatch } = previewWarning();
    target.title = mode === "off" ? "Latent preview is off"
        : mode === "video" ? "Latent preview, video only"
        : mode === "images" ? "Latent preview, images only"
        : mode === "picture" ? "Latent preview, images and video"
        : mode === "audio" ? "Latent preview, sound only"
        : "Latent preview";
    if (warning) target.title += `\n${warning}`;
    if (target.dataset.mode === mode && target.dataset.warning === warning) return;
    target.dataset.mode = mode;
    target.dataset.warning = warning;
    const icon = picture && !audio ? EYE : mode === "audio" ? EAR : mode === "off" ? OFF_ICON : ICON;
    target.innerHTML = `<span style="width:100%;height:100%;opacity:${previewMethod() === "none" ? ".4" : "1"}">${icon}</span>`
        + (warning ? `<span aria-hidden="true" style="position:absolute;top:1px;right:1px;width:12px;height:12px;border-radius:50%;background:${mismatch ? T.danger : T.warn};color:${mismatch ? T.dangerSoft : T.warnSoft};font:bold 11px/12px sans-serif;text-align:center">!</span>` : "");
}

function channelButton(label, glyph, on, settingId) {
    const button = el("button", on ? "toggle on" : "toggle");
    button.type = "button";
    button.title = on ? `${label} preview is on` : `${label} preview is off`;
    button.innerHTML = glyph;
    button.append(el("span", "", label));
    button.addEventListener("click", () => {
        const next = !button.classList.contains("on");
        button.classList.toggle("on", next);
        button.title = next ? `${label} preview is on` : `${label} preview is off`;
        write(settingId, next).then(paintPreviewWarning);
    });
    return button;
}

function channelToggles() {
    const row = el("div", "toggles");
    const { images, video, audio } = channels();
    row.append(
        channelButton("Images", CHIP_EYE, images, SETTINGS.images),
        channelButton("Video", CHIP_EYE, video, SETTINGS.video),
        channelButton("Audio", CHIP_EAR, audio, SETTINGS.audio),
    );
    return row;
}

const FRAME_RATE_HINT = "Targets the closest model rate (MiniMax: 6, 12, 24; Wan: 4, 8, 16). If fewer frames are decoded, playback slows to preserve the selected seconds.";

function infoButton(text) {
    const button = el("button", "info", "i");
    button.type = "button";
    button.title = text;
    button.setAttribute("aria-label", text);
    const note = el("p", "note", text);
    note.hidden = true;
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        note.hidden = !note.hidden;
    });
    return { button, note };
}

function numberRow(label, settingId, min, max, step, hint) {
    const row = el("label", "row");
    const input = el("input");
    input.type = "number";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(read(settingId) ?? min);
    const commit = () => {
        const typed = Number(input.value);
        const value = Math.min(max, Math.max(min, Number.isFinite(typed) ? typed : min));
        input.value = String(value);
        write(settingId, value);
    };
    input.commit = commit;
    input.addEventListener("change", commit);
    const name = el("span", "", label);
    row.append(name, input);
    if (!hint) return row;
    const { button, note } = infoButton(hint);
    name.append(button);
    const field = el("div");
    field.append(row, note);
    return field;
}

function resolutionRow() {
    const select = el("select");
    const current = Number(read(SETTINGS.maxRes) ?? 512);
    const choices = [[0, "Max"], [1024, "1024"], [512, "512"], [256, "256"]];
    if (current > 0 && !choices.some(([value]) => value === current)) {
        choices.push([current, `Custom (${current})`]);
    }
    for (const [value, label] of choices) {
        const option = el("option", "", label);
        option.value = String(value);
        select.append(option);
    }
    select.value = String(current);
    select.title = "Longest displayed side in pixels. Tiny VAEs decode up to 50% larger, then resize pixels for better detail; memory failures fall back to this size. Max decodes at full size. Video only.";
    select.addEventListener("change", () => write(SETTINGS.maxRes, Number(select.value)));
    return labeledRow("Resolution", select);
}

function groupedSelect(current, files, leading) {
    const select = el("select");
    const listed = new Set();
    const addOption = (parent, value, label) => {
        if (listed.has(value)) return;
        listed.add(value);
        const option = el("option", "", label);
        option.value = value;
        parent.append(option);
    };
    for (const item of leading) addOption(select, item.value, item.label);
    let group = null;
    let groupLabel = null;
    for (const file of files) {
        const name = folderOf(file, files);
        if (name !== groupLabel) {
            groupLabel = name;
            group = name ? document.createElement("optgroup") : null;
            if (group) {
                group.label = name;
                select.append(group);
            }
        }
        addOption(group ?? select, file, fileStem(file));
    }
    if (current && !listed.has(current)) addOption(select, current, fileStem(current) || current);
    select.value = listed.has(current) ? current : (leading[0]?.value ?? "");
    return select;
}

function labeledRow(label, control) {
    const row = el("label", "row");
    row.append(el("span", "", label), control);
    return row;
}

function audioSelect(settingId, lists) {
    const files = lists.audio || [];
    const current = String(read(settingId) || "");
    const select = groupedSelect(current, files, [{ value: "", label: "Off" }]);
    const workflow = (lists.workflow || []).filter((name) => name && !files.includes(name));
    if (workflow.length) {
        const group = document.createElement("optgroup");
        group.label = "In this workflow";
        for (const name of workflow) {
            const option = el("option", "", fileStem(name) || name);
            option.value = name;
            group.append(option);
        }
        const off = select.querySelector("option");
        if (off) off.after(group);
        else select.prepend(group);
        if (workflow.includes(current)) select.value = current;
    }
    select.addEventListener("change", () => write(settingId, select.value).then(paintPreviewWarning));
    return select;
}

function modelValue(model) {
    if (read(model.enable) === false) return OFF;
    return String(read(model.file) || "");
}

function modelBlock(model, lists) {
    const block = el("div", "model");
    block.append(el("div", "model-name", model.label));
    const video = groupedSelect(modelValue(model), lists.preview || [], [
        { value: "", label: `Default (${fileStem(model.fallback)})` },
        { value: OFF, label: "Off" },
    ]);
    video.addEventListener("change", () => {
        if (video.value === OFF) writeMany([[model.enable, false], [model.file, ""]]);
        else writeMany([[model.enable, true], [model.file, video.value]]);
    });
    block.append(labeledRow(model.audio ? "Video" : "Image", video));
    if (model.audio) block.append(labeledRow("Audio", audioSelect(model.audio, lists)));
    return block;
}

async function openPanel(anchor) {
    if (!featureEnabled()) return;
    panelClose?.();
    ensureKitCss();
    const [lists] = await Promise.all([vaeLists(), refreshPreviewStatus()]);
    const panel = el("div", "fb-preview-panel");
    panel.append(el("h3", "", "Latent preview"));
    const warning = el("div", "preview-warning");
    updateWarning(warning, previewWarning());
    warning.setAttribute("role", "status");
    panel.append(warning);
    panel.append(channelToggles());
    panel.append(el("div", "rule"));
    panel.append(el("h3", "section", "Video limits"));
    panel.append(el("div", "note", "Images decode at full size on every sampling step. These limits apply only to video."));
    panel.append(numberRow("Seconds", SETTINGS.seconds, 1, 30, 1));
    panel.append(resolutionRow());
    panel.append(numberRow("Frame rate", SETTINGS.fps, 1, 30, 1, FRAME_RATE_HINT));
    panel.append(el("div", "rule"));
    panel.append(el("h3", "section", "Preview VAE"));
    panel.append(el("div", "note", "Missing default preview VAEs download automatically on first use. Custom files must already be installed."));
    MODELS.forEach((model, index) => {
        if (index) panel.append(el("div", "rule"));
        panel.append(modelBlock(model, lists));
    });
    document.body.append(panel);
    const rect = anchor.getBoundingClientRect();
    panel.style.top = `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - panel.offsetHeight - 8))}px`;
    panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8))}px`;

    const close = () => {
        panel.querySelectorAll("input[type=number]").forEach((input) => input.commit?.());
        panel.remove();
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", onKey, true);
        if (panelClose === close) panelClose = null;
    };
    const outside = (event) => {
        if (panel.contains(event.target) || anchor.contains(event.target)) return;
        close();
    };
    const onKey = (event) => {
        if (event.key === "Escape") close();
    };
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onKey, true);
    panelClose = close;
}

function ensureButton() {
    if (!featureEnabled()) {
        panelClose?.();
        removeButtons();
        return;
    }
    const found = previewButtons();
    let button = globalThis[BUTTON_KEY] instanceof HTMLElement ? globalThis[BUTTON_KEY] : found[0];
    for (const extra of found) {
        if (extra !== button) extra.remove();
    }
    if (!button || !button.isConnected && found.length === 0) {
        if (!button) {
            button = document.createElement("button");
            button.id = BUTTON_ID;
            button.dataset.fbnodesPreviewBtn = "1";
            button.type = "button";
            button.addEventListener("click", () => openPanel(button));
        }
    }
    button.id = BUTTON_ID;
    globalThis[BUTTON_KEY] = button;
    if (!placeButton(button)) return;
    styleButton(button);
    paintMenuButton(button);
    for (const extra of previewButtons()) {
        if (extra !== button) extra.remove();
    }
}

app.registerExtension({
    name: "FBnodes.LatentPreviewMenu",
    commands: [
        {
            id: "fbnodes.latentPreviewMenu",
            label: "Latent Preview",
            function: () => {
                const button = document.getElementById(BUTTON_ID);
                if (button) openPanel(button);
            },
        },
    ],
    menuCommands: [
        {
            path: ["FBnodes"],
            commands: ["fbnodes.latentPreviewMenu"],
        },
    ],
    setup() {
        const attach = () => ensureButton();
        if (!globalThis[SETUP_KEY]) {
            globalThis[SETUP_KEY] = true;
            ensureStyles();
            ensureKitCss();
            post();
            refreshPreviewStatus();
            const refresh = () => {
                const buttons = previewButtons();
                const repath = document.getElementById(REPATH_ID);
                const placed = buttons.length === 1 && (!repath || buttons[0].previousElementSibling === repath);
                if (featureEnabled() ? placed : buttons.length === 0) return;
                attach();
            };
            window.addEventListener("fbnodes-latent-preview-enabled", attach);
            const observer = new MutationObserver(refresh);
            if (document.body) observer.observe(document.body, { childList: true, subtree: true });
            app.ui?.settings?.addEventListener?.(`${COMFY_MENU_MODE_KEY}.change`, attach);
            api.addEventListener("execution_start", () => {
                audioFamilies.clear();
                paintPreviewWarning();
            });
            api.addEventListener("fbnodes_preview_audio_family", ({ detail }) => {
                audioFamilies.set(detail.family, detail);
                paintPreviewWarning();
            });
            for (const id of ["Comfy.Execution.PreviewMethod", SETTINGS.audio, SETTINGS.images, SETTINGS.video,
                ...MODELS.map(model => model.audio).filter(Boolean)]) {
                app.ui?.settings?.addEventListener?.(`${id}.change`, paintPreviewWarning);
            }
            setInterval(refresh, 1500);
        }
        attach();
    },
});
