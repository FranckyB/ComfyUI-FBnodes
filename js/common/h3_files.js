// Shared MiniMax / H3 file controls. Filtering never changes a saved path.
import { el } from "../fbui/dom.js";
import { comboValues, findWidget } from "../fbui/widgets.js";
import { modelMenu } from "./model_paths.js";

const filterName = group => group === "upsamplers" ? "filter_upsamplers" : "filter_h3";

export function filterRow(group, when) {
    return { widget: filterName(group), group, when, label: "File Filter", offText: "All files", onText: "MiniMax / H3",
        title: "Filter files in this section by folder or filename." };
}

function menuFiles(paths, narrow, current) {
    return paths.filter(path => path !== "None" && path !== "(select a file)" &&
        (!narrow || path === current || /minimax|h3/i.test(path)));
}

export function fileRow(name, label, group, when) {
    return { widgets: [name], label, group, when, control(node, card) {
        const widget = findWidget(node, name);
        const select = el("select", "fbui-select");
        let previous, filtered, selected;
        function sync() {
            const paths = comboValues(widget);
            const narrow = findWidget(node, filterName(group))?.value !== false;
            const current = widget.value;
            if (paths === previous && narrow === filtered && selected === current) return;
            previous = paths;
            filtered = narrow;
            selected = current;
            const pinned = paths.filter(path => path === "None" || path === "(select a file)");
            const files = menuFiles(paths, narrow, current).filter(path => {
                if (!narrow || path === current) return true;
                const filename = path.split(/[\\/]/).at(-1);
                if (name === "upscaler") return !/2d/i.test(filename);
                if (name === "upscaler_2d") return !/3d/i.test(filename);
                return true;
            });
            // Keep a custom selection visible even if it lives outside the filtered folders.
            if (current && !pinned.includes(current) && !files.includes(current)) files.push(current);
            const list = document.createDocumentFragment();
            for (const value of pinned) list.append(new Option(value, value));
            let heading;
            for (const item of modelMenu(files)) {
                if (item.folder && heading?.label !== item.folder) {
                    heading = el("optgroup");
                    heading.label = item.folder;
                    list.append(heading);
                }
                const option = new Option(item.label, item.value);
                option.title = item.value;
                (item.folder ? heading : list).append(option);
            }
            select.replaceChildren(list);
            select.value = current;
            select.title = current;
        }
        select.addEventListener("pointerdown", sync);
        select.addEventListener("change", () => card.setWidget(name, select.value));
        return { element: select, sync };
    } };
}
