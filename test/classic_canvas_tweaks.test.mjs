import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

const stub = `export const app = {};`;
const hooks = `
export async function resolve(specifier, context, next) {
    if (/\\/scripts\\/app\\.js$/.test(specifier)) return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
    return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const { installClassicControls, setTextareaStyle } = await import("../js/canvas_tweaks/classic_controls.js");
globalThis.LiteGraph = { NODE_WIDGET_HEIGHT: 20, NODE_DEFAULT_COLOR: "theme title", NODE_DEFAULT_BGCOLOR: "theme body", vueNodesMode: false };

function context() {
    const calls = [];
    const ctx = { calls, fillStyle: "original fill", strokeStyle: "original stroke" };
    const stack = [];
    for (const name of ["beginPath", "roundRect", "rect", "moveTo", "lineTo", "fill", "stroke", "fillRect", "strokeRect", "clip"]) {
        ctx[name] = (...args) => calls.push([name, ...args, ...(name === "fill" || name === "fillRect" ? [ctx.fillStyle] : [])]);
    }
    ctx.save = () => { calls.push(["save"]); stack.push({ fillStyle: ctx.fillStyle, strokeStyle: ctx.strokeStyle }); };
    ctx.restore = () => { calls.push(["restore"]); Object.assign(ctx, stack.pop()); };
    return ctx;
}

function drawStepped(ctx, width, y, height) {
    ctx.beginPath();
    ctx.roundRect(15, y, width - 30, height, [height * 0.5]);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(31, y + 5);
    ctx.lineTo(21, y + height * 0.5);
    ctx.lineTo(31, y + height - 5);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(width - 31, y + 5);
    ctx.lineTo(width - 21, y + height * 0.5);
    ctx.lineTo(width - 31, y + height - 5);
    ctx.fill();
}

test("built-in controls are restyled without replacing widgets or their handlers", () => {
    let active = false;
    const canvas = {
        drawNodeWidgets(node, _pos, ctx) {
            for (const widget of node.widgets) {
                if (widget.draw) widget.draw(ctx);
                else if (widget.type === "slider") {
                    ctx.fillRect(15, widget.y, 110, 20);
                    ctx.fillRect(15, widget.y, 55, 20);
                    ctx.strokeRect(15, widget.y, 110, 20);
                } else drawStepped(ctx, 140, widget.y, 20);
            }
        },
    };
    const original = canvas.drawNodeWidgets;
    assert.equal(installClassicControls(canvas, () => active), true);
    const patched = canvas.drawNodeWidgets;
    assert.equal(installClassicControls(canvas, () => active), true);
    assert.equal(canvas.drawNodeWidgets, patched);
    const handler = () => "unchanged";
    const node = {
        renderingSize: [140, 100],
        widgets: [
            { type: "combo", y: 10, callback: handler },
            { type: "number", y: 40, callback: handler },
            { type: "slider", y: 70, callback: handler },
            { type: "combo", y: 100, draw: (ctx) => drawStepped(ctx, 140, 100, 20) },
        ],
    };
    const before = context();
    canvas.drawNodeWidgets(node, null, before);
    assert.deepEqual(before.calls.find((call) => call[0] === "roundRect"), ["roundRect", 15, 10, 110, 20, [10]]);
    active = true;
    const ctx = context();
    canvas.drawNodeWidgets(node, null, ctx);
    const rounded = ctx.calls.filter((call) => call[0] === "roundRect");
    assert.deepEqual(rounded, [
        ["roundRect", 15, 10, 110, 20, [6]],
        ["roundRect", 15, 40, 110, 20, [6]],
        ["roundRect", 15, 70, 110, 20, [6]],
        ["roundRect", 15, 70, 110, 20, [6]],
        ["roundRect", 15, 70, 110, 20, [6]],
        ["roundRect", 15, 100, 110, 20, [10]],
    ]);
    assert.deepEqual(ctx.calls.filter((call) => call[0] === "fill").map((call) => call.at(-1)), Array(5).fill("original fill"));
    assert.deepEqual(ctx.calls.filter((call) => call[0] === "fillRect").map((call) => call.at(-1)), ["original fill", "original fill"]);
    assert.equal(ctx.calls.filter((call) => call[0] === "strokeRect").length, 0);
    assert.equal(ctx.calls.filter((call) => call[0] === "clip").length, 2);
    assert.equal(node.widgets[0].callback, handler);
    assert.equal(node.widgets[1].callback, handler);
    assert.equal(node.widgets[2].callback, handler);
    assert.equal(node.widgets[0].draw, undefined);
    assert.notEqual(canvas.drawNodeWidgets, original);

    globalThis.LiteGraph.vueNodesMode = true;
    const vue = context();
    canvas.drawNodeWidgets(node, null, vue);
    assert.deepEqual(vue.calls, before.calls);
    globalThis.LiteGraph.vueNodesMode = false;
    active = false;
    const restored = context();
    canvas.drawNodeWidgets(node, null, restored);
    assert.deepEqual(restored.calls, before.calls);
});

test("textarea styling is scoped to the Classic DOM overlay and removable", () => {
    let style;
    globalThis.document = {
        getElementById: () => style ?? null,
        createElement: () => ({ remove() { style = null; } }),
        head: { append(element) { style = element; } },
    };
    setTextareaStyle(true);
    assert.match(style.textContent, /\[data-testid="dom-widgets"\] textarea\.comfy-multiline-input/);
    assert.match(style.textContent, /border-radius: 6px/);
    assert.doesNotMatch(style.textContent, /background|color|border:/);
    const existing = style;
    setTextareaStyle(true);
    assert.equal(style, existing);
    setTextareaStyle(false);
    assert.equal(style, null);
});
