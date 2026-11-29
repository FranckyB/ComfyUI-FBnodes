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
    const context = vm.createContext({ app, TextDecoder, console: { log() {} } });
    const source = fs.readFileSync(new URL("../js/latent_preview.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source, context);
    return { app, extension };
}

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
    assert.equal(workflow.extra.FB_review_use_preview, false);
    assert.equal(workflow.extra.FB_review_needs_clip, false);
    for (const id of [
        "FBnodes.LatentPreviewSeconds",
        "FBnodes.PreviewMaxRes",
        "FBnodes.PreviewFps",
        "FBnodes.PreviewAudioVae",
        "FBnodes.PreviewLtxAudioVae",
        "FBnodes.ReviewUsePreview",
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
        "FBnodes.ReviewUsePreview": true,
    });
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_preview_fps, 4);
    assert.equal(workflow.extra.FB_preview_audio_vae, "h3_audio.safetensors");
    assert.equal(workflow.extra.FB_preview_ltx_audio_vae, "ltx_audio.safetensors");
    assert.equal(workflow.extra.FB_review_use_preview, true);
});

test("an open Video Review VAE asks the sampler to write the preview clip", async () => {
    const { app, extension } = setup();
    await extension.setup();
    app.graph = {
        nodes: [
            {
                comfyClass: "LTXReview",
                inputs: [
                    { name: "video_vae", link: 1 },
                    { name: "audio_vae", link: 2 },
                ],
                subgraph: {
                    nodes: [
                        { type: "LTXReview", inputs: [{ name: "video_vae", link: null }, { name: "audio_vae", link: 3 }] },
                    ],
                },
            },
        ],
    };
    let { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_review_needs_clip, true);

    app.graph.nodes[0].subgraph.nodes[0].inputs[0].link = 8;
    ({ workflow } = await app.graphToPrompt());
    assert.equal(workflow.extra.FB_review_needs_clip, false);
});

test("VHS preview ownership still suppresses FBnodes settings", async () => {
    const { app, extension } = setup({}, true);
    await extension.setup();
    const { workflow } = await app.graphToPrompt();
    assert.equal(workflow.extra.FB_inject_krea2, undefined);
    assert.equal(workflow.extra.PM_latentpreview, undefined);
});