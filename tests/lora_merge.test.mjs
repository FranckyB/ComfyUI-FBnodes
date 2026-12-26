import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { mergeWeights, weightEdits } from "../js/common/lora_merge.js";

test("equal defaults follow list count without converting old defaults to edits", () => {
    assert.deepEqual(mergeWeights(["a", "b"], "{}").map((item) => item.weight), [0.5, 0.5]);
    assert.deepEqual(mergeWeights(["a", "b", "c", "d"], "{}").map((item) => item.weight), [0.25, 0.25, 0.25, 0.25]);
    assert.deepEqual(mergeWeights(["a", "b", "c"], '{"a":-1,"b":0}').map((item) => item.weight), [-1, 0, 1 / 3]);
    assert.deepEqual(mergeWeights(["c", "b", "a"], '{"a":-1,"b":0}').map((item) => item.weight), [1 / 3, 0, -1]);
    assert.deepEqual(mergeWeights(["a", "c"], '{"b":0,"a":0.75}').map((item) => item.weight), [0.75, 0.5]);
    assert.deepEqual(mergeWeights(["a", "b"], '{"a":1.5,"b":2}').map((item) => item.weight), [1.5, 2]);
    assert.deepEqual(mergeWeights([], "{}"), []);
});

test("malformed and out-of-range weight edits are explicit errors", () => {
    for (const raw of ["null", "[]", "{", '{"a":2.001}', '{"a":-1.001}', '{"a":true}', '{"a":"1"}']) {
        assert.throws(() => weightEdits(raw));
    }
});

