// The source plumbing shared by the Load+ nodes (Load Image+, Load Video+,
// Load Audio+). The node's file widget holds the picked file: relative to
// the input or output folder (source_folder says which), or an absolute path
// picked anywhere on disk. Its option list is one folder, never its
// subfolders: the one last browsed, else the current file's. Each node keeps
// node._fb = { card, reload(value) }.
import { api } from "../../../scripts/api.js";
import { createFileBrowserModal } from "../file_browser.js";
import { basenameOf, classifySelection, getMediaRoots, isAbsolutePath, isVideoFile, previewUrl, stripAnnotation } from "../path_browser.js";
import { ICONS } from "../fbui/controls.js";
import { chainCallback } from "../fbui/dom.js";
import { modalOpen, openViewer } from "../fbui/modal.js";
import { findWidget } from "../fbui/widgets.js";

export const NONE = "(none)";
export const BLANK = "(blank)";

// Basenames for a source list; a repeated name gets " (2)", " (3)".
const labelCache = new WeakMap();
export function sourceLabel(value, values) {
    let labels = labelCache.get(values);
    if (!labels) {
        labels = new Map();
        const used = new Map();
        for (const item of values) {
            const base = item === NONE || item === BLANK ? item : basenameOf(item) || item;
            const count = (used.get(base) ?? 0) + 1;
            used.set(base, count);
            labels.set(item, count > 1 ? `${base} (${count})` : base);
        }
        labelCache.set(values, labels);
    }
    return labels.get(value) ?? basenameOf(value);
}

