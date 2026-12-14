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
