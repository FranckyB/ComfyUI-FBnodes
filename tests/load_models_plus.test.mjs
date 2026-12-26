import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { chainCallback } from "../js/fbui/dom.js";

const source = fs.readFileSync(new URL("../js/load_models_plus.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");

function setup(paths, { type = "LoadDiffusionModelPlus", filter = "", selected = paths[0] } = {}) {
    let extension;
    let rows;
    const name = { LoadCheckpointPlus: "ckpt_name", LoadDiffusionModelPlus: "unet_name", LoadLoraPlus: "lora_name" }[type];
    const context = vm.createContext({
        app: { registerExtension(value) { extension = value; } },
        chainCallback,
        findWidget: (node, key) => node.widgets.find((widget) => widget.name === key),
        hideInputsInDef() {},
        mountCard(_node, options) {
            rows = options.rows;
            return { refresh() {} };
        },
        queueMicrotask,
    });
    vm.runInContext(source, context);
    class Node {
        constructor() {
            this.widgets = [
                { name: "filter", value: filter },
                { name, value: selected, options: { values: paths } },
            ];
        }
    }
    extension.beforeRegisterNodeDef(Node, { name: type });
    const node = new Node();
    node.onNodeCreated();
    const model = node.widgets[1];
    return {
        node,
        model,
        values: () => Array.from(model.options.values),
        groups: () => Array.from(model.options.values, (value) => rows[1].groups(value)),
        filter(value) {
            node.widgets[0].value = value;
            node.widgets[0].callback();
        },
    };
}

for (const type of ["LoadCheckpointPlus", "LoadDiffusionModelPlus", "LoadLoraPlus"]) {
    test(`${type} keeps parent models together before their subfolders`, () => {
        const paths = [
            "MiniMax/H3.safetensors",
            "MiniMax/Old/a.safetensors",
            "MiniMax/Old/deep/a.gguf",
            "MiniMax/Old/z.safetensors",
            "MiniMax/Sulphur.safetensors",
            "MiniMax/raw/minimax.safetensors",
            "MiniMax/silktie.safetensors",
            "Minimax-Image/minimax.safetensors",
            "root.safetensors",
        ];
        const original = [...paths];
        const loader = setup(paths, { type, selected: paths[4] });
        assert.deepEqual(loader.values(), [
            paths[8], paths[0], paths[6], paths[4], paths[1], paths[3], paths[2], paths[5], paths[7],
        ]);
        assert.deepEqual(loader.groups(), [
            null, "MiniMax", "MiniMax", "MiniMax", "MiniMax / Old", "MiniMax / Old",
            "MiniMax / Old / deep", "MiniMax / raw", "Minimax-Image",
        ]);
        assert.equal(loader.model.value, paths[4]);
        assert.equal(loader.model.options.getOptionLabel(paths[0]), "H3");
        assert.deepEqual(paths, original);
    });
}

test("filtering and refreshed lists retain folder order and real path values", async () => {
    const paths = [
        "MiniMax\\Old\\a.gguf",
        "MiniMax\\z.gguf",
        "MiniMax\\a.gguf",
        "Other\\model.gguf",
    ];
    const loader = setup(paths, { selected: paths[3] });
    loader.filter("minimax");
    assert.deepEqual(loader.values(), [paths[2], paths[1], paths[0]]);
    assert.deepEqual(loader.groups(), [null, null, "Old"]);
    assert.equal(loader.model.value, paths[2]);
    assert.equal(loader.model.options.getOptionLabel(paths[2]), "a");
    assert.equal(loader.model.options.getOptionLabel(paths[0]), "a (Old)");

    loader.model.options.values = [...paths, "MiniMax\\b.gguf"];
    await new Promise((resolve) => queueMicrotask(resolve));
    assert.deepEqual(loader.values(), [paths[2], "MiniMax\\b.gguf", paths[1], paths[0]]);
    assert.equal(loader.model.value, paths[2]);

    loader.filter("no match");
    assert.deepEqual(loader.values(), [paths[2], "MiniMax\\b.gguf", paths[1], paths[0], paths[3]]);
    loader.model.value = "missing.gguf";
    loader.filter("other");
    assert.equal(loader.model.value, "missing.gguf");
});
