/*
 * "This server needs its next reboot", for tools that reach the server over the panel. Writes the
 * flag file .reboot-needed/<job> into the server dir; the skip rule (modules/skipReboots) then lets
 * the next daily reboot run. On a node use scripts/reboot-needed.sh.
 *
 * Usage (from the repo root):
 *   node scripts/reboot-needed.js <serverId> <job> "<reason>" [--keep]
 *   node scripts/reboot-needed.js --list <serverId>
 *   node scripts/reboot-needed.js --clear <serverId> <job>
 *
 * The flag counts until the server's next boot, then it is done; nobody has to remove it. With
 * --keep (file name <job>.keep) it counts at every boot until --clear. Use --keep for a job that
 * can let a stop pass, like a watcher that waits for a GO file.
 */

const { DEFAULTS } = require('../modules/skipReboots');
const pterodactyl = require('../modules/pterodactyl');

const DIR = DEFAULTS.flagDir;

function usage(message) {
    console.error(`${message}\nusage: node scripts/reboot-needed.js <serverId> <job> "<reason>" [--keep] | --list <serverId> | --clear <serverId> <job>`);
    process.exit(2);
}

/** The flags in the server dir; [] when there is no flag folder. */
async function flags(serverId) {
    const root = await pterodactyl.listFilesOnce(serverId, '/');
    return root.some(e => e.name === DIR && !e.is_file) ? pterodactyl.listFilesOnce(serverId, `/${DIR}`) : [];
}

async function main() {
    const argv = process.argv.slice(2);
    const mode = ['--list', '--clear'].includes(argv[0]) ? argv.shift() : '--set';
    const keep = argv.includes('--keep');
    const [serverId, job, reason] = argv.filter(a => a !== '--keep');
    if (!/^[0-9a-f]{8}$/.test(serverId || '')) usage('The server id has 8 hex characters.');
    if (mode === '--list') {
        for (const f of await flags(serverId)) console.log(`${f.modified_at} ${f.name}`);
        return;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job || '')) usage('The job name may hold letters, digits, dot, dash and underscore.');
    if (mode === '--clear') {
        const names = (await flags(serverId)).map(f => f.name).filter(n => n === job || n === `${job}.keep`);
        if (names.length && !(await pterodactyl.deleteFile(serverId, names, `/${DIR}`))) throw new Error('the panel did not delete the flag');
        console.log(names.length ? `cleared ${names.join(', ')}` : 'no such flag');
        return;
    }
    if (!reason) usage('Give the reason.');
    const name = keep ? `${job}.keep` : job;
    await pterodactyl.writeFile(serverId, `${DIR}/${name}`, `${reason.replace(/\s+/g, ' ')}\n`);
    if (!(await flags(serverId)).some(f => f.name === name)) throw new Error('the flag is not in the listing');
    console.log(`flagged ${DIR}/${name}`);
}

main().then(() => process.exit(0), error => {
    console.error(error.message);
    process.exit(1);
});
