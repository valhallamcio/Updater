const axios = require('axios');
const WebSocket = require('ws');
const EventEmitter = require('events');
const sessionLogger = require('./sessionLogger');
require('dotenv').config();

const API_BASE = process.env.YGGDRASIL_API_URL || 'https://api.valhallamc.dev/v1';
const WS_BASE = process.env.YGGDRASIL_WS_URL || 'wss://api.valhallamc.dev/';
const API_TOKEN = process.env.YGGDRASIL_API_TOKEN;

const emitter = new EventEmitter();

const headers = {};
if (API_TOKEN) {
    headers['X-Api-Key'] = API_TOKEN;
}

const client = axios.create({
    baseURL: API_BASE,
    timeout: 15000,
    headers
});

// WebSocket state
let ws = null;
let reconnectDelay = 1000;
let reconnectTimer = null;
let intentionalClose = false;

/**
 * Fetches online players from the Yggdrasil API.
 * Keyed by server TAG (e.g. "gtnh"), value is an array of usernames:
 * { "gtnh": ["player1", "player2"], ... }
 * NOTE: keys are tags, not display names — consumers that look up by a stored
 * server name must resolve it to a tag first (see playerEventScheduler).
 */
async function getPlayers() {
    const response = await client.get('/players/');
    const raw = response.data.data;
    const result = {};

    for (const [serverName, players] of Object.entries(raw)) {
        result[serverName] = players.map(p => p.username);
    }

    return result;
}

async function getPlayersDetailed() {
    const response = await client.get('/players/');
    return response.data.data;
}

// Max age autocomplete accepts. It asks on every keystroke, and names and tags rarely change.
const SERVER_LIST_MAX_AGE_MS = 30000;
let serverListCache = null;

/**
 * Server docs from Yggdrasil.
 * @param {number} [maxAgeMs=0] Accept a cached list up to this old. The default always asks
 *   Yggdrasil, because state and status fields go stale fast.
 * @returns {Promise<Array>} Server docs. Always the caller's own copy: roleAssigner unshifts into it.
 */
async function getServers(maxAgeMs = 0) {
    if (maxAgeMs > 0 && serverListCache && Date.now() - serverListCache.at <= maxAgeMs) {
        return structuredClone(serverListCache.data);
    }
    const response = await client.get('/servers/');
    serverListCache = { at: Date.now(), data: structuredClone(response.data.data) };
    return response.data.data;
}

/**
 * Updates a server's fields via the Yggdrasil API.
 * @param {string} tag - Server tag to update.
 * @param {object} fields - Fields to update (e.g. { modpack_version, fileID }).
 */
async function updateServer(tag, fields) {
    serverListCache = null;
    await client.patch(`/servers/${encodeURIComponent(tag)}`, fields);
}

// ── Durable ops (biforesting v2 phase 2) ────────────────────────────────────
// Ops queue in Yggdrasil's biforesting_ops and survive restarts on both ends;
// state flow: pending -> dispatched -> acked -> completed|failed (+ waiting_player/
// expired/cancelled). Live updates arrive on the WS as 'biforesting.op.updated'.

/**
 * Creates a durable op for a backend server.
 * @param {string} server - link serverId, Pterodactyl serverId, tag, or instanceKey.
 * @param {object} op - { type, params, target?, flags?, idempotencyKey?, execTimeoutMs?, ... }
 * @returns {{ op: object, replayed: boolean }} replayed=true when the idempotencyKey already existed.
 */
async function createOp(server, op) {
    const response = await client.post(`/biforesting/${encodeURIComponent(server)}/ops`, op);
    return response.data.data;
}

async function getOp(opId) {
    const response = await client.get(`/biforesting/ops/${encodeURIComponent(opId)}`);
    return response.data.data;
}

/**
 * Lists a server's ops, newest first.
 * @param {object} [query] - { state?, type?, limit? }
 * @returns {Array} op docs (the endpoint wraps them as { instanceKey, ops, count }).
 */
