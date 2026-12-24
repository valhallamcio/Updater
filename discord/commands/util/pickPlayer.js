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

function candidateLine(c) {
    const seen = c.lastSeen ? `<t:${Math.floor(c.lastSeen.getTime() / 1000)}:R>` : 'unknown';
    return `${playerTarget.label(c)}, last seen ${seen}, ${c.holdsName ? 'has this name now' : 'had this name earlier'}`;
}

function candidateOption(c) {
    const seen = c.lastSeen ? c.lastSeen.toISOString().slice(0, 10) : 'unknown';
    return { label: c.name, description: `${c.uuid}, last seen ${seen}, ${c.holdsName ? 'has it now' : 'had it earlier'}`, value: c.uuid };
}

/**
 * The player a staff command acts on.
 * @param {object} interaction A deferred interaction.
 * @param {string} typed What staff typed: a name or an id.
 * @returns {Promise<{uuid: string, name: string}|null>} Null when nothing may be sent. The reply says why.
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
        .setFooter({ text: 'Nothing is sent before you pick.' });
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
 * server has for that id at this moment. Offline, the name could be somebody else's at the next login.
 * @param {string} server Server tag or id.
 * @param {{uuid: string, name: string}} player From pickPlayer.
 * @param {function} reply Shows a text when the answer is null.
 * @returns {Promise<{uuid: string, name: string}|null>} Null when nothing may be sent.
 */
async function onlineTarget(server, player, reply) {
    let name;
    try {
        name = await playerTarget.onlineName(server, player.uuid);
    } catch (err) {
        await reply(`❌ Could not check who is online on **${server}** (${err.response?.data?.error?.message ?? err.message}). Nothing was sent.`);
        return null;
    }
    if (!name) {
        await reply(`❌ ${playerTarget.label(player)} is not online on **${server}**. Nothing was sent. This operation finds its player by name there, so it only goes out while the player with this id is online.`);
        return null;
    }
    return { uuid: player.uuid, name };
}

module.exports = { pickPlayer, onlineTarget };
