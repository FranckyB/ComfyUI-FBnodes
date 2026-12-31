import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

// Minimal DOM with capture/bubble dispatch; the production browser's item
// handlers run unchanged, while the UI kit and backend are stand-ins.
class Element {
    constructor(tag = "div", classes = "", text = "") {
        this.tagName = tag.toUpperCase();
        this.className = classes;
        this.textContent = text;
        this.children = [];
        this.style = {};
        this.hidden = false;
        this.listeners = new Map();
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
    addEventListener(type, fn, options) {
        const capture = options === true || options?.capture === true;
        const listeners = this.listeners.get(type) ?? [];
        listeners.push({ fn, capture });
        this.listeners.set(type, listeners);
    }
    removeEventListener(type, fn) {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item.fn !== fn));
    }
    append(...children) {
        for (const child of children) {
            child.parent = this;
            this.children.push(child);
        }
    }
    replaceChildren(...children) {
        this.children.forEach((child) => { child.parent = null; });
        this.children = [];
        this.append(...children);
    }
    removeAttribute(key) { delete this[key]; }
    load() {}
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
    }
    contains(target) { return target === this || this.children.some((child) => child.contains(target)); }
    querySelectorAll(selector) {
        const matches = (item) => selector.startsWith(".")
            ? item.classList.contains(selector.slice(1))
            : item.tagName === selector.toUpperCase();
        return this.children.flatMap((child) => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    focus() {}
    scrollIntoView() {}
    emit(type, options = {}) {
        const event = {
            type, target: this, button: 0, buttons: 1, pointerId: 1, isPrimary: true, detail: 1,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.stopped = true; },
            stopImmediatePropagation() { this.stopped = true; },
            ...options,
        };
        const chain = [];
        for (let item = this; item; item = item.parent) chain.push(item);
        for (const capture of [true, false]) {
            for (const item of capture ? [...chain].reverse() : chain) {
                event.currentTarget = item;
                for (const listener of item.listeners.get(type) ?? []) {
                    if (listener.capture === capture) listener.fn(event);
                }
                if (event.stopped) return event;
            }
        }
        return event;
    }
}

