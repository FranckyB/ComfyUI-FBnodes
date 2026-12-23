import { RADIUS } from "../fbui/theme.js";

const CONTROL_PATCH = Symbol.for("fbnodes.classicControls");
const STYLE_ID = "fbnodes-classic-controls";

function widgetRows(node, height) {
    const nodeWidth = node.renderingSize?.[0] ?? node.size?.[0];
    return (node.widgets ?? [])
        .filter((widget) => !widget.draw && ["combo", "number", "string", "slider"].includes(widget.type))
        .map((widget) => ({ type: widget.type, y: widget.y, width: widget.width || nodeWidth, height }));
}

function widgetContext(ctx, rows) {
    let pathRow = null;
    let points = [];
    const getRow = (y) => rows.find((row) => row.y === y);
    return new Proxy(ctx, {
        get(target, key) {
            if (key === "beginPath") return () => {
                pathRow = null;
                points = [];
                target.beginPath();
            };
            if (key === "roundRect") return (x, y, width, height, radius) => {
                const row = getRow(y);
                pathRow = row && x === 15 && width === row.width - 30 && height === row.height ? row : null;
                target.roundRect(x, y, width, height, pathRow ? [RADIUS] : radius);
            };
            if (key === "moveTo" || key === "lineTo") return (x, y) => {
                points.push([x, y]);
                target[key](x, y);
            };
            if (key === "fillRect") return (x, y, width, height) => {
                const row = getRow(y);
                if (row?.type !== "slider" || x !== 15 || height !== row.height) {
                    return target.fillRect(x, y, width, height);
                }
                target.save();
                try {
                    target.beginPath();
                    target.roundRect(15, y, row.width - 30, height, [RADIUS]);
                    target.clip();
                    target.fillRect(x, y, width, height);
                } finally { target.restore(); }
            };
            if (key === "strokeRect") return (x, y, width, height) => {
                const row = getRow(y);
                if (row?.type === "slider" && x === 15 && width === row.width - 30 && height === row.height) {
                    target.beginPath();
                    target.roundRect(x, y, width, height, [RADIUS]);
                    return target.stroke();
                }
                return target.strokeRect(x, y, width, height);
            };
            if (key === "fill") return (...args) => {
                if (pathRow) {
                    return target.fill(...args);
                }
                if (points.length === 3) {
                    const row = rows.find((item) =>
                        (item.type === "number" || item.type === "combo") &&
                        points[0][1] === item.y + 5 &&
                        points[1][1] === item.y + item.height * 0.5 &&
                        points[2][1] === item.y + item.height - 5 &&
                        ((points[0][0] === 31 && points[1][0] === 21 && points[2][0] === 31) ||
                         (points[0][0] === item.width - 31 && points[1][0] === item.width - 21 && points[2][0] === item.width - 31))
                    );
                    if (row) {
                        const [first, middle, last] = points;
                        const right = middle[0] > row.width / 2;
                        target.save();
                        try {
                            target.strokeStyle = target.fillStyle;
                            target.lineWidth = 1.5;
                            target.lineCap = "round";
                            target.lineJoin = "round";
                            target.beginPath();
                            if (row.type === "combo") {
                                target.moveTo(first[0], first[1]);
                                target.lineTo(middle[0], middle[1]);
                                target.lineTo(last[0], last[1]);
                            } else {
                                const center = (first[0] + middle[0]) / 2;
                                target.moveTo(center - 4, middle[1]);
                                target.lineTo(center + 4, middle[1]);
                                if (right) {
                                    target.moveTo(center, middle[1] - 4);
                                    target.lineTo(center, middle[1] + 4);
                                }
                            }
                            target.stroke();
                        } finally { target.restore(); }
                        return;
                    }
                }
                return target.fill(...args);
            };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
        set(target, key, value) { return Reflect.set(target, key, value, target); },
    });
}

export function installClassicControls(canvas, enabled) {
    if (typeof canvas?.drawNodeWidgets !== "function") return false;
    if (canvas.drawNodeWidgets[CONTROL_PATCH]) return true;
    const original = canvas.drawNodeWidgets;
    function drawNodeWidgets(node, posY, ctx, ...rest) {
        if (!enabled() || globalThis.LiteGraph?.vueNodesMode) return original.call(this, node, posY, ctx, ...rest);
        const rows = widgetRows(node, globalThis.LiteGraph.NODE_WIDGET_HEIGHT);
        return original.call(this, node, posY, widgetContext(ctx, rows), ...rest);
    }
    drawNodeWidgets[CONTROL_PATCH] = true;
    canvas.drawNodeWidgets = drawNodeWidgets;
    return true;
}

export function setTextareaStyle(enabled) {
    let style = document.getElementById(STYLE_ID);
    if (enabled && !style) {
        style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = `[data-testid="dom-widgets"] textarea.comfy-multiline-input {
            border-radius: ${RADIUS}px !important;
        }`;
        document.head.append(style);
    } else if (!enabled) {
        style?.remove();
    }
}
