import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

/**
 * Latent Preview Extension for FBnodes
 * Provides animated previews during video model sampling.
 * Compatible with VideoHelperSuite - will defer to VHS if installed.
 */

// Track nodes that have latent preview widgets
let latentPreviewNodes = new Set();

// Store preview images per node
let previewImagesDict = {};

// Animation intervals for each node
let animateIntervals = {};

// Play/pause is one switch for video and audio previews. Video Review pauses it
// while its own player is up. User pauses persist until explicitly resumed. Sound starts on
// when the page loads, then stays where it was left, on the preview in front of you.
let playbackPaused = false;
let reviewRequest = null;
// The active graph can change while a clip is playing. Keep the actual media
// elements for this run so a handoff can also silence a detached widget.
const previewPlayers = new Set();

function silencePreviewPlayers() {
    for (const player of previewPlayers) {
        player.muted = true;
        player.pause();
    }
}
let userPaused = false;
let previewMuted = false;
// Which preview node is allowed to make sound. The outermost one until a mute button is clicked.
let audibleId = null;
// Frame the canvas loop was on, so a new step continues instead of jumping to 0.
const playIndex = {};
// The node currently being sampled. Leaving it, or the run ending, pauses playback.
// A different sampler resumes automatic pauses, but never a user pause.
let samplingId = null;
let executionActive = false;
let executingId = null;
let previewRevision = 0;
const frameRevisions = new WeakMap();
// Still models (Krea 2 and other image latents). The current step's batch
// keeps cycling until the next step replaces it. Not the video frame rate.
const stillPreviews = new Set();
const STILL_FRAME_MS = 250;

function sameSampler(a, b) {
    const left = String(a);
    const right = String(b);
    return left === right || left.startsWith(right + ":") || right.startsWith(left + ":");
}

function noteSampling(id) {
    const next = String(id);
    if (!samplingId || !sameSampler(samplingId, next)) setPlaybackPaused(false);
    samplingId = next;
}

const PAUSE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="5" height="18" rx="1.2" fill="#fff"/><rect x="14" y="3" width="5" height="18" rx="1.2" fill="#fff"/></svg>`;
const REFRESH_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><g><path d="M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/></g></svg>`;
const MUTED_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 9h3.2L11 5.4v13.2L7.2 15H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
const SOUND_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 9h3.2L11 5.4v13.2L7.2 15H4z"/><path d="M15 9.2a3.4 3.4 0 0 1 0 5.6M17.4 7a6.2 6.2 0 0 1 0 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
// Avoid log spam if lookup throws in a hot path.
let nodeLookupWarned = false;

// Text decoder for binary messages
const textDecoder = new TextDecoder();

/**
 * Get a node by ID, handling subgraphs
 */
function findNodeInGraphRecursive(graph, id, visited = new Set()) {
    if (!graph?.getNodeById) return null;
    if (visited.has(graph)) return null;
    visited.add(graph);

    const idCandidates = [id];
    const numericId = Number(id);
    if (!Number.isNaN(numericId)) {
        idCandidates.push(numericId);
    }

    for (const candidate of idCandidates) {
        const direct = graph.getNodeById(candidate);
        if (direct) return direct;
    }

    const subgraphs = graph.subgraphs;
    if (subgraphs) {
        const iterable =
            typeof subgraphs.values === "function"
                ? subgraphs.values()
                : Array.isArray(subgraphs)
                    ? subgraphs
                    : Object.values(subgraphs);

        for (const subgraph of iterable) {
            const found = findNodeInGraphRecursive(subgraph, id, visited);
            if (found) return found;
        }
    }

    return null;
}

function resolveCompositeNodeId(rootGraph, compositeId) {
    if (!rootGraph?.getNodeById || !String(compositeId).includes(':')) return null;

    const parts = String(compositeId).split(':').filter(Boolean);
    if (parts.length === 0) return null;

    let currentGraph = rootGraph;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const node = currentGraph.getNodeById(part) || currentGraph.getNodeById(Number(part));
        if (!node) return null;
        if (i === parts.length - 1) {
            return node;
        }
        currentGraph = node.subgraph || node.subGraph;
        if (!currentGraph) return null;
    }

    return null;
}

function getNodeById(id) {
    try {
    const rawCandidates = [
        app.canvas?.graph,
        app.canvas?.graph?.rootGraph,
        app.graph,
        app.graph?.rootGraph,
    ].filter(Boolean);

    const graphCandidates = [];
    const seenGraphs = new Set();
    for (const graph of rawCandidates) {
        if (!seenGraphs.has(graph)) {
            seenGraphs.add(graph);
            graphCandidates.push(graph);
        }
    }

    for (const graph of graphCandidates) {
        const node = findNodeInGraphRecursive(graph, id, new Set());
        if (node) return node;
    }

    // Some nested workflows report ids like parent:child:node. Resolve by path first.
    for (const graph of graphCandidates) {
        const node = resolveCompositeNodeId(graph, id);
        if (node) return node;
    }

    // Final fallback for composite IDs: search by terminal node id across all nested graphs.
    const idParts = String(id).split(':').filter(Boolean);
    if (idParts.length > 1) {
        const leafId = idParts[idParts.length - 1];
        for (const graph of graphCandidates) {
            const node = findNodeInGraphRecursive(graph, leafId, new Set());
            if (node) return node;
        }
    }

    } catch (err) {
        if (!nodeLookupWarned) {
            nodeLookupWarned = true;
            console.warn("[FBnodes] Latent preview node lookup fallback:", err);
        }
    }

    // Safety fallback matching prior behavior.
    let node = app.graph?.getNodeById?.(id);
    if (!node) {
        const n = Number(id);
        if (!Number.isNaN(n)) {
            node = app.graph?.getNodeById?.(n);
        }
    }
    if (node) return node;

    const subgraphs = app.graph?.subgraphs;
    if (subgraphs) {
        const iterable =
            typeof subgraphs.values === "function"
                ? subgraphs.values()
                : Array.isArray(subgraphs)
                    ? subgraphs
                    : Object.values(subgraphs);
        for (const subgraph of iterable) {
            node = subgraph?.getNodeById?.(id);
            if (!node) {
                const n = Number(id);
                if (!Number.isNaN(n)) {
                    node = subgraph?.getNodeById?.(n);
                }
            }
            if (node) return node;
        }
    }

    return null;
}

function fitHeight(node) {
    const next = node.computeSize()[1];
    if (next > node.size[1] + 1) node.setSize([node.size[0], next]);
    node.graph?.setDirtyCanvas(true, true);
}

