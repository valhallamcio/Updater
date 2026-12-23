/*
 * skipReboots.js
 *
 * Decides which servers can go without today's daily reboot. Off by default: config.json
 * scheduler.rebootScheduler.skipReboots.enabled. A server has a limit in days (limitDays by
 * serverId). A server that is not listed has limit 1, which means a reboot every day.
 *
 * A reboot is skipped only when every check passes: the server stays inside its limit until the
 * next daily run, no reboot or end reset job is active for it, no flag file asks for the reboot,
 * the panel settings are the ones the running container started with, heap floor and tick time are
 * healthy, and nothing changed since the boot in the places that load at a boot. A missing, failed
 * or old answer fails its check, so the server reboots as before.
 *
 * Flag files: a tool that needs the next stop or boot of a server writes .reboot-needed/<job> into
 * the server dir (scripts/reboot-needed.sh on a node, scripts/reboot-needed.js over the panel). The
 * first line is the reason. The flag counts until the next boot; a name ending in .keep counts
 * until someone deletes the file.
 *
 * Reads only: Prometheus, the panel, the active schedule_jobs. The one thing it writes is the
 * startup picture, a local file with hashes of the panel settings (takePictures).
 *
 * Known gap: a boot rewrites many config files itself. A file staged between the start of the JVM
 * and bootSettleSeconds after the server is up looks the same and is not seen, unless it is a jar.
 */

const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

const DEFAULTS = {
    enabled: false,
    dryRun: false,               // log what would be skipped, reboot everything
    limitDays: {},               // "<serverId>": days between two daily reboots; not listed = 1
    graceHours: 3,               // slack on the limit, for a daily run that starts later than the last one
    prometheusUrl: 'http://127.0.0.1:9090',
    heapMaxPercent: 80,          // old generation floor plus one day of growth, against the heap
    tickMaxMs: 45,               // average tick of the last 2 h
    tickRiseMs: 10,              // and how much more it may be than in hours 1 to 3 after the boot
    bootSettleSeconds: 120,      // files written up to this long after the server is up are the boot's own
    pictureMaxDelayMinutes: 20,  // a startup picture taken later than this after the start does not count
    flagDir: '.reboot-needed',
    // Places that load at a boot, under the server dir. <level> is level-name of server.properties.
    loadDirs: ['mods', 'coremods', 'plugins', 'libraries', 'config', 'defaultconfigs', 'kubejs', 'scripts',
        'groovy', 'resources', 'datapacks', 'openloader', 'global_packs', 'moonlight-global-datapacks',
        'patchouli_books', 'structures', 'resourcepacks', 'tacz', '<level>/datapacks', '<level>/serverconfig'],
    // Regexes of paths that a running server writes itself; added to OWN_WRITES.
    ignoreFiles: [],
    maxDirs: 1500,               // more folders than this = no answer
    listConcurrency: 4,
    maxMinutes: 10,              // budget for all servers of one run; servers left over reboot
};

/** Files a running server writes itself, found on the live servers 2026-12-23. */
const OWN_WRITES = [
    '^(usercache|usernamecache)\\.json$',
    '^database\\.db(-shm|-wal)?$',
    '^config/biforesting/op-journal\\.json$',
    '^config/worldedit/sessions/',
    '^config/spark/(tmp|tmp-client)/',
    '(^|/)\\.?cache/',
    '\\.(log|sparkprofile)$',
];

/** Files in the server dir itself that a start reads. */
const ROOT_FILES = /\.(jar|sh|bat|args|properties|txt|json5?|toml|cfg|ya?ml|conf|ini|js|xml)$/i;

/** The exporter repeats a server's last numbers while it is down. This one tells how old they are. */
const LAST_SAMPLE = 'biforesting_last_sample_timestamp_seconds';
const SAMPLE_MAX_AGE_MS = 3 * 60 * 1000;

const OLD_POOL = 'pool=~".*(Old|Tenured|tenured|ZHeap|ZGC).*"';

/** The config with defaults. A value of the wrong type gives the default, a broken regex is left out. */
function config(raw = {}) {
    const cfg = { ...DEFAULTS, ...(raw || {}) };
    for (const [key, value] of Object.entries(DEFAULTS)) {
        const right = Array.isArray(value) ? Array.isArray(cfg[key])
            : typeof value === 'number' ? Number.isFinite(cfg[key])
                : cfg[key] !== null && typeof cfg[key] === typeof value;
        if (!right) cfg[key] = value;
    }
    cfg.ignore = [...OWN_WRITES, ...cfg.ignoreFiles].flatMap(source => {
        try { return [new RegExp(source)]; } catch (_) { return []; }
    });
    return cfg;
}

