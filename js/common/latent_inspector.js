// Load Latent+ reads the file header on selection. Nothing from this panel is serialized.
import { api } from "../../../scripts/api.js";
import { button, ICONS } from "../fbui/controls.js";
import { chainCallback, el } from "../fbui/dom.js";
import { toast } from "../fbui/comfy.js";
import { clipLabel } from "./clips.js";
import { openModal, openViewer } from "../fbui/modal.js";
import { RADIUS, ROW_GAP, ROW_HEIGHT, T } from "../fbui/theme.js";
import { mediaFileUrl } from "../path_browser.js";
import { mediaPreview, videoOpenButton } from "./load_plus.js";
import { stem } from "./model_paths.js";

function caption(text) {
    const line = el("div", "fbui-caption", text);
    line.title = text;
    return line;
}

function addStack(root, title, rows) {
    if (!rows.length) return;
    const list = el("div");
    list.style.cssText = `display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));
        gap:4px;max-height:${ROW_HEIGHT * 5 + 16}px;overflow:auto;overscroll-behavior:contain`;
    const multiple = title === "LoRAs" && rows.some(row => row.kind !== "A");
    for (const { path, kind, strength, active } of rows) {
        const enabled = active && strength !== 0;
        const tag = el("div");
        tag.style.cssText = `display:flex;align-items:center;gap:6px;padding:0 7px;height:${ROW_HEIGHT}px;
            min-width:0;border-radius:${RADIUS}px;background:${enabled ? T.lit : T.plate};
            color:${enabled ? T.litInk : T.label}`;
        const prefix = kind && (multiple || title === "RefMods") ? kind + " · " : "";
        const name = el("span", "", prefix + stem(path));
        name.style.cssText = "flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis";
        const weight = strength == null ? "?" : strength.toFixed(2);
        tag.title = prefix + path + " · " + weight + (enabled ? "" : " (disabled)");
        tag.append(name, el("strong", "", enabled ? weight : "Off"));
        list.append(tag);
    }
    root.append(el("div", "fbui-section", title + " · " + rows.length), list);
}

function addMedia(root, path, data) {
    const refs = data.references;
    if ((!data.cover || data.video_preview) && !refs.length) return;
    const url = mediaFileUrl(path);
    const items = [];
    if (data.cover && !data.video_preview) items.push({ title: "Cover", url });
    for (const name of refs) {
        if (name.includes("audio_")) continue;
        const [kind, number] = name.split("_");
        const title = (kind === "video" ? "Video " : "Image ") + number;
        items.push({ title, url: url + "&reference=" + encodeURIComponent(name) });
    }
    root.append(el("div", "fbui-section", refs.length ? "References · " + refs.length : "Thumbnail"));
    if (items.length) {
        const grid = el("div");
        grid.style.cssText = `display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));
            gap:${ROW_GAP}px;max-height:278px;overflow:auto;overscroll-behavior:contain`;
        items.forEach((item, index) => {
            const tile = button("", { title: item.title, onClick: () => openViewer(items, index, { source: root }) });
            tile.style.cssText = "flex-direction:column;height:auto;padding:0;gap:3px;min-width:0";
            const stage = el("div", "fbui-stage");
            stage.style.height = "106px";
            const img = el("img");
            img.alt = item.title;
            img.loading = "lazy";
            img.style.cssText = "width:100%;height:100%;object-fit:contain";
            img.addEventListener("error", () => {
                stage.replaceChildren(el("span", "", "Unavailable"));
                tile.disabled = true;
            });
            img.src = item.url;
            stage.append(img);
            tile.append(stage, caption(item.title));
            grid.append(tile);
        });
        root.append(grid);
    }
    const sound = refs.filter(name => name.includes("audio_")).map(name =>
        name.replace("video_audio_", "Video audio ").replace("audio_", "Audio "));
    if (sound.length) {
        const line = el("div", "", sound.join(" · "));
        line.style.color = T.label;
        root.append(line);
    }
}

function addPlayer(content, path) {
    const stage = el("div", "fbui-stage");
    stage.style.cssText = "height:164px;flex:none";
    const item = mediaPreview(path, "output");
    const video = el("video");
    Object.assign(video, { controls: true, loop: true, playsInline: true, preload: "metadata",
        poster: item.fallback, src: item.url });
    video.addEventListener("error", () => { video.controls = false; });
    const tools = el("div", "fbui-stage-tools");
    tools.append(videoOpenButton(() => {
        video.pause();
        openViewer([item], 0, { source: stage });
    }));
    stage.append(video, tools);
    content.append(stage);
}

export async function inspectLatent(path, source) {
    try {
        const response = await api.fetchApi("/fbnodes/path-browser/latent-info?" + new URLSearchParams({ path }));
        if (!response.ok) throw new Error();
        const body = el("div");
        body.style.cssText = `display:flex;flex-direction:column;gap:${ROW_GAP}px;min-width:0;width:100%`;
        showContents(body, path, await response.json());
        openModal({ body, title: clipLabel({ file: path }), width: 560, source,
            onClose: () => body.querySelector("video")?.pause() });
    } catch {
        toast("Could not open the latent recipe.", { severity: "warn" });
    }
}

