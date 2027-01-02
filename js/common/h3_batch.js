// The serialized list holds draft paths, timeline order and requested retakes.
// Approvals come from disk, including after a cancellation or browser restart.
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { mountCard } from "../fbui/card.js";
import { isGroupHeader } from "../fbui/card_math.js";
import { notifyChange, toast } from "../fbui/comfy.js";
import { button, helpBadge, ICONS, segmented } from "../fbui/controls.js";
import { chainCallback, el } from "../fbui/dom.js";
import { confirm, modalOpen, openViewer } from "../fbui/modal.js";
import { T, themePackElement } from "../fbui/theme.js";
import { makeScrub, scrubSteps } from "../fbui/scrub.js";
import { findWidget, hideInputsInDef, hideWidget, widgetLinked } from "../fbui/widgets.js";
import { previewUrl, getMediaRoots } from "../path_browser.js";
import { clipLabel, clipTooltip, parseClips, pickClips } from "./clips.js";
import { projectControl } from "./h3_projects.js";
import { itemList } from "./item_list.js";
import { inspectLatent } from "./latent_inspector.js";
import { mediaPreview, openInSystemPlayer } from "./load_plus.js";

export const stitchQualitySetting = {
    id: "FBnodes.H3StitchQuality",
    category: ["FBnodes", "MiniMax H3 Batch Upscaler+", "Stitch quality"],
    name: "Stitch quality",
    type: "combo",
    options: ["Draft", "Standard", "Final"],
    defaultValue: "Standard",
    tooltip: "New nodes start with this preset. Draft and Standard use H.264 at CRF 23 and 16. Final uses 10-bit H.265 4:2:2 at CRF 12.",
};

function defaultQuality() {
    const value = app.ui.settings.getSettingValue(stitchQualitySetting.id);
    return stitchQualitySetting.options.includes(value) ? value : stitchQualitySetting.defaultValue;
}

// Change only the submitted copy. No edits to the user's selected run mode,
// and no other output nodes should run when a pass or stitch button is clicked.
async function queueBatch(node, overrides) {
    const { workflow, output } = await app.graphToPrompt();
    const ids = Object.keys(output).filter(id => id.split(":").at(-1) === String(node.id)
        && output[id].class_type === "MiniMaxH3BatchUpscalerPlus");
    const id = node.graph === app.rootGraph ? String(node.id) : ids.length === 1 ? ids[0] : null;
    if (!id || !ids.includes(id)) throw new Error("Could not identify this batch node in the active workflow.");
    const batch = output[id];
    const inputs = { ...batch.inputs, ...overrides };
    const prompt = { workflow, output: { ...output, [id]: { ...batch, inputs } } };
    // Direct submissions bypass Run's queue options. Without previewMethod
    // Comfy falls back to the server default, which can disable the sampler callback.
    const previewMethod = app.ui?.settings?.getSettingValue?.("Comfy.Execution.PreviewMethod");
    return api.queuePrompt(0, prompt, { partialExecutionTargets: [id], previewMethod });
}

async function takeRequest(project, file, stage, select) {
    const response = await api.fetchApi("/fbnodes/h3-batch/takes", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project, file, stage, select }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
}

