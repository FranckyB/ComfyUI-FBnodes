import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const h3Files = fs.readFileSync(new URL("../js/common/h3_files.js", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");

test("H3 Upscaler+ uses one card and keeps connected manual override sockets", async () => {
    const source = fs.readFileSync(new URL("../js/minimax_upscaler.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    let extension, rows, help;
    const context = vm.createContext({
        stitchQualitySetting: {}, app: { registerExtension(value) { extension = value; } },
        chainCallback(target, key, fn) { target[key] = fn; },
        findWidget(node, name) { return node.widgets.find(w => w.name === name); },
        el(tag, className) { return { tag, className, addEventListener() {} }; },
        queueMicrotask, hideInputsInDef() {}, helpBadge(node, lines) { help = lines; },
        mountCard(node, options) { rows = options.rows; return { refresh() {} }; },
    });
    vm.runInContext(h3Files, context);
    vm.runInContext(source, context);
    class Upscaler {
        inputs = [{ name: "latent" }];
        widgets = [{ name: "mode", value: "Automatic" }];
        addInput(name, type) { this.inputs.push({ name, type }); }
        removeInput(i) { this.inputs.splice(i, 1); }
    }
    extension.beforeRegisterNodeDef(Upscaler, { name: "MiniMaxH3UpscalerPlus" });
    const node = new Upscaler();
    node.onNodeCreated();
    await Promise.resolve();
    assert.deepEqual(node.inputs.map(i => i.name), ["latent", "video"]);
    node.inputs[1].link = 5;
    node.widgets[0].value = "Manual";
    node.widgets[0].callback();
    await Promise.resolve();
    assert.deepEqual(node.inputs.map(i => i.name), ["latent", "video", "manager_data", "references", "prompt"]);
    assert.equal(node.inputs[1].link, 5);
    node.inputs.find(i => i.name === "manager_data").link = 7;
    node.widgets[0].value = "Automatic";
    node.onConfigure();
    await Promise.resolve();
    assert.deepEqual(node.inputs.map(i => i.name), ["latent", "video", "manager_data"]);
    assert.equal(node.inputs[2].link, 7);
    // A positional workflow has no named widget map and saved Mode just after Audio VAE.
    const oldValues = ["Manual", false, "turbo.safetensors", 0.8, true, true];
    node.widgets = ["seed", "control_after_generate", "mode", "filter_h3", "turbo_lora", "turbo_strength", "filter_upsamplers"]
        .map((name, i) => ({ name, value: oldValues[i] }));
    for (const name of ["keystone", "before", "after", "saved_context"]) node.addInput(name, "LATENT");
    node.onConfigure({ widgets_values: oldValues });
    await Promise.resolve();
    assert.deepEqual(node.widgets.map(w => w.value), [0, "randomize", ...oldValues.slice(0, 5)]);
    assert.deepEqual(node.inputs.map(i => i.name), ["latent", "video", "manager_data", "references", "prompt"]);
    assert.equal(node.inputs[2].link, 7);
    assert.deepEqual(Array.from(rows[0].widgets), ["mode", "megapixels"]);
    assert.equal(rows.some(r => r.widget === "saved_context"), false);
    assert.deepEqual(Array.from(help.filter(Array.isArray), pair => pair[0]),
        ["minimax_h3_latent_upscaler_3d_bf16.safetensors", "open_h3_regenerate_2k_r256pp_bf16.safetensors"]);
    const row = name => rows.find(r => r.widget === name);
    assert.equal(row("refiner_strength").when({ refiner: "None" }, node), false);
    assert.equal(row("turbo_strength").when({ turbo_lora: "H3/turbo.safetensors" }, node), true);
    assert.equal(row("conditioning").when({ mode: "Automatic" }, node), false);
    assert.equal(row("denoise").group, "presets");
    const headers = rows.filter(r => r.group && !r.widget && !r.widgets && !r.pair);
    assert.deepEqual(Array.from(headers, r => r.group), ["presets", "models", "upsamplers"]);
    assert.deepEqual(Array.from(rows[rows.indexOf(headers[0]) + 1].pair), ["seed", "control_after_generate"]);
    assert.equal(rows[rows.indexOf(headers[1]) + 1], row("filter_h3"));
    assert.equal(rows[rows.indexOf(headers[2]) + 1], row("filter_upsamplers"));
    assert.equal(row("filter_h3").group, "models");
    assert.equal(row("filter_upsamplers").group, "upsamplers");
    assert.equal(node.properties.fbui_open_presets, true);
    assert.deepEqual(Array.from(rows.filter(r => r.group === "models" && r.widgets), r => r.widgets[0]),
        ["model", "clip", "video_vae", "audio_vae", "turbo_lora"]);
    assert.deepEqual(Array.from(rows.filter(r => r.group === "upsamplers" && r.widgets), r => r.widgets[0]),
        ["upscaler", "upscaler_2d", "refiner"]);
    const model = name => rows.find(r => r.widgets?.[0] === name);
    for (const values of [{}, { upscale_method: "3D" }, { upscale_method: "2D" }]) {
        const twoD = values.upscale_method === "2D";
        assert.equal(model("upscaler").when(values), !twoD);
        assert.equal(model("upscaler_2d").when(values), twoD);
        assert.equal(row("sharpness").when(values), twoD);
    }
    assert.equal(row("upscale_method").kind, "segment");
    for (const row of rows.filter(r => r.widgets?.length === 1)) {
        const { element } = row.control(node, {});
        assert.equal(element.tag, "select", row.label);
        assert.equal(element.className, "fbui-select", row.label);
    }
});

test("Upscaler file filter shows the whole catalog and preserves a custom LoRA", () => {
    const context = vm.createContext({});
    vm.runInContext(h3Files, context);
    const custom = Array.from({ length: 250 }, (_, i) => "Other/file_" + i + ".safetensors");
    const h3 = ["MiniMax/refiner.safetensors", "Other/H3_turbo.safetensors"];
    const paths = ["None", ...h3, ...custom];
    assert.deepEqual(context.menuFiles(paths, false, "None"), paths.slice(1));
    assert.deepEqual(context.menuFiles(paths, true, "None"), h3);
    assert.deepEqual(context.menuFiles(paths, true, custom.at(-1)), [...h3, custom.at(-1)]);
});

test("Load LTX Latent File retains its original manual path control", () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    let browser;
    const widget = { name: "file_path", value: "/output/old.latent" };
    const element = () => ({
        addEventListener(type, handler) { this[type] = handler; },
        setAttribute() {},
        append(...children) { this.children = children; },
    });
    const context = vm.createContext({
        app: { registerExtension() {} }, textPanel() {}, document: {}, ICONS: {}, el: element,
        button: (_label, options) => Object.assign(element(), options),
        findWidget: () => widget, createFileBrowserModal: (...args) => { browser = args; },
    });
    vm.runInContext(source, context);
    const field = context.latentFileControl({}, {
        setWidget(name, value) { assert.equal(name, widget.name); widget.value = value; },
    });
    field.sync();
    const [input, browse] = field.element.children;
    assert.equal(input.value, widget.value);
    browse.onClick();
    assert.equal(browser[0], widget.value);
    assert.equal(browser[2], "output");
    assert.equal(browser[3].navKind, "latent");
    assert.equal(browser[3].videoPreviews, true);
    browser[1]("/output/nested/new.latent");
    field.sync();
    assert.equal(input.value, "/output/nested/new.latent");
    input.value = "/output/manual.latent";
    input.change();
    assert.equal(widget.value, input.value);
});

test("Load Latent+ ignores stale previews and clears the recipe on a missing file", async () => {
    const source = fs.readFileSync(new URL("../js/common/latent_inspector.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
    const requests = [];
    const element = (_tag, _className, textContent) => ({
        style: {}, textContent, children: [],
        append(...items) { this.children.push(...items); },
        replaceChildren(...items) { this.children = items; },
    });
    const context = vm.createContext({
        api: { fetchApi(url, options) {
            return new Promise(resolve => requests.push({ url, signal: options.signal, resolve }));
        } },
        AbortController, URLSearchParams, ROW_HEIGHT: 26, ROW_GAP: 8, ICONS: {},
        ResizeObserver: class { observe() {} disconnect() {} },
        el: element, button: element, chainCallback(node, key, callback) { node[key] = callback; },
    });
    vm.runInContext(source, context);
    context.showContents = (root, path, data) => root.replaceChildren(data.prompt);
    const node = { inputs: [] };
    const panel = context.latentInspectorRow().panel(node, {});
    const [header, contents] = panel.element.children;
    const choose = file_path => panel.sync({ file_path });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    choose("(none)");
    assert.equal(requests.length, 0);
    choose("old.latent");
    choose("new.latent");
    choose("new.latent");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].signal.aborted, true);
    requests[1].resolve({ ok: true, json: () => ({ prompt: "New" }) });
    await flush();
    requests[0].resolve({ ok: true, json: () => ({ prompt: "Old" }) });
    await flush();
    assert.deepEqual(contents.children, ["New"]);
    choose("missing.latent");
    assert.deepEqual(contents.children, []);
    requests[2].resolve({ ok: false, status: 404 });
    await flush();
    assert.match(header.children[0].textContent, /not found/i);
    node.onRemoved();
    assert.equal(requests[2].signal.aborted, true);
});

test("Get Latent Components+ grows before execution and keeps linked slots across files", async () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    const context = vm.createContext({
        app: { registerExtension() {} }, textPanel() {}, el: () => ({}), queueMicrotask,
        findWidget: (node, name) => node[name],
        chainCallback(node, name, callback) { node[name] = callback; },
    });
    vm.runInContext(source, context);
    const node = {
        image_slots: { value: "" }, properties: {},
        outputs: ["latent","width","height","frame_count","fps","duration","manager_data"].map(name => ({ name })),
        removeOutput(i) { this.outputs.splice(i, 1); },
        addOutput(name) { this.outputs.push({ name }); },
    };
    const count = context.embeddedImageCount(node, {refresh() {}});
    await Promise.resolve();
    assert.equal(node.image_slots.value, "image_1,video_1,video_audio_1,audio_1");
    const output = name => node.outputs.find(slot => slot.name === name);
    for (let i = 1; i <= 12; i++) {
        output("image_" + i).links = [i];
        node.onConnectionsChange();
        await Promise.resolve();
        assert.ok(output("image_" + (i + 1)));
    }
    for (const kind of ["video", "video_audio", "audio"]) {
        for (let i = 1; i <= 3; i++) {
            output(kind + "_" + i).links = [100 + i];
            node.onConnectionsChange();
            await Promise.resolve();
        }
        assert.equal(output(kind + "_4"), undefined);
    }
    node.onExecuted({reference_names:[["image_2","image_25"]]});
    assert.equal(count.element.textContent, "2 embedded");
    node.outputs[7].links = [];
    node.onConnectionsChange();
    node.onConfigure();
    await Promise.resolve();
    node.onExecuted({reference_names:[[]]});
    assert.deepEqual(output("image_12").links, [12]);
    assert.deepEqual(output("video_audio_3").links, [103]);
    assert.equal(node.outputs.length, 29);
    for (const slot of node.outputs.slice(7)) slot.links = [];
    node.onConnectionsChange();
    await Promise.resolve();
    assert.equal(node.outputs.length, 11);
    assert.equal(node.image_slots.value, "image_1,video_1,video_audio_1,audio_1");
});

test("Get Latent Components+ shows size and timing only when available", () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    const context = vm.createContext({
        app: { registerExtension() {} }, textPanel() {}, el: () => ({}),
        findWidget: node => node.path,
    });
    vm.runInContext(source, context);
    const node = { properties: {}, path: { value: "first.latent" } };
    const row = context.latentDetailRow("minimax", "H3", context.latentSize);
    assert.equal(row.when({}, node), false);
    const minimax = {width: 672, height: 384, frame_count: 124, fps: 24, duration: 124 / 24};
    node.properties.loadedReferences = {path: node.path.value, videoDetails: {minimax}};
    assert.equal(row.when({}, node), true);
    const field = row.control(node);
    field.sync();
    assert.equal(field.element.textContent, "672 × 384 · 124 frames");
    assert.equal(context.latentTime(minimax), "5.17 s · 24 fps");
    delete node.properties.loadedReferences;
    assert.equal(row.when({}, node), false);
});

test("H3 continuity card preserves saved holds and the example routes the model to the guider", () => {
    const source = fs.readFileSync(new URL("../js/simple_cards.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "");
    const workflow = JSON.parse(fs.readFileSync(new URL("../example_workflows/H3_Continuity.json", import.meta.url)));
    const saved = workflow.nodes.find(n => n.type === "MiniMaxH3ContinuityPlus");
    const guider = workflow.nodes.find(n => n.type === "BasicGuider");
    const modelLink = workflow.links.find(link => link[0] === guider.inputs[0].link);
    assert.equal(modelLink[1], saved.id);
    assert.equal(saved.outputs[modelLink[2]].name, "model");
    const widgets = saved.inputs.filter(i => i.widget).map(i => ({name: i.name}));
    let extension, rows;
    const context = vm.createContext({
        app: { registerExtension(ext) { extension = ext; } }, textPanel() {}, el() {},
        chainCallback(node, key, callback) { node[key] = callback; },
        hideInputsInDef() {}, helpBadge() {}, mountCard(node, options) { rows = options.rows; },
    });
    vm.runInContext(source, context);
    class Continuity {}
    extension.beforeRegisterNodeDef(Continuity, { name: saved.type });
    const node = Object.assign(new Continuity(), { widgets });
    node.onNodeCreated();
    assert.deepEqual(Array.from(rows, row => row.widget), ["head", "tail", "hold_audio"]);
    widgets.forEach((widget, i) => { widget.value = saved.widgets_values[i]; });
    assert.deepEqual(widgets.map(w => w.value), ["22", "22", true]);
    assert.deepEqual(Object.fromEntries(widgets.map(w => [w.name, w.value])), saved.widgets_values_named);
});
