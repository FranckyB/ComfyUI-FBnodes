import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { isGroupHeader, visibleRows } from "../js/fbui/card_math.js";

const takes = { 1: "/take/pass1_000003/movie.latent", 2: "/take/pass1_000003/pass2_000009/movie.latent" };

function panel(state = takes, history = null, previewMethod = "default", quality = "Standard") {
    let entries, extra, active, listener, rows, saved;
    let summary, menu, afterGrip, footer;
    const requests = [], notices = [];
    const played = [], jobs = [];
    const stitches = { 1: "/take/cut1.mp4", 2: "/take/cut2.mp4" };
    const probe = { removeAttribute() {}, load() {} };
    const external = [];
    const inputs = { run_mode: "Both", stitch: "Off" };
    const app = { ui: { settings: { getSettingValue(key) {
        if (key === "FBnodes.H3StitchQuality") return quality;
        assert.equal(key, "Comfy.Execution.PreviewMethod");
        return previewMethod;
    } } }, async graphToPrompt() {
        return { workflow: {}, output: { 7: { class_type: "MiniMaxH3BatchUpscalerPlus", inputs }, 8: { class_type: "SaveVideoPlus" } } };
    } };
    const api = {
        addEventListener(name, callback) { if (name === "fbnodes.h3_batch") listener = callback; },
        async queuePrompt(number, prompt, options) { jobs.push({ prompt, options }); return { prompt_id: "cut" }; },
        removeEventListener() {},
        async fetchApi(route, opts) {
            if (route.endsWith("/takes")) {
                const { stage, select } = JSON.parse(opts.body);
                if (history) {
                    if (select) state = history.find(pair => pair[stage] === select);
                    return { ok: true, async json() { return history.filter(pair => pair[stage]).map(pair => ({ file: pair[stage] })); } };
                }
                return { ok: true, async json() { return state[stage] ? [{ take: stage === 1 ? 3 : 9, first: 3, file: state[stage] }] : []; } };
            }
            assert.equal(route, "/fbnodes/h3-batch/status");
            requests.push(JSON.parse(opts.body));
            return { ok: true, async json() { return { clips: [state],
                stitches }; } };
        },
    };
    const context = vm.createContext({
        isGroupHeader,
        toast(message, opts) { notices.push([message, opts.severity]); },
        app, api, AbortController, themePackElement() {}, window: {}, document: { createElement() { return probe; }, addEventListener() {}, body: { append(element) { menu = element; } } },
        ICONS: {}, T: {}, JSON, parseClips: JSON.parse,
        previewUrl: path => path, openInSystemPlayer: path => external.push(path),
        mediaPreview: (path, source) => ({ path, source }),
        openViewer: items => played.push(...items),
        clipLabel: e => e.file, clipTooltip: e => e.file,
        chainCallback(obj, key, callback) { obj[key] = callback; },
        el(tag, cls, textContent) { return { style: {}, children: [], textContent, setAttribute() {}, addEventListener(key, fn) { this[key] = fn; }, remove() {}, hidePopover() {}, showPopover() {}, append(...items) { this.children.push(...items); } }; },
        button(text, options) { return { text, isConnected: true, getBoundingClientRect() { return {}; }, ...options, classList: { toggle() {} }, style: {}, setAttribute(k, v) { this[k] = v; } }; },
        itemList(options) {
            footer = options.footer;
            summary = options.summary;
            afterGrip = options.afterGrip;
            extra = options.extra;
            active = options.active;
            return {
                set(value) { entries = this.entries = value; },
                changed() { options.onChange(this.entries); },
                status() {}, refresh() {},
            };
        },
        widgetLinked() { return false; }, findWidget(node, name) {
            if (name === "stitch_quality") return { set value(value) { inputs[name] = value; } };
        }, hideWidget() {}, hideInputsInDef() {}, helpBadge() {},
        mountCard(node, opts) { rows = opts.rows; },
    });
    const code = fs.readFileSync(new URL("../js/common/h3_batch.js", import.meta.url), "utf8")
        .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
    vm.runInContext(code, context);
    class Node {}
    context.registerBatch(Node, {}, [
        { group: "presets", label: "Presets" },
        { group: "models", label: "Models" },
        { group: "models", widget: "model", label: "Model" },
        { group: "upsamplers", label: "Upsamplers" },
        { group: "upsamplers", widget: "sharpness", label: "Sharpness", when: v => v.upscale_method === "2D" },
    ]);
    const node = new Node();
    node.id = 7;
    node.graph = { id: "graph" };
    node.onNodeCreated();
    const card = {
        root: { isConnected: true },
        setWidget(key, value) { if (key === "stitch_quality") inputs[key] = value; else { assert.equal(key, "clip_list"); saved = value; } },
    };
    const list = rows.find(row => row.panel).panel(node, card);
    return { node, notices, stitches, probe, external, rows, list, card, footer, requests, played, jobs, inputs, menu: () => menu.children[0].children, quality: summary.children[1], cuts: summary.children.slice(2), buttons: () => [afterGrip(entries[0]), ...extra(entries[0]).children],
        active: file => active({ file }), status: () => extra(entries[0]).children[0], saved: () => saved,
        event: detail => listener({ detail }) };
}

