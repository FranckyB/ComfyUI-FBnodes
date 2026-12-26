import assert from "node:assert/strict";
import test from "node:test";
import { SEED_CEILING, nextQueuedSeed, rollSeed } from "../js/common/seed_roll.js";

const range = { min: 0, max: SEED_CEILING, step2: 1 };

test("a rolled seed stays inside the widget range", () => {
    assert.equal(rollSeed(range, () => 0), 0);
    const high = rollSeed(range, () => 0.999999999999);
    assert.equal(Number.isInteger(high), true);
    assert.ok(high >= 0 && high < SEED_CEILING);
    assert.equal(rollSeed({ min: 4, max: 4, step2: 1 }, () => 0.5), 4);
});

test("random rolls only when the node will run and the seed is not linked", () => {
    const state = { seed: 5, randomize: true, linked: false, runs: true, options: { min: 0, max: 10, step2: 1 } };
    assert.equal(nextQueuedSeed(state, () => 0), 0);
    assert.equal(nextQueuedSeed({ ...state, randomize: false }, () => 0), 5);
    assert.equal(nextQueuedSeed({ ...state, randomize: 1 }, () => 0), 0);
    assert.equal(nextQueuedSeed({ ...state, linked: true }, () => 0), 5);
    assert.equal(nextQueuedSeed({ ...state, randomLinked: true }, () => 0), 5);
    assert.equal(nextQueuedSeed({ ...state, runs: false }, () => 0), 5);
});
