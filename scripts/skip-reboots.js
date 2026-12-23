/*
 * Dry run of the skip rule (modules/skipReboots): what happens to each server's daily reboot today,
 * and why. It writes nothing: no Mongo, no panel, no startup picture.
 *
 * Usage (from the repo root):
 *   node scripts/skip-reboots.js [--only <tag or serverId>,...] [--limit <days>]
 *       [--prom http://127.0.0.1:9090] [--pictures <file>]
 *
 * Limits come from config.json scheduler.rebootScheduler.skipReboots.limitDays. --limit tries one
 * limit for every server shown. Every check runs, also after one has failed. The startup pictures
 * are on the updater's own disk (.cache/skip-reboots.json), so elsewhere that check has no answer.
 */

const skipReboots = require('../modules/skipReboots');
const sessionLogger = require('../modules/sessionLogger');

const MIN_UPTIME_HOURS = 6; // rebootScheduler.triggerRebootSequence

function parseArgs(argv) {
    const args = {};
    const names = { '--only': 'only', '--limit': 'limit', '--prom': 'prom', '--pictures': 'pictures' };
    for (let i = 0; i < argv.length; i += 2) {
        if (!names[argv[i]] || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
        args[names[argv[i]]] = argv[i + 1];
    }
    return args;
}

function configured() {
    try {
        return require('../config/config.json').scheduler.rebootScheduler.skipReboots || {};
    } catch (_) {
        return {};
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const raw = { ...configured() };
    if (args.prom) raw.prometheusUrl = args.prom;

    // Keep stdout to the verdicts
    sessionLogger.info = () => {};
    sessionLogger.debug = () => {};
    const rebootScheduler = require('../schedulers/rebootScheduler');

    const only = args.only ? args.only.split(',') : null;
    const servers = (await require('../modules/yggdrasil').getServers())
        .filter(s => s && s.serverId && rebootScheduler.shouldRebootServer(s))
        .filter(s => !only || only.includes(s.tag) || only.includes(s.serverId));
    if (args.limit) raw.limitDays = Object.fromEntries(servers.map(s => [s.serverId, Number(args.limit)]));

    const cfg = skipReboots.config(raw);
    const ctx = skipReboots.context(cfg, args.pictures ? { pictureFile: args.pictures } : {});
    console.log(`Skip rule: ${cfg.enabled ? (cfg.dryRun ? 'on as a dry run, every server reboots' : 'on') : 'off, every server reboots'}. With it on:`);
    const verdicts = await skipReboots.decide(servers, cfg, ctx, { all: true });
    for (const verdict of verdicts) {
        const uptime = await rebootScheduler.getConfirmedUptimeHours(verdict.serverId);
        console.log(skipReboots.format(verdict));
        if (uptime !== null && uptime < MIN_UPTIME_HOURS) {
            console.log(`    up ${uptime} h now: the daily run leaves a server under ${MIN_UPTIME_HOURS} h alone anyway`);
        }
        if (verdict.limit > 1) {
            verdict.checks.forEach(c => console.log(`    ${c.ok ? 'ok ' : 'NO '} ${c.name}: ${c.text}`));
            console.log(`    not looked at: ${verdict.leftOut.join(', ') || 'nothing'}`);
        }
    }
    console.log(skipReboots.summary(verdicts.filter(v => v.limit > 1)));
}

main().then(() => process.exit(0), error => {
    console.error(error.message);
    process.exit(1);
});
