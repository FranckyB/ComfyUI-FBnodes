import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

function setup() {
    let extension;
    const app = {
        registerExtension(value) { extension = value; },
        ui: { settings: { getSettingValue() { return true; } } },
    };
    const context = vm.createContext({
        app,
        reviewQueue() { return {}; },
        requestAnimationFrame(callback) { callback(); },
        mountCard() {},
        hideInputsInDef() {},
        findWidget(node, name) { return node.widgets.find((widget) => widget.name === name); },
        chainCallback(target, name, callback) {
            const original = target[name];
            target[name] = function (...args) {
                original?.apply(this, args);
                callback.apply(this, args);
            };
        },
    });
    const source = fs.readFileSync(new URL("../js/video_review.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source, context);
    class Node {
        constructor() {
            this.comfyClass = "LTXReview";
            this.inputs = [
                { name: "video_latent", type: "LATENT", link: 1 },
                { name: "audio_latent", type: "LATENT", link: 2 },
                { name: "video_vae", type: "VAE", link: 3 },
                { name: "audio_vae", type: "VAE", link: 4 },
            ];
            this.widgets = [{ name: "use_preview", value: true }];
            this.size = [320, 400];
        }
        computeSize() { return [320, 400]; }
        setSize(size) { this.size = size; }
    }
    extension.beforeRegisterNodeDef(Node, { name: "LTXReview" });
    return { app, extension, Node, reviewScale: context.reviewScale };
}

test("VAE sockets remain visible and connected through toggles and workflow reloads", () => {
    const { app, extension, Node } = setup();
    const node = new Node();
    node.onNodeCreated();
    const verify = (node) => {
        assert.deepEqual(node.inputs.map((input) => input.name),
            ["video_latent", "audio_latent", "video_vae", "audio_vae"]);
        assert.deepEqual(node.inputs.map((input) => input.link), [1, 2, 3, 4]);
        for (const input of node.inputs.slice(2)) assert.equal(input.widget, undefined);
    };
    for (const value of [false, true, false]) {
        node.widgets[0].value = value;
        node.widgets[0].callback?.(value);
        verify(node);
    }
    const restored = new Node();
    restored.onNodeCreated();
    restored.inputs = JSON.parse(JSON.stringify(node.inputs));
    restored.onConfigure();
    app.graph = { nodes: [{ subgraph: { nodes: [restored] } }] };
    extension.afterConfigureGraph();
    verify(restored);
});

test("legacy hidden socket bindings are removed after configuration without changing links", () => {
    const { app, extension, Node } = setup();
    const node = new Node();
    node.onNodeCreated();
    node.inputs = JSON.parse(JSON.stringify(node.inputs));
    for (const input of node.inputs.slice(2)) {
        input.widget = { name: `__fb_${input.name}` };
        input.widgetId = 10;
    }
    node.onConfigure();
    for (const input of node.inputs.slice(2)) {
        assert.equal(input.widget, undefined);
        assert.equal(input.widgetId, undefined);
    }
    const draw = () => {};
    const collapsed = () => {};
    const input = node.inputs[2];
    input.widget = { name: "__fb_video_vae" };
    input._fbDraw = draw;
    input._fbDrawCollapsed = collapsed;
    input.draw = () => {};
    input.drawCollapsed = () => {};
    app.graph = { nodes: [node] };
    extension.afterConfigureGraph();
    assert.equal(input.draw, draw);
    assert.equal(input.drawCollapsed, collapsed);
    assert.equal(input._fbDraw, undefined);
    assert.equal(input.widget, undefined);
    assert.deepEqual(node.inputs.map((input) => input.link), [1, 2, 3, 4]);
});

test("video review uses native size, integer draft zoom and viewport limits", () => {
    const { reviewScale } = setup();
    assert.equal(reviewScale(1280, 720, 1800, 900), 1);
    assert.equal(reviewScale(384, 256, 1800, 900), 2);
    assert.equal(reviewScale(160, 256, 1800, 900), 3);
    assert.equal(reviewScale(2560, 1440, 1280, 800), 0.5);
    assert.equal(reviewScale(256, 384, 1200, 600), 600 / 384);
});
