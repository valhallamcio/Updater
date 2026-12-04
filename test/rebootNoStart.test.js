/*
 * Unit tests for stop-only scheduled reboots: the scheduled_reboot job option noStart.
 * Run: npm test   (node --test test/)
 *
 * A node OS upgrade needs every game server of the node stopped, and stopped it must stay: at host
 * shutdown Docker kills a container 10 s after its stop signal. A noStart job runs the same lock,
 * countdown, reboot_events doc, save-all and panel stop as a scheduled reboot. Then it ends with
 * the server offline: no warm reboot, no start, no boot watch.
 *
 * Time runs on a fake clock: functions.sleep advances it and Date.now reads it. The panel and Mongo
 * are fakes: no call reaches a real panel or database.
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const rs = require('../schedulers/rebootScheduler');
const srs = require('../schedulers/scheduledRebootScheduler');
const mongo = require('../modules/mongo');
const pterodactyl = require('../modules/pterodactyl');
const supervisorState = require('../modules/supervisorState');
const functions = require('../modules/functions');
const sessionLogger = require('../modules/sessionLogger');

const SERVER = { serverId: 'abc12345', name: 'X', tag: 'x', serverVersion: '1.21.1' };
const T0 = Date.parse('2026-12-05T04:15:00Z');
const HOUR = 3600 * 1000;
const STOP_ONLY = { scheduled: true, warnWindowMinutes: 5, noStart: true };
const STOPPED = { success: true, stopped: true, started: false, reason: 'stopped, not started' };

const orig = {
    getStatus: pterodactyl.getStatus,
    sendPowerAction: pterodactyl.sendPowerAction,
    sendCommand: pterodactyl.sendCommand,
    readFileOnce: pterodactyl.readFileOnce,
    insertRebootEvent: mongo.insertRebootEvent,
    completeRebootEvent: mongo.completeRebootEvent,
    sleep: functions.sleep,
    now: Date.now,
    info: sessionLogger.info,
    warn: sessionLogger.warn,
    error: sessionLogger.error,
    runtimeConfig: rs.runtimeConfig,
    todayStats: rs.state.todayStats,
    startServerWithMonitoring: rs.startServerWithMonitoring,
    warmRebootPlan: rs.warmRebootPlan,
    executeRebootWarningsEnhanced: rs.executeRebootWarningsEnhanced,
    ensureServerStopped: rs.ensureServerStopped,
};

let clock;
let commands; // { cmd, at } per console command
let actions;  // { action, at } per power action
let wings;    // Wings power state
let uptimeMs; // Wings uptime while running
let started;  // startServerWithMonitoring calls

beforeEach(() => {
    clock = T0;
    commands = [];
    actions = [];
    wings = 'running';
    uptimeMs = () => 12 * HOUR + (clock - T0);
    started = 0;
    Date.now = () => clock;
    functions.sleep = async (ms) => { clock += ms; };
    pterodactyl.sendCommand = async (id, cmd) => { commands.push({ cmd, at: clock }); return { success: true }; };
    // No standby supervisor: state.json reads find no file.
    pterodactyl.readFileOnce = async () => null;
    pterodactyl.getStatus = async () => ({
        attributes: { current_state: wings, resources: { uptime: wings === 'running' ? uptimeMs() : 0, cpu_absolute: 0 } },
    });
    pterodactyl.sendPowerAction = async (id, action) => {
        actions.push({ action, at: clock });
        if (action === 'stop' || action === 'kill') wings = 'offline';
    };
    rs.startServerWithMonitoring = async () => { started++; wings = 'running'; return true; };
    sessionLogger.info = () => {};
    sessionLogger.warn = () => {};
    sessionLogger.error = () => {};
    rs.runtimeConfig = { rebootEvents: false, minimumUptimeHours: 6, rebootRetryLimit: 1, playerAlerts: { preStopSaveWaitSeconds: 90 } };
    rs.state.todayStats = { totalServers: 1 };
    rs.state.activeReboots.clear();
    rs.state.completedServers.clear();
    rs.state.failedServers.clear();
    rs.state.cancelRequested.clear();
    rs.preStopSaves.clear();
    rs.rebootEventState.clear();
    rs.warmPlans.clear();
    rs.stopOnlyHolds.clear();
    supervisorState.forget();
});

afterEach(() => {
    Object.assign(pterodactyl, {
        getStatus: orig.getStatus,
        sendPowerAction: orig.sendPowerAction,
        sendCommand: orig.sendCommand,
        readFileOnce: orig.readFileOnce,
    });
    Object.assign(mongo, { insertRebootEvent: orig.insertRebootEvent, completeRebootEvent: orig.completeRebootEvent });
    functions.sleep = orig.sleep;
    Date.now = orig.now;
    Object.assign(sessionLogger, { info: orig.info, warn: orig.warn, error: orig.error });
    Object.assign(rs, {
        runtimeConfig: orig.runtimeConfig,
        startServerWithMonitoring: orig.startServerWithMonitoring,
        warmRebootPlan: orig.warmRebootPlan,
        executeRebootWarningsEnhanced: orig.executeRebootWarningsEnhanced,
        ensureServerStopped: orig.ensureServerStopped,
    });
    rs.state.todayStats = orig.todayStats;
    rs.state.activeReboots.clear();
    rs.state.completedServers.clear();
    rs.state.failedServers.clear();
    rs.state.cancelRequested.clear();
    rs.rebootEventState.clear();
    rs.stopOnlyHolds.clear();
    supervisorState.forget();
});

const at = (cmd) => (commands.find(c => c.cmd === cmd) || {}).at;
const powers = () => actions.map(a => a.action);

// --- executeFullServerReboot ---

test('noStart: countdown, save-all and panel stop run, then the server stays offline', async () => {
    const result = await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);

    assert.deepStrictEqual(result, STOPPED);
    assert.deepStrictEqual(powers(), ['stop'], 'one panel stop, no start');
    assert.strictEqual(started, 0, 'no start and no boot watch');
    assert.strictEqual(wings, 'offline');
    const end = T0 + 5 * 60000;
    assert.ok(commands.some(c => c.cmd.includes('restarts in 5 minutes') && c.at < T0 + 5000), 'players got the countdown');
    assert.ok(at('save-all') < end, 'the save runs inside the countdown');
    assert.ok(actions[0].at >= end && actions[0].at < end + 10000, 'the stop goes out at the end of the countdown');
    assert.strictEqual(rs.state.activeReboots.has(SERVER.serverId), false, 'the lock is released');
    assert.strictEqual(rs.state.completedServers.has(SERVER.serverId), true);
});

test('without noStart the same scheduled reboot starts the server again, as before', async () => {
    const result = await rs.executeFullServerReboot(SERVER, 'node', { scheduled: true, warnWindowMinutes: 5 });

    assert.deepStrictEqual(result, { success: true });
    assert.deepStrictEqual(powers(), ['stop']);
    assert.strictEqual(started, 1);
});

test('noStart never takes the warm path of a supervisor server: the container stops', async () => {
    let planned = 0;
    rs.warmRebootPlan = async () => {
        planned++;
        return { mode: 'always-image', prepared: false, prepareTried: false, triggered: false, savedAt: new Set(), lastSave: null };
    };

    const result = await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);

    assert.deepStrictEqual(result, STOPPED);
    assert.strictEqual(planned, 0, 'no warm reboot plan is read');
    assert.deepStrictEqual(commands.filter(c => c.cmd.startsWith('supervisor')), []);
    assert.deepStrictEqual(powers(), ['stop']);
    assert.strictEqual(started, 0);
});

test('noStart stops a server that someone restarted during the countdown', async () => {
    // Fresh uptime at the stop step: a plain scheduled reboot would leave it running ('restarted').
    uptimeMs = () => 60000;

    const result = await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);

    assert.deepStrictEqual(result, STOPPED);
    assert.deepStrictEqual(powers(), ['stop']);
    assert.strictEqual(wings, 'offline');
});

test('noStart retry: a server that is offline after a failed stop attempt is not started', async () => {
    let warned = 0;
    let stops = 0;
    rs.executeRebootWarningsEnhanced = async () => { warned++; return true; };
    rs.ensureServerStopped = async () => {
        stops++;
        // The stop lands, but the wait for offline throws.
        wings = 'offline';
        throw new Error('Failed to stop server after multiple attempts');
    };
    rs.runtimeConfig = { ...rs.runtimeConfig, rebootRetryLimit: 3 };

    const result = await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);

    assert.deepStrictEqual(result, STOPPED);
    assert.strictEqual(warned, 1, 'no second countdown on the offline server');
    assert.strictEqual(stops, 1);
    assert.strictEqual(started, 0);
});

test('the countdown doc of a noStart job carries noStart; other countdown docs do not', async () => {
    const docs = [];
    mongo.insertRebootEvent = async (doc) => { docs.push(doc); return 'id-' + docs.length; };
    rs.runtimeConfig = { rebootEvents: true };

    rs.recordRebootEvent(SERVER, STOP_ONLY, 300);
    rs.recordRebootEvent({ ...SERVER, serverId: 'def67890' }, { scheduled: true }, 300);

    assert.strictEqual(docs[0].noStart, true);
    assert.strictEqual(docs[0].source, 'scheduled');
    assert.strictEqual('noStart' in docs[1], false);
});

// --- a vote after the stop ---

const VOTE = { scheduled: true, warnWindowMinutes: 5, requestedBy: 'Player vote (3/4)' };

test('a vote restart does not start a server that a stop-only job stopped', async () => {
    await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);
    // A vote that passed in the last seconds of the countdown fires after the lock is gone.
    const result = await rs.executeFullServerReboot(SERVER, 'node', VOTE);

    assert.deepStrictEqual(result, { success: false, reason: 'held: stopped by a stop-only job' });
    assert.deepStrictEqual(powers(), ['stop'], 'no second stop, no start');
    assert.strictEqual(started, 0);
    assert.strictEqual(wings, 'offline');
});

test('once the server runs again, a vote restart goes ahead and the hold is gone', async () => {
    await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);
    wings = 'running'; // node-start brought it back

    const result = await rs.executeFullServerReboot(SERVER, 'node', VOTE);

    assert.deepStrictEqual(result, { success: true });
    assert.strictEqual(started, 1);
    assert.strictEqual(rs.stopOnlyHolds.has(SERVER.serverId), false);
});

test('a staff scheduled reboot is not held: it starts the stopped server, as today', async () => {
    await rs.executeFullServerReboot(SERVER, 'node', STOP_ONLY);

    const result = await rs.executeFullServerReboot(SERVER, 'node', { scheduled: true, warnWindowMinutes: 5, requestedBy: 'alp' });

    assert.deepStrictEqual(result, { success: true });
    assert.strictEqual(started, 1);
});

test('with no stop-only job, a vote restart of an offline server runs as before', async () => {
    wings = 'offline';

    const result = await rs.executeFullServerReboot(SERVER, 'node', VOTE);

    assert.deepStrictEqual(result, { success: true });
    assert.strictEqual(started, 1);
});

// --- scheduledRebootScheduler.runJob ---

const EVOL = [
    { serverId: 'e7575fc9', name: 'Evolution', tag: 'evol', group: 'evol' },
    { serverId: '505d921b', name: 'Evolution #2', tag: 'evol', group: 'evol' },
    { serverId: 'e2f5e517', name: 'Evolution #3', tag: 'evol', group: 'evol' },
];
const ONE = { serverId: 'abc12345', name: 'X', tag: 'x' };

/** Runs one job on fakes. outcome(server, opts) gives each executeFullServerReboot result. */
async function runJob(job, outcome = (s, o) => (o.noStart ? STOPPED : { success: true })) {
    const events = [];
    const opts = [];
    const notes = [];
    const jobUpdates = [];
    let history = null;
    let staggerPlans = 0;
    const fakeRs = {
        executeFullServerReboot: async (server, node, rebootOpts) => {
            events.push('start:' + server.serverId);
            opts.push(rebootOpts);
            await new Promise(resolve => setImmediate(resolve));
            events.push('done:' + server.serverId);
            return outcome(server, rebootOpts);
        },
        planSyncGroupStagger: async (instances) => {
            staggerPlans++;
            return { queue: [instances[0]], followers: new Map([[instances[0].serverId, instances.slice(1)]]) };
        },
        syncStaggerMs: () => 15 * 60000,
        rebootSyncFollowers: async () => [],
        resetSingleServerState: () => {},
    };
    const deps = {
        mongo: {
            deactivateScheduleJob: async () => {},
            getRebootHistory: async () => null,
            updateRebootHistory: async (date, hist) => { history = hist; },
            updateScheduleJob: async (id, fields) => { jobUpdates.push({ id, fields }); },
        },
        yggdrasil: { getServers: async () => [...EVOL, ONE] },
        rebootScheduler: fakeRs,
    };
    const saved = srs.notifyStaff;
    srs.notifyStaff = async (color, title, description) => { notes.push(title + ': ' + description); };
    try {
        await srs.runJob({ _id: 'job-1', warnWindow: 15, requestedBy: 'node-drain', reason: 'node maintenance', ...job }, deps);
    } finally {
        srs.notifyStaff = saved;
    }
    return { events, opts, notes, jobUpdates, history, staggerPlans };
}

