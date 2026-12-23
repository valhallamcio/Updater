/*
 * calmMoment.js
 *
 * A calm moment for the stop of a reboot: after the countdown the stop waits, for a few minutes at
 * most, until no player on the server fights, falls, flies, rides or has a machine open. Off by
 * default: config.json scheduler.rebootScheduler.calmMoment.enabled.
 *
 * VU cannot see the players. It writes calmUntil into the countdown doc (reboot_events), so Bifrost
 * knows which server to watch and until when. Bifrost keeps one doc per watched server current in
 * valhallamc.reboot_calm:
 *   { serverId, at: Date, players: 4, busy: 2, why: { combat: 1, screen: 1 } }
 * players: everyone on the server. busy: those who are not calm. why: counts per reason, no names.
 *
 * The servers of one daily run share the time the run has left (latestStops): a server waits only as
 * long as every server after it still finishes before the run is reset.
 *
 * The stop goes out as soon as calmReads answers in a row say busy 0, or nobody is online. At the
 * end of the window it goes out in any case. No doc, or one older than maxAgeMs, means nobody can
 * tell: the stop goes out at once, as without this module.
 */

const DEFAULTS = {
    enabled: false,
    servers: [],            // serverIds; empty = every server
    sources: ['daily'],     // countdown sources that wait (rebootScheduler.rebootEventSource)
    windowMinutes: 5,       // hard end after the planned time
    pollMs: 2000,
    maxAgeMs: 6000,         // an older answer counts as none
    calmReads: 2,           // calm answers in a row, each with a new time
    rebootMinutes: 8,       // stop, start and spread of the slowest server in a batch (3 to 7 min on 2026-12-22)
};

/** Bifrost counts a stop later than 15 min after fireAt as an outage (relay plannedGraceMinutes). */
const MAX_WINDOW_MINUTES = 10;

/** The config with defaults, and the window in ms. A value of the wrong type gives the default. */
function config(raw = {}) {
    const cfg = { ...DEFAULTS, ...(raw || {}) };
    for (const key of ['servers', 'sources']) if (!Array.isArray(cfg[key])) cfg[key] = DEFAULTS[key];
    for (const key of ['windowMinutes', 'pollMs', 'maxAgeMs', 'calmReads', 'rebootMinutes']) if (!(Number.isFinite(cfg[key]) && cfg[key] > 0)) cfg[key] = DEFAULTS[key];
    cfg.windowMs = Math.min(MAX_WINDOW_MINUTES, cfg.windowMinutes) * 60000;
    return cfg;
}

/** True when the reboot of this server, from this source, waits for a calm moment. */
function applies(cfg, serverId, source) {
    return cfg.enabled === true && cfg.sources.includes(source) && (!cfg.servers.length || cfg.servers.includes(serverId));
}

/**
 * The latest time each server of one daily run may stop, so that everything after it still ends by
 * endsAt. The shape of the run is rebootScheduler.runRebootBatches: the queue in batches, one after
 * the other, and after the first server of a synced group its other instances, one at a time. Every
 * wait of the run spends the same clock, so what one server uses is gone for those after it. A
 * server whose latest stop has passed when its countdown ends does not wait.
 * @param {object} run
 *   queue: serverIds in order.  followers: Map serverId -> serverIds that follow it.  batchSize.
 *   endsAt: epoch ms.  countdownMs, rebootMs, staggerMs, batchGapMs: length of each step.
 * @returns {Map<string, number>} serverId -> epoch ms.
 */
function latestStops({ queue, followers, batchSize, endsAt, countdownMs, rebootMs, staggerMs, batchGapMs }) {
    const latest = new Map();
    const chainMs = (count) => count * (staggerMs + countdownMs + rebootMs);
    let laterMs = 0; // from the end of this batch to the end of everything in the batches after it
    for (let i = Math.ceil(queue.length / batchSize) - 1; i >= 0; i--) {
        const batch = queue.slice(i * batchSize, (i + 1) * batchSize);
        let longestChain = 0;
        for (const id of batch) {
            const rest = followers.get(id) || [];
            longestChain = Math.max(longestChain, rest.length);
            latest.set(id, endsAt - rebootMs - Math.max(laterMs, chainMs(rest.length)));
            rest.forEach((follower, k) => latest.set(follower, endsAt - rebootMs - chainMs(rest.length - 1 - k)));
        }
        laterMs = batchGapMs + countdownMs + rebootMs + Math.max(laterMs, chainMs(longestChain));
    }
    return latest;
}

/** The doc as { at, players, busy, why }, or null when it is missing, malformed or too old. */
function parse(doc, now, cfg) {
    if (!doc) return null;
    const at = doc.at instanceof Date ? doc.at.getTime() : Number(doc.at);
    const { players, busy } = doc;
    if (!Number.isFinite(at) || !Number.isInteger(players) || !Number.isInteger(busy) || busy < 0 || busy > players) return null;
    if (Math.abs(now - at) > cfg.maxAgeMs) return null;
    return { at, players, busy, why: doc.why && typeof doc.why === 'object' ? doc.why : {} };
}

/** "2 of 4 players busy (combat 1, screen 1)" */
function describe(status) {
    const why = Object.entries(status.why).map(([reason, count]) => `${reason} ${count}`).join(', ');
    return `${status.busy} of ${status.players} players busy${why ? ` (${why})` : ''}`;
}

/**
 * Waits for the calm moment.
 * @param {object} cfg config() output.
 * @param {object} io
 *   read: () => Promise<object|null>, the reboot_calm doc.
 *   sleep: (ms) => Promise.  now: () => ms.
 *   cancelled: () => boolean, checked before every read.
 *   onWait: (status) => void, called once, when the wait starts.
 * @returns {Promise<{outcome: 'calm'|'empty'|'end'|'no answer'|'cancelled', waitedMs: number, last: object|null}>}
 */
async function waitForCalm(cfg, io) {
    const start = io.now();
    const end = start + cfg.windowMs;
    let last = null;
    let calm = 0;
    let waiting = false;
    const done = (outcome) => ({ outcome, waitedMs: io.now() - start, last });

    for (;;) {
        if (io.cancelled()) return done('cancelled');
        let timer;
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, cfg.maxAgeMs, null); });
        const doc = await Promise.race([Promise.resolve().then(io.read).catch(() => null), timeout]);
        clearTimeout(timer);

        const status = parse(doc, io.now(), cfg);
        if (!status) return done('no answer');
        if (status.players === 0) { last = status; return done('empty'); }
        if (status.busy > 0) calm = 0;
        else if (!last || last.at !== status.at) calm++;
        last = status;
        if (calm >= cfg.calmReads) return done('calm');

        const left = end - io.now();
        if (left <= 0) return done('end');
        if (!waiting && status.busy > 0) {
            waiting = true;
            io.onWait(status);
        }
        await io.sleep(Math.min(cfg.pollMs, left));
    }
}

module.exports = { DEFAULTS, MAX_WINDOW_MINUTES, config, applies, latestStops, parse, describe, waitForCalm };