/** Days between two daily reboots. Anything that is not a number above 1 gives 1. */
function limitFor(serverId, cfg) {
    const days = Number(cfg.limitDays[serverId]);
    return Number.isFinite(days) && days > 1 ? days : 1;
}

// --- Prometheus ---

async function prom(cfg, endpoint, params, deps = {}) {
    const get = deps.get || axios.get;
    const url = `${String(cfg.prometheusUrl).replace(/\/$/, '')}/api/v1/${endpoint}`;
    const token = process.env.PROMETHEUS_RO_TOKEN;
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const response = await get(url, { params, headers, timeout: 30000 });
    const body = response && response.data;
    if (!body || body.status !== 'success' || !body.data || !Array.isArray(body.data.result)) {
        throw new Error(`Prometheus answered ${body && body.status ? body.status : 'nothing usable'}`);
    }
    return body.data.result;
}

/** label value -> number. A label with two series has no clear value and is left out. */
function byLabel(vector, label) {
    const out = new Map();
    const twice = new Set();
    for (const series of vector) {
        const key = series.metric && series.metric[label];
        const value = Number(series.value && series.value[1]);
        if (!key || !Number.isFinite(value)) continue;
        if (out.has(key)) twice.add(key);
        out.set(key, value);
    }
    twice.forEach(key => out.delete(key));
    return out;
}

const floorQuery = (selector, range) => `sum by (instance) (min_over_time(jvm_memory_pool_bytes_used{job="mc",${OLD_POOL}${selector}}[${range}]))`;
// A JVM without a known old generation pool: the lowest use of the whole heap, which is never below it
const heapQuery = (selector, range) => `sum by (instance) (min_over_time(jvm_memory_bytes_used{job="mc",area="heap"${selector}}[${range}]))`;

/** The numbers of every server that one query each can give. */
async function fetchMetrics(cfg, atMs, deps = {}) {
    const q = (query) => prom(cfg, 'query', { query, time: Math.floor(atMs / 1000) }, deps);
    const [players, start, heapMax, floor, heapFloor, tick, seen] = await Promise.all([
        q('biforesting_players'),
        q('process_start_time_seconds{job="mc"}'),
        q('jvm_memory_bytes_max{job="mc",area="heap"}'),
        q(`max_over_time((${floorQuery('', '30m')})[3h:30m])`),
        q(`max_over_time((${heapQuery('', '30m')})[3h:30m])`),
        q('avg_over_time(biforesting_mspt_ms[2h])'),
        q(LAST_SAMPLE),
    ]);
    const instanceOf = new Map();
    for (const series of players) {
        const { server_id: id, instance } = series.metric || {};
        if (id && instance) instanceOf.set(id, instanceOf.has(id) && instanceOf.get(id) !== instance ? null : instance);
    }
    return {
        instanceOf,
        start: byLabel(start, 'instance'),
        heapMax: byLabel(heapMax, 'instance'),
        floor: byLabel(floor, 'instance'),
        heapFloor: byLabel(heapFloor, 'instance'),
        tick: byLabel(tick, 'server_id'),
        seen: byLabel(seen, 'server_id'),
    };
}

// --- the startup picture ---

const sha = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

/**
 * Hashes of the panel settings a container start reads. Hashes, because variables hold tokens.
 * @param {object} details The client API's server attributes (pterodactyl.getServerDetails).
 */
function startupPicture(details) {
    const rel = (details && details.relationships) || {};
    const list = (name) => {
        if (!rel[name] || !Array.isArray(rel[name].data)) throw new Error(`the panel gave no ${name}`);
        return rel[name].data.map(entry => entry.attributes);
    };
    if (typeof details.invocation !== 'string' || !details.docker_image || !details.limits) {
        throw new Error('the panel gave no startup, image or limits');
    }
    return {
        'startup command': sha(details.invocation),
        'docker image': sha(details.docker_image),
        'memory, CPU or disk limits': sha(Object.entries(details.limits).sort()),
        ports: sha(list('allocations').map(a => `${a.ip}:${a.port}${a.is_default ? ' default' : ''}`).sort()),
        variables: sha(list('variables').map(v => `${v.env_variable}=${v.server_value}`).sort()),
    };
}

