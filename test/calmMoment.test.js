/*
 * Unit tests for the calm moment: modules/calmMoment (the wait) and its hooks in rebootScheduler.
 * Time, the panel and Mongo are fakes.
 * Run: npm test   (node --test test/)
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const calm = require('../modules/calmMoment');
const rs = require('../schedulers/rebootScheduler');
const mongo = require('../modules/mongo');
const pterodactyl = require('../modules/pterodactyl');
const sessionLogger = require('../modules/sessionLogger');

const SID = 'aaaa0001';
const S = { serverId: SID, tag: 'one', name: 'One', serverVersion: '1.20.1' };
const ON = { enabled: true, windowMinutes: 5 };

let savedConfig;
beforeEach(() => { savedConfig = rs.runtimeConfig; });
afterEach(() => {
    rs.runtimeConfig = savedConfig;
    rs.state.cancelRequested.clear();
    rs.preStopSaves.clear();
    rs.secondSaves.clear();
    rs.rebootEventState.clear();
});

/** Runs the wait on a fake clock. status(seconds) gives { players, busy, why, age } or null. */
async function run(status, raw = {}, extra = {}) {
    let now = 1e12;
    const start = now;
    const waits = [];
    const result = await calm.waitForCalm(calm.config({ ...ON, ...raw }), {
        read: async () => {
            const s = status((now - start) / 1000);
            return s && { serverId: SID, at: new Date(now - (s.age || 0)), why: {}, ...s };
        },
        sleep: async (ms) => { now += ms; },
        now: () => now,
        cancelled: () => false,
        onWait: (s) => waits.push(calm.describe(s)),
        ...(extra.io ? extra.io(() => (now - start) / 1000) : {}),
    });
    return { ...result, seconds: result.waitedMs / 1000, waits };
}

test('config: off by default, the window ends before Bifrost calls the stop an outage', () => {
    assert.strictEqual(calm.config().enabled, false);
    assert.strictEqual(rs.defaultConfig.calmMoment, undefined);
    assert.deepStrictEqual([5, 99, 0, 'x'].map(windowMinutes => calm.config({ windowMinutes }).windowMs / 60000), [5, 10, 5, 5]);
});

/** The run of 2026-12-22: 39 servers in batches of 12, evol 1 in the third one, evol 2 and 3 after it. */
const DEC22 = {
    queue: Array.from({ length: 39 }, (_, i) => (i === 26 ? 'evol1' : `s${i}`)),
    followers: new Map([['evol1', ['evol2', 'evol3']]]),
    batchSize: 12, countdownMs: 15 * 60e3, staggerMs: 15 * 60e3, batchGapMs: 30e3, rebootMs: 8 * 60e3,
};

/**
 * Plays a daily run minute by minute as runRebootBatches does it. rebootMs() is what one reboot
 * takes, waits(id, at) how long the server waits after its countdown.
 * @returns {{ends: Map, end: number}} when each server is back, and the last one.
 */
function play(run, rebootMs, waits) {
    const ends = new Map();
    const one = (id, start) => {
        const planned = start + run.countdownMs;
        const end = planned + waits(id, planned) + rebootMs(id);
        ends.set(id, end);
        return end;
    };
    let start = 0;
    for (let i = 0; i < run.queue.length; i += run.batchSize) {
        const batch = run.queue.slice(i, i + run.batchSize);
        const batchEnd = Math.max(...batch.map(id => one(id, start)));
        for (const id of batch) {
            let up = ends.get(id);
            for (const f of run.followers.get(id) || []) up = one(f, up + run.staggerMs);
        }
        start = batchEnd + run.batchGapMs;
    }
    return { ends, end: Math.max(...ends.values()) };
}

test('budget: in a run as long as today\'s, only the servers nobody waits for may wait', () => {
    const latest = calm.latestStops({ ...DEC22, endsAt: 115 * 60e3 });
    const real = (id) => (id.startsWith('evol') ? 1 : 5) * 60e3; // as measured
    const free = play(DEC22, real, () => 0);
    const room = (id) => latest.get(id) - (free.ends.get(id) - real(id));
    const mayWait = [...latest.keys()].filter(id => room(id) > 0);
    assert.strictEqual(latest.size, 41);
    assert.deepStrictEqual(mayWait, [...DEC22.queue.slice(36), ...DEC22.queue.slice(24, 36)].filter(id => id !== 'evol1'),
        'batches 1 and 2 and the evol chain have no time left, batches 3 and 4 do');
});