// Audio-only has no picture to measure. Keep the frame the node already has,
// or open a portrait one, so the speaker has a box to sit in.
// The live picture is the video element. Parking its current frame on the
// canvas keeps that shape on screen while the next clip has nothing to show.
function parkFrame(widget) {
    const canvas = widget._fb.canvas;
    const video = widget._fb.video;
    const ctx = canvas.getContext("2d");
    widget.ctx = ctx;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw > 0 && vh > 0 && video.style.display !== "none") {
        widget.aspectRatio = vw / vh;
        canvas.width = vw;
        canvas.height = vh;
        try {
            ctx.drawImage(video, 0, 0, vw, vh);
            widget._fb.pictureReady = true;
        } catch (err) {
            widget._fb.pictureReady = false;
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, vw, vh);
        }
        return;
    }
    const ratio = widget.aspectRatio;
    if (!(ratio > 0)) return;
    if (canvas.width > 1 && canvas.height > 1 && Math.abs(canvas.width / canvas.height - ratio) < 0.02) return;
    const w = 512;
    const h = Math.max(1, Math.round(w / ratio));
    canvas.width = w;
    canvas.height = h;
    widget._fb.pictureReady = false;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
}

function showAudioFrame(node, widget) {
    if (!(widget.aspectRatio > 0)) {
        const own = widget.computeSize;
        widget.computeSize = (width) => [width, -4];
        let base = node.size[1];
        try {
            base = node.computeSize()[1];
        } finally {
            widget.computeSize = own;
        }
        const spare = node.size[1] - base;
        const inner = Math.max(1, node.size[0] - 20);
        widget.aspectRatio = spare > 48 ? inner / spare : 2 / 3;
    }
    fitHeight(node);
}

function previewChannels() {
    const get = (id) => app.ui?.settings?.getSettingValue?.(id);
    return {
        images: get("FBnodes.PreviewImages") !== false,
        video: get("FBnodes.PreviewVideo") !== false,
        audio: get("FBnodes.PreviewAudio") !== false,
    };
}

function postPreviewSettings(clientReady = false) {
    try {
        const get = (id) => app.ui.settings.getSettingValue(id);
        api.fetchApi("/fbnodes/latent-preview/settings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                enabled: get("FBnodes.LatentPreview"),
                seconds: get("FBnodes.LatentPreviewSeconds"),
                max_res: get("FBnodes.PreviewMaxRes"),
                fps: get("FBnodes.PreviewFps"),
                audio_vae: get("FBnodes.PreviewAudioVae") || "",
                ltx_audio_vae: get("FBnodes.PreviewLtxAudioVae") || "",
                preview_video: get("FBnodes.PreviewVideo") !== false,
                preview_images: get("FBnodes.PreviewImages") !== false,
                preview_audio: get("FBnodes.PreviewAudio") !== false,
                paused: userPaused,
                muted: previewMuted,
                client_ready: clientReady,
            }),
        }).catch((error) => console.warn("[FBnodes] Could not update latent preview settings:", error));
    } catch (err) {
        // The settings panel can fire before the API client is ready.
    }
}

function previewBox(id) {
    return getNodeById(id)?.widgets?.find((w) => w.name === "pmlatentpreview")?._fb;
}

function outerPreviewId() {
    let best = null;
    let bestDepth = Infinity;
    for (const id of latentPreviewNodes) {
        const depth = String(id).split(":").length;
        if (depth < bestDepth) {
            best = id;
            bestDepth = depth;
        }
    }
    return best;
}

function soundId() {
    // The node the user unmuted stays the one that plays, including on the next
    // run. Otherwise the preview on screen plays: this sampler, not an older
    // node that happens to sit higher in the list.
    const listed = (id) => {
        for (const candidate of latentPreviewNodes) {
            if (String(candidate) === String(id)) return candidate;
        }
        return null;
    };
    if (audibleId != null) {
        const picked = listed(audibleId);
        if (picked != null && (!samplingId || sameSampler(samplingId, picked))) return picked;
    }
    if (samplingId) {
        const root = String(samplingId).split(":")[0];
        return listed(root) ?? root;
    }
    return outerPreviewId();
}

function wantsSound(id) {
    return !previewMuted && String(id) === String(soundId());
}

// Unmuted playback is often rejected unless it starts from a click. Play
// however the switch is set, and if the browser blocks that, start quiet and
// open the sound once the picture is moving.
function playPreview(video, id) {
    if (playbackPaused) {
        video.pause();
        return;
    }
    previewPlayers.add(video);
    // Replacing or clearing a clip aborts pending play() calls. Their
    // callbacks must never change the sound on the next step or run.
    const source = video.dataset.src;
    const restoreSound = () => {
        if (video.dataset.src === source) applyVideoSound(video, playbackPaused || !wantsSound(id));
    };
    restoreSound();
    video.play?.()?.then(restoreSound, (error) => {
        if (error?.name !== "NotAllowedError" || video.dataset.src !== source || playbackPaused || !wantsSound(id)) return;
        applyVideoSound(video, true);
        video.play()?.then(restoreSound, restoreSound);
    });
}

function applyVideoSound(video, muted) {
    video.defaultMuted = muted;
    video.muted = muted;
    if (muted) {
        video.setAttribute("muted", "");
        return;
    }
    video.removeAttribute("muted");
    video.volume = 1;
}

function waitForPreview(kind, refreshVideo = false) {
    for (const id of latentPreviewNodes) {
        const box = previewBox(id);
        if (!box || box.wrap.classList.contains("still")) continue;
        if (kind === "audio" && box.waitingFor === "video" && box.waitingSince != null) continue;
        const updating = refreshVideo && (executingId == null || sameSampler(id, executingId));
        const ready = kind === "video" ? box.pictureReady : box.audioReady;
        // Once the run is over, nothing more is coming.
        box.waitingFor = kind && executionActive && (!ready || updating) ? kind : null;
        box.waitingSince = updating ? previewRevision : null;
    }
}

function markPreviewReady(id, kind, revision = null) {
    const box = previewBox(id);
    if (!box) return;
    if (kind === "video") box.pictureReady = true;
    else box.audioReady = true;
    if (kind === "video" && box.waitingFor === "audio" && !playbackPaused && !box.wrap.classList.contains("audio-only")) {
        box.wrap.classList.add("waiting-audio");
    }
    const fresh = box.waitingSince == null || (revision != null && revision > box.waitingSince);
    if (box.waitingFor === kind && fresh) {
        box.waitingFor = null;
        box.waitingSince = null;
        box.wrap.classList.remove("waiting", "waiting-audio");
    }
}