/** The picture file, { "<serverId>": { containerStart, takenAt, parts } }; {} when there is none. */
function readPictures(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch (_) {
        return {};
    }
}

function writePictures(file, pictures) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(pictures, null, 1));
    fs.renameSync(`${file}.tmp`, file);
}

const PICTURE_FILE = path.join(__dirname, '..', '.cache', 'skip-reboots.json');
/** Two readings of one container start differ by the panel's rounding and cache. */
const SAME_START_MS = 2 * 60 * 1000;

/** The container start from the panel, or an error when the server does not run. */
async function containerStart(serverId, ctx) {
    const status = await ctx.panel.getStatus(serverId);
    const attributes = (status && status.attributes) || {};
    const uptime = attributes.resources && attributes.resources.uptime;
    if (attributes.current_state !== 'running') throw new Error(`the panel says ${attributes.current_state || 'nothing'}`);
    if (typeof uptime !== 'number' || uptime <= 0) throw new Error('the panel gave no uptime');
    return ctx.now() - uptime;
}

/**
 * Takes the startup picture of each server with a limit above 1 that started since its last
 * picture. Runs every few minutes, so the picture is from right after the start.
 */
async function takePictures(servers, cfg, ctx) {
    const pictures = readPictures(ctx.pictureFile);
    let changed = false;
    for (const server of servers.filter(s => limitFor(s.serverId, cfg) > 1)) {
        try {
            const start = await containerStart(server.serverId, ctx);
            const known = pictures[server.serverId];
            if (known && Math.abs(known.containerStart - start) < SAME_START_MS) continue;
            const parts = startupPicture(await ctx.panel.getServerDetails(server.serverId));
            pictures[server.serverId] = { containerStart: Math.round(start), takenAt: ctx.now(), parts };
            changed = true;
        } catch (error) {
            ctx.log.debug('SkipReboots', `[${server.name || server.tag}] no startup picture: ${error.message}`);
        }
    }
    if (changed) writePictures(ctx.pictureFile, pictures);
}

// --- files ---

/** Newest of the change times of a panel listing entry. ctime catches a file moved in with an old mtime. */
function touchedAt(entry) {
    const times = [entry.modified_at, entry.created_at].map(t => Date.parse(t));
    if (times.some(t => !Number.isFinite(t))) throw new Error(`${entry.name} has no time in the listing`);
    return Math.max(...times);
}

/** level-name of server.properties. The file is there on every server, so a failed read is no answer. */
async function levelName(serverId, ctx) {
    const raw = await ctx.panel.readFileOnce(serverId, 'server.properties');
    if (!raw) throw new Error('server.properties not readable');
    const match = /^level-name=(.*)$/m.exec(raw.toString('utf8'));
    return (match && match[1].trim().replace(/^\.?\/+|\/+$/g, '')) || 'world';
}

/**
 * Walks the load places over the panel listing.
 * A jar counts as changed from the start of the JVM on. Any other file, and a folder whose entries
 * changed (a file added, removed or renamed), counts from settledAt on.
 * @returns {Promise<{files: number, dirs: number, changed: string[], other: string[]}>} other: folders
 *   in the server dir that are not looked at.
 */
