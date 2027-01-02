// Project folders contain a portable set of node settings and the draft timeline.
// Approvals live in the take folders. A queued job or retake is never a preset.
import { api } from "../../../scripts/api.js";
import { notifyChange, toast } from "../fbui/comfy.js";
import { button, ICONS } from "../fbui/controls.js";
import { el } from "../fbui/dom.js";
import { confirm, openModal, prompt } from "../fbui/modal.js";
import { ROW_GAP, T } from "../fbui/theme.js";
import { comboValues, findWidget } from "../fbui/widgets.js";
import { parseClips } from "./clips.js";

const PROJECTS = "/fbnodes/h3-batch/projects";
const EXCLUDED = new Set(["project", "clip_list", "stitch", "audio_fade"]);

function snapshot(values, fields) {
    const settings = Object.fromEntries(fields.map(key => [key, values[key]]));
    const clips = parseClips(values.clip_list).map(({ file, source, enabled }) =>
        ({ file, source: source || "input", enabled: enabled !== false }));
    return { version: 1, settings, clips };
}

async function request(name, payload) {
    const url = name && !payload ? PROJECTS + "?" + new URLSearchParams({ name }) : PROJECTS;
    const response = await api.fetchApi(url, payload ? {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, ...payload }),
    } : { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not open the H3 project.");
    return result;
}

// A single level of folders. Opening a project must never navigate into take folders.
function browseProjects(source, projects, current) {
    return new Promise(resolve => {
        let selected = null;
        function choose(value) {
            selected = value;
            dialog.close();
        }
        const search = el("input", "fbui-text");
        search.placeholder = "Search projects…";
        search.style.width = "100%";
        const list = el("div");
        list.style.cssText = `display:flex;flex-direction:column;gap:${ROW_GAP}px;margin-top:10px;max-height:55vh;overflow:auto`;
        const render = () => {
            const needle = search.value.trim().toLowerCase();
            list.replaceChildren();
            for (const project of projects) {
                if (!project.name.toLowerCase().includes(needle)) continue;
                const row = button(project.name, { icon: ICONS.folder, primary: project.name === current,
                    title: project.name, onClick: () => choose(project) });
                row.style.justifyContent = "flex-start";
                if (!project.has_preset) {
                    const note = el("span", "", "No preset");
                    note.style.cssText = `margin-left:auto;color:${T.label}`;
                    row.append(note);
                }
                list.append(row);
            }
            if (!list.childElementCount) list.append(el("div", "", projects.length
                ? "No matching projects." : "Create a project to save your current settings and clip list."));
        };
        search.addEventListener("input", render);
        search.addEventListener("keydown", event => {
            if (event.key === "Enter") list.querySelector("button")?.click();
        });
        const dialog = openModal({
            title: "Projects · output/H3 Upscales", source, width: 500, body: [search, list],
            footer: [button("Cancel", { onClick: () => dialog.close() }),
                button("New project", { primary: true, onClick: () => choose({ create: true }) })],
            onClose: () => resolve(selected),
        });
        render();
        search.focus();
    });
}