const harness = globalThis.browserHarness = {
    el: (...args) => new Element(...args),
    button(label, options = {}) {
        const button = new Element("button");
        button.append(new Element("span", "", label));
        button.title = options.title;
        if (options.onClick) button.addEventListener("click", options.onClick);
        return button;
    },
    openModal(options) {
        const overlay = new Element();
        const modal = new Element();
        overlay.append(modal);
        modal.append(...options.body, ...(options.footer ?? []));
        document.body.append(overlay);
        const result = { overlay, modal, isTop: () => !result.closed,
            close() { result.closed = true; overlay.remove(); options.onClose(); } };
        harness.modal = result;
        return result;
    },
    listing(path) {
        return {
            current_path: path, parent_path: "/",
            roots: ["/files", "/output"],
            dirs: [{ name: "sub", path: "/files/sub" }],
            files: ["a.pt", "b.pt", "c.pt", "d.pt"].map((name, index) => ({ name, path: `${path}/${name}`, size: index })),
        };
    },
};
const defaultListing = harness.listing;
const mocks = {
    "./path_browser.js": `export const BROWSER_ROUTES = { list: "/list", videoFrame: "/frame" };
        export const getCustomPresetPath = () => "";
        export const setCustomPresetPath = () => {};
        export const mediaFileUrl = (path) => path;`,
    "../../scripts/api.js": `export const api = { apiURL: path => path, fetchApi: async (url) => ({
        ok: true, json: async () => globalThis.browserHarness.listing(new URL(url, "http://test").searchParams.get("path"))
    }) };`,
    "./fbui/comfy.js": `export const toast = (message) => { globalThis.browserHarness.notification = message; };`,
    "./fbui/controls.js": `export const button = (...args) => globalThis.browserHarness.button(...args);
        export const ICONS = {};`,
    "./fbui/dom.js": `export const el = (...args) => globalThis.browserHarness.el(...args);`,
    "./fbui/modal.js": `export const openModal = (...args) => globalThis.browserHarness.openModal(...args);
        export const confirm = () => {}; export const prompt = () => {}; export const openMenu = () => {};`,
    "./fbui/theme.js": `export const FONT = ""; export const RADIUS = 4;
        export const RADIUS_CARD = 8; export const ROW_HEIGHT = 24; export const T = {};`,
};
register(`data:text/javascript,${encodeURIComponent(`
    const mocks = ${JSON.stringify(mocks)};
    export async function resolve(specifier, context, next) {
        if (context.parentURL?.endsWith("/js/file_browser.js") && mocks[specifier])
            return { url: "data:text/javascript," + encodeURIComponent(mocks[specifier]), shortCircuit: true };
        return next(specifier, context);
    }
`)}`);
const { createFileBrowserModal } = await import("../js/file_browser.js");

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function open({ videoPreviews, formatFileName, thumbnailRatio, thumbnailWidths, multi = true, view = "grid", listing, saveDestination, navKind, onSelectNone, onSelectBlank, selectedSpecial, showUpTile, current = "", initialPath = "/files" } = {}) {
    const window = globalThis.window = new Element();
    const document = globalThis.document = new Element();
    document.parent = window;
    document.head = new Element();
    document.body = new Element();
    document.append(document.head, document.body);
    document.createElement = (tag) => new Element(tag);
    document.getElementById = () => null;
    document.elementFromPoint = () => harness.over ?? null;
    globalThis.localStorage = { getItem: () => view, setItem() {} };
    globalThis.requestAnimationFrame = (fn) => fn();
    globalThis.history = {
        state: {}, pushState() {}, back() { queueMicrotask(() => window.emit("popstate")); }, forward() {},
    };
    harness.listing = listing ?? defaultListing;
    const picked = [];
    createFileBrowserModal(current, (...args) => picked.push(args), "input", {
        initialPath, custom: null, multiSelect: multi, videoPreviews, formatFileName, thumbnailRatio, thumbnailWidths,
        navKind, onSelectNone, onSelectBlank, selectedSpecial, showUpTile,
        onMultiSelect: (items) => picked.push(items),
        saveDestination,
    });
    await settle();
    const root = harness.modal.modal;
    const items = root.querySelector(".fbnodes-browser-items");
    const files = () => items.children.filter((item) => item.querySelector(".name")?.textContent.endsWith(".pt"));
    const selected = () => files().filter((item) => item.classList.contains("selected")).map((item) => item.querySelector(".name").textContent);
    const press = (item, options) => item.emit("pointerdown", options);
    const release = (options) => document.emit("pointerup", options);
    const click = (item, options = {}) => { press(item, options); release(options); item.emit("click", options); };
    return { root, items, files, selected, press, release, click, picked, document, window,
        close: async () => { harness.modal.close(); await settle(); } };
}

