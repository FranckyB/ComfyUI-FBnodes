import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

function setup() {
    const listeners = new Map();
    let extension;
    const context = vm.createContext({
        app: { registerExtension(value) { extension = value; } },
        api: { addEventListener(name, callback) { listeners.set(name, callback); } },
        window: { addEventListener() {} },
        installExecStart() {},
    });
    const source = fs.readFileSync(new URL("../js/save_image_plus.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source, context);
    extension.setup();
    return { context, listeners };
}

test("standard image outputs persist for a workflow opened after execution", () => {
    const { context, listeners } = setup();
    const output = { images: [{ filename: "image.png", subfolder: "Pics", type: "output" }] };
    listeners.get("executed")({ detail: { node: "12", output } });
    context.output = output;
    assert.equal(vm.runInContext('lastResults.get("12") === output', context), true);
    const node = { properties: {}, _fb: { at: 0, atCompare: 0, card: { refresh() {} } } };
    context.node = node;
    vm.runInContext("setResults(node, output)", context);
    assert.equal(node._fb.saved[0], output.images[0]);
    assert.equal(JSON.parse(node.properties._saveCompareSavedItems)[0].filename, "image.png");
});

test("legacy saved_images results still restore with Compare previews", () => {
    const { context, listeners } = setup();
    const output = {
        saved_images: [{ filename: "image.exr", type: "output", preview: { filename: "preview.png", type: "temp" } }],
        compare_images: [{ filename: "compare.png", type: "temp" }],
    };
    listeners.get("executed")({ detail: { node: "12", output } });
    const node = { properties: {}, _fb: { at: 0, atCompare: 0, card: { refresh() {} } } };
    context.node = node;
    vm.runInContext('setResults(node, lastResults.get("12"))', context);
    assert.equal(node._fb.saved[0], output.saved_images[0]);
    assert.equal(node._fb.compare[0], output.compare_images[0]);
    assert.equal(node._fb.paired, true);
});
