/**
 * Seed+: one row. The number takes the space; beside it, two square icon
 * buttons. Random (the die) is blue while it rolls a new seed each queue.
 * New picks one now.
 *
 * A widget named seed also grows ComfyUI's control_after_generate, which
 * would change the number again after the queue. That control stays fixed
 * and hidden so the field and the prompt are the same seed.
 */

import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { notifyChange } from "./fbui/comfy.js";
import { button, ICONS } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { makeScrub, scrubSteps } from "./fbui/scrub.js";
import { commitWidgetValue, findWidget, hideInputsInDef, hideWidget, widgetLinked } from "./fbui/widgets.js";
import { nextQueuedSeed, rollSeed } from "./common/seed_roll.js";

const NODE = "SeedPlus";
const CONTROL = "control_after_generate";
const FLOOR = 150;
const COMFORTABLE = 190;

const DICE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><circle cx="6" cy="6" r=".9" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r=".9" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r=".9" fill="currentColor" stroke="none"/></svg>`;

function nodeRuns(node) {
    const mode = node?.mode;
    const never = globalThis.LiteGraph?.NEVER ?? 2;
    const bypass = globalThis.LiteGraph?.BYPASS ?? 4;
    return mode !== never && mode !== bypass;
}

function controlWidget(node) {
    const seed = findWidget(node, "seed");
    const linked = seed?.linkedWidgets?.find((widget) => widget?.name === CONTROL || widget?.options?.values?.includes?.("randomize"));
    return linked ?? findWidget(node, CONTROL);
}

function pinControl(node) {
    const control = controlWidget(node);
    if (!control) return;
    hideWidget(control);
    control.value = "fixed";
    control.beforeQueued = () => {};
    control.afterQueued = () => {};
}

function queueState(node) {
    return {
        seed: findWidget(node, "seed")?.value,
        randomize: findWidget(node, "randomize")?.value,
        linked: widgetLinked(node, "seed"),
        randomLinked: widgetLinked(node, "randomize"),
        runs: nodeRuns(node),
        options: findWidget(node, "seed")?.options,
    };
}

function applyQueuedSeed(node) {
    const widget = findWidget(node, "seed");
    if (!widget) return;
    const next = nextQueuedSeed(queueState(node));
    if (next === widget.value) return;
    commitWidgetValue(node, widget, next);
}

function rollNow(node) {
    const widget = findWidget(node, "seed");
    if (!widget || widgetLinked(node, "seed")) return;
    commitWidgetValue(node, widget, rollSeed(widget.options));
    node.graph?.setDirtyCanvas?.(true, true);
    notifyChange();
}

function randomOn(value) {
    return value === true || value === 1;
}

// No label on this row, so the number and the buttons span the card.
function fillRow(element) {
    const row = element.closest(".fbui-row");
    if (!row) return;
    row.classList.add("wide");
    const label = row.querySelector(":scope > .fbui-label");
    if (label) label.hidden = true;
}

function seedRow(node, card) {
    const widget = findWidget(node, "seed");
    const steps = scrubSteps(widget?.options, false, false);
    const scrub = makeScrub({
        value: Number(widget?.value) || 0,
        min: Number(widget?.options?.min ?? 0),
        max: Number(widget?.options?.max ?? Infinity),
        step: steps.step,
        fineStep: steps.fineStep,
        decimals: 0,
        title: "The seed this node outputs",
        onChange: (next) => card.setWidget("seed", Math.round(next), { settle: false }),
        onSettle: notifyChange,
    });
    const random = button("", {
        icon: DICE,
        title: "New seed on every queue",
        onClick: () => card.setWidget("randomize", !randomOn(findWidget(node, "randomize")?.value)),
    });
    const fresh = button("", {
        icon: ICONS.refresh,
        title: "Pick a new seed now",
        onClick: () => rollNow(node),
    });
    const number = el("div", "fbui-field");
    number.append(scrub.root);
    const box = el("div", "fbui-field");
    box.append(number, random, fresh);
    return {
        element: box,
        sync(values, rowLinked) {
            fillRow(box);
            scrub.set(Number(values.seed) || 0);
            const seedLinked = widgetLinked(node, "seed");
            const randomLinked = widgetLinked(node, "randomize");
            number.classList.toggle("linked", seedLinked && !rowLinked);
            const on = randomOn(values.randomize);
            random.classList.toggle("primary", on);
            random.disabled = seedLinked || randomLinked;
            random.title = on ? "Random is on: a new seed on every queue" : "New seed on every queue";
            fresh.disabled = seedLinked;
        },
    };
}

app.registerExtension({
    name: "FBnodes.Seed",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE) return;
        hideInputsInDef(nodeData, ["seed", "randomize"]);
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            const node = this;
            pinControl(node);
            const seedWidget = findWidget(node, "seed");
            if (seedWidget) chainCallback(seedWidget, "beforeQueued", () => applyQueuedSeed(node));
            let fresh = true;
            chainCallback(node, "onConfigure", () => {
                fresh = false;
                pinControl(node);
            });
            if ((Number(node.size?.[0]) || 0) < COMFORTABLE) node.setSize?.([COMFORTABLE, Number(node.size?.[1]) || 0]);
            mountCard(node, {
                minWidth: FLOOR,
                margin: 4,
                rows: [
                    { label: "", widgets: ["seed", "randomize"], control: (n, card) => seedRow(n, card) },
                ],
            });
            queueMicrotask(() => {
                pinControl(node);
                if (!fresh || !seedWidget) return;
                const width = Number(node.size?.[0]) || 0;
                const height = Number(node.computeSize?.()?.[1]) || Number(node.size?.[1]) || 0;
                node.setSize?.([Math.max(COMFORTABLE, width), height]);
                if (Number(seedWidget.value) === 0 && randomOn(findWidget(node, "randomize")?.value)) {
                    commitWidgetValue(node, seedWidget, rollSeed(seedWidget.options));
                }
            });
        });
    },
});
