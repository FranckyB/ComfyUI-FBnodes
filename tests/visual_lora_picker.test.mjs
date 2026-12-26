import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../js/visual_lora_picker.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");

test("LoRA buttons cycle the current folder and retain the compact browse action", () => {
    const context = vm.createContext({
        app: { registerExtension() {} },
        ICONS: { chevronLeft: "left", chevronRight: "right", folder: "folder" },
        el: () => ({ children: [], append(...children) { this.children.push(...children); }, addEventListener() {} }),
        button: (label, options) => ({ label, ...options }),
        findWidget: (node) => node.widget,
        stripAnnotation: (value) => value,
    });

    vm.runInContext(source, context);
    const node = {
        widget: { value: "(none)" },
        _fb: { loras: ["/a.safetensors", "/b.safetensors"], card: { setWidget(_name, value) { node.widget.value = value; } } },
    };
    const { element } = context.loraControl(node);
    const [, previous, next, browse] = element.children;
    assert.deepEqual([previous.icon, next.icon, browse.icon], ["left", "right", "folder"]);
    assert.match(previous.title, /←.*pointer over the node/);
    assert.match(next.title, /→.*pointer over the node/);
    assert.equal(browse.label, "");
    assert.equal(browse.primary, true);
    next.onClick();
    assert.equal(node.widget.value, "/a.safetensors");
    previous.onClick();
    assert.equal(node.widget.value, "/b.safetensors");
    next.onClick();
    assert.equal(node.widget.value, "/a.safetensors");
    node.widget.value = "/outside.safetensors";
    previous.onClick();
    assert.equal(node.widget.value, "/b.safetensors");
    node._fb.loras = ["/a.safetensors"];
    next.onClick();
    assert.equal(node.widget.value, "/b.safetensors");
});

test("browser none selection uses the same value as the LoRA dropdown", async () => {
    let browser;
    const context = vm.createContext({
        app: { registerExtension() {} },
        createFileBrowserModal: (...args) => { browser = args; },
        findWidget: (node) => node.widget,
        stripAnnotation: (value) => value,
    });
    vm.runInContext(source, context);
    const node = {
        widget: { value: "/loras/a.safetensors" },
        properties: { _vlpImageDir: "/loras" },
        _fb: { card: { setWidget(_name, value) { node.widget.value = value; } } },
    };
    await context.openBrowser(node);
    assert.equal(browser[3].showUpTile, true);
    assert.equal(browser[3].videoPreviews, true);
    assert.equal(browser[3].formatFileName("example.v2.SAFETENSORS"), "example.v2");
    assert.equal(browser[3].formatFileName("example.safetensors.png"), "example.safetensors.png");
    assert.equal(browser[3].thumbnailRatio, "2 / 3");
    assert.deepEqual({ ...browser[3].thumbnailWidths }, { grid: 180, icon: 110 });
    browser[3].onSelectNone();
    assert.equal(node.widget.value, "(none)");
    await context.openBrowser(node);
    assert.equal(browser[0], "");
    assert.equal(browser[3].selectedAbsPath, "");
});

test("workflow execution reloads the matching LoRA picture", async () => {
    const callbacks = [];
    const loaded = [];
    const context = vm.createContext({
        app: { registerExtension() {} },
        api: { async fetchApi(url) {
            loaded.push(new URL(url, "http://test").searchParams.get("path"));
            return { ok: true, json: async () => ({ preview: "/loras/second.png" }) };
        } },
        mountCard: () => ({ root: { addEventListener() {} }, refresh() {} }),
        chainCallback: (object, name, callback) => { callbacks.push({ object, name, callback }); },
        suppressCorePreview() {},
        findWidget: (node, name) => node.widgets.find((widget) => widget.name === name),
        stripAnnotation: (value) => value,
        mediaFileUrl: (path) => path,
        queueMicrotask() {},
        CAPTION_HEIGHT: 24,
        URLSearchParams,
    });
    vm.runInContext(source, context);
    const widget = { name: "image", value: "/loras/first.safetensors" };
    const node = {
        widgets: [widget, { name: "strength_model", value: 1 }],
        properties: {},
        _fb: { request: 0, picture: null, card: { refresh() {} } },
    };
    context.setupNode(node);
    node._fb.card = { refresh() {} };
    widget.value = "/loras/second.safetensors";
    const executed = callbacks.find((item) => item.object === node && item.name === "onExecuted");
    executed.callback();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(loaded.at(-1), "/loras/second.safetensors");
    assert.equal(node._fb.picture, "/loras/second.png");
});

test("portrait picker preserves saved size, LoRA path and strength", () => {
    let initialize;
    const context = vm.createContext({
        app: { registerExtension() {} },
        mountCard: () => ({ root: { addEventListener() {} } }),
        chainCallback(target, key, callback) { target[key] = callback; },
        suppressCorePreview() {},
        findWidget: (node, name) => node.widgets.find(widget => widget.name === name),
        stripAnnotation: value => value,
        mediaFileUrl: path => path,
        isVideoFile: path => path.endsWith(".webm"),
        previewFrameUrl: path => "frame:" + path,
        playOnHover(stage, path, style) {
            stage.hover = { path, style };
            return () => { stage.hover = null; };
        },
        basenameOf: value => value.split("/").pop(),
        queueMicrotask(callback) { initialize = callback; },
        el: () => ({ style: {}, append(...children) { this.children = children; }, addEventListener() {} }),
        CAPTION_HEIGHT: 24,
    });
    vm.runInContext(source + "\nopenFolder = showLora = () => {};", context);
    for (const saved of [true, false]) {
        const widgets_values = ["/loras/example.v2.safetensors", 0.65];
        const node = {
            widgets: ["image", "strength_model"].map((name, i) => ({ name, value: widgets_values[i] })),
            size: [330, 510], setSize(size) { this.size = Array.from(size); },
        };
        context.setupNode(node);
        if (saved) node.onConfigure({ widgets_values });
        initialize();
        assert.deepEqual(node.size, saved ? [330, 510] : [240, 480]);
        node._fb.picture = "example.v2.png";
        const caption = context.captionPanel(node);
        caption.sync();
        assert.equal(caption.element.textContent, "example.v2");
        assert.equal(caption.element.title, widgets_values[0]);
        const panel = context.picturePanel(node);
        panel.sync();
        const [image] = panel.element.children;
        assert.equal(image.style.objectFit, "cover");
        assert.equal(image.style.objectPosition, "center");
        node._fb.picture = "example.v2.webm";
        panel.sync();
        assert.equal(image.src, "frame:example.v2.webm");
        assert.equal(panel.element.hover.path, "example.v2.webm");
        assert.equal(panel.element.hover.style.width, image.style.width);
        node._fb.picture = "another.png";
        panel.sync();
        assert.equal(panel.element.hover, null);
        assert.equal(image.src, "another.png");
        assert.deepEqual(node.widgets.map(widget => widget.value), widgets_values);
    }
    assert.equal(vm.runInContext('displayName("example.safetensors (2)")', context), "example (2)");
});
