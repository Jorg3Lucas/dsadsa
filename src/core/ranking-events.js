import cron from 'node-cron';
import { PermissionFlagsBits } from 'discord.js';
import { MEMBER_ROLE_ID, adminChannelId, setAdminChannelId, DISCORD_SERVER_ID, WELCOME_PANEL_MESSAGE, pendingRegistrations, PENDING_MAX_AGE_MS, ensureConfig } from './ranking-constants.js';
import { unlinkPilotLinks } from './ranking-dedup.js';
import { lookupNickname } from './ranking-service.js';
import { getMsg } from '../lang/lang.js';
import { runDailySynchronization } from './ranking-sync-engine.js';
import { SYNC_CRON_EXPRESSION, SYNC_TIME_ZONE } from './sync-schedule.js';
import { setMemberNickname } from './ranking-utils.js';
import { buildWelcomePanelComponents } from '../handlers/ranking-welcome.js';
import { buildOwnerApprovalButtons } from '../handlers/ranking-approvals.js';

// ==========================================
// 💬 TEXT COMMANDS (!setadminchannel)
// ==========================================

async function handleTextCommands(message, db, saveLocalStorage) {
    if (message.author.bot || !message.content.startsWith('!')) return;
    // DM messages have no member (and no permissions getter) — reading
    // message.member.permissions below used to throw a TypeError.
    if (!message.member) return;

    const args = message.content.slice(1).trim().split(/ +/);
    const command = args.shift().toLowerCase();

    if (command === 'setadminchannel') {
        if (!message.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply('❌ You must be an Administrator to use this command.');
        }

        ensureConfig(db);
        db.config.adminChannelId = message.channel.id;
        saveLocalStorage();
        setAdminChannelId(message.channel.id);
        return message.reply(`✅ Admin approval channel set to ${message.channel.toString()}.`);
    }

    if (command === 'enablevalidation') {
        if (!message.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply('❌ You must be an Administrator to use this command.');
        }

        ensureConfig(db);
        db.config.rankingValidationEnabled = true;
        saveLocalStorage();
        return message.reply('✅ **Ranking validation ENABLED!** Members not found in any EU ranking will lose their role on next sync.');
    }

    if (command === 'disablevalidation') {
        if (!message.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply('❌ You must be an Administrator to use this command.');
        }

        ensureConfig(db);
        db.config.rankingValidationEnabled = false;
        saveLocalStorage();
        return message.reply('🔓 **Ranking validation DISABLED!** Members won\'t lose roles automatically.');
    }

    if (command === 'disablegrace') {
        if (!message.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply('❌ You must be an Administrator to use this command.');
        }

        ensureConfig(db);
        db.config.graceEnabled = false;
        saveLocalStorage();
        return message.reply('🔓 **72h Grace period DISABLED!** Members not in allied clans will lose their role immediately on the next sync (no 72h grace).\n\nUse `!enablegrace` to restore the grace period.');
    }

    if (command === 'enablegrace') {
        if (!message.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply('❌ You must be an Administrator to use this command.');
        }

        ensureConfig(db);
        db.config.graceEnabled = true;
        saveLocalStorage();
        return message.reply('✅ **72h Grace period ENABLED!** Members not in allied clans will have 72h before losing their role.\n\nUse `!disablegrace` to disable it.');
    }
}

// ==========================================
// 🎧 DISCORD EVENT HANDLERS
// ==========================================

/**
 * Restore admin approval messages for pending registrations on bot startup.
 * If any admin approval message was deleted, re-sends it to the admin channel
 * with fresh approve/reject buttons.
 */
