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

test("user pause and mute persist across samplers and runs until explicitly resumed", () => {
    const { context } = setup();
    const posts = [];
    context.api = { fetchApi(url, options) {
        posts.push(JSON.parse(options.body));
        return Promise.resolve();
    } };
    context.noteSampling("1:2");
    context.setPlaybackPaused(true, true);
    assert.equal(posts.at(-1).paused, true);
    context.setPreviewMuted(false);
    assert.equal(posts.at(-1).muted, false);
    context.noteSampling("3:4");
    assert.equal(posts.at(-1).paused, true);
    assert.equal(vm.runInContext("playbackPaused", context), true);
    context.setPlaybackPaused(true);
    context.noteSampling("5");
    assert.equal(posts.at(-1).paused, true);
    assert.equal(vm.runInContext("playbackPaused", context), true);
    context.resetLatentPreviews();
    assert.equal(posts.at(-1).paused, true);
    assert.equal(vm.runInContext("playbackPaused", context), true);
    assert.equal(posts.at(-1).muted, false);
    context.setPlaybackPaused(false, true);
    assert.equal(posts.at(-1).paused, false);
    assert.equal(vm.runInContext("playbackPaused", context), false);
});

test("automatic handoff pauses do not block the backend or persist into the next sampler or run", () => {
    const { context } = setup();
    const posts = [];
    context.api = { fetchApi(url, options) {
        posts.push(JSON.parse(options.body));
        return Promise.resolve();
    } };
    context.noteSampling("1:2");
    context.setPlaybackPaused(true);
    assert.equal(vm.runInContext("playbackPaused", context), true);
    assert.equal(posts.at(-1).paused, false);
    context.noteSampling("3:4");
    assert.equal(vm.runInContext("playbackPaused", context), false);
    context.setPlaybackPaused(true);
    context.resetLatentPreviews();
    assert.equal(vm.runInContext("playbackPaused", context), false);
    assert.equal(posts.at(-1).paused, false);
    vm.runInContext("samplingId = null", context);
    context.setPlaybackPaused(true);
    context.noteSampling("5");
    assert.equal(vm.runInContext("playbackPaused", context), false);
});

