import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

const stub = `export const app = globalThis.__fbThemeTestApp;`;
const hooks = `
export async function resolve(specifier, context, next) {
    if (/\\/scripts\\/app\\.js$/.test(specifier)) return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
    return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const messages = [];
const writes = [];
let extension;
let stored;
let outcome;
globalThis.__fbThemeTestApp = {
    extensionManager: {
        setting: {
            get(key) {
                assert.equal(key, "Comfy.CustomColorPalettes");
                return stored;
            },
            async set(key, value) {
                writes.push([key, value]);
                if (outcome instanceof Error) throw outcome;
                if (!outcome || outcome.status === "saved") stored = value;
                return outcome ?? { status: "saved" };
            },
        },
        toast: { add(message) { messages.push(message); } },
    },
    registerExtension(value) { extension = value; },
};

const { FB_NODES_THEME } = await import("../js/fbnodes_theme.js");

test("theme uses FBnodes colors and native square nodes", () => {
    assert.equal(FB_NODES_THEME.id, "fbnodes-square");
    assert.equal(FB_NODES_THEME.name, "FBnodes (Square)");
    assert.deepEqual(FB_NODES_THEME.colors.node_slot, {});
    assert.equal(FB_NODES_THEME.colors.litegraph_base.NODE_DEFAULT_SHAPE, 1);
    assert.equal(FB_NODES_THEME.colors.litegraph_base.NODE_DEFAULT_COLOR, "#1b3350");
    assert.equal(FB_NODES_THEME.colors.litegraph_base.NODE_DEFAULT_BGCOLOR, "#161b22");
    assert.equal(FB_NODES_THEME.colors.litegraph_base.WIDGET_BGCOLOR, "#2b3036");
    for (const section of Object.values(FB_NODES_THEME.colors)) {
        for (const value of Object.values(section)) {
            assert.ok(typeof value === "string" || typeof value === "number");
        }
    }
});

test("registers once without replacing palettes or selecting a theme", async () => {
    stored = { personal: { id: "personal", name: "My palette" } };
    writes.length = 0;
    await extension.setup();
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0], "Comfy.CustomColorPalettes");
    assert.deepEqual(stored.personal, { id: "personal", name: "My palette" });
    assert.deepEqual(stored[FB_NODES_THEME.id], FB_NODES_THEME);

    stored[FB_NODES_THEME.id] = { id: FB_NODES_THEME.id, name: "Customized" };
    await extension.setup();
    assert.equal(writes.length, 1);
    assert.equal(stored[FB_NODES_THEME.id].name, "Customized");
});

test("reports invalid data and persistence failures", async () => {
    messages.length = 0;
    writes.length = 0;
    stored = [];
    await extension.setup();
    assert.equal(writes.length, 0);
    assert.match(messages.pop().detail, /not a dictionary/);
    stored = {};
    outcome = { status: "refused" };
    await extension.setup();
    assert.match(messages.pop().detail, /refused/);
    outcome = new Error("offline");
    await extension.setup();
    assert.match(messages.pop().detail, /offline/);
});
