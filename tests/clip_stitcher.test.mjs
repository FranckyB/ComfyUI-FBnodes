import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { modelMenu } from "../js/common/model_paths.js";

const h3Files = fs.readFileSync(new URL("../js/common/h3_files.js", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");

test("H3 shows editable frame cuts, blends and latent info without rewriting Video trims", async () => {
    const el = (tag, cls, textContent) => ({
        tag, textContent, children: [], style: { setProperty() {} },
        classList: { toggle() {}, add() {} }, addEventListener() {}, insertBefore() {}, prepend() {},
        append(...items) { this.children.push(...items); },
    });
    let panel, rows, rail, modal, cardRows, extension, info, inspected, list;
    const context = vm.createContext({
        el, notifyChange() {}, AbortController, URLSearchParams, inspectLatent(path) { inspected = path; }, ICONS: {}, app: { registerExtension(ext) { extension = ext; } }, document: { getElementById: () => true },
        api: { async fetchApi(url, options) {
            if (!url.endsWith("/latent-cuts")) return { ok: true, json: () => ({ frames: 124, fps: 24 }) };
            const entries = JSON.parse(options.body);
            const linked = entries[0].file === "a.mp4" && entries.every(e => e.enabled);
            return { ok: true, json: () => entries.map(({ file }, i) => ({
                path: file.replace(".mp4", ".latent"), frames: 124, fps: 24, preview: i ? null : file,
                start: linked && i ? 11 : 0, end: linked && !i ? 96 : 124,
            })) };
        } },
        findWidget: (node, key) => node.widgets.find(w => w.name === key),
        button: (name, opts) => ({ ...el("button"), name, ...opts }), makeScrub: opts => ({
            root: { style: {}, ...opts }, set() {}, setRange() {},
        }),
        hideWidget(widget) { widget.hidden = true; }, helpBadge() {}, chainCallback(node, key, fn) { node[key] = fn; },
        clipLabel: e => e.file, clipTooltip() {}, parseClips: JSON.parse, previewUrl: file => file,
        itemList: opts => list = ({
            entries: [], set(entries) { this.entries = entries; this.refresh(); },
            status() {}, refresh() { rows = this.entries.map(opts.extra); info = this.entries.map(opts.afterGrip); },
            changed() { opts.onChange(this.entries); this.refresh(); },
        }),
        mountCard(node, opts) { cardRows = opts.rows; panel = opts.rows.find(r => r.panel).panel(); },
        openModal({ body }) { modal = body; return { overlay: { isConnected: true } }; },
        rangeRail: opts => ({ root: {}, set(state) { rail = { ...opts, ...state }; } }),
    });
    const code = fs.readFileSync(new URL("../js/clip_stitcher.js", import.meta.url), "utf8");
    vm.runInContext(h3Files, context);
    vm.runInContext(code.replace(/^import .*;$/gm, ""), context);
    const clip_list = JSON.stringify([{ file: "a.mp4", blend: 0.5 }, { file: "b.mp4", blend: 0.2 }]);
    const values = { source_folder: "output", clip_list, clip_duration: 5, blend_duration: 1, source_mode: "Video",
        video_vae: "MiniMax/video.safetensors", audio_vae: "MiniMax/audio.safetensors", saved_overlaps: true,
        audio_fade: 2, filter_h3: true };
    const node = { widgets: Object.entries(values).map(([name, value]) => ({ name, value })) };
    context.setupNode(node);
    node.onConfigure();
    const video = { name: "video", links: [4] };
    const old = { type: "ClipStitcher", outputs: [video, { name: "metadata", links: [8] }],
        removeOutput(index) { this.outputs.splice(index, 1); } };
    extension.loadedGraphNode(old);
    extension.loadedGraphNode(old);
    assert.deepEqual(old.outputs, [video]);
    assert.equal(node.widgets.find(w => w.name === "audio_fade").hidden, true);
    assert.ok(!cardRows.some(r => ["audio_fade", "saved_overlaps"].includes(r.widget)));
    assert.ok(node.widgets.find(w => w.name === "saved_overlaps").hidden);
    assert.ok(!node.properties.fbui_open_options);
    assert.equal(cardRows[1].label, "Options");
    for (const name of ["filter_h3", "video_vae", "audio_vae"]) {
        const row = cardRows.find(r => r.widget === name || r.widgets?.includes(name));
        assert.equal(row.group, "options");
        assert.equal(row.when(values), false);
        assert.equal(row.when({ source_mode: "H3 latents" }), true);
    }
    await new Promise(resolve => setImmediate(resolve));
    const fade = i => rows[i].children.at(-1).children[1];
    const openTrim = async () => {
        rows[0].children[0].onClick();
        await new Promise(resolve => setImmediate(resolve));
        return modal.children[1].children[1].children.map(c => c.textContent);
    };
    assert.equal(fade(0).value, 0.5);
    const field = (i, n) => rows[i].children[n].children[1];
    const wait = () => new Promise(resolve => setImmediate(resolve));
    panel.sync({ source_mode: "H3 latents" });
    await wait();
    assert.equal(field(0, 2).value, 95);
    assert.equal(field(1, 1).value, 11);
    assert.equal(field(1, 2).value, 123);
    assert.equal(field(0, 2).unit, "f");
    assert.equal(fade(0).value, 12);
    assert.ok(!fade(0).inert);
    assert.equal(rows[1].children[0].disabled, true);
    info[0].onClick();
    assert.equal(inspected, "a.latent");
    assert.ok((await openTrim()).includes("Blend"));
    assert.equal(typeof rail.fade, "number");
    assert.equal(rail.stop, 95 / 123);
    panel.sync(values);
    assert.equal(fade(0).value, 0.5);
    assert.ok(!fade(0).inert);
    assert.ok((await openTrim()).includes("Blend"));
    assert.equal(typeof rail.fade, "number");
    assert.deepEqual(node.widgets.map(w => w.value), Object.values(values));
    const mode = node.widgets.find(w => w.name === "source_mode");
    mode.value = "H3 latents";
    panel.sync({ source_mode: mode.value });
    await wait();
    field(0, 2).onChange(99);
    field(0, 2).onSettle();
    fade(0).onChange(1);
    fade(0).onSettle();
    const raw = node.widgets.find(w => w.name === "clip_list");
    const edited = JSON.parse(raw.value);
    assert.deepEqual(edited[0].h3_trim, { end: 100 });
    assert.equal(edited[0].blend, 1 / 24);
    node.onConfigure();
    await wait();
    assert.equal(field(0, 2).value, 99);
    assert.equal(fade(0).value, 1);
    list.entries.reverse();
    list.changed();
    await wait();
    assert.equal(field(0, 1).value, 0);
    assert.equal(field(1, 2).value, 99);
    list.entries.reverse();
    list.changed();
    await wait();
    assert.equal(field(1, 1).value, 11);
    field(0, 2).onChange(95);
    field(0, 2).onSettle();
    list.entries[1].enabled = false;
    list.changed();
    await wait();
    assert.equal(field(0, 2).value, 123);
    assert.equal(field(1, 1).value, 0);
});

test("H3 VAE menus group MiniMax and H3 files and preserve custom selections", () => {
    const el = tag => ({
        tag, children: [], append(...items) { this.children.push(...items); },
        replaceChildren(fragment) { this.children = fragment.children; },
        addEventListener(event, callback) { this[event] = callback; },
    });
    const context = vm.createContext({
        el, modelMenu, findWidget: (node, name) => node[name], comboValues: widget => widget.options,
        document: { createDocumentFragment: () => el("fragment") },
        Option: class { constructor(label, value) { this.label = label; this.value = value; } },
    });
    vm.runInContext(h3Files, context);
    const options = ["MiniMax/audio.safetensors", "Other/H3_video.safetensors", "Custom/special.safetensors"];
    for (const name of ["video_vae", "audio_vae"]) {
        const node = { filter_h3: { value: true }, [name]: { value: options[0], options } };
        const row = context.fileRow(name, name, null);
        const { element, sync } = row.control(node, { setWidget: (key, value) => node[key].value = value });
        sync();
        assert.deepEqual(element.children.map(g => g.label), ["MiniMax", "Other"]);
        assert.deepEqual(element.children.map(g => g.children[0].label), ["audio", "H3_video"]);
        node.filter_h3.value = false;
        sync();
        assert.equal(element.children[0].label, "Custom");
        element.value = options[2];
        element.change();
        node.filter_h3.value = true;
        sync();
        assert.equal(node[name].value, options[2]);
        assert.equal(element.children[0].children[0].value, options[2]);
    }
});
