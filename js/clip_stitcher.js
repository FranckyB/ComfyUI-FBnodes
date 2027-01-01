/**
 * Clip Stitcher (FBnodes): stack clips into one video.
 *
 * Each row shows the clip and the in, out and fade that are set. Trim opens
 * an editor with the picture, the same in/out rail as Load Video+, and the
 * fade drawn on that rail. The first clip can fade in from black; that control
 * is only in the trim editor. The last clip's fade goes to black; every other
 * fade crossfades into the next clip. clip_list holds the stack as JSON.
 * The old length widgets stay hidden so a workflow saved before still loads.
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { mountCard } from "./fbui/card.js";
import { button, helpBadge, ICONS, rangeRail } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub } from "./fbui/scrub.js";
import { confirm, openModal } from "./fbui/modal.js";
import { findWidget, hideInputsInDef, hideWidget } from "./fbui/widgets.js";
import { itemList } from "./common/item_list.js";
import { clipLabel, clipPreview, clipTooltip, parseClips, pickClips } from "./common/clips.js";
import { previewUrl } from "./path_browser.js";

const NODE_NAME = "ClipStitcher";
const NODE_WIDTH = 780;
const LIST_HEIGHT = 300;
const DEFAULT_BLEND = 0;
const MISSING = "This video wasn't found.";

const infoCache = new Map();
const latentFile = file => /\.latent$/i.test(file);
const latentMode = values => values.source_mode === "H3 latents";

function videoInfo(file, source) {
    const key = `${source}|${file}`;
    if (infoCache.has(key)) {
        const cached = infoCache.get(key);
        return cached && typeof cached.then === "function" ? cached : Promise.resolve(cached);
    }
    const url = latentFile(file)
        ? "/fbnodes/path-browser/latent-info?" + new URLSearchParams({ path: file })
        : "/fbnodes/video-info?" + new URLSearchParams({ filename: file, source });
    const pending = api.fetchApi(url)
        .then((response) => {
            if (response.status === 404) return { missing: true };
            return response.ok ? response.json() : null;
        })
        .catch(() => null)
        .then((info) => {
            if (info?.details) {
                const details = info.details.video ?? info.details.minimax;
                info = { frames: details?.frame_count, fps: 24, preview: info.video_preview };
            }
            infoCache.set(key, info);
            return info;
        });
    infoCache.set(key, pending);
    return pending;
}

function clipOf(entry, blend) {
    return {
        file: entry.file,
        source: entry.source || "input",
        enabled: entry.enabled !== false,
        trim: entry.trim === true,
        in_frame: Math.max(0, Math.round(Number(entry.in_frame) || 0)),
        out_frame: Math.max(0, Math.round(Number(entry.out_frame) || 0)),
        blend: Number.isFinite(Number(entry.blend)) ? Math.max(0, Number(entry.blend)) : blend,
        fade_in: Number.isFinite(Number(entry.fade_in)) ? Math.max(0, Number(entry.fade_in)) : 0,
    };
}

// The frames this clip keeps. Trim off, or out 0, runs to the last frame.
function spanOf(entry, info) {
    const count = info?.frames > 0 ? info.frames : 0;
    const last = Math.max(0, count - 1);
    const fps = Number(info?.fps) || 0;
    const full = entry.trim !== true || !(entry.out_frame > 0);
    const stop = full ? last : Math.min(entry.out_frame, last);
    const start = full ? 0 : Math.min(Math.max(0, entry.in_frame), stop);
    return { count, last, fps, start, stop };
}

function setupNode(node) {
    node.properties ??= {};
    const listWidget = findWidget(node, "clip_list");
    hideWidget(listWidget);
    hideWidget(findWidget(node, "source_folder"));
    hideWidget(findWidget(node, "clip_duration"));
    hideWidget(findWidget(node, "blend_duration"));
    const save = (entries) => {
        listWidget.value = JSON.stringify(entries);
    };
    if (!node.properties._browsePath) findWidget(node, "source_folder").value = "output";

    const fallbackBlend = () => {
        const widget = Number(findWidget(node, "blend_duration")?.value);
        if (Number.isFinite(widget)) return Math.max(0, widget);
        const stored = Number(node.properties._clipStitcherBlendDuration);
        return Number.isFinite(stored) ? Math.max(0, stored) : DEFAULT_BLEND;
    };

    const add = button("Add clips", {
        icon: ICONS.folder, grow: true, title: "Pick clips in the file browser",
        onClick: () => pickClips(node, list.entries, (added) => {
            list.entries.push(...added.map((entry) => clipOf({ ...entry, blend: 0 }, 0)));
            list.changed();
        }, findWidget(node, "source_mode")?.value === "H3 latents"),
    });
    const clear = button("Clear all", {
        grow: true, title: "Remove every clip from the list",
        onClick: async () => {
            if (!list.entries.length || !(await confirm({ title: "Clear all", message: "Remove every clip from the list?", confirmText: "Clear all", danger: true }))) return;
            list.set([]);
            save([]);
        },
    });

    // The last clip that will actually play. Its blend fades to black.
    const lastOn = () => {
        for (let i = list.entries.length - 1; i >= 0; i--) {
            if (list.entries[i].enabled !== false) return i;
        }
        return -1;
    };
    const fadeWord = (entry) => (list.entries.indexOf(entry) === lastOn() ? "Fade" : "Blend");
    // The first clip that will play. Its fade-in is only edited in the trim window.
    const firstOn = () => list.entries.findIndex((item) => item.enabled !== false);
    const isLead = (entry) => list.entries.indexOf(entry) === firstOn();

    const readyOf = (entry) => {
        const info = infoCache.get(`${entry.source}|${entry.file}`);
        return info && typeof info.then !== "function" ? info : null;
    };

    // The in and out boxes are seconds. Dragging one writes that clip's frames.
    function writeIn(entry, seconds) {
        const info = readyOf(entry);
        if (!(info?.fps > 0)) return;
        const { stop } = spanOf(entry, info);
        entry.trim = true;
        entry.in_frame = Math.min(stop, Math.max(0, Math.round(seconds * info.fps)));
        entry.out_frame = stop;
    }
    function writeOut(entry, seconds) {
        const info = readyOf(entry);
        if (!(info?.fps > 0)) return;
        const { start, last } = spanOf(entry, info);
        entry.trim = true;
        entry.in_frame = start;
        entry.out_frame = Math.min(last, Math.max(start, Math.round(seconds * info.fps) - 1));
    }
    function writeFadeIn(entry, seconds) {
        const info = readyOf(entry);
        const span = info ? spanOf(entry, info) : null;
        const room = span?.fps > 0 ? (span.stop - span.start + 1) / span.fps : seconds;
        entry.fade_in = Math.min(room, Math.max(0, seconds));
    }
    function writeFade(entry, seconds) {
        const info = readyOf(entry);
        const span = info ? spanOf(entry, info) : null;
        const room = span?.fps > 0 ? (span.stop - span.start + 1) / span.fps : seconds;
        entry.blend = Math.min(room, Math.max(0, seconds));
    }

    // A full-range trim is the whole clip: store that as trim off.
    function normalize(entry, info) {
        const { last, start, stop } = spanOf(entry, info);
        if (info?.frames > 0 && start <= 0 && stop >= last) {
            entry.trim = false;
            entry.in_frame = 0;
            entry.out_frame = 0;
        }
    }

    function openTrimEditor(entry) {
        const source = entry.source || "input";
        const stage = el("div", "fbui-stage");
        const empty = el("div", "fbui-stage-empty", "Loading…");
        stage.append(empty);
        const framesRow = el("div", "fbui-row");
        const caption = el("div", "fbui-caption");
        framesRow.hidden = caption.hidden = true;
        const body = el("div", "fbnodes-trim");
        body.style.setProperty("--fbui-label-w", "58px");
        body.append(stage, framesRow, caption);
        body.addEventListener("pointerdown", (event) => {
            if (event.target.closest("button,input,.fbui-scrub,.fbui-rail")) event.stopPropagation();
        });

        let video = null;
        let still = null;
        let stillTimer = 0;
        let track = null;
        let size = null;
        let inn = null;
        let out = null;
        let fade = null;
        let fadeIn = null;
        const lead = isLead(entry);
        const fadeSep = el("span", "fbui-sep", fadeWord(entry));
        const fadeInSep = el("span", "fbui-sep", "Fade in");

        const dialog = openModal({
            title: clipLabel(entry),
            body,
            width: 680,
            onClose: () => {
                clearTimeout(stillTimer);
                if (video) {
                    video.pause();
                    video.removeAttribute("src");
                    video.load();
                }
            },
        });

        const readyInfo = () => {
            const info = infoCache.get(`${source}|${entry.file}`);
            return info && typeof info.then !== "function" ? info : null;
        };

        const hideFrame = () => {
            clearTimeout(stillTimer);
            still?.remove();
        };
        const showFrame = (index) => {
            video?.pause();
            clearTimeout(stillTimer);
            stillTimer = setTimeout(() => {
                const count = readyInfo()?.frames;
                if (!(count > 0) || !dialog.isTop()) return;
                if (!still) {
                    still = el("img");
                    still.draggable = false;
                    still.style.pointerEvents = "none";
                }
                still.src = api.apiURL(`/fbnodes/video-frame?${new URLSearchParams({ filename: readyInfo()?.preview || entry.file, source, position: String(index / count) })}`);
                if (!still.isConnected) stage.insertBefore(still, empty);
            }, 80);
        };

        const paint = () => {
            const info = readyInfo();
            const { count, last, fps, start, stop } = spanOf(entry, info);
            const headFrame = video?.duration && fps > 0 ? Math.round(video.currentTime * fps) : start;
            const room = Math.max(0, stop - start + 1);
            const fadeFrames = fps > 0 ? Math.min(room, Math.round(Number(entry.blend) * fps)) : 0;
            const fadeAt = Math.max(start, stop - Math.max(0, fadeFrames - 1));
            const inFrames = lead && fps > 0 ? Math.min(room, Math.round(Number(entry.fade_in) * fps)) : 0;
            const fadeInAt = Math.min(stop, start + Math.max(0, inFrames - 1));
            track?.set({
                start: last > 0 ? start / last : 0,
                stop: last > 0 ? stop / last : 1,
                head: last > 0 ? Math.max(0, Math.min(last, headFrame)) / last : 0,
                fade: last > 0 ? fadeAt / last : 1,
                fadeIn: lead && last > 0 ? fadeInAt / last : null,
            });
            const maxSec = fps > 0 ? count / fps : 0;
            inn?.setRange({ max: maxSec });
            out?.setRange({ max: maxSec });
            inn?.set(fps > 0 ? start / fps : 0);
            out?.set(fps > 0 ? (stop + 1) / fps : 0);
            const spanSec = fps > 0 ? room / fps : 0;
            fade?.setRange({ max: spanSec || 1000 });
            fade?.set(entry.blend);
            fadeIn?.setRange({ max: spanSec || 1000 });
            fadeIn?.set(entry.fade_in || 0);
            fadeSep.textContent = fadeWord(entry);
            fadeSep.title = fadeSep.textContent === "Fade"
                ? "Seconds this clip fades to black, picture and audio."
                : "Seconds this clip crossfades into the next one.";
            const parts = [];
            if (size?.[0]) parts.push(`${size[0]} × ${size[1]}`);
            if (count && fps > 0) {
                const kept = (stop - start + 1) / fps;
                parts.push(`${kept.toFixed(kept < 10 ? 2 : 1)} s`, `frames ${start}–${stop} of ${count}`);
            } else if (count) parts.push(`frames ${start}–${stop} of ${count}`);
            caption.textContent = parts.join(" · ") || "—";
        };

        const settle = () => {
            hideFrame();
            normalize(entry, readyInfo());
            list.changed();
            paint();
        };

        function mount(info) {
            empty.textContent = "";
            if (info?.missing) {
                empty.textContent = MISSING;
                return;
            }
            if (!(info?.frames > 0)) {
                empty.textContent = "Couldn't read this video.";
                return;
            }
            video = el("video");
            Object.assign(video, { controls: true, loop: true, playsInline: true, preload: "metadata", src: previewUrl(info.preview || entry.file, source) });
            const jump = () => {
                const { fps, start, stop } = spanOf(entry, info);
                if (!(fps > 0) || video.paused) return;
                if (video.currentTime < start / fps || video.currentTime >= (stop + 1) / fps) video.currentTime = start / fps;
            };
            video.addEventListener("loadedmetadata", () => {
                size = [video.videoWidth, video.videoHeight];
                const { fps, start } = spanOf(entry, info);
                if (fps > 0) video.currentTime = start / fps;
                paint();
            });
            video.addEventListener("play", () => { hideFrame(); jump(); });
            video.addEventListener("timeupdate", () => { jump(); paint(); });
            video.addEventListener("seeked", paint);
            video.addEventListener("error", () => {
                if (!info.frames) return;
                empty.textContent = "";
                showFrame(spanOf(entry, info).start);
            });
            stage.prepend(video);

            track = rangeRail({
                title: "Drag an edge to set the in or out point. Gold marks are the fades.",
                onEdge(edge, fraction, settled) {
                    const { last, start, stop } = spanOf(entry, info);
                    const frame = Math.round(fraction * last);
                    entry.trim = true;
                    if (edge === "in") {
                        entry.in_frame = Math.min(frame, stop);
                        entry.out_frame = stop;
                    } else {
                        entry.in_frame = start;
                        entry.out_frame = Math.max(frame, start);
                    }
                    const shown = spanOf(entry, info);
                    showFrame(edge === "in" ? shown.start : shown.stop);
                    paint();
                    if (settled) settle();
                },
                onFade(fraction, settled) {
                    const { last, fps, start, stop } = spanOf(entry, info);
                    const frame = Math.round(fraction * last);
                    const at = Math.min(stop, Math.max(start, frame));
                    entry.blend = fps > 0 && at < stop ? Math.round(((stop - at + 1) / fps) * 10) / 10 : 0;
                    paint();
                    if (settled) settle();
                },
                ...(lead ? {
                    onFadeIn(fraction, settled) {
                        const { last, fps, start, stop } = spanOf(entry, info);
                        const frame = Math.round(fraction * last);
                        const at = Math.min(stop, Math.max(start, frame));
                        const frames = at <= start ? 0 : at - start + 1;
                        entry.fade_in = fps > 0 ? Math.round((frames / fps) * 10) / 10 : 0;
                        paint();
                        if (settled) settle();
                    },
                } : {}),
                onSeek: (fraction) => {
                    hideFrame();
                    const { count, last } = spanOf(entry, info);
                    if (video?.duration) video.currentTime = fraction * (video.duration || 0);
                    else if (count) showFrame(Math.round(fraction * last));
                    paint();
                },
            });
            const railRow = el("div", "fbui-row panel");
            railRow.append(track.root);
            body.insertBefore(railRow, framesRow);

            const { start, stop, fps, count } = spanOf(entry, info);
            const maxSec = fps > 0 ? count / fps : 0;
            const inField = el("div", "fbui-field");
            const outField = el("div", "fbui-field");
            inn = makeScrub({
                value: fps > 0 ? start / fps : 0, min: 0, max: maxSec, step: 0.1, fineStep: 0.01, decimals: 1, unit: "s",
                title: "In point, in seconds",
                onChange: (value) => {
                    writeIn(entry, value);
                    showFrame(spanOf(entry, info).start);
                    paint();
                },
                onSettle: settle,
            });
            out = makeScrub({
                value: fps > 0 ? (stop + 1) / fps : 0, min: 0, max: maxSec, step: 0.1, fineStep: 0.01, decimals: 1, unit: "s",
                title: "Out point, in seconds",
                onChange: (value) => {
                    writeOut(entry, value);
                    showFrame(spanOf(entry, info).stop);
                    paint();
                },
                onSettle: settle,
            });
            const fadeField = el("div", "fbui-field");
            fade = makeScrub({
                value: entry.blend, min: 0, max: fps > 0 ? (stop - start + 1) / fps : 1000,
                step: 0.1, fineStep: 0.1, decimals: 1, unit: "s",
                title: "How long this clip fades, in seconds",
                onChange: (value) => {
                    const span = spanOf(entry, info);
                    const room = span.fps > 0 ? (span.stop - span.start + 1) / span.fps : value;
                    entry.blend = Math.min(room, Math.max(0, value));
                    paint();
                },
                onSettle: settle,
            });
            inField.append(inn.root);
            outField.append(out.root);
            fadeField.append(fade.root);
            const framesLabel = el("span", "fbui-label", "Time");
            framesLabel.title = "In and out points, in seconds";
            const frames = el("div", "fbui-control");
            const fields = [el("span", "fbui-sep", "In"), inField, el("span", "fbui-sep", "·"), el("span", "fbui-sep", "Out"), outField];
            if (lead) {
                const fadeInField = el("div", "fbui-field");
                fadeIn = makeScrub({
                    value: entry.fade_in || 0, min: 0, max: fps > 0 ? (stop - start + 1) / fps : 1000,
                    step: 0.1, fineStep: 0.1, decimals: 1, unit: "s",
                    title: "Seconds this clip fades in from black, picture and audio",
                    onChange: (value) => {
                        writeFadeIn(entry, value);
                        paint();
                    },
                    onSettle: settle,
                });
                fadeInSep.title = fadeIn.root.title;
                fadeInField.append(fadeIn.root);
                fields.push(el("span", "fbui-sep", "·"), fadeInSep, fadeInField);
            }
            fields.push(el("span", "fbui-sep", "·"), fadeSep, fadeField);
            frames.append(...fields);
            framesRow.append(framesLabel, frames);
            framesRow.hidden = caption.hidden = false;
            paint();
        }

        videoInfo(entry.file, source).then((info) => {
            if (!dialog.overlay.isConnected) return;
            mount(info);
        });
    }

    function valueRow(entry) {
        const box = el("div", "fbnodes-clip-values");
        box.addEventListener("pointerdown", (event) => event.stopPropagation());
        const trim = button("Trim", {
            icon: ICONS.scissors,
            title: "Open the trim editor",
            onClick: () => openTrimEditor(entry),
        });
        trim.classList.toggle("primary", entry.trim === true || (isLead(entry) && Number(entry.fade_in) > 0));
        const info = readyOf(entry);
        if (latentFile(entry.file) && !info?.preview) {
            trim.disabled = true;
            trim.title = "No matching video for the trim viewer. Use the In and Out controls.";
        }
        const span = info ? spanOf(entry, info) : null;
        const fps = span?.fps || 0;
        const inSec = fps > 0 ? span.start / fps : 0;
        const outSec = fps > 0 ? (span.stop + 1) / fps : 0;
        const maxSec = fps > 0 ? span.count / fps : 0;
        const field = (label, scrub) => {
            const wrap = el("label", "fbnodes-clip-field");
            wrap.append(el("span", "", label), scrub.root);
            return wrap;
        };
        const inn = makeScrub({
            value: inSec, min: 0, max: maxSec || 0, step: 0.1, fineStep: 0.01, decimals: 1, unit: "s",
            title: "Drag sideways to move the first frame",
            onChange: (value) => writeIn(entry, value),
            onSettle: () => { normalize(entry, readyOf(entry)); list.changed(); },
        });
        const out = makeScrub({
            value: outSec, min: 0, max: maxSec || 0, step: 0.1, fineStep: 0.01, decimals: 1, unit: "s",
            title: "Drag sideways to move the last frame",
            onChange: (value) => writeOut(entry, value),
            onSettle: () => { normalize(entry, readyOf(entry)); list.changed(); },
        });
        const fadeMax = fps > 0 ? Math.max(entry.blend, (span.stop - span.start + 1) / fps) : 60;
        const fade = makeScrub({
            value: entry.blend, min: 0, max: fadeMax,
            step: 0.1, fineStep: 0.1, decimals: 1, unit: "s",
            title: fadeWord(entry) === "Fade" ? "Seconds this clip fades to black" : "Seconds this clip crossfades into the next",
            onChange: (value) => writeFade(entry, value),
            onSettle: () => list.changed(),
        });
        const fadeField = field(fadeWord(entry), fade);
        fadeField.classList.add("fade");
        box.append(trim, field("In", inn), field("Out", out), fadeField);
        const key = `${entry.source}|${entry.file}`;
        if (!infoCache.has(key)) videoInfo(entry.file, entry.source).then(() => list.refresh());
        return box;
    }

    const list = itemList({
        title: "Clips",
        empty: "No clips yet. Add clips to stack some.",
        label: clipLabel,
        tooltip: clipTooltip,
        preview: entry => {
            if (!latentFile(entry.file)) return clipPreview(entry);
            const video = readyOf(entry)?.preview;
            const still = previewUrl(entry.file);
            return video ? { url: previewUrl(video), video: true, still } : { url: still };
        },
        extra: valueRow,
        footer: [add, clear],
        onChange: save,
    });

    mountCard(node, {
        minWidth: NODE_WIDTH,
        rows: [
            { widget: "source_mode", label: "Source", kind: "segment" },
            { widget: "video_vae", label: "Video VAE", kind: "select", when: latentMode },
            { widget: "audio_vae", label: "Audio VAE", kind: "select", when: latentMode },
            { widget: "saved_overlaps", label: "Saved overlaps", when: latentMode },
            { widget: "audio_fade", label: "Audio fade", suffix: "s", when: latentMode },
            { panel: () => ({ element: list.element }), grow: true, height: LIST_HEIGHT },
        ],
    });

    helpBadge(node, [
        "H3 latents decodes each saved shot with the selected VAEs. Add clips opens the latent browser. Existing video rows use their matching .latent files.",
        "Saved overlaps counts shared frames once when adjacent shots match a Before or After link. Use full clips without Trim H3 Overlap+.",
        "Audio fade crossfades within that overlap. Blend softens the picture. For unrelated shots, set Blend to create an overlap for both tracks.",
        "A matching video enables visual trimming. In and Out also work with standalone latents.",
    ]);

    const widen = () => {
        const width = node.size?.[0] ?? 0;
        if (width < NODE_WIDTH) node.setSize?.([NODE_WIDTH, node.size?.[1] ?? 420]);
    };
    const load = (raw) => list.set(parseClips(raw).map((entry) => clipOf(entry, fallbackBlend())));
    chainCallback(node, "onConfigure", () => {
        load(listWidget.value);
        widen();
    });
    load(listWidget.value);
    widen();
}

const CSS_ID = "fbnodes-clip-edit-css";
if (!document.getElementById(CSS_ID)) {
    const style = document.createElement("style");
    style.id = CSS_ID;
    style.textContent = `
.fbnodes-list .item:has(.fbnodes-clip-values){height:36px;padding-right:4px}
.fbnodes-list .item:has(.fbnodes-clip-values) .name{flex:0 1 auto;min-width:0;max-width:32%}
.fbnodes-clip-values{flex:none;display:flex;align-items:center;gap:10px;margin-left:10px}
.fbnodes-clip-values .fbui-btn{min-width:96px;height:26px;padding:0 14px;font-size:12px;background:#101317;box-shadow:inset 0 0 0 1px #323a45;color:#f5f7f9}
.fbnodes-clip-values .fbui-btn.primary{background:#1e3950;box-shadow:inset 0 0 0 1px #4299e1;color:#dbeafe}
.fbnodes-clip-field{display:flex;align-items:center;gap:5px;color:#959ca4;font:600 10px system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase}
.fbnodes-clip-field.fade > span{flex:none;width:52px;text-align:right}
.fbnodes-clip-field .fbui-scrub{width:74px;flex:none;height:22px;background:#101317;border-radius:6px}
.fbnodes-clip-field .fbui-scrub-step{display:none}
.fbnodes-trim{display:flex;flex-direction:column;gap:8px;width:min(656px, 88vw);padding-top:4px}
.fbnodes-trim .fbui-stage{height:min(520px, 58vh)}
.fbnodes-trim .fbui-row.panel{height:28px}
.fbui-range-fade{position:absolute;top:10px;height:5px;pointer-events:none;background:linear-gradient(90deg, transparent, #e0a040)}
.fbui-range-fade.in{background:linear-gradient(90deg, #e0a040, transparent)}
.fbui-range-edge.fade{top:1px;height:8px;background:#e0a040}
`;
    document.head.append(style);
}

app.registerExtension({
    name: "FBnodes.ClipStitcher",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        hideInputsInDef(nodeData, ["source_folder", "clip_list", "clip_duration", "blend_duration",
            "source_mode", "video_vae", "audio_vae", "saved_overlaps", "audio_fade"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            setupNode(this);
        });
    },
});
