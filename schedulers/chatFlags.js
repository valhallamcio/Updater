/*
 * File: chatFlags.js
 * Project: valhalla-updater
 * -----
 * The staff half of Bifrost's chat guard. A message that hits the hard word list or a hate
 * symbol mutes the player for good, and the proxy writes a doc to bifrost.chat_flags. A
 * block from the AI filter (source `jev`, the model in `model`) warns the player first
 * (`action: 'warned'`), then gives timed mutes (`muteMinutes`). A lower AI score writes a
 * doc with no mute, for review. This posts one card per open flag into the staff channel,
 * with buttons on it.
 *
 * The proxy keeps one open doc per player. While it is open, the proxy can add context
 * lines, replace the window and raise `action` from review to warned to muted. Every pass
 * compares each open card with the doc and edits the card when the doc changed.
 *
 * `context` holds the player's own last lines. `window` holds the chat the player could
 * read before the newest hit, with a name on each line (a Discord line's name starts with
 * `[D] `). The card shows the window above the player's lines. An older doc has no window,
 * and its card shows the player's lines only.
 *
 * A click works like a link request. The flag leaves `open` first, on a filter that only
 * matches while it is still open. The console command goes to Bifrost after that. A second
 * clicker matches nothing, is told who got there first, and sends nothing. The Mute 1 h and
 * Mute 24 h buttons send the same mute with a duration word, and the card keeps the length
 * (`decidedMinutes`). Bifrost's
 * console does not strip a leading slash, so the commands go without one. Every command
 * ends with `--by <clicker>`, and Bifrost takes that as the staff name.
 *
 * Warn opens a reason box first, and the box decides the flag. Bifrost's `warn` shows an
 * online player the reason and the staff name, and files the record for anybody. The claim
 * adds the warning to `blockAt`, where the proxy counts a player's blocks, so the next one
 * mutes. On a warned card the filter's own warning is in there already, so Warn again adds
 * nothing.
 *
 * A staff /unmute in game or on the Bifrost console closes the open muted flag on the proxy
 * side, with `decidedIn: 'game'`. The next pass takes the buttons off that card once.
 *
 * No channelId means one warning at startup and nothing else.
 */

const crypto = require('crypto');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ModalBuilder,
    PermissionFlagsBits,
    TextInputBuilder,
    TextInputStyle,
    escapeMarkdown
} = require('discord.js');
const mongo = require('../modules/mongo');
const pterodactyl = require('../modules/pterodactyl');
const sessionLogger = require('../modules/sessionLogger');

const LOG = 'ChatFlags';
// Every button this scheduler owns starts with it, so nothing else has to be parsed.
const PREFIX = 'chatflag:';
const BATCH = 10;
const SYNC_BATCH = 50;
const COLOUR = { muted: 0xe74c3c, warned: 0xf1c40f, review: 0xe67e22, decided: 0x95a5a6 };
const NO_MENTIONS = { parse: [] };
const NOT_STAFF = '❌ Chat flags are for staff to decide.';
// The one text input in the reason box.
const REASON_FIELD = 'reason';
const REASON_MAX = 200;