export function showContents(root, path, data) {
    const content = document.createDocumentFragment();
    if (data.video_preview) addPlayer(content, data.video_preview);
    const info = data.details.minimax ?? data.details.video;
    const summary = [data.conditioning.toUpperCase()];
    if (info) summary.push(`${info.width} × ${info.height}`, info.frame_count + " frames", Number(info.fps.toFixed(3)) + " fps");
    if (summary.some(Boolean)) content.append(caption(summary.filter(Boolean).join(" · ")));
    if (data.model) {
        const model = el("div", "", "Model · " + stem(data.model));
        model.title = data.model;
        model.style.cssText = `color:${T.label};white-space:nowrap;overflow:hidden;text-overflow:ellipsis`;
        content.append(model);
    }
    for (const [role, label] of [["keystone", "Keystone"], ["before", "Before"], ["after", "After"]]) {
        const source = data.continuity?.[role];
        const held = role === "before" ? data.continuity?.head : role === "after" ? data.continuity?.tail : 0;
        const redraw = role === "before" ? data.continuity?.head_redraw : data.continuity?.tail_redraw;
        const timing = redraw ? held + " held · redraw " + redraw.toLowerCase() : held + " frames";
        if (source) content.append(caption(label + " · " + source + (held ? " · " + timing : "")));
    }
    for (const prompt of data.prompts) {
        const area = el("textarea", "fbui-text");
        area.readOnly = true;
        area.value = prompt.text;
        const label = prompt.label + (prompt.slot === "A" ? "" : " · " + prompt.slot);
        area.setAttribute("aria-label", label);
        area.style.cssText = `padding:8px;height:${prompt.label === "Negative" ? 65 : 158}px;resize:none;overscroll-behavior:contain`;
        area.addEventListener("pointerdown", event => event.stopPropagation());
        area.addEventListener("keydown", event => event.stopPropagation());
        content.append(el("div", "fbui-section", label), area);
    }
    addStack(content, "LoRAs", data.loras);
    addStack(content, "RefMods", data.refmods);
    if (!data.prompts.length && !data.loras.length && !data.refmods.length) {
        content.append(caption("No saved prompt, LoRAs or RefMods"));
    }
    addMedia(content, path, data);
    root.replaceChildren(content);
}

export function latentInspectorRow() {
    let height = ROW_HEIGHT;
    return { height: () => height, panel(node, card) {
        const element = el("div");
        element.style.cssText = `display:flex;flex-direction:column;gap:${ROW_GAP}px`;
        const content = el("div");
        content.style.display = "contents";
        const header = el("div");
        header.style.cssText = "display:flex;align-items:center;justify-content:space-between";
        const title = el("div", "fbui-section", "Latent contents");
        const reload = button("", { icon: ICONS.refresh, small: true, title: "Refresh latent contents",
            onClick: () => inspect(path) });
        header.append(title, reload);
        element.append(header, content);
        let path, pending, initialized = false;
        const observer = new ResizeObserver(() => {
            const next = element.offsetHeight;
            if (!next || card.disposed) return;
            const byHand = initialized;
            if (!path || content.childElementCount) initialized = true;
            if (next === height) return;
            height = next;
            if (byHand) card.refreshByHand();
            else card.refresh();
        });
        observer.observe(element);
        chainCallback(node, "onRemoved", () => {
            content.querySelector?.("video")?.pause();
            observer.disconnect();
            pending?.abort();
        });
        async function inspect(next) {
            pending?.abort();
            path = next;
            reload.disabled = !path;
            title.textContent = path === null ? "File path connected" : "Latent contents";
            content.querySelector?.("video")?.pause();
            content.replaceChildren();
            if (!path) return;
            const request = pending = new AbortController();
            title.textContent = "Reading latent…";
            try {
                const response = await api.fetchApi("/fbnodes/path-browser/latent-info?" + new URLSearchParams({ path }),
                    { signal: request.signal, cache: "no-store" });
                if (!response.ok) {
                    if (!request.signal.aborted) title.textContent = response.status === 404 ? "Latent file not found" : "Cannot preview this latent";
                    return;
                }
                const data = await response.json();
                if (request.signal.aborted) return;
                showContents(content, path, data);
                title.textContent = "Latent contents";
            } catch {
                if (!request.signal.aborted) title.textContent = "Latent preview unavailable";
            }
        }
        return { element, sync(values) {
            const linked = node.inputs?.some(input => input.name === "file_path" && input.link != null);
            const next = linked ? null : values.file_path === "(none)" ? "" : String(values.file_path ?? "").trim();
            if (next !== path) inspect(next);
        } };
    } };
}