for (const view of ["grid", "icon", "list"]) {
    test(`${view}: back precedes none, navigates up, and disappears at the root`, async () => {
        const listing = (path) => ({
            ...defaultListing(path),
            parent_path: path === "/files/sub" ? "/files" : null,
            dirs: path === "/files" ? [{ name: "sub", path: "/files/sub" }] : [],
        });
        const ui = await open({ multi: false, view, listing, initialPath: "/files/sub", showUpTile: true, onSelectNone() {} });
        const entries = ui.items.children.filter((item) => item.querySelector(".name"));
        assert.deepEqual(entries.slice(0, 2).map((item) => item.querySelector(".name").textContent), [view === "list" ? ".." : "Back", "(none)"]);
        ui.click(entries[0]);
        await settle();
        assert.equal(ui.root.querySelector("input").value, "/files");
        assert.equal(ui.items.children.some((item) => ["Back", ".."].includes(item.querySelector(".name")?.textContent)), false);
        assert.notEqual(harness.modal.closed, true);
        await ui.close();
    });

    test(`${view}: blank is selected, stays visible during search, and invokes its callback`, async () => {
        const chosen = [];
        const ui = await open({ multi: false, view, selectedSpecial: "blank", onSelectNone() {}, onSelectBlank: (meta) => chosen.push(meta) });
        const find = (name) => ui.items.children.find((item) => item.querySelector(".name")?.textContent === name);
        assert.ok(ui.items.children.indexOf(find("(none)")) < ui.items.children.indexOf(find("(blank)")));
        assert.equal(find("(blank)").classList.contains("selected"), true);
        assert.equal(find("(none)").classList.contains("selected"), false);
        const search = ui.root.querySelector(".fbnodes-browser-search").querySelector("input");
        search.value = "no match";
        search.emit("input");
        assert.equal(find("(blank)").hidden, false);
        ui.click(find("(blank)"));
        assert.deepEqual(chosen, [{ dir: "/files", roots: { input: "/files", output: "/output" } }]);
        assert.equal(harness.modal.closed, true);
        await settle();
    });

    test(`${view}: optional none entry clears the selection and remains available while filtering`, async () => {
        let clears = 0;
        const ui = await open({ multi: false, view, current: "/files/a.pt", onSelectNone: () => clears++ });
        const none = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "(none)");
        assert.ok(none);
        assert.equal(none.classList.contains("selected"), false);
        const search = ui.root.querySelector(".fbnodes-browser-search").querySelector("input");
        search.value = "no matching file";
        search.emit("input");
        assert.equal(none.hidden, false);
        ui.click(none);
        assert.equal(clears, 1);
        assert.deepEqual(ui.picked, []);
        assert.equal(harness.modal.closed, true);
        await settle();
    });

    test(`${view}: LoRA double-click submits the clicked file and existing picks once`, async () => {
        const ui = await open({ view, navKind: "lora" });
        ui.click(ui.files()[2]);
        ui.click(ui.files()[0]);
        ui.click(ui.files()[0], { detail: 2 });
        assert.deepEqual(ui.selected(), ["c.pt"]);
        ui.files()[0].emit("dblclick", { detail: 2 });
        assert.equal(ui.picked.length, 1);
        assert.deepEqual(ui.picked[0].map((item) => item.value), ["/files/c.pt", "/files/a.pt"]);
        assert.equal(harness.modal.closed, true);
        await settle();
    });

    test(`${view}: forward/reverse ranges preserve outside picks and anchor`, async () => {
        const ui = await open({ view });
        ui.click(ui.files()[3]);
        ui.click(ui.files()[0]);
        ui.click(ui.files()[2], { shiftKey: true });
        assert.deepEqual(ui.selected(), ["a.pt", "b.pt", "c.pt", "d.pt"]);
        ui.click(ui.files()[1], { shiftKey: true });
        assert.equal(ui.selected().length, 4);
        ui.click(ui.files()[0]);
        ui.click(ui.files()[3]);
        ui.click(ui.files()[0], { shiftKey: true });
        assert.equal(ui.selected().length, 4);
        await ui.close();
    });
}

test("none entry is selected when empty and supports keyboard selection", async () => {
    let clears = 0;
    const ui = await open({ multi: false, onSelectNone: () => clears++ });
    const none = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "(none)");
    assert.equal(none.classList.contains("selected"), true);
    ui.document.emit("keydown", { key: "Enter" });
    assert.equal(clears, 1);
    assert.equal(harness.modal.closed, true);
    await settle();
});

test("blank and back entries support keyboard activation", async () => {
    let blanks = 0;
    const ui = await open({
        multi: false, showUpTile: true, selectedSpecial: "blank", onSelectBlank: () => blanks++,
        listing: (path) => ({ ...defaultListing(path), parent_path: path === "/files" ? "/" : null }),
    });
    ui.document.emit("keydown", { key: "Home" });
    ui.document.emit("keydown", { key: "Enter" });
    await settle();
    assert.equal(ui.root.querySelector("input").value, "/");
    ui.document.emit("keydown", { key: "Home" });
    ui.document.emit("keydown", { key: "Enter" });
    assert.equal(blanks, 1);
    assert.equal(harness.modal.closed, true);
    await settle();
});

test("none entry remains available after navigating to an empty folder", async () => {
    let clears = 0;
    const ui = await open({
        multi: false,
        onSelectNone: () => clears++,
        listing: (path) => path === "/files" ? defaultListing(path) : { ...defaultListing(path), dirs: [], files: [] },
    });
    const folder = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "sub");
    ui.click(folder);
    await settle();
    const none = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "(none)");
    assert.ok(none);
    ui.click(none);
    assert.equal(clears, 1);
    await settle();
});