async function listOps(server, query = {}) {
    const response = await client.get(`/biforesting/${encodeURIComponent(server)}/ops`, { params: query });
    return response.data.data.ops;
}

/** Cancels a queued op (pending/dispatched/waiting_player — post-ack is too late). */
async function cancelOp(opId) {
    const response = await client.post(`/biforesting/ops/${encodeURIComponent(opId)}/cancel`);
    return response.data.data;
}

/** Resumes a FAILED compound op (account_reset) from its checkpoint (v2 phase 7). */
async function resumeOp(opId) {
    const response = await client.post(`/biforesting/ops/${encodeURIComponent(opId)}/resume`);
    return response.data.data;
}

/**
 * Player inventory: live (inspect_inventory op) when the server is linked, else the newest
 * stored snapshot with stale:true. Response: { source: 'live'|'snapshot', stale, inventory|snapshot }.
 */
async function getPlayerInventory(server, player) {
    const response = await client.get(`/biforesting/${encodeURIComponent(server)}/players/${encodeURIComponent(player)}/inventory`, {
        timeout: 15000 // the live path long-polls up to ~8s
    });
    return response.data.data;
}

/**
 * The stored inventory snapshots of a player on a server, newest first (at most 25, no NBT).
 * @param {string} uuid The player's id. By name the endpoint takes whoever was last seen under it.
 * @returns {Array} { _id, uuid, name, reason, dim, items, takenAt, ... }
 */
async function listInventorySnapshots(server, uuid) {
    const response = await client.get(`/biforesting/${encodeURIComponent(server)}/players/${encodeURIComponent(uuid)}/inventory-snapshots`);
    return response.data.data.snapshots;
}

/** One stored inventory snapshot. */
async function getInventorySnapshot(snapshotId) {
    const response = await client.get(`/biforesting/inventory-snapshots/${encodeURIComponent(snapshotId)}`);
    return response.data.data;
}

/**
 * Quest registry search (v2 phase 6): exact-id hit, then text relevance, then substring.
 * Response: { instanceKey, source: 'ftbq'|'bq', registryCount, dumpedAt, count, quests }.
 */
async function searchQuests(server, search, limit = 10) {
    const response = await client.get(`/biforesting/${encodeURIComponent(server)}/quests`, {
        params: search ? { search, limit } : { limit }
    });
    return response.data.data;
}

/**
 * Item registry search (v2 phase 8): exact-id hit, then `mod:` prefix, then text relevance, then
 * substring. Feeds /give-item autocomplete. Response: { instanceKey, source, registryCount,
 * dumpedAt, count, items:[{ id, num, mod, display, maxStack, variants }] }.
 */
async function searchItems(server, search, limit = 25) {
    const response = await client.get(`/biforesting/${encodeURIComponent(server)}/items`, {
        params: search ? { search, limit } : { limit },
        // Discord autocomplete must answer within 3s — the default 15s timeout meant a slow
        // yggdrasil expired the interaction token and autocomplete died instead of degrading.
        timeout: 2500
    });
    return response.data.data;
}

/** Live link session snapshot for a server, or null when it isn't linked right now. */
async function getLinkSession(server) {
    try {
        const response = await client.get(`/biforesting/link/${encodeURIComponent(server)}`);
        return response.data.data;
    } catch (err) {
        if (err.response && err.response.status === 404) return null;
        throw err;
    }
}

const TERMINAL_OP_STATES = ['completed', 'failed', 'expired', 'cancelled'];

/**
 * Waits for an op to reach one of the `until` states (the terminal ones by default).
 * Prefers the 'biforesting.op.updated' WS event, falls back to polling.
 * @returns {object} the op doc in that state. Rejects after timeoutMs.
 */