// Auto popovers close when the viewer opens. Keep this one underneath the
// viewer so the same take is still in reach after comparing videos.
function takeDropdown(anchor, content) {
    const menu = el("div", "fbui-pop");
    menu.popover = "manual";
    themePackElement(menu, anchor);
    menu.style.cssText = "inset:auto;margin:0;padding:6px;max-width:95vw;max-height:80vh;overflow:auto";
    menu.append(content);
    const events = new AbortController();
    const close = () => {
        events.abort();
        menu.remove();
    };
    document.addEventListener("pointerdown", event => {
        if (!modalOpen() && !menu.contains(event.target)) close();
    }, { capture: true, signal: events.signal });
    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && !modalOpen()) {
            event.stopPropagation();
            close();
        }
    }, { capture: true, signal: events.signal });
    menu.addEventListener("keydown", event => event.stopPropagation());
    document.body.append(menu);
    menu.showPopover();
    const box = anchor.getBoundingClientRect();
    const top = box.bottom + 4;
    menu.style.left = Math.max(4, Math.min(box.left, window.innerWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top = Math.max(4, top + menu.offsetHeight < window.innerHeight
        ? top : box.top - menu.offsetHeight - 4) + "px";
    return close;
}

const TAKE_WIDTH = 88;

// Both columns use the source take number. Each source has its own
// sequence of Pass 2 versions, stored underneath the Pass 1 directory.
function takeLabel(path) {
    const parts = path.split(/[\\/]/);
    const version = parts.at(-2)?.match(/^pass2_(\d+)$/);
    const source = parts.at(version ? -3 : -2)?.match(/^pass1_(\d+)$/);
    if (!source) return "Approved";
    const suffix = version && Number(version[1]) > 1 ? " v" + Number(version[1]) : "";
    return "Take #" + Number(source[1]) + suffix;
}

function generationBlock(entry, stage, state) {
    if (entry.enabled === false) return "Enable this clip first";
    if (state.error) return state.error;
    if (stage === 2 && !state[1]) return "Generate Pass 1 first";
    if (state.missing?.includes(stage)) return "Upscale keystone " + state.keystone + " to Pass " + stage + " first";
    return "";
}

// Some browsers accept the AAC track of an HEVC file but decode no video.
function canPlayStitch(url) {
    return new Promise(resolve => {
        const probe = document.createElement("video");
        const finish = playable => {
            probe.onloadeddata = probe.onerror = null;
            probe.removeAttribute("src");
            probe.load();
            resolve(playable);
        };
        probe.onloadeddata = () => finish(probe.videoWidth > 0);
        probe.onerror = () => finish(false);
        probe.preload = "auto";
        probe.src = url;
    });
}

function batchList(node, card) {
    let project, serialized, pending, running, lastFiles, mode, job, selecting, closeMenu;
    let movies = {};
    const approvals = new Map();
    const add = button("Add clips", { icon: ICONS.folder, grow: true, onClick: async () => {
        if (!node.properties._browsePath) node.properties._browsePath = (await getMediaRoots()).output;
        pickClips(node, list.entries, added => {
            for (const entry of added) {
                if (!list.entries.some(item => item.file === entry.file)) list.entries.push(entry);
            }
            list.changed();
        }, true);
    } });
    card.reloadProject = reload;
    card.batchBusy = () => !!(job || running || selecting);
    const clear = button("Clear list", { grow: true, onClick: async () => {
        if (!list.entries.length || !await confirm({ title: "Clear list", message: "Remove all drafts from this list? Saved takes stay on disk.", confirmText: "Clear" })) return;
        list.entries.length = 0;
        list.changed();
    } });
    const playMovie = path => openViewer([mediaPreview(path, "output")], 0, { source: card.root });
    async function playStitch(stage) {
        const path = movies[stage];
        if (!path) return;
        if (/Stitch_Pass[12]_Final_/i.test(path)) {
            const playable = await canPlayStitch(previewUrl(path, "output"));
            if (path !== movies[stage] || !card.root.isConnected) return;
            if (!playable) return openInSystemPlayer(path);
        }
        playMovie(path);
    }
    const columns = el("div");
    columns.style.cssText = "display:flex;gap:4px";
    const summary = el("div");
    summary.style.cssText = `display:flex;flex:none;align-items:center;gap:4px;padding:6px 30px 6px 10px;
        border-top:1px solid ${T.plateEdge}`;
    const label = el("span", "fbui-section", "Stitch clips");
    label.style.cssText = "flex:1;gap:2px;white-space:nowrap";
    const quality = el("select", "fbui-select");
    quality.style.cssText = "height:22px;flex:0 1 100px;margin-right:4px;font-size:11px;padding:0 19px 0 6px;background-position:right 5px center";
    quality.setAttribute("aria-label", "Stitch quality");
    quality.title = stitchQualitySetting.tooltip;
    for (const name of stitchQualitySetting.options) quality.append(el("option", "", name));
    quality.addEventListener("change", () => card.setWidget("stitch_quality", quality.value));
    summary.append(label, quality);
    const controls = [1, 2].map(stage => {
        const heading = el("span", "title", "Pass " + stage);
        heading.style.cssText = `flex:none;width:${TAKE_WIDTH}px;text-align:center;margin-right:24px`;
        columns.append(heading);
        const stitch = button("Stitch", { small: true, icon: ICONS.scissors, onClick: () => submit(stage) });
        stitch.style.width = TAKE_WIDTH + "px";
        const play = button("", { small: true, icon: ICONS.play, title: "Play latest Pass " + stage + " stitch",
            onClick: () => playStitch(stage) });
        summary.append(stitch, play);
        return { stage, stitch, play };
    });

    function updateCuts() {
        const enabled = list.entries.filter(entry => entry.enabled !== false);
        for (const { stage, stitch, play } of controls) {
            const ready = enabled.length > 0 && enabled.every(entry => approvals.get(entry.file)?.[stage]);
            stitch.disabled = !ready || !!running || !!job || !!selecting;
            stitch.title = ready ? "Stitch approved Pass " + stage + " clips" :
                "Approve Pass " + stage + " for all enabled clips first";
            stitch.classList.toggle("primary", !!job && !job.file && job.stage === stage);
            play.disabled = !movies[stage];
        }
    }

    async function submit(stage, file) {
        if (job || running || selecting) return;
        closeMenu?.();
        const current = job = { stage, file };
        updateCuts();
        list.refresh();
        const pass = "Pass " + stage;
        list.status("", file ? "Queued " + pass + " · " + clipLabel({ file }) : "Stitching " + pass + "…");
        try {
            const overrides = file ? {
                run_mode: pass, stitch: "Off",
                clip_list: JSON.stringify({ target: file, clips: list.entries }),
            } : { run_mode: "Stitch only", stitch: pass, audio_fade: 0.12 };
            const result = await queueBatch(node, overrides);
            current.id = result.prompt_id;
        } catch (error) {
            if (job !== current) return;
            job = null;
            updateCuts();
            list.refresh();
            list.status("error", error.message || "Could not queue the job.");
        }
    }

    function finishJob({ detail }) {
        if (!job?.id || detail?.prompt_id !== job.id) return;
        job = null;
        running = null;
        reload();
    }

    async function showTakes(anchor, entry, stage, state) {
        const path = state[stage];
        const redo = path && path === entry.redo?.[stage];
        const origin = project;
        const valid = () => project === origin && list.entries.includes(entry) && !running && !job;
        try {
            const takes = await takeRequest(origin, entry.file, stage);
            if (!valid() || !anchor.isConnected) return;
            const body = el("div");
            body.style.cssText = "display:flex;flex-direction:column;gap:4px;min-width:210px";
            const title = el("div", "fbui-section", "Pass " + stage + " · " + clipLabel(entry));
            title.style.cssText = "max-width:290px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
            body.append(title);
            const videos = takes.map(take => {
                const label = takeLabel(take.file);
                return { ...mediaPreview(take.file.replace(/\.latent$/i, ".mp4"), "output"), title: label };
            });
            const clearRedo = (switchTake) => {
                if (!entry.redo) return;
                // A stale retake flag must not mask a restored matching take.
                if (switchTake) delete entry.redo;
                else delete entry.redo[stage];
                list.changed();
            };
            for (const [index, take] of takes.entries()) {
                const current = take.file === path;
                const active = current && !redo;
                const row = el("div");
                row.style.cssText = "display:flex;gap:4px";
                const name = videos[index].title + (take.requeued && !active ? " · Requeued" : "");
                const choose = button(name, { icon: active ? ICONS.check : "", primary: active, grow: true,
                    title: active ? "Current take" : stage === 2 ? "Use this take and its Pass 1" : "Use this take",
                    onClick: async () => {
                        closeMenu();
                        if (!valid() || selecting) return;
                        selecting = true;
                        updateCuts();
                        list.refresh();
                        try {
                            if (!current) await takeRequest(origin, entry.file, stage, take.file);
                            if (valid()) clearRedo(!current);
                            await reload();
                        } catch (error) {
                            toast(error.message, { severity: "error" });
                        } finally {
                            selecting = false;
                            updateCuts();
                            list.refresh();
                        }
                    } });
                choose.style.justifyContent = "flex-start";
                row.append(choose, button("", { icon: ICONS.play, title: "Play " + name,
                    onClick: () => openViewer(videos, index, { source: card.root }) }));
                body.append(row);
            }
            const reason = generationBlock(entry, stage, state);
            if (reason) body.append(el("div", "", reason));
            const selected = !path || !!redo;
            const choice = button(path ? "Retake" : "Generate", {
                icon: selected ? ICONS.check : "", primary: selected,
                title: "Select this, then press ▶ to generate just this clip",
                onClick: () => {
                    closeMenu();
                    if (!valid() || selected) return;
                    entry.redo ??= {};
                    entry.redo[stage] = path;
                    list.changed();
                },
            });
            choice.style.justifyContent = "flex-start";
            body.append(choice);
            closeMenu?.();
            closeMenu = takeDropdown(anchor, body);
        } catch (error) {
            toast(error.message || "Could not load takes.", { severity: "error" });
        }
    }

    function clipInfo(entry) {
        const state = approvals.get(entry.file) ?? {};
        const recipe = button("", { icon: ICONS.info, small: true,
            title: state.error || "View draft, prompt, references and continuity", onClick: () => inspectLatent(entry.file, card.root) });
        if (state.error) recipe.style.color = T.dangerInk;
        return recipe;
    }

    function actions(entry) {
        const box = el("div");
        box.style.cssText = "display:flex;align-items:center;gap:4px";
        const state = approvals.get(entry.file) ?? {};
        for (const stage of [1, 2]) {
            const path = state[stage];
            const redo = path && path === entry.redo?.[stage];
            const busy = running?.file === entry.file && running.stage === stage;
            const generate = !path || !!redo;
            const choice = !path ? "Generate" : redo ? "Retake" : takeLabel(path);
            const pass = "Pass " + stage;
            const icon = busy ? ICONS.timer : redo ? ICONS.refresh : path ? ICONS.check : ICONS.file;
            const flag = button(choice, { small: true, icon, primary: !generate,
                title: pass + " · " + choice + " · Choose a take",
                onClick: () => showTakes(flag, entry, stage, state) });
            flag.style.width = TAKE_WIDTH + "px";
            flag.disabled = !!selecting || !!running || !!job || !approvals.has(entry.file);
            flag.setAttribute("aria-haspopup", "true");
            if (busy) flag.setAttribute("aria-busy", "true");
            else if (redo) Object.assign(flag.style, { color: T.warnInk, background: T.warnSoft });
            const reason = generate && generationBlock(entry, stage, state);
            const view = button("", { small: true, icon: ICONS.play,
                title: reason || (generate ? choice + " · " + pass : "Play " + pass + " · " + choice),
                onClick: () => generate ? submit(stage, entry.file) : playMovie(path.replace(/\.latent$/i, ".mp4")) });
            view.disabled = !!selecting || generate && (!!reason || !!running || !!job || !approvals.has(entry.file));
            box.append(flag, view);
        }
        return box;
    }

    const list = itemList({
        title: "Clip Name", empty: "Add H3 draft latents in playback order.",
        label: clipLabel, tooltip: clipTooltip,
        active: entry => running?.file === entry.file,
        preview: entry => ({ url: previewUrl(entry.file, entry.source) }),
        afterGrip: clipInfo, extra: actions, columns, summary, footer: [add, clear],
        onChange: entries => card.setWidget("clip_list", JSON.stringify(entries)),
    });

    function showWarning() {
        updateCuts();
        if (running || job) return;
        const stages = mode === "Both" ? [1, 2] : mode === "Pass 1" ? [1] : mode === "Pass 2" ? [2] : [];
        for (const entry of list.entries) {
            if (entry.enabled === false) continue;
            const row = approvals.get(entry.file);
            if (row?.error) return list.status("error", row.error);
            if (!row?.keystone || (row.key_index >= 0 && list.entries[row.key_index]?.enabled !== false)) continue;
            const missing = stages.find(i => row.missing.includes(i) && (!row[i] || entry.redo?.[i] === row[i]));
            if (missing) return list.status("warn", `Upscale keystone ${row.keystone} to Pass ${missing} first, or include it in this batch.`);
        }
        list.status("", "");
    }

    async function reload() {
        pending?.abort();
        const files = list.entries.map(e => e.file);
        lastFiles = JSON.stringify(files);
        const request = pending = new AbortController();
        if (!files.length) {
            list.status("", "");
            return;
        }
        try {
            const response = await api.fetchApi("/fbnodes/h3-batch/status", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ project, files, include_stitches: true }), signal: request.signal,
            });
            const data = await response.json();
            if (request.signal.aborted) return;
            if (!response.ok) throw new Error(data.error);
            movies = data.stitches;
            approvals.clear();
            files.forEach((key, i) => approvals.set(key, data.clips[i]));
            showWarning();
            list.refresh();
        } catch (error) {
            if (!request.signal.aborted) list.status("error", error.message || "Unable to read approvals.");
        }
    }

    function update({ detail }) {
        if (detail.project !== project || String(node.id) !== detail.node_id.split(":").at(-1)) return;
        if (detail.graph_id && (node.graph?.rootGraph ?? node.graph)?.id !== detail.graph_id) return;
        if (detail.status === "Warning") {
            toast(detail.message, { severity: "warn", life: 10000 });
            return;
        }
        if (detail.status === "Refresh") {
            running = null;
            reload();
        } else {
            closeMenu?.();
            running = detail;
            list.status("", [detail.status, "Pass " + detail.stage, clipLabel(detail), "Seed " + detail.seed].join(" · "));
        }
        updateCuts();
        list.refresh();
    }
    const ending = ["execution_success", "execution_error", "execution_interrupted"];
    for (const type of ending) api.addEventListener(type, finishJob);
    api.addEventListener("fbnodes.h3_batch", update);
    chainCallback(node, "onRemoved", () => {
        pending?.abort();
        closeMenu?.();
        api.removeEventListener("fbnodes.h3_batch", update);
        for (const type of ending) api.removeEventListener(type, finishJob);
    });
    chainCallback(node, "onExecuted", message => {
        const result = message?.h3_batch?.[0];
        if (!result || result.project !== project) return;
        running = null;
        if (result.movie) job = null;
        reload();
        if (result.warning) toast(result.warning, { severity: "warn", life: 10000 });
        toast(result.movie ? "Stitch saved. Press play beside Stitch to watch it." :
            result.generated ? "Approved takes saved to " + project : "All selected takes are already approved.");
    });
    return { element: list.element, sync(values) {
        if (card.applyingProject) return;
        mode = values.run_mode;
        quality.value = values.stitch_quality ?? "Standard";
        quality.disabled = widgetLinked(node, "stitch_quality");
        const changedProject = project !== values.project;
        if (changedProject) {
            project = values.project;
            approvals.clear();
            running = null;
            job = null;
            movies = {};
        }
        if (serialized !== values.clip_list || changedProject) {
            closeMenu?.();
            serialized = values.clip_list;
            list.set(parseClips(serialized));
            if (changedProject || lastFiles !== JSON.stringify(list.entries.map(e => e.file))) {
                approvals.clear();
                reload();
            }
        }
        showWarning();
    } };
}

