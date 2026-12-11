import { app } from "../../scripts/app.js";
import { toast } from "./fbui/comfy.js";
import { installClassicControls, setTextareaStyle } from "./canvas_tweaks/classic_controls.js";
import { APPEARANCE_SETTING, resolveScheme } from "./fbui/appearance.js";

const EDGE_OUTLINES = "FBnodes.CanvasTweaks.EdgeOutlines";
const CONTROLS = "FBnodes.CanvasTweaks.ClassicControls";
const COLORS = "FBnodes.CanvasTweaks.DefaultColors";
const PATCH = Symbol.for("fbnodes.canvasEdgeOutlines");
let writing = false;
let warned = false;

function enabled() {
    return app.extensionManager.setting.get(EDGE_OUTLINES) === true;
}

const isEnabled = (key) => app.extensionManager.setting.get(key) === true;

function warnUnsupported() {
    if (warned) return;
    warned = true;
    toast("Node-edge outlines are not supported by this ComfyUI canvas version.", {
        severity: "warn",
        summary: "FBnodes Canvas Tweaks",
    });
}

function drawEdge(ctx, node, size, style, lowQuality) {
    const graph = globalThis.LiteGraph;
    const shape = lowQuality ? graph.BOX_SHAPE : node.renderingShape;
    if (![graph.BOX_SHAPE, graph.ROUND_SHAPE, graph.CARD_SHAPE, graph.CIRCLE_SHAPE].includes(shape)) return false;
    const [x, y, width, height] = node.boundingRect;
    const left = x - node.pos[0];
    const top = y - node.pos[1];
    const radius = graph.ROUND_RADIUS;
    ctx.save();
    try {
        const strokeWidth = style.lineWidth === 3 ? 2 : style.lineWidth === 10 ? 5 : (style.lineWidth ?? 1);
        // Clip the centered stroke to keep its full width inside the node.
        ctx.lineWidth = 2 * strokeWidth;
        ctx.strokeStyle = style.color ?? graph.NODE_BOX_OUTLINE_COLOR;
        ctx.globalAlpha = 0.8;
        ctx.beginPath();
        if (shape === graph.BOX_SHAPE) ctx.rect(left, top, width, height);
        else if (shape === graph.CIRCLE_SHAPE) ctx.arc(size[0] * 0.5, size[1] * 0.5, size[0] * 0.5, 0, Math.PI * 2);
        else ctx.roundRect(left, top, width, height, shape === graph.CARD_SHAPE ? [radius, radius, 0, 0] : [radius]);
        ctx.clip();
        ctx.stroke();
    } finally {
        ctx.restore();
    }
    return true;
}

function install(canvas) {
    if (typeof canvas?.drawNodeShape !== "function") {
        warnUnsupported();
        return false;
    }
    if (canvas.drawNodeShape[PATCH]) return true;
    const original = canvas.drawNodeShape;
    function drawNodeShape(node, ctx, size, ...rest) {
        if (!enabled() || globalThis.LiteGraph?.vueNodesMode) {
            return original.call(this, node, ctx, size, ...rest);
        }
        const styles = node.strokeStyles;
        if (!styles || typeof styles.selected !== "function" || typeof styles.error !== "function") {
            warnUnsupported();
            return original.call(this, node, ctx, size, ...rest);
        }
        const wrapped = { ...styles };
        for (const key of ["error", "selected", "running", "executionError", "dragOver", "outputNode"]) {
            const getStyle = styles[key];
            if (typeof getStyle !== "function") continue;
            wrapped[key] = function (...args) {
                const style = getStyle.apply(this, args);
                if (!style) return style;
                if (!drawEdge(ctx, node, size, style, canvas.low_quality)) {
                    warnUnsupported();
                    return style;
                }
            };
        }
        node.strokeStyles = wrapped;
        try {
            return original.call(this, node, ctx, size, ...rest);
        } finally {
            node.strokeStyles = styles;
        }
    }
    drawNodeShape[PATCH] = true;
    canvas.drawNodeShape = drawNodeShape;
    return true;
}

async function toggleSetting(key, label, installTweak, sync = () => {}) {
    if (writing) return;
    if (!isEnabled(key) && !installTweak(app.canvas)) {
        toast(`${label} is not supported by this ComfyUI canvas version.`, {
            severity: "warn",
            summary: "FBnodes Canvas Tweaks",
        });
        return;
    }
    writing = true;
    try {
        const result = await app.extensionManager.setting.set(key, !isEnabled(key));
        if (result?.status === "refused" || result?.status === "indeterminate") {
            toast(`Could not save ${label} (${result.statusText || result.status}).`, {
                severity: "error",
                summary: "FBnodes Canvas Tweaks",
            });
        }
    } catch (error) {
        toast(`Could not save ${label}: ${error.message}`, {
            severity: "error",
            summary: "FBnodes Canvas Tweaks",
        });
    } finally {
        sync(isEnabled(key));
        app.canvas?.setDirty?.(true, true);
        writing = false;
    }
}

const installControls = (canvas) => installClassicControls(canvas, () => isEnabled(CONTROLS));
function colorNewNode(node) {
    if (!isEnabled(COLORS) || globalThis.LiteGraph?.vueNodesMode ||
        node.color || node.bgcolor || node.constructor.color || node.constructor.bgcolor) return;
    const colors = resolveScheme(app.extensionManager.setting.get(APPEARANCE_SETTING)).colors;
    if (!colors) return;
    const configure = node.configure;
    if (typeof configure !== "function") {
        console.warn("[FBnodes] Cannot apply default node colors: node.configure is unavailable.");
        return;
    }
    node.color = colors.title;
    node.bgcolor = colors.body;
    node.configure = function (...args) {
        if (this.color === colors.title) this.color = undefined;
        if (this.bgcolor === colors.body) this.bgcolor = undefined;
        this.configure = configure;
        return configure.apply(this, args);
    };
}

app.registerExtension({
    name: "FBnodes.CanvasTweaks",
    commands: [
        {
            id: "fbnodes.canvasTweaks.edgeOutlines",
            label: "Fix node selection outline",
            active: enabled,
            function: () => toggleSetting(EDGE_OUTLINES, "node-edge outlines", install),
        },
        {
            id: "fbnodes.canvasTweaks.classicControls",
            label: "FBnodes-style controls",
            active: () => isEnabled(CONTROLS),
            function: () => toggleSetting(CONTROLS, "FBnodes-style controls", installControls, setTextareaStyle),
        },
        {
            id: "fbnodes.canvasTweaks.defaultColors",
            label: "Selected FBnodes colors for new nodes",
            active: () => isEnabled(COLORS),
            function: () => toggleSetting(COLORS, "FBnodes colors for new nodes", () => true),
        },
    ],
    menuCommands: [{
        path: ["FBnodes", "Canvas Tweaks"],
        commands: ["fbnodes.canvasTweaks.edgeOutlines", "fbnodes.canvasTweaks.classicControls", "fbnodes.canvasTweaks.defaultColors"],
    }],
    setup() {
        if (enabled()) install(app.canvas);
        if (isEnabled(CONTROLS)) {
            if (installControls(app.canvas)) setTextareaStyle(true);
            else toast("FBnodes-style controls are not supported by this ComfyUI canvas version.", {
                severity: "warn", summary: "FBnodes Canvas Tweaks",
            });
        }
    },
    nodeCreated: colorNewNode,
});
