export const MIN_MERGE_WEIGHT = -1;
export const MAX_MERGE_WEIGHT = 2;

// Explicit edits are separate from equal automatic weights, so changing the
// input count never turns an old default into a manual override.
export function weightEdits(raw) {
    const edits = JSON.parse(raw);
    if (!edits || Array.isArray(edits) || typeof edits !== "object") throw new Error("Merge weights must be a JSON object");
    for (const [path, value] of Object.entries(edits)) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_MERGE_WEIGHT || value > MAX_MERGE_WEIGHT) {
            throw new Error(`Invalid merge weight for ${path}: expected ${MIN_MERGE_WEIGHT} to ${MAX_MERGE_WEIGHT}`);
        }
    }
    return edits;
}

export function mergeWeights(paths, raw) {
    const edits = weightEdits(raw);
    return paths.map((path) => ({ path, weight: Object.hasOwn(edits, path) ? edits[path] : 1 / paths.length }));
}
