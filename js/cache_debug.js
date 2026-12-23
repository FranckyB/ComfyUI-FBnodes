import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { el } from "./fbui/dom.js";

const SETTING = "FBnodes.CacheDebug";

// Prompts waiting for their execution_cached message, keyed by prompt id.
const pending = new Map();
// The last prompt we compared against, so a miss can name the input that moved.
let previous = null;

function debugOn() {
    try {
        return app.ui?.settings?.getSettingValue?.(SETTING) === true;
    } catch {
        return false;
    }
}

function clone(value) {
    if (value == null || typeof value !== "object") return value;
    try { return structuredClone(value); } catch { /* a live widget value falls through */ }
    try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function snapshot(prompt) {
    const nodes = new Map();
    for (const [id, node] of Object.entries(prompt || {})) {
        if (!node || typeof node !== "object") continue;
        nodes.set(String(id), {
            class_type: node.class_type || "",
            inputs: clone(node.inputs && typeof node.inputs === "object" ? node.inputs : {}),
        });
    }
    return nodes;
}

function parentIds(inputs) {
    const ids = [];
    for (const value of Object.values(inputs || {})) {
        if (!Array.isArray(value) || value.length !== 2) continue;
        const slot = value[1];
        if (typeof slot !== "number" || !Number.isInteger(slot)) continue;
        if (typeof value[0] !== "string" && typeof value[0] !== "number") continue;
        ids.push(String(value[0]));
    }
    return ids;
}

// A run starts at a node that was not cached while every node feeding it was.
function cacheRoots(nodes, cachedIds) {
    const cached = new Set([...cachedIds].map(String));
    const missed = [...nodes.keys()].filter((id) => !cached.has(id));
    const missedSet = new Set(missed);
    const roots = missed.filter((id) => parentIds(nodes.get(id).inputs).every((parent) => !missedSet.has(parent)));
    return { missed, roots };
}

function sameValue(a, b) {
    if (Object.is(a, b)) return true;
    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-9;
    if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (Array.isArray(a) !== Array.isArray(b) || keysA.length !== keysB.length) return false;
    const keys = Array.isArray(a) ? a.keys() : [...new Set([...keysA, ...keysB])].sort();
    for (const key of keys) {
        if (!sameValue(a[key], b[key])) return false;
    }
    return true;
}

function changedKeys(prev, curr) {
    const keys = new Set([...Object.keys(prev?.inputs || {}), ...Object.keys(curr?.inputs || {})]);
    const changed = [];
    if (prev && curr && prev.class_type !== curr.class_type) changed.push("type");
    for (const key of [...keys].sort()) {
        if (!sameValue(prev?.inputs?.[key], curr?.inputs?.[key])) changed.push(key);
    }
    return changed;
}

function brief(value) {
    if (Array.isArray(value) && value.length === 2 && (typeof value[0] === "string" || typeof value[0] === "number") && Number.isInteger(value[1])) {
        return "link";
    }
    if (typeof value === "string") {
        const text = value.length > 36 ? `${value.slice(0, 33)}…` : value;
        return text === "" ? "empty" : text;
    }
    if (typeof value === "number") {
        const rounded = Math.round(value * 10000) / 10000;
        return String(rounded);
    }
    if (value == null) return "empty";
    if (typeof value === "boolean") return value ? "on" : "off";
    const text = JSON.stringify(value);
    return text.length > 36 ? `${text.slice(0, 33)}…` : text;
}

function changeText(prev, curr, keys) {
    if (keys.length === 1) {
        const key = keys[0];
        return `${key} ${brief(prev?.inputs?.[key])} → ${brief(curr?.inputs?.[key])}`;
    }
    const shown = keys.slice(0, 3).join(", ");
    return keys.length > 3 ? `${shown} +${keys.length - 3}` : shown;
}

function findNode(id) {
    const want = String(id);
    const seen = new Set();
    let found = null;
    const visit = (graph) => {
        if (!graph || seen.has(graph) || found) return;
        seen.add(graph);
        for (const node of graph._nodes || graph.nodes || []) {
            if (!node) continue;
            if (String(node.id) === want) {
                found = node;
                return;
            }
            if (node.subgraph) visit(node.subgraph);
        }
    };
    visit(app.graph);
    return found;
}

function nodeTitle(id, entry) {
    const node = findNode(id);
    return node?.title || entry?.class_type || "Node";
}

function sortRoots(ids) {
    return [...ids].sort((a, b) => {
        const na = findNode(a);
        const nb = findNode(b);
        const ay = na?.pos?.[1] ?? 0;
        const by = nb?.pos?.[1] ?? 0;
        if (ay !== by) return ay - by;
        const ax = na?.pos?.[0] ?? 0;
        const bx = nb?.pos?.[0] ?? 0;
        if (ax !== bx) return ax - bx;
        return String(a).localeCompare(String(b), undefined, { numeric: true });
    });
}

function focusNode(id) {
    const node = findNode(id);
    const canvas = app.canvas;
    if (!node || !canvas) return;
    try { canvas.centerOnNode?.(node); } catch { /* the panel still names the node */ }
    try { canvas.selectNode?.(node); } catch { /* vue selection lives elsewhere */ }
    canvas.setDirty?.(true, true);
}

let panel = null;

function ensurePanel() {
    if (panel?.isConnected) return panel;
    if (!document.getElementById("fbnodes-cache-debug-css")) {
        const style = el("style");
        style.id = "fbnodes-cache-debug-css";
        style.textContent = `
#fbnodes-cache-debug{position:fixed;left:12px;bottom:12px;z-index:1000;max-width:520px;background:#1c2127;color:#d7dde3;border:1px solid rgba(255,255,255,.16);border-radius:8px;padding:8px 10px;font:12px/1.35 sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35)}
#fbnodes-cache-debug .head{display:flex;align-items:center;justify-content:space-between;gap:12px;font-weight:600}
#fbnodes-cache-debug .close{background:transparent;color:#d7dde3;border:0;cursor:pointer;font-size:14px;line-height:1;padding:0 2px}
#fbnodes-cache-debug .row{display:flex;gap:8px;width:100%;text-align:left;background:transparent;color:inherit;border:0;padding:2px 0;cursor:pointer}
#fbnodes-cache-debug .row:hover{color:#fff}
#fbnodes-cache-debug .why{color:#9aa6b2;font-weight:400}
`;
        document.head.append(style);
    }
    panel = el("div");
    panel.id = "fbnodes-cache-debug";
    document.body.append(panel);
    return panel;
}

function hidePanel() {
    panel?.remove();
    panel = null;
}

function showReport(job, cachedIds) {
    const { missed, roots } = cacheRoots(job.nodes, cachedIds);
    const prior = previous && previous.workflowId === job.workflowId ? previous.nodes : null;
    const box = ensurePanel();
    box.replaceChildren();
    const head = el("div", "head");
    const close = el("button", "close", "×");
    close.type = "button";
    close.title = "Hide until the next run";
    close.addEventListener("click", hidePanel);

    if (roots.length === 0) {
        head.append(el("span", "", "Reused the whole graph"), close);
        box.append(head);
        console.info("[FBnodes] cache: every node was reused");
        return;
    }

    const rows = sortRoots(roots).map((id) => {
        const entry = job.nodes.get(id);
        const prevEntry = prior?.get(id);
        const changed = prevEntry ? changedKeys(prevEntry, entry) : null;
        return { id, entry, prevEntry, changed };
    });
    const edited = rows.filter((row) => !row.prevEntry || row.changed.length);
    // A cold cache misses every source node at once. That is a first run, not a list of edits.
    const firstRun = rows.length >= 8 && (!prior || edited.length === 0);

    if (firstRun) {
        const count = missed.length === 1 ? "1 node" : `${missed.length} nodes`;
        head.append(el("span", "", `First run · ${count}`), close);
        box.append(head);
        console.info(`[FBnodes] cache: first run, ${count}`);
        return;
    }

    const listed = edited.length ? edited : rows;
    head.append(el("span", "", listed.length === 1 ? "Started from" : `Started from ${listed.length}`), close);
    box.append(head);
    const lines = [];
    for (const row of listed) {
        const title = nodeTitle(row.id, row.entry);
        const why = !row.prevEntry ? (prior ? "new" : "not cached") : row.changed.length ? changeText(row.prevEntry, row.entry, row.changed) : "cache cleared";
        const button = el("button", "row");
        button.type = "button";
        button.title = row.id;
        button.append(el("span", "", title), el("span", "why", why));
        button.addEventListener("click", () => focusNode(row.id));
        box.append(button);
        lines.push(`${title}: ${why}`);
    }
    console.info(`[FBnodes] cache start\n${lines.join("\n")}`);
}

app.registerExtension({
    name: "FBnodes.CacheDebug",
    settings: [
        {
            id: SETTING,
            category: ["FBnodes", "Debug Cache Issues", "Debug"],
            name: "Show where a run starts",
            tooltip: "After each queue, names the nodes ComfyUI could not reuse. The run starts at those nodes. Click one to show it on the graph.",
            type: "boolean",
            defaultValue: false,
            onChange(value) {
                if (!value) hidePanel();
            },
        },
    ],
    async setup() {
        const queuePrompt = api.queuePrompt.bind(api);
        api.queuePrompt = async function (number, data, ...rest) {
            const result = await queuePrompt(number, data, ...rest);
            try {
                const id = result?.prompt_id;
                if (id) {
                    pending.set(String(id), {
                        workflowId: data?.workflow?.id || "",
                        nodes: snapshot(data?.output),
                    });
                    while (pending.size > 8) pending.delete(pending.keys().next().value);
                }
            } catch {
                // The prompt is already queued.
            }
            return result;
        };

        api.addEventListener("execution_cached", (event) => {
            const promptId = String(event.detail?.prompt_id ?? "");
            const job = pending.get(promptId);
            if (!job) return;
            pending.delete(promptId);
            try {
                if (debugOn()) showReport(job, event.detail?.nodes || []);
            } finally {
                previous = job;
            }
        });
    },
});
