// What the review screens share (Save Image+, Video Review): the screen
// itself, the floating panel at its right and the countdown pill that pauses.
// Each workflow keeps its own pending reviews while another tab is active.
import { app } from "../../../scripts/app.js";
import { ICONS } from "../fbui/controls.js";
import { el } from "../fbui/dom.js";
import { ensureKitCss, FONT, RADIUS_CARD, T, themePackElement, Z_MODAL } from "../fbui/theme.js";

export const MARGIN = 20;
export const PANEL_WIDTH = 220;
const DING_URL = new URL("../audio/ding.mp3", import.meta.url).href;
const CSS_ID = "fbnodes-review-shell-css-v3";

export function ensureReviewCss() {
    ensureKitCss();
    if (document.getElementById(CSS_ID)) return;
    const style = document.createElement("style");
    style.id = CSS_ID;
    style.textContent = `
.fbnodes-review{position:fixed;overflow:hidden;z-index:${Z_MODAL};background:${T.overlay};font:12px ${FONT};color:${T.inkSoft};user-select:none}
.fbnodes-review-panel{position:absolute;right:${MARGIN}px;top:${MARGIN}px;width:${PANEL_WIDTH}px;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid ${T.plateEdge};border-radius:${RADIUS_CARD}px;background:${T.panel};box-shadow:0 12px 40px rgba(0,0,0,.6)}
.fbnodes-review-panel .title{color:${T.ink};font:600 13px ${FONT};overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.fbnodes-review-panel .count{color:${T.label};font-variant-numeric:tabular-nums}
.fbnodes-review-panel .count b{color:${T.ink}}
.fbnodes-review-panel .actions{display:flex;gap:6px}
.fbnodes-review-panel .actions .major{flex:2 1 0}
.fbnodes-review-panel .accept{width:100%;height:36px;font-size:13px}
.fbnodes-review-panel .actions:has(.accept) .fbui-btn{height:36px}
.fbnodes-review-panel .hint{color:${T.faint};font-size:11px;line-height:1.5}
.fbnodes-review-panel kbd{padding:0 4px;border-radius:3px;background:${T.fill};color:${T.label};font:600 10px ${FONT}}
.fbnodes-review-timer{display:flex;align-items:center;justify-content:center;gap:6px;height:26px;border:none;border-radius:999px;background:${T.brandSoft};color:${T.brandInk};font:600 11px ${FONT};font-variant-numeric:tabular-nums;cursor:pointer}
.fbnodes-review-timer:hover{background:${T.brandSoftHover}}
.fbnodes-review-timer.paused{background:${T.fill};color:${T.label}}
.fbnodes-review-timer.urgent{background:${T.warnSoft};color:${T.warnInk}}
.fbnodes-review-timer:disabled{cursor:default}
.fbnodes-review-bar{height:3px;border-radius:2px;background:${T.fill};overflow:hidden}
.fbnodes-review-bar>i{display:block;height:100%;background:${T.brand};transition:width 1s linear}
.fbnodes-review-bar.paused>i{background:${T.switchOff}}
.fbnodes-review-area{position:absolute;top:${MARGIN}px;bottom:${MARGIN}px;left:${MARGIN}px;right:${MARGIN * 2 + PANEL_WIDTH}px}
`;
    document.head.append(style);
}