test("only confirmed video and audio samplers create clickable placeholders", async () => {
    for (const video of [true, false]) {
        const { extension, context } = setup({ "FBnodes.PreviewVideo": video });
        const listeners = new Map();
        const posts = [];
        const element = () => {
            const classes = new Set();
            return {
                style: {}, dataset: {}, handlers: new Map(),
                classList: {
                    add(...names) { names.forEach(name => classes.add(name)); },
                    remove(...names) { names.forEach(name => classes.delete(name)); },
                    contains(name) { return classes.has(name); },
                    toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
                },
                addEventListener(name, callback) { this.handlers.set(name, callback); },
                append(...children) { children.forEach(child => { child.parentElement = this; }); },
                setAttribute() {}, removeAttribute() {}, pause() {}, load() {},
                getContext() { return { fillRect() {}, drawImage() {} }; },
            };
        };
        const nodes = new Map(["1", "1:2", "3", "4"].map(id => [id, {
            id, size: [320, 240], widgets: [], outputs: [{ type: "LATENT" }],
            inputs: [{ type: id === "3" ? "LATENT" : "MODEL" }],
            computeSize() { return [320, 180]; },
            addDOMWidget(name) {
                const widget = { name };
                this.widgets.push(widget);
                return widget;
            },
        }]));
        nodes.get("1:2").inputs.push({ type: "LATENT" });
        nodes.get("1:2").getInputNode = index => index === 1 ? {
            widgets: [{ name: "width", value: 720 }, { name: "height", value: 1280 }],
        } : null;
        context.document = { createElement: element };
        context.ensurePreviewStyles = () => {};
        context.fitHeight = () => {};
        context.getNodeById = id => nodes.get(String(id));
        context.api = {
            addEventListener(name, callback) { listeners.set(name, callback); },
            fetchApi(url, options) { posts.push(JSON.parse(options.body)); return Promise.resolve(); },
        };
        context.window = { addEventListener() {} };
        await extension.init();
        assert.equal(posts.at(-1).client_ready, true);
        listeners.get("execution_start")();
        listeners.get("executing")({ detail: null });
        assert.equal(posts.at(-1).client_ready, false);
        context.setPlaybackPaused(true, true);
        listeners.get("executing")({ detail: "1:2" });
        assert.equal(nodes.get("1").widgets.length, 0);
        assert.equal(nodes.get("1:2").widgets.length, 0);
        listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", picture: true, placeholder: true } });
        for (const id of ["1", "1:2"]) {
            const widget = nodes.get(id).widgets[0];
            assert.ok(widget);
            assert.ok(widget.computeSize(320)[1] > 0);
            assert.equal(widget.serialize, false);
            assert.equal(widget._fb.wrap.classList.contains("paused"), true);
            assert.equal(widget._fb.wrap.classList.contains("audio-only"), !video);
            if (video) {
                assert.equal(widget._fb.canvas.width, 320);
                assert.equal(widget._fb.canvas.height, 320);
                assert.equal(widget.aspectRatio, 1);
                assert.equal(widget._fb.canvas.style.display, "block");
            }
            if (!video) assert.equal(widget.aspectRatio, 1);
        }
        nodes.get("1").widgets[0]._fb.wrap.handlers.get("click")({
            target: { closest() { return null; } }, stopPropagation() {},
        });
        assert.equal(posts.at(-1).paused, false);
        assert.equal(nodes.get("1").widgets[0]._fb.wrap.classList.contains("paused"), false);
        // Sound is on by default, so an audio preview waits for its clip too.
        assert.equal(nodes.get("1").widgets[0]._fb.wrap.classList.contains("waiting"), true);
        listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", picture: true, placeholder: true, aspect_ratio: 4 / 3 } });
        for (const id of ["1", "1:2"]) {
            assert.equal(nodes.get(id).widgets[0].aspectRatio, 4 / 3);
            if (video) assert.equal(nodes.get(id).widgets[0]._fb.canvas.height, 240);
        }
        if (video) {
            const box = nodes.get("1:2").widgets[0]._fb;
            box.pictureReady = true;
            context.setPlaybackPaused(true, true);
            listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", picture: true, placeholder: true, aspect_ratio: 2 } });
            assert.equal(box.canvas.height, 240);
            listeners.get("execution_start")();
            assert.equal(box.pictureReady, false);
            assert.equal(box.canvas.width, 0);
            assert.equal(box.wrap.style.display, "none");
            listeners.get("executing")({ detail: "1:2" });
            listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", picture: true, placeholder: true, aspect_ratio: 0.5 } });
            assert.equal(box.canvas.width, 320);
            assert.equal(box.canvas.height, 640);
            assert.equal(box.wrap.style.display, "");
            assert.equal(box.wrap.classList.contains("paused"), true);
        }
        for (const id of ["1", "1:2"]) {
            const box = nodes.get(id).widgets[0]._fb;
            box.wrap.classList.add("sound");
            box.pictureReady = video;
            box.audioReady = true;
            box.video.dataset.src = "/playing.mp4";
        }
        listeners.get(video ? "execution_success" : "executing")({ detail: null });
        listeners.get("executing")({ detail: null });
        const totalPosts = posts.length;
        listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", url: "/late.mp4" } });
        for (const id of ["1", "1:2"]) {
            const box = nodes.get(id).widgets[0]._fb;
            assert.equal(box.wrap.inert, true);
            for (const name of ["paused", "sound", "audio-only", "waiting", "waiting-audio"]) {
                assert.equal(box.wrap.classList.contains(name), false);
            }
            assert.equal(box.video.dataset.src, "");
            assert.equal(box.video.muted, true);
            assert.equal(box.audioReady, false);
            if (video) assert.equal(box.pictureReady, true);
            else assert.equal(box.wrap.style.display, "none");
            const event = { target: { closest() { return null; } }, stopPropagation() {}, preventDefault() {} };
            box.wrap.handlers.get("click")(event);
            box.mute.handlers.get("click")(event);
        }
        assert.equal(posts.length, totalPosts);
        assert.equal(vm.runInContext("playbackPaused", context), true);
        listeners.get("execution_start")();
        assert.equal(nodes.get("1").widgets[0]._fb.wrap.inert, false);
        context.setPlaybackPaused(false, true);
        listeners.get("executing")({ detail: "1:2" });
        listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", url: "/next.mp4", picture: video } });
        for (const id of ["1", "1:2"]) {
            const box = nodes.get(id).widgets[0]._fb;
            box.video.onloadedmetadata();
            assert.equal(box.video.muted, id !== "1");
            assert.equal(box.wrap.inert, false);
        }
        // Batch review can reuse this exact sampler ID for the next take.
        const request = { detail: { request_id: "batch", batch_label: "Pass 1" } };
        listeners.get("fbnodes.ltx_review.request")(request);
        for (const id of ["1", "1:2"]) {
            const box = nodes.get(id).widgets[0]._fb;
            assert.equal(box.video.dataset.src, "");
            assert.equal(box.video.onloadedmetadata, null);
            assert.equal(box.video.muted, true);
            assert.equal(box.audioReady, false);
        }
        listeners.get("fbnodes.ltx_review.review_done")(request);
        listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", url: "/retry.mp4", picture: video } });
        const retry = nodes.get("1").widgets[0]._fb.video;
        retry.onloadedmetadata();
        assert.equal(retry.dataset.src, "/retry.mp4");
        assert.equal(retry.muted, false);
        listeners.get("executing")({ detail: "3" });
        assert.equal(nodes.get("3").widgets.length, 0);
        listeners.get("PM_latentpreview_clip")({ detail: { id: "3", picture: true, placeholder: true } });
        assert.equal(nodes.get("3").widgets.length, 1);
        const previousVideoBox = nodes.get("3").widgets[0]._fb;
        listeners.get("executing")({ detail: "3" });
        assert.equal(previousVideoBox.wrap.style.display, "none");
        listeners.get("PM_latentpreview")({ detail: { id: "3", video: false, length: 1 } });
        assert.equal(previousVideoBox.wrap.style.display, "none");
        const replacedFrames = vm.runInContext('previewImagesDict["3"]', context);
        replacedFrames[0] = { width: 640, height: 480 };
        context.refreshStillPreview("3", replacedFrames, 0);
        assert.equal(previousVideoBox.wrap.style.display, "");
        assert.equal(previousVideoBox.wrap.classList.contains("paused"), false);
        context.setPlaybackPaused(true, true);
        listeners.get("executing")({ detail: "4" });
        listeners.get("PM_latentpreview")({ detail: { id: "4", video: false, length: 1 } });
        assert.equal(nodes.get("4").widgets.length, 0);
        const frames = vm.runInContext('previewImagesDict["4"]', context);
        frames[0] = { width: 640, height: 480 };
        context.refreshStillPreview("4", frames, 0);
        const imageBox = nodes.get("4").widgets[0]._fb;
        assert.equal(imageBox.wrap.classList.contains("still"), true);
        assert.equal(imageBox.wrap.classList.contains("paused"), false);
        imageBox.wrap.handlers.get("click")({ target: { closest() { return null; } } });
        assert.equal(vm.runInContext("userPaused", context), true);
        context.resetLatentPreviews();
        assert.equal(imageBox.wrap.classList.contains("still"), true);
        assert.equal(imageBox.wrap.classList.contains("paused"), false);
    }
});