test('runJob noStart: the stop-only option reaches the reboot, history and the job doc say stopped, not started', async () => {
    const { opts, notes, jobUpdates, history } = await runJob({ serverTag: 'x', instanceServerId: 'abc12345', noStart: true });

    assert.deepStrictEqual(opts, [{ warnWindowMinutes: 15, scheduled: true, requestedBy: 'node-drain', reason: 'node maintenance', noStart: true }]);
    const entry = history.scheduledReboots[0];
    assert.strictEqual(entry.success, true);
    assert.strictEqual(entry.reason_detail, 'stopped, not started');
    assert.strictEqual(entry.outcome, 'stopped, not started');
    assert.strictEqual(entry.planned, true);
    assert.strictEqual(entry.noStart, true);
    assert.strictEqual(jobUpdates.length, 1);
    assert.strictEqual(jobUpdates[0].id, 'job-1');
    assert.strictEqual(jobUpdates[0].fields.result, 'stopped, not started');
    assert.strictEqual(jobUpdates[0].fields.planned, true);
    assert.deepStrictEqual(jobUpdates[0].fields.results, [
        { serverId: 'abc12345', name: 'X', outcome: 'stopped, not started', detail: 'stopped, not started' },
    ]);
    assert.match(notes[0], /^Scheduled Stop Started: \*\*X\*\* stopping now and staying stopped/);
    assert.match(notes[1], /^Scheduled Stop Complete: \*\*X\*\* stopped, not started \(1\/1\)/);
});