async function changedFiles(serverId, { bootAt, settledAt }, cfg, ctx, deadline = Infinity) {
    const level = await levelName(serverId, ctx);
    const wanted = cfg.loadDirs.map(d => d.replace('<level>', level));
    const root = await ctx.panel.listFilesOnce(serverId, '/');
    const changed = [];
    let files = 0;
    let dirs = 0;
    const ignored = (rel) => cfg.ignore.some(re => re.test(rel));
    const checkFile = (entry, rel) => {
        if (ignored(rel)) return;
        files++;
        if (touchedAt(entry) > (/\.jar$/i.test(rel) ? bootAt : settledAt)) changed.push(rel);
    };

    root.filter(e => e.is_file && ROOT_FILES.test(e.name)).forEach(e => checkFile(e, e.name));
    const rootDirs = new Set(root.filter(e => !e.is_file).map(e => e.name));
    const queue = [];
    for (const dir of wanted) {
        const parts = dir.split('/');
        if (!rootDirs.has(parts[0])) continue;
        if (parts.length === 1) { queue.push(dir); continue; }
        const parent = await ctx.panel.listFilesOnce(serverId, '/' + parts.slice(0, -1).join('/'));
        if (parent.some(e => !e.is_file && e.name === parts[parts.length - 1])) queue.push(dir);
    }
    root.filter(e => !e.is_file && queue.includes(e.name)).forEach(e => {
        if (Date.parse(e.modified_at) > settledAt) changed.push(`${e.name}/`);
    });

    while (queue.length) {
        const batch = queue.splice(0, Math.max(1, cfg.listConcurrency));
        dirs += batch.length;
        if (dirs > cfg.maxDirs) throw new Error(`more than ${cfg.maxDirs} folders`);
        if (ctx.now() > deadline) throw new Error('the file check ran out of time');
        const listings = await Promise.all(batch.map(dir => ctx.panel.listFilesOnce(serverId, '/' + dir)));
        batch.forEach((dir, i) => listings[i].forEach(entry => {
            const rel = `${dir}/${entry.name}`;
            if (entry.is_file) { checkFile(entry, rel); return; }
            if (ignored(`${rel}/`)) return;
            if (!(Date.parse(entry.modified_at) <= settledAt)) changed.push(`${rel}/`);
            queue.push(rel);
        }));
    }

    const top = new Set(wanted.map(d => d.split('/')[0]));
    const other = [...rootDirs].filter(d => !top.has(d) && d !== cfg.flagDir).sort();
    return { files, dirs, changed: changed.sort(), other };
}

/** The flags that ask for the next reboot: "job: reason". */
async function openFlags(serverId, since, cfg, ctx) {
    const root = await ctx.panel.listFilesOnce(serverId, '/');
    if (!root.some(e => !e.is_file && e.name === cfg.flagDir)) return [];
    const open = (await ctx.panel.listFilesOnce(serverId, '/' + cfg.flagDir)).filter(entry => {
        if (!entry.is_file) return false;
        // mtime alone: Wings changes the owner of every file at a start, and that moves the ctime
        return /\.keep$/.test(entry.name) || !(Date.parse(entry.modified_at) <= since);
    });
    const out = [];
    for (const entry of open) {
        const raw = await ctx.panel.readFileOnce(serverId, `${cfg.flagDir}/${entry.name}`).catch(() => null);
        const reason = raw ? raw.toString('utf8').split('\n')[0].trim().slice(0, 160) : '';
        out.push(reason ? `${entry.name}: ${reason}` : entry.name);
    }
    return out;
}

// --- the checks ---

const gb = (bytes) => (bytes / 2 ** 30).toFixed(1);
const hours = (ms) => (ms / HOUR).toFixed(1);

function jobMatches(job, server) {
    if (job.instanceServerId) return job.instanceServerId === server.serverId;
    return job.serverId === server.serverId || (!!server.tag && [job.serverTag, job.tag].includes(server.tag));
}

/**
 * The checks in order, cheap ones first. Each returns { ok, text }; a throw is "no answer".
 * run holds what earlier checks found: containerAt, bootAt, instance.
 */
