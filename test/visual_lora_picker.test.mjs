import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../js/visual_lora_picker.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");

test("LoRA buttons cycle the current folder and retain the compact browse action", () => {
    const context = vm.createContext({
        app: { registerExtension() {} },
        ICONS: { chevronLeft: "left", chevronRight: "right", folder: "folder" },
        el: () => ({ children: [], append(...children) { this.children.push(...children); }, addEventListener() {} }),
        button: (label, options) => ({ label, ...options }),
        findWidget: (node) => node.widget,
        stripAnnotation: (value) => value,
    });

    vm.runInContext(source, context);
    const node = {
        widget: { value: "(none)" },
        _fb: { loras: ["/a.safetensors", "/b.safetensors"], card: { setWidget(_name, value) { node.widget.value = value; } } },
    };
    const { element } = context.loraControl(node);
    const [, previous, next, browse] = element.children;
    assert.deepEqual([previous.icon, next.icon, browse.icon], ["left", "right", "folder"]);
    assert.match(previous.title, /←.*pointer over the node/);
    assert.match(next.title, /→.*pointer over the node/);
    assert.equal(browse.label, "");
    assert.equal(browse.primary, true);
    next.onClick();
    assert.equal(node.widget.value, "/a.safetensors");
    previous.onClick();
    assert.equal(node.widget.value, "/b.safetensors");
    next.onClick();
    assert.equal(node.widget.value, "/a.safetensors");
    node.widget.value = "/outside.safetensors";
    previous.onClick();
    assert.equal(node.widget.value, "/b.safetensors");
    node._fb.loras = ["/a.safetensors"];
    next.onClick();
    assert.equal(node.widget.value, "/b.safetensors");
});

test("browser none selection uses the same value as the LoRA dropdown", async () => {
    let browser;
    const context = vm.createContext({
        app: { registerExtension() {} },
        createFileBrowserModal: (...args) => { browser = args; },
        findWidget: (node) => node.widget,
        stripAnnotation: (value) => value,
    });
    vm.runInContext(source, context);
    const node = {
        widget: { value: "/loras/a.safetensors" },
        properties: { _vlpImageDir: "/loras" },
        _fb: { card: { setWidget(_name, value) { node.widget.value = value; } } },
    };
    await context.openBrowser(node);
    assert.equal(browser[3].showUpTile, true);
    browser[3].onSelectNone();
    assert.equal(node.widget.value, "(none)");
    await context.openBrowser(node);
    assert.equal(browser[0], "");
    assert.equal(browser[3].selectedAbsPath, "");
});
