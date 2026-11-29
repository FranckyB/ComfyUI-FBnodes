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
    review: "FBnodes.ReviewUsePreview",
};

// Same families as TAESD_INJECTIONS. Video default is the built-in filename;
// Off disables that decoder. Audio Off (an empty name) leaves the preview silent.
const MODELS = [
    { label: "MiniMax", enable: "FBnodes.InjectMinimax", file: "FBnodes.InjectMinimaxFile", fallback: "taeh3", audio: "FBnodes.PreviewAudioVae" },
    { label: "LTX", enable: "FBnodes.InjectLtx", file: "FBnodes.InjectLtxFile", fallback: "taeltx2_3", audio: "FBnodes.PreviewLtxAudioVae" },
    { label: "Krea2", enable: "FBnodes.InjectKrea2", file: "FBnodes.InjectKrea2File", fallback: "TAE_Krea2_AcademiaSD.safetensors" },
];

const ICON_URL = new URL("./preview.png", import.meta.url).href + "?v=2";
const ICON = `<img src="${ICON_URL}" alt="" aria-hidden="true" style="display:block;width:100%;height:100%;object-fit:cover;border-radius:2px;"/>`;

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
            review_use_preview: read(SETTINGS.review),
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
.fb-preview-panel{position:fixed;z-index:${Z_MENU};width:300px;padding:10px;border-radius:8px;background:${T.panel};box-shadow:0 8px 28px rgba(0,0,0,.55);color:${T.inkSoft};font:12px ${FONT}}
.fb-preview-panel h3{margin:0 0 8px;font:600 12px ${FONT};color:${T.ink}}
.fb-preview-panel h3.section{margin-top:12px}
.fb-preview-panel .row{display:flex;align-items:center;gap:8px;margin:6px 0}
.fb-preview-panel .row span{flex:1;min-width:0}
.fb-preview-panel .model .row span{flex:none;width:52px}
.fb-preview-panel input[type="number"],.fb-preview-panel select{width:108px;box-sizing:border-box;border:none;border-radius:4px;background:${T.fill};color:${T.ink};font:inherit;padding:4px 6px}
.fb-preview-panel .model .row select{width:auto;flex:1;min-width:0}
.fb-preview-panel .model-name{margin:8px 0 0;font:600 11px ${FONT};color:${T.ink}}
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
}

function checkRow(label, settingId) {
    const row = el("label", "row");
    const box = el("input");
    box.type = "checkbox";
    box.checked = Boolean(read(settingId));
    box.addEventListener("change", () => write(settingId, box.checked));
    row.append(box, el("span", "", label));
    return row;
}

function numberRow(label, settingId, min, max, step) {
    const row = el("label", "row");
    const input = el("input");
    input.type = "number";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(read(settingId) ?? min);
    input.addEventListener("change", () => {
        const value = Math.min(max, Math.max(min, Number(input.value) || min));
        input.value = String(value);
        write(settingId, value);
    });
    row.append(el("span", "", label), input);
    return row;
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
    select.addEventListener("change", () => write(settingId, select.value));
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
    block.append(labeledRow("Video", video));
    if (model.audio) block.append(labeledRow("Audio", audioSelect(model.audio, lists)));
    return block;
}

async function openPanel(anchor) {
    if (!featureEnabled()) return;
    panelClose?.();
    ensureKitCss();
    const lists = await vaeLists();
    const panel = el("div", "fb-preview-panel");
    panel.append(el("h3", "", "Latent preview"));
    panel.append(numberRow("Seconds", SETTINGS.seconds, 1, 30, 1));
    panel.append(numberRow("Resolution", SETTINGS.maxRes, 128, 1024, 16));
    panel.append(numberRow("Frame rate", SETTINGS.fps, 1, 30, 1));
    panel.append(checkRow("Video Review plays this preview", SETTINGS.review));
    panel.append(el("h3", "section", "Preview VAE"));
    for (const model of MODELS) panel.append(modelBlock(model, lists));
    document.body.append(panel);
    const rect = anchor.getBoundingClientRect();
    panel.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - panel.offsetHeight - 8)}px`;
    panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8))}px`;

    const close = () => {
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
            button.title = "Latent preview";
            button.innerHTML = ICON;
            button.addEventListener("click", () => openPanel(button));
        }
    }
    button.id = BUTTON_ID;
    globalThis[BUTTON_KEY] = button;
    if (!placeButton(button)) return;
    styleButton(button);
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
            setInterval(refresh, 1500);
        }
        attach();
    },
});