const CHECKS = {
    async boot(server, run, cfg, ctx) {
        run.containerAt = await containerStart(server.serverId, ctx);
        if (await ctx.supervisor.current(server.serverId)) {
            return { ok: false, text: 'starts through the standby supervisor, which this rule does not cover' };
        }
        const metrics = await ctx.metrics();
        const instance = metrics.instanceOf.get(server.serverId);
        const start = instance && metrics.start.get(instance);
        if (!start) throw new Error('no JVM start time in Prometheus');
        const bootAt = start * 1000;
        if (bootAt < run.containerAt - SAME_START_MS || bootAt > ctx.now()) {
            throw new Error('the JVM start time and the panel uptime do not fit together');
        }
        run.instance = instance;
        run.bootAt = bootAt;
        const age = ctx.now() - bootAt;
        const limit = limitFor(server.serverId, cfg);
        return {
            ok: age + DAY <= limit * DAY + cfg.graceHours * HOUR,
            text: `up ${hours(age)} h, limit ${limit} days`,
        };
    },

    async jobs(server, run, cfg, ctx) {
        const mine = (await ctx.jobs()).filter(job => jobMatches(job, server));
        return mine.length
            ? { ok: false, text: `active job: ${[...new Set(mine.map(job => job.type))].join(', ')}` }
            : { ok: true, text: 'no active job' };
    },

    async flags(server, run, cfg, ctx) {
        if (!run.bootAt) throw new Error('boot time unknown');
        // The panel uptime is up to 20 s old, so the JVM start is the better mark; a JVM that restarted
        // inside its container is younger than the stop a watcher waits for
        const flags = await openFlags(server.serverId, Math.min(run.containerAt, run.bootAt), cfg, ctx);
        return flags.length ? { ok: false, text: `flagged: ${flags.join('; ')}` } : { ok: true, text: 'no flag' };
    },

    async startup(server, run, cfg, ctx) {
        if (!run.containerAt) throw new Error('boot time unknown');
        const picture = readPictures(ctx.pictureFile)[server.serverId];
        if (!picture || Math.abs(picture.containerStart - run.containerAt) >= SAME_START_MS) {
            throw new Error('no startup picture of this start');
        }
        const delay = picture.takenAt - picture.containerStart;
        if (delay > cfg.pictureMaxDelayMinutes * 60000) {
            throw new Error(`the startup picture is from ${Math.round(delay / 60000)} min after the start`);
        }
        const now = startupPicture(await ctx.panel.getServerDetails(server.serverId));
        const waiting = Object.keys(now).filter(part => now[part] !== picture.parts[part]);
        return waiting.length
            ? { ok: false, text: `changed in the panel since the start: ${waiting.join(', ')}` }
            : { ok: true, text: 'panel settings as at the start' };
    },

    async heap(server, run, cfg, ctx) {
        if (!run.bootAt) throw new Error('boot time unknown');
        const metrics = await ctx.metrics();
        const max = metrics.heapMax.get(run.instance);
        const old = metrics.floor.has(run.instance);
        const late = (old ? metrics.floor : metrics.heapFloor).get(run.instance);
        if (!max || !late) throw new Error('no heap numbers in Prometheus');
        // Hours 1 to 4 after the boot against the last 3 h
        const days = (ctx.now() - 1.5 * HOUR - (run.bootAt + 2.5 * HOUR)) / DAY;
        if (days < 0.1) throw new Error('up too short to see the heap grow');
        const selector = `,instance="${run.instance}"`;
        const early = byLabel(await ctx.query((old ? floorQuery : heapQuery)(selector, '3h'), run.bootAt + 4 * HOUR), 'instance').get(run.instance);
        if (!early) throw new Error('no heap numbers from after the boot');
        const growth = Math.max(0, late - early) / days;
        return {
            ok: late + growth <= max * cfg.heapMaxPercent / 100,
            text: `heap floor ${gb(late)} of ${gb(max)} GB, +${gb(growth)} GB a day`,
        };
    },

    async tick(server, run, cfg, ctx) {
        if (!run.bootAt) throw new Error('boot time unknown');
        const metrics = await ctx.metrics();
        if (!(ctx.now() - metrics.seen.get(server.serverId) * 1000 <= SAMPLE_MAX_AGE_MS)) throw new Error('the last tick sample is old');
        const late = metrics.tick.get(server.serverId);
        const query = `avg_over_time(biforesting_mspt_ms{server_id="${server.serverId}"}[2h])`;
        const early = byLabel(await ctx.query(query, run.bootAt + 3 * HOUR), 'server_id').get(server.serverId);
        if (!(late > 0) || !(early > 0)) throw new Error('no tick time in Prometheus');
        return {
            ok: late <= cfg.tickMaxMs && late - early <= cfg.tickRiseMs,
            text: `tick ${late.toFixed(1)} ms, ${early.toFixed(1)} after the boot`,
        };
    },

    async files(server, run, cfg, ctx) {
        if (!run.bootAt) throw new Error('boot time unknown');
        const upAt = await ctx.firstTick(server.serverId, run.bootAt);
        if (!upAt) throw new Error('no first tick after the boot in Prometheus');
        const settledAt = upAt + cfg.bootSettleSeconds * 1000;
        const found = await changedFiles(server.serverId, { bootAt: run.bootAt, settledAt }, cfg, ctx, run.deadline);
        run.other = found.other;
        if (!found.files) throw new Error('no files found');
        const some = found.changed.slice(0, 5).join(', ');
        return found.changed.length
            ? { ok: false, text: `${found.changed.length} changed since the boot: ${some}${found.changed.length > 5 ? ', ...' : ''}` }
            : { ok: true, text: `${found.files} files in ${found.dirs} folders unchanged since the boot` };
    },
};

