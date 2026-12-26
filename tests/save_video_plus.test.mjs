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
    const source = fs.readFileSync(new URL("../js/save_video_plus.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source, context);
    extension.setup();
    return { app, context, listeners, warnings };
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