// loadPlus({ widget, navKind, allowedTypes, accepts, sentinels, uploadType })
//   widget       the file widget's name ("image", "video", "audio")
//   navKind      what the file browser and the file list show
//   accepts      (value) => bool, keeps only the node's own files from a listing
//   sentinels    the values that are not files, first in the list
export function loadPlus({ widget, navKind = "media", allowedTypes, accepts = () => true, sentinels = [NONE, BLANK] }) {
    const isFile = (value) => Boolean(value) && !sentinels.includes(value);
    const sourceFolder = (node) => findWidget(node, "source_folder")?.value || "input";
    const current = (node) => stripAnnotation(findWidget(node, widget)?.value);

    // The dropdown reads this list. It is not enumerable, so a workflow draft
    // never stores the folder: the saved widget value is the one chosen file.
    function publishValues(target, values) {
        Object.defineProperty(target.options, "values", {
            configurable: true,
            enumerable: false,
            writable: true,
            value: values,
        });
    }

    function setOptions(node, files, preferred) {
        const target = findWidget(node, widget);
        const values = [...sentinels, ...files.filter((file) => isFile(file) && accepts(file))];
        const keep = stripAnnotation(preferred ?? target.value);
        if (keep && !values.includes(keep)) values.push(keep);
        publishValues(target, values);
        node._fb.card?.refresh();
    }

    // The node is created with every file from its definition. Drop that list
    // out of the saved widget before the first draft.
    function seal(node) {
        const target = findWidget(node, widget);
        const values = target?.options?.values;
        if (target && Array.isArray(values)) publishValues(target, values);
    }

    async function refreshForBrowsePath(node, path, preferred = null) {
        try {
            const roots = await getMediaRoots();
            const params = new URLSearchParams({ path, kind: navKind });
            const response = await api.fetchApi(`/fbnodes/path-browser/list?${params}`);
            if (!response.ok) return;
            const data = await response.json();
            const files = [];
            for (const item of Array.isArray(data?.files) ? data.files : []) {
                const absPath = typeof item === "string" ? item : item?.path;
                const value = absPath && (classifySelection(absPath, roots)?.value || absPath);
                if (value && !files.includes(value)) files.push(value);
            }
            setOptions(node, files, preferred);
        } catch (error) {
            console.warn("[FBnodes] Could not list the browsed folder:", error);
        }
    }

    // The folder the list shows: the one last browsed, else the current file's
    // (the top of the source folder when none is picked).
    async function listFolder(node, preferred) {
        if (node.properties._browsePath) return node.properties._browsePath;
        const roots = await getMediaRoots();
        const root = String((sourceFolder(node) === "output" ? roots.output : roots.input) || "").replace(/[\\/]+$/, "");
        const value = stripAnnotation(preferred ?? current(node));
        if (!isFile(value)) return root;
        return (isAbsolutePath(value) ? value : `${root}/${value}`).replace(/[\\/][^\\/]*$/, "");
    }

    async function refreshOptions(node, preferred = null) {
        return refreshForBrowsePath(node, await listFolder(node, preferred), preferred);
    }

    function setSourceFolder(node, folder) {
        const target = findWidget(node, "source_folder");
        if (target && folder) target.value = folder;
    }

    function setFile(node, value) {
        const target = findWidget(node, widget);
        if (!target.options.values.includes(value)) publishValues(target, [...target.options.values, value]);
        // The same name again (an upload that replaced the file) still reloads.
        if (stripAnnotation(target.value) === value) node._fb.reload(value);
        else node._fb.card.setWidget(widget, value);
    }

    async function openBrowser(node) {
        const roots = await getMediaRoots();
        const source = sourceFolder(node);
        const value = current(node);
        const initialPath = node.properties._browsePath || (source === "output" ? roots.output : roots.input);
        let selectedAbsPath = "";
        if (isFile(value)) {
            if (isAbsolutePath(value)) selectedAbsPath = value;
            else {
                const root = source === "output" ? roots.output : roots.input;
                if (root) selectedAbsPath = `${String(root).replace(/[\\/]+$/, "")}/${String(value).replace(/^[\\/]+/, "")}`;
            }
        }
        if (isFile(value)) selectedAbsPath ||= node.properties._browseSelectedAbsPath || "";
        const selectSpecial = (special, meta) => {
            node.properties._browsePath = meta.dir;
            setFile(node, special);
            refreshForBrowsePath(node, meta.dir, special);
        };
        createFileBrowserModal(isFile(value) ? value : "", (selected, meta) => {
            const picked = classifySelection(meta.absPath, meta.roots);
            node.properties._browsePath = meta.dir;
            node.properties._browseSelectedAbsPath = meta.absPath;
            setSourceFolder(node, picked.sourceFolder);
            setFile(node, picked.value);
            refreshForBrowsePath(node, meta.dir, picked.value);
        }, source, {
            initialPath, selectedAbsPath, navKind, allowedTypes, showUpTile: true,
            selectedSpecial: value === BLANK ? "blank" : !isFile(value) ? "none" : "",
            onSelectNone: sentinels.includes(NONE) ? (meta) => selectSpecial(NONE, meta) : undefined,
            onSelectBlank: sentinels.includes(BLANK) ? (meta) => selectSpecial(BLANK, meta) : undefined,
        });
    }

    function step(node, direction) {
        const values = (findWidget(node, widget)?.options?.values ?? []).filter(isFile);
        if (values.length <= 1) return false;
        const index = values.indexOf(current(node));
        const next = index < 0 ? (direction > 0 ? 0 : values.length - 1) : (index + direction + values.length) % values.length;
        setFile(node, values[next]);
        return true;
    }

    // Upload to the input folder (ComfyUI's /upload/image takes any file) and pick it.
    async function upload(node, blob, filename, mime) {
        const file = blob instanceof File ? blob : new File([blob], filename, { type: mime || blob.type || "application/octet-stream" });
        const form = new FormData();
        form.append("image", file);
        form.append("subfolder", "");
        form.append("type", "input");
        const response = await api.fetchApi("/upload/image", { method: "POST", body: form });
        if (!response.ok) throw new Error(`Upload failed (${response.status})`);
        const data = await response.json();
        setSourceFolder(node, "input");
        node.properties._browsePath = "";
        await refreshOptions(node, data.name);
        setFile(node, data.name);
    }

    // The absolute path of the picked file, for the system player and the like.
    async function absolutePath(node) {
        const value = current(node);
        if (!isFile(value)) return null;
        if (isAbsolutePath(value)) return value;
        const roots = await getMediaRoots();
        const root = sourceFolder(node) === "output" ? roots.output : roots.input;
        return root ? `${String(root).replace(/[\\/]+$/, "")}/${String(value).replace(/^[\\/]+/, "")}` : null;
    }

    // ← / → step through the files on the node under the pointer; the
    // listener is added with the first node.
    let hovered = null;
    let listening = false;
    const typing = (target) => /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? "") || target?.isContentEditable;
    const hoveredNode = () => (hovered?.graph && !hovered.flags?.collapsed ? hovered : null);

    function track(node) {
        const card = node._fb.card.root;
        card.addEventListener("pointerenter", () => { hovered = node; });
        card.addEventListener("pointerleave", () => { if (hovered === node) hovered = null; });
        chainCallback(node, "onMouseEnter", () => { hovered = node; });
        chainCallback(node, "onMouseLeave", () => { if (hovered === node) hovered = null; });
        chainCallback(node, "onRemoved", () => { if (hovered === node) hovered = null; });
        if (listening) return;
        listening = true;
        window.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            if (event.defaultPrevented || modalOpen() || typing(event.target) || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
            const node = hoveredNode();
            if (!node || !step(node, event.key === "ArrowRight" ? 1 : -1)) return;
            event.preventDefault();
            event.stopPropagation();
        }, true);
    }

    // The node's file in the full-screen viewer, with its place in the list.
    function previewItem(node) {
        const filename = current(node);
        if (!isFile(filename)) return null;
        const source = sourceFolder(node);
        const video = isVideoFile(filename);
        const list = (findWidget(node, widget)?.options?.values ?? []).filter(isFile);
        return {
            url: previewUrl(filename, source),
            title: basenameOf(filename),
            video,
            // H265 / yuv444 cannot play in the browser: show the backend's first frame.
            fallback: video ? api.apiURL(`/fbnodes/video-frame?${new URLSearchParams({ filename, source, position: "0" })}`) : null,
            where: list.length > 1 ? `${list.indexOf(filename) + 1} / ${list.length}` : "",
        };
    }

    // The viewer's ‹ › (and ← / → on a picture) step the node itself, as
    // the keys do over the node.
    function openPreview(node) {
        const item = previewItem(node);
        if (item) openViewer([item], 0, { step: (direction) => (step(node, direction) ? previewItem(node) : null) });
    }

    // The Source row's buttons: previous, next, browse.
    const sourceButtons = [
        { text: "", icon: ICONS.chevronLeft, title: "Previous file (or press ← with the pointer over the node)", onClick: (node) => step(node, -1) },
        { text: "", icon: ICONS.chevronRight, title: "Next file (or press → with the pointer over the node)", onClick: (node) => step(node, 1) },
        { text: "", icon: ICONS.folder, primary: true, title: "Browse files anywhere on disk", onClick: (node) => openBrowser(node) },
    ];

    return { isFile, sourceFolder, current, refreshOptions, seal, setFile, openBrowser, step, upload, absolutePath, track, hoveredNode, sourceButtons, openPreview };
}
