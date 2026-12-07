import { app } from "../../scripts/app.js";
import { NODE_COLOR_SCHEMES } from "./fbui/appearance.js";
import { T } from "./fbui/theme.js";
import { toast } from "./fbui/comfy.js";

const THEME_ID = "fbnodes-square";
const colors = NODE_COLOR_SCHEMES[0].colors;

export const FB_NODES_THEME = {
    id: THEME_ID,
    name: "FBnodes (Square)",
    colors: {
        node_slot: {},
        litegraph_base: {
            CLEAR_BACKGROUND_COLOR: T.card,
            NODE_TITLE_COLOR: T.ink,
            NODE_SELECTED_TITLE_COLOR: T.inkHover,
            NODE_TEXT_COLOR: T.inkSoft,
            NODE_DEFAULT_COLOR: colors.title,
            NODE_DEFAULT_BGCOLOR: colors.body,
            NODE_DEFAULT_BOXCOLOR: T.brand,
            NODE_DEFAULT_SHAPE: 1,
            NODE_BOX_OUTLINE_COLOR: T.ink,
            NODE_ERROR_COLOUR: T.danger,
            WIDGET_BGCOLOR: T.fill,
            WIDGET_OUTLINE_COLOR: T.plateEdge,
            WIDGET_TEXT_COLOR: T.ink,
            WIDGET_SECONDARY_TEXT_COLOR: T.label,
            WIDGET_DISABLED_TEXT_COLOR: T.faint,
        },
        comfy_base: {
            "fg-color": T.ink,
            "bg-color": colors.body,
            "comfy-menu-bg": T.panel,
            "comfy-menu-secondary-bg": T.fill,
            "comfy-input-bg": T.fill,
            "input-text": T.ink,
            "descrip-text": T.label,
            "border-color": T.plateEdge,
        },
        theme: {
            background: T.panel,
            foreground: T.ink,
            card: T.card,
            popover: T.panel,
            primary: T.brand,
            secondary: T.fill,
            muted: T.fill,
            "muted-foreground": T.label,
            accent: T.fillHover,
            destructive: T.danger,
            border: T.plateEdge,
            input: T.fill,
            ring: T.brand,
            node: colors.body,
            "node-header": colors.title,
            "node-foreground": T.inkSoft,
            "node-border": T.plateEdge,
            "node-radius": "0px",
        },
    },
};

app.registerExtension({
    name: "FBnodes.Theme",
    async setup() {
        try {
            const settings = app.extensionManager.setting;
            const existing = settings.get("Comfy.CustomColorPalettes") ?? {};
            if (typeof existing !== "object" || Array.isArray(existing)) {
                throw new Error("Custom color palettes are not a dictionary.");
            }
            if (Object.hasOwn(existing, THEME_ID)) return;
            // ComfyUI loads its theme store after extension setup. Its palette
            // service would overwrite unloaded palettes and change the active theme.
            const result = await settings.set("Comfy.CustomColorPalettes", {
                ...existing,
                [THEME_ID]: FB_NODES_THEME,
            });
            if (result?.status && !["saved", "unchanged"].includes(result.status)) {
                throw new Error(`Setting write ${result.status}.`);
            }
        } catch (error) {
            toast(`Could not register the FBnodes theme: ${String(error?.message ?? error)}`, {
                severity: "error", summary: "FBnodes Theme",
            });
        }
    },
});
