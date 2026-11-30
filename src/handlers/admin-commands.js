// ==========================================
// 👑 ADMIN TEXT COMMANDS
// !reset [key|all] — open reset menu / reset a panel directly
// !reserve @user  — start the Fury/Frenzy reservation flow
// !logs            — send the claim log accumulated so far today
// (!kick lives in kick-command.js)
// ==========================================

import {
    PermissionFlagsBits,
    ActionRowBuilder,
    StringSelectMenuBuilder
} from 'discord.js';
import { getMsg } from '../core/lang.js';
import { dispatchDailyLogs } from '../core/daily-logs.js';
import { db } from '../core/state.js';
import { refreshVisualPanel, resetPanelData } from './panel-utils.js';
import { reserveFlowCache } from '../interactions/admin-reserve.js';

// Strip emojis from titles for select menu labels
function stripEmojis(str) {
    return String(str || '').replace(/[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD00-\uDFFF]/g, '').trim();
}

function hasManageMessages(msg) {
    return msg.member && msg.member.permissions.has(PermissionFlagsBits.ManageMessages);
}

// ==========================================
// 🔄 !RESET — build and post the reset menu
// ==========================================

function buildResetOptions() {
    const options = [];
    for (const key in db) {
        const current = db[key];
        if (!current || key.startsWith('_')) continue;
        options.push({
            label: stripEmojis(current.title).slice(0, 100),
            description: `Key: ${key}`,
            value: key
        });
    }
    if (options.length > 1) {
        options.unshift({ label: '🔄 Reset ALL Panels', description: 'Reset all panels to defaults', value: '__all__' });
    }
    return options;
}

async function handleResetDirect(msg, resetKey) {
    if ('all' === resetKey) {
        let count = 0;
        for (const key in db) {
            if (!db[key] || key.startsWith('_')) continue;
            resetPanelData(key);
            refreshVisualPanel(key);
            count++;
        }
        return msg.reply(`✅ Reset ${count} panels to defaults.`).catch(() => {});
    }

    if (!db[resetKey]) {
        return msg.reply(getMsg('system.resetPanelNotFound', { key: resetKey })).catch(() => {});
    }
    resetPanelData(resetKey);
    refreshVisualPanel(resetKey);
    return msg.reply(getMsg('system.resetPanelSuccess', { key: resetKey })).catch(() => {});
}

// ==========================================
// 🔒 !RESERVE — start the reservation flow
// ==========================================

async function handleReserve(msg) {
    const targetUser = msg.mentions.users.first();
    if (!targetUser) {
        return msg.reply(getMsg('reserve.interactive.noUser')).catch(() => {});
    }

    const uid = msg.author.id;
    reserveFlowCache[uid] = {
        targetUserId: targetUser.id,
        targetUserName: targetUser.username,
        step: 'event'
    };

    await msg.reply({
        content: getMsg('reserve.interactive.selectEvent'),
        components: [new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('reserve-select-event')
                .setPlaceholder('Choose event...')
                .addOptions([
                    { label: 'Fury', value: 'fury', emoji: '🔴' },
                    { label: 'Frenzy', value: 'frenzy', emoji: '🟣' }
                ])
        )]
    }).catch(() => {});

    try { await msg.delete(); } catch (e) {}
}

// ==========================================
// 📄 !LOGS — send the claim log accumulated up to now
// ==========================================

async function handleLogs(msg) {
    // Forced dispatch: sends the report without clearing the accumulated queue,
    // so the scheduled 18:00 report still contains the whole day.
    const sent = await dispatchDailyLogs(true, msg.channel);

    if (!sent) {
        return msg.reply('❌ Could not send the claim report in this channel.').catch(() => {});
    }
    return msg.reply('✅ Claim report sent above (partial, up to now). The daily log was NOT cleared.').catch(() => {});
}

// ==========================================
// 🎯 MAIN DISPATCH
// ==========================================

/** Registers the !reset / !reserve / !logs text command listener. @param {import('discord.js').Client} client */
export function initAdminCommands(client) {
    client.on('messageCreate', async (message) => {
        if (message.author.bot || !message.content.startsWith('!')) return;

        const args = message.content.slice(1).trim().split(/ +/);
        const command = args.shift().toLowerCase();

        if (!['reset', 'reserve', 'logs'].includes(command)) return;

        if (!hasManageMessages(message)) {
            return message.reply(getMsg('system.permissionDeniedManageMessages')).catch(() => {});
        }

        // ── !reset [key|all] ──
        if (command === 'reset') {
            const target = args[0];
            if (target) {
                return handleResetDirect(message, target.toLowerCase());
            }
            const options = buildResetOptions();
            if (options.length === 0) {
                return message.reply(getMsg('system.resetNoPanels')).catch(() => {});
            }
            await message.reply({
                content: getMsg('system.resetMenuTitle'),
                components: [new ActionRowBuilder().addComponents(
                    new StringSelectMenuBuilder()
                        .setCustomId('admin-reset-menu')
                        .setPlaceholder(getMsg('system.resetMenuPlaceholder'))
                        .addOptions(options.slice(0, 25))
                )]
            }).catch(() => {});
            try { await message.delete(); } catch (e) {}
            return;
        }

        // ── !logs ──
        if (command === 'logs') {
            return handleLogs(message);
        }

        // ── !reserve @user ──
        if (command === 'reserve') {
            return handleReserve(message);
        }
    });
}