// The buttons on each kind of card (see `cardKind`), one array per row, in the order staff
// see them. Discord takes five buttons on a row. Bifrost replaces an active mute with the
// new one, so a mute with no duration on a timed mute makes it permanent, and a timed one
// sets a new end.
const BUTTONS = {
    muted: [['ban', 'unmute', 'keep']],
    timed: [['mute1h', 'mute24h', 'mute'], ['ban', 'unmute', 'keep']],
    warned: [['warnagain', 'mute1h', 'mute24h', 'mute'], ['ban', 'dismiss']],
    review: [['warn', 'mute1h', 'mute24h', 'mute'], ['ban', 'dismiss']]
};
// `minutes` makes a mute timed. `box` asks for a reason first. `counts` adds the warning to
// the blocks the proxy counts.
const CHOICES = {
    warn: {
        status: 'warned', label: 'Warn', style: ButtonStyle.Primary, command: 'warn', counts: true,
        box: { title: 'Warn this player', hint: 'Example: insulting another player' }
    },
    warnagain: {
        status: 'warned', label: 'Warn again', style: ButtonStyle.Primary, command: 'warn', counts: false,
        box: { title: 'Warn this player again', hint: 'The filter already warned them once. This sends a second warning.' }
    },
    ban: { status: 'banned', label: 'Ban', style: ButtonStyle.Danger, command: 'ban' },
    unmute: { status: 'unmuted', label: 'Unmute', style: ButtonStyle.Secondary, command: 'unmute' },
    keep: { status: 'kept', label: 'Keep muted', style: ButtonStyle.Primary, command: null },
    mute1h: { status: 'muted', label: 'Mute 1 h', style: ButtonStyle.Primary, command: 'mute', minutes: 60 },
    mute24h: { status: 'muted', label: 'Mute 24 h', style: ButtonStyle.Primary, command: 'mute', minutes: 24 * 60 },
    mute: { status: 'muted', label: 'Mute for good', style: ButtonStyle.Primary, command: 'mute' },
    dismiss: { status: 'dismissed', label: 'Dismiss', style: ButtonStyle.Secondary, command: null }
};
const DECIDED = {
    warned: 'Warned',
    banned: 'Banned',
    unmuted: 'Unmuted',
    kept: 'Kept muted',
    muted: 'Muted',
    dismissed: 'Dismissed'
};
const SOURCE = { hardlist: 'Hard word list', symbol: 'Hate symbol', jev: 'AI filter' };
const SCORES = ['hate', 'harass', 'threat', 'selfharm', 'sexual', 'doxx'];
// Characters for the context lines on a card with no window.
const CONTEXT_MAX = 3400;
// A card with a window: the player's lines get up to OWN_LINES_MAX, and the window gets
// the rest of LINES_MAX. Discord caps a description at 4096 and a whole embed at 6000.
const LINES_MAX = 3600;
const OWN_LINES_MAX = 1200;

// Bifrost's console splits a line on whitespace, and a newline starts a new command.
const SAFE_NAME = /^[^\s\u0000-\u001f\u007f]+$/;
// The characters Bifrost takes in a `--by` staff name.
const BY_NAME = /[^A-Za-z0-9_.-]/g;
// A first word Bifrost reads as a duration, and cuts from the reason.
const DURATION_START = /^\d+[smhdwMy](?=\s|$)/;

// One pass at a time: a slow channel must not have the next interval posting the same
// flags again behind it.
let posting = false;

/**
 * The role ids a member holds, whichever shape the interaction carries them in.
 * @param {object} member `interaction.member`.
 * @returns {string[]} Role ids as strings.
 */
function memberRoleIds(member) {
    if (!member || !member.roles) return [];
    if (Array.isArray(member.roles)) return member.roles.map(String);
    if (member.roles.cache) return [...member.roles.cache.keys()].map(String);
    return [];
}

/**
 * Player text made safe for a card: one line, no markdown, and no mention that resolves.
 * @param {*} value Text the player or the proxy wrote.
 * @returns {string} Text Discord shows as it is.
 */
function cleanText(value) {
    const text = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
    return escapeMarkdown(text, { heading: true, bulletedList: true, numberedList: true, maskedLink: true })
        .replace(/^>/, '\\>')
        .replace(/@/g, '@\u200b')
        .replace(/</g, '<\u200b');
}

/**
 * A value for a console line or inline code: control characters and backticks out.
 * @param {*} value The value.
 * @returns {string} One line of text.
 */