function passRow(stage) {
    const widgets = ["megapixels", "steps", "denoise"].map(name => name + "_" + stage);
    return { widgets, group: "passes", label: "Pass " + stage, control(node, card) {
        const element = el("div", "fbui-field");
        const fields = widgets.map((name, i) => {
            const widget = findWidget(node, name);
            const field = el("div", "fbui-field");
            const label = ["Target", "Steps", "Denoise"][i];
            const scrub = makeScrub({
                value: widget.value, min: widget.options.min, max: widget.options.max,
                ...scrubSteps(widget.options, i !== 1), title: label, unit: i === 0 ? "MP" : "",
                onChange: value => card.setWidget(name, value, { settle: false }), onSettle: notifyChange,
            });
            field.append(scrub.root);
            if (i) element.append(el("span", "fbui-sep", label));
            element.append(field);
            return values => {
                field.classList.toggle("linked", widgetLinked(node, name));
                scrub.set(values[name]);
            };
        });
        return { element, sync: values => fields.forEach(sync => sync(values)) };
    } };
}

export function registerBatch(nodeType, nodeData, singleRows) {
    const modes = ["Pass 1", "Both", "Pass 2"];
    const options = [
        { group: "passes", label: "Upscale passes" },
        passRow(1), passRow(2),
        ...singleRows.filter(row => row.group === "presets"
            && !["steps", "denoise"].includes(row.widget) && !row.pair?.includes("seed")),
        { widget: "attach_workflow", group: "presets", label: "Attach Workflow",
            title: "Keep the original workflow in each new video. Drag it into ComfyUI to reopen the workflow. Stitches use the first enabled clip." },
        ...singleRows.filter(row => ["models", "upsamplers"].includes(row.group)),
    ];
    const rows = [
        { widgets: ["project"], label: "Project", control: (node, card) => projectControl(node, card, nodeData.input) },
        { widgets: ["run_mode"], label: "Run", control(node, card) {
            const picker = segmented(modes.map(value => ({ value })), { onPick: value => card.setWidget("run_mode", value) });
            return { element: picker.root, sync: values => picker.set(values.run_mode) };
        } },
        { pair: ["preview", "review"], label: "Preview", sep: "Review",
            title: "Preview shows sampling progress. Review lets you approve each finished clip." },
        { widget: "timeout", label: "Timeout", suffix: "s", when: v => !!v.review,
            info: ["Timeout stops the batch and keeps earlier approvals. Set 0 to wait indefinitely."] },
        { group: "options", label: "Options" },
        ...options.map(row => isGroupHeader(row) ? { ...row, inGroup: "options" } : row),
        { panel: batchList, widgets: ["clip_list", "stitch_quality"], height: 258, grow: true },
    ];
    const hidden = ["stitch", "audio_fade"];
    hideInputsInDef(nodeData, [...hidden, ...rows.flatMap(row => row.pair ?? row.widgets ?? (row.widget ? [row.widget] : []))]);
    chainCallback(nodeType.prototype, "onNodeCreated", function () {
        this.properties ??= {};
        this.properties.fbui_open_passes ??= true;
        const quality = findWidget(this, "stitch_quality");
        quality.value = defaultQuality();
        for (const name of hidden) hideWidget(findWidget(this, name));
        chainCallback(this, "onConfigure", () => {
            if (quality.value === "Default") quality.value = defaultQuality();
            const mode = findWidget(this, "run_mode");
            const stitch = findWidget(this, "stitch");
            if (mode.value === "Stitch only") mode.value = stitch.value === "Pass 2" ? "Pass 2" : "Pass 1";
            stitch.value = "Off";
            findWidget(this, "audio_fade").value = 0.12;
        });
        mountCard(this, { minWidth: 540, rows });
        helpBadge(this, [
            "Click the project name to open a saved project or create one from this node. Update project saves settings and the draft list. The refresh button reloads takes and stitches.",
            "Add draft latents and drag them into playback order. Click the info icon to check the saved prompt and references.",
            "Run Pass 1 first or Both for two passes. Pass 2 refines the approved first pass. Include each keystone so it can run before its children.",
            "Preview shows sampling progress using your latent preview settings. Turn it off to skip preview decoding for this node.",
            "Review each take before saving. Requeue retries just this clip with a new seed. With Review off, takes are accepted automatically.",
            "Press ▶ beside Generate or Retake to run just that clip. Run also includes retakes for the chosen passes.",
            "Press ▶ beside a take number to play it. Click the number to select a different take or Retake.",
            "Pass 2 follows the selected Pass 1 take. Generate creates its first upscale. Later versions of that take show v2, v3 and so on.",
            "Stitch quality applies to both passes. Final saves 10-bit H.265 4:2:2. If the browser cannot play it, ▶ opens the system player.",
            "Click Stitch under a pass to join enabled clips in list order. The play button beside it opens that pass’s latest cut.",
        ]);
    });
}
