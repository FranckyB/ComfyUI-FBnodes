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

test("Krea2 settings enable injection and pass the default filename choice", async () => {
    const { app, extension } = setup();
    assert.equal(extension.settings.find(setting => setting.id === "FBnodes.InjectKrea2File").type, "hidden");
    assert.equal(extension.settings.find(setting => setting.id === "FBnodes.LatentPreview").type, "boolean");
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_inject_krea2, true);
    assert.equal(workflow.extra.FB_inject_krea2_file, "");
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
    ]) {
        assert.equal(extension.settings.find((setting) => setting.id === id).type, "hidden");
    }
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