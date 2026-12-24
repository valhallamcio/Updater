/*
 * File: playerTarget.js
 * Project: valhalla-updater
 * -----
 * Which player a staff operation acts on. A name can change hands and an id cannot, so every
 * operation goes out with the id. What each operation sends, per jar: docs/ops-by-id.md.
 */

const mongo = require('./mongo');
const yggdrasil = require('./yggdrasil');
const sessionLogger = require('./sessionLogger');
const { isValidUuid, normalizeUuid, mongoBase64ToUuid } = require('./uuidUtils');

const PLAYER_FIELDS = { _id: 0, uuid: 1, username: 1, last_activity: 1, last_seen: 1, leave_dates: 1, first_seen: 1 };
// Chat rows in bifrost.logs carry the player's id since this day.
const CHAT_IDS_SINCE = new Date('2026-11-28T00:00:00Z');
const CHAT_LOOKUP_MS = 3000;
// Yggdrasil waits this long for a server, then it answers from the newest snapshot.
const LIVE_WAIT_MS = 8000;

/** The newest date on a player doc, or null. `last_activity` and `last_seen` are missing on old docs. */
function lastSeenOf(doc) {
    const times = [doc.last_activity, ...[doc.last_seen, doc.leave_dates, doc.first_seen].flatMap(m => Object.values(m || {}))]
        .map(d => new Date(d).getTime())
        .filter(t => t > 0);
    return times.length ? new Date(Math.max(...times)) : null;
}

/**
 * The ids of the first and the last chat row under a name. A player who writes a lot has thousands
 * of rows, so only the two ends are read. Best effort: a slow read adds nobody.
 */
async function chatIds(bifrost, spellings) {
    const filter = { username: { $in: spellings }, uuid: { $type: 'string' }, timestamp: { $gte: CHAT_IDS_SINCE } };
    const end = order => bifrost.collection('logs')
        .find(filter, { projection: { _id: 0, uuid: 1 }, maxTimeMS: CHAT_LOOKUP_MS })
        .sort({ timestamp: order })
        .limit(1)
        .toArray();
    try {
        return (await Promise.all([end(1), end(-1)])).flat().map(row => row.uuid.toLowerCase());
    } catch (err) {
        sessionLogger.warn('PlayerTarget', 'chat rows not read for earlier holders of a name:', err.message);
        return [];
    }
}

/**
 * Everybody a typed name or id can mean.
 *
 * bifrost.players has one doc per id with the name of the last login, a change overwrites it.
 * So the earlier holders come from the other two places that keep a name beside an id:
 * valhallamc.players (the old database, frozen 2026-04-01) and the chat rows of bifrost.logs.
 * @param {string} typed A name, any capitals, or an id with or without dashes.
 * @returns {Promise<{sure: boolean, candidates: Array<{uuid: string, name: string, lastSeen: Date|null, holdsName: boolean}>}>}
 *   `sure` is one player who has the name now and nobody who had it before, or an id we know.
 */
async function findPlayers(typed) {
    const text = String(typed || '').trim();
    if (!text) return { sure: false, candidates: [] };

    const client = await mongo.getClient();
    const bifrost = client.db('bifrost');
    const byIds = async ids => (ids.length
        ? bifrost.collection('players').find({ uuid: { $in: ids } }, { projection: PLAYER_FIELDS }).toArray()
        : []);
    const candidate = (doc, holdsName) => ({ uuid: doc.uuid, name: doc.username, lastSeen: lastSeenOf(doc), holdsName });

    if (isValidUuid(text)) {
        const candidates = (await byIds([normalizeUuid(text)])).map(doc => candidate(doc, true));
        return { sure: candidates.length === 1, candidates };
    }

    const named = { username: { $regex: `^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } };
    const [today, old] = await Promise.all([
        bifrost.collection('players').find(named, { projection: PLAYER_FIELDS }).toArray(),
        client.db('valhallamc').collection('players').find(named, { projection: { _id: 0, uuid: 1, username: 1 } }).toArray()
    ]);
    const spellings = [...new Set([text, ...today.map(d => d.username), ...old.map(d => d.username)])];
    const ids = [
        ...old.map(d => mongoBase64ToUuid(d.uuid.toString('base64'))),
        ...await chatIds(bifrost, spellings)
    ];
    const earlier = [...new Set(ids)].filter(id => !today.some(d => d.uuid === id));
    const docs = new Map((await byIds(earlier)).map(doc => [doc.uuid, doc]));

    const candidates = [
        ...today.map(doc => candidate(doc, true)),
        ...earlier.map(id => candidate(docs.get(id) || { uuid: id, username: text }, false))
    ].sort((a, b) => (b.holdsName - a.holdsName) || ((b.lastSeen || 0) - (a.lastSeen || 0)));
    return { sure: candidates.length === 1 && candidates[0].holdsName, candidates };
}

/**
 * The name the server has for an id right now.
 * @param {string} server Server tag or id.
 * @param {string} uuid Dashed id, lower case.
 * @returns {Promise<{name: string|null, answered: boolean}>} `name` is null when that player is not
 *   online there, or when `answered` is false: the server has no link or said nothing in time.
 */
async function onlineName(server, uuid) {
    const asked = Date.now();
    let data = null;
    try {
        data = await yggdrasil.getPlayerInventory(server, uuid);
    } catch (err) {
        if (err.response?.status !== 404) throw err;
    }
    if (data?.source === 'live') {
        // Read from the player file of somebody offline, the answer is "live" too. It has no id and no name.
        const { inventory } = data;
        return { name: String(inventory?.uuid).toLowerCase() === uuid && inventory.name ? inventory.name : null, answered: true };
    }
    const inTime = Date.now() - asked < LIVE_WAIT_MS;
    return { name: null, answered: inTime && await yggdrasil.getLinkSession(server) !== null };
}

/** Whether a player is the only one who has or had their name, as far as findPlayers can know. */
async function holdsNameAlone(player) {
    const { sure, candidates } = await findPlayers(player.name);
    return sure && candidates[0].uuid === player.uuid;
}

/** Name and id for a reply. */
function label(player) {
    return `**${player.name}** (\`${player.uuid}\`)`;
}

module.exports = { findPlayers, onlineName, holdsNameAlone, label, lastSeenOf };
