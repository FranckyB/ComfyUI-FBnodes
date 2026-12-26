import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

class Element {
    constructor(tag = "div") {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.className = "";
        this.style = { setProperty() {} };
        this.dataset = {};
        this.classList = {
            contains: (name) => this.className.split(" ").includes(name),
            toggle: (name, on = !this.classList.contains(name)) => {
                const names = new Set(this.className.split(" ").filter(Boolean));
                if (on) names.add(name); else names.delete(name);
                this.className = [...names].join(" ");
            },
            add: (...names) => names.forEach((name) => this.classList.toggle(name, true)),
        };
    }
    append(...children) { children.forEach((child) => { child.parent = this; this.children.push(child); }); }
    addEventListener() {}
    setAttribute() {}
    closest(selector) {
        if (selector === ".fbui-row") return this.classList.contains("fbui-row") ? this : this.parent?.closest(selector) ?? null;
        return null;
    }
    querySelectorAll(selector) {
        const found = [];
        for (const child of this.children) {
            if (selector.includes(".fbui-label") && child.classList.contains("fbui-label")) found.push(child);
            found.push(...child.querySelectorAll(selector));
        }
        return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getContext() { return { measureText: () => ({ width: 0 }) }; }
}

globalThis.seedHarness = {};
const mocks = {
    "/scripts/app.js": "export const app = { registerExtension: (extension) => globalThis.seedHarness.extension = extension };",
    "/js/fbui/comfy.js": "export const notifyChange = () => {};",
    "/js/fbui/controls.js": `export const button = () => document.createElement("button");
        export const toggleSwitch = () => ({ root: document.createElement("button"), set() {} });
        export const segmented = toggleSwitch; export const info = button; export const ICONS = {};`,
    "/js/fbui/scrub.js": `export const makeScrub = () => ({ root: document.createElement("input"), set() {} });
        export const scrubSteps = () => ({ step: 1, fineStep: 1, decimals: 0 });`,
};
register(`data:text/javascript,${encodeURIComponent(`
    const mocks = ${JSON.stringify(mocks)};
    export async function resolve(specifier, context, next) {
        const path = new URL(specifier, context.parentURL).pathname;
        const key = Object.keys(mocks).find((key) => path.endsWith(key));
        if (key) return { url: "data:text/javascript," + encodeURIComponent(mocks[key]), shortCircuit: true };
        return next(specifier, context);
    }
`)}`);
globalThis.document = {
    createElement: (tag) => new Element(tag),
    getElementById: () => ({}),
    head: new Element(),
};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
await import("../js/seed.js");

class Widget {
    constructor(name, value, options = {}) { this.name = name; this.value = value; this.options = options; }
    get options() { return this._options; }
    set options(value) { this._options = value; }
}

class Node {
    constructor() {
        this.size = [300, 180];
        this.pos = [0, 0];
        this.inputs = ["seed", "randomize"].map((name) => ({ name, widget: { name }, link: null }));
        this.widgets = [new Widget("seed", 7), new Widget("control_after_generate", "fixed"), new Widget("randomize", true)];
        this.graph = { setDirtyCanvas() {} };
        this.onNodeCreated();
    }
    computeSize() {
        const widget = this.widgets.find((item) => item.name === "fbui_card");
        return [190, 30 + (widget?.computeSize(190)[1] ?? 0)];
    }
    setSize(size) { this.size = size; }
    addDOMWidget(name, type, element, options) {
        const widget = { name, type, element, options, node: this, y: 30 };
        this.widgets.push(widget);
        return widget;
    }
    getWidgetOnPos() { return this.widgets.find((widget) => widget.name === "fbui_card"); }
    configure(values, size) {
        this.widgets.filter((widget) => widget.serialize !== false).forEach((widget, index) => { widget.value = values[index]; });
        this.size = size;
        this.onConfigure();
    }
    serialize() { return this.widgets.filter((widget) => widget.serialize !== false).map((widget) => widget.value); }
}
globalThis.seedHarness.extension.beforeRegisterNodeDef(Node, { name: "SeedPlus" });

test("compact card keeps its controls and sockets aligned", async () => {
    const node = new Node();
    await Promise.resolve();
    const card = node.widgets.find((widget) => widget.name === "fbui_card");
    assert.equal(card.options.margin, 4);
    assert.equal(card.computeSize(190)[1], 54);
    assert.equal(node.size[1], 84);
    assert.equal(node.widgets[0].y + 10, card.y + 4 + 10 + 13);
    globalThis.app = { canvas: { linkConnector: { isConnecting: true } } };
    assert.equal(node.getWidgetOnPos(0, card.y + 4 + 10 + 1), node.widgets[0]);
    delete globalThis.app;
});

test("saved dimensions and widget values survive configure", async () => {
    const node = new Node();
    const values = [12345, "fixed", false];
    node.configure(values, [360, 170]);
    await Promise.resolve();
    assert.deepEqual(node.size, [360, 170]);
    assert.deepEqual(node.serialize(), values);
});