test('runJob noStart on a synced group: every instance stops at once, no stagger', async () => {
    const { events, staggerPlans, opts } = await runJob({ serverTag: 'evol', noStart: true });

    assert.strictEqual(staggerPlans, 0);
    assert.deepStrictEqual(events.slice(0, 3), ['start:e7575fc9', 'start:505d921b', 'start:e2f5e517'], 'all three stop together');
    assert.ok(opts.every(o => o.noStart === true));
});

test('runJob noStart: a failed or cancelled stop is reported, not hidden', async () => {
    const { jobUpdates, history, notes } = await runJob({ serverTag: 'evol', noStart: true }, (s) => (
        s.serverId === 'e7575fc9' ? STOPPED
            : s.serverId === '505d921b' ? { success: false, reason: 'cancelled' }
                : { success: false, reason: 'Failed after 3 attempts' }
    ));

    assert.strictEqual(jobUpdates[0].fields.result, 'not all stopped');
    assert.deepStrictEqual(jobUpdates[0].fields.results.map(r => r.outcome),
        ['stopped, not started', 'cancelled, not stopped', 'stop failed']);
    assert.deepStrictEqual(history.scheduledReboots.map(h => h.outcome),
        ['stopped, not started', 'cancelled, not stopped', 'stop failed']);
    assert.match(notes[1], /^Scheduled Stop Issues: \*\*evol \(3 instances\)\*\*: 1\/3 ok/);
});

