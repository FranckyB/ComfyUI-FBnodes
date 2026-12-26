/**
 * Visual LoRA Picker+ (FBnodes): pick a LoRA by its image or video preview.
 *
 * The face is one fbui card: the LoRAs of the folder last browsed, a
 * strength, and the preview saved beside the LoRA (same base name). The stock
 * widgets (image: the LoRA's absolute path, strength_model) stay hidden and
 * hold the saved values. ← / → step through the folder while the pointer is
 * over the node.
 */

import { installPortraitResize } from "./common/portrait_resize.js";
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { createFileBrowserModal, playOnHover, previewFrameUrl } from "./file_browser.js";
import { basenameOf, isVideoFile, mediaFileUrl, stripAnnotation } from "./path_browser.js";
import { mountCard } from "./fbui/card.js";
import { button, ICONS } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { findWidget, hideInputsInDef, suppressCorePreview } from "./fbui/widgets.js";
import { CAPTION_HEIGHT } from "./fbui/theme.js";
import { sourceLabel } from "./common/load_plus.js";

const NODE_NAME = "VisualLoraPicker";
const NONE = "(none)";
const MIN_WIDTH = 240;
const DEFAULT_HEIGHT = 480;
const PORTRAIT_RATIO = "2 / 3";
const STAGE_MIN_HEIGHT = 220;

// Keep the duplicate suffix added by sourceLabel for matching filenames.
const displayName = (name) => name.replace(/\.(?:safetensors|ckpt|pt|bin|pth)(?=(?: \(\d+\))?$)/i, "");
const dirOf = (path) => String(path || "").replace(/\\/g, "/").replace(/\/+$/, "").replace(/\/[^/]*$/, "");
const current = (node) => stripAnnotation(findWidget(node, "image")?.value) || "";

async function lorasRoot() {
    try {
        const response = await api.fetchApi("/fbnodes/lora-browser/root");
        const data = response.ok ? await response.json() : null;
        return data?.ok ? data.root : "";
    } catch {
        return "";
    }
}

// The LoRAs of a folder, or null when the folder cannot be read.
async function listLoras(folder) {
    if (!folder) return null;
    try {
        const response = await api.fetchApi(`/fbnodes/path-browser/list?${new URLSearchParams({ path: folder, kind: "lora" })}`);
        const data = response.ok ? await response.json() : null;
        if (!data?.ok) return null;
        return (data.files || []).map((file) => (typeof file === "string" ? file : file?.path)).filter(Boolean);
    } catch {
        return null;
    }
}

// The folder to list: the one asked for if it is still there, else the loras root.
async function openFolder(node, folder) {
    let loras = await listLoras(folder);
    if (!loras) {
        folder = await lorasRoot();
        loras = (await listLoras(folder)) ?? [];
    }
    node.properties._vlpImageDir = folder;
    node._fb.loras = loras;
    node._fb.card.refresh();
}

async function findPreview(path) {
    try {
        const response = await api.fetchApi(`/fbnodes/lora-browser/preview?${new URLSearchParams({ path })}`);
        return response.ok ? (await response.json()).preview : null;
    } catch {
        return null;
    }
}

async function showLora(node, path) {
    const fb = node._fb;
    const request = ++fb.request;
    fb.picture = null;
    fb.card.refresh();
    if (!path || path === NONE) return;
    const picture = await findPreview(path);
    if (request !== fb.request) return;
    fb.picture = picture;
    fb.card.refresh();
}

// Execution is the cue to reload the matching picture beside the current LoRA.
function showExecutedPicture(node) {
    showLora(node, current(node));
}

function pick(node, path) {
    node._fb.card.setWidget("image", path);
}

async function openBrowser(node) {
    const value = current(node);
    const selectedValue = value === NONE ? "" : value;
    const initialPath = node.properties._vlpImageDir || (selectedValue ? dirOf(selectedValue) : "") || (await lorasRoot());
    createFileBrowserModal(selectedValue, (selected, meta) => {
        pick(node, meta.absPath);
        openFolder(node, meta.dir);
    }, "input", {
        initialPath,
        selectedAbsPath: selectedValue,
        onSelectNone: () => pick(node, NONE),
        showUpTile: true,
        formatFileName: name => name.replace(/\.safetensors$/i, ""),
        thumbnailRatio: PORTRAIT_RATIO,
        thumbnailWidths: { grid: 180, icon: 110 },
        navKind: "lora",
        videoPreviews: true,
        allowedTypes: ["other"],
        filterTypeOptions: ["all", "other"],
        defaultFilter: "other",
    });
}

function step(node, direction) {
    const loras = node._fb.loras;
    if (loras.length < 2) return false;
    const index = loras.indexOf(current(node));
    const next = index < 0 ? (direction > 0 ? 0 : loras.length - 1) : (index + direction + loras.length) % loras.length;
    pick(node, loras[next]);
    return true;
}