export const formatTime = (seconds) => {
    const total = Math.max(0, Math.ceil(seconds));
    return total >= 60 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}` : `${total}s`;
};

function workflowId(workflow) {
    return workflow?.graph?.id ?? workflow?.activeState?.id ?? workflow?.initialState?.id;
}

function activeId() {
    return workflowId(app.extensionManager?.workflow?.activeWorkflow) ?? app.rootGraph?.id ?? app.graph?.id;
}

export function nodeTitle(detail, fallback) {
    const owner = app.extensionManager?.workflow?.openWorkflows?.find(w => workflowId(w) === detail.graph_id);
    let graph = owner?.graph ?? app.rootGraph ?? app.graph;
    const ids = String(detail.node_id).split(":");
    const lookup = id => graph?.getNodeById?.(id) ?? graph?.getNodeById?.(Number(id));
    for (const id of ids.slice(0, -1)) graph = lookup(id)?.subgraph;
    const node = lookup(ids.at(-1));
    return node?.title || fallback;
}

export const ding = () => new Audio(DING_URL).play().catch(() => {});

// The countdown: a pill that pauses and resumes it, and a bar that empties.
// countdown({ timeout, running(time), onPause(), onResume(seconds) })
//   -> { pill, bar, pause(), stop() }. A timeout of 0 never runs out.
export function countdown({ timeout, running, onPause, onResume, remind = false }) {
    const pill = el("button", "fbnodes-review-timer");
    pill.type = "button";
    const bar = el("div", "fbnodes-review-bar");
    const fill = el("i");
    bar.append(fill);
    let remaining = timeout;
    let paused = timeout === 0;
    let deadline = performance.now() + timeout * 1000;
    let nextReminder = remind ? performance.now() + 30000 : Infinity;
    const acknowledge = () => { nextReminder = Infinity; };

    function show() {
        if (timeout === 0) {
            pill.innerHTML = `${ICONS.timer}<span>No time limit</span>`;
            pill.disabled = true;
            bar.hidden = true;
            return;
        }
        pill.classList.toggle("paused", paused);
        pill.classList.toggle("urgent", !paused && remaining <= 10);
        bar.classList.toggle("paused", paused);
        pill.innerHTML = paused
            ? `${ICONS.play}<span>Paused · ${formatTime(remaining)} left</span>`
            : `${ICONS.pause}<span>${running(formatTime(remaining))}</span>`;
        pill.title = paused ? "Resume the countdown" : "Pause the countdown";
        fill.style.width = `${Math.max(0, Math.min(100, (remaining / timeout) * 100))}%`;
    }

    function pause() {
        if (paused) return;
        acknowledge();
        remaining = secondsLeft();
        paused = true;
        onPause();
        show();
    }

    pill.addEventListener("click", () => {
        if (!paused) return pause();
        paused = false;
        deadline = performance.now() + remaining * 1000;
        onResume(remaining);
        show();
    });
    // Background browser tabs can throttle timers. Keep pace with the server.
    const secondsLeft = () => Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
    const ticker = setInterval(() => {
        if (paused) return;
        remaining = secondsLeft();
        if (remaining > 0 && performance.now() >= nextReminder) {
            nextReminder = performance.now() + 30000;
            ding();
        }
        show();
    }, 1000);
    show();
    return { pill, bar, pause, acknowledge, stop: () => clearInterval(ticker) };
}

// Keep the workflow tabs clickable. Only the owning graph can see the
// review, play its clip or consume shortcuts. Its server timer keeps running.
export function mountReview(root, detail, { onKey, layout, visibility, acknowledge }) {
    themePackElement(root);
    root.hidden = true;
    document.body.append(root);
    const active = () => activeId() === detail.graph_id;
    const handleKey = event => {
        if (root.hidden || !active() || event.ctrlKey || event.metaKey || event.altKey) return;
        acknowledge?.();
        onKey(event);
    };
    const position = () => {
        if (root.hidden) return;
        const canvas = app.canvas?.canvas?.getBoundingClientRect();
        const tabs = document.querySelector(".workflow-tabs-container")?.getBoundingClientRect();
        const top = Math.max(canvas?.top ?? 0, tabs?.bottom ?? 0);
        Object.assign(root.style, {
            left: (canvas?.left ?? 0) + "px", top: top + "px",
            width: (canvas?.width ?? window.innerWidth) + "px",
            height: Math.max(0, (canvas?.bottom ?? window.innerHeight) - top) + "px",
        });
        layout();
    };
    const observer = new ResizeObserver(position);
    if (app.canvas?.canvas) observer.observe(app.canvas.canvas);
    const tabs = document.querySelector(".workflow-tabs-container");
    if (tabs) observer.observe(tabs);
    let frame;
    function sync() {
        const visible = active();
        if (root.hidden === visible) {
            root.hidden = !visible;
            if (visible) position();
            visibility?.(visible);
        }
        frame = requestAnimationFrame(sync);
    }
    document.addEventListener("keydown", handleKey, true);
    if (acknowledge) root.addEventListener("pointerdown", acknowledge, true);
    window.addEventListener("resize", position);
    sync();
    return () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
        document.removeEventListener("keydown", handleKey, true);
        window.removeEventListener("resize", position);
        root.remove();
    };
}

export function reviewQueue(open) {
    const queues = new Map();
    function show(detail) {
        // Review events are broadcast to all clients. A different browser's
        // graph must not open a dialog or start its reminder here.
        const workflows = app.extensionManager?.workflow?.openWorkflows;
        const id = detail.graph_id;
        if (!id || (id !== activeId() && !workflows?.some(w => workflowId(w) === id))) return;
        const queue = queues.get(id) ?? [];
        if (queue.some(item => item.request_id === detail.request_id)) return;
        queues.set(id, queue);
        const item = { request_id: detail.request_id };
        item.start = () => {
            item.close = open(detail, () => {
                if (queue[0] !== item) return;
                queue.shift();
                if (queue.length) queue[0].start();
                else queues.delete(id);
            });
        };
        queue.push(item);
        if (queue.length === 1) item.start();
    }
    function end(requestId) {
        for (const [id, queue] of queues) {
            const index = queue.findIndex(item => item.request_id === requestId);
            if (index === -1) continue;
            if (index > 0) queue.splice(index, 1);
            else queue[0].close();
            return index === 0 && id === activeId();
        }
        return false;
    }
    return { show, end };
}

// Requeue is only available from the originating tab.
export async function tryRequeuePrompt(originWorkflowId) {
    if (originWorkflowId !== activeId()) return false;
    if (typeof app?.queuePrompt === "function") {
        try {
            await app.queuePrompt(0);
            return true;
        } catch (error) {
            console.warn("[Review] queuePrompt failed:", error);
            return false;
        }
    }
    console.warn("[Review] Requeue requested but queuePrompt is unavailable on this frontend.");
    return false;
}
