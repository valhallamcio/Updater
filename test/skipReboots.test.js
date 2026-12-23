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

/** A server where every check passes. Tests change one thing. files and dirs: path -> { m: mtime, c: ctime }, or just the mtime. */
function world() {
    fs.rmSync(path.join(dir, 'pictures.json'), { force: true }); // a new server has no picture yet
    const w = {
        now: NOW,
        state: 'running',
        uptime: 24 * HOUR + 2000,
        memory: 3 * GB,
        details: DETAILS(),
        jobs: [],
        supervisor: null,
        props: 'motd=x\nlevel-name=world\n',
        flagText: {},
        listFails: null,
        prom: { start: BOOT / 1000, heapMax: 5 * GB, floorNow: 1.3 * GB, floorEarly: 1.2 * GB, memoryNow: 2.8 * GB, memoryEarly: 2.7 * GB, tickNow: 21, tickEarly: 20, firstTick: BOOT / 1000 + 60, lastSample: NOW / 1000 - 10 },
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
        asked: [],
    };
    const listed = (p, t, isFile) => {
        const { m, c = m, link = false } = typeof t === 'number' ? { m: t } : t;
        return { name: path.basename(p), is_file: isFile, is_symlink: link, modified_at: new Date(m).toISOString(), created_at: new Date(c).toISOString() };
    };
    w.panel = {
        getStatus: async () => { w.calls++; return { attributes: { current_state: w.state, resources: { uptime: w.uptime, memory_bytes: w.memory } } }; },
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
                ...Object.entries(w.dirs).filter(([p]) => inside(p)).map(([p, t]) => listed(p, t, false)),
                ...Object.entries(w.files).filter(([p]) => inside(p)).map(([p, t]) => listed(p, t, true)),
            ];
        },
    };
    w.get = async (url, { params }) => {
        w.calls++;
        if (w.promDown) throw new Error('connect ECONNREFUSED');
        w.asked.push([params.query, params.time || params.start]);
        const p = w.prom;
        const early = params.time < w.now / 1000 - HOUR / 1000;
        const one = (metric, value) => [].concat(value === undefined ? [] : value).map(v => ({ metric, value: [params.time, String(v)] }));
        const mc = { instance: 'one' };
        const q = params.query;
        let result;
        if (url.endsWith('query_range')) result = [{ metric: {}, values: [[p.start + 15, String(p.start - 30)], ...(p.firstTick === undefined ? [] : [[p.firstTick + 5, String(p.firstTick)], [p.firstTick + 20, String(p.firstTick + 15)]])] }];
        else if (q === 'biforesting_players') result = one({ instance: 'one', server_id: SID }, 0);
        else if (q.startsWith('biforesting_last_sample')) result = one({ server_id: SID }, p.lastSample);
        else if (q.startsWith('process_start')) result = one(mc, p.startSeries || p.start);
        else if (q.startsWith('process_resident')) result = one(mc, early ? p.memoryEarly : p.memoryNow);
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
    const cfg = sk.config({ enabled: 'yes', limitDays: null, listConcurrency: 'x', maxMinutes: null, memoryMaxPercent: '90', ignoreFiles: ['(', '^a$'] });
    assert.deepStrictEqual([cfg.enabled, cfg.limitDays, cfg.listConcurrency, cfg.maxMinutes], [false, {}, 4, 3]);
    assert.ok(cfg.memoryMaxPercent === 90 && cfg.ignore.some(re => re.source === '^a$') && !cfg.ignore.some(re => re.source === '('));
});

test('all checks pass: skipped, one line with the reason', async () => {
    const w = world();
    await w.picture();
    const v = await verdictOf(w);
    assert.strictEqual(v.skip, true, sk.format(v));
    const line = sk.format(v);
    assert.match(line, /^\[One\] Daily reboot skipped: up 24\.0 h, limit 3 days; no active job; no flag; panel settings as at the start; no folder gone; heap floor 1\.3 of 5\.0 GB, \+0\.1 GB a day; container memory 3\.0 of 6\.8 GB, \+0\.1 GB a day; tick 21\.0 ms, 20\.0 after the boot; 5 files in 4 folders unchanged since the boot; not looked at: logs, world$/);
    assert.ok(!line.includes('\n'));
    assert.deepStrictEqual(v.leftOut, ['logs', 'world']);
    assert.strictEqual(v.undecided, false);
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

    const w = world();
    w.props = 'level-name=world2\r\n';
    w.dirs = { mods: BOOT - HOUR, world2: NOW, 'world2/datapacks': BOOT - HOUR, 'world2/region': NOW };
    await w.picture();
    assert.strictEqual((await verdictOf(w)).skip, true);
    w.files['world2/datapacks/p.zip'] = { m: NOW };
    assert.match(sk.format(await verdictOf(w)), /1 changed since the boot: world2\/datapacks\/p\.zip/);
});

