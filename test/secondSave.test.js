/*
 * Unit tests for the second save before a planned stop: modules/secondSave (who gets it), its place
 * in the countdown and the flush wait of rebootScheduler, and pterodactyl.shutdown (pack updates).
 * The game server is a fake with a fake clock: it runs console commands one after the other, and a
 * save holds up everything behind it, the stop included.
 * Run: npm test   (node --test test/)
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const secondSave = require('../modules/secondSave');
const rebootAlerts = require('../modules/rebootAlerts');
const managementClient = require('../modules/managementClient');
const pterodactyl = require('../modules/pterodactyl');
const functions = require('../modules/functions');
const sessionLogger = require('../modules/sessionLogger');
const rs = require('../schedulers/rebootScheduler');
const { freezeAndShutdown } = require('../managers/updateManager')._internals;

const SID = 'aaaa0001';
const MODERN = { serverId: SID, name: 'One', tag: 'one', serverVersion: '1.21.1' };

let savedConfig;
let clock;
let game;

/**
 * The fake server. saves: seconds each save-all takes, in order (0.5 when not given). stopSeconds:
 * what the stop needs. send: called with (command, how often it was sent) before each console
 * command, for a panel that is slow, fails or hangs.
 */
function fakeGame({ saves = [], stopSeconds = 40, send = () => {} } = {}) {
    const g = { ran: [], power: [], freeAt: 0, offlineAt: Infinity, bar: null, savedBars: [], send, counts: {} };
    g.run = (cmd) => {
        const from = Math.max(clock, g.freeAt);
        g.ran.push({ cmd, sentAt: clock, from });
        if (cmd === 'save-all') {
            const took = saves[g.savedBars.length];
            g.freeAt = from + (took === undefined ? 0.5 : took) * 1000;
            g.savedBars.push(g.bar && g.bar.visible ? 'visible' : 'none');
        }
        if (cmd.startsWith(`bossbar add ${rebootAlerts.BOSSBAR_ID}`)) g.bar = { visible: true };
        if (cmd === `bossbar remove ${rebootAlerts.BOSSBAR_ID}`) g.bar = null;
        const visible = /^bossbar set minecraft:reboot visible (true|false)$/.exec(cmd);
        if (visible && g.bar) g.bar.visible = visible[1] === 'true';
    };
    g.stop = () => { g.offlineAt = Math.max(clock, g.freeAt) + stopSeconds * 1000; };
    return g;
}

beforeEach((t) => {
    savedConfig = rs.runtimeConfig;
    clock = 1e12;
    game = fakeGame();
    t.mock.method(Date, 'now', () => clock);
    // Yield first, so what the countdown does not await is sent before the clock moves on
    t.mock.method(functions, 'sleep', async (ms) => { await new Promise(r => setImmediate(r)); clock += ms; });
    t.mock.method(sessionLogger, 'info', () => {});
    t.mock.method(sessionLogger, 'warn', () => {});
    t.mock.method(sessionLogger, 'error', () => {});
    t.mock.method(pterodactyl, 'sendCommand', async (id, cmd) => {
        game.counts[cmd] = (game.counts[cmd] || 0) + 1;
        await game.send(cmd, game.counts[cmd]);
        game.run(cmd);
        return { success: true };
    });
    t.mock.method(pterodactyl, 'sendPowerAction', async (id, action) => {
        game.power.push({ action, at: clock });
        if (action === 'stop') game.stop(); else game.offlineAt = clock;
    });
    // An idle CPU all the time: a grace that runs out is a kill
    t.mock.method(pterodactyl, 'getStatus', async () => ({
        attributes: { current_state: clock >= game.offlineAt ? 'offline' : 'running', resources: { cpu_absolute: 2 } },
    }));
});

afterEach((t) => {
    t.mock.restoreAll();
    rs.runtimeConfig = savedConfig;
    rs.preStopSaves.clear();
    rs.secondSaves.clear();
    rs.warmPlans.clear();
    rs.state.cancelRequested.clear();
});

