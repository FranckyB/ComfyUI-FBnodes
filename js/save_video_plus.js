/**
 * Save Video+ (FBnodes): saves H.264 / H.265 with date tokens in the name
 * and plays what was saved: the node's own player, the still frame and a
 * system-player button for clips the browser cannot play, and a footnote
 * with the size and length.
 *
 * The face is one fbui card; the stock widgets stay hidden and hold every
 * saved value. The last result lives in a hidden serialized widget
 * (_fbSaveVideoLastResult, always the last one), so a reloaded workflow
 * shows it again.
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { mountCard } from "./fbui/card.js";
import { notifyChange, toast } from "./fbui/comfy.js";
import { button, helpBadge, ICONS } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub } from "./fbui/scrub.js";
import { findWidget, hideInputsInDef, hideWidget, suppressCorePreview } from "./fbui/widgets.js";
import { chip, chipRow, comboSelect, prefixControl } from "./common/save_rows.js";
import { CAPTION_HEIGHT } from "./fbui/theme.js";
import { installExecStart } from "./common/exec_start.js";

const NODE_NAME = "SaveVideoPlus";
const LAST_RESULT_WIDGET = "_fbSaveVideoLastResult";
const MIN_WIDTH = 380;
const STAGE_MIN_HEIGHT = 200;

// Filename tokens and saved data, shown from the title bar's "?".
const SAVE_VIDEO_HELP = [
    "Folder and Name understand:",
    ["%date%", "today's date: 26-11-22"],
    ["%time%", "the time now: 14-05-09"],
    ["%elapsed%", "time in seconds the run took"],
    ["%width% %height%", "the video size"],
    "ComfyUI's own keywords work too, such as %year% or %date:yyyy-MM-dd%.",
    "With Save and Data on, connect both latent and manager_data to embed the manager data in the .latent file. Connect Load Latent+ to Get Latent Components+ to retrieve the manager data.",
    "Connect one still per image input to save references in the latent. Get Latent Components+ restores each image at its original size and slot number.",
];

const first = (value) => (Array.isArray(value) ? value[0] : value);

const saving = (node) => findWidget(node, "save")?.value !== false;
const customEncoding = (node) => saving(node) && findWidget(node, "custom_encoding")?.value === true;

// Save, Data and Custom encoding; the last two grey out with Save off.
function outputControl(node, card) {
    const chips = [
        chip(node, card, "save", { text: "Save", icon: ICONS.save, title: "Lit: save to the output folder. Unlit: a preview only, in temp." }),
        chip(node, card, "save_latent", { text: "Data", icon: ICONS.tiles, active: () => saving(node), title: "Show data inputs and save the latent with manager data and reference images. Without a latent, save manager data as JSON." }),
        chip(node, card, "custom_encoding", { text: "Custom", icon: ICONS.film, active: () => saving(node), title: "Lit: encode with the codec, chroma and CRF below. Unlit: ComfyUI's own encoder, with the incoming video's settings." }),
    ];
    return { element: chipRow(...chips), sync: () => chips.forEach((item) => item.sync()) };
}

// Codec, chroma and CRF on one line, as Save Image+'s Format row.
function encodingControl(node, card) {
    const codec = comboSelect(node, card, "codec", { title: "Codec", labels: { h264: "H.264", h265: "H.265" } });
    const chroma = comboSelect(node, card, "chroma", { title: "Chroma subsampling", labels: { yuv420: "4:2:0", yuv422: "4:2:2", yuv444: "4:4:4" } });
    const options = findWidget(node, "crf")?.options ?? {};
    const crf = makeScrub({
        value: 0, min: options.min ?? 0, max: options.max ?? 51, step: 1, decimals: 0, unit: "crf",
        title: "Quality: lower is better and larger.",
        onChange: (value) => card.setWidget("crf", value, { settle: false }),
        onSettle: notifyChange,
    });
    return {
        element: chipRow(codec, chroma, crf.root),
        sync() {
            codec.sync();
            chroma.sync();
            crf.set(Number(findWidget(node, "crf")?.value) || 0);
        },
    };
}

// The on-node player: Autoplay, and Preview (a browser-playable copy, for
// what the browser cannot play: the auto encoder's or H.265 output).
function playerControl(node, card) {
    const chips = [
        chip(node, card, "auto_play", { text: "Autoplay", icon: ICONS.play, title: "Lit: the video plays on the node as soon as it is shown." }),
        chip(node, card, "browser_compat", {
            text: "Preview", icon: ICONS.eye,
            active: () => saving(node) && (!customEncoding(node) || findWidget(node, "codec")?.value === "h265"),
            title: "Lit: a clip the browser cannot play gets an H.264 copy for the node's player.",
        }),
    ];
    return { element: chipRow(...chips), sync: () => chips.forEach((item) => item.sync()) };
}

// ---------------------------------------------------------------- result

// The last result: { path, needsExternal, preview: { filename, subfolder, type } }.
function readResult(node) {
    try {
        const parsed = JSON.parse(findWidget(node, LAST_RESULT_WIDGET)?.value || "null");
        return typeof parsed?.path === "string" && parsed.path ? parsed : null;
    } catch {
        return null;
    }
}

// Runs started since the page loaded. ComfyUI hands a node its last output
// again when its workflow tab is shown; only a result from a run started
// since the node last showed one is new (Autoplay plays it).
let runsStarted = 0;
api.addEventListener("execution_start", () => { runsStarted += 1; });

function setResult(node, payload) {
    const path = first(payload?.saved_video_path);
    if (typeof path !== "string") return false;
    if (node._fb.lastPayload === payload) return true;
    const preview = first(payload?.images);
    const result = {
        path,
        needsExternal: Boolean(first(payload?.needs_external_player)),
        preview: preview?.filename ? { filename: preview.filename, subfolder: preview.subfolder || "", type: preview.type || "output" } : null,
    };
    node._fb.lastPayload = payload;
    findWidget(node, LAST_RESULT_WIDGET).value = JSON.stringify(result);
    const fresh = node._fb.runsSeen !== runsStarted;
    node._fb.runsSeen = runsStarted;
    node._fb.show(result, { fresh });
    return true;
}

// Background tabs can defer media loading, so only time the browser's
// attempt while the page is visible.
function visibleTimeout(callback, delay) {
    let timer;
    const update = () => {
        clearTimeout(timer);
        timer = document.hidden ? undefined : setTimeout(callback, delay);
    };
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", update);
    };
}

function viewUrl(result) {
    const preview = result.preview;
    if (preview?.filename) {
        return api.apiURL(`/view?${new URLSearchParams({ filename: preview.filename, type: preview.type, subfolder: preview.subfolder })}`);
    }
    return "";
}

async function openInPlayer(node) {
    const path = readResult(node)?.path;
    if (!path) return;
    try {
        const response = await api.fetchApi("/fbnodes/open-in-player", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path }),
        });
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(body.error || `Request failed (${response.status})`);
        }
    } catch (error) {
        toast(`Could not open the system player: ${error.message}`, { severity: "warn" });
    }
}

// ---------------------------------------------------------------- panels

function stagePanel(node) {
    const fb = node._fb;
    const stage = el("div", "fbui-stage");
    const empty = el("div", "fbui-stage-empty");
    const tools = el("div", "fbui-stage-tools");
    const player = button("", { icon: ICONS.open, small: true, title: "Open in the system player", onClick: () => openInPlayer(node) });
    player.classList.add("open-preview");
    tools.append(player);
    const notice = el("div", "fbui-stage-empty");
    notice.style.cssText = "inset:auto 0 0 0;padding:8px;background:rgba(10,12,15,.78);pointer-events:auto;gap:6px";
    notice.append(
        el("span", "", "This video can't play in the browser."),
        button("Open in system player", { small: true, icon: ICONS.play, onClick: () => openInPlayer(node) }),
    );
    stage.append(empty, tools);
    let media = null;
    let cancelTimeout = () => {};
    chainCallback(node, "onRemoved", () => cancelTimeout());

    // A still of the saved file (decoded by the backend) for a clip the
    // browser cannot play. A file that is gone (temp is cleared when ComfyUI
    // restarts) says so instead of showing a broken picture.
    const showStill = (result) => {
        cancelTimeout();
        media?.remove();
        const still = el("img");
        media = still;
        still.draggable = false;
        still.src = api.apiURL(`/fbnodes/video-frame?${new URLSearchParams({ filename: result.path, position: "0" })}`);
        still.addEventListener("load", () => {
            if (media !== still) return;
            fb.size = [still.naturalWidth, still.naturalHeight];
            fb.card.refresh();
        });
        still.addEventListener("error", () => {
            if (media !== still) return;
            still.remove();
            media = null;
            notice.remove();
            fb.gone = true;
            empty.textContent = "This video is no longer available";
            empty.hidden = false;
            fb.card.refresh();
        });
        stage.prepend(still);
        stage.append(notice);
    };

    fb.show = (result, { fresh = false } = {}) => {
        cancelTimeout();
        fb.result = result;
        fb.gone = false;
        fb.size = null;
        fb.duration = 0;
        media?.remove();
        media = null;
        notice.remove();
        empty.textContent = "Run the workflow to see the saved video";
        empty.hidden = Boolean(result);
        if (result) {
            const url = viewUrl(result);
            if (!url) showStill(result);
            else {
                // The backend flags clips Chrome cannot play (H.265, 4:2:2, 4:4:4)
                // without a preview copy; others, as Firefox, may: the browser
                // tries, and the still with the notice comes only if it fails
                // (an error, no picture, or nothing loaded within 3 s).
                const video = el("video");
                media = video;
                Object.assign(video, { controls: true, loop: true, playsInline: true, preload: "metadata", src: url });
                const fail = () => {
                    if (media === video) showStill(result);
                };
                cancelTimeout = result.needsExternal ? visibleTimeout(fail, 3000) : () => {};
                video.addEventListener("loadedmetadata", () => {
                    if (media !== video) return;
                    cancelTimeout();
                    // Audio decoded but not the picture.
                    if (!video.videoWidth) return fail();
                    fb.size = [video.videoWidth, video.videoHeight];
                    fb.duration = video.duration;
                    fb.card.refresh();
                });
                video.addEventListener("error", () => {
                    if (media !== video) return;
                    cancelTimeout();
                    fail();
                });
                // A new result plays by itself when Autoplay is on; muted if the
                // browser refuses sound without a click.
                if (fresh && findWidget(node, "auto_play")?.value !== false) {
                    video.addEventListener("loadeddata", () => {
                        if (media !== video) return;
                        video.play().catch(() => {
                            if (media !== video) return;
                            video.muted = true;
                            video.play().catch(() => {});
                        });
                    }, { once: true });
                }
                stage.prepend(video);
            }
        }
        fb.card.refresh();
    };

    return {
        element: stage,
        sync() {
            player.hidden = !fb.result || fb.gone;
        },
    };
}

function captionPanel(node) {
    const fb = node._fb;
    const caption = el("div", "fbui-caption");
    return {
        element: caption,
        sync() {
            const parts = [];
            if (fb.size?.[0]) parts.push(`${fb.size[0]} × ${fb.size[1]}`);
            if (fb.duration > 0) parts.push(`${fb.duration.toFixed(fb.duration < 10 ? 2 : 1)} s`);
            caption.textContent = parts.join(" · ") || "—";
            caption.title = fb.result?.path ?? "";
        },
    };
}

// ---------------------------------------------------------------- node

function executionNode(graph, id) {
    const key = String(id);
    for (let end = key.indexOf(":"); end !== -1; end = key.indexOf(":", end + 1)) {
        const host = graph?.getNodeById?.(key.slice(0, end));
        if (host?.subgraph) {
            const node = executionNode(host.subgraph, key.slice(end + 1));
            if (node) return node;
        }
    }
    return graph?.getNodeById?.(key) ?? null;
}

function routeResult(detail) {
    if (detail.node == null || detail.output?.saved_video_path === undefined) return;
    const workflowId = detail.workflow_id;
    const workflows = app.extensionManager?.workflow?.openWorkflows;
    const matches = workflowId && Array.isArray(workflows)
        ? workflows.filter((workflow) => (workflow.activeState?.id ?? workflow.initialState?.id) === workflowId)
        : [];
    if (matches.length !== 1) {
        console.warn("[SaveVideoPlus] Could not identify the workflow for a video result.", { workflowId, node: detail.node });
        return;
    }
    const node = executionNode(matches[0].graph, detail.node);
    if (node?.type !== NODE_NAME || !node._fb) {
        console.warn("[SaveVideoPlus] Could not find the save-video node for a video result.", { workflowId, node: detail.node });
        return;
    }
    setResult(node, detail.output);
}

// Older workflows restore the former STRING socket alongside the current
// definition. Wait for links to be restored so LiteGraph updates both ends.
function migrateMetadataInput(node) {
    const index = node.inputs?.findIndex(input => input.name === "metadata") ?? -1;
    if (index < 0) return;
    if (node.inputs.some(input => input.name === "manager_data")) {
        node.removeInput(index);
        return;
    }
    // Some imports restore only the saved sockets. Keep the original slot.
    const input = node.inputs[index];
    if (input.link != null) node.disconnectInput(index);
    input.name = "manager_data";
    input.type = "MANAGER_DATA";
    delete input.label;
    delete input.localized_name;
    delete input.widget;
}

// Keep one spare image socket while Data is enabled. When disabled, keep
// the linked prefix so no existing references are disconnected or reordered.
function syncReferenceInputs(node) {
    if (!node.inputs || !node.addInput) return;
    const data = findWidget(node, "save_latent");
    const enabled = data?.value === true || node.inputs.some(input => input.name === "save_latent" && input.link != null);
    const inputs = new Map(node.inputs.map(input => [input.name, input]));
    const slots = [inputs.get("latent"), inputs.get("manager_data")];
    for (const [name, input] of inputs) {
        const match = /^image_([1-9]\d*)$/.exec(name);
        if (match) slots[Number(match[1]) + 1] = input;
    }
    const last = slots.reduce((max, slot, i) => slot?.link == null ? max : i + 1, 0);
    const count = enabled ? Math.max(3, last + 1) : last;
    const shape = slots.find(Boolean)?.shape ?? node._fb?.dataShape;
    if (node._fb && shape != null) node._fb.dataShape = shape;
    for (let i = slots.length - 1; i >= count; i--) {
        if (slots[i]) node.removeInput(node.inputs.indexOf(slots[i]));
    }
    for (let i = 0; i < count; i++) {
        if (slots[i]) continue;
        const [name, type] = i === 0 ? ["latent", "LATENT"]
            : i === 1 ? ["manager_data", "MANAGER_DATA"] : [`image_${i - 1}`, "IMAGE"];
        node.addInput(name, type, { shape });
    }
}

function setupNode(node) {
    node.properties ??= {};
    suppressCorePreview(node);
    const fb = { result: null, gone: false, size: null, duration: 0, runsSeen: runsStarted };
    node._fb = fb;

    // The last result, saved with the workflow; created last so it stays the
    // last saved value, as in every earlier version of the node.
    let lastResult = findWidget(node, LAST_RESULT_WIDGET);
    if (!lastResult) {
        lastResult = node.addWidget("text", LAST_RESULT_WIDGET, "", null, { serialize: true });
        lastResult.serialize = true;
    }
    hideWidget(lastResult);
    hideWidget(findWidget(node, "exec_start"));
    hideWidget(findWidget(node, "recipe_format"));

    fb.card = mountCard(node, {
        minWidth: MIN_WIDTH,
        rows: [
            { group: "options", label: "Options" },
            { label: "Folder", control: prefixControl(0, { name: "vid" }), widgets: ["filename_prefix"], group: "options" },
            { label: "Name", control: prefixControl(1, { name: "vid" }), group: "options" },
            { label: "Output", control: outputControl, widgets: ["save", "save_latent", "custom_encoding", "recipe_format"], group: "options" },
            { label: "Encoding", control: encodingControl, widgets: ["codec", "chroma", "crf"], group: "options", when: (_values, n) => customEncoding(n) },
            { label: "Player", control: playerControl, widgets: ["auto_play", "browser_compat"], group: "options" },
            { panel: stagePanel, grow: true, height: STAGE_MIN_HEIGHT },
            { panel: captionPanel, height: CAPTION_HEIGHT },
        ],
    });
    helpBadge(node, SAVE_VIDEO_HELP);

    const refreshInputs = () => queueMicrotask(() => syncReferenceInputs(node));
    const dataWidget = findWidget(node, "save_latent");
    if (dataWidget) chainCallback(dataWidget, "callback", refreshInputs);
    chainCallback(node, "onConnectionsChange", refreshInputs);
    chainCallback(node, "onConfigure", refreshInputs);
    refreshInputs();
    chainCallback(node, "onExecuted", (message) => setResult(node, message));
    chainCallback(node, "onConfigure", () => {
        queueMicrotask(() => migrateMetadataInput(node));
        // A workflow saved with the canvas face's Controls open opens Options.
        if (node.properties._saveVideoControlsExpanded && node.properties.fbui_open_options === undefined) node.properties.fbui_open_options = true;
        // Older workflows stored the preview immediately after custom_encoding.
        const format = findWidget(node, "recipe_format");
        if (format && !["Embed in latent", "Separate JSON"].includes(format.value)) {
            if (typeof format.value === "string") findWidget(node, LAST_RESULT_WIDGET).value = format.value;
            format.value = "Embed in latent";
        }
        const encoding = findWidget(node, "custom_encoding");
        // The frontend's widgets_values migration (for socket-only inputs:
        // metadata) drops exec_start's saved value when the counts happen to
        // match, shifting the rest left: exec_start, always a string, gets
        // Encoding's boolean and Encoding gets the last result. Shift back.
        const execStart = findWidget(node, "exec_start");
        if (encoding && typeof execStart?.value === "boolean") {
            if (typeof encoding.value === "string") findWidget(node, LAST_RESULT_WIDGET).value = encoding.value;
            encoding.value = execStart.value;
            execStart.value = "";
        }
        // Saved before Encoding existed: values restore by position, so the
        // last result landed in Encoding. Those workflows chose their own
        // codec, so they stay custom.
        if (encoding && typeof encoding.value !== "boolean") {
            findWidget(node, LAST_RESULT_WIDGET).value = typeof encoding.value === "string" ? encoding.value : "";
            encoding.value = true;
        }
        hideWidget(findWidget(node, LAST_RESULT_WIDGET));
        fb.show(readResult(node));
    });
    queueMicrotask(() => {
        if (!fb.result) fb.show(readResult(node));
    });
}

app.registerExtension({
    name: "FBnodes.SaveVideoPlus",
    setup() {
        installExecStart();
        api.addEventListener("executed", (event) => routeResult(event.detail ?? {}));
    },
    loadedGraphNode(node) {
        if (node.type === NODE_NAME) migrateMetadataInput(node);
    },
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        hideInputsInDef(nodeData, ["filename_prefix", "codec", "chroma", "crf", "save", "save_latent", "browser_compat", "auto_play", "exec_start", "custom_encoding", "recipe_format"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            setupNode(this);
        });
    },
});