test("Options starts folded and preserves the four batch sections when reopened", () => {
    const { node, rows } = panel();
    const entries = Array.from(rows, row => isGroupHeader(row) ? row : { ...row, inGroup: row.group });
    const open = { options: !!node.properties.fbui_open_options, passes: node.properties.fbui_open_passes };
    const labels = (values = {}) => visibleRows(entries, values, open).map(row => row.panel ? "Clips" : row.label);
    const top = ["Project", "Run", "Preview"];
    assert.deepEqual(labels(), [...top, "Options", "Clips"]);
    open.options = true;
    assert.deepEqual(labels(), [...top, "Options", "Upscale passes", "Pass 1", "Pass 2",
        "Presets", "Models", "Upsamplers", "Clips"]);
    Object.assign(open, { passes: false, models: true, presets: true, upsamplers: true });
    const settings = labels({ upscale_method: "2D" });
    assert.ok(settings.includes("Model") && settings.includes("Sharpness") && settings.includes("Attach Workflow"));
    assert.ok(!labels().includes("Sharpness") && !labels().includes("Pass 1"));
    open.options = false;
    assert.deepEqual(labels({ review: true, upscale_method: "2D" }), [...top, "Timeout", "Options", "Clips"]);
    open.options = true;
    assert.deepEqual(labels({ upscale_method: "2D" }), settings);
});

test("batch list restores without edits and binds a retake to the exact approved path", async () => {
    const ui = panel();
    const clip_list = JSON.stringify([{ file: "/draft.latent", enabled: true }]);
    const values = { project: "Edit", clip_list, run_mode: "Both" };
    ui.list.sync(values);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.saved(), undefined);
    assert.equal(ui.status().primary, true);
    await ui.status().onClick();
    assert.equal(ui.status().text, "Take #3");
    ui.menu().at(-1).onClick();
    assert.equal(ui.jobs.length, 0);
    assert.equal(JSON.parse(ui.saved())[0].redo["1"], takes[1]);
    ui.list.sync({ ...values, clip_list: ui.saved() });
    assert.equal(ui.status().text, "Retake");
    await ui.status().onClick();
    assert.equal(ui.menu().at(-1).primary, true);
    assert.equal(ui.menu()[1].children[0].primary, false);
    await ui.menu()[1].children[0].onClick();
    assert.equal(ui.status().primary, true);
    const event = { file: "/draft.latent", node_id: "7", project: "Edit", stage: 1, status: "Generating" };
    ui.event({ ...event, graph_id: "other" });
    assert.equal(ui.status().disabled, false);
    ui.event({ ...event, graph_id: "graph" });
    assert.equal(ui.status().disabled, true);
    assert.equal(ui.status()["aria-busy"], "true");
});