async function restoreAdminApprovalMessages(client, db, saveLocalStorage, logEvent) {
    try {
        const pendingEntries = Object.entries(pendingRegistrations);
        if (pendingEntries.length === 0) return;

        const guild = client.guilds.cache.get(DISCORD_SERVER_ID);
        if (!guild) {
            logEvent('⚠️ [Admin Panel Restore] Guild not found');
            return;
        }

        const adminChId = db.config?.adminChannelId || adminChannelId;
        if (!adminChId) {
            logEvent('⚠️ [Admin Panel Restore] No admin channel configured');
            return;
        }

        const adminChannel = guild.channels.cache.get(adminChId);
        if (!adminChannel) {
            logEvent('⚠️ [Admin Panel Restore] Admin channel not found');
            return;
        }

        let restoredCount = 0;
        let expiredCount = 0;

        // ── Phase 1 (serial): filter + check existing admin messages ──
        // Existing-message lookups stay serial because each registration's
        // outcome (exists / expired / needs re-send) is decided before the next
        // one is inspected.
        const toRestore = [];
        for (const [userId, pending] of pendingEntries) {
            if (!pending.nickname) continue;

            // Registrations still awaiting the user's fuzzy-nickname selection:
            // clean up expired ones, otherwise skip (no admin panel sent yet)
            if (pending.awaitingSelection) {
                const timeSinceSelection = Date.now() - (pending.timestamp || 0);
                if (timeSinceSelection > PENDING_MAX_AGE_MS) {
                    delete pendingRegistrations[userId];
                    expiredCount++;
                }
                continue;
            }

            // Check if this registration has expired (>24h) while the bot was offline
            const timeSinceSubmission = Date.now() - (pending.timestamp || 0);
            const isExpired = timeSinceSubmission > PENDING_MAX_AGE_MS;

            // Try to fetch the existing admin message
            if (pending.channelId && pending.messageId) {
                try {
                    const existingMsg = await adminChannel.messages.fetch(pending.messageId).catch(() => null);
                    if (existingMsg) {
                        if (isExpired) {
                            // Update the message to show it's expired, remove buttons
                            await existingMsg.edit({
                                content: `⌛ **This registration has expired.** (>24h since submission)\n\n👤 **User:** <@${userId}>\n📝 **Nickname:** ${pending.nickname}\n🕐 **Submitted:** ${new Date(pending.timestamp).toLocaleString('en-US')}\n\nThe user must submit a new registration request.`,
                                components: []
                            }).catch(() => {});
                            delete pendingRegistrations[userId];
                            expiredCount++;
                        }
                        continue; // Message still exists
                    }
                } catch (e) {
                    // Message not found — will re-send
                }
            }

            // If expired and message was deleted, just remove from memory
            if (isExpired) {
                delete pendingRegistrations[userId];
                expiredCount++;
                continue;
            }

            toRestore.push({ userId, pending });
        }

        // ── Phase 2 (parallel): resolve users concurrently (pure reads) ──
        // users.fetch is read-only and can't be rate-limited — all pending
        // users resolve in a single round-trip instead of one per registration.
        const userResults = await Promise.all(toRestore.map(async ({ userId, pending }) => ({
            userId,
            pending,
            user: await client.users.fetch(userId).catch(() => null)
        })));

        // ── Phase 3 (serial): build + send admin messages (rate-limit safe) ──
        for (const { userId, pending, user } of userResults) {
            if (!user) {
                logEvent(`⚠️ [Admin Panel Restore] User ${userId} no longer exists — removing pending registration`);
                delete pendingRegistrations[userId];
                continue;
            }

            // The admin may have corrected the nickname through /pending — the
            // restored panel must show (and be approved with) the selected name.
            const nickname = pending.selectedNickname || pending.nickname;
            const lookup = lookupNickname(nickname, db);

            let rankingStatus = '❌ Not found in ranking';
            let alliedClanStatus = '❌ Not in allied clan';

            if (lookup.found) {
                rankingStatus = `✅ Found — ${lookup.serverName} (${lookup.clanName})`;
                if (lookup.inAlliedClan) {
                    alliedClanStatus = '✅ Yes — Allied clan';
                }
            }

            const newMsg = await adminChannel.send({
                content: `👑 **New Owner Registration**\n\n👤 **User:** ${user.toString()} (${user.tag})\n🆔 **ID:** ${userId}\n📝 **Nickname:** ${nickname}\n🔍 **Ranking:** ${rankingStatus}\n🤝 **Allied Clan:** ${alliedClanStatus}\n🕐 **Date:** ${new Date().toLocaleString('en-US')}`,
                components: [buildOwnerApprovalButtons(userId, lookup.found && lookup.inAlliedClan)]
            });

            pendingRegistrations[userId].channelId = adminChannel.id;
            pendingRegistrations[userId].messageId = newMsg.id;
            restoredCount++;
        }

        if (restoredCount > 0 || expiredCount > 0) {
            saveLocalStorage();
            if (restoredCount > 0) logEvent(`🔄 [Admin Panel Restore] Restored ${restoredCount} missing admin approval message(s)`);
            if (expiredCount > 0) logEvent(`🧹 [Admin Panel Restore] Marked ${expiredCount} expired registration(s) (>24h)`);
        }
    } catch (error) {
        logEvent(`❌ [Admin Panel Restore] Error: ${error.message}`);
    }
}

/**
 * Restore the welcome/fixed registration panel on bot startup.
 * If the saved panel message was deleted, re-sends it to the saved channel.
 */
