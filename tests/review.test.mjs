import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

function setup() {
    const tabs = ["first", "other"].map(id => ({ graph: { id } }));
    const workflow = { openWorkflows: tabs, activeWorkflow: tabs[0] };
    let now = 0;
    let tick, frame;
    const sounds = [];
    const element = () => ({
        style: {}, append() {}, remove() {}, classList: { toggle() {} },
        addEventListener(name, cb) { this[name] = cb; },
        removeEventListener(name) { delete this[name]; },
    });
    const doc = { ...element(), body: element(), querySelector() {} };
    const context = vm.createContext({
        app: { extensionManager: { workflow } }, URL, ICONS: {}, el: element,
        document: doc, window: element(), themePackElement() {},
        ResizeObserver: class { disconnect() {} },
        requestAnimationFrame(cb) { frame = cb; }, cancelAnimationFrame() { frame = null; },
        performance: { now: () => now },
        setInterval(cb) { tick = cb; }, clearInterval() { tick = null; },
        Audio: class { async play() { sounds.push(now); } },
    });
    const source = fs.readFileSync(new URL("../js/common/review.js", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "").replaceAll("import.meta.url", JSON.stringify(import.meta.url))
        .replaceAll("export ", "");
    vm.runInContext(source, context);
    return {
        context, sounds, doc, element,
        at(seconds) { now = seconds * 1000; tick?.(); },
        select(i) { workflow.activeWorkflow = tabs[i]; frame?.(); },
    };
}

test("timed image reminders repeat every 30 seconds until the deadline or first interaction", () => {
    for (const scenario of ["unattended", "acknowledged", "paused", "closed", "no timeout", "video"]) {
        const { context, sounds, at } = setup();
        const timer = context.countdown({
            timeout: scenario === "no timeout" ? 0 : 90, remind: scenario !== "video",
            running: value => value, onPause() {}, onResume() {},
        });
        at(29);
        assert.deepEqual(sounds, []);
        at(30);
        if (scenario === "acknowledged") timer.acknowledge();
        if (scenario === "paused") timer.pause();
        if (scenario === "closed") timer.stop();
        at(60);
        at(90);
        const expected = { unattended: [30000, 60000], video: [], "no timeout": [] };
        assert.deepEqual(sounds, expected[scenario] ?? [30000], scenario);
    }
});

test("a review starts hidden in another workflow, releases keys and keeps its state when hidden again", () => {
    const { context, doc, element, select } = setup();
    const root = element();
    const events = [];
    const unmount = context.mountReview(root, { graph_id: "other" }, {
        layout() {}, visibility: value => events.push(value), onKey: () => events.push("key"),
        acknowledge: () => events.push("ack"),
    });
    assert.equal(root.hidden, true);
    doc.keydown({});
    select(1);
    assert.equal(root.hidden, false);
    doc.keydown({});
    select(0);
    doc.keydown({});
    select(1);
    root.pointerdown();
    unmount();
    assert.deepEqual(events, [true, "ack", "key", false, true, "ack"]);
    assert.equal(doc.keydown, undefined);
});

test("review results and requeue stay scoped to the owning workflow", async () => {
    const { context, select } = setup();
    const opened = [];
    const queue = context.reviewQueue((detail, done) => {
        opened.push(detail.request_id);
        return done;
    });
    const show = (graph_id, request_id) => queue.show({ graph_id, request_id });
    show("absent", "foreign");
    show("first", "one");
    show("first", "two");
    show("other", "three");
    assert.deepEqual(opened, ["one", "three"]);
    select(1);
    assert.equal(queue.end("one"), false);
    assert.deepEqual(opened, ["one", "three", "two"]);
    assert.equal(queue.end("three"), true);
    context.app.queuePrompt = () => opened.push("requeued");
    assert.equal(await context.tryRequeuePrompt("first"), false);
    assert.equal(await context.tryRequeuePrompt("other"), true);
    assert.equal(opened.at(-1), "requeued");
});

test("a background review counts down immediately and is gone when its tab opens after timeout", () => {
    const { context, element, select, at } = setup();
    const root = element();
    let timer;
    const queue = context.reviewQueue((detail, done) => {
        timer = context.countdown({
            timeout: 10, running: time => time,
            onPause: () => assert.fail("tab changes must not pause the server deadline"),
        });
        const unmount = context.mountReview(root, detail, { layout() {}, onKey() {} });
        return () => { timer.stop(); unmount(); done(); };
    });
    queue.show({ graph_id: "other", request_id: "background" });
    at(7);
    assert.equal(root.hidden, true);
    assert.match(timer.pill.innerHTML, /3s/);
    at(10);
    assert.equal(queue.end("background"), false, "no toast over the unrelated tab");
    select(1);
    assert.equal(root.hidden, true);
});

test("only image review enables the reminder and acknowledges interaction", () => {
    const source = name => fs.readFileSync(new URL("../js/" + name + ".js", import.meta.url), "utf8");
    const image = source("save_image_review");
    assert.match(image, /remind: true/);
    assert.match(image, /acknowledge: timer.acknowledge/);
    assert.doesNotMatch(source("video_review"), /remind: true|ding\(\)/);
});