function paintTransport() {
    for (const id of latentPreviewNodes) {
        const box = previewBox(id);
        if (!box) continue;
        const audible = box.wrap.classList.contains("sound");
        if (box.wrap.classList.contains("still")) {
            box.wrap.classList.remove("paused", "waiting", "waiting-audio", "sound", "audio-only");
            continue;
        }
        // Freeze the final frame without covering it with the live pause indicator.
        box.wrap.classList.toggle("paused", executionActive && playbackPaused);
        box.wrap.classList.toggle("waiting", !playbackPaused && Boolean(box.waitingFor) && executionActive);
        box.wrap.classList.toggle("waiting-audio", !playbackPaused && box.waitingFor === "audio" && Boolean(box.pictureReady) && !box.wrap.classList.contains("audio-only"));
        const silenced = !audible || !wantsSound(id);
        if (audible) applyVideoSound(box.video, playbackPaused || silenced);
        const icon = silenced ? MUTED_ICON : SOUND_ICON;
        const label = silenced ? "Unmute" : "Mute";
        box.mute.dataset.muted = silenced ? "1" : "0";
        box.mute.title = label;
        box.mute.classList.remove("as-pause");
        box.mute.innerHTML = icon;
        if (box.ear) {
            box.ear.innerHTML = icon;
            box.ear.title = label;
        }
        if ((box.video.style.display !== "none" || !silenced) && box.video.src && box.video.dataset.holding !== "1") {
            playPreview(box.video, id);
        } else if (box.video.style.display === "none") {
            box.video.pause();
        }
    }
}

function setPlaybackPaused(paused, userInitiated = false) {
    if (userInitiated) userPaused = paused;
    playbackPaused = paused || userPaused || reviewRequest !== null;
    if (playbackPaused) silencePreviewPlayers();
    if (userInitiated) {
        const channels = previewChannels();
        const kind = playbackPaused ? null : channels.video ? "video" : channels.audio && !previewMuted ? "audio" : null;
        waitForPreview(kind, kind === "video" && executionActive);
    }
    paintTransport();
    postPreviewSettings();
}

function setPreviewMuted(muted) {
    previewMuted = muted;
    if (!muted && !playbackPaused && previewChannels().audio) waitForPreview("audio");
    if (muted) {
        for (const id of latentPreviewNodes) {
            const box = previewBox(id);
            if (box?.waitingFor === "audio") box.waitingFor = null;
        }
    }
    paintTransport();
    postPreviewSettings();
}

function placeMute(box, onIcon) {
    const parent = onIcon ? box.ear : box.wrap;
    if (box.mute.parentElement !== parent) parent.append(box.mute);
}

function ensurePreviewStyles() {
    if (document.getElementById("fbnodes-latent-preview-css")) return;
    const style = document.createElement("style");
    style.id = "fbnodes-latent-preview-css";
    style.textContent = `
.fb-latent-preview{position:relative;width:100%;line-height:0;pointer-events:auto;cursor:pointer;overflow:hidden}
.fb-latent-preview.still,.fb-latent-preview.audio-only{cursor:default}
.fb-latent-preview canvas,.fb-latent-preview video{width:100%;display:block;pointer-events:none;background:#000}
.fb-latent-pause,.fb-latent-refresh{position:absolute;inset:0;display:none;align-items:center;justify-content:center;pointer-events:none;background:transparent}
.fb-latent-preview.paused .fb-latent-pause{display:flex}
.fb-latent-preview.waiting .fb-latent-refresh{display:flex;z-index:4}
.fb-latent-preview.audio-only .fb-latent-pause{display:none}
.fb-latent-preview.audio-only.paused .fb-latent-pause{display:flex;z-index:4}
.fb-latent-preview.audio-only.paused .fb-latent-ear{pointer-events:none}
.fb-latent-preview.audio-only.paused .fb-latent-ear > svg{visibility:hidden}
.fb-latent-preview.still .fb-latent-pause{display:none}
.fb-latent-pause svg,.fb-latent-refresh svg{width:72px;height:72px;opacity:.55;filter:drop-shadow(0 2px 8px rgba(0,0,0,.45))}
.fb-latent-preview.waiting-audio .fb-latent-refresh{inset:auto;right:8px;bottom:8px;width:56px;height:56px}
.fb-latent-preview.waiting-audio .fb-latent-refresh svg{width:44px;height:44px}
.fb-latent-preview.waiting-audio .fb-latent-mute > svg{visibility:hidden}
.fb-latent-mute{position:absolute;right:8px;bottom:8px;z-index:2;width:56px;height:56px;padding:0;display:none;align-items:center;justify-content:center;border:none;border-radius:8px;background:transparent;color:#fff;cursor:pointer;pointer-events:auto;opacity:.2}
.fb-latent-preview.sound .fb-latent-mute{display:flex}
.fb-latent-preview.audio-only .fb-latent-mute{display:none}
.fb-latent-preview.still .fb-latent-mute,.fb-latent-preview.still .fb-latent-ear{display:none}
.fb-latent-preview:hover .fb-latent-mute,.fb-latent-mute:focus-visible{opacity:1}
.fb-latent-mute svg{width:44px;height:44px;display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}
.fb-latent-ear{display:none;position:absolute;inset:0;z-index:3;align-items:center;justify-content:center;pointer-events:none;color:#fff}
.fb-latent-preview.audio-only{background:#000;height:100%}
.fb-latent-preview.audio-only .fb-latent-ear{display:flex;pointer-events:auto;cursor:pointer}
.fb-latent-preview.audio-only.waiting .fb-latent-ear > svg{visibility:hidden}
.fb-latent-preview.audio-only video{opacity:0}
.fb-latent-ear svg{width:96px;height:96px;display:block;opacity:.7}
.fb-latent-ear:hover svg{opacity:1}
`;
    document.head.append(style);
}

/**
 * Click the picture to pause or play. A pause mark covers it while it is held.
 * The mute button stays hidden until a preview actually has sound.
 */