function oneLine(value) {
    return String(value == null ? '' : value)
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/`/g, "'")
        .trim();
}

/**
 * Cuts text to a Discord limit.
 * @param {string} text The text.
 * @param {number} max The limit.
 * @returns {string} The text, or its start with an ellipsis.
 */
function fit(text, max) {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * A Discord timestamp tag, or nothing when the date is not usable.
 * @param {*} value A Date or anything `new Date` takes.
 * @param {string} style The tag style letter.
 * @returns {string} `<t:unix:style>` or ''.
 */
function stamp(value, style) {
    if (value == null) return '';
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? `<t:${Math.floor(time / 1000)}:${style}>` : '';
}

/**
 * The newest lines that fit, each with its newline.
 * @param {string[]} lines Card lines, oldest first.
 * @param {number} max The most characters.
 * @returns {{kept: string[], cut: number, length: number}} The kept lines, oldest first,
 *     how many older lines were left out, and the characters the kept lines take.
 */
function newestThatFit(lines, max) {
    const kept = [];
    let length = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (length + lines[i].length + 1 > max) break;
        kept.unshift(lines[i]);
        length += lines[i].length + 1;
    }
    return { kept, cut: lines.length - kept.length, length };
}

/**
 * One part of the card description: a heading, a note on lines left out, then the lines.
 * @param {string} heading The heading.
 * @param {{kept: string[], cut: number}} part What `newestThatFit` gave.
 * @returns {string} The part.
 */
function linesPart(heading, part) {
    const note = part.cut > 0 ? `(${part.cut} older line${part.cut === 1 ? '' : 's'} left out)\n` : '';
    return `**${heading}**\n${note}${part.kept.join('\n')}`;
}

/**
 * The classifier scores as whole percentages.
 * @param {object|null} scores `{hate, harass, threat, selfharm, sexual, doxx}` from 0 to 1, or null. A flag filed before a rule existed lacks its key.
 * @returns {string} One line for the card.
 */
function formatScores(scores) {
    if (!scores || typeof scores !== 'object') return 'None';
    return SCORES.map(key => {
        const value = scores[key];
        return `${key} ${typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : 'n/a'}`;
    }).join(', ');
}

/**
 * The length of a timed mute.
 * @param {object} flag The flag doc.
 * @returns {number|null} Minutes, or null when the mute is for good.
 */
function muteMinutes(flag) {
    const minutes = flag.muteMinutes;
    return typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/**
 * Minutes as staff read them: minutes below an hour, hours from an hour up.
 * @param {number} minutes A positive number.
 * @returns {string} For example `30 min`, `4 h` or `1 h 30 min`.
 */
function formatMinutes(minutes) {
    const total = Math.max(1, Math.round(minutes));
    if (total < 60) return `${total} min`;
    const rest = total % 60;
    return `${Math.floor(total / 60)} h${rest ? ` ${rest} min` : ''}`;
}

/**
 * A mute length as Bifrost's duration word, which takes one unit only.
 * @param {number} minutes A positive whole number.
 * @returns {string} For example `1h`, `24h` or `90m`.
 */
function durationWord(minutes) {
    return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/**
 * A typed reason as the tail of a `warn` line, so that Bifrost reads all of it as the reason.
 * @param {string} reason One line of text.
 * @returns {string} The reason, with no duration in front and no `--by` in it.
 */
function reasonWords(reason) {
    const text = oneLine(reason).replace(/(^|\s)--by(?=\s|$)/g, '$1by');
    return DURATION_START.test(text) ? `Reason: ${text}` : text;
}

/**
 * A decision as staff read it.
 * @param {string} status The flag status.
 * @param {number} [minutes] The length a timed mute button set.
 * @returns {string|undefined} For example `Banned`, `Muted for 1 h` or `Muted for good`.
 */
function decidedText(status, minutes) {
    if (status !== 'muted') return DECIDED[status];
    return muteMinutes({ muteMinutes: minutes }) === null ? 'Muted for good' : `Muted for ${formatMinutes(minutes)}`;
}

/**
 * The kind of card a flag gets.
 * @param {object} flag The flag doc.
 * @returns {string} 'muted' (for good), 'timed', 'warned' or 'review'.
 */
function cardKind(flag) {
    if (flag.action === 'muted') return muteMinutes(flag) === null ? 'muted' : 'timed';
    if (flag.action === 'warned') return 'warned';
    return 'review';
}

/**
 * The buttons a flag's card carries.
 * @param {object} flag The flag doc.
 * @returns {string[]} Choice keys.
 */
function buttonsFor(flag) {
    return BUTTONS[cardKind(flag)].flat();
}

/**
 * Where the flag came from, for the Source field.
 * @param {object} flag The flag doc.
 * @returns {string} The label.
 */
function sourceLabel(flag) {
    const label = SOURCE[flag.source];
    if (!label) return fit(cleanText(flag.source || 'unknown'), 64);
    if (flag.source === 'jev' && flag.model) return `${label} (${fit(cleanText(flag.model), 64)})`;
    return label;
}

module.exports = {
    name: 'chatFlags',
    defaultConfig: {
        "active": true,
        "interval": 1,
        "channelId": "",
        // empty = anyone with Manage Guild decides
        "staffRoleIds": []
    },

    /**
     * Starts the poster and hooks the buttons up.
     * @param {object} options Scheduler config (`scheduler.chatFlags` in config.json).
     */
    start: async function (options) {
        const config = Object.assign({}, this.defaultConfig, options || {});

        if (!config.channelId) {
            sessionLogger.warn(LOG, 'Set the chat flag channel up in /config/config.json!');
            return;
        }

        const client = await this.getClient();

        client.on('interactionCreate', async interaction => {
            const button = interaction.isButton();
            if (!(button || interaction.isModalSubmit()) || !String(interaction.customId).startsWith(PREFIX)) return;
            try {
                await (button ? this.handleButton(interaction, config) : this.handleModal(interaction, config));
            } catch (error) {
                sessionLogger.error(LOG, 'A chat flag button or reason box failed:', error.message);
            }
        });

        const tick = () => this.postOpenFlags(config).catch(error =>
            sessionLogger.error(LOG, 'Could not post the open chat flags (will try again next interval):', error.message));
        tick();
        setInterval(tick, Math.max(1, config.interval) * 60 * 1000);
    },

    /**
     * Posts every open flag nobody has seen yet, then brings the open cards up to date.
     * Never throws.
     * @param {object} config Scheduler config.
     * @param {object} [deps] `{channel}` - only tests pass one.
     * @returns {Promise<object>} `{posted, edited, closed, read}`, or
     *     `{posted: 0, edited: 0, reason}` when it did nothing.
     */
    postOpenFlags: async function (config, deps = {}) {
        if (posting) return { posted: 0, edited: 0, reason: 'in-flight' };
        posting = true;
        try {
            const channel = deps.channel || await this.getChannel(config.channelId);
            if (!channel) return { posted: 0, edited: 0, reason: 'no-channel' };

            const flags = await mongo.findChatFlagsToPost(BATCH);
            let posted = 0;
            for (const flag of flags || []) {
                try {
                    const message = await channel.send({
                        embeds: [this.buildEmbed(flag)],
                        components: this.buildComponents(flag),
                        allowedMentions: NO_MENTIONS
                    });
                    await mongo.markChatFlagPosted(flag._id, message.id, channel.id, this.cardHash(flag));
                    posted++;
                } catch (error) {
                    sessionLogger.error(LOG, `Could not post chat flag ${flag._id}:`, error.message);
                }
            }

            const edited = await this.syncPostedFlags(channel);
            const closed = await this.closeGameDecided(channel);

            if (posted > 0) {
                sessionLogger.info(LOG, `Posted ${posted} chat flag${posted === 1 ? '' : 's'} for staff to decide`);
            }
            return { posted: posted, edited: edited, closed: closed, read: (flags || []).length };
        } finally {
            posting = false;
        }
    },

    /**
     * Edits every open card whose flag the proxy changed after the card was drawn.
     * @param {object} channel The configured staff channel.
     * @returns {Promise<number>} How many cards it edited.
     */
    syncPostedFlags: async function (channel) {
        const flags = await mongo.findPostedChatFlags(SYNC_BATCH);
        let edited = 0;
        for (const flag of flags || []) {
            const hash = this.cardHash(flag);
            if (hash === flag.cardHash) continue;
            try {
                const home = flag.channelId && String(flag.channelId) !== String(channel.id)
                    ? await this.getChannel(flag.channelId)
                    : channel;
                if (!home) continue;
                const message = await home.messages.fetch(String(flag.messageId));
                await message.edit({
                    embeds: [this.buildEmbed(flag)],
                    components: this.buildComponents(flag),
                    allowedMentions: NO_MENTIONS
                });
                await mongo.setChatFlagCardHash(flag._id, hash);
                edited++;

                // A click can close the card while this edit is in flight, and the edit
                // then puts the buttons back. Read the flag again and close it once more.
                const after = await mongo.getChatFlag(flag._id);
                if (after && after.status !== 'open') {
                    await message.edit({
                        embeds: [this.buildEmbed(after, {
                            status: after.status,
                            byName: after.decidedName,
                            at: after.decidedAt,
                            minutes: after.decidedMinutes,
                            reason: after.decidedReason
                        })],
                        components: [],
                        allowedMentions: NO_MENTIONS
                    });
                }
            } catch (error) {
                sessionLogger.error(LOG, `Could not update the card for chat flag ${flag._id}:`, error.message);
            }
        }
        return edited;
    },

    /**
     * Takes the buttons off each card whose flag the proxy closed in game, then marks the
     * flag so the card is edited only once. Never throws.
     * @param {object} channel The configured staff channel.
     * @returns {Promise<number>} How many cards it closed.
     */
    closeGameDecided: async function (channel) {
        let flags;
        try {
            flags = await mongo.findChatFlagsClosedInGame(SYNC_BATCH);
        } catch (error) {
            sessionLogger.error(LOG, 'Could not read the chat flags closed in game:', error.message);
            return 0;
        }
        let closed = 0;
        for (const flag of flags || []) {
            try {
                const home = flag.channelId && String(flag.channelId) !== String(channel.id)
                    ? await this.getChannel(flag.channelId)
                    : channel;
                if (!home) continue;
                const message = await home.messages.fetch(String(flag.messageId));
                await message.edit({
                    embeds: [this.buildEmbed(flag, {
                        status: flag.status,
                        byName: flag.decidedName,
                        at: flag.decidedAt,
                        where: 'game'
                    })],
                    components: [],
                    allowedMentions: NO_MENTIONS
                });
                await mongo.markChatFlagCardClosed(flag._id);
                closed++;
            } catch (error) {
                sessionLogger.error(LOG, `Could not close the card for chat flag ${flag._id}:`, error.message);
            }
        }
        return closed;
    },

    /**
     * Answers a button click. A warning opens the reason box, and the flag is decided when
     * the box comes back. Every other choice decides at once. Never throws.
     * @param {object} interaction The button interaction.
     * @param {object} config Scheduler config.
     * @returns {Promise<void>} Resolves once the clicker has an answer.
     */
    handleButton: async function (interaction, config) {
        const [, key, id] = String(interaction.customId).split(':');
        const choice = CHOICES[key];
        if (!choice) return;

        if (!this.isStaff(interaction, config.staffRoleIds)) {
            await interaction.reply({ content: NOT_STAFF, ephemeral: true });
            return;
        }

        // A modal must be the first answer to a click, so a warning reads nothing yet.
        if (choice.box) {
            await interaction.showModal(this.buildReasonModal(key, id));
            return;
        }
        await this.decide(interaction, key, id, '');
    },

    /**
     * Decides a warning off the submitted reason box. Never throws.
     * @param {object} interaction The modal submit interaction.
     * @param {object} config Scheduler config.
     * @returns {Promise<void>} Resolves once the clicker has an answer.
     */
    handleModal: async function (interaction, config) {
        const [, key, id] = String(interaction.customId).split(':');
        if (!CHOICES[key] || !CHOICES[key].box) return;

        if (!this.isStaff(interaction, config.staffRoleIds)) {
            await interaction.reply({ content: NOT_STAFF, ephemeral: true });
            return;
        }

        const reason = oneLine(interaction.fields.getTextInputValue(REASON_FIELD)).slice(0, REASON_MAX);
        await this.decide(interaction, key, id, reason);
    },

    /**
     * Decides one flag. Never throws.
     * @param {object} interaction The button or modal submit interaction.
     * @param {string} key The choice.
     * @param {string} id The flag _id, as text.
     * @param {string} reason The reason from the box, or '' for a choice with no box.
     * @returns {Promise<void>} Resolves once the clicker has an answer.
     */
    decide: async function (interaction, key, id, reason) {
        const choice = CHOICES[key];
        await interaction.deferReply({ ephemeral: true });

        const flag = await mongo.getChatFlag(id);
        if (!flag) {
            await interaction.editReply('❌ That flag is no longer in the database.');
            return;
        }
        if (flag.status !== 'open') {
            await interaction.editReply(this.alreadyHandled(flag));
            return;
        }
        if (!buttonsFor(flag).includes(key)) {
            await this.refreshMessage(interaction.message, flag);
            await interaction.editReply('⚠️ This flag changed after the card went up. The card shows the current choices now.');
            return;
        }

        const name = cleanText(flag.username || 'that player');
        if (choice.command && !SAFE_NAME.test(String(flag.username || ''))) {
            await interaction.editReply(
                `❌ The name on this flag cannot go into a console command safely. Handle **${name}** in game.`);
            return;
        }

        if (choice.box && !reason) {
            await interaction.editReply('❌ A warning needs a reason. Nothing was sent, and the flag is still open.');
            return;
        }

        const byName = interaction.user.username;
        // The status first, and only while the flag is still open with the action this
        // clicker saw. The second click of a double click stops here and sends nothing.
        const claim = await mongo.claimChatFlag(flag._id, flag.action, choice.status, interaction.user.id, byName,
            choice.minutes, choice.box ? { reason: reason, counts: choice.counts } : undefined);
        if (!claim || claim.matchedCount === 0) {
            const now = await mongo.getChatFlag(id);
            if (now && now.status === 'open') {
                await this.refreshMessage(interaction.message, now);
                await interaction.editReply('⚠️ This flag changed after the card went up. The card shows the current choices now.');
                return;
            }
            await interaction.editReply(this.alreadyHandled(now || flag));
            return;
        }

        const command = this.buildCommand(key, flag, byName, reason);
        let commandError = null;
        if (command) {
            commandError = await this.sendToBifrost(command);
            if (commandError) {
                sessionLogger.error(LOG,
                    `Chat flag ${flag._id} is ${choice.status}, but \`${command}\` did not reach Bifrost:`, commandError);
            }
        }

        await this.closeMessage(interaction, flag, {
            status: choice.status,
            byName: byName,
            at: new Date(),
            minutes: choice.minutes,
            reason: reason,
            command: command,
            commandError: commandError
        });

        const length = choice.minutes ? ` for ${formatMinutes(choice.minutes)}` : '';
        sessionLogger.info(LOG, `${byName} set the chat flag on ${flag.username} to ${choice.status}${length}`);
        if (commandError) {
            await interaction.editReply(`⚠️ The flag stays marked **${choice.status}**, but \`${oneLine(command)}\` `
                + `did not reach Bifrost: ${cleanText(commandError)}. Run it on the Bifrost console by hand.`);
            return;
        }
        if (command) {
            await interaction.editReply(`✅ ${DECIDED[choice.status]} **${name}**${length}. Sent \`${oneLine(command)}\` to Bifrost.`
                + (choice.box ? ' If they are offline, the warning is only on their record.' : ''));
            return;
        }
        await interaction.editReply(choice.status === 'kept'
            ? `✅ **${name}** stays muted.`
            : `✅ Dismissed the flag on **${name}**.`);
    },

    /**
     * The console line a choice sends to Bifrost. No leading slash: the console matches
     * the first word against command names as it is. The line ends with `--by <name>`
     * when the clicker's name has characters Bifrost takes. Bifrost strips it and shows
     * that name as the staff member.
     * @param {string} key The choice ('warn', 'warnagain', 'ban', 'unmute', 'keep', 'mute1h',
     *     'mute24h', 'mute' or 'dismiss').
     * @param {object} flag The flag doc.
     * @param {string} byName Discord username of whoever clicked.
     * @param {string} [reason] The reason from the box, which the player reads.
     * @returns {string|null} The command, or null when the choice sends none.
     */
    buildCommand: function (key, flag, byName, reason) {
        const choice = CHOICES[key];
        if (!choice || !choice.command) return null;
        const target = String(flag.username);
        const staff = String(byName == null ? '' : byName).replace(BY_NAME, '').slice(0, 32);
        const by = staff ? ` --by ${staff}` : '';
        if (choice.command === 'unmute') return `unmute ${target}${by}`;
        if (choice.command === 'warn') return `warn ${target} ${reasonWords(reason)}${by}`;
        // With no duration word the punishment is permanent. The reason starts with
        // "chatguard", which Bifrost can never read as a duration.
        const length = choice.minutes ? ` ${durationWord(choice.minutes)}` : '';
        return `${choice.command} ${target}${length} chatguard flag ${flag._id} (${oneLine(flag.source)}) by ${oneLine(byName)}${by}`;
    },

    /**
     * Sends one console line to Bifrost's Pterodactyl server.
     * @param {string} command The console line.
     * @returns {Promise<string|null>} Null once Pterodactyl took it, or what went wrong.
     */
    sendToBifrost: async function (command) {
        const { velocityID } = require('../config/config.json').pterodactyl || {};
        if (!velocityID) return 'pterodactyl.velocityID is not set in config.json';
        try {
            const result = await pterodactyl.sendCommand(velocityID, command);
            if (result && result.timeout) return 'Pterodactyl timed out, so the command may not have run';
            return null;
        } catch (error) {
            return (error && error.message) || String(error);
        }
    },

    /**
     * The answer for a clicker who lost the race.
     * @param {object} flag The flag doc as it is now.
     * @returns {string} The reply.
     */
    alreadyHandled: function (flag) {
        const who = flag.decidedName ? cleanText(flag.decidedName) : 'another staff member';
        const decided = decidedText(flag.status, flag.decidedMinutes);
        const what = decided ? ` (${decided.toLowerCase()})` : '';
        return `Already handled by **${who}**${what}.`;
    },

    /**
     * May this member decide flags? The configured roles when there are any, Manage
     * Guild when the list is empty.
     * @param {object} interaction The button interaction.
     * @param {string[]} staffRoleIds Role ids from the config.
     * @returns {boolean} True when they may.
     */
    isStaff: function (interaction, staffRoleIds) {
        const ids = (Array.isArray(staffRoleIds) ? staffRoleIds : []).filter(Boolean).map(String);
        if (ids.length === 0) {
            return Boolean(interaction.memberPermissions
                && interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild));
        }
        return memberRoleIds(interaction.member).some(id => ids.includes(id));
    },

    /**
     * Rewrites the card with the decision on it and takes the buttons off. Never throws.
     * The decision is already in Mongo.
     * @param {object} interaction The button interaction.
     * @param {object} flag The flag doc.
     * @param {object} decision `{status, byName, at, minutes, reason, command, commandError}`.
     * @returns {Promise<void>} Resolves when the edit is done or has failed.
     */
    closeMessage: async function (interaction, flag, decision) {
        try {
            await interaction.message.edit({
                embeds: [this.buildEmbed(flag, decision)],
                components: [],
                allowedMentions: NO_MENTIONS
            });
        } catch (error) {
            sessionLogger.error(LOG, `Could not close the card for chat flag ${flag._id}:`, error.message);
        }
    },

    /**
     * Redraws an open card from the flag as it is now. Never throws.
     * @param {object} message The card message.
     * @param {object} flag The open flag doc.
     * @returns {Promise<void>} Resolves when the edit is done or has failed.
     */
    refreshMessage: async function (message, flag) {
        try {
            await message.edit({
                embeds: [this.buildEmbed(flag)],
                components: this.buildComponents(flag),
                allowedMentions: NO_MENTIONS
            });
            await mongo.setChatFlagCardHash(flag._id, this.cardHash(flag));
        } catch (error) {
            sessionLogger.error(LOG, `Could not redraw the card for chat flag ${flag._id}:`, error.message);
        }
    },

    /**
     * Builds the flag card.
     * @param {object} flag A bifrost.chat_flags doc.
     * @param {object} [decision] `{status, byName, at, where, minutes, reason, command, commandError}`
     *     once decided. `where` is 'game' when the proxy closed the flag. `minutes` is the
     *     length a timed mute button set. `reason` is what a warning told the player.
     * @returns {EmbedBuilder} The embed.
     */
    buildEmbed: function (flag, decision) {
        const kind = cardKind(flag);
        const title = kind === 'muted' || kind === 'timed'
            ? 'Chat flag: muted automatically'
            : kind === 'warned' ? 'Chat flag: warned automatically' : 'Chat flag: needs review';
        const action = {
            muted: 'Muted for good',
            timed: `Muted ${formatMinutes(muteMinutes(flag))}`,
            warned: 'Warning only, no mute',
            review: 'Review only, no mute'
        }[kind];
        const embed = new EmbedBuilder()
            .setTitle(title)
            .setColor(decision ? COLOUR.decided : COLOUR[kind === 'timed' ? 'muted' : kind])
            .setDescription(this.contextText(flag))
            .addFields(
                { name: 'Player', value: fit(cleanText(flag.username || 'unknown'), 256), inline: true },
                { name: 'UUID', value: `\`${fit(oneLine(flag.uuid) || 'unknown', 64)}\``, inline: true },
                { name: 'Server', value: fit(cleanText(flag.server || 'unknown'), 256), inline: true },
                { name: 'Source', value: sourceLabel(flag), inline: true },
                { name: 'Action', value: action, inline: true },
                { name: 'Scores', value: formatScores(flag.scores), inline: true },
                { name: 'Message', value: fit(cleanText(flag.message), 1024) || 'None' }
            )
            .setFooter({ text: `Flag ${flag._id}` });

        if (flag.createdAt) embed.setTimestamp(new Date(flag.createdAt));
        if (decision) {
            const when = stamp(decision.at, 'f');
            embed.addFields({
                name: 'Decision',
                value: `${decidedText(decision.status, decision.minutes) || cleanText(decision.status)} by `
                    + `${cleanText(decision.byName || 'unknown')}${decision.where === 'game' ? ' in game' : ''}`
                    + `${when ? `, ${when}` : ''}`
            });
            if (decision.reason) embed.addFields({ name: 'Reason', value: fit(cleanText(decision.reason), 1024) });
            if (decision.commandError) {
                embed.addFields({
                    name: 'Bifrost command failed',
                    value: fit(`\`${oneLine(decision.command)}\` did not reach Bifrost: `
                        + `${cleanText(decision.commandError)}. Run it by hand.`, 500)
                });
            }
        }
        return embed;
    },

    /**
     * The window lines, then the player's own context lines, oldest first, each with its
     * time. The window lines also carry a name. Each part keeps its newest lines when they
     * do not all fit. A flag with no window shows the context lines only.
     * @param {object} flag The flag doc.
     * @returns {string} The card description.
     */
    contextText: function (flag) {
        const toLine = (line, withName) => {
            const when = stamp(line && line.at, 'T');
            const text = cleanText(String(line && line.text != null ? line.text : '').slice(0, 300));
            const said = withName ? `${cleanText(String(line && line.from != null ? line.from : '?').slice(0, 64))}: ${text}` : text;
            return when ? `${when} ${said}` : said;
        };
        const lines = (Array.isArray(flag.context) ? flag.context : []).map(line => toLine(line, false));
        const window = (Array.isArray(flag.window) ? flag.window : []).map(line => toLine(line, true));
        if (window.length === 0) {
            if (lines.length === 0) return '**Context**\nNone';
            return linesPart('Context', newestThatFit(lines, CONTEXT_MAX));
        }

        const own = newestThatFit(lines, OWN_LINES_MAX);
        const chat = newestThatFit(window, LINES_MAX - own.length);
        const ownPart = lines.length === 0 ? "**Player's lines**\nNone" : linesPart("Player's lines", own);
        return `${linesPart('Recent chat', chat)}\n${ownPart}`;
    },

    /**
     * Builds the button row for an open flag.
     * @param {object} flag The flag doc.
     * @returns {ActionRowBuilder[]} One per BUTTONS row.
     */
    buildComponents: function (flag) {
        const id = String(flag._id);
        return BUTTONS[cardKind(flag)].map(row => new ActionRowBuilder().addComponents(row.map(key =>
            new ButtonBuilder()
                .setCustomId(`${PREFIX}${key}:${id}`)
                .setLabel(CHOICES[key].label)
                .setStyle(CHOICES[key].style))));
    },

    /**
     * Builds the box a warning opens.
     * @param {string} key The choice.
     * @param {string} id The flag _id, as text.
     * @returns {ModalBuilder} The modal.
     */
    buildReasonModal: function (key, id) {
        const { title, hint } = CHOICES[key].box;
        return new ModalBuilder()
            .setCustomId(`${PREFIX}${key}:${id}`)
            .setTitle(title)
            .addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(REASON_FIELD)
                    .setLabel('Reason (the player sees it and your name)')
                    .setPlaceholder(hint)
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMaxLength(REASON_MAX)
            ));
    },

    /**
     * A fingerprint of the open card. A different one means the proxy changed the flag.
     * @param {object} flag The flag doc.
     * @returns {string} Hex digest.
     */
    cardHash: function (flag) {
        return crypto.createHash('sha1')
            .update(JSON.stringify({ embed: this.buildEmbed(flag).toJSON(), buttons: buttonsFor(flag) }))
            .digest('hex');
    },

    /**
     * Gets the bot client. Tests replace it.
     * @returns {Promise<object>} The discord.js client once it is ready.
     */
    getClient: async function () {
        const { getClient } = require('../discord/bot');
        return getClient();
    },

    /**
     * Gets a channel off the bot client.
     * @param {string} channelId Channel snowflake.
     * @returns {Promise<object|null>} The channel, or null when it cannot be reached.
     */
    getChannel: async function (channelId) {
        try {
            const client = await this.getClient();
            return await client.channels.fetch(String(channelId));
        } catch (error) {
            sessionLogger.error(LOG, `Could not fetch channel ${channelId}:`, error.message);
            return null;
        }
    }
};
