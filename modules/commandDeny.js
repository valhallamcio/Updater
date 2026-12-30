/*
 * Per-user deny list for the Moderate Members bot commands.
 *
 * Why: the Helper role (Dvergr) carries Moderate Members, and that bit opens the staff slash commands
 * /execute, /give-item, /remove-item, /inventory, /investigate, /rescue, /account-reset, /quest,
 * /creativeok, /schedule-player and /schedule-execute. Discord only checks the bar, so one person cannot
 * be kept out of those commands without a code check. A listed user keeps the role and its timeouts, and
 * loses these commands. Public commands (no bar) and the other staff bars are not touched.
 *
 * Add or remove a user here, commit, push, then restart the bot (it loads this file once).
 * The check runs in discord/events/interactionCreate.js before any command or autocomplete.
 */

const MODERATE_MEMBERS = '1099511627776';

// Discord user id -> why (the reason goes to the log line, not to the user).
const DENIED_USERS = new Map([
    ['232516503348445184', 'fehlerhaftereintrag (MC Bizepsbaerbl): Helper role without console access, Alp 2026-12-19 21:03Z'],
    ['1500362600137887754', 'Kota (MC NotKotaYT): Helper role without console access, cirsistive (HR) 2026-12-30 18:03Z'],
]);

/**
 * The bar a command sets in Discord, as a string.
 * @param {object} command The loaded command module.
 * @returns {string|null} The default member permission bits, or null for a public command.
 */
function barOf(command) {
    const bits = command && command.data && command.data.default_member_permissions;
    return bits === undefined || bits === null ? null : String(bits);
}

/**
 * Whether a user may not run a command because of the deny list.
 * @param {string} userId The Discord user id of the caller.
 * @param {object} command The loaded command module.
 * @returns {boolean} True when the call must be refused.
 */
function isDenied(userId, command) {
    return DENIED_USERS.has(String(userId)) && barOf(command) === MODERATE_MEMBERS;
}

/**
 * The reason on file for a listed user, for the log.
 * @param {string} userId The Discord user id.
 * @returns {string} The reason, or an empty string.
 */
function reasonFor(userId) {
    return DENIED_USERS.get(String(userId)) || '';
}

module.exports = { isDenied, reasonFor, DENIED_USERS, MODERATE_MEMBERS };
