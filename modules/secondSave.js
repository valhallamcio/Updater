/*
 * secondSave.js
 *
 * Decides whether a planned stop gets one more save-all shortly before it. On 1.20.1 and 1.21.1 the
 * stop sometimes breaks off or hangs in its world save. Entities, the data files in world/data and
 * level.dat then stay as the last save left them. Blocks and chests are written before that, when
 * the stop unloads the chunks; only a hang can lose chunks that were not unloaded yet. The first
 * save runs 90 s before the stop, this one 15 s before it.
 *
 * Config: scheduler.rebootScheduler.playerAlerts.secondSaveSeconds, default 15, at most 60. 0 (or
 * anything that is no positive number) turns it off.
 *
 * Not for 1.12.2 and older, which do not have the fault, and not for an unknown version. Not for a
 * server with a `management` entry: a reboot saves it over the protocol, confirmed on disk. In a pack
 * update, or when the protocol fails, it gets the one save-all.
 */

const managementClient = require('./managementClient');
const { parseMcVersion } = require('./rebootAlerts');

const DEFAULT_SECONDS = 15;
const MAX_SECONDS = 60;

/** The stop waits until this long after the second save started, also when that save ran late. */
const MIN_GAP_SECONDS = 10;

/** playerAlerts of config.json, the object the reboot scheduler runs with. */
function configuredAlerts() {
    try {
        return require('../config/config.json').scheduler.rebootScheduler.playerAlerts;
    } catch (_) {
        return null; // config.json is generated on first run
    }
}

function hasManagementEntry(serverId) {
    try {
        return !!managementClient.entryFor(serverId);
    } catch (_) {
        return true; // the entry is there but unusable
    }
}

/**
 * @param {string} serverId
 * @param {string} version Minecraft version of the server.
 * @param {object} [alerts] The playerAlerts config.
 * @returns {number} Seconds before the stop at which the second save starts, 0 = no second save.
 */
function seconds(serverId, version, alerts = configuredAlerts()) {
    const configured = alerts && alerts.secondSaveSeconds;
    const value = configured === undefined || configured === null ? DEFAULT_SECONDS : configured;
    if (typeof value !== 'number' || !(value > 0)) return 0;
    const mc = parseMcVersion(version);
    if (!mc || (mc.major === 1 && mc.minor <= 12)) return 0;
    if (hasManagementEntry(serverId)) return 0;
    return Math.min(value, MAX_SECONDS);
}

module.exports = { DEFAULT_SECONDS, MAX_SECONDS, MIN_GAP_SECONDS, seconds };
