/*
 * Unit tests for the time a server gets for its stop before a kill: updates and restores have their
 * own (updateManager, updateStopGraceSeconds), a reboot keeps stopGraceSeconds. All stops run for
 * real against one fake panel with a fake clock.
 * Run: npm test   (node --test test/)
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const config = require('../config/config.json');
const pterodactyl = require('../modules/pterodactyl');
const functions = require('../modules/functions');
const sessionLogger = require('../modules/sessionLogger');
const playerSync = require('../modules/playerSync');
const unpacker = require('../modules/unpacker');
const rs = require('../schedulers/rebootScheduler');
const updateManager = require('../managers/updateManager');
const { freezeAndShutdown } = updateManager._internals;

const SID = 'aaaa0001';

let clock;
let savedConfig;
let savedScheduler;
let panel;

/** The playerAlerts of config.json, which the running reboot scheduler has too. */
function alerts(playerAlerts) {
    config.scheduler = { rebootScheduler: { playerAlerts } };
    rs.runtimeConfig = config.scheduler.rebootScheduler;
}

/** cpu: load while it stops. offlineAfter: seconds from the stop until the server is down by itself. */
const fakePanel = ({ cpu = 5, offlineAfter = Infinity } = {}) => ({ cpu, offlineAfter, stopAt: null, killAt: null });

beforeEach((t) => {
    clock = 1e12;
    savedConfig = rs.runtimeConfig;
    savedScheduler = config.scheduler;
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(functions, 'sleep', async (ms) => { await new Promise(r => setImmediate(r)); clock += ms; });
    for (const level of ['info', 'warn', 'error']) t.mock.method(sessionLogger, level, () => {});
    t.mock.method(pterodactyl, 'sendCommand', async () => ({ success: true }));
    t.mock.method(pterodactyl, 'readFileOnce', async () => null);
    t.mock.method(pterodactyl, 'sendPowerAction', async (id, action) => { panel[`${action}At`] = clock; });
    t.mock.method(pterodactyl, 'getStatus', async () => {
        const down = panel.killAt !== null || (panel.stopAt !== null && clock >= panel.stopAt + panel.offlineAfter * 1000);
        return { attributes: { current_state: down ? 'offline' : 'stopping', resources: { cpu_absolute: down ? 0 : panel.cpu } } };
    });
});

afterEach((t) => {
    t.mock.restoreAll();
    rs.runtimeConfig = savedConfig;
    config.scheduler = savedScheduler;
    rs.preStopSaves.clear();
    rs.secondSaves.clear();
});

/** Seconds from the stop to the kill, or null when the server went down by itself. */
const killedAfter = () => (panel.killAt === null ? null : (panel.killAt - panel.stopAt) / 1000);

/** One stop of a reboot or a stop-only job. */
async function byReboot(server, serverVersion) {
    panel = fakePanel(server);
    await rs.ensureServerStopped({ serverId: SID, name: 'One', serverVersion });
    return killedAfter();
}

/** Runs work (an update or restore) on the fake timers until it ends. */
async function onTimers(t, work) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        let done = false;
        const ended = work().finally(() => { done = true; });
        for (let second = 0; ; second++) {
            await new Promise(r => setImmediate(r));
            if (done) break;
            assert.ok(second < 3600, 'the stop still waits after an hour');
            clock += 1000;
            t.mock.timers.tick(1000);
        }
        return await ended;
    } finally {
        t.mock.timers.reset();
    }
}

/** The stop every update command uses. */
async function byUpdate(t, server, serverVersion, serverId = SID) {
    panel = fakePanel(server);
    await onTimers(t, () => freezeAndShutdown({ tag: 'one', serverVersion }, [serverId], { reason: 'x' }, async () => {}, pterodactyl, { freezeGroup: async () => ({}) }));
    return killedAfter();
}