async function restoreWelcomePanel(client, db, saveLocalStorage, logEvent) {
    try {
        if (!db.config?.panelChannelId) return;

        const guild = client.guilds.cache.get(DISCORD_SERVER_ID);
        if (!guild) {
            logEvent('⚠️ [Panel Restore] Guild not found');
            return;
        }

        const panelChannel = guild.channels.cache.get(db.config.panelChannelId);
        if (!panelChannel) {
            logEvent('⚠️ [Panel Restore] Saved panel channel no longer exists — clearing config');
            delete db.config.panelChannelId;
            delete db.config.panelMessageId;
            saveLocalStorage();
            return;
        }

        // Try to fetch the saved panel message
        if (db.config.panelMessageId) {
            try {
                const msg = await panelChannel.messages.fetch(db.config.panelMessageId);
                if (msg) {
                    logEvent('✅ [Panel Restore] Welcome panel already exists — no restoration needed');
                    return; // Panel still exists
                }
            } catch (e) {
                // Message not found (deleted) — will re-send below
            }
        }

        // Re-send the panel
        const newMsg = await panelChannel.send({ content: WELCOME_PANEL_MESSAGE, components: buildWelcomePanelComponents() });
        db.config.panelMessageId = newMsg.id;
        saveLocalStorage();
        logEvent('🔄 [Panel Restore] Welcome panel was missing — re-sent and saved new message ID');
    } catch (error) {
        logEvent(`❌ [Panel Restore] Failed to restore welcome panel: ${error.message}`);
    }
}

export function initMir4BotEvents(client, db, saveLocalStorage, logEvent) {
    // Ensure db.config and alliedClans are initialized
    ensureConfig(db);

    // Load persisted admin channel ID on startup
    if (db.config?.adminChannelId && !adminChannelId) {
        setAdminChannelId(db.config.adminChannelId);
    }

    // Restore the welcome/fixed panel on startup if it was deleted
    restoreWelcomePanel(client, db, saveLocalStorage, logEvent).catch(err => {
        logEvent(`❌ [Panel Restore] Unexpected error: ${err.message}`);
    });

    // Restore admin approval messages for pending registrations on startup
    restoreAdminApprovalMessages(client, db, saveLocalStorage, logEvent).catch(err => {
        logEvent(`❌ [Admin Panel Restore] Unexpected error: ${err.message}`);
    });

    client.on('error', (err) => {
        console.error('⚠️ [Discord Client Error Handled Safely]:', err.message);
        if (err.stack) {
            console.error('📋 [Stack Trace]:', err.stack);
        }
    });

    client.on('messageCreate', async (message) => {
        try {
            await handleTextCommands(message, db, saveLocalStorage);
        } catch (error) {
            // Events must never throw: an unhandled rejection here would crash the
            // whole process (Node exits on unhandled rejections by default).
            console.error(`❌ messageCreate handler error: ${error.message}`);
        }
    });

    client.on('guildMemberRemove', async (member) => {
        try {
            // Runs even when the member has no registration of their own: a pure
            // pilot (linked via /manualpilot) only lives in the owner's pilotIds.
            const unlinkedFrom = unlinkPilotLinks(db.users || {}, member.id);
            if (unlinkedFrom.length > 0) {
                saveLocalStorage();
                logEvent(`🔗 [Leave] Unlinked ${member.user.tag} from pilot list of ${unlinkedFrom.length} owner(s)`);
            }

            if (db.users && db.users[member.id]) {
                const userData = db.users[member.id];
                const isActuallyRegistered = userData.registeredAt || userData.manual === true;
                
                if (isActuallyRegistered) {
                    logEvent(getMsg('ranking.logs.memberLeave', { tag: member.user.tag }));
                    
                    if (userData.pilotIds && userData.pilotIds.length > 0) {
                        // Fetch + clean up every linked pilot concurrently.
                        await Promise.all(userData.pilotIds.map(async (pId) => {
                            const pilotMember = await member.guild.members.fetch(pId).catch(() => null);
                            if (pilotMember) {
                                await Promise.all([
                                    pilotMember.roles.remove(MEMBER_ROLE_ID).catch(() => {}),
                                    setMemberNickname(pilotMember, pilotMember.user.username, logEvent)
                                ]);
                                logEvent(getMsg('ranking.logs.pilotCleaned', { tag: pilotMember.user.tag }));
                            }
                        }));
                    }
                    delete db.users[member.id];
                    saveLocalStorage();
                }
            }
        } catch (error) {
            console.error(getMsg('ranking.logs.leaveError', { error: error.message }));
        }
    });

    // Daily sync — the schedule lives in sync-schedule.js so the startup
    // catch-up (index.js) uses the exact same time as this cron.
    cron.schedule(SYNC_CRON_EXPRESSION, async () => {
        await runDailySynchronization(client, db, saveLocalStorage, logEvent, true);
    }, { scheduled: true, timezone: SYNC_TIME_ZONE });
}
