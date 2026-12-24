/*
 * File: account-reset.js
 * Project: valhalla-updater
 * -----
 * Full account reset via the biforesting compound op (v2 phase 7): snapshot -> quest
 * reset -> claims transfer/release -> team reset -> inventory clear, one checkpointed
 * chain. Dangerous tier: staff must TYPE THE PLAYER NAME (or the id), then see who that is
 * and press a button. Live per-child progress via the ops WS events; a failed chain names its
 * checkpoint and can be resumed with the button (fresh child, completed steps stay done).
 * The children take the target of the chain, and the jars of today find the player of
 * quest_reset by name alone. So a chain carries the id and the name the server has for it.
 * Waiting for a login by name takes one more click.
 */

const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');
const yggdrasil = require('../../modules/yggdrasil');
const sessionLogger = require('../../modules/sessionLogger');
const { label: playerLabel } = require('../../modules/playerTarget');
const { isValidUuid } = require('../../modules/uuidUtils');
const { pickPlayer, namedTarget, describe } = require('./util/pickPlayer');

const CHAIN = ['inspect_inventory (snapshot)', 'quest_reset (ALL)', 'claims', 'team_reset', 'inventory_clear'];

function progressEmbed(player, server, children, state) {
    const lines = CHAIN.map((label, i) => {
        const child = children.find(c => c.childIndex === i);
        const mark = !child ? '·' : child.state === 'completed' ? '✅'
            : ['failed', 'expired', 'cancelled'].includes(child.state) ? '❌'
                : child.state === 'waiting_player' ? '⏸ (waiting for login)' : '⏳';
        return `${mark} ${label}`;
    });
    const color = state === 'completed' ? 0x2ecc71 : state === 'failed' ? 0xe74c3c : 0xf39c12;
    return new EmbedBuilder()
        .setColor(color)
        .setTitle(`Account reset — ${player.name} on ${server} (${state})`)
        .setDescription([playerLabel(player), ...lines].join('\n'));
}

/** Shows who is reset and what goes. True after the button, the one step here that names the id. */
async function confirmReset(interaction, player, server, claims, holdTeam) {
    const embed = new EmbedBuilder()
        .setColor(0xe74c3c)
        .setTitle(`Reset the account of ${player.name} on ${server}?`)
        .setDescription([
            describe(player),
            'This resets:',
            '- **ALL quests**. No undo (progress isn\'t snapshotted)',
            '- **the whole inventory** with armor, offhand and ender chest. A snapshot is taken first',
            `- the claims, ${claims === 'release' ? 'released' : `moved to the hold team ${holdTeam || 'valhallamc'}`}`,
            '- the team'
        ].join('\n'));
    const msg = await interaction.editReply({
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('confirm').setLabel('Reset this account').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary))]
    });
    let press;
    try {
        press = await msg.awaitMessageComponent({
            filter: i => i.user.id === interaction.user.id,
            time: 120000
        });
    } catch {
        await interaction.editReply({ content: 'Nobody confirmed. Nothing was sent.', components: [] });
        return false;
    }
    if (press.customId !== 'confirm') {
        await press.update({ content: 'Cancelled. Nothing was sent.', components: [] });
        return false;
    }
    await press.update({ components: [] });
    return true;
}