test("none and blank entries are opt-in and unavailable in multi-select", async () => {
    for (const options of [{ multi: false }, { multi: true, onSelectNone() {}, onSelectBlank() {} }]) {
        const ui = await open(options);
        assert.equal(ui.items.children.some((item) => item.querySelector(".name")?.textContent === "(none)"), false);
        assert.equal(ui.items.children.some((item) => item.querySelector(".name")?.textContent === "(blank)"), false);
        await ui.close();
    }
});

test("LoRA double-click loads an otherwise unselected file", async () => {
    const ui = await open({ navKind: "lora" });
    ui.click(ui.files()[0]);
    ui.click(ui.files()[0], { detail: 2 });
    assert.deepEqual(ui.selected(), []);
    ui.files()[0].emit("dblclick", { detail: 2 });
    assert.equal(ui.picked.length, 1);
    assert.deepEqual(ui.picked[0].map((item) => item.value), ["/files/a.pt"]);
    assert.equal(harness.modal.closed, true);
    await settle();
});

test("media multi-select double-click does not submit", async () => {
    const ui = await open();
    ui.click(ui.files()[0]);
    ui.click(ui.files()[0], { detail: 2 });
    ui.files()[0].emit("dblclick", { detail: 2 });
    assert.deepEqual(ui.picked, []);
    assert.notEqual(harness.modal.closed, true);
    await ui.close();
});

test("painting selects/deselects once, including pointer hit-testing and click suppression", async () => {
    const ui = await open();
    ui.press(ui.files()[0]);
    ui.files()[1].emit("pointerenter");
    harness.over = ui.files()[2].querySelector(".name");
    ui.document.emit("pointermove");
    ui.files()[0].emit("pointerenter");
    ui.release();
    ui.files()[2].emit("click");
    assert.deepEqual(ui.selected(), ["a.pt", "b.pt", "c.pt"]);
    ui.press(ui.files()[0]);
    ui.files()[1].emit("pointerenter");
    ui.files()[0].emit("pointerenter");
    ui.release();
    ui.files()[1].emit("click");
    assert.deepEqual(ui.selected(), ["c.pt"]);
    const count = ui.root.querySelector(".count");
    assert.equal(count.textContent, "1 selected");
    const add = ui.root.querySelectorAll("button").find((button) => button.querySelector("span")?.textContent === "Add 1 clip");
    add.emit("click");
    assert.deepEqual(ui.picked[0], [{ value: "/files/c.pt", meta: { absPath: "/files/c.pt", dir: "/files", roots: { input: "/files", output: "/output" } } }]);
    await settle();
});

test("filtered ranges skip hidden files and replace an unavailable anchor", async () => {
    const ui = await open();
    ui.click(ui.files()[0]);
    const search = ui.root.querySelector(".fbnodes-browser-search").querySelector("input");
    search.value = "c.pt";
    search.emit("input");
    ui.click(ui.files()[2], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["a.pt", "c.pt"]);
    search.value = "";
    search.emit("input");
    ui.click(ui.files()[3], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["a.pt", "c.pt", "d.pt"]);
    await ui.close();
});

test("range follows changed sort order and ignores folder rows", async () => {
    const ui = await open({ view: "list" });
    ui.click(ui.files()[0]);
    ui.items.querySelector(".fbnodes-browser-head").querySelectorAll("button")[0].emit("click");
    assert.deepEqual(ui.files().map((item) => item.querySelector(".name").textContent), ["d.pt", "c.pt", "b.pt", "a.pt"]);
    ui.click(ui.files()[1], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["c.pt", "b.pt", "a.pt"]);
    assert.ok(ui.items.children.filter((item) => !ui.files().includes(item)).every((item) => !item.classList.contains("selected")));
    await ui.close();
});

