/*
 * File: rescue.js
 * Project: valhalla-updater
 * -----
 * Crash-on-login rescue via the biforesting link (v2 phase 5): teleport-to-spawn op
 * PLUS an inventory inspect so staff can see what they're carrying while diagnosing.
 * Offline (the usual case — they can't stay logged in) queues durably and fires the
 * moment they next join, yanking them to spawn before the crash area loads them again.
 * Both go by the player's id alone.
 */

const {
    SlashCommandBuilder
} = require('discord.js');
const yggdrasil = require('../../modules/yggdrasil');
const { label: playerLabel } = require('../../modules/playerTarget');
const { buildInventoryEmbed } = require('./util/inventoryEmbed');
const { pickPlayer } = require('./util/pickPlayer');

/** Best-effort inventory attach — the rescue result stands on its own if this fails. */
async function inventoryEmbeds(server, player) {
    try {
        const data = await yggdrasil.getPlayerInventory(server, player.uuid);
        const built = buildInventoryEmbed(data, player.name, server);
        return built ? [built.embed] : [];
    } catch (err) {
        return [];
    }
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('rescue')
        .setDescription('Teleport a player to spawn (crash-on-login rescue) + show their inventory!')
        .setDefaultMemberPermissions(1099511627776)
        .addStringOption(o => o.setName('player').setDescription('Player name or id').setRequired(true))
        .addStringOption(o => o.setName('server').setDescription('Server tag or id').setRequired(true))
        .setDMPermission(false),

    async execute(interaction) {
        const server = interaction.options.getString('server');
        await interaction.deferReply();
        const player = await pickPlayer(interaction, interaction.options.getString('player'));
        if (!player) return;
        const who = playerLabel(player);
        try {
            const doc = await yggdrasil.runOp(server, {
                type: 'teleport',
                params: { mode: 'spawn' },
                target: { uuid: player.uuid }
            }, 12000, [...yggdrasil.TERMINAL_OP_STATES, 'waiting_player']);
            if (doc.state === 'completed') {
                await interaction.editReply({
                    content: `🛟 ${who} teleported to spawn on **${server}**.`,
                    embeds: await inventoryEmbeds(server, player)
                });
            } else if (doc.state === 'waiting_player') {
                // show the newest (stale) snapshot alongside
                await interaction.editReply({
                    content: `🛟 ${who} is offline: rescue queued, runs at the next login on **${server}** within 7 days (op \`${doc._id}\`). Do not send it again.`,
                    embeds: await inventoryEmbeds(server, player)
                });
            } else {
                await interaction.editReply(`Rescue of ${who} ${doc.state}: ${doc.result?.error ?? 'see /ops'}`);
            }
        } catch (err) {
            if (err.opId) {
                await interaction.editReply(`⏳ No answer from **${server}** yet. The rescue of ${who} is queued and can still run (op \`${err.opId}\`). Do not send it again.`);
                return;
            }
            await interaction.editReply(`❌ Rescue of ${who}: ${err.response?.data?.error?.message ?? err.message}`);
        }
    }
};
