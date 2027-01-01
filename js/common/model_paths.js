// Keep file paths as values. Only the menu uses shortened names.
const EXTENSION = /\.(safetensors|ckpt|pt|bin|pth|gguf|sft)$/i;
const parts = (path) => String(path).split(/[\\/]/);
export const stem = (path) => parts(path).pop().replace(EXTENSION, "");

export function compareModelPaths(left, right) {
    const a = parts(left);
    const b = parts(right);
    const fileA = a.pop();
    const fileB = b.pop();
    // Compare folders separately so a parent's files precede its subfolders.
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const order = a[i].localeCompare(b[i]);
        if (order) return order;
    }
    return a.length - b.length || fileA.localeCompare(fileB);
}

// The folder a path sits in, below the folders every model shares.
export function folderOf(path, values) {
    const dirs = parts(path).slice(0, -1);
    let shared = 0;
    const others = values.map((value) => parts(value).slice(0, -1));
    while (shared < dirs.length && others.every((other) => other[shared] === dirs[shared])) shared++;
    return dirs.slice(shared).join(" / ");
}

// Precompute the headings and duplicate stems once for long LoRA lists.
export function modelMenu(files) {
    const sorted = [...files].sort(compareModelPaths);
    const paths = sorted.map(parts);
    let shared = 0;
    while (paths.length && paths.every(path => shared < path.length - 1 && path[shared] === paths[0][shared])) shared++;
    const counts = new Map();
    for (const file of sorted) counts.set(stem(file), (counts.get(stem(file)) ?? 0) + 1);
    return sorted.map((value, i) => {
        const folder = paths[i].slice(shared, -1).join(" / ");
        const name = stem(value);
        return { value, folder, label: folder && counts.get(name) > 1 ? name + " (" + folder + ")" : name };
    });
}