test("a missing hold warns in its own workflow without activating a clip", () => {
    const ui = panel();
    const file = "/draft.latent";
    ui.list.sync({ project: "Edit", clip_list: JSON.stringify([{ file }]) });
    const warning = { file, project: "Edit", node_id: "7", stage: 1, status: "Warning", message: "Missing After" };
    ui.event({ ...warning, graph_id: "other" });
    ui.event({ ...warning, graph_id: "graph" });
    assert.deepEqual(ui.notices, [["Missing After", "warn"]]);
    assert.equal(ui.active(file), false);
});

test("only the current shot is highlighted through review, retry and completion", () => {
    const ui = panel();
    const files = ["/first.latent", "/second.latent"];
    ui.list.sync({ project: "Edit", clip_list: JSON.stringify(files.map(file => ({ file }))) });
    const event = { graph_id: "graph", node_id: "7", project: "Edit", stage: 1 };
    for (const status of ["Generating", "Review", "Generating"]) {
        ui.event({ ...event, file: files[0], status });
        assert.deepEqual(files.map(ui.active), [true, false]);
    }
    ui.event({ ...event, file: files[1], status: "Generating" });
    assert.deepEqual(files.map(ui.active), [false, true]);
    ui.event({ ...event, file: files[1], status: "Refresh" });
    assert.deepEqual(files.map(ui.active), [false, false]);
});

test("both pass settings stay visible without separate stitch controls", () => {
    const { rows } = panel();
    for (const stage of [1, 2]) {
        const row = rows.find(r => r.label === "Pass " + stage);
        assert.deepEqual([...row.widgets], ["megapixels", "steps", "denoise"].map(k => k + "_" + stage));
        assert.equal(row.when, undefined);
    }
    const attach = rows.find(row => row.widget === "attach_workflow");
    assert.equal(attach.group, "presets");
    assert.equal(attach.label, "Attach Workflow");
    assert.match(attach.title, /first enabled clip/);
    assert.equal(rows.filter(row => row.grow).length, 1);
    assert.equal(rows.some(row => ["stitch", "audio_fade"].includes(row.widget)), false);
});

test("Play opens the matching approved MP4 directly for each pass", async () => {
    const ui = panel();
    ui.list.sync({ project: "Edit", clip_list: '[{"file":"/draft.latent"}]', run_mode: "Both" });
    await new Promise(resolve => setImmediate(resolve));
    const buttons = ui.buttons();
    assert.equal(buttons[1].text, "Take #3");
    assert.equal(buttons[3].text, "Take #3 v9");
    buttons[2].onClick();
    buttons[4].onClick();
    assert.deepEqual(ui.played, [
        { path: "/take/pass1_000003/movie.mp4", source: "output" },
        { path: "/take/pass1_000003/pass2_000009/movie.mp4", source: "output" },
    ]);
});

test("each Stitch queues only this batch without changing Run, and each Play uses its own cut", async () => {
    for (const stage of [1, 2]) {
        const ui = panel();
        const [stitch, play] = ui.cuts.slice((stage - 1) * 2);
        ui.list.sync({ project: "Edit", clip_list: '[{"file":"/draft.latent"}]', run_mode: "Both" });
        assert.equal(stitch.disabled, true);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(stitch.disabled, false);
        play.onClick();
        assert.equal(ui.played[0].path, "/take/cut" + stage + ".mp4");
        await stitch.onClick();
        assert.equal(stitch.disabled, true);
        const { prompt, options } = ui.jobs[0];
        assert.deepEqual([...options.partialExecutionTargets], ["7"]);
        assert.deepEqual({ ...prompt.output[7].inputs }, {
            run_mode: "Stitch only", stitch: "Pass " + stage, audio_fade: 0.12, stitch_quality: "Standard",
        });
        assert.deepEqual(ui.inputs, { run_mode: "Both", stitch: "Off", stitch_quality: "Standard" });
    }
});