class Element {
    constructor(tag = "div") {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.className = "";
        this.style = { setProperty() {} };
        this.listeners = new Map();
        this.dataset = {};
        this.classList = {
            contains: (name) => this.className.split(" ").includes(name),
            toggle: (name, on = !this.classList.contains(name)) => {
                const names = new Set(this.className.split(" ").filter(Boolean));
                if (on) names.add(name); else names.delete(name);
                this.className = [...names].join(" ");
            },
            add: (...names) => names.forEach((name) => this.classList.toggle(name, true)),
            remove: (...names) => names.forEach((name) => this.classList.toggle(name, false)),
        };
    }
    append(...children) { children.forEach((child) => { child.parent = this; this.children.push(child); }); }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    addEventListener(type, callback) {
        const callbacks = this.listeners.get(type) ?? [];
        callbacks.push(callback);
        this.listeners.set(type, callbacks);
    }
    removeEventListener() {}
    setAttribute(name, value) { this[name] = value; }
    closest() { return this.vueHost ?? null; }
    querySelectorAll(selector) {
        const name = selector.split(".").at(-1);
        const found = [];
        for (const child of this.children) {
            if (selector === "input" ? child.tagName === "INPUT" : child.classList.contains(name)) found.push(child);
            found.push(...child.querySelectorAll(selector));
        }
        return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getContext() { return { measureText: (text) => ({ width: String(text).length * 6 }) }; }
    emit(type) {
        return Promise.all((this.listeners.get(type) ?? []).map((fn) => fn({ preventDefault() {}, stopPropagation() {}, target: this })));
    }
}

const harness = globalThis.mergeHarness = {
    scrubs: [],
    notices: [],
    changes: 0,
    scrub(options) {
        const result = { root: new Element(), value: options.value, options,
            set(value) { this.value = value; }, setRange() {},
            edit(value) { this.value = value; options.onChange(value); options.onSettle(); } };
        result.root.scrub = result;
        harness.scrubs.push(result);
        return result;
    },
    button(label, options = {}) {
        const element = new Element("button");
        element.textContent = label;
        if (options.onClick) element.addEventListener("click", options.onClick);
        return element;
    },
    pill(options) {
        if (Array.isArray(options)) harness.precisionChoices = options;
        return { root: new Element("button"), set() {} };
    },
};
const mocks = {
    "/scripts/app.js": `export const app = { registerExtension: (extension) => globalThis.mergeHarness.extension = extension };`,
    "/scripts/api.js": `export const api = { fetchApi: (...args) => globalThis.mergeHarness.fetchApi(...args) };`,
    "/js/fbui/comfy.js": `export const notifyChange = () => globalThis.mergeHarness.changes++;
        export const toast = (message) => globalThis.mergeHarness.notices.push(message);`,
    "/js/fbui/controls.js": `export const button = (...args) => globalThis.mergeHarness.button(...args);
        export const toggleSwitch = (...args) => globalThis.mergeHarness.pill(...args);
        export const segmented = (...args) => globalThis.mergeHarness.pill(...args);
        export const info = (lines) => { const element = globalThis.mergeHarness.button(); element.infoLines = lines; return element; };
        export const ICONS = {};`,
    "/js/fbui/scrub.js": `export const makeScrub = (...args) => globalThis.mergeHarness.scrub(...args);
        export const scrubSteps = () => ({ step: .01, fineStep: .001, decimals: 4 });`,
    "/js/file_browser.js": `export const createFileBrowserModal = (_file, _pick, _source, options) => globalThis.mergeHarness.browser = options;`,
    "/js/path_browser.js": `export const basenameOf = (path) => path.split("/").pop();`,
};
register(`data:text/javascript,${encodeURIComponent(`
    const mocks = ${JSON.stringify(mocks)};
    export async function resolve(specifier, context, next) {
        const url = new URL(specifier, context.parentURL).pathname;
        const key = Object.keys(mocks).find((key) => url.endsWith(key));
        if (key) return { url: "data:text/javascript," + encodeURIComponent(mocks[key]), shortCircuit: true };
        return next(specifier, context);
    }
`)}`);

globalThis.document = {
    createElement: (tag) => new Element(tag),
    getElementById: () => ({ existing: true }),
    head: new Element(),
};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
await import("../js/merge_lora.js");

class Widget {
    constructor(spec) {
        Object.assign(this, spec);
    }
    get options() { return this._options; }
    set options(value) { this._options = value; }
}

class Node {
    constructor(renderer) {
        this.properties = {};
        this.size = [340, 100];
        this.inputs = [{ name: "loras", type: "STRING", link: 1 },
            { name: "weights_state", type: "STRING", widget: { name: "weights_state" }, link: null }];
        this.widgets = [
            { name: "weights_state", type: "text", value: "{}", options: {} },
            { name: "save", type: "toggle", value: false, options: {} },
            { name: "save_directory", type: "text", value: "", options: {} },
            { name: "save_filename", type: "text", value: "merged_lora.safetensors", options: {} },
            { name: "allow_overwrite", type: "toggle", value: false, options: {} },
            { name: "save_precision", type: "combo", value: "fp16", options: { values: ["bf16", "fp16", "float32"] } },
            { name: "ema", type: "toggle", value: false, options: {} },
            { name: "ema_mode", type: "combo", value: "sigma_rel", options: { values: ["sigma_rel", "beta", "beta2"] } },
            { name: "sigma_rel", type: "number", value: 0.2, options: { min: 0.0001, max: 0.288675, precision: 4 } },
            { name: "beta", type: "number", value: 0.9, options: { min: 0, max: 1, precision: 4 } },
            { name: "beta2", type: "number", value: 0.95, options: { min: 0, max: 1, precision: 4 } },
            { name: "ema_presets", type: "text", value: "[]", options: {} },
        ].map((spec) => new Widget(spec));
        this.renderer = renderer;
        this.graph = { setDirtyCanvas() {} };
        this.onNodeCreated();
    }
    computeSize() { return [340, 100]; }
    setSize(size) { this.size = size; }
    addDOMWidget(name, type, element, options) {
        if (this.renderer === "vue") element.vueHost = new Element();
        const widget = { name, type, element, options, node: this, y: 70 };
        this.widgets.push(widget);
        return widget;
    }
    configure(data) {
        this.properties = structuredClone(data.properties);
        const widgets = this.widgets.filter((widget) => widget.serialize !== false);
        data.widgets_values.forEach((value, index) => { widgets[index].value = value; });
        this.onConfigure?.();
    }
    serialize() {
        return { properties: structuredClone(this.properties),
            widgets_values: this.widgets.filter((widget) => widget.serialize !== false).map((widget) => widget.value) };
    }
    arrange() {
        for (const widget of this.widgets) if (widget.element) widget.y = 70;
    }
    getConnectionPos(_input, index) {
        const input = this.inputs[index];
        return [0, input.widget ? this.widgets.find((widget) => widget.name === input.widget.name).y : 25];
    }
}
await harness.extension.beforeRegisterNodeDef(Node, { name: "MergeLoraPlus" });

for (const renderer of ["classic", "vue"]) {
    test(`${renderer}: one card, dynamic scrubs and fixed widgets survive configure/serialize`, () => {
        const node = new Node(renderer);
        assert.deepEqual(harness.precisionChoices.map((choice) => choice.label), ["bf16", "fp16", "fp32"]);
        const before = node.serialize().widgets_values;
        node.onExecuted({ merge_loras: ["/a", "/b"], merge_weights: [0.5, 0.5], saved_path: [""] });
        const card = node.widgets.find((widget) => widget.name === "fbui_card");
        // querySelectorAll in the fixture supports classes; walk the actual DOM.
        const walk = (element) => [element, ...element.children.flatMap(walk)];
        const controls = () => walk(card.element).filter((element) => element._scrub);
        assert.equal(controls().length, 2);
        assert.deepEqual(controls().map((row) => row._scrub.value), [0.5, 0.5]);
        controls()[0]._scrub.edit(1.5);
        const edits = node.widgets[0].value;
        assert.equal(edits, '{"/a":1.5}');
        node.onExecuted({ merge_loras: ["/b", "/a", "/c", "/d"], merge_weights: [0.25, 0.25, 0.25, 0.25], saved_path: [""] });
        assert.deepEqual(controls().map((row) => row._scrub.value), [0.25, 1.5, 0.25, 0.25]);
        assert.ok(controls().every((row) => row._scrub.options.min === -1 && row._scrub.options.max === 2));
        assert.equal(node.widgets.filter((widget) => widget.element).length, 1);
        assert.equal(card.serialize, false);
        const saved = node.serialize();
        assert.deepEqual(saved.widgets_values, [edits, ...before.slice(1)]);
        saved.widgets_values[5] = "float32";
        const restored = new Node(renderer);
        restored.configure(saved);
        assert.deepEqual(restored.serialize(), saved);
        const legacy = new Node(renderer);
        legacy.configure({ properties: {}, widgets_values: before.slice(0, 6) });
        assert.deepEqual(legacy.serialize().widgets_values.slice(0, 6), before.slice(0, 6));
        assert.equal(legacy.widgets.find((item) => item.name === "ema").value, false);
        const restoredCard = restored.widgets.find((widget) => widget.name === "fbui_card");
        assert.equal(walk(restoredCard.element).filter((element) => element._scrub).length, 4);
        restored.arrange();
        assert.ok(restored.getConnectionPos(true, 1)[1] > restored.getConnectionPos(true, 0)[1]);
        assert.ok(harness.changes > 0);
        restored.onRemoved?.();
        legacy.onRemoved?.();
        node.onRemoved?.();
    });
}

for (const renderer of ["classic", "vue"]) {
    test(`${renderer}: EMA modes hide weights and preserve settings`, () => {
        const node = new Node(renderer);
        node.onExecuted({ merge_loras: ["/a", "/b"], saved_path: [""] });
        const card = node.widgets.find((widget) => widget.name === "fbui_card");
        const walk = (element) => [element, ...element.children.flatMap(walk)];
        const widget = (name) => node.widgets.find((item) => item.name === name);
        const set = (name, value) => { widget(name).value = value; widget(name).callback?.(); };
        assert.equal(walk(card.element).filter((element) => element._scrub).length, 2);
        walk(card.element).find((element) => element._path === "/b")._scrub.edit(-0.5);
        const weightPanel = walk(card.element).find((element) => element._scrub).parent.parent;
        set("ema", true);
        assert.equal(weightPanel.classList.contains("hidden"), true);
        assert.ok(!card.element.children.some((element) => element.textContent === "Checkpoints (oldest first)"));
        assert.deepEqual(harness.precisionChoices.map((choice) => choice.value), ["sigma_rel", "beta", "beta2"]);
        assert.deepEqual(harness.precisionChoices.map((choice) => choice.label), ["sigma", "beta", "interp."]);
        assert.match(harness.precisionChoices[2].title, /Interpolated beta to beta2/);
        assert.ok(walk(card.element).some((element) => JSON.stringify(element.infoLines) === JSON.stringify([
            "On: merge training checkpoints using EMA.",
            "Order affects the result: files are sorted by",
            "modification date, oldest first, not list order.",
            "Check dates: copying files can change them.",
            "Off: merge LoRAs using individual weights.",
        ])));
        assert.equal(walk(card.element).filter((element) => element.infoLines).length, 2);
        const rows = () => card.element.children;
        const row = (label) => rows().find((element) => element.children[0]?.textContent === label);
        assert.equal(row("sigma_rel").classList.contains("hidden"), false);
        assert.equal(row("beta").classList.contains("hidden"), true);
        set("ema_mode", "beta2");
        assert.equal(row("sigma_rel").classList.contains("hidden"), true);
        assert.equal(row("beta").classList.contains("hidden"), false);
        assert.equal(row("beta2").classList.contains("hidden"), false);
        set("beta", 0.83);
        const saved = node.serialize();
        const restored = new Node(renderer);
        restored.configure(saved);
        assert.deepEqual(restored.serialize(), saved);
        node.onExecuted({ merge_loras: ["/b", "/c", "/d"], saved_path: [""] });
        assert.ok(!walk(card.element).some((element) => /Merged in memory|Merged and saved/.test(element.textContent ?? "")));
        set("ema", false);
        assert.equal(weightPanel.classList.contains("hidden"), false);
        const rowsAfter = walk(card.element).filter((element) => element._scrub);
        assert.deepEqual(rowsAfter.map((element) => element._path), ["/b", "/c", "/d"]);
        assert.equal(rowsAfter[0]._scrub.value, -0.5);
        node.onRemoved?.();
        restored.onRemoved?.();
    });
}

for (const renderer of ["classic", "vue"]) {
    test(`${renderer}: preset buttons apply selected mode and respect linked controls`, async () => {
        const node = new Node(renderer);
        const card = node.widgets.find((item) => item.name === "fbui_card");
        const walk = (element) => [element, ...element.children.flatMap(walk)];
        const widget = (name) => node.widgets.find((item) => item.name === name);
        const set = (name, value) => { widget(name).value = value; widget(name).callback?.(); };
        const buttons = Object.fromEntries(walk(card.element).filter((element) =>
            ["Smooth", "Anti-overfit", "Balanced"].includes(element.textContent))
            .map((element) => [element.textContent, element]));
        assert.equal(Object.keys(buttons).length, 3);
        assert.equal(buttons.Smooth.parent.parent.classList.contains("hidden"), true);
        set("ema", true);
        assert.equal(buttons.Smooth.parent.parent.classList.contains("hidden"), false);
        const presetRow = buttons.Smooth.parent.parent;
        const visible = card.element.children.filter((element) => !element.classList.contains("hidden"));
        const presetIndex = visible.indexOf(presetRow);
        assert.equal(visible[presetIndex - 1].textContent, "Presets");
        assert.equal(visible[presetIndex - 2].children[0].textContent, "sigma_rel");
        const values = {
            "Smooth": [0.25, 0.95, 0.98],
            "Anti-overfit": [0.15, 0.8, 0.9],
            "Balanced": [0.2, 0.9, 0.95],
        };
        for (const [mode, indices] of [["sigma_rel", [0]], ["beta", [1]], ["beta2", [1, 2]]]) {
            set("ema_mode", mode);
            for (const [label, expected] of Object.entries(values)) {
                set("ema_presets", "[]");
                for (const [name, value] of [["sigma_rel", 0.11], ["beta", 0.37], ["beta2", 0.63]]) set(name, value);
                const before = [widget("sigma_rel").value, widget("beta").value, widget("beta2").value];
                const changes = harness.changes;
                await buttons[label].emit("click");
                const result = [widget("sigma_rel").value, widget("beta").value, widget("beta2").value];
                assert.deepEqual(result, before.map((value, i) => indices.includes(i) ? expected[i] : value));
                assert.equal(harness.changes, changes + 1);
                assert.equal(buttons[label].classList.contains("primary"), true);
                assert.equal(buttons[label]["aria-pressed"], "true");
                assert.equal(widget("ema_presets").value, JSON.stringify([label]));
            }
        }
        set("ema_presets", "[]");
        await buttons.Smooth.emit("click");
        await buttons.Balanced.emit("click");
        assert.deepEqual(JSON.parse(widget("ema_presets").value), ["Smooth", "Balanced"]);
        assert.equal(buttons.Smooth.classList.contains("primary"), true);
        assert.equal(buttons.Balanced.classList.contains("primary"), true);
        const betaRows = card.element.children.filter((element) => ["beta", "beta2"].includes(element.children[0]?.textContent));
        assert.ok(betaRows.every((row) => row.children[1].children[0].inert));
        assert.deepEqual(betaRows.map((row) => row.children[1].children[0].scrub.value), [0.9, 0.95]);
        set("ema_mode", "sigma_rel");
        const sigmaRow = card.element.children.find((element) => element.children[0]?.textContent === "sigma_rel");
        assert.equal(sigmaRow.children[1].children[0].scrub.value, 0.2);
        assert.equal(sigmaRow.children[1].children[0].inert, true);
        set("ema_mode", "beta2");
        await buttons.Balanced.emit("click");
        assert.deepEqual(JSON.parse(widget("ema_presets").value), ["Smooth"]);
        assert.equal(widget("beta").value, 0.95);
        await buttons.Smooth.emit("click");
        assert.equal(widget("ema_presets").value, "[]");
        assert.ok(betaRows.every((row) => !row.children[1].children[0].inert));
        assert.equal(widget("beta").value, 0.95);
        node.inputs.push({ name: "beta2", widget: { name: "beta2" }, link: 99 });
        const before = node.serialize();
        await buttons.Smooth.emit("click");
        assert.deepEqual(node.serialize(), before);
        assert.match(harness.notices.at(-1), /Disconnect the linked EMA sliders/);
        node.inputs.pop();
        node.inputs.push({ name: "ema_mode", widget: { name: "ema_mode" }, link: 100 });
        await buttons.Smooth.emit("click");
        assert.deepEqual(node.serialize(), before);
        assert.match(harness.notices.at(-1), /Disconnect the linked EMA toggle, mode, and presets/);
        node.inputs.pop();
        await buttons.Smooth.emit("click");
        const saved = node.serialize();
        const restored = new Node(renderer);
        restored.configure(saved);
        assert.deepEqual(restored.serialize(), saved);
        const restoredCard = restored.widgets.find((item) => item.name === "fbui_card");
        const restoredSmooth = walk(restoredCard.element).find((element) => element.textContent === "Smooth");
        assert.equal(restoredSmooth.classList.contains("primary"), true);
        set("ema", false);
        assert.equal(buttons.Smooth.parent.parent.classList.contains("hidden"), true);
        node.onRemoved?.();
        restored.onRemoved?.();
    });
}

test("save location button chooses folder/name without enabling or immediately saving", async () => {
    const node = new Node("classic");
    const card = node.widgets.find((widget) => widget.name === "fbui_card");
    const walk = (element) => [element, ...element.children.flatMap(walk)];
    const browse = walk(card.element).find((element) => element.textContent === "Save location...");
    const destination = walk(card.element).find((element) => element["aria-label"] === "Save destination");
    assert.equal(destination.tagName, "INPUT");
    assert.equal(destination.classList.contains("fbui-text"), true);
    assert.equal(destination.readOnly, true);
    assert.equal(destination.value, "");
    assert.equal(destination.placeholder, "No save destination chosen");
    harness.fetchApi = async (route) => {
        assert.equal(route, "/fbnodes/lora-browser/root");
        return { ok: true, json: async () => ({ ok: true, root: "/loras" }) };
    };
    await browse.emit("click");
    assert.equal(harness.browser.initialPath, "/loras");
    harness.browser.saveDestination.onSelect("/chosen/test.safetensors", { dir: "/chosen", filename: "test.safetensors" });
    assert.equal(node.widgets.find((widget) => widget.name === "save").value, false);
    assert.equal(node.widgets.find((widget) => widget.name === "save_directory").value, "/chosen");
    assert.equal(node.widgets.find((widget) => widget.name === "save_filename").value, "test.safetensors");
    assert.equal(destination.value, "/chosen/test.safetensors");
    assert.equal(destination.title, "/chosen/test.safetensors");
    harness.fetchApi = () => { throw new Error("Remembered folders should not query the root"); };
    await browse.emit("click");
    assert.equal(harness.browser.initialPath, "/chosen");
    assert.equal(harness.browser.saveDestination.filename, "test.safetensors");
    node.onRemoved?.();
});