// The LoRA list: the folder's LoRAs by name, the picked one kept even when
// it lives elsewhere.
function loraControl(node) {
    const fb = node._fb;
    const field = el("div", "fbui-field");
    const select = el("select", "fbui-select");
    select.addEventListener("change", () => pick(node, select.value));
    field.append(
        select,
        button("", { icon: ICONS.chevronLeft, title: "Previous LoRA (or press ← with the pointer over the node)", onClick: () => step(node, -1) }),
        button("", { icon: ICONS.chevronRight, title: "Next LoRA (or press → with the pointer over the node)", onClick: () => step(node, 1) }),
        button("", { icon: ICONS.folder, primary: true, title: "Browse for a LoRA", onClick: () => openBrowser(node) }),
    );
    let shown = "";
    return {
        element: field,
        sync() {
            const value = current(node);
            const values = [NONE, ...fb.loras];
            if (value && !values.includes(value)) values.push(value);
            const key = values.join("\n");
            if (key !== shown) {
                shown = key;
                select.replaceChildren(...values.map((item) => {
                    const option = el("option", "", displayName(sourceLabel(item, values)));
                    option.title = item;
                    option.value = item;
                    return option;
                }));
            }
            select.value = value || NONE;
            select.title = value || "No LoRA selected";
        },
    };
}

function picturePanel(node) {
    const fb = node._fb;
    const stage = el("div", "fbui-stage");
    fb.stage = stage;
    const empty = el("div", "fbui-stage-empty");
    const img = el("img");
    img.draggable = false;
    // Fit a centered portrait inside the resizable stage. Only crop the preview.
    stage.style.containerType = "size";
    const portrait = {
        width: `min(100%, 100cqh * ${PORTRAIT_RATIO})`,
        height: `min(100%, 100cqw / (${PORTRAIT_RATIO}))`,
        margin: "auto",
        objectFit: "cover",
        objectPosition: "center",
    };
    Object.assign(img.style, portrait);
    let shown;
    stage.append(img, empty);
    stage.style.cursor = "pointer";
    stage.title = "Click to browse for a LoRA";
    stage.addEventListener("click", () => openBrowser(node));
    return {
        element: stage,
        sync() {
            const path = fb.picture;
            const value = current(node);
            empty.textContent = value && value !== NONE ? "No preview beside this LoRA" : "Click to pick a LoRA";
            if (shown === path) return;
            empty.hidden = Boolean(path);
            shown = path;
            fb.stopPreview?.();
            fb.stopPreview = null;
            img.hidden = !path;
            if (!path) {
                img.removeAttribute("src");
                return;
            }
            img.onerror = () => {
                img.hidden = true;
                empty.hidden = false;
            };
            if (isVideoFile(path)) {
                img.src = previewFrameUrl(path, 720);
                fb.stopPreview = playOnHover(stage, path, portrait);
            } else {
                img.src = mediaFileUrl(path);
            }
        },
    };
}

// Keep the full file path available on hover.
function captionPanel(node) {
    const caption = el("div", "fbui-caption");
    return {
        element: caption,
        sync() {
            const value = current(node);
            const path = value && value !== NONE ? value : "";
            caption.textContent = path ? displayName(basenameOf(path)) : "—";
            caption.title = path;
        },
    };
}

// ← / → step through the folder while the pointer is over a picker.
let hovered = null;
function installArrowKeys() {
    window.addEventListener("keydown", (event) => {
        if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName ?? "") || event.target?.isContentEditable) return;
        if (!hovered?.graph || hovered.flags?.collapsed) return;
        if (!step(hovered, event.key === "ArrowRight" ? 1 : -1)) return;
        event.preventDefault();
        event.stopPropagation();
    }, true);
}

function setupNode(node) {
    node.properties ??= {};
    suppressCorePreview(node);
    const fb = { request: 0, loras: [], picture: null, configured: false };
    node._fb = fb;

    const imageWidget = findWidget(node, "image");
    chainCallback(imageWidget, "callback", (value) => {
        const clean = stripAnnotation(value);
        if (clean !== value) imageWidget.value = clean;
        showLora(node, clean);
    });

    fb.card = mountCard(node, {
        minWidth: MIN_WIDTH,
        rows: [
            { label: "LoRA", control: loraControl, widgets: ["image"] },
            { widget: "strength_model", label: "Strength" },
            { panel: picturePanel, grow: true, height: STAGE_MIN_HEIGHT },
            { panel: captionPanel, height: CAPTION_HEIGHT },
        ],
    });

    const card = fb.card.root;
    card.addEventListener("pointerenter", () => { hovered = node; });
    card.addEventListener("pointerleave", () => { if (hovered === node) hovered = null; });
    chainCallback(node, "onMouseEnter", () => { hovered = node; });
    chainCallback(node, "onMouseLeave", () => { if (hovered === node) hovered = null; });
    chainCallback(node, "onRemoved", () => {
        if (hovered === node) hovered = null;
        fb.request++;
        fb.stopPreview?.();
    });
    chainCallback(node, "onExecuted", () => showExecutedPicture(node));

    const restore = () => {
        const value = current(node);
        openFolder(node, node.properties._vlpImageDir || (value && value !== NONE ? dirOf(value) : ""));
        showLora(node, value);
    };
    chainCallback(node, "onConfigure", () => {
        fb.configured = true;
        restore();
    });
    queueMicrotask(() => {
        if (fb.configured) return;
        node.setSize([MIN_WIDTH, DEFAULT_HEIGHT]);
        restore();
    });
}

app.registerExtension({
    name: "FBnodes.VisualLoraPicker",
    setup() {
        installArrowKeys();
        installPortraitResize(app, NODE_NAME, MIN_WIDTH, STAGE_MIN_HEIGHT);
    },
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        hideInputsInDef(nodeData, ["image", "strength_model"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            setupNode(this);
        });
    },
});