test("Stitch starts on Standard and saves a concrete preset on each node", async () => {
    assert.equal(panel().inputs.stitch_quality, "Standard");
    const ui = panel(takes, null, "default", "Final");
    assert.equal(ui.inputs.stitch_quality, "Final");
    ui.list.sync({ project: "Edit", clip_list: '[{"file":"/draft.latent"}]', ...ui.inputs });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(ui.quality.children.map(option => option.textContent), ["Draft", "Standard", "Final"]);
    assert.equal(ui.quality.value, "Final");
    ui.quality.value = "Draft";
    ui.quality.change();
    await ui.cuts[0].onClick();
    assert.equal(ui.jobs[0].prompt.output[7].inputs.stitch_quality, "Draft");
});

test("Play uses the system player for an unsupported or audio-only Final stitch", async () => {
    for (const width of [null, 0, 640]) {
        const ui = panel();
        const path = ui.stitches[2] = "/take/Stitch_Pass2_Final_abcd.mp4";
        ui.list.sync({ project: "Edit", clip_list: '[{"file":"/draft.latent"}]', run_mode: "Both" });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(ui.external, []);
        const result = ui.cuts[3].onClick();
        assert.equal(ui.probe.src, path);
        ui.probe.videoWidth = width;
        if (width == null) ui.probe.onerror();
        else ui.probe.onloadeddata();
        await result;
        assert.deepEqual(ui.external, width ? [] : [path]);
        assert.deepEqual(ui.played, width ? [{ path, source: "output" }] : []);
    }
});

test("Pass dropdown previews a take and runs only the requested shot with its timeline intact", async () => {
    const ui = panel();
    const clips = [{ file: "/draft.latent" }, { file: "/other.latent", redo: { 1: "old" } }];
    ui.list.sync({ project: "Edit", clip_list: JSON.stringify(clips), run_mode: "Both" });
    await new Promise(resolve => setImmediate(resolve));
    await ui.status().onClick();
    const menu = ui.menu();
    assert.equal(menu[1].children[0].primary, true);
    menu[1].children[1].onClick();
    assert.equal(ui.played[0].path, "/take/pass1_000003/movie.mp4");
    assert.equal(menu.at(-1).text, "Retake");
    menu.at(-1).onClick();
    assert.equal(ui.jobs.length, 0);
    assert.equal(ui.status().text, "Retake");
    await ui.buttons()[2].onClick();
    const { prompt, options } = ui.jobs[0];
    const inputs = prompt.output[7].inputs;
    assert.equal(inputs.run_mode, "Pass 1");
    assert.equal(inputs.stitch, "Off");
    assert.deepEqual(JSON.parse(inputs.clip_list), { target: clips[0].file, clips: JSON.parse(ui.saved()) });
    assert.deepEqual([...options.partialExecutionTargets], ["7"]);
    assert.deepEqual(JSON.parse(ui.saved())[1], clips[1]);
    assert.equal(ui.inputs.run_mode, "Both");
});

test("empty passes show Generate and ▶ starts just the eligible pass", async () => {
    for (const stage of [1, 2]) {
        const ui = panel(stage === 1 ? {} : { 1: takes[1] });
        ui.list.sync({ project: "New", clip_list: '[{"file":"/new.latent"}]', run_mode: "Both" });
        assert.equal(ui.buttons()[stage * 2].disabled, true);
        await new Promise(resolve => setImmediate(resolve));
        const buttons = ui.buttons();
        if (stage === 1) {
            assert.equal(buttons[3].text, "Generate");
            assert.equal(buttons[4].disabled, true);
            assert.equal(buttons[4].title, "Generate Pass 1 first");
        }
        const flag = buttons[stage * 2 - 1];
        assert.equal(flag.text, "Generate");
        await flag.onClick();
        assert.equal(ui.menu().at(-1).primary, true);
        ui.menu().at(-1).onClick();
        assert.equal(ui.jobs.length, 0);
        assert.equal(buttons[stage * 2].disabled, false);
        await buttons[stage * 2].onClick();
        assert.equal(ui.jobs[0].prompt.output[7].inputs.run_mode, "Pass " + stage);
        assert.equal(ui.played.length, 0);
    }
});

