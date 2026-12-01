/**
 * Video Review (FBnodes): the run pauses on the decoded clip, which fills the
 * screen with the review panel beside it. Proceed lets the run go on, Cancel
 * stops it, Requeue stops it and queues the workflow again. When the node's
 * timer runs out its timeout action (proceed or cancel) happens.
 *
 * Space plays / pauses, ← / → step a frame, Enter proceeds. The node's face
 * is one fbui card; its stock widgets stay hidden and hold the values.
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { mountCard } from "./fbui/card.js";
import { toast } from "./fbui/comfy.js";
import { button } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { findWidget, hideInputsInDef, widgetLinked } from "./fbui/widgets.js";
import { countdown, ding, ensureReviewCss, installWorkflowTabMemory, nodeTitle, rememberActiveWorkflowTab, reviewQueue, tryRequeuePrompt } from "./common/review.js";

const NODE_NAME = "LTXReview";
const CSS_ID = "fbnodes-video-review-css-v1";

function ensureVideoReviewCss() {
    ensureReviewCss();
    if (document.getElementById(CSS_ID)) return;
    const style = document.createElement("style");
    style.id = CSS_ID;
    style.textContent = `
.fbnodes-review-video{width:100%;height:100%;object-fit:contain;display:block;background:#000}
`;
    document.head.append(style);
}

async function answer(requestId, body) {
    try {
        const response = await api.fetchApi("/fbnodes/ltx-review/decision", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ request_id: requestId, ...body }),
        });
        return response.ok;
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------- screen

// Opens the review for `detail`; done() hands the screen to the next one.
// Returns the function that closes it.
function showReview(detail, done) {
    // The sampler preview keeps its own loop. Hold it while this player is up.
    window.dispatchEvent(new CustomEvent("fbnodes-pause-latent-preview"));
    ensureVideoReviewCss();
    const requestId = String(detail.request_id);
    const timeout = Math.max(0, Number(detail.timeout) || 0);
    const fps = Number(detail.fps) || 24;
    const proceeds = detail.on_timeout !== "cancel";
    let finished = false;

    const root = el("div", "fbnodes-review");
    const area = el("div", "fbnodes-review-area");
    const video = el("video", "fbnodes-review-video");
    Object.assign(video, { controls: true, loop: true, autoplay: true, playsInline: true, src: detail.video_url || "" });
    area.append(video);

    const panel = el("div", "fbnodes-review-panel");
    const title = el("div", "title", nodeTitle(detail.node_id, "Video Review"));
    const count = el("div", "count", "—");
    video.addEventListener("loadedmetadata", () => {
        count.innerHTML = `<b>${video.videoWidth} × ${video.videoHeight}</b> · ${video.duration.toFixed(2)} s · ${Math.round(video.duration * fps)} frames`;
    });
    const timer = countdown({
        timeout,
        running: (time) => `${proceeds ? "Proceeding" : "Cancelling"} in ${time}`,
        onPause: () => answer(requestId, { action: "pause" }),
        onResume: (seconds) => answer(requestId, { action: "resume", seconds }),
    });
    // Requeue (2/3) and Cancel (1/3) on one line, Proceed big beneath them.
    const requeue = button("Requeue", { grow: true, title: "Stop the run and queue the workflow again", onClick: requeueRun });
    requeue.classList.add("major");
    const cancel = button("Cancel", { grow: true, title: "Stop the run here", onClick: () => decide("cancel") });
    const actions = el("div", "actions");
    actions.append(requeue, cancel);
    const proceed = button("Proceed", { primary: true, title: "Let the run go on (Enter)", onClick: () => decide("proceed") });
    proceed.classList.add("accept");
    const hint = el("div", "hint");
    hint.innerHTML = "<kbd>Space</kbd> play / pause · <kbd>←</kbd><kbd>→</kbd> frame · <kbd>Enter</kbd> proceed";
    panel.append(title, count, timer.pill, timer.bar, actions, proceed, hint);
    root.append(area, panel);
    document.body.append(root);

    function close() {
        timer.stop();
        document.removeEventListener("keydown", onKey, true);
        video.pause();
        video.removeAttribute("src");
        video.load();
        root.remove();
        done();
    }

    async function decide(decision) {
        if (finished) return;
        finished = true;
        cancel.disabled = proceed.disabled = requeue.disabled = true;
        if (!(await answer(requestId, { decision }))) toast("This review had already ended.", { severity: "warn" });
        close();
    }

    async function requeueRun() {
        if (finished) return;
        timer.pause();
        if (!(await tryRequeuePrompt(String(detail.graph_id || "").trim()))) {
            toast("Could not switch to the workflow this review came from: open its tab, then press Requeue again.", { severity: "warn" });
            return;
        }
        decide("requeue");
    }

    function onKey(event) {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const key = event.key;
        let handled = true;
        if (key === " ") {
            if (video.paused) video.play().catch(() => {});
            else video.pause();
        } else if (key === "ArrowLeft" || key === "ArrowRight") {
            video.pause();
            video.currentTime = Math.max(0, Math.min(video.duration || 0, video.currentTime + (key === "ArrowRight" ? 1 : -1) / fps));
        } else if (key === "Enter") proceed.click();
        else handled = false;
        // Keys never reach the canvas while the review is up.
        event.stopPropagation();
        if (handled) event.preventDefault();
    }
    document.addEventListener("keydown", onKey, true);

    ding();
    return close;
}

const reviews = reviewQueue(showReview);

// ---------------------------------------------------------------- vae sockets

const VAE_INPUTS = ["video_vae", "audio_vae"];

function previewAvailable() {
    return app.ui?.settings?.getSettingValue?.("FBnodes.LatentPreview") !== false;
}

function nodeUsesPreview(node) {
    if (!previewAvailable()) return false;
    const widget = findWidget(node, "use_preview");
    return widget ? widget.value !== false : true;
}

// The canvas skips a socket that points at a widget, and drops it from the
// node's height. The link stays on the slot. Showing the socket clears that
// binding outright: putting an old widget back leaves Video VAE hidden until
// the node is rebuilt.
function hideSocket(input, mark) {
    if (input.widget?.name !== mark) input.widget = { name: mark };
    input.pos = undefined;
    if (!input._fbDraw) {
        input._fbDraw = input.draw;
        input.draw = () => {};
    }
    if (typeof input.drawCollapsed === "function" && !input._fbDrawCollapsed) {
        input._fbDrawCollapsed = input.drawCollapsed;
        input.drawCollapsed = () => {};
    }
}

function showSocket(input) {
    input.widget = undefined;
    input.widgetId = undefined;
    input._widget = undefined;
    input.pos = undefined;
    delete input._fbWidget;
    if (input._fbDraw) input.draw = input._fbDraw;
    delete input._fbDraw;
    if (input._fbDrawCollapsed) input.drawCollapsed = input._fbDrawCollapsed;
    delete input._fbDrawCollapsed;
}

function relayoutSockets(node) {
    node._widgetSlotsDirty = true;
    try { node._setConcreteSlots?.(); } catch { /* arranged on the next draw */ }
    try { node.arrange?.(); } catch { /* arranged on the next draw */ }
    const size = node.computeSize?.();
    if (Array.isArray(size) && node.size) node.setSize?.([Math.max(node.size[0], size[0]), size[1]]);
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
}