/** One countdown and stop. Times are in seconds, 0 = the end of the countdown. */
async function reboot(server = MODERN, { minutes = 2, alerts = {} } = {}) {
    rs.runtimeConfig = { rebootEvents: false, playerAlerts: { preStopSaveWaitSeconds: 90, ...alerts } };
    const end = clock + minutes * 60000;
    const at = (ms) => (ms - end) / 1000;
    const goOn = await rs.executeRebootWarningsEnhanced(server, { warnWindowMinutes: minutes });
    if (goOn) await rs.ensureServerStopped(server);
    return {
        goOn,
        commands: game.ran.map(r => r.cmd),
        saves: game.ran.filter(r => r.cmd === 'save-all').map(r => at(r.sentAt)),
        power: game.power.map(p => p.action),
        stopAt: game.power.length ? at(game.power[0].at) : null,
    };
}

const near = (value, want, slack, what) => assert.ok(Math.abs(value - want) <= slack, `${what}: ${value} s, want ${want} s`);

// --- who gets it ---

test('seconds: 1.13 and newer by default, not 1.12.2, 1.7.10 or an unknown version', () => {
    for (const v of ['1.20.1', '1.21.1', '1.16.5', '1.13', '26.1.2']) assert.strictEqual(secondSave.seconds(SID, v, {}), 15, v);
    for (const v of ['1.7.10', '1.12.2', '1.12', '1.8.9', '', undefined, null, 'x']) assert.strictEqual(secondSave.seconds(SID, v, {}), 0, String(v));
});

test('seconds: the switch; a value that is no positive number is off', () => {
    const of = (secondSaveSeconds) => secondSave.seconds(SID, '1.21.1', { secondSaveSeconds });
    assert.deepStrictEqual([undefined, null, 20, 500].map(of), [15, 15, 20, 60]);
    for (const v of [0, false, -5, NaN, '15', '0', {}]) assert.strictEqual(of(v), 0, String(v));
});

test('seconds: not for a server with a management entry, also when the entry is unusable', (t) => {
    const entry = t.mock.method(managementClient, 'entryFor', () => ({ url: 'ws://x' }));
    assert.strictEqual(secondSave.seconds(SID, '26.1.2', {}), 0);
    entry.mock.mockImplementation(() => { throw new Error('secret is empty'); });
    assert.strictEqual(secondSave.seconds(SID, '26.1.2', {}), 0);
});

// --- the countdown ---

test('countdown: save-all 90 s and 15 s before the end, the stop at the end', async () => {
    for (const serverVersion of ['1.21.1', '1.20.1', '26.1.2']) {
        game = fakeGame();
        const r = await reboot({ ...MODERN, serverVersion });
        assert.strictEqual(r.saves.length, 2, serverVersion);
        near(r.saves[0], -90, 1, 'first save');
        near(r.saves[1], -15, 1, 'second save');
        near(r.stopAt, 0.5, 1.5, 'the flush wait counts from the first save');
        assert.ok(!r.commands.some(c => c.includes('flush')));
        assert.deepStrictEqual(r.power, ['stop']);
    }
});

test('countdown: 1.12.2, 1.7.10, an unknown version and the switch at 0 keep the one save', async () => {
    const cases = [['1.12.2', {}], ['1.7.10', {}], [undefined, {}], ['1.21.1', { secondSaveSeconds: 0 }]];
    for (const [serverVersion, alerts] of cases) {
        game = fakeGame();
        const r = await reboot({ ...MODERN, serverVersion }, { alerts });
        assert.strictEqual(r.saves.length, 1, `${serverVersion}`);
        assert.ok(!r.commands.some(c => c.endsWith('visible false')));
        near(r.stopAt, 0.5, 1.5, 'stop');
    }
});

test('countdown: the switch is read at each reboot, and its value is the lead', async () => {
    near((await reboot(MODERN, { alerts: { secondSaveSeconds: 30 } })).saves[1], -30, 1, 'second save');
    game = fakeGame();
    assert.strictEqual((await reboot(MODERN, { alerts: { secondSaveSeconds: 0 } })).saves.length, 1);
    game = fakeGame();
    assert.strictEqual((await reboot(MODERN, { alerts: { preStopSaveWaitSeconds: 0 } })).saves.length, 0, 'no first save, no second');
});