test('runJob without noStart: the reboot opts, history, job doc and staff notes stay as before', async () => {
    const { opts, notes, jobUpdates, history, staggerPlans } = await runJob({ serverTag: 'x', instanceServerId: 'abc12345' });

    assert.deepStrictEqual(opts, [{ warnWindowMinutes: 15, scheduled: true, requestedBy: 'node-drain', reason: 'node maintenance' }]);
    assert.deepStrictEqual(Object.keys(history.scheduledReboots[0]),
        ['tag', 'instance', 'requestedBy', 'reason', 'success', 'reason_detail', 'firedAt']);
    assert.deepStrictEqual(jobUpdates, [], 'the job doc is only deactivated');
    assert.strictEqual(staggerPlans, 0, 'one instance: no stagger plan');
    assert.match(notes[0], /^Scheduled Reboot Started: \*\*X\*\* rebooting now \(warning window: 15 min\)/);
    assert.match(notes[1], /^Scheduled Reboot Complete: \*\*X\*\* rebooted successfully \(1\/1\)\./);
});

test('runJob without noStart: a synced group still reboots one instance at a time', async () => {
    const { staggerPlans } = await runJob({ serverTag: 'evol' });
    assert.strictEqual(staggerPlans, 1);
});

// --- the daily run after a drain ---

test('daily run filter: an offline server, an unreadable one and one up under 6 h are skipped', async () => {
    const state = {
        off00001: { current_state: 'offline', resources: { uptime: 0 } },
        unk00002: { current_state: 'unknown', resources: { uptime: 0 } },
        new00003: { current_state: 'running', resources: { uptime: 5 * HOUR } },
        old00004: { current_state: 'running', resources: { uptime: 7 * HOUR } },
    };
    pterodactyl.getStatus = async (id) => ({ attributes: state[id] });
    const servers = Object.keys(state).map(id => ({ serverId: id, name: id, tag: id }));

    const { eligible, skipped } = await rs.filterServersByUptime(servers, 6);

    assert.deepStrictEqual(eligible.map(s => s.serverId), ['old00004']);
    assert.deepStrictEqual(skipped.map(s => [s.server.serverId, s.uptimeHours]),
        [['off00001', 0], ['unk00002', 0], ['new00003', 5]]);
});
