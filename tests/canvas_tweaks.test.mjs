import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

const stub = `export const app = globalThis.__fbCanvasTestApp;`;
const hooks = `
export async function resolve(specifier, context, next) {
    if (/\\/scripts\\/app\\.js$/.test(specifier)) return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
    return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const shapes = { BOX_SHAPE: 1, ROUND_SHAPE: 2, CARD_SHAPE: 3, CIRCLE_SHAPE: 4, ROUND_RADIUS: 8, NODE_BOX_OUTLINE_COLOR: "white" };
globalThis.LiteGraph = { ...shapes, vueNodesMode: false };

const values = new Map();
const messages = [];
let extension;
let writes = 0;
const canvas = {
    dirty: 0,
    setDirty() { this.dirty++; },
    drawNodeShape(node, ctx) {
        for (const getStyle of Object.values(node.strokeStyles)) {
            const style = getStyle.call(node);
            if (style) ctx.native.push(style);
        }
        return "original result";
    },
};
globalThis.__fbCanvasTestApp = {
    canvas,
    extensionManager: {
        setting: {
            get: (key) => values.get(key),
            async set(key, value) { writes++; values.set(key, value); return { status: "saved" }; },
        },
        toast: { add: (message) => messages.push(message) },
    },
    registerExtension(value) { extension = value; },
};

await import("../js/canvas_tweaks.js");
const command = extension.commands[0];
const key = "FBnodes.CanvasTweaks.EdgeOutlines";

function context() {
    return {
        native: [], paths: [], strokes: [], clips: 0,
        save() {}, restore() {},
        beginPath() {},
        rect(...args) { this.paths.push(["rect", ...args]); },
        roundRect(...args) { this.paths.push(["roundRect", ...args]); },
        arc(...args) { this.paths.push(["arc", ...args]); },
        clip() { this.clips++; },
        stroke() { this.strokes.push({ color: this.strokeStyle, width: this.lineWidth, alpha: this.globalAlpha, clipped: this.clips }); },
    };
}

function node(shape = shapes.BOX_SHAPE) {
    return {
        pos: [100, 200],
        boundingRect: [100, 170, 140, 110],
        renderingShape: shape,
        strokeStyles: {
            error() { return this.has_errors ? { padding: 12, lineWidth: 10, color: "red" } : undefined; },
            selected() { return this.selected ? { padding: this.has_errors ? 20 : undefined } : undefined; },
            running() { return this.running ? { color: "#0f0", lineWidth: 3 } : undefined; },
            dragOver() { return this.dragOver ? { color: "dodgerblue" } : undefined; },
            executionError() { return this.executionError ? { color: "red", lineWidth: 3 } : undefined; },
            other() { return { color: "blue" }; },
        },
    };
}

test("menu toggle preserves defaults, renders exact edges, and persists", async () => {
    assert.equal(extension.name, "FBnodes.CanvasTweaks");
    assert.deepEqual(extension.menuCommands[0].path, ["FBnodes", "Canvas Tweaks"]);
    assert.equal(command.label, "Fix node selection outline");
    assert.equal(command.active(), false);
    const original = canvas.drawNodeShape;
    extension.setup();
    assert.equal(canvas.drawNodeShape, original);

    await command.function();
    assert.equal(command.active(), true);
    assert.equal(values.get(key), true);
    assert.equal(canvas.dirty, 1);
    assert.notEqual(canvas.drawNodeShape, original);

    const item = node();
    item.selected = true;
    item.has_errors = true;
    const styles = item.strokeStyles;
    const ctx = context();
    assert.equal(canvas.drawNodeShape(item, ctx, [140, 80]), "original result");
    assert.equal(item.strokeStyles, styles);
    assert.deepEqual(ctx.paths, [["rect", 0, -30, 140, 110], ["rect", 0, -30, 140, 110]]);
    assert.deepEqual(ctx.strokes, [
        { color: "red", width: 10, alpha: 0.8, clipped: 1 },
        { color: "white", width: 2, alpha: 0.8, clipped: 2 },
    ]);
    assert.deepEqual(ctx.native, [{ color: "blue" }]);

    const errorOnly = node();
    errorOnly.has_errors = true;
    const errorContext = context();
    canvas.drawNodeShape(errorOnly, errorContext, [140, 80]);
    assert.deepEqual(errorContext.paths, [["rect", 0, -30, 140, 110]]);
    assert.equal(errorContext.strokes[0].color, "red");

    const active = node();
    active.running = true;
    active.executionError = true;
    const activeContext = context();
    canvas.drawNodeShape(active, activeContext, [140, 80]);
    assert.deepEqual(activeContext.paths, [["rect", 0, -30, 140, 110], ["rect", 0, -30, 140, 110]]);
    assert.deepEqual(activeContext.strokes, [
        { color: "#0f0", width: 4, alpha: 0.8, clipped: 1 },
        { color: "red", width: 4, alpha: 0.8, clipped: 2 },
    ]);
    assert.deepEqual(activeContext.native, [{ color: "blue" }]);

    const hovered = node();
    hovered.selected = true;
    hovered.dragOver = true;
    let executeHovered = true;
    hovered.strokeStyles.outputNode = function () {
        return this.selected && executeHovered ? { color: "orange", lineWidth: 2, padding: 10 } : undefined;
    };
    const hoverStyles = hovered.strokeStyles;
    const hoverContext = context();
    canvas.drawNodeShape(hovered, hoverContext, [140, 80]);
    assert.equal(hovered.strokeStyles, hoverStyles);
    assert.deepEqual(hoverContext.paths, Array(3).fill(["rect", 0, -30, 140, 110]));
    assert.deepEqual(hoverContext.strokes, [
        { color: "white", width: 2, alpha: 0.8, clipped: 1 },
        { color: "dodgerblue", width: 2, alpha: 0.8, clipped: 2 },
        { color: "orange", width: 4, alpha: 0.8, clipped: 3 },
    ]);
    assert.deepEqual(hoverContext.native, [{ color: "blue" }]);
    executeHovered = false;
    const unhoveredContext = context();
    canvas.drawNodeShape(hovered, unhoveredContext, [140, 80]);
    assert.equal(unhoveredContext.strokes.length, 2);

    const custom = node();
    custom.strokeStyles.running = () => ({ color: "purple", lineWidth: 4 });
    const customContext = context();
    canvas.drawNodeShape(custom, customContext, [140, 80]);
    assert.equal(customContext.strokes[0].width, 8);

    for (const [shape, expected] of [
        [shapes.ROUND_SHAPE, ["roundRect", 0, -30, 140, 110, [8]]],
        [shapes.CARD_SHAPE, ["roundRect", 0, -30, 140, 110, [8, 8, 0, 0]]],
        [shapes.CIRCLE_SHAPE, ["arc", 70, 40, 70, 0, Math.PI * 2]],
    ]) {
        const shaped = node(shape);
        shaped.running = true;
        const drawn = context();
        canvas.drawNodeShape(shaped, drawn, [140, 80]);
        assert.deepEqual(drawn.paths, [expected]);
    }

    canvas.low_quality = true;
    const lowQuality = node(shapes.ROUND_SHAPE);
    lowQuality.selected = true;
    const lowQualityContext = context();
    canvas.drawNodeShape(lowQuality, lowQualityContext, [140, 80]);
    assert.deepEqual(lowQualityContext.paths, [["rect", 0, -30, 140, 110]]);
    canvas.low_quality = false;

    globalThis.LiteGraph.vueNodesMode = true;
    const vue = context();
    canvas.drawNodeShape(item, vue, [140, 80]);
    assert.equal(vue.paths.length, 0);
    assert.equal(vue.native.length, 3);
    globalThis.LiteGraph.vueNodesMode = false;

    const throwing = node();
    const originalStyles = throwing.strokeStyles;
    throwing.strokeStyles.selected = () => { throw new Error("draw failed"); };
    assert.throws(() => canvas.drawNodeShape(throwing, context(), [140, 80]), /draw failed/);
    assert.equal(throwing.strokeStyles, originalStyles);

    await command.function();
    assert.equal(command.active(), false);
    assert.equal(values.get(key), false);
    assert.equal(writes, 2);
    const disabled = context();
    active.selected = true;
    active.has_errors = true;
    canvas.drawNodeShape(active, disabled, [140, 80]);
    assert.equal(disabled.paths.length, 0);
    assert.equal(disabled.native.length, 5);
    assert.equal(disabled.native[0].lineWidth, 10);
    assert.equal(disabled.native[2].lineWidth, 3);
    assert.equal(disabled.native[3].lineWidth, 3);
    executeHovered = true;
    const disabledHover = context();
    canvas.drawNodeShape(hovered, disabledHover, [140, 80]);
    assert.equal(disabledHover.paths.length, 0);
    assert.deepEqual(disabledHover.native, [
        { padding: undefined },
        { color: "dodgerblue" },
        { color: "blue" },
        { color: "orange", lineWidth: 2, padding: 10 },
    ]);

    values.set(key, true);
    const patched = canvas.drawNodeShape;
    extension.setup();
    assert.equal(canvas.drawNodeShape, patched);
    assert.equal(command.active(), true);
});

test("reports unsupported canvas and settings persistence failures", async () => {
    values.set(key, false);
    const original = canvas.drawNodeShape;
    canvas.drawNodeShape = undefined;
    const before = writes;
    await command.function();
    assert.equal(writes, before);
    assert.match(messages.at(-1).detail, /not supported/);
    canvas.drawNodeShape = original;

    const setting = globalThis.__fbCanvasTestApp.extensionManager.setting;
    const save = setting.set;
    setting.set = async () => ({ status: "refused", statusText: "read only" });
    await command.function();
    assert.match(messages.at(-1).detail, /read only/);
    assert.equal(command.active(), false);
    setting.set = save;
});

test("control and color menu options persist independently and restore on setup", async () => {
    let style;
    globalThis.document = {
        getElementById: () => style ?? null,
        createElement: () => ({ remove() { style = null; } }),
        head: { append(element) { style = element; } },
    };
    canvas.drawNodeWidgets = () => {};
    canvas.drawNode = () => {};
    const controls = extension.commands.find((item) => item.id.endsWith("classicControls"));
    const colors = extension.commands.find((item) => item.id.endsWith("defaultColors"));
    assert.equal(controls.active(), false);
    assert.equal(colors.active(), false);
    await controls.function();
    assert.equal(controls.active(), true);
    assert.equal(colors.active(), false);
    assert.ok(style);
    await colors.function();
    assert.equal(colors.active(), true);
    assert.equal(values.get("FBnodes.CanvasTweaks.ClassicControls"), true);
    assert.equal(values.get("FBnodes.CanvasTweaks.DefaultColors"), true);
    style.remove();
    extension.setup();
    assert.ok(style);
    await controls.function();
    assert.equal(controls.active(), false);
    assert.equal(colors.active(), true);
    assert.equal(style, null);
    await colors.function();
    assert.equal(colors.active(), false);
});

test("new node colors do not affect existing nodes or configured workflows", () => {
    const colorKey = "FBnodes.CanvasTweaks.DefaultColors";
    function Node() {}
    Node.prototype.configure = function (data) { Object.assign(this, data); return "configured"; };
    const existing = new Node();
    values.set(colorKey, false);
    const off = new Node();
    extension.nodeCreated(off);
    assert.equal(off.color, undefined);
    values.set(colorKey, true);
    const fresh = new Node();
    extension.nodeCreated(fresh);
    assert.equal(fresh.color, "#1b3350");
    assert.equal(fresh.bgcolor, "#161b22");
    values.set("FBUI.Appearance.NodeColor", "Ember Workshop");
    const ember = new Node();
    extension.nodeCreated(ember);
    assert.equal(ember.color, "#483b34");
    assert.equal(ember.bgcolor, "#282724");
    values.set("FBUI.Appearance.NodeColor", "Theme default");
    const themed = new Node();
    extension.nodeCreated(themed);
    assert.equal(themed.color, undefined);
    values.delete("FBUI.Appearance.NodeColor");
    assert.equal(existing.color, undefined);
    const loaded = new Node();
    extension.nodeCreated(loaded);
    assert.equal(loaded.configure({ title: "loaded" }), "configured");
    assert.equal(loaded.color, undefined);
    assert.equal(loaded.bgcolor, undefined);
    assert.equal(loaded.configure, Node.prototype.configure);
    const colored = new Node();
    extension.nodeCreated(colored);
    colored.configure({ color: "red", bgcolor: "green" });
    assert.equal(colored.color, "red");
    assert.equal(colored.bgcolor, "green");
    const classColored = new Node();
    Node.color = "purple";
    extension.nodeCreated(classColored);
    assert.equal(classColored.color, undefined);
    delete Node.color;
    const explicit = new Node();
    explicit.color = "orange";
    extension.nodeCreated(explicit);
    assert.equal(explicit.color, "orange");
    assert.equal(explicit.bgcolor, undefined);
    values.set(colorKey, false);
    assert.equal(fresh.color, "#1b3350");
});