test('countdown: a server with a management entry or a warm reboot plan gets no second save', async (t) => {
    t.mock.method(managementClient, 'entryFor', () => ({ url: 'ws://x' }));
    t.mock.method(managementClient, 'saveWorld', async () => {});
    assert.strictEqual((await reboot()).saves.length, 0, 'saved over the protocol, once');
    assert.strictEqual(managementClient.saveWorld.mock.callCount(), 1);
    managementClient.entryFor.mock.restore();

    game = fakeGame();
    rs.warmPlans.set(SID, { savedAt: new Set([30, 5]), prepareTried: true });
    assert.strictEqual((await reboot()).saves.length, 1);
});

test('countdown: a save of 29 s moves neither the countdown nor the stop, and costs the stop no grace', async () => {
    game = fakeGame({ saves: [0.5, 29], stopSeconds: 115 });
    const start = clock;
    const r = await reboot();
    const numbers = game.ran.filter(c => /^title @a title .*"text":"\d+"/.test(c.cmd))
        .map(c => [Number(/"text":"(\d+)"/.exec(c.cmd)[1]), (start + 120e3 - c.sentAt) / 1000]);
    assert.deepStrictEqual(numbers.map(n => n[0]).slice(-6), [10, 5, 4, 3, 2, 1]);
    for (const [number, left] of numbers.slice(-6)) near(left, number, 0.6, `the ${number}`);
    near(r.stopAt, 0.5, 1.5, 'stop');
    // The server reads the stop 14 s late and needs 115 s for it. A grace of 120 s would kill it.
    assert.deepStrictEqual(r.power, ['stop']);
});

test('countdown: a second save that never answers or fails holds up nothing', { timeout: 10000 }, async () => {
    const hang = () => new Promise(() => {});
    const fail = async () => { throw new Error('Command failed with status 500'); };
    for (const answer of [hang, fail]) {
        game = fakeGame({ send: (cmd, n) => (cmd === 'save-all' && n === 2 ? answer() : undefined) });
        const r = await reboot();
        assert.strictEqual(r.goOn, true);
        near(r.stopAt, 0.5, 1.5, 'stop');
        assert.strictEqual(r.commands.at(-1), 'bossbar remove minecraft:reboot');
        assert.strictEqual(rs.secondSaves.size, 0);
    }
});

test('countdown: the bossbar is hidden in what the second save stores, and back right after it', async () => {
    const r = await reboot();
    assert.deepStrictEqual(game.savedBars, ['none', 'none']);
    const bar = r.commands.filter(c => c === 'save-all' || /^bossbar (add|remove)|visible/.test(c)).map(c => c.replace(/ \{.*/, ''));
    assert.deepStrictEqual(bar, [
        'save-all',
        'bossbar add minecraft:reboot',
        'bossbar set minecraft:reboot visible true',
        'bossbar set minecraft:reboot visible false',
        'save-all',
        'bossbar set minecraft:reboot visible true',
        'bossbar remove minecraft:reboot',
    ]);
    // Also with the longest lead, where the bar goes up in the same second
    game = fakeGame();
    await reboot(MODERN, { alerts: { secondSaveSeconds: 60 } });
    assert.deepStrictEqual(game.savedBars, ['none', 'none']);
});

test('countdown: a cancel after the second save leaves the server up and forgets the save', async () => {
    game = fakeGame({ send: (cmd) => { if (/value 8$/.test(cmd)) rs.state.cancelRequested.add(SID); } });
    const r = await reboot();
    assert.deepStrictEqual([r.goOn, r.saves.length, r.power.length], [false, 2, 0]);
    assert.strictEqual(rs.secondSaves.size, 0);
});

// --- no countdown, or one that does not fit ---

test('a window shorter than the flush wait: the second save runs 15 s before the stop, the wait stays 90 s', async () => {
    for (const minutes of [0, 1]) {
        game = fakeGame();
        const r = await reboot(MODERN, { minutes });
        assert.strictEqual(r.saves.length, 2, `${minutes} min`);
        near(r.stopAt - r.saves[0], 90, 1, 'first save to stop');
        near(r.stopAt - r.saves[1], 15, 1, 'second save to stop');
    }
});

test('an entry left over from an earlier reboot does not cost this one its second save', async () => {
    for (const minutes of [0, 2]) {
        game = fakeGame();
        rs.secondSaves.set(SID, { startedAt: clock - 3600e3, seconds: 15, sent: true });
        assert.strictEqual((await reboot(MODERN, { minutes })).saves.length, 2, `${minutes} min`);
    }
});

test('a panel that blocks the last seconds: the late second save still gets 10 s before the stop', async () => {
    for (const [blocked, want] of [[17, 7], [25, 15]]) {
        // The command of second 20 answers after `blocked` s: the save starts 3 s before the end, or 5 s after it
        game = fakeGame({ send: (cmd) => { if (/value 20$/.test(cmd)) clock += blocked * 1000; } });
        const r = await reboot();
        assert.strictEqual(r.saves.length, 2);
        near(r.stopAt - r.saves[1], 10, 0.5, 'second save to stop');
        near(r.stopAt, want, 1, 'stop');
    }
});

// --- pterodactyl.shutdown (pack updates) ---

/**
 * shutdown() with its own defaults (90 s wait, 30 s grace, a look every 3 s) on the fake clock.
 * Times are in seconds from its start.
 */
async function shutdown(t, opts) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
        const from = clock;
        let done = false;
        const ended = pterodactyl.shutdown(SID, undefined, undefined, undefined, opts).finally(() => { done = true; });
        for (let second = 0; ; second++) {
            await new Promise(r => setImmediate(r));
            if (done) break;
            assert.ok(second < 600, 'shutdown still waits after 10 min');
            clock += 1000;
            t.mock.timers.tick(1000);
        }
        await ended;
        return {
            saves: game.ran.filter(r => r.cmd === 'save-all').map(r => (r.sentAt - from) / 1000),
            power: game.power.map(p => [p.action, (p.at - from) / 1000]),
        };
    } finally {
        t.mock.timers.reset();
    }
}