test("Pass 1 restores its own upscale or Generate, even after a pending Pass 2 retake", async () => {
    const other = { 1: "/take/pass1_000004/movie.latent" };
    const ui = panel(takes, [takes, other]);
    ui.list.sync({ project: "Edit", clip_list: '[{"file":"/draft.latent"}]', run_mode: "Both" });
    await new Promise(resolve => setImmediate(resolve));
    await ui.buttons()[3].onClick();
    ui.menu().at(-1).onClick();
    assert.equal(ui.buttons()[3].text, "Retake");
    await ui.status().onClick();
    await ui.menu()[2].children[0].onClick();
    assert.equal(ui.status().text, "Take #4");
    assert.equal(ui.buttons()[3].text, "Generate");
    assert.equal(ui.buttons()[4].disabled, false);
    await ui.status().onClick();
    await ui.menu()[1].children[0].onClick();
    assert.equal(ui.buttons()[3].text, "Take #3 v9");
    ui.buttons()[4].onClick();
    assert.equal(ui.played[0].path, takes[2].replace(".latent", ".mp4"));
    other[2] = "/take/pass1_000004/pass2_000001/movie.latent";
    await ui.status().onClick();
    await ui.menu()[2].children[0].onClick();
    assert.equal(ui.buttons()[3].text, "Take #4");
    assert.equal(ui.jobs.length, 0);
});

test("Project refresh reloads the renamed project and leaves only clip actions in the footer", async () => {
    const ui = panel();
    const clip_list = '[{"file":"/draft.latent"}]';
    ui.list.sync({ project: "First", clip_list });
    ui.list.sync({ project: "Second", clip_list });
    const count = ui.requests.length;
    assert.equal(ui.rows[0].widgets[0], "project");
    await ui.card.reloadProject();
    assert.equal(ui.requests.length, count + 1);
    assert.deepEqual(ui.requests.at(-1), { project: "Second", files: ["/draft.latent"], include_stitches: true });
    assert.deepEqual(Array.from(ui.footer, button => button.text), ["Add clips", "Clear list"]);
    assert.equal(ui.jobs.length, 0);
});

test("Preview and Review share a row and keep their independent values for single clips", async () => {
    const ui = panel({});
    const row = ui.rows.find(row => row.label === "Preview");
    assert.deepEqual([...row.pair], ["preview", "review"]);
    assert.equal(row.sep, "Review");
    const timeout = ui.rows[ui.rows.indexOf(row) + 1];
    assert.equal(timeout.widget, "timeout");
    assert.equal(timeout.when({ preview: false, review: true }), true);
    assert.equal(timeout.when({ preview: true, review: false }), false);
    Object.assign(ui.inputs, { preview: false, review: true });
    ui.list.sync({ project: "Preview", clip_list: JSON.stringify([{ file: "/draft.latent" }]) });
    await new Promise(resolve => setImmediate(resolve));
    await ui.buttons()[2].onClick();
    const inputs = ui.jobs[0].prompt.output[7].inputs;
    assert.equal(inputs.preview, false);
    assert.equal(inputs.review, true);
});

test("Generate and Retake pass Comfy's selected preview method to the sampler queue", async () => {
    for (const method of ["auto", "taesd", "latent2rgb", "default", "none"]) {
        for (const retake of [false, true]) {
            const ui = panel(retake ? takes : {}, null, method);
            const redo = retake ? { 1: takes[1] } : {};
            ui.list.sync({ project: "Preview", clip_list: JSON.stringify([{ file: "/draft.latent", redo }]) });
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(ui.status().text, retake ? "Retake" : "Generate");
            await ui.buttons()[2].onClick();
            const { options } = ui.jobs[0];
            assert.equal(options.previewMethod, method);
            assert.deepEqual([...options.partialExecutionTargets], ["7"]);
        }
    }
});