function ensurePreviewBox(node) {
    let widget = node.widgets?.find((w) => w.name === "pmlatentpreview");
    if (widget?._fb) return widget;

    const nativePreview = node.widgets?.findIndex((w) => w.name === "$$canvas-image-preview");
    if (nativePreview >= 0) {
        node.imgs = [];
        node.widgets.splice(nativePreview, 1);
    }

    ensurePreviewStyles();
    const wrap = document.createElement("div");
    wrap.className = "fb-latent-preview";
    if (executionActive && playbackPaused) wrap.classList.add("paused");
    const canvasEl = document.createElement("canvas");
    const video = document.createElement("video");
    video.loop = false;
    video.playsInline = true;
    video.muted = true;
    video.style.display = "none";
    const pause = document.createElement("div");
    pause.className = "fb-latent-pause";
    pause.innerHTML = PAUSE_ICON;
    const refresh = document.createElement("div");
    refresh.className = "fb-latent-refresh";
    refresh.setAttribute("role", "status");
    refresh.setAttribute("aria-label", "Waiting for preview");
    refresh.innerHTML = REFRESH_ICON;
    const ear = document.createElement("div");
    ear.className = "fb-latent-ear";
    ear.title = "Unmute";
    ear.innerHTML = MUTED_ICON;
    ear.addEventListener("pointerdown", (event) => event.stopPropagation());
    ear.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        mute.click();
    });
    const mute = document.createElement("button");
    mute.type = "button";
    mute.className = "fb-latent-mute";
    mute.title = "Unmute";
    mute.innerHTML = MUTED_ICON;
    mute.addEventListener("pointerdown", (event) => event.stopPropagation());
    mute.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!executionActive || wrap.inert || reviewRequest !== null) return;
        audibleId = widget._fb.previewId || String(node.id);
        setPreviewMuted(!previewMuted);
        applyVideoSound(widget._fb.video, previewMuted);
        if (!previewMuted && !playbackPaused) playPreview(widget._fb.video, audibleId);
    });
    wrap.addEventListener("pointerdown", (event) => {
        if (event.target.closest(".fb-latent-mute, .fb-latent-ear")) return;
        event.stopPropagation();
    });
    wrap.addEventListener("click", (event) => {
        if (event.target.closest(".fb-latent-mute, .fb-latent-ear")) return;
        if (wrap.classList.contains("still") || (wrap.classList.contains("audio-only") && !playbackPaused)) return;
        if (!executionActive || wrap.inert || reviewRequest !== null) return;
        event.stopPropagation();
        setPlaybackPaused(!playbackPaused, true);
    });
    wrap.append(canvasEl, video, ear, pause, refresh, mute);

    widget = node.addDOMWidget("pmlatentpreview", "pmcanvas", wrap, {
        serialize: false,
        hideOnZoom: false,
    });
    widget.serialize = false;
    widget._fb = { wrap, canvas: canvasEl, video, mute, ear };
    widget.computeSize = function (width) {
        if (this.aspectRatio) {
            let height = (node.size[0] - 20) / this.aspectRatio + 10;
            if (!(height > 0)) height = 0;
            this.computedHeight = height + 10;
            return [width, height];
        }
        return [width, -4];
    };
    return widget;
}

/**
 * Get or create the canvas context for latent preview
 */
function getLatentPreviewCtx(id, width, height) {
    const node = getNodeById(id);
    if (!node) return undefined;

    const widget = ensurePreviewBox(node);
    const canvasEl = widget._fb.canvas;
    const video = widget._fb.video;
    if (stillPreviews.has(id)) {
        widget._fb.wrap.classList.add("still");
        widget._fb.wrap.classList.remove("paused", "waiting", "waiting-audio", "sound", "audio-only");
        widget._fb.wrap.style.display = "";
    }
    if (video.style.display !== "none") {
        video.pause();
        video.onloadedmetadata = null;
        video.ondurationchange = null;
        video.onplay = null;
        video.style.display = "none";
    }
    // Keep the last soundtrack loaded while muted so unmuting can play it
    // immediately, before the next sampler callback refreshes the clip.
    const get = (key) => app.ui?.settings?.getSettingValue?.(key);
    const audioAvailable = Boolean(get("FBnodes.PreviewAudioVae") || get("FBnodes.PreviewLtxAudioVae"));
    const sound = !stillPreviews.has(id) && previewChannels().audio && audioAvailable;
    const wasSound = widget._fb.wrap.classList.contains("sound");
    widget._fb.wrap.classList.remove("audio-only");
    widget._fb.wrap.classList.toggle("sound", sound);
    placeMute(widget._fb, false);
    if (sound !== wasSound) paintTransport();
    canvasEl.style.display = "block";
    if (!widget.ctx || canvasEl.width !== width || canvasEl.height !== height) {
        if (width > 0 && height > 0) widget.aspectRatio = width / height;
        canvasEl.width = width;
        canvasEl.height = height;
        fitHeight(node);
        widget.ctx = canvasEl.getContext("2d");
    }
    return widget.ctx;
}

function showPreviewClip(id, url, picture = true) {
    const node = getNodeById(id);
    if (!node) return;
    stillPreviews.delete(id);
    latentPreviewNodes.add(id);
    const widget = ensurePreviewBox(node);
    const { wrap, canvas, video, mute } = widget._fb;
    widget._fb.previewId = String(id);
    wrap.classList.remove("still");
    wrap.style.display = "";
    wrap.classList.add("sound");
    wrap.classList.toggle("audio-only", !picture);
    if (!picture) showAudioFrame(node, widget);
    if (widget.aspectRatio > 0) video.style.aspectRatio = String(widget.aspectRatio);
    placeMute(widget._fb, false);
    // A video with no decoded frame is 300 by 150. Leave the parked picture up
    // until this file reports its own size.
    const reveal = () => {
        if (!picture || !(video.videoWidth > 0)) return;
        canvas.style.display = "none";
        video.style.display = "block";
    };
    if (picture && !(video.videoWidth > 0)) {
        canvas.style.display = "block";
        video.style.display = "none";
    } else {
        canvas.style.display = "none";
        video.style.display = "block";
    }
    const keepSound = () => applyVideoSound(video, playbackPaused || !wantsSound(id));
    video.onplay = () => {
        keepSound();
        if (playbackPaused) video.pause();
    };
    const swapping = video.dataset.src !== url;
    const revision = swapping ? ++previewRevision : 0;
    // Keep the playhead. A new step replaces the file but the same moment stays on screen.
    const resumeAt = swapping ? (video.currentTime || 0) : 0;
    video.dataset.holding = swapping && resumeAt > 0.05 ? "1" : "";
    const armLoop = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) video.loop = true;
    };
    video.onloadedmetadata = () => {
        keepSound();
        armLoop();
        if (picture && video.videoWidth > 0 && video.videoHeight > 0) {
            widget.aspectRatio = video.videoWidth / video.videoHeight;
            video.style.aspectRatio = String(widget.aspectRatio);
            fitHeight(node);
            reveal();
        }
        const play = () => {
            if (video.dataset.src !== url) return;
            video.dataset.holding = "";
            playPreview(video, id);
        };
        const duration = video.duration;
        const known = Number.isFinite(duration) && duration > 0 && duration !== Infinity;
        if (!(resumeAt > 0.05) || !known) {
            play();
            return;
        }
        const target = Math.min(resumeAt, Math.max(0, duration - 0.05));
        if (Math.abs((video.currentTime || 0) - target) < 0.05) {
            play();
            return;
        }
        const giveUp = setTimeout(play, 400);
        video.addEventListener("seeked", () => {
            clearTimeout(giveUp);
            play();
        }, { once: true });
        try {
            video.currentTime = target;
        } catch (err) {
            clearTimeout(giveUp);
            play();
        }
    };
    const ready = () => {
        if (picture && video.videoWidth > 0) markPreviewReady(id, "video", revision);
        markPreviewReady(id, "audio", revision);
    };
    video.onloadeddata = ready;
    video.ondurationchange = armLoop;
    if (swapping) {
        // Track even a clip waiting for metadata or a seek before first play.
        previewPlayers.add(video);
        video.dataset.src = url;
        video.src = url;
    } else if (video.readyState >= 2) {
        ready();
    }
    if (animateIntervals[id]) {
        clearInterval(animateIntervals[id]);
        delete animateIntervals[id];
    }
    paintTransport();
}

