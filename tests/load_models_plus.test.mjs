import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { chainCallback } from "../js/fbui/dom.js";
import { compareModelPaths, folderOf, modelMenu, stem } from "../js/common/model_paths.js";

const source = fs.readFileSync(new URL("../js/load_models_plus.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");

function setup(paths, { type = "LoadDiffusionModelPlus", filter = "", selected = paths[0] } = {}) {
    let extension;
    let rows;
    const name = { LoadCheckpointPlus: "ckpt_name", LoadDiffusionModelPlus: "unet_name", LoadLoraPlus: "lora_name" }[type];
    const context = vm.createContext({
        app: { registerExtension(value) { extension = value; } },
        chainCallback, compareModelPaths, folderOf, stem,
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

test("H3 dropdown labels match Load Model+ for duplicate names and nested folders", () => {
    const paths = ["H3/Old/B.gguf", "H3/B.safetensors", "H3/Old/Other/A.pt", "H3/C.sft"];
    const menu = modelMenu(paths);
    const loader = setup(paths);
    assert.deepEqual(menu.map(o => o.value), loader.values());
    assert.deepEqual(menu.map(o => o.folder || null), loader.groups());
    assert.deepEqual(menu.map(o => o.label), loader.values().map(loader.model.options.getOptionLabel));
});

for (const type of ["LoadCheckpointPlus", "LoadDiffusionModelPlus", "LoadLoraPlus"]) {
    test(`${type} refresh keeps the promoted menu visible and the source combo hidden`, async () => {
        const selected = "H3/b.safetensors";
        const loader = setup([selected], { type, filter: "H3" });
        const surfaces = { canvas: "never", vueNode: "never", panel: "shown" };
        // FBUI copies option descriptors when it hides the source widget.
        const options = Object.defineProperties({}, Object.getOwnPropertyDescriptors(loader.model.options));
        options.surfaces = surfaces;
        loader.model.options = options;
        for (const file of ["H3/a.gguf", "H3/c.gguf"]) {
            options.values = ["Other/model.gguf", selected, file];
            await new Promise((resolve) => queueMicrotask(resolve));
            // ComfyUI syncs promoted combo options with a shallow copy after R.
            const promoted = { ...options };
            assert.equal(promoted.surfaces, undefined);
            assert.equal(options.surfaces, surfaces);
            assert.deepEqual(Array.from(promoted.values), [selected, file].sort(compareModelPaths));
            assert.equal(loader.model.value, selected);
        }
    });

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
