/*
 * File: inventory.js
 * Project: valhalla-updater
 * -----
 * Player inventory via the biforesting link (v2 phase 4): live inspect op when the
 * server is linked, newest stored snapshot (marked stale) when it isn't.
 */

const {
    SlashCommandBuilder
} = require('discord.js');
const yggdrasil = require('../../modules/yggdrasil');
const sessionLogger = require('../../modules/sessionLogger');
const { label: playerLabel } = require('../../modules/playerTarget');
const { buildInventoryEmbed } = require('./util/inventoryEmbed');
const { pickPlayer } = require('./util/pickPlayer');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('inventory')
        .setDescription('Show a player\'s inventory via the server link!')
        .setDefaultMemberPermissions(1099511627776)
        .addStringOption(option =>
            option.setName('player')
            .setDescription('Player name or id')
            .setRequired(true))
        .addStringOption(option =>
            option.setName('server')
            .setDescription('Server tag or id')
            .setRequired(true))
        .setDMPermission(false),

    async execute(interaction) {
        const server = interaction.options.getString('server');
        await interaction.deferReply();
        const player = await pickPlayer(interaction, interaction.options.getString('player'));
        if (!player) return;
        const who = playerLabel(player);

        let data;
        try {
            data = await yggdrasil.getPlayerInventory(server, player.uuid);
        } catch (err) {
            const msg = err.response?.status === 404
                ? `No inventory found for ${who} on **${server}** (never linked/snapshotted).`
                : `❌ ${err.message}`;
            await interaction.editReply(msg);
            return;
        }

        const built = buildInventoryEmbed(data, player.name, server);
        if (!built) {
            await interaction.editReply(`❌ Empty response for ${who} on **${server}**.`);
            return;
        }

        try {
            await interaction.editReply({ embeds: [built.embed.setFooter({ text: `id ${player.uuid}` })] });
        } catch (err) {
            sessionLogger.error('Inventory', 'Failed to send embed:', err.message);
            await interaction.editReply(`❌ Embed too large — ${built.itemCount} items. (${err.message})`);
        }
    }
};