function showAudioPlaceholder(id, aspectRatio = null) {
    const node = getNodeById(id);
    if (!node) return;
    latentPreviewNodes.add(id);
    stillPreviews.delete(id);
    if (animateIntervals[id]) {
        clearInterval(animateIntervals[id]);
        delete animateIntervals[id];
    }
    const widget = ensurePreviewBox(node);
    widget.aspectRatio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
    widget._fb.wrap.style.display = "";
    if (!widget._fb.audioReady) clearLatentPreview(id);
    widget._fb.wrap.classList.remove("still");
    widget._fb.wrap.classList.add("audio-only", "sound");
    widget._fb.previewId = String(id);
    showAudioFrame(node, widget);
    if (!widget._fb.audioReady && !playbackPaused && !previewMuted) widget._fb.waitingFor = "audio";
    paintTransport();
}

function showPreviewPlaceholder(id, aspectRatio = null) {
    const node = getNodeById(id);
    if (!node) return;
    const channels = previewChannels();
    const detectedRatio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
    if (!channels.video) {
        if (channels.audio) showAudioPlaceholder(id, detectedRatio);
        return;
    }
    latentPreviewNodes.add(id);
    stillPreviews.delete(id);
    const widget = ensurePreviewBox(node);
    const box = widget._fb;
    box.previewId = String(id);
    box.wrap.classList.remove("still");
    box.wrap.style.display = "";
    if (!box.pictureReady) {
        box.wrap.classList.remove("still", "audio-only");
        widget.aspectRatio = detectedRatio;
        box.canvas.width = 320;
        box.canvas.height = Math.max(1, Math.round(320 / widget.aspectRatio));
        box.canvas.style.display = "block";
        box.waitingFor = "video";
        fitHeight(node);
    }
    paintTransport();
}

// Unlike a user pause, review hands audio over to a different player.
// Invalidate pending seeks/play promises and release the old decoder even
// when the next batch item will reuse this very same node.
function unloadPreview(video) {
    previewPlayers.delete(video);
    video.dataset.src = "";
    video.dataset.holding = "";
    video.muted = true;
    video.pause();
    video.onloadedmetadata = null;
    video.onloadeddata = null;
    video.ondurationchange = null;
    video.onplay = null;
    video.removeAttribute("src");
    video.load();
}

function handOffToReview() {
    setPlaybackPaused(true);
    for (const id of latentPreviewNodes) {
        const box = previewBox(id);
        if (box?.video.dataset.src) clearLatentPreview(id);
    }
    // Widgets from another workflow can no longer be found by node ID.
    for (const player of previewPlayers) unloadPreview(player);
}

function clearLatentPreview(id, finished = false) {
    const node = getNodeById(id);
    const widget = node?.widgets?.find((w) => w.name === "pmlatentpreview");
    const box = widget?._fb;
    if (!box) return;
    const canvasEl = box.canvas;
    const { video, audio } = previewChannels();
    // Only copy a visible clip. JPEG previews already have their last frame on the canvas.
    if (finished) {
        box.wrap.inert = true;
        box.waitingFor = box.waitingSince = null;
        box.wrap.classList.remove("paused", "waiting", "waiting-audio", "sound");
        if (box.wrap.classList.contains("still")) return;
        if (box.wrap.classList.contains("audio-only")) box.wrap.style.display = "none";
        else if (box.video.style.display !== "none" && box.video.videoWidth > 0) parkFrame(widget);
    } else if (video) parkFrame(widget);
    unloadPreview(box.video);
    box.video.style.display = "none";
    box.audioReady = false;
    box.wrap.classList.remove("still", "sound", "audio-only");
    placeMute(box, false);
    if (finished) {
        canvasEl.style.display = "block";
        return;
    }
    if (!video && audio) {
        box.wrap.classList.add("audio-only", "sound");
        showAudioFrame(node, widget);
    }
    canvasEl.style.display = video ? "block" : "none";
}

function beginStillPreview(id, frames) {
    latentPreviewNodes.add(id);
    stillPreviews.add(id);
    if (animateIntervals[id]) clearInterval(animateIntervals[id]);
    delete animateIntervals[id];
    playIndex[id] = 0;
    const node = getNodeById(id);
    if (node) {
        node.progress = 0;
        const box = previewBox(id);
        if (box) {
            if (!box.wrap.classList.contains("still")) box.wrap.style.display = "none";
            box.wrap.classList.add("still");
            box.waitingFor = null;
            box.wrap.classList.remove("paused", "waiting", "waiting-audio", "sound", "audio-only");
            placeMute(box, false);
        }
    }
    if (frames.length <= 1) return;
    let index = 0;
    animateIntervals[id] = setInterval(() => {
        const currentNode = getNodeById(id);
        if (!currentNode) {
            clearInterval(animateIntervals[id]);
            delete animateIntervals[id];
            return;
        }
        if (app.canvas.graph.rootGraph !== currentNode.graph?.rootGraph) {
            clearInterval(animateIntervals[id]);
            delete animateIntervals[id];
            return;
        }
        const count = frames.length;
        if (!count) return;
        let frame = frames[index];
        if (!frame) {
            for (let step = 1; step < count; step++) {
                const candidate = frames[(index + step) % count];
                if (!candidate) continue;
                frame = candidate;
                index = (index + step) % count;
                break;
            }
        }
        if (frame) {
            drawStillFrame(id, frame, index);
        }
        index = (index + 1) % count;
    }, STILL_FRAME_MS);
}

