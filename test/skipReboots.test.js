/*
 * Unit tests for the skip rule: modules/skipReboots, its hooks in rebootScheduler and the flag
 * script. Panel, Prometheus and jobs are fakes; no call leaves the process.
 * Run: npm test   (node --test test/)
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const sk = require('../modules/skipReboots');
const rs = require('../schedulers/rebootScheduler');
const yggdrasil = require('../modules/yggdrasil');
const mongo = require('../modules/mongo');
const sessionLogger = require('../modules/sessionLogger');

const HOUR = 3600e3;
const NOW = Date.parse('2026-12-24T06:03:00Z');
const BOOT = NOW - 24 * HOUR;       // the JVM start
const SID = 'aaaa0001';
const S = { serverId: SID, tag: 'one', name: 'One' };
const GB = 2 ** 30;

let dir;
let savedConfig;
let saved;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-'));
    savedConfig = rs.runtimeConfig;
    saved = { info: sessionLogger.info, error: sessionLogger.error, stats: rs.state.todayStats };
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    rs.runtimeConfig = savedConfig;
    sessionLogger.info = saved.info;
    sessionLogger.error = saved.error;
    rs.state.todayStats = saved.stats;
});

const DETAILS = () => ({
    invocation: 'java -Xmx5G -jar server.jar',
    docker_image: 'yolks:java_8',
    limits: { memory: 7000, swap: 0, disk: 100000, io: 500, cpu: 0 },
    relationships: {
        allocations: { data: [{ attributes: { ip: '127.0.0.1', port: 25565, is_default: true } }] },
        variables: { data: [{ attributes: { env_variable: 'TOKEN', server_value: 'secret-value' } }] },
    },
});

/** A server where every check passes. Tests change one thing. files: path -> { mtime, ctime } or null for a folder. */
function world() {
    const w = {
        now: NOW,
        state: 'running',
        uptime: 24 * HOUR + 2000,
        details: DETAILS(),
        jobs: [],
        supervisor: null,
        props: 'motd=x\nlevel-name=world\n',
        flagText: {},
        listFails: null,
        prom: { start: BOOT / 1000, heapMax: 5 * GB, floorNow: 1.3 * GB, floorEarly: 1.2 * GB, tickNow: 21, tickEarly: 20, firstTick: BOOT / 1000 + 60, lastSample: NOW / 1000 - 10 },
        dirs: { mods: BOOT - 90 * 24 * HOUR, config: BOOT - 24 * HOUR, 'config/sub': BOOT - 24 * HOUR, world: NOW - 1000, 'world/serverconfig': BOOT - 24 * HOUR, logs: NOW },
        files: {
            'server.properties': { m: BOOT + 50e3 },
            'usercache.json': { m: NOW - 1000 },
            'mods/a.jar': { m: BOOT - 90 * 24 * HOUR, c: BOOT - 1500 },
            'config/a.cfg': { m: BOOT + 40e3 },
            'config/sub/b.cfg': { m: BOOT - 24 * HOUR },
            'world/serverconfig/s.toml': { m: BOOT - 24 * HOUR },
            'logs/latest.log': { m: NOW },
        },
        calls: 0,
    };
    const iso = (ms) => new Date(ms).toISOString();
    w.panel = {
        getStatus: async () => { w.calls++; return { attributes: { current_state: w.state, resources: { uptime: w.uptime } } }; },
        getServerDetails: async () => { w.calls++; return w.details; },
        readFileOnce: async (id, file) => {
            w.calls++;
            if (file === 'server.properties') return w.props === null ? null : Buffer.from(w.props);
            return Buffer.from(w.flagText[file] || '');
        },
        listFilesOnce: async (id, folder) => {
            w.calls++;
            const base = folder.replace(/^\//, '');
            if (w.listFails === base) throw new Error('Request failed with status code 500');
            const inside = (p) => (base ? p.startsWith(base + '/') && !p.slice(base.length + 1).includes('/') : !p.includes('/'));
            return [
                ...Object.entries(w.dirs).filter(([p]) => inside(p)).map(([p, m]) => ({ name: path.basename(p), is_file: false, modified_at: iso(m), created_at: iso(m) })),
                ...Object.entries(w.files).filter(([p]) => inside(p)).map(([p, t]) => ({ name: path.basename(p), is_file: true, modified_at: iso(t.m), created_at: iso(t.c || t.m) })),
            ];
        },
    };
    w.get = async (url, { params }) => {
        w.calls++;
        if (w.promDown) throw new Error('connect ECONNREFUSED');
        const p = w.prom;
        const early = params.time < w.now / 1000 - HOUR / 1000;
        const one = (metric, value) => (value === undefined ? [] : [{ metric, value: [params.time, String(value)] }]);
        const mc = { instance: 'one' };
        const q = params.query;
        let result;
        if (url.endsWith('query_range')) result = [{ metric: {}, values: [[p.start + 15, String(p.start - 30)], ...(p.firstTick === undefined ? [] : [[p.firstTick + 5, String(p.firstTick)], [p.firstTick + 20, String(p.firstTick + 15)]])] }];
        else if (q === 'biforesting_players') result = one({ instance: 'one', server_id: SID }, 0);
        else if (q.startsWith('biforesting_last_sample')) result = one({ server_id: SID }, p.lastSample);
        else if (q.startsWith('process_start')) result = one(mc, p.start);
        else if (q.startsWith('jvm_memory_bytes_max')) result = one(mc, p.heapMax);
        else if (q.includes('jvm_memory_pool_bytes_used')) result = one(mc, early ? p.floorEarly : p.floorNow);
        else if (q.includes('jvm_memory_bytes_used')) result = one(mc, early ? p.heapEarly : p.heapNow);
        else if (q.includes('biforesting_mspt_ms')) result = one({ server_id: SID }, early ? p.tickEarly : p.tickNow);
        else throw new Error('unexpected query ' + q);
        return { data: { status: 'success', data: { result } } };
    };
    w.deps = () => ({
        panel: w.panel,
        supervisor: { current: async () => w.supervisor },
        mongo: { getActiveScheduleJobs: async (type) => { if (w.mongoDown) throw new Error('mongo down'); return w.jobs.filter(j => j.type === type); } },
        get: w.get,
        now: () => w.now,
        pictureFile: path.join(dir, 'pictures.json'),
        log: { debug() {} },
    });
    /** The startup picture, taken 3 min after the start as the scheduler does. */
    w.picture = async (delay = 3 * 60e3) => {
        const { now, uptime } = w;
        w.now = NOW - uptime + delay;
        w.uptime = delay;
        await sk.takePictures([S], cfgOf(), sk.context(cfgOf(), w.deps()));
        Object.assign(w, { now, uptime });
    };
    return w;
}

const cfgOf = (raw = {}) => sk.config({ enabled: true, limitDays: { [SID]: 3 }, ...raw });
const verdictOf = (w, raw, opts) => { const cfg = cfgOf(raw); return sk.evaluate(S, cfg, sk.context(cfg, w.deps()), opts); };

/** Runs the healthy world with one change and expects a reboot with this reason. */
async function reboots(change, reason, raw) {
    const w = world();
    await w.picture();
    await change(w);
    const v = await verdictOf(w, raw);
    assert.strictEqual(v.skip, false, sk.format(v));
    assert.match(sk.format(v), reason);
    assert.match(sk.format(v), /^\[One\] Daily reboot as usual: /);
}

test('off by default, and a server without a limit keeps its daily reboot without a single request', async () => {
    assert.strictEqual(sk.config().enabled, false);
    assert.strictEqual(rs.defaultConfig.skipReboots, undefined);
    const w = world();
    for (const limitDays of [{}, { [SID]: 1 }, { [SID]: 0 }, { [SID]: 'x' }, { [SID]: -2 }, { [SID]: null }]) {
        assert.strictEqual((await verdictOf(w, { limitDays })).skip, false);
    }
    assert.strictEqual(w.calls, 0);
});

test('config: a wrong value falls back, so a typo cannot stop the daily run', () => {
    const cfg = sk.config({ enabled: 'yes', limitDays: null, listConcurrency: 'x', maxMinutes: null, loadDirs: 'mods', ignoreFiles: ['(', '^a$'] });
    assert.deepStrictEqual([cfg.enabled, cfg.limitDays, cfg.listConcurrency, cfg.maxMinutes], [false, {}, 4, 10]);
    assert.ok(Array.isArray(cfg.loadDirs) && cfg.ignore.some(re => re.source === '^a$') && !cfg.ignore.some(re => re.source === '('));
});

test('all checks pass: skipped, one line with the reason', async () => {
    const w = world();
    await w.picture();
    const v = await verdictOf(w);
    assert.strictEqual(v.skip, true, sk.format(v));
    const line = sk.format(v);
    assert.match(line, /^\[One\] Daily reboot skipped: up 24\.0 h, limit 3 days; no active job; no flag; panel settings as at the start; heap floor 1\.3 of 5\.0 GB, \+0\.1 GB a day; tick 21\.0 ms, 20\.0 after the boot; \d+ files in \d+ folders unchanged since the boot$/);
    assert.ok(!line.includes('\n'));
    assert.deepStrictEqual(v.other, ['logs']);
});

test('limit: the server must stay inside it until the next daily run', async () => {
    const at = async (hours, limit) => {
        const w = world();
        w.uptime = hours * HOUR + 2000;
        w.prom.start = (NOW - hours * HOUR) / 1000;
        const cfg = cfgOf({ limitDays: { [SID]: limit } });
        return (await sk.evaluate(S, cfg, sk.context(cfg, w.deps()))).checks[0].ok;
    };
    assert.deepStrictEqual([await at(24, 2), await at(26, 2), await at(28, 2), await at(48, 2)], [true, true, false, false]);
    assert.deepStrictEqual([await at(48, 3), await at(72, 3), await at(144, 7), await at(168, 7)], [true, false, true, false]);
});

test('files: what counts as changed since the boot', async () => {
    const add = (file, m, c) => (w) => { w.files[file] = { m, c }; };
    await reboots(add('config/a.cfg', NOW - HOUR), /1 changed since the boot: config\/a\.cfg/);
    await reboots(add('config/sub/new.cfg', BOOT - 99 * HOUR, NOW - HOUR), /config\/sub\/new\.cfg/); // moved in, old mtime
    await reboots(add('mods/b.jar', BOOT + 20e3), /mods\/b\.jar/);                                    // a jar during the boot
    await reboots(add('world/serverconfig/s.toml', NOW - HOUR), /world\/serverconfig\/s\.toml/);
    await reboots(add('server.properties', NOW - HOUR), /server\.properties/);
    await reboots((w) => { w.dirs.mods = NOW - HOUR; }, /mods\//);                                     // a jar removed
    await reboots((w) => { w.dirs['config/sub'] = NOW - HOUR; }, /config\/sub\//);
    await reboots((w) => { w.dirs.world2 = BOOT; w.dirs['world2/datapacks'] = BOOT - HOUR; w.files['world2/datapacks/p.zip'] = { m: NOW }; w.props = 'level-name=world2\r\n'; }, /world2\/datapacks\/p\.zip/);
});

test('files: the boot is over 2 min after the first tick of the new JVM', async () => {
    const at = async (seconds) => {
        const w = world();
        await w.picture();
        w.files['config/a.cfg'] = { m: BOOT + seconds * 1000 };
        return (await verdictOf(w)).skip;
    };
    assert.deepStrictEqual([await at(60 + 119), await at(60 + 121)], [true, false]);
});

test('files: a file the server writes itself does not count, and ignoreFiles adds more', async () => {
    const w = world();
    await w.picture();
    w.dirs['config/spark'] = BOOT - HOUR;
    w.dirs['config/spark/tmp'] = NOW;
    w.files['config/spark/tmp/x'] = { m: NOW };
    w.files['config/own.json'] = { m: NOW };
    assert.strictEqual((await verdictOf(w)).skip, false);
    const v = await verdictOf(w, { ignoreFiles: ['^config/own\\.json$'] });
    assert.strictEqual(v.skip, true, sk.format(v));
});

test('flags: a flag younger than the start asks for the reboot; an older one is done; .keep stays', async () => {
    const flag = (name, m) => (w) => {
        w.dirs['.reboot-needed'] = m;
        w.files['.reboot-needed/' + name] = { m, c: NOW };
        w.flagText['.reboot-needed/' + name] = 'claims edit at the stop\nmore';
    };
    await reboots(flag('claims', NOW - HOUR), /flagged: claims: claims edit at the stop$/);
    await reboots(flag('claims.keep', BOOT - 50 * HOUR), /flagged: claims\.keep/);
    const w = world();
    await w.picture();
    flag('claims', BOOT - HOUR)(w);
    assert.strictEqual((await verdictOf(w)).skip, true);
});

test('panel: a changed heap, variable, port, image or limit waits for the next start', async () => {
    await reboots((w) => { w.details.invocation = 'java -Xmx6G -jar server.jar'; }, /changed in the panel since the start: startup command$/);
    await reboots((w) => { w.details.limits.memory = 9000; }, /memory, CPU or disk limits/);
    await reboots((w) => { w.details.docker_image = 'yolks:java_25'; }, /docker image/);
    await reboots((w) => { w.details.relationships.variables.data[0].attributes.server_value = 'y'; }, /: variables$/);
    await reboots((w) => { w.details.relationships.allocations.data.push({ attributes: { ip: '127.0.0.1', port: 24454 } }); }, /: ports$/);
});

test('panel: the picture keeps hashes only, and a picture from later or of another start is no answer', async () => {
    const w = world();
    await w.picture();
    const text = fs.readFileSync(path.join(dir, 'pictures.json'), 'utf8');
    assert.ok(!text.includes('secret-value') && !text.includes('Xmx'));
    await reboots(async (x) => { fs.rmSync(path.join(dir, 'pictures.json')); }, /no startup picture of this start/);
    await reboots(async (x) => { fs.rmSync(path.join(dir, 'pictures.json')); await x.picture(50 * 60e3); }, /picture is from 50 min after the start/);
    await reboots((x) => { x.uptime -= HOUR; x.prom.start += 3600; x.prom.firstTick += 3600; }, /no startup picture of this start/);
});

test('jobs: an active reboot or end reset of this server, or a failed read', async () => {
    await reboots((w) => { w.jobs = [{ type: 'scheduled_reboot', instanceServerId: SID, serverTag: 'one', noStart: true }]; }, /active job: scheduled_reboot/);
    await reboots((w) => { w.jobs = [{ type: 'scheduled_reboot', serverTag: 'one' }]; }, /active job: scheduled_reboot/);
    await reboots((w) => { w.jobs = [{ type: 'end_reset', instanceServerId: SID }]; }, /active job: end_reset/);
    await reboots((w) => { w.mongoDown = true; }, /no answer \(jobs: mongo down\)/);
    const w = world();
    await w.picture();
    w.jobs = [{ type: 'scheduled_reboot', instanceServerId: 'bbbb0002', serverTag: 'one' }];
    assert.strictEqual((await verdictOf(w)).skip, true, 'a job for a sibling with the same tag');
});

test('heap and tick: the limits, growth over the next day, and a JVM without an old generation pool', async () => {
    await reboots((w) => { w.prom.floorNow = 4.1 * GB; w.prom.floorEarly = 4.1 * GB; }, /heap floor 4\.1 of 5\.0 GB/);
    await reboots((w) => { w.prom.floorNow = 3 * GB; w.prom.floorEarly = 1 * GB; }, /heap floor 3\.0 of 5\.0 GB, \+2\.4 GB a day/);
    await reboots((w) => { w.prom.tickNow = 46; w.prom.tickEarly = 45; }, /tick 46\.0 ms/);
    await reboots((w) => { w.prom.tickNow = 32; }, /tick 32\.0 ms, 20\.0 after the boot/);
    const w = world();
    await w.picture();
    w.prom.floorNow = undefined;
    w.prom.floorEarly = undefined;
    await assert.doesNotReject(async () => assert.match(sk.format(await verdictOf(w)), /no heap numbers/));
    Object.assign(w.prom, { heapNow: 2 * GB, heapEarly: 2 * GB });
    assert.strictEqual((await verdictOf(w)).skip, true);
});

test('a missing or failed answer reboots', async () => {
    await reboots((w) => { w.promDown = true; }, /no answer \(boot: connect ECONNREFUSED\)/);
    await reboots((w) => { w.prom.start = undefined; }, /no JVM start time/);
    await reboots((w) => { w.prom.start -= 7200; }, /do not fit together/);
    await reboots((w) => { w.prom.tickNow = undefined; }, /no tick time/);
    await reboots((w) => { w.prom.tickNow = 0; }, /no tick time/);
    await reboots((w) => { w.prom.lastSample -= 600; }, /last tick sample is old/);
    await reboots((w) => { w.prom.lastSample = undefined; }, /last tick sample is old/);
    await reboots((w) => { w.prom.heapMax = undefined; }, /no heap numbers/);
    await reboots((w) => { w.prom.firstTick = undefined; }, /no first tick/);
    await reboots((w) => { w.state = 'unknown'; w.uptime = 0; }, /the panel says unknown/);
    await reboots((w) => { w.props = null; }, /server\.properties not readable/);
    await reboots((w) => { w.listFails = 'config/sub'; }, /no answer \(files: Request failed with status code 500\)/);
    await reboots((w) => { w.details = {}; }, /no answer \(startup/);
    await reboots((w) => { w.supervisor = { mode: 'reboot-only' }; }, /standby supervisor/);
    await reboots(() => {}, /more than 2 folders/, { maxDirs: 2 });
});

test('out of time: the servers left over reboot', async () => {
    const w = world();
    await w.picture();
    const cfg = cfgOf({ maxMinutes: 1 });
    const slow = w.panel.getStatus;
    w.panel.getStatus = async () => { w.now += 2 * 60e3; w.uptime += 2 * 60e3; return slow(); };
    const verdicts = await sk.decide([S, S], cfg, sk.context(cfg, w.deps()));
    assert.deepStrictEqual(verdicts.map(v => v.skip), [false, false]);
    assert.match(sk.format(verdicts[1]), /out of time/);
});

test('dry run mode runs every check, also after a failed one', async () => {
    const w = world();
    w.prom.tickNow = 60;
    const v = await verdictOf(w, {}, { all: true });
    assert.deepStrictEqual(v.checks.map(c => [c.name, c.ok]),
        [['boot', true], ['jobs', true], ['flags', true], ['startup', false], ['heap', true], ['tick', false], ['files', true]]);
});

// --- rebootScheduler ---

test('scheduler: rule off returns the same list and asks nobody', async () => {
    const w = world();
    const servers = [S];
    for (const skipReboots of [undefined, { enabled: false, limitDays: { [SID]: 7 } }]) {
        rs.runtimeConfig = { skipReboots };
        assert.strictEqual(await rs.withoutSkippedReboots(servers, w.deps()), servers);
    }
    assert.strictEqual(w.calls, 0);
});

test('scheduler: a skipped server leaves the list with one log line; dry run and errors keep it', async () => {
    const w = world();
    await w.picture();
    const lines = [];
    sessionLogger.info = (source, text) => lines.push(text);
    sessionLogger.error = (source, text) => lines.push(text);
    rs.state.todayStats = {};
    const other = { serverId: 'bbbb0002', tag: 'two', name: 'Two' };

    rs.runtimeConfig = { skipReboots: { enabled: true, dryRun: true, limitDays: { [SID]: 3 } } };
    assert.deepStrictEqual(await rs.withoutSkippedReboots([S, other], w.deps()), [S, other]);
    assert.match(lines.join('\n'), /^\(dry run\) \[One\] Daily reboot skipped: [^\n]*$/);
    assert.strictEqual(rs.state.todayStats.skippedByRule, undefined);

    lines.length = 0;
    rs.runtimeConfig = { skipReboots: { enabled: true, limitDays: { [SID]: 3 } } };
    assert.deepStrictEqual(await rs.withoutSkippedReboots([S, other], w.deps()), [other]);
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual(rs.state.todayStats.skippedByRule.map(x => [x.serverId, x.tag]), [[SID, 'one']]);

    rs.runtimeConfig = { skipReboots: { enabled: true, limitDays: { [SID]: 3 }, ignoreFiles: [] } };
    assert.deepStrictEqual(await rs.withoutSkippedReboots([S], { ...w.deps(), now: () => { throw new Error('boom'); } }), [S]);
});

test('scheduler: a day on which every server is skipped still completes', async (t) => {
    const w = world();
    await w.picture();
    t.mock.method(yggdrasil, 'getServers', async () => [S]);
    const history = [];
    t.mock.method(mongo, 'updateRebootHistory', async (day, stats) => { history.push({ ...stats }); });
    t.mock.method(rs, 'filterServersByUptime', async (servers) => ({ eligible: servers, skipped: [] }));
    t.mock.method(rs, 'sendRebootNotification', async () => {});
    t.mock.method(rs, 'discoverRealNodes', async () => [{ id: 'n', name: 'n' }]);
    t.mock.method(rs, 'executeFullServerReboot', async () => { throw new Error('must not reboot'); });
    const real = rs.withoutSkippedReboots;
    t.mock.method(rs, 'withoutSkippedReboots', function (servers) { return real.call(this, servers, w.deps()); });
    rs.runtimeConfig = { skipReboots: { enabled: true, limitDays: { [SID]: 3 } } };
    await rs.triggerRebootSequence('test', 0, rs.defaultConfig);
    const last = history[history.length - 1];
    assert.strictEqual(last.rebootCompleted, true);
    assert.strictEqual(last.totalServers, 0);
    assert.match(last.skippedByRule[0].reason, /Daily reboot skipped/);
});

// --- the flag script for the nodes ---

test('reboot-needed.sh writes, keeps and clears a flag, and refuses a folder that is no server', () => {
    const script = path.join(__dirname, '..', 'scripts', 'reboot-needed.sh');
    const run = (...args) => execFileSync('sh', [script, ...args], { stdio: 'pipe' }).toString();
    const flags = path.join(dir, '.reboot-needed');
    assert.throws(() => run(dir, 'job', 'why'), /no server dir/);
    fs.writeFileSync(path.join(dir, 'server.properties'), '');
    run(dir, 'claims-edit', 'two\nlines');
    assert.strictEqual(fs.readFileSync(path.join(flags, 'claims-edit'), 'utf8').trim(), 'two lines');
    run(dir, 'go-watcher', 'waits for GO', '--keep');
    assert.deepStrictEqual(fs.readdirSync(flags).sort(), ['claims-edit', 'go-watcher.keep']);
    run('--clear', dir, 'go-watcher');
    assert.deepStrictEqual(fs.readdirSync(flags), ['claims-edit']);
    assert.throws(() => run(dir, '../x', 'why'), /bad job name/);
    assert.throws(() => run(dir, 'job'), /give the reason/);
});
