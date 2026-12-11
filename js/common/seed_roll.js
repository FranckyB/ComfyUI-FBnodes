// Pure seed rolling for the Seed node. No DOM, so node:test can load it.
// The ceiling matches ComfyUI's own randomize: 2^50 stays exact in a double.

export const SEED_CEILING = 0x4000000000000;

export function rollSeed(options = {}, random = Math.random) {
  const step = Number(options.step2 ?? 1) || 1;
  const max = Number(options.max);
  const min = Number(options.min);
  const hi = Math.min(SEED_CEILING, Number.isFinite(max) ? max : SEED_CEILING);
  const lo = Math.max(-SEED_CEILING, Number.isFinite(min) ? min : 0);
  const span = (hi - lo) / step;
  if (!(span > 0) || !Number.isFinite(span)) return Math.min(hi, Math.max(lo, 0));
  const rolled = Math.floor(random() * span) * step + lo;
  return Math.min(hi, Math.max(lo, rolled));
}

// The number to put in the seed widget before the prompt is built.
// A linked seed or a muted node keeps its value; Random is a browser toggle,
// so a link on that toggle is not a value we can roll from here.
export function nextQueuedSeed(state, random = Math.random) {
  const on = state.randomize === true || state.randomize === 1;
  if (!state.runs || state.linked || state.randomLinked || !on) return state.seed;
  return rollSeed(state.options, random);
}