test('budget: whatever the waits, no server ends after the limit that would have made it without them', () => {
    let seed = 7;
    const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    let waited = 0;
    for (let round = 0; round < 400; round++) {
        const size = 1 + random(45);
        const queue = Array.from({ length: size }, (_, i) => `s${i}`);
        const followers = new Map();
        for (let g = random(3); g > 0; g--) followers.set(`s${random(size)}`, Array.from({ length: 1 + random(3) }, (_, k) => `f${g}-${k}`));
        const run = { ...DEC22, queue, followers, batchSize: 1 + random(12) };
        const endsAt = (30 + random(200)) * 60e3;
        const latest = calm.latestStops({ ...run, endsAt });
        const windowMs = (1 + random(10)) * 60e3;
        const speed = new Map([...latest.keys()].map(id => [id, 1 + random(8 * 60e3)]));
        const rebootMs = (id) => speed.get(id);
        const free = play(run, rebootMs, () => 0);
        const full = play(run, rebootMs, (id, at) => {
            const wait = Math.max(0, Math.min(windowMs, latest.get(id) - at));
            if (wait) waited++;
            return wait;
        });
        for (const [id, end] of full.ends) assert.ok(end <= Math.max(endsAt, free.ends.get(id)), `round ${round}, ${id}`);
    }
    assert.ok(waited > 500, `${waited} waits`);
});

test('applies: only the listed sources and servers', () => {
    const cfg = calm.config(ON);
    assert.deepStrictEqual(['daily', 'vote', 'scheduled', 'manual'].map(s => calm.applies(cfg, SID, s)), [true, false, false, false]);
    assert.strictEqual(calm.applies(calm.config({ ...ON, servers: ['bbbb0002'] }), SID, 'daily'), false);
    assert.strictEqual(calm.applies(calm.config({}), SID, 'daily'), false);
});

test('the stop goes out at the first calm moment', async () => {
    const r = await run(t => (t < 40 ? { players: 3, busy: 1, why: { combat: 1 } } : { players: 3, busy: 0 }));
    assert.deepStrictEqual([r.outcome, r.seconds], ['calm', 42]);
    assert.deepStrictEqual(r.waits, ['1 of 3 players busy (combat 1)']);
});

test('one calm answer between two busy ones is not a calm moment', async () => {
    const r = await run(t => ({ players: 1, busy: t % 4 === 0 ? 1 : 0 }));
    assert.deepStrictEqual([r.outcome, r.seconds], ['end', 300]);
});

test('the same answer read twice counts once', async () => {
    const fixed = new Date(1e12);
    const r = await run(() => ({ players: 1, busy: 0, at: fixed }));
    assert.strictEqual(r.outcome, 'no answer', 'it gets too old before a second one comes');
});

test('hard end: the reboot runs at the end of the window, and the message goes out once', async () => {
    const r = await run(() => ({ players: 2, busy: 2, why: { screen: 1, flying: 1 } }), { windowMinutes: 3 });
    assert.deepStrictEqual([r.outcome, r.seconds, r.waits.length], ['end', 180, 1]);
});

test('nobody online, no doc, an old doc or a broken doc: no wait', async () => {
    assert.deepStrictEqual([(await run(() => ({ players: 0, busy: 0 }))).outcome], ['empty']);
    for (const s of [null, { players: 2, busy: 1, age: 7000 }, { players: 2 }, { players: 1, busy: 2 }, { players: '2', busy: 0 }]) {
        const r = await run(() => s);
        assert.deepStrictEqual([r.outcome, r.seconds, r.waits.length], ['no answer', 0, 0]);
    }
    const r = await run(() => null, {}, { io: () => ({ read: async () => { throw new Error('mongo down'); } }) });
    assert.strictEqual(r.outcome, 'no answer');
});

test('Bifrost goes silent in the middle: the stop goes out', async () => {
    const r = await run(t => (t < 30 ? { players: 1, busy: 1 } : null));
    assert.deepStrictEqual([r.outcome, r.seconds], ['no answer', 30]);
});

test('a read that hangs does not hold the reboot', async () => {
    const r = await run(() => null, { maxAgeMs: 20 }, { io: () => ({ read: () => new Promise(() => {}) }) });
    assert.strictEqual(r.outcome, 'no answer');
});

test('cancel during the wait', async () => {
    const r = await run(() => ({ players: 1, busy: 1 }), {}, { io: (seconds) => ({ cancelled: () => seconds() >= 20 }) });
    assert.deepStrictEqual([r.outcome, r.seconds], ['cancelled', 20]);
});

// --- rebootScheduler ---

