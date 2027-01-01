import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { openHelp } from "../js/fbui/controls.js";
import { openMenu, openModal, openViewer } from "../js/fbui/modal.js";
import { packFromUrl, themePackElement } from "../js/fbui/theme.js";

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.classList = { add() {}, toggle() {} };
  }
  append(...items) { this.children.push(...items); for (const item of items) item.isConnected = true; }
  replaceChildren(...items) { this.children = items; }
  addEventListener() {}
  remove() { this.isConnected = false; }
  focus() {}
  showModal() { assert.equal(this.isConnected, true); this.open = true; }
  close() { this.open = false; }
  contains() { return false; }
  insertAdjacentHTML() {}
  getBoundingClientRect() { return { right: 0, bottom: 0, width: 0, height: 0 }; }
}

const head = new Element("head");
const body = new Element("body");
globalThis.document = {
  head, body,
  createElement: (tag) => new Element(tag),
  getElementById: (id) => head.children.find((element) => element.id === id),
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = { innerWidth: 1200, innerHeight: 800 };

test("pack identity follows the source or the kit URL", async () => {
  assert.equal(packFromUrl("http://localhost/extensions/My%20Pack/fbui/theme.js"), "My%20Pack");
  assert.equal(packFromUrl("file:///tmp/theme.js"), "");
  const target = new Element("div");
  themePackElement(target, { closest: () => ({ dataset: { fbuiPack: "pack-a" } }) });
  assert.equal(target.dataset.fbuiPack, "pack-a");
  const source = await readFile(new URL("../js/fbui/theme.js", import.meta.url), "utf8");
  const code = source.replaceAll("import.meta.url", JSON.stringify("http://localhost/extensions/pack-b/fbui/theme.js"));
  const kit = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  const standalone = new Element("div");
  kit.themePackElement(standalone);
  assert.equal(standalone.dataset.fbuiPack, "pack-b");
});

test("body-level kit surfaces retain their originating pack", () => {
  const source = { closest: () => ({ dataset: { fbuiPack: "pack-b" } }) };
  const modal = openModal({ source });
  assert.equal(modal.overlay.dataset.fbuiPack, "pack-b");
  const menu = openMenu(0, 0, [], { source });
  assert.equal(menu.menu.dataset.fbuiPack, "pack-b");
  const viewer = openViewer([{ url: "preview.png" }], 0, { source });
  assert.equal(body.children.at(-1).dataset.fbuiPack, "pack-b");
  const surface = body.children.at(-1);
  assert.equal(surface.tagName, "DIALOG");
  assert.equal(surface.open, true);
  const closeHelp = openHelp(["Help"], { left: 0, top: 0, bottom: 0 }, { keep: source });
  assert.equal(body.children.at(-1).dataset.fbuiPack, "pack-b");
  closeHelp();
  viewer.close();
  assert.equal(surface.open, false);
  assert.equal(surface.isConnected, false);
  menu.close();
  modal.close();
});