/** The whole restore(). Its backup is gone after the stop, so it ends there. */
async function byRestore(t, server, serverVersion) {
    panel = fakePanel(server);
    const exists = fs.existsSync;
    const mocks = [
        t.mock.method(fs, 'existsSync', (path) => (String(path).startsWith('./vault/updgrace/') ? panel.stopAt === null : exists(path))),
        t.mock.method(unpacker, 'verify', async () => true),
        t.mock.method(playerSync, 'freezeGroup', async () => ({})),
        t.mock.method(playerSync, 'reseedAndRelease', async () => {}),
    ];
    const pack = { tag: 'updgrace', name: 'One', modpackVersion: '2', serverId: SID, serverVersion };
    await onTimers(t, () => updateManager.restore(pack, 'updgrace_1_2026.tar.gz', { edit: async () => {} }));
    assert.strictEqual(playerSync.reseedAndRelease.mock.callCount(), 1);
    mocks.forEach(m => m.mock.restore());
    return killedAfter();
}

const HANGS = { cpu: 5 };
const LIVE = { stopGraceSeconds: 300 };
const near = (value, want) => assert.ok(Math.abs(value - want) <= 5, `${value} s, want ${want} s`);

test('update and restore: a hanging server is killed after 90 s, 105 s with the second save', async (t) => {
    alerts(LIVE);
    for (const [version, want] of [['1.12.2', 90], ['1.21.1', 105]]) {
        assert.strictEqual(await byUpdate(t, HANGS, version), want, `update ${version}`);
        assert.strictEqual(await byRestore(t, HANGS, version), want, `restore ${version}`);
    }
});

test('update: a server that waits idle for 80 s in its stop is not killed', async (t) => {
    alerts(LIVE);
    assert.strictEqual(await byUpdate(t, { cpu: 0, offlineAfter: 80 }, '1.12.2'), null);
});

test('reboot: keeps stopGraceSeconds, whatever the keys of the update say', async () => {
    alerts({ ...LIVE, updateStopGraceSeconds: 40, updateStopGraceSecondsByServer: { [SID]: 50 } });
    near(await byReboot(HANGS, '1.12.2'), 300);
    near(await byReboot(HANGS, '1.21.1'), 315);
});

test('update: one value for all servers, and one server with its own', async (t) => {
    alerts({ ...LIVE, updateStopGraceSecondsByServer: { [SID]: 300 } });
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 300);
    assert.strictEqual(await byRestore(t, HANGS, '1.21.1'), 315);
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2', 'bbbb0002'), 90, 'the other servers');

    alerts({ ...LIVE, updateStopGraceSeconds: 60, updateStopGraceSecondsByServer: { [SID]: 300 } });
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 300);
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2', 'bbbb0002'), 60);
});

test('update: two instances in one run each get their own value', async (t) => {
    alerts({ ...LIVE, updateStopGraceSecondsByServer: { bbbb0002: 300 } });
    const waits = {};
    let stopAt;
    pterodactyl.sendPowerAction.mock.mockImplementation(async (id, action) => {
        panel[`${action}At`] = clock;
        if (action === 'stop') { stopAt = clock; panel.killAt = null; } else waits[id] = (clock - stopAt) / 1000;
    });
    panel = fakePanel(HANGS);
    await onTimers(t, () => freezeAndShutdown({ tag: 'one', serverVersion: '1.12.2' }, [SID, 'bbbb0002'], { reason: 'x' }, async () => {}, pterodactyl, { freezeGroup: async () => ({}) }));
    assert.deepStrictEqual(waits, { [SID]: 90, bbbb0002: 300 });
});

test('update: 90 s without the keys, and for a value that is no positive number', async (t) => {
    for (const scheduler of [undefined, {}, { rebootScheduler: {} }, { rebootScheduler: { playerAlerts: {} } }]) {
        config.scheduler = scheduler;
        assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 90, JSON.stringify(scheduler));
    }
    for (const bad of [null, 0, -5, '300', true, {}]) {
        alerts({ updateStopGraceSeconds: bad, updateStopGraceSecondsByServer: { [SID]: bad } });
        assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 90, JSON.stringify(bad));
    }
    alerts({ updateStopGraceSeconds: 60, updateStopGraceSecondsByServer: { [SID]: '300' } });
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 60, 'a bad own value falls back to the one for all');
    alerts({ updateStopGraceSecondsByServer: null });
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 90);
});

test('update: a process that never started the reboot scheduler reads the same values', async (t) => {
    alerts({ ...LIVE, updateStopGraceSecondsByServer: { [SID]: 240 } });
    rs.runtimeConfig = null;
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2'), 240);
    assert.strictEqual(await byUpdate(t, HANGS, '1.12.2', 'bbbb0002'), 90);
});