function drawStillFrame(id, frame, index) {
    if (!previewChannels().images) return;
    const ctx = getLatentPreviewCtx(id, frame.width, frame.height);
    ctx?.drawImage?.(frame, 0, 0);
    playIndex[id] = index;
}

function refreshStillPreview(id, frames, index) {
    const parts = String(id).split(":");
    for (let i = 1; i <= parts.length; i++) {
        const nodeId = parts.slice(0, i).join(":");
        if (!stillPreviews.has(nodeId)) continue;
        if (index === playIndex[nodeId] || !frames[playIndex[nodeId]]) {
            drawStillFrame(nodeId, frames[index], index);
        }
    }
}

function stopStillAnimations() {
    for (const id of stillPreviews) {
        if (animateIntervals[id]) {
            clearInterval(animateIntervals[id]);
            delete animateIntervals[id];
        }
    }
}

function resetLatentPreviews() {
    executionActive = true;
    reviewRequest = null;
    executingId = null;
    playbackPaused = userPaused;
    samplingId = null;
    for (const id of latentPreviewNodes) {
        const box = previewBox(id);
        if (box) box.wrap.inert = false;
        if (box?.wrap.classList.contains("still")) continue;
        box?.wrap.classList.remove("still", "sound", "audio-only");
        if (box) {
            box.waitingFor = null;
            box.waitingSince = null;
            placeMute(box, false);
        }
    }
    stillPreviews.clear();
    for (const id of Object.keys(playIndex)) delete playIndex[id];
    for (const id of latentPreviewNodes) {
        const box = previewBox(id);
        if (box && !box.wrap.classList.contains("still")) {
            clearLatentPreview(id);
            box.pictureReady = false;
            box.canvas.width = 0;
            box.canvas.height = 0;
            box.wrap.style.display = "none";
        }
    }
    paintTransport();
    releasePreviewFrames();
    postPreviewSettings();
}

function releasePreviewFrames() {
    silencePreviewPlayers();
    previewPlayers.clear();
    for (const id of Object.keys(animateIntervals)) {
        clearInterval(animateIntervals[id]);
        delete animateIntervals[id];
    }
    for (const frames of Object.values(previewImagesDict)) {
        if (!frames) continue;
        for (const frame of frames) frame?.close?.();
    }
    previewImagesDict = {};
}

/**
 * Begin animated latent preview for a node
 *
 * `rate` is the effective decoded preview frame rate sent by the backend.
 * Advancing one frame
 * every 1000/rate ms therefore plays back in real time. If a frame hasn't been
 * decoded yet we skip it (advance the clock anyway) rather than pausing, so
 * playback speed stays locked to real time instead of stretching into slow-mo.
 */
function beginLatentPreview(id, previewImages, rate) {
    latentPreviewNodes.add(id);
    stillPreviews.delete(id);
    const box = previewBox(id);
    if (box) {
        box.wrap.classList.remove("still");
        box.wrap.style.display = "";
    }

    if (animateIntervals[id]) {
        clearInterval(animateIntervals[id]);
    }

    let displayIndex = playIndex[id] || 0;
    if (previewImages.length) displayIndex = displayIndex % previewImages.length;
    // Last frame we actually drew - reused as a placeholder when the current
    // frame hasn't arrived yet, so timing never stalls waiting for the decoder.
    let lastDrawn = null;
    const node = getNodeById(id);

    // Initialize progress to avoid race condition
    if (node) {
        node.progress = 0;
    }

    const frameDuration = 1000 / Math.max(0.001, rate);

    animateIntervals[id] = setInterval(() => {
        const currentNode = getNodeById(id);
        if (!currentNode) {
            clearInterval(animateIntervals[id]);
            delete animateIntervals[id];
            return;
        }

        // Check if we're still on the right graph
        if (app.canvas.graph.rootGraph !== currentNode.graph?.rootGraph) {
            clearInterval(animateIntervals[id]);
            delete animateIntervals[id];
            return;
        }

        // Held while Video Review is open, and by a click on the preview.
        // The loop keeps its place so the next click continues the same window.
        if (playbackPaused) return;

        // Prefer the frame for this timeslot; if it isn't decoded yet, fall back
        // to the last drawn frame so the display updates but the clock keeps moving.
        let frame = previewImages[displayIndex];
        if (frame) {
            lastDrawn = frame;
        } else {
            frame = lastDrawn;
        }

        if (frame) {
            const ctx = getLatentPreviewCtx(id, frame.width, frame.height);
            if (ctx?.drawImage) {
                ctx.drawImage(frame, 0, 0);
                markPreviewReady(id, "video", frameRevisions.get(frame));
            }
        }

        // Always advance - real-time pacing, never slow down waiting for frames.
        displayIndex = (displayIndex + 1) % previewImages.length;
        playIndex[id] = displayIndex;
    }, frameDuration);
}

/**
 * Check if VideoHelperSuite is providing latent preview
 */
function isVHSLatentPreviewActive() {
    // Check if VHS extension is registered and has latent preview enabled
    const vhsExtension = app.extensions.find(ext => ext.name === "VideoHelperSuite.Core");
    if (vhsExtension) {
        try {
            const vhsSetting = app.ui.settings.getSettingValue("VHS.LatentPreview");
            return vhsSetting === true;
        } catch (e) {
            // Setting doesn't exist or error
        }
    }
    return false;
}

