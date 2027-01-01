import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

function setup() {
    const listeners = new Map();
    const warnings = [];
    let extension;
    const app = {
        extensionManager: { workflow: { openWorkflows: [] } },
        registerExtension(value) { extension = value; },
    };
    const api = {
        addEventListener(name, callback) { listeners.set(name, callback); },
    };
    const context = vm.createContext({
        app, api,
        console: { warn(...args) { warnings.push(args); } },
        findWidget(node, name) { return node.widgets.find((widget) => widget.name === name); },
        installExecStart() {},
    });
    const helper = fs.readFileSync(new URL("../js/common/exec_start.js", import.meta.url), "utf8");
    vm.runInContext(helper.slice(helper.indexOf("function* allNodes"), helper.indexOf("export function installExecStart")), context);
    const source = fs.readFileSync(new URL("../js/save_video_plus.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source, context);
    extension.setup();
    return { app, context, listeners, warnings, extension };
}

function node(id) {
    const shown = [];
    return {
        id, type: "SaveVideoPlus",
        widgets: [{ name: "_fbSaveVideoLastResult", value: "" }],
        _fb: { runsSeen: 0, show(result, options) { shown.push({ result, options }); } },
        shown,
    };
}

function graph(nodes) {
    return { getNodeById(id) { return nodes[String(id)] ?? null; } };
}

const output = (path) => ({
    saved_video_path: [path],
    images: [{ filename: `${path}.mp4`, subfolder: "", type: "output" }],
    needs_external_player: [false],
});

test("background workflow results reach only their own node and persist", () => {
    const { app, listeners } = setup();
    const active = node(1);
    const background = node(1);
    app.extensionManager.workflow.openWorkflows = [
        { activeState: { id: "active" }, graph: graph({ 1: active }) },
        { activeState: { id: "background" }, graph: graph({ 1: background }) },
    ];
    listeners.get("execution_start")({});
    const payload = output("new");
    listeners.get("executed")({ detail: { workflow_id: "background", node: "1", output: payload } });
    assert.equal(active.shown.length, 0);
    assert.equal(background.shown.length, 1);
    assert.equal(background.shown[0].result.path, "new");
    assert.equal(background.shown[0].options.fresh, true);
    assert.equal(JSON.parse(background.widgets[0].value).preview.filename, "new.mp4");
    listeners.get("executed")({ detail: { workflow_id: "background", node: "1", output: payload } });
    assert.equal(background.shown.length, 1, "core callback and event must not reset playback twice");
});

test("routes nested execution IDs and rejects missing or ambiguous ownership", () => {
    const { app, listeners, warnings } = setup();
    const nested = node(2);
    const workflow = { activeState: { id: "source" }, graph: graph({ 5: { subgraph: graph({ 2: nested }) } }) };
    app.extensionManager.workflow.openWorkflows = [workflow];
    const send = (detail) => listeners.get("executed")({ detail: { node: "5:2", output: output("clip"), ...detail } });
    send({ workflow_id: "source", display_node: "5" });
    assert.equal(nested.shown.length, 1);
    send({});
    app.extensionManager.workflow.openWorkflows.push(workflow);
    send({ workflow_id: "source" });
    assert.equal(nested.shown.length, 1);
    assert.equal(warnings.length, 2);
});

test("fallback timeout only runs while visible and can be cancelled", () => {
    const { context } = setup();
    const listeners = new Map();
    const timers = new Map();
    let next = 0;
    let failures = 0;
    context.document = {
        hidden: true,
        addEventListener(name, callback) { listeners.set(name, callback); },
        removeEventListener(name) { listeners.delete(name); },
    };
    context.setTimeout = (callback, delay) => { timers.set(++next, { callback, delay }); return next; };
    context.clearTimeout = (id) => timers.delete(id);
    context.fail = () => { failures++; };
    const cancel = vm.runInContext("visibleTimeout(fail, 3000)", context);
    assert.equal(timers.size, 0);
    context.document.hidden = false;
    listeners.get("visibilitychange")();
    assert.equal([...timers.values()][0].delay, 3000);
    context.document.hidden = true;
    listeners.get("visibilitychange")();
    assert.equal(timers.size, 0);
    context.document.hidden = false;
    listeners.get("visibilitychange")();
    cancel();
    assert.equal(timers.size, 0);
    assert.equal(listeners.size, 0);
    assert.equal(failures, 0);
});

test("a background video stays playable when loading is deferred", () => {
    const { context } = setup();
    const visibility = new Map();
    const timers = new Map();
    const elements = [];
    let next = 0;
    context.document = {
        hidden: true,
        addEventListener(name, callback) { visibility.set(name, callback); },
        removeEventListener(name) { visibility.delete(name); },
    };
    context.setTimeout = (callback) => { timers.set(++next, callback); return next; };
    context.clearTimeout = (id) => timers.delete(id);
    context.URLSearchParams = URLSearchParams;
    context.api.apiURL = (url) => url;
    context.ICONS = { open: "", play: "" };
    context.button = () => ({ classList: { add() {} } });
    context.chainCallback = () => {};
    context.el = (tag) => {
        const handlers = new Map();
        const element = {
            tag, handlers, style: {}, children: [],
            append(...items) { this.children.push(...items); },
            prepend(item) { this.children.unshift(item); },
            remove() { this.removed = true; },
            addEventListener(name, callback) { handlers.set(name, callback); },
            play() { this.played = true; return Promise.resolve(); },
        };
        elements.push(element);
        return element;
    };
    const target = node(1);
    target.widgets.push({ name: "auto_play", value: true });
    target._fb.card = { refresh() {} };
    context.target = target;
    vm.runInContext("stagePanel(target)", context);
    target._fb.show({ path: "video", needsExternal: true, preview: { filename: "video.mp4", subfolder: "", type: "output" } }, { fresh: true });
    const video = elements.find((element) => element.tag === "video");
    assert.ok(video);
    assert.equal(timers.size, 0);
    context.document.hidden = false;
    visibility.get("visibilitychange")();
    assert.equal(timers.size, 1);
    video.videoWidth = 640;
    video.videoHeight = 480;
    video.duration = 2;
    video.handlers.get("loadedmetadata")();
    video.handlers.get("loadeddata")();
    assert.equal(timers.size, 0);
    assert.equal(visibility.size, 0);
    assert.equal(video.played, true);
    assert.deepEqual([...target._fb.size], [640, 480]);
    assert.equal(elements.some((element) => element.tag === "img"), false);
});

test("SaveVideoPlus keeps the preview when loading old and new widget values", () => {
    const { context, app, extension } = setup();
    const setting = extension.settings.find(item => item.id === "FBnodes.SaveVideoBrowserPreview");
    assert.equal(setting.defaultValue, false);
    let enabled = setting.defaultValue;
    app.ui = { settings: { getSettingValue(id) { assert.equal(id, setting.id); return enabled; } } };
    let rows;
    let recipeRow;
    const hidden = new Set();
    Object.assign(context, {
        suppressCorePreview() {}, hideWidget(widget) { hidden.add(widget); }, helpBadge() {}, prefixControl() {},
        STAGE_MIN_HEIGHT: 200, CAPTION_HEIGHT: 24, queueMicrotask() {},
        chainCallback(node, key, fn) { node[key] = fn; },
        mountCard(node, config) {
            rows = config.rows;
            recipeRow = rows.find(row => row.widget === "recipe_format");
            node._fb.show = () => {};
            return {};
        },
    });
    const names = ["filename_prefix", "codec", "chroma", "crf", "save", "save_latent",
        "browser_compat", "auto_play", "exec_start", "custom_encoding", "recipe_format", "_fbSaveVideoLastResult"];
    const base = ["folder/clip", "h264", "yuv420", 18, true, true, true, false, "", false];
    const preview = JSON.stringify({ path: "/output/clip.mp4" });
    for (const format of [null, "Separate JSON", "Embed in latent"]) {
        const saved = [...base, ...(format ? [format] : []), preview];
        const target = { type: "SaveVideoPlus", widgets: names.map((name, i) => ({ name, value: saved[i] ?? "" })) };
        context.setupNode(target);
        target.onConfigure();
        assert.equal(recipeRow, undefined);
        assert.equal(rows.some(row => row.label === "Player"), false);
        assert.deepEqual([...rows.find(row => row.label === "Output").widgets], ["save", "save_latent"]);
        assert.deepEqual([...rows.find(row => row.label === "Video").widgets], ["custom_encoding", "auto_play"]);
        const compat = target.widgets.find(widget => widget.name === "browser_compat");
        assert.ok(hidden.has(compat));
        assert.equal(compat.serializeValue(), false);
        enabled = true;
        assert.equal(compat.serializeValue(), true);
        enabled = false;
        assert.equal(compat.serializeValue(), false);
        assert.ok(hidden.has(target.widgets.find(widget => widget.name === "recipe_format")));
        assert.deepEqual(target.widgets.map(widget => widget.value), [...base, format ?? "Embed in latent", preview]);
    }
});

test("old Save Video+ inputs migrate once, keeping the current recipe link", () => {
    const { extension } = setup();
    const video = { name: "video", link: 1 };
    const latent = { name: "latent", link: 2 };
    const manager = { name: "manager_data", type: "MANAGER_DATA", link: 3 };
    const old = { name: "metadata", type: "STRING", link: 4 };
    for (const inputs of [[video, latent, manager, old], [video, latent, old, manager]]) {
        const target = { type: "SaveVideoPlus", inputs, removeInput(i) { this.inputs.splice(i, 1); } };
        extension.loadedGraphNode(target);
        extension.loadedGraphNode(target);
        assert.deepEqual(target.inputs, [video, latent, manager]);
    }
    const target = {
        type: "SaveVideoPlus", inputs: [video, latent, { ...old, label: "metadata", widget: { name: "metadata" } }],
        disconnectInput(i) { this.inputs[i].link = null; },
    };
    extension.loadedGraphNode(target);
    assert.deepEqual(target.inputs, [video, latent, { ...manager, link: null }]);
    const other = { type: "Other", inputs: [old] };
    extension.loadedGraphNode(other);
    assert.deepEqual(other.inputs, [old]);
});

test("Get Video Components+ tracks the recipe independently of latent decoding", () => {
    const source = fs.readFileSync(new URL("../js/get_video_components.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    let extension;
    vm.runInNewContext(source, {
        app: { registerExtension(value) { extension = value; } },
        chainCallback(target, name, callback) { target[name] = callback; },
        hideInputsInDef() {}, hideWidget() {},
        findWidget(node, name) { return node.widgets.find(widget => widget.name === name); },
    });
    class Components {}
    extension.beforeRegisterNodeDef(Components, { name: "GetVideoComponentsPlus" });
    const node = new Components();
    const used = { name: "outputs_used", value: "" };
    node.widgets = [used];
    node.outputs = Array.from({ length: 11 }, () => ({ links: [] }));
    node.onNodeCreated();
    assert.equal(used.value, "none");
    node.outputs[10].links = [1];
    node.onConfigure();
    assert.equal(used.value, "manager_data");
    node.outputs[4].links = [2];
    node.onConnectionsChange();
    assert.equal(used.value, "latent,manager_data");
    node.outputs[10].links = [];
    node.onConnectionsChange();
    assert.equal(used.value, "latent");
    assert.equal(node.outputs.length, 11);
});

test("Save Video+ exposes one reference input with Data and retains existing wires", () => {
    const { context } = setup();
    const target = {
        widgets: [{ name: "save_latent", value: true }],
        inputs: [{name: "video"}, {name: "latent"}, {name: "manager_data"}, {name: "image_1", link: 4}],
        addInput(name, type) { this.inputs.push({ name, type }); },
        removeInput(i) { this.inputs.splice(i, 1); },
    };
    context.syncReferenceInputs(target);
    assert.deepEqual(target.inputs.map(slot => slot.name), ["video", "latent", "manager_data", "image_1", "references"]);
    assert.equal(target.inputs.at(-1).type, "H3_REFMOD_REFERENCES");
    target.widgets[0].value = false;
    context.syncReferenceInputs(target);
    assert.deepEqual(target.inputs.map(slot => slot.name), ["video", "image_1"]);
    assert.equal(target.inputs[1].link, 4);
    target.inputs[1].link = null;
    context.syncReferenceInputs(target);
    assert.deepEqual(target.inputs.map(slot => slot.name), ["video"]);
    target.widgets[0].value = true;
    context.syncReferenceInputs(target);
    context.syncReferenceInputs(target);
    assert.deepEqual(target.inputs.map(slot => slot.name), ["video", "latent", "manager_data", "references"]);
});

test("only paired saves advance Load Latent+ in the same workflow, including subgraphs", () => {
    const { context, app } = setup();
    const save = node(4);
    const accepted = [];
    const loader = { type: "LoadLatentFile", _fb: { acceptSaved: path => accepted.push(path) } };
    const nested = { nodes: [save] };
    save.graph = nested;
    nested.rootGraph = { nodes: [{ subgraph: nested }, loader] };
    app.graph = { nodes: [loader] };
    context.setResult(save, output("unpaired"));
    assert.deepEqual(accepted, []);
    context.setResult(save, { ...output("one.mp4"), saved_latent_path: ["/shots/one.latent"] });
    context.setResult(save, output("preview"));
    assert.deepEqual(accepted, ["/shots/one.latent"]);
    assert.equal(context.readResult(save).lastLatent, "/shots/one.latent");
    nested.rootGraph.nodes.pop();
    context.setResult(save, { ...output("two.mp4"), saved_latent_path: ["/shots/two.latent"] });
    assert.deepEqual(accepted, ["/shots/one.latent"]);
    assert.equal(context.readResult(save).lastLatent, "/shots/two.latent");
});

function loaderContext() {
    const { context } = setup();
    Object.assign(context, { URLSearchParams, loadPlus: () => ({}), NONE: "(none)" });
    const source = fs.readFileSync(new URL("../js/load_latent.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source, context);
    return context;
}

test("Use last saved verifies older video paths and picks the latest readable latent", async () => {
    const context = loaderContext();
    const checked = [];
    context.api.fetchApi = async url => {
        const path = new URL(url, "http://test").searchParams.get("path");
        checked.push(path);
        return { ok: path !== "missing.latent", json: async () => ({ modified: path === "take.02.latent" ? 7 : 2 }) };
    };
    const save = result => ({ type: "SaveVideoPlus", _fb: { result } });
    const rootGraph = { nodes: [
        save({ path: "take.02.mp4" }), save({ path: "missing.mov" }),
        save({ path: "temp.mp4", preview: { type: "temp" } }),
        save({ path: "unpaired.mp4", lastLatent: null }),
        { subgraph: { nodes: [save({ path: "preview.mp4", lastLatent: "other.latent" })] } },
    ] };
    assert.equal(await context.latestSaved({ rootGraph }), "take.02.latent");
    assert.deepEqual(checked, ["take.02.latent", "missing.latent", "other.latent"]);
    assert.equal(await context.latestSaved({ nodes: [] }), undefined);
});

test("old Save Video+ feedback links are retired while other STRING links remain", () => {
    const context = loaderContext();
    const loader = {
        inputs: [{ name: "filename", link: 12 }],
        getInputNode() { return { type: this.type }; },
        removeInput(index) { this.inputs.splice(index, 1); },
    };
    loader.type = "OtherSource";
    context.migrateFilename(loader);
    assert.equal(loader.inputs.length, 1);
    loader.type = "SaveVideoPlus";
    context.migrateFilename(loader);
    assert.equal(loader.inputs.length, 0);
});