function waitOp(opId, timeoutMs = 30000, until = TERMINAL_OP_STATES) {
    // Through the export, so a test can stand in for the API.
    const fetchOp = (id) => module.exports.getOp(id);
    return new Promise((resolve, reject) => {
        let pollTimer = null;
        const timeout = setTimeout(() => {
            cleanup();
            // The op exists and has no answer yet. The id lets the caller cancel or read it.
            const err = new Error(`op ${opId} not in ${until.join('/')} after ${timeoutMs}ms`);
            err.opId = opId;
            reject(err);
        }, timeoutMs);

        const onUpdate = (payload) => {
            if (payload.opId !== opId || !until.includes(payload.state)) return;
            cleanup();
            fetchOp(opId).then(resolve, reject);
        };

        const cleanup = () => {
            clearTimeout(timeout);
            if (pollTimer) clearInterval(pollTimer);
            emitter.off('biforesting.op.updated', onUpdate);
        };

        emitter.on('biforesting.op.updated', onUpdate);
        pollTimer = setInterval(async () => {
            try {
                const doc = await fetchOp(opId);
                if (until.includes(doc.state)) {
                    cleanup();
                    resolve(doc);
                }
            } catch (err) { /* transient — keep polling until the timeout */ }
        }, 5000);
    });
}

/**
 * Creates an op and waits for it to reach one of the `until` states (the terminal ones by default).
 * @returns {object} the op doc in that state. A rejection with an `opId` is a timeout: the op exists and can still run.
 */
async function runOp(server, op, timeoutMs = 30000, until = TERMINAL_OP_STATES) {
    const { op: created } = await createOp(server, op);
    if (until.includes(created.state)) return created;
    return waitOp(created._id, timeoutMs, until);
}

/**
 * Connects the WebSocket to the Yggdrasil API for real-time events.
 */
function connect() {
    if (!API_TOKEN) {
        sessionLogger.warn('Yggdrasil', 'No YGGDRASIL_API_TOKEN set, WebSocket connection skipped');
        return;
    }

    intentionalClose = false;
    const url = `${WS_BASE}?token=${API_TOKEN}`;

    try {
        ws = new WebSocket(url);

        ws.on('open', () => {
            sessionLogger.info('Yggdrasil', 'WebSocket connected');
            reconnectDelay = 1000;
        });

        ws.on('message', (data) => {
            try {
                const message = JSON.parse(data.toString());
                const eventName = message.type || message.event;
                if (eventName) {
                    emitter.emit(eventName, message.payload || message.data || message);
                }
            } catch (err) {
                sessionLogger.error('Yggdrasil', 'Failed to parse WebSocket message', err.message);
            }
        });

        ws.on('close', () => {
            sessionLogger.warn('Yggdrasil', 'WebSocket closed');
            ws = null;
            if (!intentionalClose) {
                scheduleReconnect();
            }
        });

        ws.on('error', (err) => {
            sessionLogger.error('Yggdrasil', 'WebSocket error', err.message);
        });
    } catch (err) {
        sessionLogger.error('Yggdrasil', 'Failed to create WebSocket', err.message);
        scheduleReconnect();
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    sessionLogger.info('Yggdrasil', `Reconnecting in ${reconnectDelay / 1000}s...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        reconnectDelay = Math.min(reconnectDelay * 2, 30000);
        connect();
    }, reconnectDelay);
}

/**
 * Gracefully disconnects the WebSocket.
 */
function disconnect() {
    intentionalClose = true;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (ws) {
        ws.close();
        ws = null;
    }
}

/**
 * Returns whether the WebSocket is currently connected.
 */
function isConnected() {
    return ws !== null && ws.readyState === WebSocket.OPEN;
}

module.exports = {
    SERVER_LIST_MAX_AGE_MS,
    // The API client itself, for modules/playerSync (base URL, API key, default timeout).
    apiClient: client,
    getPlayers,
    getPlayersDetailed,
    getServers,
    updateServer,
    createOp,
    getOp,
    listOps,
    cancelOp,
    resumeOp,
    runOp,
    waitOp,
    TERMINAL_OP_STATES,
    getLinkSession,
    getPlayerInventory,
    listInventorySnapshots,
    getInventorySnapshot,
    searchQuests,
    searchItems,
    connect,
    disconnect,
    isConnected,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    once: emitter.once.bind(emitter)
};
