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

test('scheduler: a cancel in the wait leaves the server running', async (t) => {
    const steps = harness(t, { ...ON, pollMs: 5 }, { players: 1, busy: 1 });
    const running = reboot({});
    setTimeout(() => assert.strictEqual(rs.cancelServerReboot(SID), true), 50);
    assert.deepStrictEqual(await running, { success: false, reason: 'cancelled' });
    assert.ok(!steps.includes('stop'));
    assert.strictEqual(steps.filter(s => s === 'tell').length, 2, 'the wait message and the cancel message');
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
