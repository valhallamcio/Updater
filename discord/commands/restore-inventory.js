/*
 * File: restore-inventory.js
 * Project: valhalla-updater
 * -----
 * Put a player's inventory back from a stored snapshot via the biforesting link. A snapshot
 * belongs to the id it was taken from, whatever name that player has now. The command shows
 * that id and the date, and a snapshot of another id needs its own confirmation, which goes
 * to Yggdrasil as `flags.snapshotOwner`.
 */

const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder
} = require('discord.js');
const yggdrasil = require('../../modules/yggdrasil');
const sessionLogger = require('../../modules/sessionLogger');
const { label: playerLabel } = require('../../modules/playerTarget');
const { pickPlayer } = require('./util/pickPlayer');

const PRESS_MS = 120000;

const errorText = err => err.response?.data?.error?.message ?? err.message;

/** One press on the reply by the staff member who ran the command, or null after PRESS_MS. */
function waitForPress(msg, interaction) {
    return msg.awaitMessageComponent({
        filter: i => i.user.id === interaction.user.id,
        time: PRESS_MS
    }).catch(() => null);
}

/** Staff pick one of the player's own snapshots. Null when there is none or nobody picks. */
async function pickSnapshot(interaction, server, player) {
    const snapshots = await yggdrasil.listInventorySnapshots(server, player.uuid);
    if (snapshots.length === 0) {
        await interaction.editReply(`❌ No snapshot of ${playerLabel(player)} on **${server}**. Nothing was sent.`);
        return null;
    }
    const shown = snapshots.slice(0, 25);
    const menu = new StringSelectMenuBuilder().setCustomId('pick-snapshot').setPlaceholder('Pick a snapshot')
        .addOptions(shown.map(s => ({
            label: `${new Date(s.takenAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
            description: `${s.reason}, ${(s.items || []).length} stacks, ${s.dim}`.slice(0, 100),
            value: String(s._id)
        })));
    const msg = await interaction.editReply({
        content: `Snapshots of ${playerLabel(player)} on **${server}**, newest first:`,
        components: [new ActionRowBuilder().addComponents(menu)]
    });
    const press = await waitForPress(msg, interaction);
    if (!press) {
        await interaction.editReply({ content: 'No snapshot was picked. Nothing was sent.', components: [] });
        return null;
    }
    await press.update({ components: [] });
    return shown.find(s => String(s._id) === press.values[0]) || null;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('restore-inventory')
        .setDescription('Put a player\'s inventory back from a stored snapshot!')
        .setDefaultMemberPermissions(1099511627776)
        .addStringOption(o => o.setName('player').setDescription('Player name or id').setRequired(true))
        .addStringOption(o => o.setName('server').setDescription('Server tag or id').setRequired(true))
        .addStringOption(o => o.setName('snapshot').setDescription('Snapshot id (empty: pick from the player\'s list)'))
        .addStringOption(o => o.setName('mode').setDescription('replace (default) | fill, which only touches empty slots')
            .addChoices({ name: 'replace', value: 'replace' }, { name: 'fill', value: 'fill' }))
        .setDMPermission(false),

    async execute(interaction) {
        const server = interaction.options.getString('server');
        const snapshotId = interaction.options.getString('snapshot');
        const mode = interaction.options.getString('mode') || 'replace';
        await interaction.deferReply();
        const player = await pickPlayer(interaction, interaction.options.getString('player'));
        if (!player) return;
        const who = playerLabel(player);

        let snapshot;
        try {
            snapshot = snapshotId
                ? await yggdrasil.getInventorySnapshot(snapshotId.trim())
                : await pickSnapshot(interaction, server, player);
        } catch (err) {
            await interaction.editReply(`❌ Could not read the snapshot: ${errorText(err)}. Nothing was sent.`);
            return;
        }
        if (!snapshot) return;

        const own = String(snapshot.uuid).toLowerCase() === player.uuid;
        const takenAt = Math.floor(new Date(snapshot.takenAt).getTime() / 1000);
        const embed = new EmbedBuilder()
            .setColor(own ? 0xe67e22 : 0xe74c3c)
            .setTitle(own ? `Restore this snapshot to ${player.name} on ${server}?` : 'Refused: this snapshot belongs to another player')
            .setDescription([
                `**Restore to:** ${who}`,
                `**Snapshot of:** ${playerLabel(snapshot)}`,
                `**Taken:** <t:${takenAt}:f> (<t:${takenAt}:R>), \`${snapshot.reason}\`, ${(snapshot.items || []).length} stacks`,
                mode === 'fill' ? 'Only slots that are empty now are filled.' : 'What the player carries now is replaced. A snapshot of it is taken first.',
                own ? null : 'The two ids differ. Go on only when both accounts belong to the same person.'
            ].filter(Boolean).join('\n'))
            .setFooter({ text: `snapshot ${snapshot._id}` });
        const row = new ActionRowBuilder().addComponents(
            own
                ? new ButtonBuilder().setCustomId('confirm').setLabel('Restore').setStyle(ButtonStyle.Danger)
                : new ButtonBuilder().setCustomId('confirm-other').setLabel('Restore it to the other player anyway').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary));
        const msg = await interaction.editReply({ content: null, embeds: [embed], components: [row] });

        const press = await waitForPress(msg, interaction);
        if (!press) {
            await interaction.editReply({ components: [] });
            return;
        }
        if (press.customId !== (own ? 'confirm' : 'confirm-other')) {
            await press.update({ embeds: [embed.setColor(0x95a5a6).setTitle('Cancelled')], components: [] });
            return;
        }
        await press.update({ components: [] });

        try {
            const doc = await yggdrasil.runOp(server, {
                type: 'restore_inventory',
                params: { snapshotId: String(snapshot._id), mode },
                target: { uuid: player.uuid },
                flags: own ? { confirm: true } : { confirm: true, snapshotOwner: String(snapshot.uuid).toLowerCase() }
            }, 15000);
            const res = doc.result?.data;
            if (doc.state === 'completed') {
                await interaction.followUp({
                    embeds: [new EmbedBuilder().setColor(0x2ecc71)
                        .setTitle(`Restored ${res?.written ?? '?'} stack(s) to ${player.name}`)
                        .setDescription([who, ...(res?.notes || [])].join('\n').slice(0, 4000))]
                });
            } else {
                await interaction.followUp(`Restore to ${who} ${doc.state}: ${doc.result?.error ?? 'see /ops'}`);
            }
        } catch (err) {
            if (err.opId) {
                await interaction.followUp(`⏳ No answer for ${who} yet, they are likely offline. The restore stays queued up to 7 days and runs at their next login (op \`${err.opId}\`).`);
                return;
            }
            sessionLogger.error('RestoreInventory', 'restore failed:', err.message);
            await interaction.followUp(`❌ Restore to ${who}: ${errorText(err)}`);
        }
    }
};
