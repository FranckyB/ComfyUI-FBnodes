/**
 * Video Review (FBnodes): the run pauses on a clip in its workflow tab.
 * The review panel sits beside it. Proceed lets the run go on, Cancel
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
import { RADIUS_CARD, T } from "./fbui/theme.js";
import { countdown, ensureReviewCss, MARGIN, mountReview, PANEL_WIDTH, nodeTitle, reviewQueue, tryRequeuePrompt } from "./common/review.js";

const NODE_NAME = "LTXReview";
const CSS_ID = "fbnodes-video-review-css-v2";

function ensureVideoReviewCss() {
    ensureReviewCss();
    if (document.getElementById(CSS_ID)) return;
    const style = document.createElement("style");
    style.id = CSS_ID;
    style.textContent = `
.fbnodes-review.clip{background:${T.shade}}
.fbnodes-review.clip:not([hidden]){display:flex;align-items:center;justify-content:center;gap:${MARGIN}px}
.fbnodes-review.clip.stacked{flex-direction:column}
.fbnodes-review.clip .fbnodes-review-panel{position:static;flex:none;max-height:100%;overflow:auto}
.fbnodes-review-video{display:block;object-fit:contain;background:${T.plate};border-radius:${RADIUS_CARD}px;box-shadow:0 0 0 1px ${T.plateEdge}}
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

// Keep native pixels for larger clips. For drafts aim for an 800px long
// edge, allowing 768px (e.g. 384 x 2) to avoid an unnecessary extra step.
function reviewScale(width, height, availableWidth, availableHeight) {
    const edge = Math.max(width, height);
    const target = Math.max(Math.ceil(768 / edge), Math.round(800 / edge));
    const fit = Math.min(availableWidth / width, availableHeight / height);
    if (fit >= target) return target;
    return Math.floor(fit) * edge >= 768 ? Math.floor(fit) : fit;
}

// ---------------------------------------------------------------- screen

// Opens the review for `detail`; done() hands the screen to the next one.
// Returns the function that closes it.
function showReview(detail, done) {
    ensureVideoReviewCss();
    const requestId = String(detail.request_id);
    const timeout = Math.max(0, Number(detail.timeout) || 0);
    const fps = Number(detail.fps) || 24;
    const proceeds = detail.on_timeout !== "cancel";
    let finished = false;

    const root = el("div", "fbnodes-review clip");
    const video = el("video", "fbnodes-review-video");
    Object.assign(video, { controls: true, loop: true, playsInline: true });

    const panel = el("div", "fbnodes-review-panel");
    const title = el("div", "title", detail.batch_label || nodeTitle(detail, "Video Review"));
    const count = el("div", "count", "—");
    function layout() {
        const stacked = root.clientWidth < PANEL_WIDTH + 3 * MARGIN + 300;
        root.classList.toggle("stacked", stacked);
        if (!video.videoWidth || !video.videoHeight) return;
        const width = root.clientWidth - 2 * MARGIN - (stacked ? 0 : PANEL_WIDTH + MARGIN);
        const height = root.clientHeight - 2 * MARGIN - (stacked ? panel.offsetHeight + MARGIN : 0);
        const scale = reviewScale(video.videoWidth, video.videoHeight, Math.max(1, width), Math.max(1, height));
        video.style.width = video.videoWidth * scale + "px";
        video.style.height = video.videoHeight * scale + "px";
    }
    video.addEventListener("loadedmetadata", () => {
        if (!root.hidden) layout();
        count.innerHTML = `<b>${video.videoWidth} × ${video.videoHeight}</b> · ${video.duration.toFixed(2)} s · ${Math.round(video.duration * fps)} frames`;
    });
    const timer = countdown({
        timeout,
        running: (time) => `${proceeds ? "Proceeding" : "Cancelling"} in ${time}`,
        onPause: () => answer(requestId, { action: "pause" }),
        onResume: (seconds) => answer(requestId, { action: "resume", seconds }),
    });
    // Requeue (2/3) and Cancel (1/3) on one line, Proceed big beneath them.
    const requeue = button("Requeue", { grow: true, title: detail.batch_label ? "Retry this clip with a new seed" : "Stop the run and queue the workflow again", onClick: requeueRun });
    requeue.classList.add("major");
    const cancel = button("Cancel", { grow: true, title: "Stop the run here", onClick: () => decide("cancel") });
    const actions = el("div", "actions");
    actions.append(requeue, cancel);
    const proceed = button(detail.batch_label ? "Approve" : "Proceed", { primary: true, title: "Let the run go on (Enter)", onClick: () => decide("proceed") });
    proceed.classList.add("accept");
    const hint = el("div", "hint");
    hint.innerHTML = "<kbd>Space</kbd> play / pause · <kbd>←</kbd><kbd>→</kbd> frame · <kbd>Enter</kbd> proceed";
    panel.append(title, count, timer.pill, timer.bar, actions, proceed, hint);
    root.append(video, panel);

    function close() {
        if (!root.isConnected) return;
        finished = true;
        timer.stop();
        video.pause();
        video.removeAttribute("src");
        video.load();
        unmount();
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
        if (detail.batch_label) return decide("requeue");
        timer.pause();
        if (!(await tryRequeuePrompt(String(detail.graph_id || "").trim()))) {
            toast("Could not requeue this workflow. Try again in its tab.", { severity: "warn" });
            return;
        }
        decide("requeue");
    }

    function onKey(event) {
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
    let resumePlayback = true;
    function visibility(visible) {
        if (!visible) {
            resumePlayback = !video.paused;
            video.pause();
            return;
        }
        if (!video.hasAttribute("src")) video.src = detail.video_url || "";
        if (resumePlayback) video.play().catch(() => {});
    }
    const unmount = mountReview(root, detail, { onKey, layout, visibility });

    return close;
}

const reviews = reviewQueue(showReview);

// ---------------------------------------------------------------- vae sockets

const VAE_INPUTS = ["video_vae", "audio_vae"];

function previewAvailable() {
    return app.ui?.settings?.getSettingValue?.("FBnodes.LatentPreview") !== false;
}

function showSocket(input) {
    // Older workflows saved our synthetic widget binding on hidden VAE sockets.
    if (input.widget?.name === `__fb_${input.name}`) {
        delete input.widget;
        delete input.widgetId;
        delete input._widget;
        delete input._fbWidget;
    }
    input.pos = undefined;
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
    for (const name of VAE_INPUTS) {
        const input = node.inputs?.find((slot) => slot?.name === name);
        if (!input) continue;
        showSocket(input);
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
        applyVaeSocketsAll();
    },

    setup() {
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
            chainCallback(this, "onConfigure", () => applyVaeSockets(this));
            applyVaeSockets(this);
        });
    },
});