async function watchChain(interaction, opId, player, server) {
    for (let i = 0; i < 150; i++) { // ~5 min at 2s
        let doc;
        try {
            doc = await yggdrasil.getOp(opId);
        } catch {
            await new Promise(r => setTimeout(r, 2000));
            continue;
        }
        const children = doc.result?.data?.children ?? doc.children ?? [];
        // live child states come from listing (result only lands terminally)
        let liveChildren = children;
        try {
            const ops = await yggdrasil.listOps(server, { limit: 50 });
            liveChildren = ops.filter(o => o.parentOpId === opId)
                .map(o => ({ childIndex: o.childIndex, state: o.state, type: o.type }));
        } catch { /* keep terminal summary */ }

        const components = [];
        if (doc.state === 'failed') {
            components.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('resume').setLabel('Resume from checkpoint').setStyle(ButtonStyle.Primary)));
        }
        const msg = await interaction.editReply({
            embeds: [progressEmbed(player, server, liveChildren, doc.state)],
            components
        });

        if (doc.state === 'completed') return;
        if (doc.state === 'failed') {
            let press;
            try {
                press = await msg.awaitMessageComponent({
                    filter: i2 => i2.user.id === interaction.user.id,
                    time: 300000
                });
            } catch {
                return; // no resume click — leave the failed embed
            }
            await press.update({ components: [] });
            try {
                await yggdrasil.resumeOp(opId);
            } catch (err) {
                await interaction.followUp(`❌ Resume failed: ${err.response?.data?.error?.message ?? err.message}`);
                return;
            }
            continue; // keep watching the resumed chain
        }
        await new Promise(r => setTimeout(r, 2000));
    }
    await interaction.followUp('⏳ Still running after 5 min — check `/ops` later (waiting_player children finish on next login).');
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('account-reset')
        .setDescription('FULL account reset: quests, claims, team, inventory (dangerous!)')
        .setDefaultMemberPermissions(1099511627776)
        .addStringOption(o => o.setName('player').setDescription('Player name or id').setRequired(true))
        .addStringOption(o => o.setName('server').setDescription('Server tag or id').setRequired(true))
        .addStringOption(o => o.setName('claims').setDescription('transfer (default, to hold team) | release')
            .addChoices({ name: 'transfer', value: 'transfer' }, { name: 'release', value: 'release' }))
        .addStringOption(o => o.setName('holdteam').setDescription('Hold team name (default valhallamc)'))
        .setDMPermission(false),

    async execute(interaction) {
        const wanted = interaction.options.getString('player').trim();
        const byId = isValidUuid(wanted);
        const server = interaction.options.getString('server');
        const claims = interaction.options.getString('claims');
        const holdTeam = interaction.options.getString('holdteam');

        // dangerous tier: type the player name (or the id) to confirm
        const input = new TextInputBuilder()
            .setCustomId('typed')
            .setLabel(byId ? 'Type the id to confirm' : `Type "${wanted.slice(0, 27)}" to confirm`)
            .setStyle(TextInputStyle.Short)
            .setRequired(true);
        if (byId) input.setPlaceholder(wanted);
        const modal = new ModalBuilder()
            .setCustomId('account-reset-confirm')
            .setTitle(byId ? 'Reset this account?' : `Reset ${wanted.slice(0, 27)}'s account?`)
            .addComponents(new ActionRowBuilder().addComponents(input));
        await interaction.showModal(modal);

        let submitted;
        try {
            submitted = await interaction.awaitModalSubmit({
                filter: i => i.user.id === interaction.user.id && i.customId === 'account-reset-confirm',
                time: 60000
            });
        } catch {
            return; // modal timed out
        }
        const typed = submitted.fields.getTextInputValue('typed');
        if (typed.trim().toLowerCase() !== wanted.toLowerCase()) {
            await submitted.reply({ content: `❌ Mismatch ("${typed}" ≠ "${wanted}") — aborted.`, ephemeral: true });
            return;
        }
        await submitted.deferReply();

        const player = await pickPlayer(submitted, wanted);
        if (!player) return;
        if (!await confirmReset(submitted, player, server, claims, holdTeam)) return;
        const target = await namedTarget(submitted, server, player, p => submitted.editReply(p), 'the reset of the quests and of the inventory');
        if (!target) return;

        const params = {};
        if (claims) params.claims = claims;
        if (holdTeam) params.holdTeam = holdTeam;
        let created;
        try {
            created = await yggdrasil.createOp(server, {
                type: 'account_reset',
                params,
                target,
                // dangerous tier needs the server-side confirm flag — the button confirmed
                flags: { confirm: true }
            });
        } catch (err) {
            sessionLogger.error('AccountReset', 'create failed:', err.message);
            await submitted.editReply(`❌ Failed to start for ${playerLabel(player)}: ${err.response?.data?.error?.message ?? err.message}`);
            return;
        }
        sessionLogger.info('AccountReset', `${interaction.user.tag} started account_reset ${created.op._id} for ${player.name} (${player.uuid}) on ${server}`);
        await watchChain(submitted, created.op._id, player, server);
    }
};