/** Records what the scheduler does around the stop of one daily reboot. */
function harness(t, calmMoment, doc) {
    const steps = [];
    t.mock.method(sessionLogger, 'info', () => {});
    t.mock.method(sessionLogger, 'warn', () => {});
    t.mock.method(mongo, 'getRebootCalm', async () => { steps.push('read'); return doc && { at: new Date(), ...doc }; });
    t.mock.method(mongo, 'cancelRebootEvents', async () => {});
    t.mock.method(pterodactyl, 'sendCommand', async (id, command) => { steps.push(command.startsWith('tellraw') ? 'tell' : command); });
    t.mock.method(rs, 'maybeSkipRecentlyRestarted', async () => false);
    t.mock.method(rs, 'warmRebootPlan', async () => null);
    t.mock.method(rs, 'executeRebootWarningsEnhanced', async () => { steps.push('countdown'); return true; });
    t.mock.method(rs, 'ensureServerStopped', async () => { steps.push('stop'); return true; });
    t.mock.method(rs, 'startServerWithMonitoring', async () => { steps.push('start'); });
    rs.runtimeConfig = { calmMoment };
    return steps;
}

const reboot = async (opts) => {
    try { return await rs.executeFullServerReboot(S, 'n', opts); } finally { rs.resetSingleServerState(SID); }
};

test('scheduler: off, a vote and a stop-only job stop right after the countdown and read nothing', async (t) => {
    const steps = harness(t, undefined, { players: 1, busy: 1 });
    await reboot({});
    assert.deepStrictEqual(steps.filter(s => !s.startsWith('bossbar')), ['countdown', 'stop', 'start']);
    steps.length = 0;
    rs.runtimeConfig = { calmMoment: ON };
    await reboot({ scheduled: true, requestedBy: 'Player vote (4/6)' });
    await reboot({ scheduled: true, noStart: true, source: 'daily' });
    assert.ok(!steps.includes('read'));
});

test('scheduler: the wait sits between the countdown and the stop', async (t) => {
    const steps = harness(t, ON, { players: 0, busy: 0 });
    assert.strictEqual((await reboot({})).success, true);
    assert.deepStrictEqual(steps.filter(s => !s.startsWith('bossbar')), ['countdown', 'read', 'stop', 'start']);
});

/** A daily run of these servers in which S is first and `minutes` have passed. */
function planned(minutes, queue, followers = new Map()) {
    rs.state.rebootStartTime = Date.now() - minutes * 60e3;
    rs.planCalmWaits(queue, followers, 1, rs.defaultConfig);
}

test('scheduler: a run with no time left stops at once, and Bifrost is not asked to watch', async (t) => {
    const other = { serverId: 'bbbb0002', tag: 'two', name: 'Two' };
    t.after(() => { rs.calmLatest = new Map(); rs.state.rebootStartTime = null; });
    const docs = [];
    const steps = harness(t, ON, { players: 0, busy: 0 });
    t.mock.method(mongo, 'insertRebootEvent', async (doc) => { docs.push(doc); return 'id'; });

    // 120 min limit - 5 reserve - 8 for this reboot - 23 for the one after it = 84 min; the default gap is 5 s
    planned(85, [S, other]);
    rs.recordRebootEvent(S, {}, 0);
    await reboot({});
    assert.ok(!steps.includes('read') && steps.includes('stop'));
    assert.strictEqual('calmUntil' in docs[0], false);
    assert.strictEqual(await rs.calmWindowMs(other, Date.now()) > 0, true, 'nobody comes after the last one');

    // Two minutes left: the doc and the wait get these two and not the window of five
    rs.rebootEventState.clear();
    planned(120 - 5 - 8 - 23 - 5 / 60 - 2, [S, other]);
    rs.recordRebootEvent(S, {}, 0);
    const given = (docs[1].calmUntil - docs[1].fireAt) / 60e3;
    assert.ok(Math.abs(given - 2) < 0.05, `${given} min`);
});

test('scheduler: the wait ends with the calmUntil of the doc', async (t) => {
    harness(t, ON, null);
    const windows = [];
    t.mock.method(calm, 'waitForCalm', async (cfg) => { windows.push(cfg.windowMs); return { outcome: 'end', waitedMs: 0, last: null }; });
    t.mock.method(mongo, 'completeRebootEvent', async () => {});
    await reboot({});
    rs.rebootEventState.set(SID, { startedAt: Date.now(), id: Promise.resolve('id'), calmUntil: new Date(Date.now() + 40e3) });
    await reboot({});
    assert.strictEqual(windows[0], 5 * 60e3);
    assert.ok(windows[1] <= 40e3 && windows[1] > 38e3, `${windows[1]} ms`);
});

test('scheduler: the plan covers the daily batch, not the quiet slots, and goes with the run', async (t) => {
    t.mock.method(sessionLogger, 'info', () => {});
    t.mock.method(rs, 'discoverRealNodes', async () => [{ id: 'n', name: 'n' }]);
    t.mock.method(rs, 'planSyncGroupStagger', async (servers) => ({ queue: servers, followers: new Map() }));
    t.mock.method(rs, 'completeRebootSequence', async () => {});
    const seen = [];
    t.mock.method(rs, 'executeFullServerReboot', async () => { seen.push(rs.calmLatest.has(SID)); return { success: true }; });
    rs.runtimeConfig = { calmMoment: ON };
    rs.state.rebootQueue = [S];
    await rs.processRebootQueue(rs.defaultConfig);
    await rs.runRebootBatches([S], rs.defaultConfig, { quiet: true });
    rs.runtimeConfig = {};
    await rs.processRebootQueue(rs.defaultConfig);
    rs.state.rebootQueue = [];
    assert.deepStrictEqual(seen, [true, false, false]);
    assert.strictEqual(rs.calmLatest.size, 0);
});