test('shutdown: the second save-all runs inside the same wait, and the kill grace is that much longer', async (t) => {
    game = fakeGame({ stopSeconds: Infinity });
    assert.deepStrictEqual(await shutdown(t, { secondSaveSeconds: 15 }), { saves: [0, 75], power: [['stop', 90], ['kill', 135]] });
    assert.ok(sessionLogger.info.mock.calls.some(c => /Second save-all issued/.test(c.arguments[1])));
});

test('shutdown: a save of 29 s does not cost the stop its grace', async (t) => {
    game = fakeGame({ saves: [0.5, 29], stopSeconds: 28 });
    assert.deepStrictEqual((await shutdown(t, { secondSaveSeconds: 15 })).power, [['stop', 90]]);
});

test('shutdown: one save-all without the option, with 0 and with a lead that does not fit the wait', async (t) => {
    for (const opts of [undefined, {}, { secondSaveSeconds: 0 }, { secondSaveSeconds: 90 }]) {
        game = fakeGame({ stopSeconds: Infinity });
        assert.deepStrictEqual(await shutdown(t, opts), { saves: [0], power: [['stop', 90], ['kill', 120]] });
    }
});

test('shutdown: a second save-all that hangs or fails does not hold the stop', async (t) => {
    for (const answer of [() => new Promise(() => {}), async () => { throw new Error('status 500'); }]) {
        game = fakeGame({ stopSeconds: Infinity, send: (cmd, n) => (n === 2 ? answer() : undefined) });
        assert.deepStrictEqual((await shutdown(t, { secondSaveSeconds: 15 })).power, [['stop', 90], ['kill', 135]]);
        assert.strictEqual(game.counts['save-all'], 2);
    }
});

test('pack update: the version and the config of the reboot scheduler decide', async () => {
    const asked = async (serverVersion) => {
        let seconds;
        const client = { shutdown: async (sid, a, b, c, opts) => { seconds = opts.secondSaveSeconds; }, readFileOnce: async () => null };
        await freezeAndShutdown({ tag: 'one', serverVersion }, [SID], { reason: 'x' }, async () => {}, client, { freezeGroup: async () => ({}) });
        return seconds;
    };
    const config = require('../config/config.json');
    const saved = config.scheduler;
    try {
        config.scheduler = { rebootScheduler: { playerAlerts: {} } };
        assert.deepStrictEqual([await asked('1.21.1'), await asked('1.20.1'), await asked('1.12.2'), await asked('1.7.10'), await asked()], [15, 15, 0, 0, 0]);
        config.scheduler.rebootScheduler.playerAlerts.secondSaveSeconds = 0;
        assert.strictEqual(await asked('1.21.1'), 0);
    } finally {
        config.scheduler = saved;
    }
});
