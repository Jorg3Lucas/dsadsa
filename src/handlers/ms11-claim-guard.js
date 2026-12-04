// ==========================================
// 👹 MS11 CLAIM GUARD
// Restricts the MS11 goblin claim during the
// first 5 minutes after its spawn.
// ==========================================

import { db, saveLocalStorage } from "../core/state.js";
import { getLocalTime } from "../core/time-utils.js";
import { STATUS_CLAIMED } from "../core/constants.js";

/** Panel key of the MS11 goblin. */
export const MS11_PANEL_KEY = "11msgoblin";

/** Member allowed to claim MS11 during the spawn lock. */
export const MS11_EXEMPT_USER_ID = "1441611106845196481";

const SPAWN_LOCK_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const CLAIM_BAN_MS = 12 * 60 * 60 * 1000;

// Daily key on the game clock (UTC+2, no DST).
function dateKey() {
    const now = getLocalTime();
    return `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
}

// Attempt counters and MS11-only bans live on a reserved db key so they persist
// with the claim database and are skipped by every panel loop (keys starting
// with "_"). The ban is local to MS11 and never touches the shared punishments.
function getGuard() {
    if (!db._ms11Guard || typeof db._ms11Guard !== "object") {
        db._ms11Guard = { date: dateKey(), attempts: {}, bans: {} };
    }
    const guard = db._ms11Guard;
    if (!guard.attempts || typeof guard.attempts !== "object") guard.attempts = {};
    if (!guard.bans || typeof guard.bans !== "object") guard.bans = {};
    const today = dateKey();
    if (guard.date !== today) {
        guard.date = today;
        guard.attempts = {};
    }
    return guard;
}

/** Whether a user is allowed to claim MS11 during the spawn lock. */
export function isMs11Exempt(uid) {
    return uid === MS11_EXEMPT_USER_ID;
}

/** Milliseconds left on the MS11 claim ban (0 when not banned). */
export function getMs11BanRemaining(uid) {
    const guard = getGuard();
    const until = Number(guard.bans[uid]) || 0;
    if (!until) return 0;
    const remaining = until - Date.now();
    if (remaining <= 0) {
        delete guard.bans[uid];
        saveLocalStorage();
        return 0;
    }
    return remaining;
}

/** Stamp the moment the MS11 goblin spawned (room became available). */
export function markMs11Spawn(panel, at = Date.now()) {
    if (panel && panel.ms11) panel.ms11._spawnedAt = at;
}

/** Milliseconds left on the spawn lock (0 when the room is not claimable or already claimed). */
export function getMs11SpawnLockRemaining(panel) {
    const room = panel && panel.ms11;
    if (!room || room.status === STATUS_CLAIMED) return 0;
    const spawnedAt = Number(room._spawnedAt);
    if (!spawnedAt) return 0;
    const remaining = spawnedAt + SPAWN_LOCK_MS - Date.now();
    return remaining > 0 ? remaining : 0;
}

/**
 * Register a blocked claim attempt. On the 3rd attempt of the day the user is
 * banned from claiming MS11 for 12 hours (MS11 only, other panels unaffected).
 * @param {string} uid
 * @returns {{ attempts: number, remaining: number, banned: boolean }}
 */
export function registerMs11Attempt(uid) {
    const guard = getGuard();
    const attempts = (guard.attempts[uid] || 0) + 1;
    let banned = false;

    if (attempts >= MAX_ATTEMPTS) {
        delete guard.attempts[uid];
        guard.bans[uid] = Date.now() + CLAIM_BAN_MS;
        banned = true;
    } else {
        guard.attempts[uid] = attempts;
    }

    saveLocalStorage();
    return { attempts, remaining: Math.max(0, MAX_ATTEMPTS - attempts), banned };
}
