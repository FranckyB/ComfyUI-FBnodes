import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

test("Load Latent+ browses from the saved path and keeps manual edits", () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    let browser;
    const widget = { name: "file_path", value: "/output/old.latent" };
    const element = () => ({
        addEventListener(type, handler) { this[type] = handler; },
        setAttribute() {},
        append(...children) { this.children = children; },
    });
    const context = vm.createContext({
        app: { registerExtension() {} }, textPanel() {}, document: {}, ICONS: {}, el: element,
        button: (_label, options) => Object.assign(element(), options),
        findWidget: () => widget, createFileBrowserModal: (...args) => { browser = args; },
    });
    vm.runInContext(source, context);
    const field = context.latentFileControl({}, {
        setWidget(name, value) { assert.equal(name, widget.name); widget.value = value; },
    });
    field.sync();
    const [input, browse] = field.element.children;
    assert.equal(input.value, widget.value);
    browse.onClick();
    assert.equal(browser[0], widget.value);
    assert.equal(browser[2], "output");
    assert.equal(browser[3].navKind, "latent");
    assert.equal(browser[3].videoPreviews, true);
    browser[1]("/output/nested/new.latent");
    field.sync();
    assert.equal(input.value, "/output/nested/new.latent");
    input.value = "/output/manual.latent";
    input.change();
    assert.equal(widget.value, input.value);
});

test("Get Latent Components+ grows before execution and keeps linked slots across files", async () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    const context = vm.createContext({
        app: { registerExtension() {} }, textPanel() {}, el: () => ({}), queueMicrotask,
        findWidget: (node, name) => node[name],
        chainCallback(node, name, callback) { node[name] = callback; },
    });
    vm.runInContext(source, context);
    const node = {
        image_slots: { value: "" }, properties: {},
        outputs: ["latent","width","height","frame_count","fps","duration","manager_data"].map(name => ({ name })),
        removeOutput(i) { this.outputs.splice(i, 1); },
        addOutput(name) { this.outputs.push({ name }); },
    };
    const count = context.embeddedImageCount(node, {refresh() {}});
    await Promise.resolve();
    assert.equal(node.image_slots.value, "image_1");
    for (let i = 1; i <= 12; i++) {
        node.outputs.at(-1).links = [i];
        node.onConnectionsChange();
        await Promise.resolve();
        assert.equal(node.outputs.at(-1).name, `image_${i + 1}`);
    }
    node.onExecuted({reference_names:[["image_2","image_25"]]});
    assert.equal(count.element.textContent, "2 embedded");
    node.outputs[7].links = [];
    node.onConnectionsChange();
    node.onConfigure();
    await Promise.resolve();
    node.onExecuted({reference_names:[[]]});
    assert.equal(node.outputs[18].name, "image_12");
    assert.deepEqual(node.outputs[18].links, [12]);
    assert.equal(node.outputs.length, 20);
    for (const slot of node.outputs.slice(7)) slot.links = [];
    node.onConnectionsChange();
    await Promise.resolve();
    assert.equal(node.outputs.length, 8);
    assert.equal(node.image_slots.value, "image_1");
    assert.equal(count.element.textContent, "0 embedded");
});

test("Get Latent Components+ shows size and timing only when available", () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    const context = vm.createContext({
        app: { registerExtension() {} }, textPanel() {}, el: () => ({}),
        findWidget: node => node.path,
    });
    vm.runInContext(source, context);
    const node = { properties: {}, path: { value: "first.latent" } };
    const row = context.latentDetailRow("minimax", "H3", context.latentSize);
    assert.equal(row.when({}, node), false);
    const minimax = {width: 672, height: 384, frame_count: 124, fps: 24, duration: 124 / 24};
    node.properties.loadedReferences = {path: node.path.value, videoDetails: {minimax}};
    assert.equal(row.when({}, node), true);
    const field = row.control(node);
    field.sync();
    assert.equal(field.element.textContent, "672 × 384 · 124 frames");
    assert.equal(context.latentTime(minimax), "5.17 s · 24 fps");
    delete node.properties.loadedReferences;
    assert.equal(row.when({}, node), false);
});
