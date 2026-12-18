import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder
} from 'discord.js';
import { pendingRegistrations, adminChannelId, MAX_NICKNAME_SUGGESTIONS, resolveServerName } from '../core/ranking-constants.js';
import { lookupNickname, lookupTopNicknames, lookupNicknameWithSearch } from '../core/ranking-service.js';
import { findNicknameOwner } from '../core/ranking-dedup.js';
import { buildOwnerApprovalButtons } from './ranking-approvals.js';

// ==========================================
// 👑 OWNER REGISTRATION MODAL HANDLER
// ==========================================
// The user first confirms their EXACT character name via fuzzy suggestions (if any),
// then the request is sent to the admin channel for approval.

// ── Message helpers for the "similar names" confirmation step ──
function buildSelectionContent(typedNickname, selectedNickname) {
    return `🔍 **We found similar names in the ranking.**\n\n` +
        `1️⃣ Pick your **EXACT** character name in the menu below.\n` +
        `2️⃣ Then click **✅ Confirm & Submit**.\n\n` +
        `If none matches, keep **📝 As typed** and an admin will review it.\n\n` +
        `✅ **Selected:** \`${selectedNickname}\``;
}

function buildSelectionComponents(userId, typedNickname, suggestions, selectedNickname) {
    const selectOptions = [
        new StringSelectMenuOptionBuilder()
            .setLabel(`📝 As typed: ${typedNickname.substring(0, 80)}`)
            .setValue(typedNickname)
            .setDescription('Use the nickname exactly as typed')
            .setDefault(selectedNickname === typedNickname),
        ...suggestions.slice(0, MAX_NICKNAME_SUGGESTIONS).map(s => new StringSelectMenuOptionBuilder()
            .setLabel(`🔍 ${s.nickname.substring(0, 80)} (${s.serverName})`)
            .setValue(s.nickname)
            .setDescription(s.inAlliedClan ? `✅ Allied clan - ${s.clanName}` : `❌ Not allied - ${s.clanName}`)
            .setDefault(s.nickname === selectedNickname)
        )
    ];

    return [
        new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId(`user_select_reg_nickname_${userId}`)
                .setPlaceholder('Select your EXACT character name')
                .addOptions(selectOptions)
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`confirm_reg_nickname_${userId}`)
                .setLabel('✅ Confirm & Submit')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`cancel_reg_nickname_${userId}`)
                .setLabel('❌ Cancel')
                .setStyle(ButtonStyle.Secondary)
        )
    ];
}

export async function handleOwnerRegistrationModal(interaction, db, saveLocalStorage, logEvent) {
    if (!db.users) db.users = {};
    try {
        await interaction.deferReply({ flags: 64 });
    } catch (e) {
        // Interaction expired (10062) or already acknowledged — can't respond
        console.warn(`⚠️ [Registration] deferReply failed for ${interaction.user.tag}: ${e.message}`);
        return;
    }

    const nickname = interaction.fields.getTextInputValue('owner_nickname').trim().normalize('NFC');
    const userId = interaction.user.id;

    // ── Check if user already has a registration (can't register a second account) ──
    if (db.users[userId] && (db.users[userId].registeredAt || db.users[userId].manual === true)) {
        const existingNick = db.users[userId].nickname;
        logEvent(`❌ ${interaction.user.tag} tried to register as "${nickname}" but already registered as "${existingNick}" — rejected`);
        return interaction.editReply(`❌ **You are already registered!**\nYour account is already registered as **${existingNick}**.\n\nUse **🔄 Update My Registration** on the panel if your in-game name changed.\nYou cannot register a second account.`);
    }

    const nicknameOwner = findNicknameOwner(db.users, nickname, userId);
    if (nicknameOwner) {
        logEvent(`❌ ${interaction.user.tag} tried to register as "${nickname}" but name already taken by user ${nicknameOwner.id}`);
        return interaction.editReply('❌ This character name is already registered by another user.');
    }

    // ── Fuzzy suggestions: let the USER pick the exact name before approval ──
    const topSuggestions = lookupTopNicknames(nickname, db, null, MAX_NICKNAME_SUGGESTIONS);
    const suggestions = topSuggestions.filter(s => s.nickname.toLowerCase() !== nickname.toLowerCase());

    if (suggestions.length > 0) {
        // Preserve any admin-panel reference from a previous submission so the
        // resubmission can UPDATE that panel instead of posting a duplicate.
        const storedSuggestions = suggestions.slice(0, MAX_NICKNAME_SUGGESTIONS).map(s => ({
            nickname: s.nickname,
            serverName: s.serverName,
            clanName: s.clanName,
            inAlliedClan: !!s.inAlliedClan
        }));

        pendingRegistrations[userId] = {
            ...pendingRegistrations[userId],
            nickname,
            timestamp: Date.now(),
            selectedNickname: nickname,
            suggestions: storedSuggestions,
            awaitingSelection: true
        };
        saveLocalStorage();

        logEvent(`🔍 ${interaction.user.tag} submitted registration "${nickname}" — ${suggestions.length} fuzzy suggestion(s) shown for user to confirm`);
        return interaction.editReply({
            content: buildSelectionContent(nickname, nickname),
            components: buildSelectionComponents(userId, nickname, storedSuggestions, nickname)
        });
    }

    return submitOwnerRegistration(interaction, db, saveLocalStorage, logEvent, userId, nickname);
}

