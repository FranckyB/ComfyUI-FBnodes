import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

function setup(values = {}, vhsActive = false) {
    let extension;
    const app = {
        extensions: vhsActive ? [{ name: "VideoHelperSuite.Core" }] : [],
        registerExtension(value) { extension = value; },
        async graphToPrompt() { return { workflow: { extra: { existing: true } } }; },
        ui: { settings: { getSettingValue(id) {
            if (id === "VHS.LatentPreview") return vhsActive;
            return values[id] ?? extension.settings.find(setting => setting.id === id)?.defaultValue;
        } } },
    };
    const context = vm.createContext({ app, TextDecoder, URL, console: { log() {} } });
    const source = fs.readFileSync(new URL("../js/latent_preview.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "")
        .replaceAll("import.meta.url", "\"http://localhost/latent_preview.js\"");
    vm.runInContext(source, context);
    return { app, extension, context };
}

test("video loop timing follows live window changes and supports fractional frame rates", async () => {
    const { app, extension, context } = setup();
    const listeners = new Map();
    const intervals = new Map();
    let nextTimer = 0;
    let closed = 0;
    const rootGraph = {};
    const node = { graph: { rootGraph } };
    app.canvas = { graph: { rootGraph } };
    context.api = { addEventListener(name, callback) { listeners.set(name, callback); } };
    context.window = { addEventListener() {} };
    context.setInterval = (callback, ms) => {
        intervals.set(++nextTimer, { callback, ms });
        return nextTimer;
    };
    context.clearInterval = (id) => intervals.delete(id);
    context.clearLatentPreview = () => {};
    context.getNodeById = () => node;
    context.getLatentPreviewCtx = () => ({ drawImage() {} });
    await extension.init();
    const receive = (length, rate) => listeners.get("PM_latentpreview")({ detail: { id: "1", length, rate } });
    receive(60, 6);
    let frames = vm.runInContext('previewImagesDict["1"]', context);
    frames.fill({ width: 32, height: 32, close() { closed++; } });
    assert.equal(intervals.size, 1);
    assert.equal(frames.length * intervals.values().next().value.ms / 1000, 10);
    receive(120, 12);
    assert.equal(vm.runInContext('previewImagesDict["1"]', context), frames);
    assert.equal(frames.length * intervals.values().next().value.ms / 1000, 10);
    assert.equal(intervals.size, 1);
    receive(30, 3);
    assert.equal(frames.length, 30);
    assert.equal(closed, 30);
    assert.equal(frames.length * intervals.values().next().value.ms / 1000, 10);
    receive(1, 0.1);
    assert.equal(frames.length * intervals.values().next().value.ms / 1000, 10);
    assert.equal(intervals.size, 1);
});

test("single-image updates draw immediately without a frame-rate timer, including subgraphs", () => {
    const { context } = setup({ "FBnodes.PreviewFps": 1 });
    const draws = [];
    let timers = 0;
    context.getNodeById = () => null;
    context.setInterval = () => { timers++; return timers; };
    context.getLatentPreviewCtx = (id, width, height) => ({
        drawImage(frame) { draws.push({ id, width, height, frame }); },
    });
    const frames = new Array(1);
    context.beginStillPreview("1", frames);
    context.beginStillPreview("1:2", frames);
    for (let step = 0; step < 3; step++) {
        frames[0] = { width: 1536, height: 1024, step };
        context.refreshStillPreview("1:2", frames, 0);
        assert.equal(draws.length, (step + 1) * 2);
        assert.equal(draws.at(-1).frame.step, step);
        assert.equal(draws.at(-1).width, 1536);
        assert.equal(draws.at(-1).height, 1024);
    }
    assert.equal(timers, 0);
});

test("image batches update their displayed image immediately without interrupting the carousel", () => {
    const { context } = setup();
    const draws = [];
    context.getNodeById = () => null;
    context.setInterval = () => 1;
    context.getLatentPreviewCtx = () => ({ drawImage(frame) { draws.push(frame); } });
    const frames = new Array(2);
    context.beginStillPreview("1", frames);
    frames[1] = { width: 1024, height: 1024, step: 0 };
    context.refreshStillPreview("1", frames, 1);
    assert.equal(draws.length, 1);
    frames[0] = { width: 1024, height: 1024 };
    context.refreshStillPreview("1", frames, 0);
    assert.equal(draws.length, 1);
    frames[1] = { width: 1024, height: 1024, step: 1 };
    context.refreshStillPreview("1", frames, 1);
    assert.equal(draws.length, 2);
    assert.equal(draws.at(-1).step, 1);
});

test("switching a sampler from stills to video restores timed-only frame updates", () => {
    const { context } = setup();
    let draws = 0;
    context.getNodeById = () => null;
    context.setInterval = () => 1;
    context.getLatentPreviewCtx = () => ({ drawImage() { draws++; } });
    const frames = [{ width: 1024, height: 1024 }];
    context.beginStillPreview("1", frames);
    context.refreshStillPreview("1", frames, 0);
    assert.equal(draws, 1);
    context.beginLatentPreview("1", frames, 8);
    context.refreshStillPreview("1", frames, 0);
    assert.equal(draws, 1);
});

test("the preview menu offers MOSS TAEF2 and labels image decoders separately from video", () => {
    const context = vm.createContext({
        app: { registerExtension() {}, ui: { settings: { getSettingValue() {} } } },
        URL,
        el(tag, className, text) { return { tag, text, children: [], append(...items) { this.children.push(...items); } }; },
    });
    const source = fs.readFileSync(new URL("../js/latent_preview_menu.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "")
        .replaceAll("import.meta.url", "\"http://localhost/latent_preview_menu.js\"");
    vm.runInContext(source, context);
    context.groupedSelect = () => ({ addEventListener() {} });
    context.labeledRow = (label) => ({ label });
    context.audioSelect = () => ({});
    const blocks = vm.runInContext("MODELS.map(model => modelBlock(model, {preview: []}))", context);
    assert.deepEqual(Array.from(blocks, (block) => block.children[1].label), ["Video", "Video", "Image", "Image"]);
    assert.equal(blocks[3].children[0].text, "MOSS Image");
    assert.equal(vm.runInContext("MODELS[3].fallback", context), "taef2.safetensors");
});

test("switching a still preview to an audio/video clip restores sound and playback", () => {
    const { context } = setup();
    const classes = new Set(["still", "sound", "audio-only"]);
    const wrap = { classList: {
        add(...names) { for (const name of names) classes.add(name); },
        remove(...names) { for (const name of names) classes.delete(name); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    } };
    const video = {
        style: {}, dataset: {}, currentTime: 0, videoWidth: 64, videoHeight: 64,
        setAttribute() {}, removeAttribute() {},
        play() { this.played = true; return Promise.resolve(); },
        pause() { this.paused = true; },
    };
    const mute = { parentElement: wrap, dataset: {}, classList: { remove() {} } };
    const widget = {
        name: "pmlatentpreview",
        _fb: { wrap, video, mute, canvas: { style: {} } },
    };
    const node = { widgets: [widget] };
    context.getNodeById = () => node;
    context.soundId = () => "1";
    context.fitHeight = () => {};
    context.showPreviewClip("1", "/view?filename=preview.mp4");
    video.onloadedmetadata();
    assert.equal(classes.has("still"), false);
    assert.equal(classes.has("audio-only"), false);
    assert.equal(classes.has("sound"), true);
    assert.equal(video.style.display, "block");
    assert.equal(video.played, true);
    assert.equal(video.muted, true);
    assert.ok(mute.innerHTML.includes("<svg"));
    assert.equal(mute.title, "Unmute");
});

test("a new run keeps the mute switch where it was left", () => {
    const { context } = setup();
    const classes = new Set();
    const wrap = { classList: {
        add(...names) { for (const name of names) classes.add(name); },
        remove(...names) { for (const name of names) classes.delete(name); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    } };
    const video = {
        style: {}, dataset: {}, currentTime: 0, videoWidth: 64, videoHeight: 64,
        setAttribute() {}, removeAttribute() {},
        play() { this.played = true; return Promise.resolve(); },
        pause() { this.paused = true; },
        load() {},
    };
    const mute = { parentElement: wrap, dataset: {}, classList: { remove() {} } };
    const widget = {
        name: "pmlatentpreview",
        _fb: { wrap, video, mute, canvas: { style: {} } },
    };
    const node = { widgets: [widget] };
    context.getNodeById = () => node;
    context.soundId = () => "1";
    context.fitHeight = () => {};
    context.setPreviewMuted(false);
    context.resetLatentPreviews();
    context.showPreviewClip("1", "/view?filename=preview.mp4");
    video.onloadedmetadata();
    assert.equal(video.muted, false);
    assert.equal(mute.title, "Mute");
});

test("Krea2 settings enable injection and pass the default filename choice", async () => {
    const { app, extension } = setup();
    assert.equal(extension.settings.find(setting => setting.id === "FBnodes.InjectKrea2File").type, "hidden");
    assert.equal(extension.settings.find(setting => setting.id === "FBnodes.LatentPreview").type, "boolean");
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_inject_krea2, true);
    assert.equal(workflow.extra.FB_inject_krea2_file, "");
    assert.equal(workflow.extra.FB_inject_moss, true);
    assert.equal(workflow.extra.FB_inject_moss_file, "");
    assert.equal(workflow.extra.FB_preview_fps, 8);
    assert.equal(workflow.extra.FB_preview_audio_vae, "");
    assert.equal(workflow.extra.FB_preview_ltx_audio_vae, "");
    assert.equal(workflow.extra.FB_preview_video, true);
    assert.equal(workflow.extra.FB_preview_audio, true);
    assert.equal(workflow.extra.FB_review_use_preview, false);
    assert.equal(workflow.extra.FB_review_needs_clip, false);
    for (const id of [
        "FBnodes.LatentPreviewSeconds",
        "FBnodes.PreviewMaxRes",
        "FBnodes.PreviewFps",
        "FBnodes.PreviewAudioVae",
        "FBnodes.PreviewLtxAudioVae",
        "FBnodes.PreviewVideo",
        "FBnodes.PreviewAudio",
        "FBnodes.InjectMinimax",
        "FBnodes.InjectMinimaxFile",
        "FBnodes.InjectLtx",
        "FBnodes.InjectLtxFile",
        "FBnodes.InjectKrea2",
        "FBnodes.InjectKrea2File",
        "FBnodes.InjectMoss",
        "FBnodes.InjectMossFile",
    ]) {
        assert.equal(extension.settings.find((setting) => setting.id === id).type, "hidden");
    }
});

test("MOSS Image custom filename and disabled toggle survive prompt serialization", async () => {
    const { app, extension } = setup({
        "FBnodes.InjectMoss": false,
        "FBnodes.InjectMossFile": "custom/taef2_decoder.pth",
    });
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_inject_moss, false);
    assert.equal(workflow.extra.FB_inject_moss_file, "custom/taef2_decoder.pth");
});

test("Krea2 custom filename and disabled toggle survive prompt serialization", async () => {
    const { app, extension } = setup({
        "FBnodes.InjectKrea2": false,
        "FBnodes.InjectKrea2File": "custom/alternate.safetensors",
    });
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_inject_krea2, false);
    assert.equal(workflow.extra.FB_inject_krea2_file, "custom/alternate.safetensors");
});

test("preview menu values are sent with the prompt", async () => {
    const { app, extension } = setup({
        "FBnodes.PreviewFps": 4,
        "FBnodes.PreviewAudioVae": "h3_audio.safetensors",
        "FBnodes.PreviewLtxAudioVae": "ltx_audio.safetensors",
        "FBnodes.PreviewVideo": false,
        "FBnodes.PreviewAudio": true,
    });
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_preview_fps, 4);
    assert.equal(workflow.extra.FB_preview_audio_vae, "h3_audio.safetensors");
    assert.equal(workflow.extra.FB_preview_ltx_audio_vae, "ltx_audio.safetensors");
    assert.equal(workflow.extra.FB_preview_video, false);
    assert.equal(workflow.extra.FB_preview_audio, true);
    assert.equal(workflow.extra.FB_review_use_preview, false);
});

test("a Video Review node playing the preview asks the sampler to write the clip", async () => {
    const { app, extension } = setup();
    await extension.setup();
    app.graph = {
        nodes: [
            {
                comfyClass: "LTXReview",
                widgets: [{ name: "use_preview", value: false }],
                subgraph: {
                    nodes: [
                        { type: "LTXReview", widgets: [{ name: "use_preview", value: true }] },
                    ],
                },
            },
        ],
    };
    let { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_review_use_preview, true);
    assert.equal(workflow.extra.FB_review_needs_clip, true);

    app.graph.nodes[0].subgraph.nodes[0].widgets[0].value = false;
    ({ workflow } = await app.graphToPrompt());
    assert.equal(workflow.extra.FB_review_use_preview, false);
    assert.equal(workflow.extra.FB_review_needs_clip, false);
});

test("Video Review switched off does not ask the sampler for a clip", async () => {
    const { app, extension } = setup();
    await extension.setup();
    app.graph = { nodes: [{ type: "LTXReview", widgets: [{ name: "enable", value: false }, { name: "use_preview", value: true }] }] };
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_review_use_preview, false);
    assert.equal(workflow.extra.FB_review_needs_clip, false);
});

test("latent preview off keeps Video Review from asking for a clip", async () => {
    const { app, extension } = setup({ "FBnodes.LatentPreview": false });
    await extension.setup();
    app.graph = { nodes: [{ type: "LTXReview", widgets: [{ name: "use_preview", value: true }] }] };
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_review_use_preview, false);
    assert.equal(workflow.extra.FB_review_needs_clip, false);
});

test("VHS preview ownership still suppresses FBnodes settings", async () => {
    const { app, extension } = setup({}, true);
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_inject_krea2, undefined);
    assert.equal(workflow.extra.PM_latentpreview, undefined);
});