export function projectControl(node, card, inputs) {
    const fields = Object.keys({ ...inputs.required, ...inputs.optional }).filter(key => !EXCLUDED.has(key)).sort();
    let name, disk, current, dismissed, busy = false, revision = 0;
    const element = el("div", "fbui-field");
    const open = button("Project", { grow: true, icon: ICONS.folder, onClick: () => act(browse) });
    open.style.justifyContent = "flex-start";
    const save = button("", { icon: ICONS.save, onClick: () => act(saveCurrent) });
    const update = button("Update project?", { primary: true, title: "Save current settings and clips to this project",
        onClick: () => act(() => write(name, false)) });
    const dismiss = button("", { icon: ICONS.close, title: "Keep these changes in the workflow only",
        onClick: () => { dismissed = current; render(); } });
    const refresh = button("", { icon: ICONS.refresh, title: "Reload project takes and stitches from disk",
        onClick: () => card.reloadProject() });
    element.append(open, update, dismiss, save, refresh);

    function changed() {
        return disk?.preset && JSON.stringify(disk.preset) !== current;
    }

    function render() {
        open.querySelector("span").textContent = name;
        open.title = "Browse projects · output/H3 Upscales/" + name;
        const ask = changed() && dismissed !== current;
        update.hidden = dismiss.hidden = !ask;
        save.hidden = !!ask;
        save.title = disk?.preset ? "Update this project’s preset" : "Save project preset";
        open.disabled = busy;
        save.disabled = update.disabled = busy || !disk || (disk.preset && !changed());
    }

    async function act(fn) {
        if (busy) return;
        if (card.batchBusy?.()) return toast("Wait for this batch to finish before changing projects.");
        busy = true;
        render();
        try {
            await fn();
        } catch (error) {
            toast(error.message, { severity: "error" });
        } finally {
            busy = false;
            render();
        }
    }

    function remember(data) {
        disk = data;
        dismissed = null;
        // Compare in widget order even if the JSON keys were reordered on disk.
        if (disk.preset) disk.preset.settings = Object.fromEntries(fields.map(k => [k, disk.preset.settings[k]]));
        render();
    }

    async function write(target, create) {
        const token = ++revision;
        const data = await request(target, { action: create ? "create" : "update",
            revision: create ? null : disk.revision, preset: JSON.parse(current) });
        if (token !== revision || card.disposed) return;
        name = data.name;
        remember(data);
        card.setWidget("project", name);
        toast("Saved project " + name + ".");
    }

    async function createProject() {
        const target = await prompt({ title: "New H3 project", placeholder: "Project name",
            value: disk?.exists ? "" : name, confirmText: "Create",
            message: "Save these settings and the draft list in a new folder under output/H3 Upscales." });
        if (target && !card.disposed) await write(target, true);
    }

    async function saveCurrent() {
        if (!disk.exists) {
            // Running a batch may have created this folder after the node opened.
            const latest = await request(name);
            if (card.disposed || latest.name !== name) return;
            if (!latest.exists) return createProject();
            remember(latest);
            if (latest.preset) throw new Error("A preset was saved in another session. Open the project to load it.");
        }
        if (await confirm({ title: disk.preset ? "Update project?" : "Save project preset?",
            message: "Save the current settings and draft list in “" + name + "”? Existing takes stay on disk.",
            confirmText: "Save" })) await write(name, false);
    }

    async function browse() {
        const projects = await request();
        if (card.disposed) return;
        const selection = await browseProjects(card.root, projects, name);
        if (!selection || card.disposed) return;
        if (selection.create) return createProject();
        const data = await request(selection.name);
        if (!data.exists) throw new Error("The selected project folder is no longer available.");
        if (!data.preset) {
            if (!await confirm({ title: "Project without a preset",
                message: "Open “" + data.name + "” with the current settings and draft list? Use Save to store them later.",
                confirmText: "Open" })) return;
        } else if (changed() && !await confirm({ title: "Discard unsaved project changes?",
            message: "Opening “" + data.name + "” will replace the current settings and draft list.",
            confirmText: "Open project" })) return;
        if (card.disposed || card.batchBusy?.()) return;
        ++revision;
        name = data.name;
        remember(data);
        const missing = [];
        card.applyingProject = true;
        try {
            const set = (key, value) => card.setWidget(key, value, { settle: false });
            set("project", name);
            if (data.preset) {
                for (const [key, value] of Object.entries(data.preset.settings)) {
                    const options = comboValues(findWidget(node, key));
                    if (options.length && !options.includes(value)) missing.push(value);
                    set(key, value);
                }
                set("clip_list", JSON.stringify(data.preset.clips));
            }
        } finally {
            card.applyingProject = false;
            card.refresh();
            notifyChange();
        }
        if (missing.length) toast("Some project files are unavailable. Check " + missing.join(", "), { severity: "warn" });
    }

    return { element, sync(values) {
        if (card.applyingProject) return;
        current = JSON.stringify(snapshot(values, fields));
        if (name !== values.project) {
            name = values.project;
            disk = null;
            dismissed = null;
            const token = ++revision;
            // Restoring a workflow compares it with disk without overwriting its widget values.
            request(name).then(data => {
                if (token === revision && !card.disposed) remember(data);
            }).catch(error => {
                if (token === revision && !card.disposed) toast(error.message, { severity: "warn" });
            });
        }
        render();
    } };
}
