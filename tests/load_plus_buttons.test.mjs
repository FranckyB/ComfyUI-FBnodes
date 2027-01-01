import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../js/common/load_plus.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "")
    .replace(/^export /gm, "");

test("all Load+ source rows have compact browse buttons and preserve navigation", () => {
    const context = vm.createContext({
        ICONS: { chevronLeft: "left", chevronRight: "right", folder: "folder" },
        findWidget: (node) => node.widget,
        stripAnnotation: (value) => value,
    });
    vm.runInContext(source, context);
    for (const widget of ["image", "video", "audio"]) {
        const browse = context.loadPlus({ widget }).sourceButtons[2];
        assert.equal(browse.text, "");
        assert.equal(browse.icon, "folder");
        assert.equal(browse.primary, true);
    }
    const [previous, next] = context.loadPlus({ widget: "image" }).sourceButtons;
    const node = {
        widget: { value: "a.png", options: { values: ["(none)", "a.png", "b.png"] } },
        _fb: { card: { setWidget(_name, value) { node.widget.value = value; } } },
    };
    previous.onClick(node);
    assert.equal(node.widget.value, "b.png");
    next.onClick(node);
    assert.equal(node.widget.value, "a.png");
});

test("media browsers select existing none and blank values and remember the browsed folder", async () => {
    let browser;
    const context = vm.createContext({
        ICONS: { chevronLeft: "left", chevronRight: "right", folder: "folder" },
        findWidget: (node, name) => node.widgets.find((item) => item.name === name),
        stripAnnotation: (value) => value,
        getMediaRoots: async () => ({ input: "/input", output: "/output" }),
        isAbsolutePath: (value) => value.startsWith("/"),
        classifySelection: (value) => ({ value, sourceFolder: "input" }),
        createFileBrowserModal: (...args) => { browser = args; },
        api: { fetchApi: async () => ({ ok: true, json: async () => ({ files: [] }) }) },
        URLSearchParams,
    });
    vm.runInContext(source, context);
    for (const widget of ["image", "video", "audio"]) {
        const target = { name: widget, value: "(none)", options: { values: ["(none)", "(blank)", "old.png"] } };
        const source = { name: "source_folder", value: "input" };
        const node = {
            widgets: [target, source],
            properties: { _browsePath: "/input", _browseSelectedAbsPath: "/input/old.png" },
            _fb: { card: { refresh() {}, setWidget(_name, value) { target.value = value; } }, reload() {} },
        };
        const files = context.loadPlus({ widget });
        await files.openBrowser(node);
        assert.equal(browser[0], "");
        assert.equal(browser[3].selectedAbsPath, "");
        assert.equal(browser[3].selectedSpecial, "none");
        assert.equal(browser[3].showUpTile, true);
        browser[3].onSelectBlank({ dir: "/input/sub" });
        assert.equal(target.value, "(blank)");
        assert.equal(node.properties._browsePath, "/input/sub");
        await files.openBrowser(node);
        assert.equal(browser[3].selectedSpecial, "blank");
        assert.equal(browser[3].selectedAbsPath, "");
        browser[3].onSelectNone({ dir: "/input/sub" });
        assert.equal(target.value, "(none)");
        assert.equal(source.value, "input");
        await new Promise((resolve) => setImmediate(resolve));
    }
});

test("Load Latent+ keeps absolute file values, supports none and locks manual steps", async () => {
    let browser, locked = false;
    const context = vm.createContext({
        ICONS: {}, URLSearchParams, stripAnnotation: value => value,
        findWidget: (node, name) => node.widgets.find(w => w.name === name),
        getMediaRoots: async () => ({ output: "/out" }), isAbsolutePath: value => value.startsWith("/"),
        classifySelection: () => ({ value: "a.latent", sourceFolder: "output" }),
        createFileBrowserModal: (...args) => { browser = args; },
        api: { fetchApi: async () => ({ ok: true, json: async () => ({
            files: ["/out/a.latent", "/out/b.latent", "/out/b.mp4"],
        }) }) },
    });
    vm.runInContext(source, context);
    const files = context.loadPlus({
        widget: "file_path", navKind: "latent", absolute: true, defaultFolder: "output",
        sentinels: ["(none)"], accepts: path => path.endsWith(".latent"), locked: () => locked,
        browserOptions: { videoPreviews: true, canDelete: false },
    });
    const target = { name: "file_path", value: "(none)", options: {} };
    const node = { widgets: [target], properties: {}, _fb: { card: {
        setWidget(name, value) { target.value = value; }, refresh() {},
    } } };
    files.seal(node);
    await files.refreshOptions(node);
    assert.deepEqual([...target.options.values], ["(none)", "/out/a.latent", "/out/b.latent"]);
    assert.equal(Object.keys(target.options).includes("values"), false);
    files.step(node, 1);
    assert.equal(target.value, "/out/a.latent");
    await files.openBrowser(node);
    assert.equal(browser[2], "output");
    assert.equal(browser[3].videoPreviews, true);
    browser[1]("/out/b.latent", { dir: "/out", absPath: "/out/b.latent", roots: {} });
    assert.equal(target.value, "/out/b.latent");
    locked = true;
    assert.equal(files.step(node, -1), false);
    assert.equal(target.value, "/out/b.latent");
    locked = false;
    browser[3].onSelectNone({ dir: "/out" });
    assert.equal(target.value, "(none)");
});
