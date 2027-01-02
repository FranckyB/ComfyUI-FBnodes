import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

function projectUI(existing = true) {
    const disk = { name: "Cut", exists: true, revision: "old", preset: {
        version: 1, settings: { review: false, sharpness: 2 },
        clips: [{ file: "/draft.latent", source: "output", enabled: true }],
    } };
    const values = {
        project: "Cut", clip_list: JSON.stringify(disk.preset.clips), stitch: "Off", audio_fade: 0.12,
        ...disk.preset.settings,
    };
    if (!existing) Object.assign(disk, { preset: null, exists: false, revision: null });
    const writes = [];
    function el() {
        return { style: {}, children: [], append(...items) { this.children.push(...items); },
            querySelector() { return this; } };
    }
    const context = vm.createContext({
        el, ICONS: {}, JSON, URLSearchParams, parseClips: JSON.parse,
        button(label, options) { return { ...el(), label, ...options }; },
        api: { async fetchApi(url, opts) {
            if (opts.body) {
                const data = JSON.parse(opts.body);
                writes.push(data);
                disk.preset = data.preset;
                disk.revision = "new";
            }
            return { ok: true, json: async () => structuredClone(disk) };
        } },
        toast() {}, confirm: async () => true,
    });
    const code = fs.readFileSync(new URL("../js/common/h3_projects.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
    vm.runInContext(code, context);
    const card = { setWidget(key, value) { values[key] = value; } };
    const row = context.projectControl({}, card, { required: values });
    row.sync(values);
    const [, update, dismiss, save] = row.element.children;
    return { values, disk, writes, update, dismiss, save, sync: () => row.sync(values) };
}

test("project edits ask before writing and dismiss keeps local edits", async () => {
    const ui = projectUI();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.update.hidden, true);
    ui.values.sharpness = 5;
    ui.sync();
    assert.equal(ui.update.hidden, false);
    ui.dismiss.onClick();
    ui.sync();
    assert.equal(ui.update.hidden, true);
    assert.equal(ui.values.sharpness, 5);
    assert.equal(ui.writes.length, 0);
    ui.values.review = true;
    ui.sync();
    await ui.update.onClick();
    assert.equal(ui.update.hidden, true);
    assert.equal(ui.writes[0].revision, "old");
    assert.deepEqual(ui.writes[0].preset.settings, { review: true, sharpness: 5 });
});

test("project snapshot keeps clip enablement but never queues a retake or stitch", async () => {
    const ui = projectUI();
    await new Promise(resolve => setImmediate(resolve));
    const clips = JSON.parse(ui.values.clip_list);
    clips[0].redo = { 1: "/pass1_000001/a.latent" };
    ui.values.stitch = "Pass 1";
    ui.values.clip_list = JSON.stringify(clips);
    ui.sync();
    assert.equal(ui.update.hidden, true);
    clips[0].enabled = false;
    ui.values.clip_list = JSON.stringify(clips);
    ui.sync();
    await ui.update.onClick();
    assert.deepEqual(ui.writes[0].preset.clips, [{ file: "/draft.latent", enabled: false, source: "output" }]);
});

test("first preset can be saved after Run creates a take folder", async () => {
    const ui = projectUI(false);
    await new Promise(resolve => setImmediate(resolve));
    ui.disk.exists = true;
    await ui.save.onClick();
    assert.equal(ui.writes.length, 1);
    assert.equal(ui.writes[0].action, "update");
    assert.equal(ui.writes[0].revision, null);
    assert.equal(ui.update.hidden, true);
});
