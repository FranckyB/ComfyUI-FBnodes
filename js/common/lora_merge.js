// Explicit edits are separate from equal automatic weights, so changing the
// input count never turns an old default into a manual override.
export function weightEdits(raw) {
    const edits = JSON.parse(raw);
    if (!edits || Array.isArray(edits) || typeof edits !== "object") throw new Error("Merge weights must be a JSON object");
    for (const [path, value] of Object.entries(edits)) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < -1 || value > 1) {
            throw new Error(`Invalid merge weight for ${path}: expected -1 to 1`);
        }
    }
    return edits;
}

export function mergeWeights(paths, raw) {
    const edits = weightEdits(raw);
    return paths.map((path) => ({ path, weight: Object.hasOwn(edits, path) ? edits[path] : 1 / paths.length }));
}