test("non-primary presses do not select; releases, cancellation and blur end painting", async () => {
    const ui = await open();
    ui.press(ui.files()[0], { button: 2 });
    ui.press(ui.files()[0], { button: 3 });
    ui.press(ui.files()[0], { isPrimary: false, pointerId: 2 });
    assert.deepEqual(ui.selected(), []);
    ui.press(ui.files()[0]);
    ui.files()[1].emit("pointerenter", { pointerId: 2 });
    ui.release({ pointerId: 2 });
    ui.files()[1].emit("pointerenter");
    ui.document.emit("pointercancel");
    ui.files()[2].emit("pointerenter");
    assert.deepEqual(ui.selected(), ["a.pt", "b.pt"]);
    ui.press(ui.files()[2]);
    ui.window.emit("blur");
    ui.files()[3].emit("pointerenter");
    assert.deepEqual(ui.selected(), ["a.pt", "b.pt", "c.pt"]);
    ui.press(ui.files()[3]);
    await ui.close();
    for (const type of ["pointermove", "pointerup", "pointercancel"]) assert.equal(ui.document.listeners.get(type)?.length ?? 0, 0);
    assert.equal(ui.window.listeners.get("blur")?.length ?? 0, 0);
});

test("folder navigation retains picks but resets the range anchor", async () => {
    const ui = await open();
    ui.click(ui.files()[0]);
    const folder = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "sub");
    ui.click(folder);
    await settle();
    ui.click(ui.files()[3], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["d.pt"]);
    assert.equal(ui.root.querySelector(".count").textContent, "2 selected");
    await ui.close();
});

test("single-select clicks still pick immediately, with no painting", async () => {
    const ui = await open({ multi: false });
    ui.press(ui.files()[0]);
    ui.files()[1].emit("pointerenter");
    ui.release();
    assert.deepEqual(ui.picked, []);
    ui.files()[0].emit("click", { shiftKey: true });
    assert.equal(ui.picked[0][0], "/files/a.pt");
    assert.equal(harness.modal.closed, true);
    await settle();
});

test("type-filtered files inside a range are not picked", async () => {
    const ui = await open({ listing: (path) => ({
        ...defaultListing(path),
        files: ["a.pt", "b.png", "c.pt"].map((name) => ({ name, path: `${path}/${name}` })),
    }) });
    const filter = ui.root.querySelector("select");
    filter.value = "other";
    filter.emit("change");
    ui.click(ui.files()[0]);
    ui.click(ui.files()[1], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["a.pt", "c.pt"]);
    assert.equal(ui.root.querySelector(".count").textContent, "2 selected");
    const image = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "b.png");
    assert.equal(image.hidden, true);
    assert.equal(image.classList.contains("selected"), false);
    await ui.close();
});

test("view changes preserve the anchor, but stop an active paint gesture", async () => {
    const ui = await open();
    ui.press(ui.files()[0]);
    const choices = ui.root.querySelector(".fbnodes-browser-view").children;
    choices[2].emit("click");
    ui.files()[1].emit("pointerenter");
    assert.deepEqual(ui.selected(), ["a.pt"]);
    ui.click(ui.files()[2], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["a.pt", "b.pt", "c.pt"]);
    choices[1].emit("click");
    ui.press(ui.files()[0]);
    ui.files()[1].emit("pointerenter");
    ui.release();
    ui.files()[1].emit("click");
    assert.deepEqual(ui.selected(), ["c.pt"]);
    await ui.close();
});

test("releasing a paint drag over a folder cannot navigate or keep painting", async () => {
    const ui = await open();
    const folder = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "sub");
    ui.press(ui.files()[0]);
    folder.emit("pointerenter");
    ui.release();
    folder.emit("click");
    await settle();
    ui.files()[1].emit("pointerenter");
    assert.deepEqual(ui.selected(), ["a.pt"]);
    assert.equal(ui.root.querySelector("input").value, "/files");
    ui.click(folder);
    await settle();
    assert.equal(ui.root.querySelector("input").value, "/files/sub");
    await ui.close();
});

