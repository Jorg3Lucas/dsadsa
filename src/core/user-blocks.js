// ==========================================
// 🚫 CLAIM BLOCKS — per-user floor blocklist
// Config: blocked-claims.json in the project root:
//   { "123456789": ["ms11"], "987654321": ["sp12", "ms12"] }
// Values: "sp12", "ms11", "ms12", a panel key (e.g. "11squareevents")
// or "all" (every claim).
// ==========================================

import fs from "fs";
import path from "path";
import { logger } from "./logger.js";
import { getMsg } from "./lang.js";

const blocksPath = path.resolve("./blocked-claims.json");

// Panel keys that belong to SP12 (the other 12* keys belong to MS12).
const SP12_PANEL_KEYS = ["12peak", "12randomevent", "12goblin"];

// CustomId prefixes of every claim/queue flow.
const CLAIM_PREFIXES = [
    "egfixclaim",
    "egslide", "egnextside", "egticket",
    "antislide", "antinextside", "antiticket", "antiversion",
    "antipwdask-yes", "antipwdask-no", "antipwdaskmodal", "antipwdmodal",
    "summonslide", "summonnextside", "summonticket"
];

let blocks = {};

function loadBlocks() {
    try {
        if (!fs.existsSync(blocksPath)) return;
        const parsed = JSON.parse(fs.readFileSync(blocksPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) blocks = parsed;
    } catch (err) {
        logger.error("UserBlocks", "Error loading blocked-claims.json", err);
    }
}

loadBlocks();

// Floor (ms11 / ms12 / sp12) a panel belongs to, or null for other panels.
export function floorFromPanelKey(panelKey) {
    if (!panelKey) return null;
    if (panelKey.startsWith("11")) return "ms11";
    if (!panelKey.startsWith("12")) return null;
    return SP12_PANEL_KEYS.includes(panelKey) ? "sp12" : "ms12";
}

/** Whether a user is blocked from claiming a panel. @param {string} uid @param {string} panelKey @returns {boolean} */
export function isClaimBlocked(uid, panelKey) {
    const list = blocks[uid];
    if (!Array.isArray(list) || list.length === 0) return false;
    if (list.includes("all") || list.includes("*")) return true;
    if (list.includes(panelKey)) return true;
    const floor = floorFromPanelKey(panelKey);
    return !!floor && list.includes(floor);
}

/** Panel key of a claim-related interaction (button, select menu or modal), or null. @param {object} interaction @returns {string|null} */
export function panelKeyFromClaimInteraction(interaction) {
    const cid = interaction?.customId;
    if (!cid || typeof cid !== "string") return null;

    if (interaction.isButton?.()) {
        const parts = cid.split("-");
        if (parts.length >= 3 && parts[0] === "floor" && (parts[2] === "claim" || parts[2] === "next")) {
            return parts[1];
        }
    }

    for (const prefix of CLAIM_PREFIXES) {
        if (cid.startsWith(`${prefix}-`)) return cid.slice(prefix.length + 1).split("-")[0];
    }
    return null;
}

/** Block message for this interaction, or null when the user may claim. @param {object} interaction @param {string} uid @returns {string|null} */
export function checkClaimBlock(interaction, uid) {
    const panelKey = panelKeyFromClaimInteraction(interaction);
    if (!panelKey || !isClaimBlocked(uid, panelKey)) return null;
    const floor = floorFromPanelKey(panelKey);
    return getMsg("rooms.claimBlockedByAdmin", { floor: (floor || "this").toUpperCase() });
}

/** Reload blocked-claims.json from disk. */
export function reloadClaimBlocks() {
    loadBlocks();
}