function applyVaeSockets(node) {
    if ((node?.comfyClass || node?.type) !== NODE_NAME) return;
    const hide = nodeUsesPreview(node);
    for (const name of VAE_INPUTS) {
        const input = node.inputs?.find((slot) => slot?.name === name);
        if (!input) continue;
        if (hide) hideSocket(input, `__fb_${name}`);
        else showSocket(input);
    }
    relayoutSockets(node);
    // Vue measures slot rows after the bindings change. One more pass places both.
    requestAnimationFrame(() => relayoutSockets(node));
}

function applyVaeSocketsAll() {
    const seen = new Set();
    const visit = (graph) => {
        if (!graph || seen.has(graph)) return;
        seen.add(graph);
        for (const node of graph._nodes || graph.nodes || []) {
            if (!node) continue;
            applyVaeSockets(node);
            if (node.subgraph) visit(node.subgraph);
        }
    };
    visit(app.graph);
}

// ---------------------------------------------------------------- node

app.registerExtension({
    name: "FBnodes.VideoReview",

    afterConfigureGraph() {
        rememberActiveWorkflowTab();
        applyVaeSocketsAll();
    },

    setup() {
        installWorkflowTabMemory();
        window.addEventListener("fbnodes-latent-preview-enabled", () => {
            const seen = new Set();
            const visit = (graph) => {
                if (!graph || seen.has(graph)) return;
                seen.add(graph);
                for (const node of graph._nodes || graph.nodes || []) {
                    if (!node) continue;
                    const preview = (node.comfyClass || node.type) === NODE_NAME ? findWidget(node, "use_preview") : null;
                    preview?.callback?.(preview.value);
                    if (node.subgraph) visit(node.subgraph);
                }
            };
            visit(app.graph);
            applyVaeSocketsAll();
        });
        api.addEventListener("fbnodes.ltx_review.request", (event) => {
            rememberActiveWorkflowTab();
            const detail = event.detail ?? {};
            if (detail.request_id) reviews.show(detail);
        });
        // The run ended the review itself: timed out, or the queue was cancelled.
        api.addEventListener("fbnodes.ltx_review.review_done", (event) => {
            const { request_id: requestId, outcome, on_timeout: onTimeout } = event.detail ?? {};
            if (!reviews.end(requestId)) return;
            if (outcome === "timeout") toast(onTimeout === "cancel" ? "Review timed out: the run was cancelled." : "Review timed out: the run went on.");
            else if (outcome === "interrupted") toast("Review cancelled with the run.", { severity: "warn" });
        });
    },

    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        hideInputsInDef(nodeData, ["fps", "timeout", "on_timeout", "enable", "use_preview"]);
        // A linked Review is only known at run time: its settings stay shown.
        const reviewing = (values, node) => values.enable !== false || widgetLinked(node, "enable");
        const onTimeout = (values, node) => reviewing(values, node) && (Number(values.timeout) > 0 || widgetLinked(node, "timeout"));
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            mountCard(this, {
                minWidth: 260,
                rows: [
                    { widget: "enable", label: "Review" },
                    { widget: "use_preview", label: "Use Preview VAE", title: "Uses Latent Preview's VAE", when: reviewing, frozen: () => !previewAvailable() },
                    { widget: "fps", label: "FPS", when: reviewing },
                    { widget: "timeout", label: "Timeout", suffix: "s", title: "Seconds to wait for your decision (0 = until you decide)", when: reviewing },
                    { widget: "on_timeout", label: "Then", kind: "segment", labels: { proceed: "proceed", cancel: "cancel" }, title: "What happens when the timer runs out", when: onTimeout },
                ],
            });
            const preview = findWidget(this, "use_preview");
            if (preview) chainCallback(preview, "callback", () => applyVaeSockets(this));
            applyVaeSockets(this);
        });
    },
});