test("no-anchor Shift-click selects only that file; keyboard submission keeps metadata and order", async () => {
    const ui = await open();
    ui.click(ui.files()[2], { shiftKey: true });
    assert.deepEqual(ui.selected(), ["c.pt"]);
    ui.click(ui.files()[0], { shiftKey: true });
    ui.document.emit("keydown", { key: "Enter" });
    assert.deepEqual(ui.picked[0].map((item) => item.value), ["/files/c.pt", "/files/a.pt", "/files/b.pt"]);
    assert.ok(ui.picked[0].every((item) => item.meta.dir === "/files"));
    await settle();
});

test("lost primary button state stops painting and synthetic clicks still toggle once", async () => {
    const ui = await open();
    ui.press(ui.files()[0]);
    ui.document.emit("pointermove", { buttons: 0 });
    ui.files()[1].emit("pointerenter");
    assert.deepEqual(ui.selected(), ["a.pt"]);
    ui.files()[1].emit("click", { detail: 0 });
    assert.deepEqual(ui.selected(), ["a.pt", "b.pt"]);
    ui.files()[1].emit("click", { detail: 0 });
    assert.deepEqual(ui.selected(), ["a.pt"]);
    await ui.close();
});

test("another top modal stops painting without selecting files beneath it", async () => {
    const ui = await open();
    ui.press(ui.files()[0]);
    harness.modal.isTop = () => false;
    ui.files()[1].emit("pointerenter");
    ui.press(ui.files()[2]);
    assert.deepEqual(ui.selected(), ["a.pt"]);
    assert.equal(ui.document.listeners.get("pointermove")?.length ?? 0, 0);
    await ui.close();
});

test("single-select audio still previews on click and picks on double-click", async () => {
    const audio = [];
    globalThis.Audio = class {
        constructor() { audio.push(this); }
        async play() { this.played = true; }
        pause() { this.paused = true; }
        removeAttribute() {}
    };
    const ui = await open({ multi: false, listing: (path) => ({
        ...defaultListing(path), files: [{ name: "sound.mp3", path: `${path}/sound.mp3` }],
    }) });
    const file = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "sound.mp3");
    ui.click(file);
    assert.equal(audio[0].played, true);
    assert.deepEqual(ui.picked, []);
    assert.notEqual(harness.modal.closed, true);
    file.emit("dblclick");
    assert.equal(ui.picked[0][0], "/files/sound.mp3");
    assert.equal(audio[0].paused, true);
    await settle();
    delete globalThis.Audio;
});

test("save destination navigates folders, fills existing names and submits without loading files", async () => {
    const destinations = [];
    const ui = await open({ multi: false, saveDestination: {
        filename: "merged", extension: ".safetensors", onSelect: (...args) => destinations.push(args),
    } });
    const filename = ui.root.querySelectorAll("input").find((field) => field.placeholder === "Filename");
    ui.click(ui.files()[0]);
    assert.equal(filename.value, "a.pt");
    assert.deepEqual(ui.picked, []);
    assert.notEqual(harness.modal.closed, true);
    const folder = ui.items.children.find((item) => item.querySelector(".name")?.textContent === "sub");
    ui.click(folder);
    await settle();
    filename.value = "my merge";
    filename.emit("keydown", { key: "Enter" });
    assert.deepEqual(destinations, [["/files/sub/my merge.safetensors", {
        absPath: "/files/sub/my merge.safetensors", dir: "/files/sub",
        roots: { input: "/files", output: "/output" }, filename: "my merge.safetensors",
    }]]);
    assert.deepEqual(ui.picked, []);
    await settle();
});

test("save destination rejects invalid names, keeps cancellation side-effect free", async () => {
    const destinations = [];
    const ui = await open({ multi: false, saveDestination: {
        filename: "", extension: ".safetensors", onSelect: (...args) => destinations.push(args),
    } });
    const filename = ui.root.querySelectorAll("input").find((field) => field.placeholder === "Filename");
    for (const value of ["", "..", "../evil", "a\\b", "a:bad", "a."]) {
        filename.value = value;
        filename.emit("keydown", { key: "Enter" });
        assert.match(harness.notification, /valid filename/);
        assert.deepEqual(destinations, []);
        assert.notEqual(harness.modal.closed, true);
    }
    await ui.close();
    assert.deepEqual(destinations, []);
});