// ==========================================
// 🔄 REGISTRATION UPDATE MODAL HANDLER
// ==========================================
// A registered member changes the character name tied to their account.
// The change is NOT applied immediately: it goes to the approvals channel and
// is only written to the database once an administrator approves it.

export async function handleUpdateRegistrationModal(interaction, db, saveLocalStorage, logEvent) {
    if (!db.users) db.users = {};
    try {
        await interaction.deferReply({ flags: 64 });
    } catch (e) {
        console.warn(`⚠️ [Update] deferReply failed for ${interaction.user.tag}: ${e.message}`);
        return;
    }

    const userId = interaction.user.id;
    const userData = db.users[userId];

    if (!userData || !(userData.registeredAt || userData.manual === true)) {
        return interaction.editReply('❌ You are not registered. Use **👑 Register as Owner** first.');
    }

    const oldNickname = userData.nickname || '';
    const newNickname = interaction.fields.getTextInputValue('update_nickname').trim().normalize('NFC');

    if (newNickname.toLowerCase() === oldNickname.trim().normalize('NFC').toLowerCase()) {
        logEvent(`❌ ${interaction.user.tag} submitted a registration update with the same nickname "${oldNickname}" — ignored`);
        return interaction.editReply(`❌ You are already registered as **${oldNickname}**. Type a different in-game name to request a change.`);
    }

    const takenBy = findNicknameOwner(db.users, newNickname, userId);
    if (takenBy) {
        logEvent(`❌ ${interaction.user.tag} tried to update registration to "${newNickname}" but the name is registered by user ${takenBy.id}`);
        return interaction.editReply(`❌ **${newNickname}** is already registered by another user.`);
    }

    if (!adminChannelId) {
        logEvent(`❌ ${interaction.user.tag} tried to update their registration to "${newNickname}" but admin channel not configured`);
        return interaction.editReply('❌ Admin approval channel not configured. Use !setadminchannel first.');
    }

    const adminChannel = interaction.guild.channels.cache.get(adminChannelId);
    if (!adminChannel) {
        logEvent(`❌ ${interaction.user.tag} tried to update their registration but admin channel ${adminChannelId} not found`);
        return interaction.editReply('❌ Admin approval channel not found. Contact an administrator.');
    }

    const lookup = await lookupNicknameWithSearch(newNickname, db);
    let rankingStatus = '❌ Not found in ranking';
    let alliedClanStatus = '❌ Not in allied clan';

    if (lookup.found) {
        rankingStatus = `✅ Found — ${lookup.serverName} (${lookup.clanName})`;
        if (lookup.inAlliedClan) alliedClanStatus = '✅ Yes — Allied clan';
    }

    const adminMsg = await adminChannel.send({
        content: `🔄 **Registration Update Request**\n\n👤 **User:** ${interaction.user.toString()} (${interaction.user.tag})\n🆔 **ID:** ${userId}\n📝 **Current name:** ${oldNickname}\n📝 **New name:** ${newNickname}\n🔍 **Ranking:** ${rankingStatus}\n🤝 **Allied Clan:** ${alliedClanStatus}\n🕐 **Date:** ${new Date().toLocaleString('en-US')}`,
        components: [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`approve_update_${userId}-yes`).setLabel('✅ Approve Update').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`approve_update_${userId}-no`).setLabel('❌ Reject').setStyle(ButtonStyle.Danger)
            )
        ]
    });

    if (!db.pendingUpdates) db.pendingUpdates = {};
    db.pendingUpdates[userId] = {
        oldNickname,
        newNickname,
        timestamp: Date.now(),
        channelId: adminChannel.id,
        messageId: adminMsg.id
    };
    saveLocalStorage();

    logEvent(`🔄 ${interaction.user.tag} requested a registration update: "${oldNickname}" → "${newNickname}" — awaiting admin approval`);
    return interaction.editReply('✅ **Update sent for approval!** An administrator will review it shortly. Your current registration stays active until then.');
}