/** The mongo driver replaced by a collection that records calls and matches the few operators used here. */
function fakeMongo(t, docs) {
    const { MongoClient } = require('mongodb');
    const names = [];
    const matches = (doc, filter) => Object.entries(filter).every(([key, want]) => {
        if (key === '$or') return want.some(f => matches(doc, f));
        if (want && want.$gt) return doc[key] instanceof Date && doc[key] > want.$gt;
        return (doc[key] === undefined ? null : doc[key]) === want;
    });
    t.mock.method(MongoClient.prototype, 'connect', async () => {});
    t.mock.method(MongoClient.prototype, 'db', () => ({
        collection: (name) => {
            names.push(name);
            return {
                findOne: async (filter) => docs.find(d => matches(d, filter)) || null,
                updateMany: async (filter, update) => {
                    const hit = docs.filter(d => matches(d, filter));
                    hit.forEach(d => Object.assign(d, update.$set));
                    return { modifiedCount: hit.length };
                },
            };
        },
    }));
    return names;
}

test('mongo: a cancel closes a countdown that runs and one that waits for a calm moment, nothing else', async (t) => {
    const at = (minutes) => new Date(Date.now() + minutes * 60e3);
    const doc = (name, more) => ({ name, serverId: SID, cancelledAt: null, completedAt: null, ...more });
    const docs = [
        doc('counting', { fireAt: at(5) }),
        doc('calm wait', { fireAt: at(-2), calmUntil: at(3) }),
        doc('calm wait over', { fireAt: at(-7), calmUntil: at(-2) }),
        doc('stopping now', { fireAt: at(-2), calmUntil: at(3), completedAt: at(-1) }),
        doc('fired without a wait', { fireAt: at(-1) }),
        doc('other server', { fireAt: at(-2), calmUntil: at(3), serverId: 'bbbb0002' }),
    ];
    const names = fakeMongo(t, docs);
    assert.strictEqual((await mongo.cancelRebootEvents(SID)).modifiedCount, 2);
    assert.deepStrictEqual(docs.filter(d => d.cancelledAt).map(d => d.name), ['counting', 'calm wait']);
    assert.deepStrictEqual(names, ['reboot_events']);
});

test('mongo: the calm answer comes from reboot_calm, by serverId', async (t) => {
    const names = fakeMongo(t, [{ serverId: 'bbbb0002', busy: 9 }, { serverId: SID, busy: 1 }]);
    assert.strictEqual((await mongo.getRebootCalm(SID)).busy, 1);
    assert.strictEqual(await mongo.getRebootCalm('cccc0003'), null);
    assert.deepStrictEqual(names, ['reboot_calm', 'reboot_calm']);
});

test('scheduler: a cancel in the wait leaves the server running', async (t) => {
    const steps = harness(t, { ...ON, pollMs: 5 }, { players: 1, busy: 1 });
    rs.secondSaves.set(SID, { startedAt: Date.now(), seconds: 15, sent: true });
    const running = reboot({});
    setTimeout(() => assert.strictEqual(rs.cancelServerReboot(SID), true), 50);
    assert.deepStrictEqual(await running, { success: false, reason: 'cancelled' });
    assert.ok(!steps.includes('stop'));
    assert.strictEqual(steps.filter(s => s === 'tell').length, 2, 'the wait message and the cancel message');
    assert.strictEqual(rs.secondSaves.size, 0, 'the second save of the countdown is forgotten');
});

test('scheduler: the countdown doc tells Bifrost until when to watch, only when the wait applies', async (t) => {
    const docs = [];
    t.mock.method(mongo, 'insertRebootEvent', async (doc) => { docs.push(doc); return 'id'; });
    rs.runtimeConfig = {};
    rs.recordRebootEvent(S, {}, 900);
    rs.rebootEventState.clear();
    rs.runtimeConfig = { calmMoment: ON };
    rs.recordRebootEvent(S, { scheduled: true }, 900);
    rs.rebootEventState.clear();
    rs.recordRebootEvent(S, {}, 900);
    assert.deepStrictEqual(docs.map(d => 'calmUntil' in d), [false, false, true]);
    assert.strictEqual(docs[2].calmUntil - docs[2].fireAt, 5 * 60000);
});