test("save mode cannot be combined with multi-select or omit its callback", () => {
    assert.throws(() => createFileBrowserModal("", () => {}, "input", {
        multiSelect: true, saveDestination: { onSelect() {} },
    }), /cannot be combined/);
    assert.throws(() => createFileBrowserModal("", () => {}, "input", {
        saveDestination: {},
    }), /requires onSelect/);
});

test("portrait tiles are opt-in per browser instance and never change list rows", async () => {
    const options = { thumbnailWidths: { grid: 180, icon: 110 }, thumbnailRatio: "2 / 3" };
    for (const view of ["grid", "icon", "list"]) {
        for (const portrait of [true, false]) {
            const ui = await open({ view, navKind: "lora", ...(portrait ? options : {}) });
            const thumb = ui.files()[0].querySelector(".thumb");
            if (portrait && view !== "list") {
                assert.equal(thumb.style.aspectRatio, "2 / 3");
                assert.equal(thumb.querySelector("img").style.objectFit, "cover");
                assert.ok(ui.items.style.gridTemplateColumns.includes(options.thumbnailWidths[view] + "px"));
            } else {
                assert.ok(!thumb.style.aspectRatio);
                if (view !== "list") assert.ok(!thumb.querySelector("img").style.objectFit);
                assert.ok(!ui.items.style.gridTemplateColumns);
            }
            await ui.close();
        }
    }
});

test("custom picker labels preserve full paths and leave other browsers unchanged", async () => {
    const name = "example.v2.safetensors";
    const listing = path => ({ ...defaultListing(path), files: [{ name, path: path + "/" + name }] });
    for (const view of ["grid", "icon", "list"]) {
        for (const formatFileName of [value => value.replace(/\.safetensors$/i, ""), undefined]) {
            const ui = await open({ view, listing, formatFileName });
            const label = ui.items.querySelectorAll(".name").find(item => item.title === "/files/" + name);
            assert.equal(label.textContent, formatFileName ? "example.v2" : name);
            await ui.close();
        }
    }
});

test("LoRA video tiles play on hover and retain the portrait still on leave", async () => {
    const listing = path => ({ ...defaultListing(path), files: [
        { name: "a.pt", path: "/files/a.pt", preview: "/files/a.webm" },
    ] });
    const ui = await open({ listing, navKind: "lora", videoPreviews: true, thumbnailRatio: "2 / 3" });
    const thumb = ui.files()[0].querySelector(".thumb");
    const poster = thumb.querySelector("img");
    assert.equal(new URL(poster.src, "http://test").searchParams.get("filename"), "/files/a.webm");
    thumb.emit("pointerenter");
    assert.equal(thumb.querySelector("video"), null);
    await new Promise(resolve => setTimeout(resolve, 180));
    const video = thumb.querySelector("video");
    assert.equal(video.src, "/files/a.webm");
    assert.ok(video.muted && video.loop && video.autoplay && video.playsInline);
    assert.equal(video.style.objectFit, "cover");
    thumb.emit("pointerleave");
    assert.equal(thumb.querySelector("video"), null);
    assert.equal(thumb.querySelector("img"), poster);
    thumb.emit("pointerenter");
    await ui.close();
    assert.equal(thumb.listeners.get("pointerenter").length, 0);
});

test("latent hover videos fit the full frame like their still thumbnails", async () => {
    const listing = path => ({ ...defaultListing(path), files: [
        { name: "portrait.latent", path: "/files/portrait.latent", preview: "/files/portrait.webm" },
    ] });
    for (const view of ["grid", "icon"]) {
        const ui = await open({ view, listing, navKind: "latent", videoPreviews: true });
        const tile = ui.items.children.find(item => item.querySelector(".name")?.textContent === "portrait.latent");
        const thumb = tile.querySelector(".thumb");
        const poster = thumb.querySelector("img");
        thumb.emit("pointerenter");
        await new Promise(resolve => setTimeout(resolve, 180));
        const player = thumb.querySelector("video");
        assert.equal(player.style.objectFit, "contain");
        thumb.emit("pointerleave");
        assert.equal(thumb.querySelector("video"), null);
        assert.equal(thumb.querySelector("img"), poster);
        await ui.close();
    }
});