// ── User confirms the exact nickname from the fuzzy suggestions ──
export async function handleUserSelectRegistrationNickname(interaction, db, saveLocalStorage, logEvent) {
    try {
        await interaction.deferUpdate();
    } catch (e) {
        console.warn(`⚠️ [Registration] deferUpdate failed for ${interaction.user.tag}: ${e.message}`);
        return;
    }

    const userId = interaction.customId.replace('user_select_reg_nickname_', '');
    const selectedNick = interaction.values[0];

    // The menu is ephemeral, but its custom id carries the intended user: never
    // let a different account alter someone else's pending registration.
    if (interaction.user.id !== userId) {
        return interaction.editReply({ content: '❌ This registration menu belongs to another user.', components: [] }).catch(() => {});
    }

    const pending = pendingRegistrations[userId];

    if (!pending || !pending.awaitingSelection) {
        return interaction.editReply({ content: '⌛ This registration has expired or was already submitted.', components: [] }).catch(() => {});
    }

    const nicknameOwner = findNicknameOwner(db.users, selectedNick, userId);
    if (nicknameOwner) {
        logEvent(`❌ ${interaction.user.tag} selected "${selectedNick}" but the name is already registered by ${nicknameOwner.id}`);
        return interaction.editReply({
            content: `❌ **That character name is already registered by another user.**\nPick a different name from the menu below.`,
            components: interaction.message?.components || []
        }).catch(() => {});
    }

    // Store the choice and wait for the explicit Confirm button; selecting from
    // the menu alone must not submit (users got stuck when they only looked at it).
    pending.selectedNickname = selectedNick;
    saveLocalStorage();

    logEvent(`🔍 ${interaction.user.tag} picked "${selectedNick}" for registration (was "${pending.nickname}") — waiting for Confirm`);
    const suggestions = pending.suggestions || [];
    if (suggestions.length > 0) {
        return interaction.editReply({
            content: buildSelectionContent(pending.nickname, selectedNick),
            components: buildSelectionComponents(userId, pending.nickname, suggestions, selectedNick)
        }).catch(() => {});
    }
    return interaction.editReply({
        content: buildSelectionContent(pending.nickname, selectedNick),
        components: interaction.message?.components || []
    }).catch(() => {});
}

// ── Button: user confirms the selected nickname and submits the request ──
export async function handleConfirmRegistrationNickname(interaction, db, saveLocalStorage, logEvent) {
    try {
        await interaction.deferUpdate();
    } catch (e) {
        console.warn(`⚠️ [Registration] deferUpdate failed for ${interaction.user.tag}: ${e.message}`);
        return;
    }

    const userId = interaction.customId.replace('confirm_reg_nickname_', '');

    if (interaction.user.id !== userId) {
        return interaction.followUp({ content: '❌ This registration menu belongs to another user.', flags: 64 }).catch(() => {});
    }

    const pending = pendingRegistrations[userId];
    if (!pending || !pending.awaitingSelection) {
        return interaction.editReply({ content: '⌛ This registration has expired or was already submitted.', components: [] }).catch(() => {});
    }

    const selectedNick = pending.selectedNickname || pending.nickname;
    delete pending.awaitingSelection;
    saveLocalStorage();

    logEvent(`🔍 ${interaction.user.tag} confirmed exact nickname "${selectedNick}" for registration (was "${pending.nickname}")`);
    return submitOwnerRegistration(interaction, db, saveLocalStorage, logEvent, userId, selectedNick);
}

// ── Button: user cancels the registration selection step ──
export async function handleCancelRegistrationNickname(interaction, db, saveLocalStorage, logEvent) {
    try {
        await interaction.deferUpdate();
    } catch (e) {
        console.warn(`⚠️ [Registration] deferUpdate failed for ${interaction.user.tag}: ${e.message}`);
        return;
    }

    const userId = interaction.customId.replace('cancel_reg_nickname_', '');

    if (interaction.user.id !== userId) {
        return interaction.followUp({ content: '❌ This registration menu belongs to another user.', flags: 64 }).catch(() => {});
    }

    const pending = pendingRegistrations[userId];
    if (pending && pending.awaitingSelection) {
        delete pendingRegistrations[userId];
        saveLocalStorage();
    }

    logEvent(`❌ ${interaction.user.tag} cancelled registration selection`);
    return interaction.editReply({
        content: '❌ **Registration cancelled.**\n\nYou can register again from the panel whenever you want.',
        components: []
    }).catch(() => {});
}

