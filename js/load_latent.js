/** Load Latent+ keeps the full path in the original STRING widget. */
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { allNodes } from "./common/exec_start.js";
import { mountCard } from "./fbui/card.js";
import { helpBadge } from "./fbui/controls.js";
import { chainCallback } from "./fbui/dom.js";
import { findWidget, hideInputsInDef } from "./fbui/widgets.js";
import { loadPlus, NONE, sourceLabel } from "./common/load_plus.js";
import { latentInspectorRow } from "./common/latent_inspector.js";

const connected = (node, name) => node.inputs?.some(i => i.name === name && i.link != null);
const locked = node => findWidget(node, "use_filename")?.value === true || connected(node, "file_path");
const files = loadPlus({
    widget: "file_path", navKind: "latent", allowedTypes: ["other"], sentinels: [NONE],
    accepts: value => /\.latent$/i.test(value), absolute: true, defaultFolder: "output", locked,
    browserOptions: { filterTypeOptions: ["all"], videoPreviews: true, canDelete: false },
});

// Old workflow results only stored the video. Check the matching file before
// selecting it, and compare actual file times if the workflow has several saves.
async function latestSaved(graph) {
    const paths = new Set();
    for (const save of allNodes(graph?.rootGraph ?? graph)) {
        if (save.type !== "SaveVideoPlus") continue;
        const result = save._fb?.result;
        if (result?.lastLatent) paths.add(result.lastLatent);
        else if (result?.lastLatent === undefined && result?.path && result.preview?.type !== "temp") {
            paths.add(result.path.replace(/\.[^./\\]+$/, ".latent"));
        }
    }
    const candidates = await Promise.all([...paths].map(async path => {
        try {
            const response = await api.fetchApi("/fbnodes/path-browser/latent-info?" + new URLSearchParams({ path }),
                { cache: "no-store" });
            if (response.ok) return { path, modified: (await response.json()).modified ?? 0 };
        } catch (error) {
            console.warn("[LoadLatent+] Could not check saved latent", path, error);
        }
        return null;
    }));
    return candidates.filter(Boolean).sort((a, b) => b.modified - a.modified)[0]?.path;
}

// Remove the old feedback edge only after LiteGraph has restored both ends.
// Keep independent STRING sources in existing workflows.
function migrateFilename(node) {
    const index = node.inputs?.findIndex(input => input.name === "filename") ?? -1;
    if (index < 0) return;
    if (node.inputs[index].link == null || node.getInputNode(index)?.type === "SaveVideoPlus") {
        node.removeInput(index);
    }
}

function setup(node) {
    const path = findWidget(node, "file_path");
    const fb = node._fb = {};
    node.properties ??= {};
    files.seal(node);
    fb.reload = () => files.refreshOptions(node, files.current(node));
    const follow = findWidget(node, "use_filename");
    const following = () => follow.value === true && !connected(node, "file_path") && !connected(node, "filename") && !fb.card.disposed;
    let revision = 0;
    fb.acceptSaved = value => {
        if (!following() || !value) return;
        revision++;
        if (path.value === value) return;
        node.properties._browsePath = value.replace(/[\\/][^\\/]*$/, "");
        files.setFile(node, value);
        fb.reload();
    };
    async function refreshSaved() {
        const request = ++revision;
        if (!following()) return;
        const value = await latestSaved(node.graph);
        if (request === revision) fb.acceptSaved(value);
    }
    // A partial run of just this node also gets a fresh lookup. The save
    // downstream belongs to the next run and never enters our input graph.
    path.serializeValue = async () => {
        await refreshSaved();
        return path.value;
    };
    chainCallback(follow, "callback", refreshSaved);
    fb.card = mountCard(node, {
        minWidth: 420,
        rows: [
            { widget: "file_path", label: "Source", kind: "select", labels: sourceLabel, button: files.sourceButtons },
            { widget: "use_filename", label: "Use last saved" },
            latentInspectorRow(),
        ],
    });
    const source = fb.card.entries.find(entry => entry.names.includes("file_path"));
    source.syncs.push(() => {
        const disabled = Boolean(locked(node));
        source.element.classList.toggle("linked", disabled);
        source.element.inert = disabled;
    });
    files.track(node);
    helpBadge(node, [
        "Select (none) for the first shot. The latent output will be empty.",
        "References carries the saved media or an empty collection. Connect Unpack H3 References for individual outputs.",
        "Use last saved follows the latest paired save from Save Video+ in this workflow. Enable Save and Data and connect the sampled latent to Save Video+.",
        "Queue one shot at a time. Run Load Latent+ alone to check for a saved shot. Turn the toggle off to choose a shot manually.",
    ]);
    function restore() {
        if (!path.value) path.value = NONE;
        files.seal(node);
        if (files.isFile(path.value)) node.properties._browsePath = path.value.replace(/[\\/][^\\/]*$/, "");
        fb.card.refresh();
        fb.reload();
    }
    chainCallback(node, "onConfigure", () => {
        fb.configured = true;
        restore();
        queueMicrotask(() => {
            if (fb.card.disposed) return;
            migrateFilename(node);
            refreshSaved();
        });
    });
    queueMicrotask(() => {
        if (fb.configured || fb.card.disposed) return;
        migrateFilename(node);
        restore();
    });
}

app.registerExtension({
    name: "FBnodes.LoadLatentPlus",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "LoadLatentFile") return;
        hideInputsInDef(nodeData, ["file_path", "use_filename"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () { setup(this); });
    },
});