app.registerExtension({
    name: "FBnodes.LatentPreview",
    settings: [
        // The top-bar menu edits everything else. This is the one switch left
        // in ComfyUI's preferences: off hides that menu on the next load.
        {
            id: "FBnodes.LatentPreview",
            category: ["FBnodes", "Latent Preview", "Enable"],
            name: "Latent preview",
            tooltip: "Animated previews while sampling, including from inside a subgraph.\nThe top-bar preview menu is shown only while this is on.",
            type: "boolean",
            defaultValue: true,
            onChange(value) {
                postPreviewSettings();
                window.dispatchEvent(new CustomEvent("fbnodes-latent-preview-enabled", { detail: Boolean(value) }));
                if (!value) {
                    for (const id of latentPreviewNodes) {
                        const node = app.graph?.getNodeById(id);
                        const widgetIndex = node?.widgets?.findIndex((w) => w.name === 'pmlatentpreview');
                        if (widgetIndex >= 0) {
                            const widget = node.widgets.splice(widgetIndex, 1)[0];
                            widget.onRemove?.();
                        }
                    }
                    latentPreviewNodes = new Set();
                }
            },
        },
        // Playback and per-model VAE choices stay saved, and the menu edits them.
        {
            id: "FBnodes.PreviewMaxRes",
            name: "Max preview resolution",
            onChange() { postPreviewSettings(); },
            type: "hidden",
            defaultValue: 512,
        },
        {
            id: "FBnodes.InjectKrea2File",
            name: "Krea2 TAESD filename",
            type: "hidden",
            defaultValue: "",
        },
        {
            id: "FBnodes.InjectKrea2",
            name: "Enable Krea2 latent preview injection",
            type: "hidden",
            defaultValue: true,
        },
        {
            id: "FBnodes.InjectMossFile",
            name: "MOSS Image TAEF2 filename",
            type: "hidden",
            defaultValue: "",
        },
        {
            id: "FBnodes.InjectMoss",
            name: "Enable MOSS Image latent preview injection",
            type: "hidden",
            defaultValue: true,
        },
        {
            id: "FBnodes.InjectLtxFile",
            name: "LTX TAESD filename",
            type: "hidden",
            defaultValue: "",
        },
        {
            id: "FBnodes.InjectLtx",
            name: "Enable LTX latent preview injection",
            type: "hidden",
            defaultValue: true,
        },
        {
            id: "FBnodes.InjectMinimaxFile",
            name: "MiniMax TAESD filename",
            type: "hidden",
            defaultValue: "",
        },
        {
            id: "FBnodes.InjectMinimax",
            name: "Enable MiniMax latent preview injection",
            type: "hidden",
            defaultValue: true,
        },
        {
            id: "FBnodes.PreviewAudioVae",
            name: "MiniMax audio VAE",
            type: "hidden",
            defaultValue: "",
            onChange() { postPreviewSettings(); },
        },
        {
            id: "FBnodes.PreviewLtxAudioVae",
            name: "LTX audio VAE",
            type: "hidden",
            defaultValue: "",
            onChange() { postPreviewSettings(); },
        },
        {
            id: "FBnodes.PreviewFps",
            name: "Preview frame rate",
            type: "hidden",
            defaultValue: 8,
            onChange() { postPreviewSettings(); },
        },
        {
            id: "FBnodes.LatentPreviewSeconds",
            name: "Preview length (seconds)",
            type: "hidden",
            defaultValue: 5,
            onChange() { postPreviewSettings(); },
        },
        {
            id: "FBnodes.PreviewImages",
            name: "Preview images",
            type: "hidden",
            defaultValue: true,
            onChange() { postPreviewSettings(); },
        },
        {
            id: "FBnodes.PreviewVideo",
            name: "Preview the picture",
            type: "hidden",
            defaultValue: true,
            onChange() { postPreviewSettings(); },
        },
        {
            id: "FBnodes.PreviewAudio",
            name: "Preview the sound",
            type: "hidden",
            defaultValue: true,
            onChange() { postPreviewSettings(); },
        },
    ],
    
    async setup() {
        // Hook into graphToPrompt to pass our settings to the backend
        const originalGraphToPrompt = app.graphToPrompt;

        // A Video Review node set to play the preview needs the sampler to
        // write the clip. The preference off means that switch is frozen off.
        const reviewWantsPreview = () => {
            if (app.ui.settings.getSettingValue("FBnodes.LatentPreview") === false) return false;
            let wants = false;
            const seen = new Set();
            const visit = (graph) => {
                if (!graph || seen.has(graph)) return;
                seen.add(graph);
                for (const node of graph._nodes || graph.nodes || []) {
                    if (!node) continue;
                    const type = node.comfyClass || node.type || "";
                    if (type === "LTXReview") {
                        const widgets = node.widgets || [];
                        const enabled = widgets.find((item) => item?.name === "enable");
                        const linked = (node.inputs || []).some((input) => input?.widget?.name === "enable" && input.link != null);
                        const reviewing = !enabled || enabled.value !== false || linked;
                        const widget = widgets.find((item) => item?.name === "use_preview");
                        if (reviewing && (!widget || widget.value !== false)) wants = true;
                    }
                    if (node.subgraph) visit(node.subgraph);
                }
            };
            try { visit(app.graph); } catch { /* a missing graph just writes no clip */ }
            return wants;
        };
        
        app.graphToPrompt = async function() {
            const res = await originalGraphToPrompt.apply(this, arguments);
            
            // Check if VHS is handling latent preview
            const vhsActive = isVHSLatentPreviewActive();
            
            if (!vhsActive) {
                // Add our settings to the workflow extra data
                res.workflow.extra['PM_latentpreview'] = app.ui.settings.getSettingValue("FBnodes.LatentPreview");
                res.workflow.extra['FB_preview_seconds'] = app.ui.settings.getSettingValue("FBnodes.LatentPreviewSeconds");
                // Per-model TAESD injection toggles + optional custom filenames
                res.workflow.extra['FB_inject_minimax'] = app.ui.settings.getSettingValue("FBnodes.InjectMinimax");
                res.workflow.extra['FB_inject_minimax_file'] = app.ui.settings.getSettingValue("FBnodes.InjectMinimaxFile");
                res.workflow.extra['FB_inject_ltx'] = app.ui.settings.getSettingValue("FBnodes.InjectLtx");
                res.workflow.extra['FB_inject_ltx_file'] = app.ui.settings.getSettingValue("FBnodes.InjectLtxFile");
                res.workflow.extra['FB_inject_krea2'] = app.ui.settings.getSettingValue("FBnodes.InjectKrea2");
                res.workflow.extra['FB_inject_krea2_file'] = app.ui.settings.getSettingValue("FBnodes.InjectKrea2File");
                res.workflow.extra['FB_inject_moss'] = app.ui.settings.getSettingValue("FBnodes.InjectMoss");
                res.workflow.extra['FB_inject_moss_file'] = app.ui.settings.getSettingValue("FBnodes.InjectMossFile");
                res.workflow.extra['FB_preview_max_res'] = app.ui.settings.getSettingValue("FBnodes.PreviewMaxRes");
                res.workflow.extra['FB_preview_fps'] = app.ui.settings.getSettingValue("FBnodes.PreviewFps");
                res.workflow.extra['FB_preview_audio_vae'] = app.ui.settings.getSettingValue("FBnodes.PreviewAudioVae") || "";
                res.workflow.extra['FB_preview_ltx_audio_vae'] = app.ui.settings.getSettingValue("FBnodes.PreviewLtxAudioVae") || "";
                res.workflow.extra['FB_preview_video'] = app.ui.settings.getSettingValue("FBnodes.PreviewVideo") !== false;
                res.workflow.extra['FB_preview_images'] = app.ui.settings.getSettingValue("FBnodes.PreviewImages") !== false;
                res.workflow.extra['FB_preview_audio'] = app.ui.settings.getSettingValue("FBnodes.PreviewAudio") !== false;
                res.workflow.extra['FB_review_use_preview'] = reviewWantsPreview();
                res.workflow.extra['FB_review_needs_clip'] = reviewWantsPreview();
            }
            
            return res;
        };
        
        console.log("[FBnodes] Latent preview extension loaded");
    },
    
    async init() {
        postPreviewSettings(true);
        api.addEventListener('execution_start', resetLatentPreviews);
        // Pause on the request itself, even if the review tab is in the
        // background. Late preview packets must not start a second soundtrack.
        api.addEventListener("fbnodes.ltx_review.request", ({ detail }) => {
            if (!executionActive || !detail?.request_id) return;
            reviewRequest = detail.request_id;
            handOffToReview();
        });
        api.addEventListener("fbnodes.ltx_review.review_done", ({ detail }) => {
            if (reviewRequest !== detail?.request_id) return;
            reviewRequest = null;
            // Wait for the next sampler instead of replaying the reviewed clip.
            samplingId = null;
        });
        const stopPlayback = () => {
            if (!executionActive) return;
            executionActive = false;
            reviewRequest = null;
            executingId = samplingId = null;
            playbackPaused = true;
            releasePreviewFrames();
            for (const id of latentPreviewNodes) {
                clearLatentPreview(id, true);
                const node = getNodeById(id);
                if (node) delete node.progress;
            }
            postPreviewSettings();
        };
        api.addEventListener("execution_success", stopPlayback);
        api.addEventListener("execution_error", stopPlayback);
        api.addEventListener("execution_interrupted", stopPlayback);

        // A sampler handoff is a temporary pause. Completion retires the players.
        api.addEventListener('executing', ({ detail }) => {
            if (detail === null) return stopPlayback();
            executionActive = true;
            executingId = String(detail);
            if (latentPreviewNodes.has(executingId)) {
                const parts = executingId.split(":");
                for (let i = 1; i <= parts.length; i++) {
                    const box = previewBox(parts.slice(0, i).join(":"));
                    if (box && !box.wrap.classList.contains("still")) box.wrap.style.display = "none";
                }
            }
            if (!samplingId) return;
            if (!sameSampler(samplingId, detail)) {
                stopStillAnimations();
                setPlaybackPaused(true);
            }
        });
        
        // Handler for latent preview init events (shared by PM and VHS-compatible sources)
        function handleLatentPreviewInit(detail) {
            if (!executionActive || reviewRequest !== null || detail.id == null) {
                return;
            }
            
            // Skip if VHS is active (it handles its own previews)
            if (isVHSLatentPreviewActive()) {
                return;
            }
            
            noteSampling(detail.id);
            if (detail.video === false) {
                const frames = previewImagesDict[detail.id] = [];
                frames.length = detail.length;
                const idParts = String(detail.id).split(":");
                for (let i = 1; i <= idParts.length; i++) beginStillPreview(idParts.slice(0, i).join(":"), frames);
                return;
            }
            const previewImages = previewImagesDict[detail.id] ?? [];
            for (const frame of previewImages.slice(detail.length)) frame?.close?.();
            previewImages.length = detail.length;
            previewImagesDict[detail.id] = previewImages;

            // Handle node ID parts (for subgraphs)
            const idParts = detail.id.split(':');
            for (let i = 1; i <= idParts.length; i++) {
                const id = idParts.slice(0, i).join(':');
                clearLatentPreview(id);
                beginLatentPreview(id, previewImages, detail.rate);
            }
        }

        // Listen for our own latent preview initialization
        api.addEventListener('PM_latentpreview', ({ detail }) => handleLatentPreviewInit(detail));

        api.addEventListener('PM_latentpreview_clip', ({ detail }) => {
            if (!executionActive || reviewRequest !== null || !detail?.id || isVHSLatentPreviewActive()) return;
            if (!detail.url && detail.picture !== false && !detail.placeholder) return;
            // The full Video Review file is a different clip. It stays off this widget.
            if (String(detail.url || "").includes("fb_latent_review")) return;
            noteSampling(detail.id);
            const idParts = String(detail.id).split(':');
            for (let i = 1; i <= idParts.length; i++) {
                const id = idParts.slice(0, i).join(':');
                // One soundtrack: the node you see from outside the subgraph.
                if (detail.url) showPreviewClip(id, detail.url, detail.picture !== false);
                else if (detail.placeholder) showPreviewPlaceholder(id, detail.aspect_ratio);
                else showAudioPlaceholder(id, detail.aspect_ratio);
            }
        });

        // Also catch VHS_latentpreview events (e.g. from KJNodes' LTX2SamplingPreviewOverride)
        // so animated previews work for LTX2 even without VideoHelperSuite installed
        api.addEventListener('VHS_latentpreview', ({ detail }) => handleLatentPreviewInit(detail));
        
        // Listen for binary preview images
        api.addEventListener('b_preview', async (e) => {
            // Only handle if a preview is running and VHS isn't handling it.
            if ((Object.keys(animateIntervals).length === 0 && stillPreviews.size === 0) || isVHSLatentPreviewActive()) {
                return;
            }
            
            e.preventDefault();
            e.stopImmediatePropagation();
            e.stopPropagation();
            
            const frames = previewImagesDict;
            const dv = new DataView(await e.detail.slice(0, 24).arrayBuffer());
            const index = dv.getUint32(4);
            const idlen = dv.getUint8(8);
            const id = textDecoder.decode(dv.buffer.slice(9, 9 + idlen));
            
            const revision = ++previewRevision;
            const bitmap = await window.createImageBitmap(e.detail.slice(24));
            frameRevisions.set(bitmap, revision);
            const slot = frames === previewImagesDict && frames[id];
            if (slot) {
                slot[index]?.close?.();
                slot[index] = bitmap;
                refreshStillPreview(id, slot, index);
            } else {
                bitmap.close?.();
            }
            
            return false;
        }, true);
    },
});