test("resume and unmute wait only for missing previews and keep pause distinct", () => {
    for (const kind of ["video", "audio"]) {
        for (const cached of [false, true]) {
            const { context } = setup({ "FBnodes.PreviewVideo": kind === "video" });
            vm.runInContext("executionActive = true", context);
            const classes = new Set(kind === "audio" ? ["audio-only"] : []);
            const box = {
                pictureReady: kind === "video" && cached,
                audioReady: kind === "audio" && cached,
                wrap: { classList: {
                    contains(name) { return classes.has(name); },
                    remove(...names) { names.forEach(name => classes.delete(name)); },
                    toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
                } },
                video: { style: { display: "none" }, pause() {} },
                mute: { dataset: {}, classList: { remove() {} } },
            };
            context.api = { fetchApi() { return Promise.resolve(); } };
            context.previewBox = () => box;
            vm.runInContext('latentPreviewNodes.add("1")', context);
            context.setPlaybackPaused(true, true);
            context.setPreviewMuted(false);
            assert.equal(classes.has("waiting"), false);
            assert.equal(classes.has("paused"), true);
            context.setPlaybackPaused(false, true);
            assert.equal(classes.has("paused"), false);
            // During a run, resumed video waits for a fresh frame even with one cached.
            const waits = kind === "video" || !cached;
            assert.equal(classes.has("waiting"), waits);
            assert.equal(box.waitingFor, waits ? kind : null);
            context.setPlaybackPaused(true, true);
            assert.equal(classes.has("waiting"), false);
            assert.equal(classes.has("paused"), true);
            context.setPlaybackPaused(false, true);
            context.markPreviewReady("1", kind, Number.MAX_SAFE_INTEGER);
            assert.equal(classes.has("waiting"), false);
            assert.equal(box.waitingFor, null);
            // No refresh can be requested after the run.
            vm.runInContext("executionActive = false", context);
            context.setPlaybackPaused(true, true);
            context.setPlaybackPaused(false, true);
            assert.equal(classes.has("waiting"), false);
            vm.runInContext("executionActive = true", context);
            context.setPreviewMuted(true);
            box.audioReady = false;
            context.setPreviewMuted(false);
            assert.equal(classes.has("waiting"), true);
            assert.equal(box.waitingFor, "audio");
            assert.equal(classes.has("waiting-audio"), kind === "video");
            context.markPreviewReady("1", "audio");
            assert.equal(classes.has("waiting"), false);
            assert.equal(classes.has("waiting-audio"), false);
            context.setPreviewMuted(true);
            context.setPreviewMuted(false);
            assert.equal(classes.has("waiting"), false);
            box.audioReady = false;
            context.setPreviewMuted(true);
            context.setPreviewMuted(false);
            context.setPreviewMuted(true);
            assert.equal(classes.has("waiting"), false);
            assert.equal(classes.has("waiting-audio"), false);
        }
    }
});

test("a finished run with nothing previewed drops pause and never waits", () => {
    const { context } = setup();
    const classes = new Set();
    const box = {
        pictureReady: false, audioReady: false,
        wrap: { classList: {
            contains(name) { return classes.has(name); },
            remove(...names) { names.forEach(name => classes.delete(name)); },
            toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
        } },
        video: { style: { display: "none" }, pause() {} },
        mute: { dataset: {}, classList: { remove() {} } },
    };
    context.api = { fetchApi() { return Promise.resolve(); } };
    context.previewBox = () => box;
    vm.runInContext('latentPreviewNodes.add("1"); executionActive = true', context);
    context.setPlaybackPaused(true, true);
    assert.equal(classes.has("paused"), true);
    vm.runInContext("executionActive = false", context);
    context.setPlaybackPaused(true);
    assert.equal(classes.has("paused"), false);
    context.setPlaybackPaused(false, true);
    assert.equal(classes.has("waiting"), false);
    assert.equal(box.waitingFor, null);
    // A finished frame stays clear of overlays.
    box.pictureReady = true;
    context.setPlaybackPaused(true, true);
    assert.equal(classes.has("paused"), false);
});