/**
 * The verdict for one server.
 * @param {boolean} [opts.all] Run every check, for a dry run. Else the first failed check ends it.
 * @returns {Promise<{serverId, tag, name, limit, skip: boolean, checks: Array<{name, ok, text}>, other: string[]}>}
 */
async function evaluate(server, cfg, ctx, opts = {}) {
    const limit = limitFor(server.serverId, cfg);
    const verdict = { serverId: server.serverId, tag: server.tag || null, name: server.name || server.tag || server.serverId, limit, skip: false, checks: [], other: [] };
    if (limit <= 1) {
        verdict.checks.push({ name: 'limit', ok: false, text: 'limit 1 day' });
        return verdict;
    }
    const run = { deadline: opts.deadline || Infinity };
    for (const [name, check] of Object.entries(CHECKS)) {
        let result;
        if (ctx.now() > run.deadline) {
            result = { ok: false, text: 'no answer (out of time)' };
        } else {
            try {
                result = await check(server, run, cfg, ctx);
            } catch (error) {
                result = { ok: false, text: `no answer (${name}: ${error.message})` };
            }
        }
        verdict.checks.push({ name, ok: result.ok === true, text: result.text });
        if (!result.ok && !opts.all) break;
    }
    verdict.other = run.other || [];
    verdict.skip = verdict.checks.length === Object.keys(CHECKS).length && verdict.checks.every(c => c.ok);
    return verdict;
}

/** The verdicts for a list of servers, one server after the other, inside cfg.maxMinutes. */
async function decide(servers, cfg, ctx, opts = {}) {
    const deadline = ctx.now() + cfg.maxMinutes * 60000;
    const verdicts = [];
    for (const server of servers) verdicts.push(await evaluate(server, cfg, ctx, { ...opts, deadline }));
    return verdicts;
}

/** One line: what happens to the daily reboot and why. */
function format(verdict) {
    const who = `[${verdict.name}]`;
    if (verdict.skip) return `${who} Daily reboot skipped: ${verdict.checks.map(c => c.text).join('; ')}`;
    return `${who} Daily reboot as usual: ${verdict.checks.filter(c => !c.ok).map(c => c.text).join('; ')}`;
}

/**
 * The services the checks read. Every query of one run is made once (metrics, jobs).
 * @param {object} [deps] Replacements for tests and the dry run: panel, supervisor, mongo, get, now, pictureFile, log.
 */
function context(cfg, deps = {}) {
    const once = (fn) => { let p = null; return () => (p = p || fn()); };
    const httpDeps = { get: deps.get };
    const jobs = async () => {
        const db = deps.mongo || require('./mongo');
        const lists = await Promise.all(['scheduled_reboot', 'end_reset'].map(type => db.getActiveScheduleJobs(type)));
        return lists.flat();
    };
    const now = deps.now || Date.now;
    return {
        panel: deps.panel || require('./pterodactyl'),
        supervisor: deps.supervisor || require('./supervisorState'),
        log: deps.log || require('./sessionLogger'),
        now,
        pictureFile: deps.pictureFile || PICTURE_FILE,
        jobs: once(jobs),
        metrics: once(() => fetchMetrics(cfg, now(), httpDeps)),
        query: (query, atMs) => prom(cfg, 'query', { query, time: Math.floor(atMs / 1000) }, httpDeps),
        /** Time of the first tick sample the new JVM sent, within 30 min of its start, or null. */
        firstTick: async (serverId, bootAt) => {
            const start = Math.ceil(bootAt / 1000);
            const result = await prom(cfg, 'query_range', {
                query: `${LAST_SAMPLE}{server_id="${serverId}"}`, start, end: start + 1800, step: 15,
            }, httpDeps);
            const times = result.flatMap(series => (series.values || []).map(v => Number(v[1]))).filter(t => t > start);
            return times.length ? Math.min(...times) * 1000 : null;
        },
    };
}

module.exports = {
    DEFAULTS,
    PICTURE_FILE,
    config,
    limitFor,
    startupPicture,
    readPictures,
    takePictures,
    changedFiles,
    openFlags,
    evaluate,
    decide,
    format,
    context,
};