// ── Shared: create the pending registration and notify the admin channel ──
async function submitOwnerRegistration(interaction, db, saveLocalStorage, logEvent, userId, nickname) {
    // Final gate: the nickname must still be free (it may have been registered
    // by someone else while this user was choosing from the suggestions).
    const nicknameOwner = findNicknameOwner(db.users, nickname, userId);
    if (nicknameOwner) {
        // Keep the pending record (and the selection menu) so the user can retry
        // with another name instead of losing the whole submission.
        logEvent(`❌ ${interaction.user.tag} tried to submit "${nickname}" but the name is already registered by ${nicknameOwner.id}`);
        return interaction.editReply({
            content: '❌ **This character name is already registered by another user.**\n\nContact an administrator if you believe this is a mistake.',
            components: []
        });
    }

    if (!adminChannelId) {
        logEvent(`❌ ${interaction.user.tag} tried to register as "${nickname}" but admin channel not configured`);
        delete pendingRegistrations[userId];
        return interaction.editReply('❌ Admin approval channel not configured. Use !setadminchannel first.');
    }

    const adminChannel = interaction.guild.channels.cache.get(adminChannelId);
    if (!adminChannel) {
        logEvent(`❌ ${interaction.user.tag} tried to register as "${nickname}" but admin channel ${adminChannelId} not found`);
        delete pendingRegistrations[userId];
        return interaction.editReply('❌ Admin approval channel not found. Contact an administrator.');
    }

    const lookup = await lookupNicknameWithSearch(nickname, db);

    let rankingStatus = '❌ Not found in ranking';
    let alliedClanStatus = '❌ Not in allied clan';
    let fuzzyNote = '';

    if (lookup.found) {
        rankingStatus = `✅ Found — ${lookup.serverName} (${lookup.clanName})`;

        if (!lookup.exactMatch && lookup.fuzzySuggestion) {
            fuzzyNote = `\n🔍 **Fuzzy suggestion:** "${nickname}" → "${lookup.fuzzySuggestion}"`;
            logEvent(`👑 ${interaction.user.tag} — fuzzy suggestion: "${nickname}" → "${lookup.fuzzySuggestion}" (${lookup.serverName})`);
        }

        if (lookup.inAlliedClan) {
            alliedClanStatus = '✅ Yes — Allied clan';
        }
    }

    const panelContent = `👑 **New Owner Registration**\n\n👤 **User:** ${interaction.user.toString()} (${interaction.user.tag})\n🆔 **ID:** ${userId}\n📝 **Nickname:** ${nickname}${fuzzyNote}\n🔍 **Ranking:** ${rankingStatus}\n🤝 **Allied Clan:** ${alliedClanStatus}\n🕐 **Date:** ${new Date().toLocaleString('en-US')}`;
    const panelComponents = [buildOwnerApprovalButtons(userId, lookup.found && lookup.inAlliedClan)];

    // A user can submit again while a previous request is still pending. Reuse the
    // existing admin panel (edit in place) so the channel is never spammed with
    // duplicate approval messages for the same person; only send a new one when
    // the previous message no longer exists.
    const previous = pendingRegistrations[userId];
    let adminMsg = null;
    if (previous?.channelId === adminChannel.id && previous?.messageId) {
        const existingMsg = await adminChannel.messages.fetch(previous.messageId).catch(() => null);
        if (existingMsg) {
            adminMsg = await existingMsg.edit({ content: panelContent, components: panelComponents }).catch(() => null);
        }
    }
    const reusedPanel = !!adminMsg;
    if (!adminMsg) {
        adminMsg = await adminChannel.send({ content: panelContent, components: panelComponents });
    }

    pendingRegistrations[userId] = {
        nickname,
        timestamp: Date.now(),
        selectedNickname: nickname,
        channelId: adminChannel.id,
        messageId: adminMsg.id
    };
    saveLocalStorage();

    logEvent(`👑 ${interaction.user.tag} submitted owner registration for "${nickname}" — ${reusedPanel ? 'admin approval panel updated' : 'awaiting admin approval'}`);
    return interaction.editReply('✅ **Registration sent for approval!** An administrator will review it shortly.');
}