test("video waiting clears on fresh displayed frames, not initialization or cached JPEG playback", () => {
    const { app, context } = setup();
    let tick;
    const classes = new Set(["waiting"]);
    const box = { waitingFor: "video", wrap: { style: {}, classList: {
        add(...names) { names.forEach(name => classes.add(name)); },
        contains(name) { return classes.has(name); },
        remove(...names) { names.forEach(name => classes.delete(name)); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    } }, video: { style: { display: "none" }, pause() {} }, mute: { dataset: {}, classList: { remove() {} } } };
    const rootGraph = {};
    const node = { graph: { rootGraph } };
    app.canvas = { graph: { rootGraph } };
    context.getNodeById = () => node;
    context.previewBox = () => box;
    context.setInterval = (callback) => { tick = callback; return 1; };
    let draws = 0;
    context.getLatentPreviewCtx = () => ({ drawImage() { draws++; } });
    context.api = { fetchApi() { return Promise.resolve(); } };
    const frames = new Array(1);
    context.beginLatentPreview("1", frames, 8);
    tick();
    assert.equal(classes.has("waiting"), true);
    frames[0] = { width: 64, height: 64 };
    tick();
    assert.equal(classes.has("waiting"), false);
    assert.equal(box.pictureReady, true);
    box.waitingFor = "audio";
    classes.add("waiting");
    tick();
    assert.equal(classes.has("waiting"), true);
    assert.equal(classes.has("waiting-audio"), true);
    context.markPreviewReady("1", "audio");
    assert.equal(classes.has("waiting"), false);
    assert.equal(classes.has("waiting-audio"), false);
    context.cachedFrame = frames[0];
    vm.runInContext("frameRevisions.set(cachedFrame, ++previewRevision); executionActive = true", context);
    context.setPlaybackPaused(true, true);
    context.setPlaybackPaused(false, true);
    assert.equal(classes.has("waiting"), true);
    const before = draws;
    tick();
    assert.ok(draws > before);
    assert.equal(classes.has("waiting"), true);
    frames[0] = { width: 64, height: 64 };
    context.freshFrame = frames[0];
    vm.runInContext("frameRevisions.set(freshFrame, ++previewRevision)", context);
    assert.equal(classes.has("waiting"), true);
    tick();
    assert.equal(classes.has("waiting"), false);
    assert.equal(box.waitingSince, null);
});

test("resuming cached video waits for a newly loaded clip during sampling, but not after completion", () => {
    const { context } = setup();
    const classes = new Set();
    const wrap = { style: {}, classList: {
        add(...names) { names.forEach(name => classes.add(name)); },
        remove(...names) { names.forEach(name => classes.delete(name)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    } };
    let plays = 0;
    const video = {
        style: {}, dataset: {}, currentTime: 0, videoWidth: 64, videoHeight: 64,
        setAttribute() {}, removeAttribute() {}, pause() {},
        play() { plays++; return Promise.resolve(); },
    };
    const widget = {
        name: "pmlatentpreview",
        _fb: { wrap, video, mute: { parentElement: wrap, dataset: {}, classList: { remove() {} } }, canvas: { style: {} } },
    };
    context.getNodeById = () => ({ widgets: [widget] });
    context.fitHeight = () => {};
    context.api = { fetchApi() { return Promise.resolve(); } };
    context.showPreviewClip("1", "/old.mp4");
    video.onloadedmetadata();
    video.onloadeddata();
    vm.runInContext("executionActive = true", context);
    vm.runInContext('executingId = "2"', context);
    context.setPlaybackPaused(true, true);
    context.setPlaybackPaused(false, true);
    assert.equal(classes.has("waiting"), false);
    vm.runInContext('executingId = "1"', context);
    context.setPlaybackPaused(true, true);
    const before = plays;
    context.setPlaybackPaused(false, true);
    assert.ok(plays > before);
    assert.equal(classes.has("waiting"), true);
    video.onloadeddata();
    assert.equal(classes.has("waiting"), true);
    context.setPreviewMuted(false);
    assert.equal(classes.has("waiting"), true);
    context.showPreviewClip("1", "/fresh.mp4");
    video.onloadedmetadata();
    assert.equal(classes.has("waiting"), true);
    video.onloadeddata();
    assert.equal(classes.has("waiting"), false);
    context.setPlaybackPaused(true, true);
    vm.runInContext("executionActive = false", context);
    context.setPlaybackPaused(false, true);
    assert.equal(classes.has("waiting"), false);
});

test("muted audio-only previews can expose the unmute control without an encoded clip", async () => {
    const { extension, context } = setup();
    const listeners = new Map();
    const shown = [];
    context.api = {
        fetchApi() { return Promise.resolve(); },
        addEventListener(name, callback) { listeners.set(name, callback); },
    };
    context.window = { addEventListener() {} };
    context.showAudioPlaceholder = (id) => shown.push(id);
    await extension.init();
    listeners.get("execution_start")();
    listeners.get("PM_latentpreview_clip")({ detail: { id: "1:2", picture: false } });
    assert.deepEqual(shown, ["1", "1:2"]);
});

test("muted video JPEGs keep the speaker and cached soundtrack available for unmute", () => {
    const { context } = setup({ "FBnodes.PreviewAudioVae": "audio.safetensors" });
    const classes = new Set(["sound"]);
    const video = {
        style: { display: "block" }, src: "cached.mp4", dataset: { src: "cached.mp4" },
        pause() {}, removeAttribute() { throw new Error("Cached soundtrack must not be discarded"); },
    };
    const canvas = { style: {}, width: 256, height: 256 };
    const wrap = { classList: {
        remove(...names) { names.forEach(name => classes.delete(name)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    } };
    const widget = { ctx: {}, _fb: { video, canvas, wrap } };
    context.getNodeById = () => ({});
    context.ensurePreviewBox = () => widget;
    context.placeMute = () => {};
    context.paintTransport = () => {};
    context.getLatentPreviewCtx("1", 256, 256);
    assert.equal(video.style.display, "none");
    assert.equal(video.src, "cached.mp4");
    assert.equal(classes.has("sound"), true);
});

test("resolution dropdown preserves existing sizes and posts Max as an uncapped zero", async () => {
    for (const current of [512, 768, 0]) {
        const posts = [];
        const values = { "FBnodes.PreviewMaxRes": current };
        const context = vm.createContext({
            app: { registerExtension() {}, ui: { settings: {
                getSettingValue(id) { return values[id]; },
                async setSettingValueAsync(id, value) { values[id] = value; },
            } } },
            api: { fetchApi(url, options) {
                posts.push(JSON.parse(options.body));
                return Promise.resolve();
            } },
            URL,
            el(tag, classes, text) { return {
                tag, text, children: [], handlers: {},
                append(...items) { this.children.push(...items); },
                addEventListener(name, callback) { this.handlers[name] = callback; },
            }; },
        });
        const source = fs.readFileSync(new URL("../js/latent_preview_menu.js", import.meta.url), "utf8")
            .replace(/^import .*;\r?\n/gm, "")
            .replaceAll("import.meta.url", "\"http://localhost/latent_preview_menu.js\"");
        vm.runInContext(source, context);
        const select = context.resolutionRow().children[1];
        assert.equal(select.value, String(current));
        assert.deepEqual(Array.from(select.children.slice(0, 4), option => option.text), ["Max", "1024", "512", "256"]);
        if (current === 768) assert.equal(select.children[4].text, "Custom (768)");
        for (const choice of ["256", "512", "1024", "0"]) {
            select.value = choice;
            select.handlers.change();
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(values["FBnodes.PreviewMaxRes"], Number(choice));
            assert.equal(posts.at(-1).max_res, Number(choice));
        }
    }
});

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
    listeners.get("execution_start")();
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
    vm.runInContext("userPaused = true; playbackPaused = true", context);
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
    let cycle;
    context.setInterval = (callback) => { cycle = callback; return 1; };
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
    vm.runInContext("userPaused = true; playbackPaused = true", context);
    context.refreshStillPreview("1", frames, 1);
    assert.equal(draws.length, 2);
    assert.equal(draws.at(-1).step, 1);
    context.getNodeById = () => ({ graph: { rootGraph: null } });
    context.app.canvas = { graph: { rootGraph: null } };
    cycle();
    assert.equal(draws.length, 3);
});

test("image carousels stop on handoff, completion, interruption, or error, independently of video pause", async () => {
    for (const ending of ["handoff", "completed", "execution_interrupted", "execution_error"]) {
        const { app, context, extension } = setup();
        const listeners = new Map();
        const timers = new Map();
        let nextTimer = 0;
        let draws = 0;
        const rootGraph = {};
        app.canvas = { graph: { rootGraph } };
        context.getNodeById = () => ({ graph: { rootGraph } });
        context.getLatentPreviewCtx = () => ({ drawImage() { draws++; } });
        context.setInterval = callback => { timers.set(++nextTimer, callback); return nextTimer; };
        context.clearInterval = id => timers.delete(id);
        context.api = {
            addEventListener(name, callback) { listeners.set(name, callback); },
            fetchApi() { return Promise.resolve(); },
        };
        context.window = { addEventListener() {} };
        await extension.init();
        listeners.get("execution_start")();
        listeners.get("executing")({ detail: "1" });
        listeners.get("PM_latentpreview")({ detail: { id: "1", video: false, length: 2 } });
        const frames = vm.runInContext('previewImagesDict["1"]', context);
        frames.fill({ width: 64, height: 64 });
        context.setPlaybackPaused(true, true);
        assert.equal(timers.size, 1, ending);
        timers.values().next().value();
        assert.equal(draws, 1, ending);
        if (ending === "handoff") listeners.get("executing")({ detail: "2" });
        else if (ending === "completed") listeners.get("executing")({ detail: null });
        else listeners.get(ending)();
        assert.equal(timers.size, 0, ending);
        assert.equal(draws, 1, ending);
    }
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
    vm.runInContext("previewMuted = true", context);
    const classes = new Set(["still", "sound", "audio-only"]);
    const wrap = { style: {}, classList: {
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
    widget._fb.waitingFor = "audio";
    classes.add("waiting");
    video.onloadedmetadata();
    assert.equal(classes.has("waiting"), true);
    video.onloadeddata();
    assert.equal(classes.has("waiting"), false);
    assert.equal(widget._fb.audioReady, true);
    assert.equal(widget._fb.pictureReady, true);
    assert.equal(classes.has("still"), false);
    assert.equal(classes.has("audio-only"), false);
    assert.equal(classes.has("sound"), true);
    assert.equal(video.style.display, "block");
    assert.equal(video.played, true);
    assert.equal(video.muted, true);
    assert.ok(mute.innerHTML.includes("<svg"));
    assert.equal(mute.title, "Unmute");
    const cachedSource = video.src;
    context.showAudioFrame = () => {};
    context.showAudioPlaceholder("1");
    assert.equal(video.src, cachedSource);
    assert.equal(widget._fb.audioReady, true);
});

test("Firefox autoplay denial keeps the clip moving and permits sound on the first page interaction", async () => {
    const { context } = setup();
    const plays = [];
    const video = {
        src: "step.mp4", dataset: { src: "step.mp4" }, style: { display: "block" },
        videoWidth: 160, videoHeight: 100,
        setAttribute() {}, removeAttribute() {}, pause() {},
        play() {
            plays.push(this.muted);
            if (plays.length === 1) return Promise.reject(new DOMException("Blocked", "NotAllowedError"));
            this.onplay();
            return Promise.resolve();
        },
    };
    const wrap = { style: {}, classList: {
        contains: name => name === "sound", add() {}, remove() {}, toggle() {},
    } };
    const mute = { parentElement: wrap, dataset: {}, classList: { remove() {} } };
    const widget = { name: "pmlatentpreview", _fb: { video, wrap, mute, canvas: { style: {} } } };
    context.getNodeById = () => ({ widgets: [widget] });
    vm.runInContext("executionActive = true", context);
    context.showPreviewClip("1", video.src);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(plays, [false, true]);
    assert.equal(video.muted, true);
    assert.equal(mute.dataset.muted, "1");
    assert.equal(vm.runInContext("previewMuted", context), false);
    context.retryPreviewSound({ isTrusted: false });
    assert.equal(video.muted, true);
    context.retryPreviewSound({ type: "click", isTrusted: true });
    assert.equal(video.muted, false);
    assert.equal(mute.dataset.muted, "0");
    assert.deepEqual(plays, [false, true, false]);
    context.setPreviewMuted(true);
    context.retryPreviewSound({ type: "keydown", isTrusted: true });
    assert.equal(video.muted, true);
});

test("a silent sampler gets the selected VAE again without a manual pause or unmute", async () => {
    const { context, extension } = setup({
        "FBnodes.PreviewAudioVae": "h3.safetensors",
        "FBnodes.PreviewLtxAudioVae": "ltx.safetensors",
    });
    const events = new Map();
    const posts = [];
    context.window = { addEventListener() {} };
    context.api = {
        addEventListener(name, handler) { events.set(name, handler); },
        async fetchApi(url, options) { posts.push(JSON.parse(options.body)); },
    };
    await extension.init();
    events.get("execution_start")();
    const report = (family, active_vae) => events.get("fbnodes_preview_audio_family")({ detail: { family, active_vae } });
    const before = posts.length;
    report("minimax", "h3.safetensors");
    report("ltx", "ltx.safetensors");
    assert.equal(posts.length, before);
    report("minimax", "");
    assert.equal(posts.length, before + 1);
    assert.equal(posts.at(-1).audio_vae, "h3.safetensors");
    assert.equal(posts.at(-1).paused, false);
    assert.equal(posts.at(-1).muted, false);
    function assertNoRetry() {
        const count = posts.length;
        report("ltx", "");
        assert.equal(posts.length, count);
    }
    context.setPlaybackPaused(true, true);
    assertNoRetry();
    context.setPlaybackPaused(false, true);
    context.setPreviewMuted(true);
    assertNoRetry();
    context.setPreviewMuted(false);
    events.get("execution_success")();
    assertNoRetry();
});

test("an aborted preview cannot mute a new clip or restart a retired player", async () => {
    const { context } = setup();
    context.soundId = () => "1";
    for (const next of ["new.mp4", ""]) {
        let reject;
        let plays = 0;
        const video = {
            dataset: { src: "old.mp4" },
            play() {
                plays++;
                return new Promise((_, fail) => { reject = fail; });
            },
            setAttribute() {}, removeAttribute() {},
        };
        context.playPreview(video, "1");
        video.dataset.src = next;
        video.muted = !next;
        reject(new DOMException("Source replaced", "AbortError"));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(plays, 1);
        assert.equal(video.muted, !next);
    }
});

test("a new run keeps the mute switch where it was left", () => {
    const { context } = setup();
    const classes = new Set();
    const wrap = { style: {}, classList: {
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
    assert.equal(workflow.extra.FB_preview_images, true);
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
        "FBnodes.PreviewImages",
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

test("image and video settings serialize independently and post live changes", async () => {
    for (const [images, video] of [[true, false], [false, true]]) {
        const { app, extension, context } = setup({
            "FBnodes.PreviewImages": images,
            "FBnodes.PreviewVideo": video,
        });
        const posts = [];
        context.api = { fetchApi(url, options) {
            posts.push(JSON.parse(options.body));
            return Promise.resolve();
        } };
        await extension.setup();
        const { workflow } = await app.graphToPrompt();
        assert.equal(workflow.extra.FB_preview_images, images);
        assert.equal(workflow.extra.FB_preview_video, video);
        extension.settings.find(setting => setting.id === "FBnodes.PreviewImages").onChange();
        assert.equal(posts.at(-1).preview_images, images);
        assert.equal(posts.at(-1).preview_video, video);
    }
});

test("disabling image previews prevents still drawing while video stays enabled", () => {
    const { context } = setup({ "FBnodes.PreviewImages": false, "FBnodes.PreviewVideo": true });
    let draws = 0;
    context.getLatentPreviewCtx = () => ({ drawImage() { draws++; } });
    context.drawStillFrame("1", { width: 1024, height: 1024 }, 0);
    assert.equal(draws, 0);
});

test("preview menu has independent Images, Video and Audio toggles and image-only status", () => {
    const values = { "FBnodes.PreviewImages": true, "FBnodes.PreviewVideo": false, "FBnodes.PreviewAudio": false };
    const context = vm.createContext({
        app: { registerExtension() {}, ui: { settings: { getSettingValue(id) { return values[id]; } } } },
        URL,
        el(tag, classes, text) { return {
            className: classes, text, children: [],
            append(...items) { this.children.push(...items); },
            addEventListener() {},
        }; },
    });
    const source = fs.readFileSync(new URL("../js/latent_preview_menu.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "")
        .replaceAll("import.meta.url", "\"http://localhost/latent_preview_menu.js\"");
    vm.runInContext(source, context);
    const toggles = context.channelToggles().children;
    assert.deepEqual(Array.from(toggles, button => button.children[0].text), ["Images", "Video", "Audio"]);
    assert.deepEqual(Array.from(toggles, button => button.className), ["toggle on", "toggle", "toggle"]);
    const button = { dataset: {} };
    context.paintMenuButton(button);
    assert.equal(button.dataset.mode, "images");
    assert.equal(button.title, "Latent preview, images only");
});

test("menu warns at the top and badges disabled or Latent2RGB previews, respecting UI overrides", async () => {
    for (const method of ["none", "latent2rgb", "taesd", "auto"]) {
        let serverMethod = method;
        const values = { "Comfy.Execution.PreviewMethod": "default" };
        const panels = [];
        const errors = [];
        const settingEvents = new Map();
        const apiEvents = new Map();
        let extension;
        const button = { dataset: {} };
        const element = (tag, className, text) => ({
            tag, className, textContent: text, style: {}, children: [], offsetHeight: 2000, offsetWidth: 320,
            append(...children) { this.children.push(...children); },
            addEventListener() {}, setAttribute() {}, contains() { return false; }, querySelectorAll() { return []; },
        });
        const context = vm.createContext({
            app: { registerExtension(value) { extension = value; }, ui: { settings: {
                getSettingValue(id) { return values[id]; },
                addEventListener(name, callback) { settingEvents.set(name, callback); },
            } } },
            api: { addEventListener(name, fn) { apiEvents.set(name, fn); }, async fetchApi(url) { return { ok: true, async json() {
                return url.endsWith("/status") ? { preview_method: serverMethod } : { preview: [], audio: [] };
            } }; } },
            URL, T: { danger: "red", dangerInk: "pink", warn: "gold", warnInk: "#ffdca8", warnSoft: "#3a2a10" }, el: element, ensureKitCss() {},
            document: {
                body: { append(panel) { panels.push(panel); } },
                querySelectorAll() { return panels.flatMap(panel => panel.children.filter(child => child?.className === "preview-warning")); },
                addEventListener() {},
            },
            window: { innerHeight: 1200, innerWidth: 1200, addEventListener() {} },
            MutationObserver: class { observe() {} },
            setInterval() { return 1; },
            console: { warn(...args) { errors.push(args); } },
        });
        const source = fs.readFileSync(new URL("../js/latent_preview_menu.js", import.meta.url), "utf8")
            .replace(/^import .*;\r?\n/gm, "")
            .replaceAll("import.meta.url", "\"http://localhost/latent_preview_menu.js\"");
        vm.runInContext(source, context);
        context.previewButtons = () => [button];
        context.numberRow = context.resolutionRow = context.modelBlock = () => element("div", "");
        await context.openPanel({ getBoundingClientRect() { return { bottom: 10, left: 10 }; } });
        const warning = panels[0].children[1];
        assert.equal(panels[0].style.top, "8px");
        assert.equal(warning.className, "preview-warning");
        const expected = method === "none" || method === "latent2rgb";
        assert.equal(warning.hidden, !expected);
        assert.equal(button.innerHTML.includes(">!</span>"), expected);
        assert.equal(button.innerHTML.includes("opacity:.4"), method === "none");
        if (method === "none") assert.match(warning.textContent, /disabled.*TAESD.*Auto/);
        if (method === "latent2rgb") assert.match(warning.textContent, /Latent2RGB.*fast-VAE/);
        context.ensureButton = context.ensureStyles = () => {};
        extension.setup();
        await context.refreshPreviewStatus();
        values["Comfy.Execution.PreviewMethod"] = "taesd";
        settingEvents.get("Comfy.Execution.PreviewMethod.change")();
        assert.equal(warning.hidden, true);
        assert.equal(button.innerHTML.includes(">!</span>"), false);
        if (method === "none") {
            values["Comfy.Execution.PreviewMethod"] = "default";
            serverMethod = "invalid";
            await context.refreshPreviewStatus();
            assert.equal(errors.length, 1);
            assert.equal(warning.hidden, false);
            assert.match(warning.textContent, /Could not check/);
            assert.equal(button.innerHTML.includes(">!</span>"), true);
        }
        values["Comfy.Execution.PreviewMethod"] = "default";
        serverMethod = "auto";
        await context.refreshPreviewStatus();
        assert.equal(warning.hidden, true);
        assert.equal(button.innerHTML.includes(">!</span>"), false);

        if (method === "auto") {
            values["FBnodes.PreviewLtxAudioVae"] = "ltx.safetensors";
            const announce = family => apiEvents.get("fbnodes_preview_audio_family")({detail: {family}});
            announce("ltx");
            assert.equal(warning.hidden, true);
            announce("minimax");
            assert.match(button.title, /MiniMax audio VAE/);
            assert.match(button.innerHTML, /background:gold.*>!<\/span>/);
            assert.equal(warning.hidden, false);
            values["FBnodes.PreviewAudio"] = false;
            settingEvents.get("FBnodes.PreviewAudio.change")();
            assert.equal(warning.hidden, true);
            assert.match(button.innerHTML, /preview-eye/);
            assert.doesNotMatch(button.innerHTML, />!<\/span>/);
            values["FBnodes.PreviewAudio"] = true;
            settingEvents.get("FBnodes.PreviewAudio.change")();
            assert.equal(warning.hidden, false);
            values["FBnodes.PreviewAudioVae"] = "h3.safetensors";
            settingEvents.get("FBnodes.PreviewAudioVae.change")();
            assert.equal(warning.hidden, true);
            const report = detail => apiEvents.get("fbnodes_preview_audio_family")({ detail });
            const mt = "MiniMax/minimax_h3_audio_vae_mt_fp32.safetensors";
            report({ family: "minimax", active_vae: "h3.safetensors", workflow_vae: mt, unavailable: true });
            assert.match(button.innerHTML, /background:red.*>!<\/span>/);
            assert.match(button.title, /to match your workflow/);
            assert.match(warning.textContent, /minimax_h3_audio_vae_mt_fp32/);
            assert.equal(warning.style.color, "pink");
            values["FBnodes.PreviewAudio"] = false;
            settingEvents.get("FBnodes.PreviewAudio.change")();
            assert.equal(warning.hidden, true);
            assert.doesNotMatch(button.innerHTML, />!<\/span>/);
            values["FBnodes.PreviewAudio"] = true;
            values["FBnodes.PreviewAudioVae"] = mt;
            settingEvents.get("FBnodes.PreviewAudioVae.change")();
            assert.equal(warning.hidden, true);
            report({ family: "ltx", active_vae: "ltx.safetensors", unavailable: true });
            assert.match(button.title, /LTX audio VAE .* isn.t loaded/);
            assert.match(button.title, /Select the same audio VAE/);
            assert.match(button.innerHTML, /background:red/);
            report({ family: "ltx", active_vae: "ltx.safetensors" });
            assert.equal(warning.hidden, true);
            values["FBnodes.PreviewLtxAudioVae"] = "";
            settingEvents.get("FBnodes.PreviewLtxAudioVae.change")();
            assert.match(warning.textContent, /LTX audio VAE/);
            apiEvents.get("execution_start")();
            assert.equal(warning.hidden, true);
        }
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
test("Video Review holds detached preview players and rejects late sampler clips until review ends", async () => {
    const { context, extension } = setup();
    const events = new Map();
    context.api = {
        addEventListener(name, fn) { events.set(name, fn); },
        fetchApi() { return Promise.resolve(); },
    };
    context.window = { addEventListener() {} };
    await extension.init();
    const emit = (event, detail) => events.get(event)({ detail });
    emit("execution_start");
    const makePlayer = () => ({
        dataset: { src: "preview.mp4" }, setAttribute() {}, removeAttribute() {},
        load() { this.released = true; },
        play() { this.paused = false; return Promise.resolve(); },
        pause() { this.paused = true; },
    });
    const player = makePlayer();
    const clips = [];
    context.showPreviewClip = id => {
        clips.push(id);
        if (!id.includes(":")) context.playPreview(player, id);
    };
    const clip = id => emit("PM_latentpreview_clip", { id, url: "preview.mp4" });
    clip("1:2");
    assert.equal(player.paused, false);
    assert.equal(player.muted, false);
    // The node can no longer be found through the foreground workflow.
    context.getNodeById = () => null;
    player.dataset.holding = "1";
    emit("fbnodes.ltx_review.request", { request_id: "pending" });
    assert.equal(player.paused, true);
    assert.equal(player.muted, true);
    assert.equal(player.released, true);
    assert.equal(player.dataset.src, "");
    assert.equal(player.dataset.holding, "");
    emit("fbnodes.ltx_review.review_done", { request_id: "older" });
    clip("1:3");
    emit("PM_latentpreview", { id: "1:4", length: 1 });
    await Promise.resolve();
    assert.deepEqual(clips, ["1", "1:2"]);
    assert.equal(player.paused, true);
    assert.equal(player.muted, true);
    emit("fbnodes.ltx_review.review_done", { request_id: "pending" });
    assert.equal(player.paused, true, "closing the review must not replay the old clip");
    clip("5");
    assert.equal(player.paused, false);
    assert.equal(player.muted, false);
    emit("fbnodes.ltx_review.request", { request_id: "interrupted" });
    emit("execution_interrupted");
    emit("execution_start");
    clip("6");
    assert.equal(player.paused, false);
    assert.equal(player.muted, false);
});
