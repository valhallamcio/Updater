/*
 * File: pickPlayer.js
 * Project: valhalla-updater
 * -----
 * The player option of the staff commands: a name or an id in, one player with an id out.
 * One clear hit goes on without a click. Everything else asks, or ends with nothing sent.
 */

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder
} = require('discord.js');
const playerTarget = require('../../../modules/playerTarget');
const sessionLogger = require('../../../modules/sessionLogger');

const PICK_MS = 120000;

/** Name, id and last seen for a question to staff. */
function describe(player) {
    const seen = player.lastSeen ? `<t:${Math.floor(player.lastSeen.getTime() / 1000)}:R>` : 'unknown';
    return `${playerTarget.label(player)}, last seen ${seen}`;
}

function candidateLine(c) {
    return `${describe(c)}, ${c.holdsName ? 'has this name now' : 'had this name earlier'}`;
}

function candidateOption(c) {
    const seen = c.lastSeen ? c.lastSeen.toISOString().slice(0, 10) : 'unknown';
    return { label: c.name, description: `${c.uuid}, last seen ${seen}, ${c.holdsName ? 'has it now' : 'had it earlier'}`, value: c.uuid };
}

/**
 * The player a staff command acts on.
 * @param {object} interaction A deferred interaction.
 * @param {string} typed What staff typed: a name or an id.
 * @returns {Promise<{uuid: string, name: string, lastSeen: Date|null}|null>} Null when nothing may be sent. The reply says why.
 */
async function pickPlayer(interaction, typed) {
    let found;
    try {
        found = await playerTarget.findPlayers(typed);
    } catch (err) {
        sessionLogger.error('PickPlayer', 'player lookup failed:', err.message);
        await interaction.editReply(`❌ The player lookup failed (${err.message}). Nothing was sent.`);
        return null;
    }
    const { sure, candidates } = found;
    if (candidates.length === 0) {
        await interaction.editReply(`❌ Nobody is known as **${typed}**. Nothing was sent. An earlier name may need its exact capitals, the id of the player always works.`);
        return null;
    }
    if (sure) return candidates[0];

    const shown = candidates.slice(0, 25);
    const embed = new EmbedBuilder()
        .setColor(0xe67e22)
        .setTitle(`Which player is "${typed}"?`)
        .setDescription([
            shown.length === 1 ? 'Nobody has this name now. This player had it earlier:' : 'More than one player has or had this name:',
            ...shown.map(candidateLine)
        ].join('\n'))
        .setFooter({ text: 'Nothing is sent before you pick. Name changes since April 2026 can be missing here.' });
    const msg = await interaction.editReply({
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(
                new StringSelectMenuBuilder().setCustomId('pick-player').setPlaceholder('Pick the player').addOptions(shown.map(candidateOption))),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary))
        ]
    });

    let press;
    try {
        press = await msg.awaitMessageComponent({
            filter: i => i.user.id === interaction.user.id,
            time: PICK_MS
        });
    } catch {
        await interaction.editReply({ content: 'Nobody was picked. Nothing was sent.', embeds: [], components: [] });
        return null;
    }
    const target = press.customId === 'pick-player' ? shown.find(c => c.uuid === press.values[0]) : null;
    if (!target) {
        await press.update({ content: 'Cancelled. Nothing was sent.', embeds: [], components: [] });
        return null;
    }
    await press.update({ content: `Picked ${playerTarget.label(target)}.`, embeds: [], components: [] });
    return target;
}

/**
 * The `target` of an operation that the jars of today find by name alone: the id, and the name the
 * server has for that id at this moment. For somebody offline it is the name of the last login. That
 * one is sent only when nobody else has or had it, and after one more click.
 * @param {object} interaction The interaction of the staff member.
 * @param {string} server Server tag or id.
 * @param {{uuid: string, name: string, lastSeen: Date|null}} player From pickPlayer.
 * @param {function} send Shows a payload and gives the message back (editReply or followUp).
 * @param {string} [what] What goes by the name, for the texts.
 * @returns {Promise<{uuid: string, name: string}|null>} Null when nothing may be sent. The reply says why.
 */
async function namedTarget(interaction, server, player, send, what = 'this operation') {
    const who = playerTarget.label(player);
    let answered;
    let alone;
    try {
        const online = await playerTarget.onlineName(server, player.uuid);
        if (online.name) return { uuid: player.uuid, name: online.name };
        ({ answered } = online);
        alone = await playerTarget.holdsNameAlone(player);
    } catch (err) {
        await send(`❌ Could not check ${who} on **${server}** (${err.response?.data?.error?.message ?? err.message}). Nothing was sent.`);
        return null;
    }
    if (!alone) {
        const state = answered ? `${who} is not online on **${server}**` : `No answer from the server **${server}** about ${who}`;
        await send(`❌ ${state}, and somebody else has or had this name. Nothing was sent. On the jars of today ${what} finds the player by the name, so it can only go out while this player is online.`);
        return null;
    }

    const state = answered
        ? `${describe(player)}, is not online on **${server}**. It can wait up to 7 days and runs at the next login.`
        : `No answer from the server **${server}** about ${describe(player)}. It can wait up to 7 days and runs once the server answers and the player is online.`;
    const msg = await send({
        content: `⚠️ ${state} On the jars of today ${what} finds the player by the name **${player.name}**, not by the id.`,
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('queue').setLabel(answered ? 'Run it at the next login' : 'Let it wait').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary))]
    });
    let press;
    try {
        press = await msg.awaitMessageComponent({
            filter: i => i.user.id === interaction.user.id,
            time: PICK_MS
        });
    } catch {
        await interaction.editReply({ message: msg, content: `Nobody confirmed for ${who}. Nothing was sent.`, components: [] });
        return null;
    }
    if (press.customId !== 'queue') {
        await press.update({ content: 'Cancelled. Nothing was sent.', components: [] });
        return null;
    }
    await press.update({ content: `Goes out and waits for ${who} on **${server}**.`, components: [] });
    return { uuid: player.uuid, name: player.name };
}

module.exports = { pickPlayer, namedTarget, describe };
