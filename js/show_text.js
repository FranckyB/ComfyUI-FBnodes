/**
 * Show as Text (FBnodes): whatever comes in, as text, kept with the workflow
 * (and with the workflow saved in an output file). One fbui card: the texts
 * in a read-only frame, each selectable, with a button that copies them.
 *
 * The texts live in the node's properties (preview_text: [text, ...]), as
 * the backend writes them into the workflow it embeds in outputs. A saved
 * widget would not survive a reload: the frontend's widgets_values migration
 * for socket-only inputs drops the one value of a node whose only input is
 * the `text` socket. Older workflows kept them in widgets_values, as
 * [[text, ...]] or ["text", ...]; what the migration leaves of those loads.
 */

import { app } from "../../scripts/app.js";
import { mountCard } from "./fbui/card.js";
import { toast } from "./fbui/comfy.js";
import { button, ICONS } from "./fbui/controls.js";
import { chainCallback, el } from "./fbui/dom.js";
import { FONT, MONO, RADIUS, T } from "./fbui/theme.js";

const NODE_NAME = "ShowTextPlus";
const TEXT_PROPERTY = "preview_text";
const CSS_ID = "fbnodes-show-text-css-v3";

function ensureCss() {
    if (document.getElementById(CSS_ID)) return;
    const style = document.createElement("style");
    style.id = CSS_ID;
    style.textContent = `
.fbnodes-text{position:relative;height:100%;box-sizing:border-box;display:flex;flex-direction:column;padding:4px 10px;overflow-y:auto;border:1px solid ${T.plateEdge};border-radius:${RADIUS}px;background:${T.card};pointer-events:auto;outline:none}
.fbnodes-text pre{margin:0;padding:6px 0;color:${T.ink};font:12px/1.45 ${MONO};white-space:pre-wrap;word-break:break-word;user-select:text;cursor:text}
.fbnodes-text pre+pre{border-top:1px solid ${T.rule}}
.fbnodes-text .empty{margin:auto;color:${T.faint};font:11px ${FONT}}
.fbnodes-text .fbui-stage-tools{position:sticky;top:0;align-self:flex-end;margin-bottom:-28px}
.fbnodes-text .copy{width:26px;height:26px;padding:0;opacity:0;transition:opacity .12s}
.fbnodes-text:hover .copy{opacity:.55}
.fbnodes-text .copy:hover{opacity:1}
`;
    document.head.append(style);
}

const texts = (node) => {
    const value = node.properties?.[TEXT_PROPERTY];
    return Array.isArray(value) ? value : [];
};

function textPanel(node) {
    ensureCss();
    const panel = el("div", "fbnodes-text");
    const tools = el("div", "fbui-stage-tools");
    const copy = button("", {
        icon: ICONS.copy, title: "Copy the text",
        onClick: () => navigator.clipboard?.writeText(texts(node).join("\n\n")).then(() => toast("Text copied.")),
    });
    copy.classList.add("copy");
    tools.append(copy);
    // Selecting text must not drag the node.
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    // Focusable, so keys typed here are the panel's: Ctrl+A selects its text
    // only, and the graph never sees them (Ctrl+C copies the text, not nodes).
    panel.tabIndex = -1;
    panel.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
            event.preventDefault();
            const range = document.createRange();
            range.selectNodeContents(panel);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
        }
    });
    return {
        element: panel,
        sync() {
            const shown = texts(node).filter((text) => text !== "");
            copy.hidden = !shown.length;
            panel.replaceChildren(tools, ...(shown.length ? shown.map((text) => el("pre", "", text)) : [el("div", "empty", "Run the workflow to see the text")]));
        },
    };
}

function setTexts(node, values) {
    node.properties ??= {};
    node.properties[TEXT_PROPERTY] = (Array.isArray(values) ? values : [values]).flat().map((value) => String(value ?? ""));
    node._fb.card.refresh();
}

app.registerExtension({
    name: "FBnodes.ShowTextPlus",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            this._fb = {};
            this._fb.card = mountCard(this, { minWidth: 260, rows: [{ panel: textPanel, grow: true, height: 160 }] });
        });
        chainCallback(nodeType.prototype, "onExecuted", function (message) {
            setTexts(this, message?.text ?? []);
        });
        // The saved texts: properties, else an older workflow's widgets_values.
        chainCallback(nodeType.prototype, "onConfigure", function (info) {
            if (Array.isArray(this.properties?.[TEXT_PROPERTY])) return this._fb.card.refresh();
            const saved = info?.widgets_values ?? [];
            setTexts(this, Array.isArray(saved[0]) ? saved[0] : saved.filter((value) => typeof value === "string"));
        });
    },
});