test('folders: a top-level folder or root file moved away, or an old one moved into place, counts', async () => {
    const away = (name) => (w) => {
        for (const list of [w.dirs, w.files]) for (const p of Object.keys(list)) {
            if (p !== name && !p.startsWith(name + '/')) continue;
            list[p.replace(name, name + '-bye')] = list[p];
            delete list[p];
        }
    };
    await reboots(away('config'), /gone since the start: config\/$/);
    await reboots(away('mods'), /gone since the start: mods\/$/);
    await reboots((w) => { delete w.dirs['world/serverconfig']; }, /gone since the start: world\/serverconfig\/$/);
    await reboots((w) => { delete w.files['server.properties']; }, /gone since the start: server\.properties$/);
    // A rename moves only the change time of the folder: a rollback to an old config, at the top and below
    await reboots((w) => { w.dirs.config = { m: BOOT - 99 * HOUR, c: NOW - HOUR }; }, /1 changed since the boot: config\/$/);
    await reboots((w) => { w.dirs['config/sub'] = { m: BOOT - 99 * HOUR, c: NOW - HOUR }; }, /1 changed since the boot: config\/sub\/$/);
    // A folder that is left out may come and go
    const w = world();
    await w.picture();
    delete w.dirs.logs;
    w.dirs['config-old'] = NOW;
    assert.strictEqual((await verdictOf(w)).skip, true);
});

test('folders: every folder is looked at, except logs, backups, caches and copies put aside', async () => {
    const edited = async (dir) => {
        const w = world();
        w.dirs[dir] = BOOT - HOUR;
        w.files[dir + '/x.cfg'] = { m: BOOT - HOUR };
        await w.picture();
        assert.strictEqual((await verdictOf(w)).skip, true, dir);
        w.files[dir + '/x.cfg'] = { m: NOW - HOUR };
        const v = await verdictOf(w);
        return v.skip ? v.leftOut.includes(dir) && 'left out' : 'seen';
    };
    const seen = ['mods', 'coremods', 'config', 'defaultconfigs', 'kubejs', 'scripts', 'libraries', 'groovy', 'resources', 'datapacks',
        'openloader', 'global_packs', 'moonlight-global-datapacks', 'patchouli_books', 'structures', 'resourcepacks', 'plugins', 'tacz',
        'serverutilities', 'configureddefaults', 'oresources', 'a folder nobody knows', 'world/datapacks', 'world/serverconfig'];
    for (const dir of seen) assert.strictEqual(await edited(dir), 'seen', dir);
    for (const dir of ['logs', 'crash-reports', 'backup', 'backups', '.cache', '.mixin.out', 'config-old293', 'mods.bak-3.1.3.1', 'kubejs bye']) {
        assert.strictEqual(await edited(dir), 'left out', dir);
    }
});

test('files: every kind of root file that a start reads counts', async () => {
    for (const name of ['server.jar', 'run.sh', 'start.bat', 'unix_args.args', 'server.properties', 'user_jvm_args.txt', 'ops.json', 'a.json5', 'b.toml', 'c.cfg', 'd.yml', 'e.yaml', 'log4j2.xml']) {
        const w = world();
        w.files[name] = { m: BOOT - HOUR };
        await w.picture();
        w.files[name] = { m: NOW - HOUR };
        assert.match(sk.format(await verdictOf(w)), new RegExp('1 changed since the boot: ' + name.replace('.', '\\.')));
    }
});

test('files: the one jar that a boot writes itself does not count', async () => {
    const w = world();
    w.dirs.falsepattern = BOOT - HOUR;
    w.files['falsepattern/fplib_deploader.jar'] = { m: BOOT + 3e3 };
    await w.picture();
    assert.strictEqual((await verdictOf(w)).skip, true);
    w.files['falsepattern/other.jar'] = { m: BOOT + 3e3 };
    assert.match(sk.format(await verdictOf(w)), /1 changed since the boot: falsepattern\/other\.jar/);
});

test('files: a linked folder cannot be looked into, so the line names it', async () => {
    const w = world();
    w.files.shared = { m: BOOT - HOUR, link: true };
    w.files['unix_args.txt'] = { m: BOOT - HOUR, link: true };
    await w.picture();
    assert.match(sk.format(await verdictOf(w)), /not looked at: logs, shared \(link\), world$/);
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
    await reboots(() => {
        const file = path.join(dir, 'pictures.json');
        const old = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete old[SID].names;
        fs.writeFileSync(file, JSON.stringify(old));
    }, /the startup picture has no folder names/);
});

