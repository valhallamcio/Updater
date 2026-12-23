/*
 * Unit tests for the stop of an update or restore (updateManager.freezeAndShutdown): a server gets
 * the same time before a kill as in a reboot. Both stops run for real against one fake panel with a
 * fake clock.
 * Run: npm test   (node --test test/)
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const pterodactyl = require('../modules/pterodactyl');
const functions = require('../modules/functions');
const sessionLogger = require('../modules/sessionLogger');
const rs = require('../schedulers/rebootScheduler');
const { freezeAndShutdown } = require('../managers/updateManager')._internals;

const SID = 'aaaa0001';

let clock;
let savedConfig;
let panel;

/** cpu: load while it stops. offlineAfter: seconds from the stop until the server is down by itself. */
const fakePanel = ({ cpu = 5, offlineAfter = Infinity } = {}) => ({ cpu, offlineAfter, stopAt: null, killAt: null });

beforeEach((t) => {
    clock = 1e12;
    savedConfig = rs.runtimeConfig;
    rs.runtimeConfig = {};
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
    rs.preStopSaves.clear();
    rs.secondSaves.clear();
});

/** Seconds from the stop to the kill, or null when the server went down by itself. */
const killedAfter = () => (panel.killAt === null ? null : (panel.killAt - panel.stopAt) / 1000);

async function byReboot(server, serverVersion) {
    panel = fakePanel(server);
    await rs.ensureServerStopped({ serverId: SID, name: 'One', serverVersion });
    return killedAfter();
}

async function byUpdate(t, server, serverVersion) {
    panel = fakePanel(server);
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        let done = false;
        const ended = freezeAndShutdown({ tag: 'one', serverVersion }, [SID], { reason: 'x' }, async () => {}, pterodactyl, { freezeGroup: async () => ({}) })
            .finally(() => { done = true; });
        for (let second = 0; ; second++) {
            await new Promise(r => setImmediate(r));
            if (done) break;
            assert.ok(second < 3600, 'the stop still waits after an hour');
            clock += 1000;
            t.mock.timers.tick(1000);
        }
        await ended;
        return killedAfter();
    } finally {
        t.mock.timers.reset();
    }
}

test('update: a server that waits idle for 100 s in its stop is not killed', async (t) => {
    for (const version of ['1.12.2', '1.21.1']) assert.strictEqual(await byUpdate(t, { cpu: 0, offlineAfter: 100 }, version), null, version);
});

test('update: an idle server that hangs is killed as late as in a reboot', async (t) => {
    // 1.21.1 gets the second save and with it 15 s more
    for (const [version, want] of [['1.12.2', 120], ['1.21.1', 135]]) {
        assert.strictEqual(await byUpdate(t, { cpu: 5 }, version), want, version);
        const reboot = await byReboot({ cpu: 5 }, version);
        assert.ok(Math.abs(reboot - want) <= 5, `${version}: reboot ${reboot} s`);
    }
});

test('update: what counts as idle, and when a busy server is killed, is as in a reboot', async (t) => {
    // 19 % is idle, 21 % is busy and gets 120 s more, seen every 3 s here and every 5 s there
    for (const [cpu, want] of [[19, 120], [21, 240], [300, 240]]) {
        const update = await byUpdate(t, { cpu }, '1.12.2');
        const reboot = await byReboot({ cpu }, '1.12.2');
        assert.ok(Math.abs(update - want) <= 5 && Math.abs(reboot - want) <= 5, `${cpu} %: update ${update} s, reboot ${reboot} s`);
    }
});

test('shutdown: without the options the limits stay 10 % and 600 s', async (t) => {
    const shutdown = pterodactyl.shutdown;
    t.mock.method(pterodactyl, 'shutdown', (sid) => shutdown.call(pterodactyl, sid));
    assert.strictEqual(await byUpdate(t, { cpu: 9 }), 30);
    const busy = await byUpdate(t, { cpu: 11 });
    assert.ok(Math.abs(busy - 630) <= 5, `${busy} s`);
});

test('update: the grace follows the config of the reboot scheduler', async (t) => {
    rs.runtimeConfig = { playerAlerts: { stopGraceSeconds: 60 } };
    assert.strictEqual(await byUpdate(t, { cpu: 5 }, '1.12.2'), 60);
});
