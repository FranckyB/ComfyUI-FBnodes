import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

const stub = `export const app = globalThis.__appearanceTestApp;`;
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (/\\/scripts\\/app\\.js$/.test(specifier)) return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
  return next(specifier, context);
}
export async function load(url, context, next) {
  const result = await next(url, context);
  const folder = new URL(url).searchParams.get("testFolder");
  if (folder && url.includes("/fbui/appearance.js")) {
    const source = result.source.toString().replace("new URL(import.meta.url)", "new URL(" + JSON.stringify("http://localhost/extensions/" + folder + "/fbui/appearance.js") + ")");
    return { ...result, format: "module", source };
  }
  return result;
}`)}`);

const styles = new Map();
globalThis.document = {
  getElementById: (id) => styles.get(id),
  createElement: () => ({}),
  head: { append: (style) => styles.set(style.id, style) },
};
const extensions = [];
const settings = new Map([["FBnodes.Appearance.NodeColor", "FB Blue"]]);
const writes = [];
const messages = [];
const app = globalThis.__appearanceTestApp = {
  extensionManager: { toast: { add: (message) => messages.push(message) }, setting: {
    get: (key) => settings.get(key),
    async set(key, value) {
      writes.push([key, value]);
      settings.set(key, value);
      extensions.flatMap((extension) => extension.settings ?? []).find((setting) => setting.id === key)?.onChange(value);
      return { status: "saved" };
    },
  } },
  canvas: { constructor: { node_colors: {} } },
  graph: { _nodes: [], setDirtyCanvas() {} },
  registerExtension(value) { extensions.push(value); },
};
class GraphNode {
  drawTitleText(_ctx, options) { return options.default_title_color; }
}
globalThis.LiteGraph = { LGraphNode: GraphNode };

const packs = ["FBnodes", "PromptManager", "H3RefModPicker"];
const modules = await Promise.all(packs.map((pack) => import(`../js/fbui/appearance.js?testFolder=${pack}`)));
for (let i = 0; i < packs.length; i++) modules[i].installAppearance({ settingsPrefix: packs[i] });

function nodeFor(pack) {
  class Node extends GraphNode {}
  Node.nodeData = { python_module: `custom_nodes.${pack}` };
  const node = new Node();
  node.widgets = [];
  extensions.find((extension) => extension.name === `${pack}.Appearance`).nodeCreated(node);
  return node;
}

test("one shared setting migrates legacy blue and updates all three packs and the native swatch", async () => {
  const registered = extensions.flatMap((extension) => extension.settings);
  assert.equal(registered.length, 1);
  const setting = registered[0];
  assert.equal(setting.id, "FBUI.Appearance.NodeColor");
  assert.deepEqual(setting.category, ["FBnodes", "Appearance", "Node appearance"]);
  assert.ok(!setting.options.includes("FB Blue"));
  await Promise.all(extensions.map((extension) => extension.setup()));
  assert.deepEqual(writes, [["FBUI.Appearance.NodeColor", "Midnight Harbor"]]);
  assert.equal(app.canvas.constructor.node_colors.fbBlue.bgcolor, "#161b22");

  const nodes = packs.map(nodeFor);
  const manual = nodeFor("PromptManager");
  manual.color = "red";
  manual.bgcolor = "green";
  app.graph._nodes = [nodes[0], manual, { subgraph: { _nodes: [nodes[1], nodes[2]] } }];
  const swatch = app.canvas.constructor.node_colors.fbBlue;
  await app.extensionManager.setting.set(setting.id, "Porcelain");
  for (const [index, node] of nodes.entries()) {
    assert.equal(node.color, "#e4e9ef");
    assert.equal(node.bgcolor, "#f5f7fa");
    assert.equal(node.drawTitleText(null, {}), "#202d3b");
    assert.match(styles.get(`fbui-appearance-${packs[index]}`).textContent, /--fbui-card:#ffffff/);
  }
  assert.deepEqual([manual.color, manual.bgcolor], ["red", "green"]);
  assert.equal(swatch, app.canvas.constructor.node_colors.fbBlue);
  assert.deepEqual(swatch, { color: "#e4e9ef", bgcolor: "#f5f7fa", groupcolor: "#e4e9ef" });
  assert.match(styles.get("fbui-appearance-FBnodes").textContent, /\[data-testid="fbBlue"\]\{color:#f5f7fa!important\}/);
  assert.equal(nodeFor("PromptManager").color, "#e4e9ef");

  nodes[0].color = "#1b3350";
  nodes[0].bgcolor = "#161b22";
  nodes[0].onConfigure();
  assert.equal(nodes[0].color, "#e4e9ef");
  await app.extensionManager.setting.set(setting.id, "Theme default");
  assert.equal(nodes[0].color, undefined);
  assert.equal(swatch.color, undefined);
  assert.equal(swatch.bgcolor, undefined);
});

test("a standalone companion migrates its own old preference", async () => {
  delete app[Symbol.for("fbui.appearance")];
  extensions.length = 0;
  writes.length = 0;
  settings.clear();
  settings.set("PromptManager.Appearance.NodeColor", "Ember Workshop");
  modules[1].installAppearance({ settingsPrefix: "PromptManager" });
  await extensions[0].setup();
  assert.deepEqual(writes, [["FBUI.Appearance.NodeColor", "Ember Workshop"]]);
  assert.equal(nodeFor("PromptManager").color, "#483b34");
  assert.equal(app.canvas.constructor.node_colors.fbBlue.bgcolor, "#282724");
});

test("the saved shared preference wins over old pack preferences", async () => {
  delete app[Symbol.for("fbui.appearance")];
  extensions.length = 0;
  writes.length = 0;
  settings.set("FBUI.Appearance.NodeColor", "Porcelain");
  modules[2].installAppearance({ settingsPrefix: "H3RefModPicker" });
  await extensions[0].setup();
  assert.equal(writes.length, 0);
  assert.equal(nodeFor("H3RefModPicker").color, "#e4e9ef");
});

test("a failed migration reports the settings error", async () => {
  delete app[Symbol.for("fbui.appearance")];
  extensions.length = 0;
  settings.delete("FBUI.Appearance.NodeColor");
  messages.length = 0;
  const save = app.extensionManager.setting.set;
  app.extensionManager.setting.set = async () => ({ status: "refused" });
  try {
    modules[0].installAppearance({ settingsPrefix: "FBnodes" });
    await extensions[0].setup();
    assert.match(messages.at(-1).detail, /refused/);
  } finally {
    app.extensionManager.setting.set = save;
  }
});