test('panel: a new start gets a new picture, the same start keeps the first one', async () => {
    const w = world();
    const read = () => sk.readPictures(path.join(dir, 'pictures.json'))[SID];
    await w.picture();
    const first = read();
    await w.picture(9 * 60e3);
    assert.deepStrictEqual(read(), first);
    w.uptime -= 5 * HOUR;
    w.details.limits.memory = 9000;
    await w.picture();
    assert.strictEqual(read().containerStart - first.containerStart, 5 * HOUR);
    assert.notDeepStrictEqual(read().parts, first.parts);
});

test('flags: the earlier one of container and JVM start decides', async () => {
    const flagged = async (change, m) => {
        const w = world();
        change(w);
        w.dirs['.reboot-needed'] = m;
        w.files['.reboot-needed/job'] = { m };
        const v = await verdictOf(w, {}, { all: true });
        return /flagged/.test(sk.format(v));
    };
    // The JVM restarted inside its container an hour ago, and a watcher was armed before that
    assert.strictEqual(await flagged((w) => { w.prom.start = (NOW - 8 * HOUR) / 1000; }, NOW - 9 * HOUR), true);
    // The panel uptime is a cached one, 20 s behind
    assert.strictEqual(await flagged((w) => { w.uptime -= 20e3; }, BOOT + 10e3), true);
    assert.strictEqual(await flagged(() => {}, BOOT - 60e3), false);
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

test('memory: the container against its limit, with one day of growth', async () => {
    await reboots((w) => { w.memory = 6.3 * GB; }, /container memory 6\.3 of 6\.8 GB, \+0\.1 GB a day/);
    await reboots((w) => { w.memory = 5 * GB; w.prom.memoryNow = 5 * GB; w.prom.memoryEarly = 3.5 * GB; }, /container memory 5\.0 of 6\.8 GB, \+1\.8 GB a day/);
    await reboots((w) => { w.memory = undefined; }, /no memory numbers from the panel/);
    await reboots((w) => { w.memory = 0; }, /no memory numbers from the panel/);
    await reboots((w) => { w.prom.memoryNow = undefined; }, /no memory numbers in Prometheus/);
    await reboots((w) => { w.prom.memoryEarly = undefined; }, /no memory numbers in Prometheus/);
    const w = world();
    w.details.limits.memory = 0; // no limit set: nothing to compare with
    await w.picture();
    assert.match(sk.format(await verdictOf(w)), /no memory numbers from the panel/);
});

test('Prometheus: the exact questions, and the times they are asked for', async () => {
    const w = world();
    await w.picture();
    w.asked = [];
    assert.strictEqual((await verdictOf(w)).skip, true);
    const pool = 'pool=~".*(Old|Tenured|tenured|ZHeap|ZGC).*"';
    const now = NOW / 1000;
    const boot = BOOT / 1000;
    assert.deepStrictEqual(w.asked, [
        ['biforesting_players', now],
        ['process_start_time_seconds{job="mc"}', now],
        ['jvm_memory_bytes_max{job="mc",area="heap"}', now],
        [`max_over_time((sum by (instance) (min_over_time(jvm_memory_pool_bytes_used{job="mc",${pool}}[30m])))[3h:30m])`, now],
        ['max_over_time((sum by (instance) (min_over_time(jvm_memory_bytes_used{job="mc",area="heap"}[30m])))[3h:30m])', now],
        ['avg_over_time(biforesting_mspt_ms[2h])', now],
        ['biforesting_last_sample_timestamp_seconds', now],
        ['process_resident_memory_bytes{job="mc"}', now],
        [`sum by (instance) (min_over_time(jvm_memory_pool_bytes_used{job="mc",${pool},instance="one"}[3h]))`, boot + 4 * 3600],
        ['process_resident_memory_bytes{job="mc",instance="one"}', boot + 4 * 3600],
        [`avg_over_time(biforesting_mspt_ms{server_id="${SID}"}[2h])`, boot + 3 * 3600],
        [`biforesting_last_sample_timestamp_seconds{server_id="${SID}"}`, boot],
    ]);
    await reboots((x) => { x.prom.startSeries = [x.prom.start, x.prom.start - 500]; }, /no JVM start time/); // two series for one server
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

test('a long run: the servers after 3 min are not decided, and the log says how many', async () => {
    const w = world();
    await w.picture();
    const status = w.panel.getStatus;
    w.panel.getStatus = async () => { w.now += 11e3; w.uptime += 11e3; return status(); }; // 11 s per server, as measured
    const servers = Array.from({ length: 20 }, () => S);
    const cfg = cfgOf();
    const verdicts = await sk.decide(servers, cfg, sk.context(cfg, w.deps()));
    const undecided = verdicts.filter(v => v.undecided);
    assert.ok(verdicts.slice(0, 14).every(v => v.skip) && undecided.length >= 3, sk.summary(verdicts));
    assert.ok(undecided.every(v => !v.skip));
    assert.strictEqual(verdicts.filter(v => v.skip).length + undecided.length, 20, 'nobody is refused for another reason');
    assert.strictEqual(sk.summary(verdicts), `Skip rule: 20 with a limit, ${20 - undecided.length} skipped, 0 reboot as usual, ${undecided.length} not decided in time (they reboot)`);

    // A sample that was old from the start is a bad answer, not a late one
    const x = world();
    await x.picture();
    x.prom.lastSample -= 600;
    const v = await verdictOf(x);
    assert.deepStrictEqual([v.skip, v.undecided], [false, false]);
});

test('dry run mode runs every check, also after a failed one', async () => {
    const w = world();
    w.prom.tickNow = 60;
    const v = await verdictOf(w, {}, { all: true });
    assert.deepStrictEqual(v.checks.map(c => [c.name, c.ok]),
        [['boot', true], ['jobs', true], ['flags', true], ['startup', false], ['folders', false], ['heap', true], ['memory', true], ['tick', false], ['files', true]]);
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
    assert.match(lines.join('\n'), /^\(dry run\) \[One\] Daily reboot skipped: [^\n]*\n\(dry run\) Skip rule: 1 with a limit, 1 skipped, [^\n]*$/);
    assert.strictEqual(rs.state.todayStats.skippedByRule, undefined);

    lines.length = 0;
    rs.runtimeConfig = { skipReboots: { enabled: true, limitDays: { [SID]: 3 } } };
    assert.deepStrictEqual(await rs.withoutSkippedReboots([S, other], w.deps()), [other]);
    assert.strictEqual(lines.length, 2);
    assert.match(lines[1], /^Skip rule: 1 with a limit, 1 skipped, 0 reboot as usual, 0 not decided in time/);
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

test('scheduler start: the rule off takes no picture and sets no timer; on it does both', async (t) => {
    const timers = [];
    t.mock.method(global, 'setInterval', (fn, ms) => { timers.push(ms); return { unref() {} }; });
    t.mock.method(rs, 'initializeTodayStats', async () => {});
    t.mock.method(rs, 'recoverFromInterruptedReboot', async () => {});
    t.mock.method(mongo, 'ensureRebootEventIndexes', async () => {});
    t.mock.method(sessionLogger, 'info', () => {});
    const pictures = t.mock.method(rs, 'skipPictureTick', async () => {});
    const run = async (skipReboots) => {
        timers.length = 0;
        pictures.mock.resetCalls();
        await rs.start({ ...rs.defaultConfig, ...(skipReboots ? { skipReboots } : {}) });
        return [pictures.mock.callCount(), timers.length];
    };
    assert.deepStrictEqual(await run(undefined), [0, 1], 'only the main loop');
    assert.deepStrictEqual(await run({ enabled: false, limitDays: { [SID]: 7 } }), [0, 1]);
    assert.deepStrictEqual(await run({ enabled: true, limitDays: { [SID]: 7 } }), [1, 2]);
    assert.ok(timers.includes(rs.skipPictureMs));
});

test('scheduler: the daily batch and the quiet slots both ask the rule, after the 6 h filter', async (t) => {
    const fresh = { serverId: 'cccc0003', tag: 'fresh', name: 'Fresh' };
    const kept = { serverId: 'bbbb0002', tag: 'two', name: 'Two' };
    t.mock.method(sessionLogger, 'info', () => {});
    t.mock.method(yggdrasil, 'getServers', async () => [S, kept, fresh]);
    t.mock.method(mongo, 'updateRebootHistory', async () => {});
    t.mock.method(rs, 'sendRebootNotification', async () => {});
    t.mock.method(rs, 'filterServersByUptime', async (servers) => ({ eligible: servers.filter(s => s !== fresh), skipped: [{ server: fresh, uptimeHours: 1 }] }));
    const asked = t.mock.method(rs, 'withoutSkippedReboots', async (servers) => servers.filter(s => s !== S));
    const rebooted = t.mock.method(rs, 'runRebootBatches', async () => {});
    rs.runtimeConfig = {};
    rs.state.todayStats = {};

    await rs.runQuietBatch([S, kept, fresh]);
    await rs.triggerRebootSequence('test', 0, rs.defaultConfig);
    assert.deepStrictEqual(asked.mock.calls.map(c => c.arguments[0]), [[S, kept], [S, kept]]);
    assert.deepStrictEqual(rebooted.mock.calls.map(c => c.arguments[0]), [[kept], [kept]]);
});

test('scheduler: the time the rule takes does not count for the 2 h limit of the run', async (t) => {
    let now = NOW;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(sessionLogger, 'info', () => {});
    t.mock.method(yggdrasil, 'getServers', async () => [S]);
    t.mock.method(mongo, 'updateRebootHistory', async () => {});
    t.mock.method(rs, 'sendRebootNotification', async () => {});
    t.mock.method(rs, 'filterServersByUptime', async (servers) => ({ eligible: servers, skipped: [] }));
    t.mock.method(rs, 'withoutSkippedReboots', async (servers) => { now += 180e3; return servers; });
    let startedAt;
    t.mock.method(rs, 'runRebootBatches', async () => { startedAt = rs.state.rebootStartTime; });
    for (const [enabled, moved] of [[false, 0], [true, 180e3]]) {
        now = NOW;
        rs.runtimeConfig = { skipReboots: { enabled, limitDays: { [SID]: 2 } } };
        await rs.triggerRebootSequence('test', 0, rs.defaultConfig);
        assert.strictEqual(startedAt - NOW, moved, `enabled ${enabled}`);
    }
});

test('panel client: a failed listing throws, it is not an empty folder', async (t) => {
    const axios = require('axios');
    const pterodactyl = require('../modules/pterodactyl');
    t.mock.method(sessionLogger, 'error', () => {});
    t.mock.method(axios, 'get', async () => { throw new Error('Request failed with status code 500'); });
    await assert.rejects(pterodactyl.listFilesOnce(SID, '/config'), /status code 500/);
    t.mock.method(axios, 'get', async () => ({ data: {} }));
    await assert.rejects(pterodactyl.listFilesOnce(SID, '/config'), /no listing of \/config/);
});

// --- the flag scripts ---

test('reboot-needed.js sets, lists and clears a flag over the panel, and fails when the panel does', () => {
    const store = path.join(dir, 'flags.json');
    const stub = path.join(dir, 'stub.js');
    fs.writeFileSync(store, '{}');
    fs.writeFileSync(stub, `
        const fs = require('fs');
        const p = require(${JSON.stringify(path.join(__dirname, '..', 'modules', 'pterodactyl.js'))});
        const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8'));
        const save = (x) => fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(x));
        const entry = (name, is_file) => ({ name, is_file, modified_at: '2026-12-24T00:00:00Z' });
        p.listFilesOnce = async (id, d) => (d === '/' ? (Object.keys(read()).length ? [entry('.reboot-needed', false)] : []) : Object.keys(read()).map(n => entry(n, true)));
        p.writeFile = async (id, file, text) => { if (process.env.STUB_FAIL) return; save({ ...read(), [file.replace('.reboot-needed/', '')]: text }); };
        p.deleteFile = async (id, names) => { const x = read(); names.forEach(n => delete x[n]); save(x); return true; };
    `);
    const run = (args, env = {}) => execFileSync(process.execPath, ['-r', stub, path.join(__dirname, '..', 'scripts', 'reboot-needed.js'), ...args], { stdio: 'pipe', env: { ...process.env, ...env } }).toString();
    const flags = () => JSON.parse(fs.readFileSync(store, 'utf8'));
    run([SID, 'claims', 'two\nlines']);
    run([SID, 'watcher', 'waits for GO', '--keep']);
    assert.deepStrictEqual(flags(), { claims: 'two lines\n', 'watcher.keep': 'waits for GO\n' });
    assert.match(run(['--list', SID]), /claims\n.*watcher\.keep/);
    run(['--clear', SID, 'watcher']);
    assert.deepStrictEqual(Object.keys(flags()), ['claims']);
    assert.throws(() => run([SID, 'job']), /Give the reason/);
    assert.throws(() => run([SID, '../job', 'why']), /job name/);
    assert.throws(() => run(['nothex', 'job', 'why']), /server id/);
    assert.throws(() => run([SID, 'lost', 'why'], { STUB_FAIL: '1' }), /not in the listing/);
});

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
