/*
 * File: updateManager.js
 * Project: valhalla-updater
 * File Created: Saturday, 11th May 2024 3:52:12 pm
 * Author: flaasz
 * -----
 * Last Modified: Thursday, 25th July 2024 5:56:15 pm
 * Modified By: flaasz
 * -----
 * Copyright 2024 flaasz
 */

const fs = require('fs');
const path = require('path');
const {
    decompress,
    compressDirectory
} = require('../modules/compressor');
const comparator = require('../modules/comparator');
const merger = require('../modules/merger');
const {
    sleep,
    checkMods,
    getVersion,
    rmRecursive
} = require('../modules/functions');
const curseforge = require('../modules/curseforge');
const githubServerPack = require('../modules/githubServerPack');
const cfClientServerPack = require('../modules/cfClientServerPack');
const {
    download,
    downloadList,
    upload
} = require('../modules/downloader');
const textMerge = require('../modules/textMerge');
const modloader = require('../modules/modloader');
const patchedJars = require('../modules/patchedJars');
const pterodactyl = require('../modules/pterodactyl');
const supervisorState = require('../modules/supervisorState');
const unpacker = require('../modules/unpacker');
const {
    unpack
} = unpacker;
const modpacksch = require('../modules/modpacksch');
const {
    alertScheduledUpdate,
    updateMessage
} = require('../config/messages.json');
const yggdrasil = require('../modules/yggdrasil');
const {
    sendWebhook
} = require('../discord/webhook');
const manifest = require('../modules/manifest');
const perInstanceFiles = require('../modules/perInstanceFiles');
const notices = require('../modules/notices');
const playerSync = require('../modules/playerSync');
const secondSave = require('../modules/secondSave');
const sessionLogger = require('../modules/sessionLogger');
const {
    active,
    announcementChannelId,
    staffChannelId
} = require("../config/config.json").discord;


/*  REFERENCE  */
let newpack = {
    //_id: new ObjectId('6638d513fb984056c222f480'),
    hostname: '',
    port: 10004,
    tag: 'ske',
    desc: '',
    discord_role_id: '',
    name: 'FTB Skies Expert',
    server_version: '1.19.2',
    modpack_version: '1.8.1',
    genre: '',
    early_access: false,
    color: 'blue',
    serverId: 'asdadas',
    image: '',
    rtp_max_range: '10000',
    rtp_min_range: '250',
    modpackID: 117,
    fileID: 11927,
    rtp_cooldown: '600',
    newestFileID: 11927,
    platform: 'feedthebeast',
    requiresUpdate: false
};
/*  REFERENCE  */


/* ---------- multi-instance helpers ----------
 *
 * Packs can be served by several Pterodactyl instances sharing one mongo tag (il2, pri,
 * mg2, gto). Those instances legitimately differ - ports, backup destination, metrics
 * port, admin-added scripts - so each one is backed up, merged and deployed from its OWN
 * files. Nothing is enumerated: an instance's files simply never enter another instance's
 * merge. See modules/perInstanceFiles for the narrow force-protect layer on top.
 */

/**
 * Where an instance's own backup archive lives. Kept per serverId so /restore can put
 * each instance back to its own state instead of the first instance's.
 */
function instanceVaultPath(tag, serverId, vaultFileName) {
    return `./vault/${tag}/instances/${serverId}/${vaultFileName}`;
}

// Discord rejects a message edit over this; the progress log grows with every instance.
const DISCORD_MESSAGE_LIMIT = 2000;

/**
 * Edits the progress message without ever being able to abort the update.
 *
 * Two failure modes, both of which used to land between the last deploy and the database
 * write - i.e. every instance updated, mongo still on the old version:
 * long logs (several instances plus a cross-instance diff pass 2000 characters), and
 * Discord simply being down. The head is dropped rather than the tail because the tail
 * carries the current step and any FAILED markers.
 */
async function editProgress(message, content) {
    let text = content;
    if (text.length > DISCORD_MESSAGE_LIMIT) {
        const notice = "*[earlier progress trimmed]*\n";
        text = notice + text.slice(text.length - (DISCORD_MESSAGE_LIMIT - notice.length));
    }
    try {
        await message.edit(text);
    } catch (error) {
        sessionLogger.warn('UpdateManager', `Could not update the progress message: ${error.message}`);
    }
}

/**
 * Looks for one file on the panel, retrying before believing it is absent.
 *
 * pterodactyl.listFiles returns [] on any API error, which is indistinguishable from an
 * empty directory, and every caller here treats "missing" as a reason to abort a deploy -
 * so a single panel hiccup would fail an instance that is actually fine.
 * @returns {Object|null} The file entry, or null if it never showed up.
 */
async function findRemoteFile(client, serverId, fileName, attempts = 3, directory = "/") {
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await sleep(2000);
        // is_file may be absent on older panels - only an explicit false rules an entry out
        const entry = (await client.listFiles(serverId, directory)).find(e => e.name === fileName && e.is_file !== false);
        if (entry) return entry;
    }
    return null;
}

/**
 * Waits for the panel to actually unpack the deployed archive.
 *
 * pterodactyl.decompressFile logs and swallows its errors, so a panel 500 is
 * indistinguishable from success at the call site - and by then the server directory has
 * already been deleted. Without this the run would go on to delete the uploaded zip, report
 * the instance as deployed, start it and advance the database, leaving an empty server.
 * @param {Array} expected Top-level names the archive must produce.
 * @returns {Array} Names still missing after the last attempt - empty means unpacked.
 */
async function awaitDecompressed(client, serverId, expected, attempts = 5) {
    let missing = expected;
    for (let attempt = 0; attempt < attempts && missing.length > 0; attempt++) {
        // Checked before sleeping: the panel unpacks synchronously, the retries are for
        // the case where it does not rather than a delay every deploy has to pay
        if (attempt > 0) await sleep(2000);
        const listed = new Set((await client.listFiles(serverId)).map(entry => entry.name));
        missing = expected.filter(name => !listed.has(name));
    }
    return missing;
}

/** How long the boot watch waits before calling an instance stuck. Big 1.7.10 packs can take 10+ minutes from container start to "running". */
const BOOT_WATCH_TIMEOUT_MS = 20 * 60 * 1000;
/** Panel state poll cadence during the boot watch. */
const BOOT_WATCH_POLL_MS = 15 * 1000;
/** Online->offline flaps (wings crash-recovery cycles) before the instance is declared crash-looping. E2E 2026-08-14 cycled four times in four minutes. */
const BOOT_WATCH_MAX_FLAPS = 2;

/**
 * Watches one started instance until the panel reports it running, crash-looping, or the
 * deadline passes. A server whose JVM dies during mod loading flaps starting->offline as
 * wings crash-recovery retries it; flap-counting fails that fast, so a broken deploy is
 * reported in minutes instead of the full timeout.
 * @param {Object} deps Injectable for tests - getStatus returns {attributes:{current_state}}.
 * @returns {string|null} The failure reason, or null when the instance came up.
 */
async function verifyBooted(serverId, deps = {}, deadline = BOOT_WATCH_TIMEOUT_MS) {
    const getStatus = deps.getStatus || ((sid) => pterodactyl.getStatus(sid));
    const sleepFn = deps.sleep || sleep;
    const now = deps.now || Date.now;
    const startedAt = now();
    let flaps = 0;
    let lastState = null;
    while (now() - startedAt < deadline) {
        let state = 'unknown';
        try {
            state = (await getStatus(serverId)).attributes.current_state || 'unknown';
        } catch (error) {
            sessionLogger.warn('UpdateManager', `Boot watch could not read ${serverId}: ${error.message}`);
        }
        if (state === 'running') return null;
        if (state === 'offline' && lastState && lastState !== 'offline') {
            flaps++;
            if (flaps >= BOOT_WATCH_MAX_FLAPS) {
                sessionLogger.error('UpdateManager', `${serverId} crash-loops after the deploy (${flaps} offline flaps)`);
                return 'crash-looping';
            }
        }
        lastState = state;
        await sleepFn(BOOT_WATCH_POLL_MS);
    }
    sessionLogger.error('UpdateManager', `${serverId} never reported "running" within ${Math.round(deadline / 60000)}m of the deploy (state: ${lastState || 'unknown'})`);
    return 'stuck';
}

/**
 * Starts the instances that are safe to boot, without being able to abort the run.
 *
 * sendPowerAction rethrows once its retries are exhausted, and every caller sits between
 * the last deploy and the tag-wide database write - so a panel hiccup starting the second
 * of three instances used to leave every instance updated on disk and mongo still claiming
 * the old version. Sending "start" also proves nothing about the boot itself: E2E 2026-08-14
 * crash-looped on a wings unpack-permission bug for 30+ minutes while the run reported
 * success, because the signal had gone through. Ids that never reach "running" (or flap)
 * go into the report exactly like ids the panel refused, so the files-updated warning stays
 * accurate. An instance that will not start is a thing to report, not to roll back.
 * @returns {Array} Ids that did not come up (send failed, crash-looped, or timed out).
 */
async function startInstances(allServerIds, skip = []) {
    const notStarted = [];
    const started = [];
    for (const sid of allServerIds) {
        if (skip.includes(sid)) continue;
        try {
            await pterodactyl.sendPowerAction(sid, "start");
            started.push(sid);
        } catch (error) {
            sessionLogger.error('UpdateManager', `Could not start ${sid}:`, error.message);
            notStarted.push(sid);
        }
    }
    // All running instances share the same clock - watching them in parallel means one slow
    // boot does not push a fast neighbour's crash detection past the wing's retry cadence.
    const failures = await Promise.all(started.map(sid => verifyBooted(sid)));
    started.forEach((sid, i) => {
        if (failures[i]) notStarted.push(sid);
    });
    return notStarted;
}

const UPDATE_STOP_GRACE_SECONDS = 90;

/**
 * Seconds an instance gets for its stop in an update or restore before it is killed once idle.
 * config.json, scheduler.rebootScheduler.playerAlerts: updateStopGraceSecondsByServer
 * { serverId: seconds } for single servers, else updateStopGraceSeconds, else 90. 0, a text or an
 * unknown id is passed over. Do not set null or "": initializer.js then refuses to start.
 * Reboots and stop-only jobs have their own, stopGraceSeconds.
 */
function updateStopGraceSeconds(serverId) {
    const alerts = require('../config/config.json').scheduler?.rebootScheduler?.playerAlerts || {};
    const own = alerts.updateStopGraceSecondsByServer?.[serverId];
    return [own, alerts.updateStopGraceSeconds].find(value => typeof value === 'number' && value > 0) ?? UPDATE_STOP_GRACE_SECONDS;
}

/**
 * Pauses player moves of the tag's sync group, then stops every instance. The freeze comes
 * first, so no move can start toward an instance that is about to stop. A tag with no synced
 * group only stops, as before (see modules/playerSync).
 * @param {Object} freezeOpts { reason, restore } for playerSync.freezeGroup.
 * @param {function} report Appends a line to the progress message. Never throws.
 * @param {Object} client Panel client, injectable for tests.
 * @param {Object} sync Player sync client, injectable for tests.
 * @returns {Object} The freeze handle for playerSync.releaseFreeze or reseedAndRelease.
 */
async function freezeAndShutdown(pack, allServerIds, freezeOpts, report, client = pterodactyl, sync = playerSync, sup = supervisorState) {
    const freeze = await sync.freezeGroup(allServerIds, { label: pack.tag, report, ...freezeOpts });
    await report(`\n- Shutting down ${allServerIds.length > 1 ? 'all instances' : 'the server'}...`);
    for (const sid of allServerIds) {
        const grace = updateStopGraceSeconds(sid);
        sessionLogger.info('UpdateManager', `[${pack.tag}] Stopping ${sid}, stop grace ${grace}s`);
        await client.shutdown(sid, grace, undefined, undefined, {
            holdKill: () => supervisorHold(sid, sup),
            secondSaveSeconds: secondSave.seconds(sid, pack.serverVersion),
        });
        await dropStandbyImage(sid, report, client);
    }
    return freeze;
}

/**
 * Why a panel kill must wait on a standby supervisor server: its fresh state.json shows a boot,
 * takeover or stopping phase (a save or a boot runs in one of its JVMs). Null otherwise.
 */
async function supervisorHold(serverId, sup = supervisorState) {
    const state = await sup.current(serverId);
    return sup.holdsKill(state) ? `supervisor phase ${state.phase}` : null;
}

/**
 * Deletes the standby supervisor's image (standby/image*) of a stopped instance, so its next
 * start boots cold from the files on disk. An image built before a pack deploy or a /restore
 * could take over with a changed file unseen: root datapacks/ is outside the supervisor's input
 * hash, and an archive keeps old mtimes. Runs for every update and restore, also one that
 * aborts before the deploy: that start is then cold for nothing, which is safe. Never throws.
 */
async function dropStandbyImage(serverId, report, client = pterodactyl) {
    try {
        if (!await client.readFileOnce(serverId, 'standby/image.json')) return;
        const names = (await client.listFiles(serverId, '/standby'))
            .map(entry => entry && entry.name)
            .filter(name => typeof name === 'string' && name.startsWith('image'));
        if (names.length && await client.deleteFile(serverId, names, '/standby')) {
            sessionLogger.info('UpdateManager', `${serverId}: dropped the standby image (${names.join(', ')}), so the next start is cold`);
            return;
        }
        throw new Error(names.length ? 'the panel refused the delete' : 'standby/ could not be listed');
    } catch (error) {
        sessionLogger.warn('UpdateManager', `${serverId}: standby image not dropped: ${error.message}`);
        await report(`\n- Warning: could not delete standby/image* on ${serverId} (${error.message}). Delete it before the next start, or that start can restore the old image.`);
    }
}

/** Free space an instance's panel volume needs during an update, in pack sizes: the backup archive and the uploaded pack beside the old files. */
const VOLUME_PACK_UNITS = 2;

/** Size of a local file, or null when it cannot be read. */
function fileSize(file) {
    try {
        return fs.statSync(file).size;
    } catch (error) {
        sessionLogger.warn('UpdateManager', `Could not read the size of ${file}: ${error.message}`);
        return null;
    }
}

/** Sum of the server-side file sizes of an FTB manifest (0 when it lists none). */
function manifestBytes(manifest) {
    return ((manifest && manifest.files) || [])
        .filter(file => !file.clientonly)
        .reduce((sum, file) => sum + (Number(file.size) || 0), 0);
}

/**
 * The panel volume side of the disk check: the panel's disk limit minus what the volume holds
 * now. Files outside the pack count too (worlds, backups, a standby image and its java: about
 * 2.6 GB on evol). A volume with no limit, or one the panel gives no numbers for, passes.
 * @param {number|null} packBytes The size of the new pack (zip, or the manifest total for FTB).
 * @returns {Promise<string|null>} Error message if a volume is short, else null.
 */
async function checkVolumeSpace(packBytes, allServerIds, client = pterodactyl) {
    if (!packBytes) {
        sessionLogger.warn('UpdateManager', 'Volume check skipped: no pack size');
        return null;
    }
    const gb = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    const need = packBytes * VOLUME_PACK_UNITS;
    const short = [];
    for (const sid of allServerIds) {
        try {
            const { limitBytes, usedBytes } = await client.getDiskSpace(sid);
            if (!limitBytes) continue;
            const free = limitBytes - usedBytes;
            sessionLogger.info('UpdateManager', `Volume check ${sid}: ${gb(usedBytes)} of ${gb(limitBytes)} used, ~${gb(need)} needed`);
            if (free < need) short.push(`${sid} has ${gb(free)} free of ${gb(limitBytes)}, ~${gb(need)} needed`);
        } catch (error) {
            sessionLogger.warn('UpdateManager', `Could not check the volume of ${sid}: ${error.message}`);
        }
    }
    return short.length ? `Not enough space on the server volume: ${short.join('; ')}.` : null;
}

/**
 * The cross-instance drift report is informational, and it runs in the same gap as the
 * starts above - hashing or comparing must not be able to cost the database write.
 */
async function safeInstanceDiff(instanceManifests, allServerIds) {
    try {
        return perInstanceFiles.formatInstanceDiff(
            await perInstanceFiles.diffInstanceManifests(instanceManifests, allServerIds));
    } catch (error) {
        sessionLogger.warn('UpdateManager', `Could not build the cross-instance diff: ${error.message}`);
        return "";
    }
}

/** Appends a warning for instances whose files are updated but which did not come back up. */
function notStartedWarning(notStarted) {
    if (notStarted.length === 0) return "";
    return `\n\n**WARNING: ${notStarted.join(', ')} did not start. Their files ARE updated - start them from the panel, do not re-run the update.**`;
}

/**
 * Deletes scratch data without letting the deletion decide whether a deploy counts.
 *
 * rmRecursive uses force:true, which only silences ENOENT - an EACCES or EBUSY still
 * throws. Every call site here runs AFTER the panel already has the new files, so a throw
 * would mark a deployed instance failed (and, from inside a catch block, escape it).
 */
function safeRm(target) {
    try {
        rmRecursive(target);
    } catch (error) {
        sessionLogger.warn('UpdateManager', `Could not clean up ${target}: ${error.message}`);
    }
}

/**
 * Marks an error as having been thrown after the instance's live files were deleted.
 *
 * The distinction decides what the operator should do next: a failure before the wipe
 * leaves the instance untouched and the update can simply be run again, while a failure
 * after it leaves the instance empty - re-running would then back up and merge from that
 * empty tree and deploy the result.
 */
function wipedError(message) {
    const error = new Error(message);
    error.serverWiped = true;
    return error;
}

/** Appends a warning for instances left with no files on the panel. */
function wipedWarning(wiped, tag) {
    if (wiped.length === 0) return "";
    return `\n\n**DANGER: ${wiped.join(', ')} were left with NO server files - the merged archive is still on the panel, unpack it there, or use \`/restore\` with the backup in \`./vault/${tag}/instances/\`. Do NOT re-run the update: it would back up and merge from the empty tree.**`;
}

/**
 * Rough scratch-space guard, called once the new pack is on disk so its size is the unit:
 * two extracted reference packs, one unpacked instance tree at a time plus its zip, and
 * one vault archive per instance.
 * @returns {string|null} Error message if space is short, null if fine or undeterminable.
 */
function checkDiskSpace(packZipPath, instanceCount) {
    try {
        const unit = fs.statSync(packZipPath).size;
        const required = unit * (6 + 1.5 * instanceCount);
        const stats = fs.statfsSync('.');
        const free = stats.bavail * stats.bsize;
        const gb = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
        sessionLogger.info('UpdateManager', `Disk check: ${gb(free)} free, ~${gb(required)} needed for ${instanceCount} instance(s)`);
        if (free < required) {
            return `Not enough disk space: ${gb(free)} free but roughly ${gb(required)} is needed for ${instanceCount} instance(s).`;
        }
    } catch (error) {
        sessionLogger.warn('UpdateManager', `Could not check disk space: ${error.message}`);
    }
    return null;
}

/**
 * Keeps the pack's top-level names that the instance root really has, so the backup
 * and the wipe never name a missing file. A GitHub server pack can ship start scripts
 * and jars the live server never had.
 *
 * listFiles returns [] on an API error, so an empty listing is retried and then
 * treated as a failure. An instance root is never empty.
 * @param {string} serverId Pterodactyl server id.
 * @param {Array} names Top-level names of the old pack.
 * @param {Object} client Panel client, injectable for tests.
 * @returns {Promise<{present: Array, dropped: Array}>}
 * @throws If the root cannot be listed or holds none of the names.
 */
async function presentRootNames(serverId, names, client = pterodactyl, attempts = 3, delayMs = 2000) {
    let listing = [];
    for (let attempt = 0; attempt < attempts && listing.length === 0; attempt++) {
        if (attempt > 0) await sleep(delayMs);
        listing = await client.listFiles(serverId, "/");
    }
    if (listing.length === 0) throw new Error(`could not list the server root of ${serverId}`);

    const onPanel = new Set(listing.map(entry => entry.name));
    const present = names.filter(name => onPanel.has(name));
    const dropped = names.filter(name => !onPanel.has(name));
    if (present.length === 0) throw new Error(`none of the pack's top-level names are on ${serverId}`);
    return { present, dropped };
}

/**
 * Runs presentRootNames for every instance and reports the names each one lacks.
 * @returns {Promise<Object>} Map of serverId -> names to back up and wipe.
 * @throws Like presentRootNames.
 */
async function rootListsPerInstance(allServerIds, names, report, client = pterodactyl) {
    const lists = {};
    for (const sid of allServerIds) {
        const { present, dropped } = await presentRootNames(sid, names, client);
        lists[sid] = present;
        if (dropped.length > 0) {
            sessionLogger.info('UpdateManager', `${sid} lacks pack names ${JSON.stringify(dropped)}, left out of its backup and wipe`);
            await report(`\n- \`${sid}\` has no ${dropped.slice(0, 5).join(', ')}${dropped.length > 5 ? ` (+${dropped.length - 5} more)` : ""}, left out of its backup and wipe.`);
        }
    }
    return lists;
}

/**
 * PHASE A - backs up every instance and snapshots its protected files. Runs before
 * anything destructive, so a failure here means the caller can restart the instances
 * with their files untouched.
 *
 * An existing vault archive is never overwritten: on a re-run after a partial failure
 * that archive is the only rollback point, so this run's copy goes to scratch instead.
 *
 * @param {Array|Object} toCompressList Names to archive, or a map of serverId -> names.
 * @returns {Object} Map of serverId -> local archive path to merge from.
 * @throws If any instance could not be archived or downloaded.
 */
async function backupAllInstances(pack, allServerIds, toCompressList, vaultFileName, protectedFiles) {
    const archives = {};

    for (const sid of allServerIds) {
        const names = Array.isArray(toCompressList) ? toCompressList : toCompressList[sid];
        const remoteArchive = await pterodactyl.compressFile(sid, names);
        if (!remoteArchive) throw new Error(`could not compress server files on ${sid}`);

        const downloadLink = await pterodactyl.getDownloadLink(sid, remoteArchive);
        if (!downloadLink) throw new Error(`could not get a download link on ${sid}`);

        const vaultPath = instanceVaultPath(pack.tag, sid, vaultFileName);
        let target = vaultPath;
        if (fs.existsSync(vaultPath)) {
            target = `./${pack.tag}/current_${sid}.tar.gz`;
            sessionLogger.warn('UpdateManager', `Backup ${vaultPath} already exists - preserving it and using scratch copy ${target}`);
        }

        await download(downloadLink, target);
        if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
            throw new Error(`backup archive for ${sid} is missing or empty`);
        }
        archives[sid] = target;

        await sleep(1000);
        await pterodactyl.deleteFile(sid, [remoteArchive]);

        // Plain copies of the identity files so /restore can reapply them on their own
        for (const file of protectedFiles) {
            let content;
            try {
                content = await pterodactyl.getFileContents(sid, file);
            } catch (error) {
                // Packs that never shipped a protected file must not fail the backup.
                // The panel answers a missing path with a 500, so getFileContents
                // exhausts its retries and throws instead of returning null.
                sessionLogger.warn('UpdateManager', `Could not snapshot ${file} on ${sid} (${error.message}) - skipping it`);
                continue;
            }
            if (content === null) continue;
            const dest = `./vault/${pack.tag}/per-server/${sid}/${file}`;
            fs.mkdirSync(path.dirname(dest), {
                recursive: true
            });
            fs.writeFileSync(dest, content);
        }

        sessionLogger.info('UpdateManager', `Backed up ${sid} to ${target}`);
    }

    return archives;
}

/**
 * PHASE B tail - zips a merged instance tree and swaps it in for the instance's live files.
 *
 * Both panel steps are verified, because neither reports failure on its own: modules/
 * downloader's upload() and pterodactyl.decompressFile both log and swallow their errors.
 * Unverified, a silent upload failure wipes the server and unpacks a file that was never
 * there, and a silent decompress failure leaves the server empty while the run goes on to
 * start it and advance the database.
 * @param {Object} client Panel client, injectable so the abort paths can be tested.
 * @param {number} unpackAttempts How many times to re-list before calling the unpack failed.
 * @throws If the upload or the unpack cannot be confirmed on the panel.
 */
async function deployMergedTree(pack, serverId, mergedDir, zipName, deleteList, client = pterodactyl, unpackAttempts = 5) {
    const zipPath = `${pack.tag}/${zipName}`;
    await compressDirectory(mergedDir, zipPath);
    const localSize = fs.statSync(zipPath).size;
    const expected = fs.readdirSync(mergedDir);

    const uploadUrl = await client.getUploadLink(serverId);
    if (!uploadUrl) throw new Error(`could not get an upload link for ${serverId}`);
    await upload(zipPath, uploadUrl);

    const remote = await findRemoteFile(client, serverId, zipName);
    if (!remote) throw new Error(`upload of ${zipName} to ${serverId} could not be confirmed - server files left untouched`);
    if (remote.size !== localSize) {
        throw new Error(`upload of ${zipName} to ${serverId} is incomplete (${remote.size} of ${localSize} bytes) - server files left untouched`);
    }

    // DANGER ZONE - LINES BELOW MODIFY THE SERVER FILES ON LIVE BRANCH
    if (!await client.deleteFile(serverId, deleteList)) {
        throw new Error(`could not delete the old files on ${serverId} - nothing was unpacked over them, so the instance is still on its old version`);
    }
    await sleep(1000);

    if (!await client.decompressFile(serverId, zipName)) {
        throw wipedError(`the panel refused to unpack ${zipName} on ${serverId} - the server files are deleted and the archive is still there`);
    }

    // The delete above is confirmed, so these names are gone unless this unpack put them
    // back. Checked before the archive is dropped: until then the zip is the only copy of
    // the new files. Not proof of a COMPLETE extraction - a panel that reports success
    // after filling its disk mid-write still passes - but it catches a no-op unpack.
    const missing = await awaitDecompressed(client, serverId, expected, unpackAttempts);
    if (missing.length > 0) {
        throw wipedError(`decompress of ${zipName} on ${serverId} did not produce ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` (+${missing.length - 5} more)` : ""} - the uploaded archive was left on the server`);
    }

    await client.deleteFile(serverId, [zipName]);
    // DANGER ZONE - LINES ABOVE MODIFY THE SERVER FILES ON LIVE BRANCH

    // Past the panel work - a local cleanup problem must not fail a deployed instance
    safeRm(`./${zipPath}`);
}

/**
 * PHASE B - unpacks one instance, applies the pack merge to its own files, puts its
 * identity files back on top and deploys the result. One instance is on disk at a time.
 * @param {function} applyMerge Platform-specific merge, called with the unpacked tree path.
 * @param {function} inspect Optional pre-merge report, called with the unpacked tree path.
 * @returns {Object} {manifest, note} - note is whatever inspect returned.
 */
async function mergeAndDeployInstance(pack, serverId, options) {
    const {
        archivePath,
        mainDir,
        applyMerge,
        protectedFiles,
        zipName,
        deleteList,
        inspect,
        extraTree
    } = options;

    rmRecursive(mainDir);
    await unpack(archivePath, mainDir);

    // Hashed while the tree is here anyway - powers the cross-instance report for free
    const instanceManifest = manifest.generate(mainDir);
    const note = inspect ? await inspect(mainDir) : "";

    const stash = perInstanceFiles.stashProtected(mainDir, protectedFiles);
    const mergeReport = await applyMerge(mainDir);
    const restored = perInstanceFiles.applyProtectedOverlay(mainDir, stash);
    if (restored.length > 0) {
        sessionLogger.info('UpdateManager', `Re-applied ${restored.join(', ')} for ${serverId}`);
    }

    // The NeoForge payload rides in the same archive. Its libraries/ unpacks over the live
    // one, which is not in the delete list unless the old pack shipped it.
    if (extraTree) fs.cpSync(extraTree, mainDir, { recursive: true });

    await deployMergedTree(pack, serverId, mainDir, zipName, deleteList);
    safeRm(mainDir);

    return {
        manifest: instanceManifest,
        note: note + textMerge.formatReport(mergeReport),
        mergeReport
    };
}

/* ---------- pre-flight ----------
 *
 * Everything that can refuse an update runs before the stop, so a refusal costs no
 * downtime: the patched-jar guard, the loader version check, the mods.toml ranges of the
 * new jars, and the download and install of a new NeoForge.
 */

// Pack paths come as "/mods/a.jar" (comparator) or "./mods/a.jar" (manifests)
function packRelative(p) {
    return String(p).replace(/^\.?\/+/, '');
}

function readTextIfExists(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        return null;
    }
}

function readJsonIfExists(file) {
    const text = readTextIfExists(file);
    if (text === null) return null;
    try {
        return JSON.parse(text);
    } catch (error) {
        return null;
    }
}

/** Local paths of the jars directly in mods/ that the pack adds or changes. */
function changedJars(additions, root) {
    return additions.map(packRelative)
        .filter(rel => /^mods\/[^/]+\.jar$/i.test(rel))
        .map(rel => path.join(root, rel))
        .filter(file => fs.existsSync(file));
}

/** FTB has no new pack on disk: fetches the added and changed mods/ jars for the range check. */
async function fetchChangedJars(files, additions, dir) {
    const added = new Set(additions.map(packRelative));
    const entryRel = (file) => packRelative(`${file.path.endsWith('/') ? file.path : file.path + '/'}${file.name}`);
    const jars = files.filter(file => /^mods\/[^/]+\.jar$/i.test(entryRel(file)) && added.has(entryRel(file)));
    if (jars.length > 0) await downloadList(jars.map(file => ({ ...file })), dir);
    return jars.map(file => path.join(dir, entryRel(file)));
}

/**
 * Decides the loader side of an update, before the stop. Reads each instance's running
 * loader off its startup, checks the new jars' mods.toml ranges against the version each
 * instance will run, and for a NeoForge bump checks the panel key and Java, then builds
 * the library payload. Forge bumps are only reported.
 * @param {Object} input {target ({loader, version} or null), newJars (paths or an async function), workDir, java}.
 * @param {Object} client Panel client, injectable for tests.
 * @param {Object} ops modloader functions, injectable for tests.
 * @returns {Promise<{abort: string|null, note: string, bump: Object|null}>}
 *   bump is {version, switchIds, from, payloadDir, files} when instances switch NeoForge.
 */
async function planLoader(allServerIds, input, client = pterodactyl, ops = modloader) {
    const target = input.target || null;
    const result = { abort: null, note: "", bump: null };
    if (target && !['neoforge', 'forge'].includes(target.loader)) {
        result.note = `\n- Loader: ${target.loader} ${target.version}, not checked.`;
        return result;
    }

    const running = {};
    for (const sid of allServerIds) {
        try {
            running[sid] = ops.loaderFromStartup((await client.getStartup(sid)).startup_command);
        } catch (error) {
            result.abort = `could not read the startup command of ${sid} to check its mod loader (${error.message})`;
            return result;
        }
    }

    const loader = target ? target.loader : (Object.values(running).find(Boolean) || {}).loader;
    if (!loader) {
        result.note = `\n- Loader: the pack names none and no startup shows one, not checked.`;
        return result;
    }
    const name = loader === 'neoforge' ? 'NeoForge' : 'Forge';
    const lines = [];
    const unknown = allServerIds.filter(sid => !running[sid] || running[sid].loader !== loader);
    if (unknown.length > 0) lines.push(`the startup of ${unknown.join(', ')} names no ${name} version, so its loader was not checked`);
    const needs = target ? allServerIds.filter(sid => !unknown.includes(sid) && ops.compareVersions(target.version, running[sid].version) > 0) : [];

    // The version each instance runs after the update
    const effective = {};
    for (const sid of allServerIds) {
        effective[sid] = needs.includes(sid) || unknown.includes(sid) ? (target && target.version) : running[sid].version;
    }
    const versions = [...new Set(Object.values(effective).filter(Boolean))];
    if (versions.length > 0) {
        let jars;
        try {
            jars = typeof input.newJars === 'function' ? await input.newJars() : (input.newJars || []);
        } catch (error) {
            result.abort = `could not fetch the new jars to check their ${name} ranges (${error.message})`;
            return result;
        }
        for (const version of versions) {
            const excluded = await ops.checkJars(jars, loader, version);
            if (excluded.length > 0) {
                const on = allServerIds.filter(sid => effective[sid] === version);
                result.abort = `${excluded.map(e => `\`${e.jar}\` needs ${name} ${e.range}`).join(', ')}, but ${on.join(', ')} would run ${name} ${version}`;
                return result;
            }
        }
        lines.push(`${jars.length} new or changed jar(s) accept ${name} ${versions.join(' / ')}`);
    }

    const head = `Loader: ${name} ${target ? target.version : '(not named by the pack)'}`;
    if (needs.length === 0) {
        result.note = `\n- ${[`${head}, no switch needed`, ...lines].join('. ')}.`;
        return result;
    }
    const from = Object.fromEntries(needs.map(sid => [sid, running[sid].version]));
    const fromText = needs.map(sid => `${from[sid]} on ${sid}`).join(', ');

    if (loader === 'forge') {
        result.note = `\n- ${[head, ...lines].join('. ')}. **The pack wants Forge ${target.version}, newer than ${fromText}. The updater does not switch Forge: change the startup on the panel before the next start.**`;
        return result;
    }

    try {
        for (const sid of needs) ops.planStartupSwitch(await client.getApplicationServer(sid), target.version);
        const java = input.java || process.env.NEOFORGE_INSTALLER_JAVA || 'java';
        await ops.checkJava(java, ops.requiredJava(target.version));
        const bases = [...new Set(Object.values(from))];
        const prepared = await ops.prepareNeoForge(target.version, input.workDir, {
            java,
            baseVersion: bases.length === 1 ? bases[0] : null
        });
        result.bump = {
            version: target.version,
            switchIds: needs,
            from,
            payloadDir: prepared.payloadDir,
            files: prepared.files
        };
        const size = `${(prepared.bytes / 1024 ** 2).toFixed(1)} MB`;
        result.note = `\n- ${[`${head}: switching ${fromText} after the deploy, ${prepared.files.length} library file(s) ready (${size})`, ...lines].join('. ')}.`;
    } catch (error) {
        result.abort = `the pack needs NeoForge ${target.version} (${fromText}), but the switch cannot be prepared: ${error.message}`;
    }
    return result;
}

/**
 * PRE-FLIGHT - runs the patched-jar guard and the loader plan while the instances still run.
 * @param {Object} input {oldSizes, deletions, force, loader} - loader is planLoader's input, or null to skip it.
 * @param {function} report Appends to the progress message.
 * @returns {Promise<Object|null>} {bump} to go on, or null after reporting why the update stops.
 */
async function runPreflight(allServerIds, input, report, client = pterodactyl, ops = modloader) {
    await report(`\n- Pre-flight checks...`);
    let guard;
    let loader = { note: "", bump: null };
    try {
        guard = await patchedJars.checkInstances({
            client,
            serverIds: allServerIds,
            oldSizes: input.oldSizes,
            deletions: input.deletions,
            force: input.force,
            pause: input.pause
        });
        if (!guard.abort && input.loader) loader = await planLoader(allServerIds, input.loader, client, ops);
    } catch (error) {
        sessionLogger.error('UpdateManager', 'Pre-flight failed:', error.message);
        guard = { abort: `the pre-flight checks failed (${error.message})` };
    }
    const abort = guard.abort || loader.abort;
    if (abort) {
        sessionLogger.warn('UpdateManager', `Update refused before the stop: ${abort}`);
        await report(`\n\n**Aborting before the stop: ${abort}. Nothing was touched.**`);
        return null;
    }
    await report(` Done!${guard.note}${loader.note}`);
    return { bump: loader.bump };
}

/**
 * After the deploy, moves one instance's startup to the NeoForge the payload brought.
 * The panel only changes at the PATCH, so a failure before it leaves the old startup.
 * The old startup is kept next to the instance's backup for a manual rollback.
 * @param {Object} deps {client, ops, recordDir} - injectable for tests.
 * @returns {Promise<string|null>} The version switched from, or null when already on it.
 * @throws If the new unix_args.txt is not on the panel, or the change cannot be confirmed.
 */
async function switchLoader(pack, serverId, version, deps = {}) {
    const client = deps.client || pterodactyl;
    const ops = deps.ops || modloader;
    const dir = `/libraries/net/neoforged/neoforge/${version}`;
    if (!await findRemoteFile(client, serverId, 'unix_args.txt', 3, dir)) {
        throw new Error(`${dir}/unix_args.txt is not on ${serverId} after the unpack`);
    }
    const server = await client.getApplicationServer(serverId);
    const plan = ops.planStartupSwitch(server, version);
    if (!plan) return null;

    const record = path.join(deps.recordDir || `./vault/${pack.tag}/instances/${serverId}`, `startup-before-neoforge-${version}.json`);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, JSON.stringify({ id: server.id, uuid: server.uuid, egg: server.egg, container: server.container }, null, 1));
    sessionLogger.info('UpdateManager', `Switching ${serverId} from NeoForge ${plan.from} to ${version}, old startup saved to ${record}`);

    await client.updateStartup(server.id, plan.body);
    const after = await client.getApplicationServer(serverId);
    if (!ops.startupRuns(after, version)) {
        throw new Error(`the panel does not show NeoForge ${version} in the startup of ${serverId} after the change`);
    }
    return plan.from;
}

/** The pre-flight's library payload for one instance, or null when it does not switch. */
function loaderPayload(bump, serverId) {
    return bump && bump.switchIds.includes(serverId) ? bump.payloadDir : null;
}

/**
 * Runs the planned NeoForge switch on a deployed instance. Never throws: the files are
 * already updated, so a failure only keeps the instance from starting on the old loader.
 * @returns {Promise<{note: string, failed: boolean}>}
 */
async function applyLoaderSwitch(pack, serverId, bump) {
    if (!loaderPayload(bump, serverId)) return { note: "", failed: false };
    try {
        const from = await switchLoader(pack, serverId, bump.version);
        return { note: ` NeoForge ${from || bump.from[serverId]} -> ${bump.version}.`, failed: false };
    } catch (error) {
        sessionLogger.error('UpdateManager', `NeoForge switch failed on ${serverId}:`, error.message);
        return { note: ` **NeoForge switch FAILED: ${error.message}. It stays stopped.**`, failed: true };
    }
}

/** Appends a warning for instances whose NeoForge switch failed after their files were updated. */
function loaderFailedWarning(ids, bump) {
    if (ids.length === 0) return "";
    return `\n\n**WARNING: the NeoForge ${bump.version} switch failed on ${ids.join(', ')}. Their files ARE updated, so they were NOT started on the old loader. Check that \`libraries/net/neoforged/neoforge/${bump.version}/unix_args.txt\` is on the server and that the panel startup names ${bump.version} (tickets-valhalla/scripts/neoforge-startup-switch.py), then start them. Do not re-run the update.**`;
}

/**
 * pack.tag names the scratch and vault folders, and every run starts with safeRm(`./<tag>`).
 * An empty, dotted or slashed tag in a server doc would point that at the repo or above it.
 * @param {object} pack Server doc.
 * @throws If the tag is not a plain folder name.
 */
function assertSafeTag(pack) {
    if (typeof pack.tag !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(pack.tag)) {
        throw new Error(`refusing to work on server tag ${JSON.stringify(pack.tag)}`);
    }
}

/**
 * Picks the GTNH server zips of the current and the new version, before the stop. The Java
 * version of each instance comes from its panel image (`java_25` takes the Java_17-26 zip).
 * The new zip's Java range must hold that version. The reference zip only needs the same
 * line (Java 8 or 17+), see referencePackFor. The update downloads one pair for the tag,
 * so all instances must get the same pair.
 * @param {object} pack Server doc.
 * @param {string|null} versionOverride Target version, or null for the newest release.
 * @param {string[]} serverIds Instances of the tag.
 * @param {function} report Appends a line to the progress log.
 * @param {object} [deps] {gtnh, client, http} for tests.
 * @returns {Promise<object|null>} {newest, current}, each a zip from gtnh.getServerPacks, or null after the abort was reported.
 */
async function gtnhServerPacks(pack, versionOverride, serverIds, report, deps = {}) {
    const gtnh = deps.gtnh || require('../modules/gregtechnewhorizons');
    const client = deps.client || pterodactyl;
    const aborting = '. Aborting update, nothing was touched.';
    await report(`\n- Looking for the server zips on ${gtnh.VERSION_HISTORY_URL}...`);

    let packs;
    try {
        packs = await gtnh.getServerPacks(deps.http);
    } catch (error) {
        await report(`\n- Could not read the GTNH server zips: ${error.message}${aborting}`);
        return null;
    }
    const newestVersion = versionOverride || gtnh.latestVersion(packs);
    const zipsOf = (version) => packs.filter(p => p.version === version).map(p => `\`${p.name}\``).join(', ') || 'none';

    const picks = [];
    for (const sid of serverIds) {
        let image;
        try {
            image = await client.getDockerImage(sid);
        } catch (error) {
            await report(`\n- Could not read the docker image of ${sid}: ${error.message}${aborting}`);
            return null;
        }
        const java = gtnh.javaFromImage(image);
        if (java === null) {
            await report(`\n- The image of ${sid} (\`${image}\`) names no Java version${aborting}`);
            return null;
        }
        const newest = gtnh.serverPackFor(packs, newestVersion, java);
        if (!newest) {
            await report(`\n- GTNH ${newestVersion} has no server zip for Java ${java} (${sid}). Listed: ${zipsOf(newestVersion)}${aborting}`);
            return null;
        }
        const current = gtnh.referencePackFor(packs, pack.modpackVersion, java);
        if (!current) {
            await report(`\n- Current version ${pack.modpackVersion} has no server zip for Java ${java} (${sid}). Listed: ${zipsOf(pack.modpackVersion)}${aborting}`);
            return null;
        }
        picks.push({ sid, java, newest, current });
    }

    const first = picks[0];
    const other = picks.find(p => p.newest.url !== first.newest.url || p.current.url !== first.current.url);
    if (other) {
        await report(`\n- ${first.sid} (Java ${first.java}) and ${other.sid} (Java ${other.java}) need different server zips${aborting}`);
        return null;
    }
    await report(` Found \`${first.newest.name}\` and \`${first.current.name}\` (Java ${[...new Set(picks.map(p => p.java))].join(', ')}).`);
    return { newest: first.newest, current: first.current };
}

/**
 * Finds the old and new server packs on GitHub releases, for a CurseForge pack that has
 * no CurseForge server pack. Both come from GitHub, so the two compare roots share one
 * layout. Each version comes from its CurseForge file name and must match a release tag.
 * @param {object} pack Server doc.
 * @param {object} source Raw server pack source (see modules/githubServerPack).
 * @param {function} report Appends a line to the progress log.
 * @param {object} [deps] {curseforge, http} for tests.
 * @returns {Promise<object|null>} {newest, current}, each {tag, name, url, size}, or null after the abort was reported.
 */
async function githubServerPacks(pack, source, report, deps = {}) {
    const cf = deps.curseforge || curseforge;
    const aborting = '. Aborting update, nothing was touched.';
    let repo;
    try {
        repo = githubServerPack.parseSource(source).repo;
    } catch (error) {
        await report(`\n- Bad server pack source for ${pack.tag}: ${error.message}${aborting}`);
        return null;
    }
    await report(`\n- Looking for the server packs in the GitHub releases of \`${repo}\`...`);

    const found = {};
    for (const [side, fileId] of [['newest', pack.newestFileID], ['current', pack.fileID]]) {
        const file = await cf.getFileData(pack.modpackID, fileId);
        const version = githubServerPack.versionOfFile(file);
        if (!version) {
            const name = file ? ` (\`${file.displayName || file.fileName}\`)` : '';
            await report(`\n- Could not read a version from CurseForge file ${fileId}${name}${aborting}`);
            return null;
        }
        try {
            found[side] = await githubServerPack.resolve(source, version, deps.http);
        } catch (error) {
            await report(`\n- ${error.message}${aborting}`);
            return null;
        }
        await report(` Found \`${found[side].name}\` (release ${found[side].tag}).`);
    }
    return found;
}

/**
 * Where updateCF takes its two server packs from. CurseForge when both versions have one.
 * Otherwise the configured source supplies both sides, so the two compare roots share one
 * layout. An unknown source type goes the GitHub way, which reports it as a bad source.
 * @param {object|null} source Raw source from serverPackSources (see githubServerPack.sourceFor).
 * @param {number|null} newestServerPackID CurseForge server pack id of the new version.
 * @param {number|null} currentServerPackID CurseForge server pack id of the current version.
 * @returns {'curseforge'|'github'|'cf-client'|'missing'}
 */
function serverPackOrigin(source, newestServerPackID, currentServerPackID) {
    if (newestServerPackID !== null && currentServerPackID !== null) return 'curseforge';
    if (!source) return 'missing';
    return source.type === 'cf-client' ? 'cf-client' : 'github';
}

/**
 * Builds the new and the reference server packs from the CurseForge client packs
 * (modules/cfClientServerPack), before the stop.
 * @param {object} pack Server doc.
 * @param {Array} exclude The source's exclude list.
 * @param {object} zips {newest, current}: where each zip goes.
 * @param {function} report Appends a line to the progress log.
 * @param {object} [deps] {builder} for tests.
 * @returns {Promise<boolean>} false after the abort was reported.
 */
async function buildClientServerPacks(pack, exclude, zips, report, deps = {}) {
    const builder = deps.builder || cfClientServerPack;
    const sides = [['new', pack.newestFileID, zips.newest], ['reference', pack.fileID, zips.current]];
    for (const [label, fileId, zip] of sides) {
        await report(`\n- Building the ${label} server pack from client pack file ${fileId}...`);
        let built;
        try {
            built = await builder.build(pack.modpackID, fileId, zip, { exclude });
        } catch (error) {
            sessionLogger.error('UpdateManager', `Client server pack build of ${pack.tag} file ${fileId} failed:`, error.message);
            await report(` **FAILED: ${error.message}.** Aborting update, nothing was touched.`);
            return false;
        }
        const skipped = built.skipped.map(s => `${s.fileName} (${s.reasons.join(', ')})`);
        sessionLogger.info('UpdateManager', `${pack.tag} file ${fileId}: ${built.kept.length} mod file(s) kept, skipped: ${skipped.join('; ') || 'none'}`);
        if (built.unusedExclude.length > 0) {
            sessionLogger.warn('UpdateManager', `${pack.tag} file ${fileId}: exclude entries that match nothing: ${built.unusedExclude.join(', ')}`);
        }
        await report(` Done! ${built.kept.length} mod file(s), ${built.skipped.length} skipped.`);
    }
    return true;
}

/**
 * True when every instance of the update is marked unreleased. Same rule as the role
 * assigner's hidden packs: one released instance makes the pack public.
 * @param {Array<string>} serverIds Every instance the update ran on.
 * @param {Array<string>} unreleasedServerIds serverIds of the docs with unreleased: true.
 * @returns {boolean}
 */
function isHiddenPack(serverIds, unreleasedServerIds) {
    const unreleased = new Set(unreleasedServerIds);
    return serverIds.length > 0 && serverIds.every(sid => unreleased.has(sid));
}

/**
 * Posts the update announcement. A hidden pack carries a code name, so it gets a short note
 * in the staff channel instead of the public post and its role ping. The Yggdrasil API drops
 * the unreleased field, so the ids come from bifrost.servers. When that read fails the note
 * goes to staff too: a held announcement costs less than a leaked code name.
 * @param {object} pack Server doc.
 * @param {Array<string>} allServerIds Every instance the update ran on.
 * @param {object} message The public webhook message.
 * @param {object} versions {oldVersion, newVersion} for the staff note.
 * @param {object} [deps] {sendWebhook, findUnreleasedServerIds, announcementChannelId, staffChannelId} for tests.
 * @returns {Promise<'public'|'staff'>} Where the post went.
 */
async function announceUpdate(pack, allServerIds, message, versions, deps = {}) {
    const send = deps.sendWebhook || sendWebhook;
    const findUnreleased = deps.findUnreleasedServerIds || (() => require('../modules/mongo').findUnreleasedServerIds());
    let hidden = null;
    let readError = null;
    try {
        hidden = isHiddenPack(allServerIds, await findUnreleased());
    } catch (error) {
        readError = error;
        sessionLogger.warn('UpdateManager', `Could not read the unreleased servers for ${pack.tag}: ${error.message}`);
    }
    if (hidden === false) {
        await send(deps.announcementChannelId || announcementChannelId, message);
        return 'public';
    }
    const why = readError
        ? `The unreleased servers could not be read (${readError.message}), so the public announcement was held.`
        : 'Every instance is unreleased, so there is no public announcement.';
    await send(deps.staffChannelId || staffChannelId, {
        content: `**${pack.name}** (\`${pack.tag}\`) updated ${versions.oldVersion} -> ${versions.newVersion}. ${why}`,
        allowedMentions: { parse: [] },
        username: message.username,
        avatarURL: message.avatarURL
    });
    return 'staff';
}

/**
 * Mentions an update announcement may ping: the pack's own role and nothing else, so a
 * mention smuggled into a version or pack name from upstream stays plain text.
 * @param {object} pack Server doc.
 * @returns {object} allowedMentions for the webhook.
 */
function announcementMentions(pack) {
    return {
        parse: [],
        roles: pack.discordRoleId ? [String(pack.discordRoleId)] : []
    };
}

module.exports = {

    // Exposed for test/multiInstance.test.js - these decide whether live server files
    // get deleted, so their abort paths are worth pinning down.
    _internals: {
        backupAllInstances,
        deployMergedTree,
        instanceVaultPath,
        checkDiskSpace,
        checkVolumeSpace,
        manifestBytes,
        dropStandbyImage,
        supervisorHold,
        editProgress,
        findRemoteFile,
        awaitDecompressed,
        verifyBooted,
        startInstances,
        freezeAndShutdown,
        planLoader,
        runPreflight,
        switchLoader,
        changedJars,
        githubServerPacks,
        gtnhServerPacks,
        serverPackOrigin,
        buildClientServerPacks,
        isHiddenPack,
        announceUpdate,
        presentRootNames,
        rootListsPerInstance,
        BOOT_WATCH_TIMEOUT_MS,
        BOOT_WATCH_POLL_MS,
        BOOT_WATCH_MAX_FLAPS,
        DISCORD_MESSAGE_LIMIT
    },

    /**
     * Updates the server with the latest version of the modpack. (CurseForge)
     * @param {object} pack Object with the server data.
     * @param {object} interaction Object with the interaction data.(for Discord)
     */

    updateCF: async function (pack, versionOverride, interaction, serverIds = null, options = {}) {
        assertSafeTag(pack);
        // Sorted so the order is deterministic rather than however the API listed them
        const allServerIds = (serverIds && serverIds.length > 0 ? [...serverIds] : [pack.serverId]).sort();
        const protectedFiles = perInstanceFiles.forTag(pack.tag);

        const packManifest = await modpacksch.getCFPackManifest(pack.modpackID, pack.newestFileID);

        let newVersionNumber = getVersion(packManifest.name);
        if (versionOverride) newVersionNumber = versionOverride;

        const alert = alertScheduledUpdate.replace("[NEWVERSION]", newVersionNumber);

        let progressLog = `Update sequence started for **${pack.name}** (${pack.modpackVersion} -> ${newVersionNumber}).`;
        await editProgress(interaction, progressLog);
        const report = async (text) => {
            progressLog += text;
            await editProgress(interaction, progressLog);
        };

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        let newestServerPackID = await curseforge.getServerFileId(pack.modpackID, pack.newestFileID);
        let currentServerPackID = await curseforge.getServerFileId(pack.modpackID, pack.fileID);

        // Fallback mechanism using additional files endpoint
        if (newestServerPackID === null) {
            progressLog += `\n- Could not find primary server pack ID for new version (${pack.newestFileID}). Checking additional files...`;
            await editProgress(interaction, progressLog);
            newestServerPackID = await curseforge.getAdditionalServerFileId(pack.modpackID, pack.newestFileID);
            if (newestServerPackID !== null) {
                 progressLog += ` Found fallback ID: ${newestServerPackID}.`;
                 await editProgress(interaction, progressLog);
            } else {
                 progressLog += ` No fallback found.`;
                 await editProgress(interaction, progressLog);
            }
        }
        if (currentServerPackID === null) {
            progressLog += `\n- Could not find primary server pack ID for current version (${pack.fileID}). Checking additional files...`;
            await editProgress(interaction, progressLog);
            currentServerPackID = await curseforge.getAdditionalServerFileId(pack.modpackID, pack.fileID);
             if (currentServerPackID !== null) {
                 progressLog += ` Found fallback ID: ${currentServerPackID}.`;
                 await editProgress(interaction, progressLog);
            } else {
                 progressLog += ` No fallback found.`;
                 await editProgress(interaction, progressLog);
            }
        }

        let newestServerpackURL;
        let currentServerPackURL;
        let newestPackKey = newestServerPackID;
        let currentPackKey = currentServerPackID;
        const packSource = githubServerPack.sourceFor(pack);
        const origin = serverPackOrigin(packSource, newestServerPackID, currentServerPackID);
        let clientExclude = null;

        if (origin === 'cf-client') {
            try {
                clientExclude = cfClientServerPack.parseSource(packSource).exclude;
            } catch (error) {
                await report(`\n- Bad server pack source for ${pack.tag}: ${error.message}. Aborting update, nothing was touched.`);
                return;
            }
            await report(`\n- No CurseForge server pack for one or both versions, so both are built from the client packs.`);
            newestPackKey = `client-${pack.newestFileID}`;
            currentPackKey = `client-${pack.fileID}`;
        } else if (origin === 'github') {
            const github = await githubServerPacks(pack, packSource, report);
            if (!github) return;
            newestServerpackURL = github.newest.url;
            currentServerPackURL = github.current.url;
            newestPackKey = `gh_${github.newest.tag}`;
            currentPackKey = `gh_${github.current.tag}`;
        } else {
            // Re-check IDs after fallback attempt
            if (newestServerPackID === null && currentServerPackID === null) {
                progressLog += `\n- Could not find server pack IDs for **both** the current version (${pack.fileID}) and the new version (${pack.newestFileID}) even after checking additional files. Aborting update.`;
                await editProgress(interaction, progressLog);
                return;
            } else if (newestServerPackID === null) {
                progressLog += `\n- Could not find server pack ID for the new version (${pack.newestFileID}) even after checking additional files. Aborting update.`;
                await editProgress(interaction, progressLog);
                return;
            } else if (currentServerPackID === null) {
                progressLog += `\n- Could not find server pack ID for the current version (${pack.fileID}) even after checking additional files. Aborting update.`;
                await editProgress(interaction, progressLog);
                return;
            }

            newestServerpackURL = await curseforge.getFileLink(pack.modpackID, newestServerPackID);
            currentServerPackURL = await curseforge.getFileLink(pack.modpackID, currentServerPackID);
        }

        safeRm(`./${pack.tag}`);

        if (clientExclude) {
            const built = await buildClientServerPacks(pack, clientExclude, {
                newest: `./${pack.tag}/downloads/new/${pack.tag}_${newestPackKey}.zip`,
                current: `./${pack.tag}/downloads/old/${pack.tag}_${currentPackKey}.zip`
            }, report);
            if (!built) {
                safeRm(`./${pack.tag}`);
                return;
            }

            for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);
        } else {
            progressLog += `\n- Downloading new server pack...`;
            await editProgress(interaction, progressLog);
            await download(newestServerpackURL, `./${pack.tag}/downloads/new/${pack.tag}_${newestPackKey}.zip`);

            for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

            progressLog += ` Done!\n- Downloading reference server pack...`;
            await editProgress(interaction, progressLog);
            await download(currentServerPackURL, `./${pack.tag}/downloads/old/${pack.tag}_${currentPackKey}.zip`);

            for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);
            progressLog += ` Done!`;
        }

        progressLog += `\n- Decompressing new pack files...`;
        await editProgress(interaction, progressLog);
        await decompress(`./${pack.tag}/downloads/new/${pack.tag}_${newestPackKey}.zip`, `./${pack.tag}/compare/new`);
        await checkMods(`./${pack.tag}/compare/new`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        progressLog += ` Done!\n- Decompressing reference pack files...`;
        await editProgress(interaction, progressLog);
        await decompress(`./${pack.tag}/downloads/old/${pack.tag}_${currentPackKey}.zip`, `./${pack.tag}/compare/old`);
        await checkMods(`./${pack.tag}/compare/old`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        const packZip = `./${pack.tag}/downloads/new/${pack.tag}_${newestPackKey}.zip`;
        const diskError = checkDiskSpace(packZip, allServerIds.length) || await checkVolumeSpace(fileSize(packZip), allServerIds);
        if (diskError) {
            progressLog += `\n\n**Aborting: ${diskError} Nothing was touched.**`;
            await editProgress(interaction, progressLog);
            return;
        }

        let toCompressList = [];

        await fs.readdirSync(`./${pack.tag}/compare/old`).forEach(file => {
            toCompressList.push(file);
        });

        // What the pack itself changed - identical for every instance, so computed once.
        // Before the stop: the pre-flight checks read it.
        progressLog += ` Done!\n- Comparing pack versions...`;
        await editProgress(interaction, progressLog);
        const changeList = await comparator.compare(`./${pack.tag}/compare/old`, `./${pack.tag}/compare/new`);
        progressLog += ` Done!\n- **Files to delete**: ${changeList.deletions.length}, **Files to add**: ${changeList.additions.length}`;
        await editProgress(interaction, progressLog);

        const preflight = await runPreflight(allServerIds, {
            oldSizes: patchedJars.sizesFromDir(`./${pack.tag}/compare/old/mods`),
            deletions: changeList.deletions,
            force: options.force === true,
            loader: {
                target: [
                    modloader.parseVariablesTxt(readTextIfExists(`./${pack.tag}/compare/new/variables.txt`)),
                    modloader.loaderFromManifest(readJsonIfExists(`./${pack.tag}/compare/new/manifest.json`)),
                    modloader.loaderFromManifest(packManifest)
                ].find(Boolean) || null,
                newJars: changedJars(changeList.additions, `./${pack.tag}/compare/new`),
                workDir: `./${pack.tag}/loader`
            }
        }, report);
        if (!preflight) return;
        const bump = preflight.bump;

        // Before the stop, so a panel that cannot list the root costs no downtime
        let rootLists;
        try {
            rootLists = await rootListsPerInstance(allServerIds, toCompressList, report);
        } catch (error) {
            progressLog += `\n\n**Aborting: ${error.message}. Nothing was touched.**`;
            await editProgress(interaction, progressLog);
            return;
        }

        const syncFreeze = await freezeAndShutdown(pack, allServerIds, { reason: `update ${pack.tag} ${newVersionNumber}` }, report);

        // PHASE A - back up every instance before anything destructive happens
        const vaultFileName = `${pack.tag}_${pack.modpackVersion}_${pack.fileID}.tar.gz`;
        progressLog += ` Done!\n- Backing up ${allServerIds.length > 1 ? `all ${allServerIds.length} instances` : 'the server'}...`;
        await editProgress(interaction, progressLog);

        let archives;
        try {
            archives = await backupAllInstances(pack, allServerIds, rootLists, vaultFileName, protectedFiles);
        } catch (error) {
            sessionLogger.error('UpdateManager', 'Backup phase failed:', error.message);
            progressLog += `\n\n**Aborting: backup failed (${error.message}). Server files are untouched, starting everything back up.**`;
            await editProgress(interaction, progressLog);
            const notRestarted = await startInstances(allServerIds);
            if (notRestarted.length > 0) {
                progressLog += `\n**${notRestarted.join(', ')} did not come back up - start them from the panel.**`;
                await editProgress(interaction, progressLog);
            }
            await playerSync.releaseFreeze(syncFreeze, {
                report,
                stayReason: notRestarted.length > 0 ? `${notRestarted.join(', ')} did not come back up` : null
            });
            return;
        }

        progressLog += ` Done!`;
        await editProgress(interaction, progressLog);

        // PHASE B - each instance is merged from its OWN files and deployed on its own
        const instanceManifests = {};
        const failedInstances = [];
        const wipedInstances = [];
        const loaderFailed = [];
        const mainDir = `./${pack.tag}/compare/main`;

        for (const sid of allServerIds) {
            progressLog += `\n- Merging and deploying \`${sid}\`...`;
            await editProgress(interaction, progressLog);

            try {
                const result = await mergeAndDeployInstance(pack, sid, {
                    archivePath: archives[sid],
                    mainDir,
                    applyMerge: async () => merger.merge(`./${pack.tag}`, changeList),
                    protectedFiles,
                    zipName: `update_${pack.tag}_${sid}_${pack.newestFileID}.zip`,
                    deleteList: rootLists[sid],
                    extraTree: loaderPayload(bump, sid),
                    inspect: async (dir) => {
                        const customChanges = await comparator.findCustomChanges(dir, `./${pack.tag}/compare/old`);
                        return ` custom: ${customChanges.customFiles.length}, edited: ${customChanges.editedFiles.length}.`;
                    }
                });
                instanceManifests[sid] = result.manifest;
                const switched = await applyLoaderSwitch(pack, sid, bump);
                if (switched.failed) loaderFailed.push(sid);
                progressLog += `${result.note} Done!${switched.note}`;
            } catch (error) {
                sessionLogger.error('UpdateManager', `Deploy failed on ${sid}:`, error.message);
                progressLog += ` **FAILED: ${error.message}**`;
                failedInstances.push(sid);
                if (error.serverWiped) wipedInstances.push(sid);
                safeRm(mainDir);
            }
            await editProgress(interaction, progressLog);
        }

        // An instance whose deploy failed must not boot in a half-written state
        progressLog += `\n- Starting ${allServerIds.length > 1 ? 'all instances' : 'the server'}...`;
        await editProgress(interaction, progressLog);
        const notStarted = await startInstances(allServerIds, [...failedInstances, ...loaderFailed]);

        progressLog += ` Done!${notStartedWarning(notStarted)}${loaderFailedWarning(loaderFailed, bump)}${await safeInstanceDiff(instanceManifests, allServerIds)}`;
        // They are down until the loader is fixed, so the freeze stays for them too
        notStarted.push(...loaderFailed);
        progressLog += `\n- Update sequence completed. Cleaning up...`;
        await editProgress(interaction, progressLog);
        safeRm(`./${pack.tag}`);

        if (failedInstances.length > 0) {
            const safeToRetry = failedInstances.filter(sid => !wipedInstances.includes(sid));
            progressLog += ` Done!\n\n**WARNING: ${failedInstances.join(', ')} failed to deploy and were NOT started. The database was left unchanged.${safeToRetry.length > 0 ? ` ${safeToRetry.join(', ')} still have their files, so the update can be run again. Backups are in \`./vault/${pack.tag}/instances/\`.` : ""}**${wipedWarning(wipedInstances, pack.tag)}`;
            await editProgress(interaction, progressLog);
            await playerSync.releaseFreeze(syncFreeze, { report, stayReason: `${failedInstances.join(', ')} failed to deploy` });
            return;
        }

        progressLog += ` Done!\n- Updating data and sending update message...`;
        await editProgress(interaction, progressLog);
        await yggdrasil.updateServer(pack.tag, {
            modpack_version: newVersionNumber,
            fileID: pack.newestFileID,
            newestFileID: pack.newestFileID,
            requiresUpdate: false
        });

        // Runs after the database write, so its wait can never cost the version update.
        await playerSync.releaseFreeze(syncFreeze, {
            report,
            stayReason: notStarted.length > 0 ? `${notStarted.join(', ')} did not start` : null
        });

        //TODO ai summary ???
        const packData = await curseforge.getPackData(pack.modpackID);
        const changelogUrl = `https://www.curseforge.com/minecraft/modpacks/${packData.slug}/files/${pack.newestFileID}`;
        const updateMessageContent = updateMessage.replace("[PACKNAME]", pack.name)
            .replace("[NEWVERSION]", newVersionNumber)
            .replace("[OLDVERSION]", pack.modpackVersion)
            .replace("[CHANGELOGURL]", changelogUrl)
            .replace("[PINGROLE]", `<@&${pack.discordRoleId}>`)
            .replace("[SUMMARY]", "");

        const updateWebhook = {
            content: updateMessageContent,
            allowedMentions: announcementMentions(pack),
            username: pack.name,
            avatarURL: packData.logo.url,
        };

        await announceUpdate(pack, allServerIds, updateWebhook, { oldVersion: pack.modpackVersion, newVersion: newVersionNumber });

        // In-game "pack updated" card for players who join on the old client version.
        // Fire-and-forget on purpose: it swallows its own errors and never delays an update.
        notices.postPackUpdateEvent({
            tag: pack.tag,
            name: pack.name,
            version: newVersionNumber,
            changelogUrl: changelogUrl
        });

    },

    /**
     * Updates the server with the latest version of the modpack. (Feed The Beast)
     * @param {object} pack Object with the server data.
     * @param {object} interaction Object with the interaction data.(for Discord)
     */
    updateFTB: async function (pack, versionOverride, interaction, serverIds = null, options = {}) {
        assertSafeTag(pack);
        // Sorted so the order is deterministic rather than however the API listed them
        const allServerIds = (serverIds && serverIds.length > 0 ? [...serverIds] : [pack.serverId]).sort();
        const protectedFiles = perInstanceFiles.forTag(pack.tag);
        const newManifest = await modpacksch.getFTBPackManifest(pack.modpackID, pack.newestFileID);

        let newVersionNumber = getVersion(newManifest.name);
        if (versionOverride) newVersionNumber = versionOverride;

        const alert = alertScheduledUpdate.replace("[NEWVERSION]", newVersionNumber);

        let progressLog = `Update sequence started for **${pack.name}** (${pack.modpackVersion} -> ${newVersionNumber}).`;
        await editProgress(interaction, progressLog);
        const report = async (text) => {
            progressLog += text;
            await editProgress(interaction, progressLog);
        };

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        progressLog += `\n- Getting pack manifests...`;
        await editProgress(interaction, progressLog);


        const oldManifest = await modpacksch.getFTBPackManifest(pack.modpackID, pack.fileID);

        // Diagnostic logging for manifest structures
        sessionLogger.info('UpdateManager', `Old manifest has ${oldManifest.files.length} files`);
        sessionLogger.info('UpdateManager', `Sample old manifest file: ${JSON.stringify(oldManifest.files[0])}`);
        sessionLogger.info('UpdateManager', `New manifest has ${newManifest.files.length} files`);
        sessionLogger.info('UpdateManager', `Sample new manifest file: ${JSON.stringify(newManifest.files[0])}`);

        safeRm(`./${pack.tag}`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        let toCompressList = [];
        for (let file of oldManifest.files) {
            if (file.path === "./") toCompressList.push(file.name);
            const match = file.path.match(/\/([^/]+)/);
            const topDir = match ? match[1] : null;
            if (!toCompressList.includes(topDir) && topDir != null) toCompressList.push(topDir);
        }

        // Diagnostic logging for toCompressList
        sessionLogger.info('UpdateManager', `Generated toCompressList with ${toCompressList.length} items`);
        sessionLogger.info('UpdateManager', `toCompressList contents: ${JSON.stringify(toCompressList)}`);

        await sleep(5000);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        const volumeError = await checkVolumeSpace(manifestBytes(newManifest), allServerIds);
        if (volumeError) {
            progressLog += `\n\n**Aborting: ${volumeError} Nothing was touched.**`;
            await editProgress(interaction, progressLog);
            return;
        }

        // What the pack itself changed - identical for every instance, so computed once.
        // Before the stop: the pre-flight checks read it.
        progressLog += ` Done!\n- Comparing pack manifests...`;
        await editProgress(interaction, progressLog);
        const oldFilelist = oldManifest.files.filter(obj => !obj.clientonly);
        const newFilelist = newManifest.files.filter(obj => !obj.clientonly);
        const changeList = await comparator.findManifestChanges(oldFilelist, newFilelist);
        progressLog += ` Done!\n- **Files to delete**: ${changeList.deletions.length}, **Files to add**: ${changeList.additions.length}`;
        await editProgress(interaction, progressLog);

        const preflight = await runPreflight(allServerIds, {
            oldSizes: patchedJars.sizesFromManifest(oldFilelist),
            deletions: changeList.deletions,
            force: options.force === true,
            loader: {
                target: modloader.loaderFromManifest(newManifest),
                newJars: () => fetchChangedJars(newFilelist, changeList.additions, `./${pack.tag}/precheck`),
                workDir: `./${pack.tag}/loader`
            }
        }, report);
        safeRm(`./${pack.tag}/precheck`);
        if (!preflight) return;
        const bump = preflight.bump;

        const syncFreeze = await freezeAndShutdown(pack, allServerIds, { reason: `update ${pack.tag} ${newVersionNumber}` }, report);

        // PHASE A - back up every instance before anything destructive happens
        const vaultFileName = `${pack.tag}_${pack.modpackVersion}_${pack.fileID}.tar.gz`;
        progressLog += ` Done!\n- Backing up ${allServerIds.length > 1 ? `all ${allServerIds.length} instances` : 'the server'}...`;
        await editProgress(interaction, progressLog);

        let archives;
        try {
            archives = await backupAllInstances(pack, allServerIds, toCompressList, vaultFileName, protectedFiles);
        } catch (error) {
            sessionLogger.error('UpdateManager', 'Backup phase failed:', error.message);
            progressLog += `\n\n**Aborting: backup failed (${error.message}). Server files are untouched, starting everything back up.**`;
            await editProgress(interaction, progressLog);
            const notRestarted = await startInstances(allServerIds);
            if (notRestarted.length > 0) {
                progressLog += `\n**${notRestarted.join(', ')} did not come back up - start them from the panel.**`;
                await editProgress(interaction, progressLog);
            }
            await playerSync.releaseFreeze(syncFreeze, {
                report,
                stayReason: notRestarted.length > 0 ? `${notRestarted.join(', ')} did not come back up` : null
            });
            return;
        }

        progressLog += ` Done!`;
        await editProgress(interaction, progressLog);

        // PHASE B - each instance is merged from its OWN files and deployed on its own.
        // Note mergeFromManifest re-fetches the added files from the FTB CDN per instance;
        // no multi-instance FTB pack exists today, so the repeat download is acceptable.
        const instanceManifests = {};
        const failedInstances = [];
        const wipedInstances = [];
        const loaderFailed = [];
        const mainDir = `./${pack.tag}/compare/main`;

        for (const sid of allServerIds) {
            progressLog += `\n- Merging and deploying \`${sid}\`...`;
            await editProgress(interaction, progressLog);

            try {
                const result = await mergeAndDeployInstance(pack, sid, {
                    archivePath: archives[sid],
                    mainDir,
                    applyMerge: async (dir) => merger.mergeFromManifest(dir, changeList, newManifest, oldManifest),
                    protectedFiles,
                    zipName: `update_${pack.tag}_${sid}_${pack.newestFileID}.zip`,
                    deleteList: toCompressList,
                    extraTree: loaderPayload(bump, sid),
                    inspect: async (dir) => {
                        const currentManifest = manifest.generate(dir);
                        const customChanges = await comparator.findCustomManifestChanges(currentManifest, oldFilelist);
                        return ` custom: ${customChanges.customFiles.length}, edited: ${customChanges.editedFiles.length}.`;
                    }
                });
                instanceManifests[sid] = result.manifest;
                const switched = await applyLoaderSwitch(pack, sid, bump);
                if (switched.failed) loaderFailed.push(sid);
                progressLog += `${result.note} Done!${switched.note}`;
            } catch (error) {
                sessionLogger.error('UpdateManager', `Deploy failed on ${sid}:`, error.message);
                progressLog += ` **FAILED: ${error.message}**`;
                failedInstances.push(sid);
                if (error.serverWiped) wipedInstances.push(sid);
                safeRm(mainDir);
            }
            await editProgress(interaction, progressLog);
        }

        // An instance whose deploy failed must not boot in a half-written state
        progressLog += `\n- Starting ${allServerIds.length > 1 ? 'all instances' : 'the server'}...`;
        await editProgress(interaction, progressLog);
        const notStarted = await startInstances(allServerIds, [...failedInstances, ...loaderFailed]);

        progressLog += ` Done!${notStartedWarning(notStarted)}${loaderFailedWarning(loaderFailed, bump)}${await safeInstanceDiff(instanceManifests, allServerIds)}`;
        // They are down until the loader is fixed, so the freeze stays for them too
        notStarted.push(...loaderFailed);
        progressLog += `\n- Update sequence completed. Cleaning up...`;
        await editProgress(interaction, progressLog);
        safeRm(`./${pack.tag}`);

        if (failedInstances.length > 0) {
            const safeToRetry = failedInstances.filter(sid => !wipedInstances.includes(sid));
            progressLog += ` Done!\n\n**WARNING: ${failedInstances.join(', ')} failed to deploy and were NOT started. The database was left unchanged.${safeToRetry.length > 0 ? ` ${safeToRetry.join(', ')} still have their files, so the update can be run again. Backups are in \`./vault/${pack.tag}/instances/\`.` : ""}**${wipedWarning(wipedInstances, pack.tag)}`;
            await editProgress(interaction, progressLog);
            await playerSync.releaseFreeze(syncFreeze, { report, stayReason: `${failedInstances.join(', ')} failed to deploy` });
            return;
        }

        progressLog += ` Done!\n- Updating data and sending update message...`;
        await editProgress(interaction, progressLog);
        await yggdrasil.updateServer(pack.tag, {
            modpack_version: newVersionNumber,
            fileID: pack.newestFileID,
            newestFileID: pack.newestFileID,
            requiresUpdate: false
        });

        // Runs after the database write, so its wait can never cost the version update.
        await playerSync.releaseFreeze(syncFreeze, {
            report,
            stayReason: notStarted.length > 0 ? `${notStarted.join(', ')} did not start` : null
        });

        //TODO ai summary ???
        const packData = await modpacksch.getFTBPackData(pack.modpackID);
        const changelogUrl = `https://www.feed-the-beast.com/modpacks/${pack.modpackID}?tab=versions`;
        const updateMessageContent = updateMessage.replace("[PACKNAME]", pack.name)
            .replace("[NEWVERSION]", newVersionNumber)
            .replace("[OLDVERSION]", pack.modpackVersion)
            .replace("[CHANGELOGURL]", changelogUrl)
            .replace("[PINGROLE]", `<@&${pack.discordRoleId}>`)
            .replace("[SUMMARY]", "");

        const updateWebhook = {
            content: updateMessageContent,
            allowedMentions: announcementMentions(pack),
            username: pack.name,
            avatarURL: packData.art[0].url,
        };

        await announceUpdate(pack, allServerIds, updateWebhook, { oldVersion: pack.modpackVersion, newVersion: newVersionNumber });

        // In-game "pack updated" card for players who join on the old client version.
        // Fire-and-forget on purpose: it swallows its own errors and never delays an update.
        notices.postPackUpdateEvent({
            tag: pack.tag,
            name: pack.name,
            version: newVersionNumber,
            changelogUrl: changelogUrl
        });
    },

    /**
     * Restores an update from the list of available versions. Pterodactyl has trouble unpacking tar.gz files, so it repacks the backup to a zip file first.
     * @param {object} pack Object containing the server data.
     * @param {string} backup The backup file to restore from.
     * @param {object} interaction Object containing the interaction data. (for Discord)
     */
    restore: async function (pack, backup, interaction, serverIds = null) {
        assertSafeTag(pack);
        const allServerIds = (serverIds && serverIds.length > 0 ? [...serverIds] : [pack.serverId]).sort();

        let restoredPackData = backup.match(/^.+?_(.+)_(.+)\.tar\.gz$/);

        let progressLog = `Restore sequence started for **${pack.name}** (${pack.modpackVersion} -> ${restoredPackData[1]}).`;
        await editProgress(interaction, progressLog);
        const report = async (text) => {
            progressLog += text;
            await editProgress(interaction, progressLog);
        };

        // Each instance goes back to its OWN backup where one exists. Backups taken before
        // per-instance updates shipped are a single shared archive holding whichever instance
        // happened to be first, so those get the per-server snapshot laid over the top.
        //
        // Every instance is resolved AND read end to end before any of them is touched:
        // /restore offers the union of the names found under all instances, and a backup
        // phase that died part-way through leaves archives for only the first few - or a
        // truncated one, which passes every exists/non-zero check and only announces itself
        // when the unpack fails, on an instance that has already been wiped. Either way the
        // pack ends up split across two versions with everything stopped.
        progressLog += `\n- Checking the backups...`;
        await editProgress(interaction, progressLog);

        const sources = {};
        const unusable = [];
        for (const sid of allServerIds) {
            const candidates = [instanceVaultPath(pack.tag, sid, backup), `./vault/${pack.tag}/${backup}`];
            // A corrupt per-instance archive falls through to the shared one rather than
            // being preferred just because it is the more specific path
            const usable = [];
            for (const candidate of candidates) {
                if (fs.existsSync(candidate) && await unpacker.verify(candidate)) usable.push(candidate);
            }
            if (usable.length > 0) sources[sid] = usable[0];
            else unusable.push(sid);
        }

        if (unusable.length > 0) {
            progressLog += `\n\n**Aborting: no usable \`${backup}\` for ${unusable.join(', ')}. Nothing was touched.**`;
            await editProgress(interaction, progressLog);
            return;
        }
        progressLog += ` Done!`;

        const syncFreeze = await freezeAndShutdown(pack, allServerIds, { reason: `restore ${pack.tag} ${backup}`, restore: true }, report);

        const backupDir = `./${pack.tag}/backup`;
        const failedInstances = [];
        const wipedInstances = [];

        for (const sid of allServerIds) {
            const archivePath = sources[sid];
            const isShared = archivePath !== instanceVaultPath(pack.tag, sid, backup);

            progressLog += `\n- Restoring \`${sid}\` from ${isShared ? 'the shared backup' : 'its own backup'}...`;
            await editProgress(interaction, progressLog);

            try {
                if (!fs.existsSync(archivePath)) throw new Error(`no backup found at ${archivePath}`);

                rmRecursive(backupDir);
                await unpack(archivePath, backupDir);

                if (isShared) {
                    const perServerDir = `./vault/${pack.tag}/per-server/${sid}`;
                    const snapshot = perInstanceFiles.stashProtected(perServerDir, perInstanceFiles.listRelativeFiles(perServerDir));
                    const applied = perInstanceFiles.applyProtectedOverlay(backupDir, snapshot);
                    if (applied.length > 0) {
                        progressLog += ` (re-applied ${applied.join(', ')})`;
                        sessionLogger.info('UpdateManager', `Overlaid per-server files on ${sid}: ${applied.join(', ')}`);
                    }
                }

                const toDeleteList = fs.readdirSync(backupDir);
                const zipFile = `${pack.tag}_${sid}_${restoredPackData[1]}_${restoredPackData[2]}.zip`;
                await deployMergedTree(pack, sid, backupDir, zipFile, toDeleteList);
                safeRm(backupDir);
                progressLog += ` Done!`;
            } catch (error) {
                sessionLogger.error('UpdateManager', `Restore failed on ${sid}:`, error.message);
                progressLog += ` **FAILED: ${error.message}**`;
                failedInstances.push(sid);
                if (error.serverWiped) wipedInstances.push(sid);
                safeRm(backupDir);
            }
            await editProgress(interaction, progressLog);
        }

        // Instances are deliberately left stopped after a restore - start them by hand
        safeRm(`./${pack.tag}`);

        if (failedInstances.length > 0) {
            progressLog += `\n\n**WARNING: ${failedInstances.join(', ')} could not be restored. The database was left unchanged.**${wipedWarning(wipedInstances, pack.tag)}`;
            await editProgress(interaction, progressLog);
            await playerSync.reseedAndRelease(syncFreeze, allServerIds, { report, stayReason: `${failedInstances.join(', ')} could not be restored` });
            return;
        }

        progressLog += `\n- Restore sequence completed. Updating data...`;
        await editProgress(interaction, progressLog);

        await yggdrasil.updateServer(pack.tag, {
            modpack_version: restoredPackData[1],
            fileID: restoredPackData[2],
            requiresUpdate: true
        });

        // Runs after the database write: it waits for staff to start the instances, then reseeds them.
        await playerSync.reseedAndRelease(syncFreeze, allServerIds, { report });

    },

    /**
     * Updates the server with the latest version of the GregTech New Horizons modpack.
     * @param {object} pack Object with the server data.
     * @param {string} versionOverride Optional specific version to update to.
     * @param {object} interaction Object with the interaction data (for Discord).
     */
    updateGTNH: async function (pack, versionOverride, interaction, serverIds = null, options = {}) {
        assertSafeTag(pack);
        // Sorted so the order is deterministic rather than however the API listed them
        const allServerIds = (serverIds && serverIds.length > 0 ? [...serverIds] : [pack.serverId]).sort();
        const gtnh = require('../modules/gregtechnewhorizons');
        const protectedFiles = perInstanceFiles.forTag(pack.tag);

        let progressLog = `Update check started for **${pack.name}** (now ${pack.modpackVersion}).`;
        await editProgress(interaction, progressLog);
        const report = async (text) => {
            progressLog += text;
            await editProgress(interaction, progressLog);
        };

        const zips = await gtnhServerPacks(pack, versionOverride, allServerIds, report);
        if (!zips) return;
        const currentVersion = zips.current.version;
        const newestVersion = zips.newest.version;

        const order = gtnh.compareVersions(newestVersion, currentVersion);
        if (order === 0 || (!versionOverride && order < 0)) {
            const msg = `Server is already on the latest version (${currentVersion})!`;
            sessionLogger.info('UpdateManager', msg);
            await report(`\n- ${msg}`);
            return;
        }

        // Start the update process
        const alert = alertScheduledUpdate.replace("[NEWVERSION]", newestVersion);
        await report(`\n\nUpdate sequence started for **${pack.name}** (${currentVersion} -> ${newestVersion}).`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);
        // Clear working directory
        safeRm(`./${pack.tag}`);

        // Download server packs
        progressLog += `\n- Downloading new server pack (version ${newestVersion})...`;
        await editProgress(interaction, progressLog);
        await download(zips.newest.url, `./${pack.tag}/downloads/new/${pack.tag}_${newestVersion}.zip`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        progressLog += ` Done!\n- Downloading reference server pack (version ${currentVersion})...`;
        await editProgress(interaction, progressLog);
        await download(zips.current.url, `./${pack.tag}/downloads/old/${pack.tag}_${currentVersion}.zip`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        // Extract packs
        progressLog += ` Done!\n- Decompressing new pack files...`;
        await editProgress(interaction, progressLog);
        await decompress(`./${pack.tag}/downloads/new/${pack.tag}_${newestVersion}.zip`, `./${pack.tag}/compare/new`);
        await checkMods(`./${pack.tag}/compare/new`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        progressLog += ` Done!\n- Decompressing reference pack files...`;
        await editProgress(interaction, progressLog);
        await decompress(`./${pack.tag}/downloads/old/${pack.tag}_${currentVersion}.zip`, `./${pack.tag}/compare/old`);
        await checkMods(`./${pack.tag}/compare/old`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        const packZip = `./${pack.tag}/downloads/new/${pack.tag}_${newestVersion}.zip`;
        const diskError = checkDiskSpace(packZip, allServerIds.length) || await checkVolumeSpace(fileSize(packZip), allServerIds);
        if (diskError) {
            progressLog += `\n\n**Aborting: ${diskError} Nothing was touched.**`;
            await editProgress(interaction, progressLog);
            return;
        }

        // Get current server files
        let toCompressList = [];
        await fs.readdirSync(`./${pack.tag}/compare/old`).forEach(file => {
            toCompressList.push(file);
        });
        
        progressLog += ` Done!\n- Comparing pack versions...`;
        await editProgress(interaction, progressLog);
        // Compare old reference pack with new reference pack - same for every instance.
        // Before the stop: the pre-flight checks read it.
        const changeList = await comparator.compare(`./${pack.tag}/compare/old`, `./${pack.tag}/compare/new`);
        progressLog += ` Done!\n- **Files to delete**: ${changeList.deletions.length}, **Files to add**: ${changeList.additions.length}`;
        await editProgress(interaction, progressLog);

        // Helper function to get full relative path from various possible inputs
        function getPathFromEntry(entry) {
            if (typeof entry === 'string') {
                // If it's already a string path
                return entry.startsWith('/') ? entry.substring(1) : entry;
            } else if (typeof entry === 'object' && entry !== null) {
                // If it's an object from the comparator
                const objPath = entry.path;
                const objName = entry.name || entry.name1 || entry.name2;

                if (typeof objPath === 'string' && typeof objName === 'string') {
                    let fullPath = objPath.endsWith('/') ? objPath + objName : objPath + '/' + objName;
                    fullPath = fullPath.replace(/\/+/g, '/'); // Replace multiple slashes with one
                    return fullPath.startsWith('/') ? fullPath.substring(1) : fullPath;
                } else if (typeof entry.relativePath === 'string') {
                    // Handle potential alternative structure { relativePath: '...' }
                     return entry.relativePath.startsWith('/') ? entry.relativePath.substring(1) : entry.relativePath;
                }
            }
            // If input is invalid or path cannot be determined
            sessionLogger.warn('UpdateManager', 'Could not determine path from entry:', entry);
            return null;
        }

        // Filter out excluded files/folders from the standard change list BEFORE merging
        progressLog += `\n- Filtering excluded files from change list...`;
        await editProgress(interaction, progressLog);

        const originalDeletionCount = changeList.deletions.length;
        const originalAdditionCount = changeList.additions.length;

        // Create NEW filtered lists, don't modify original changeList directly yet
        const filteredDeletions = changeList.deletions.filter(entry => {
            const path = getPathFromEntry(entry);
            // Ensure path is valid before checking exclusion
            return typeof path === 'string' && !gtnh.isExcluded(path);
        });

        const filteredAdditions = changeList.additions.filter(entry => {
            const path = getPathFromEntry(entry);
            // Ensure path is valid before checking exclusion
            return typeof path === 'string' && !gtnh.isExcluded(path);
        });

        // Create a new object for the merge operation containing only filtered changes
        const filteredChangeList = {
            deletions: filteredDeletions,
            additions: filteredAdditions
        };

        const filteredDeletionCount = filteredDeletions.length;
        const filteredAdditionCount = filteredAdditions.length;

        progressLog += ` Done! Filtered ${originalDeletionCount - filteredDeletionCount} deletions and ${originalAdditionCount - filteredAdditionCount} additions.`;
        await editProgress(interaction, progressLog);

        const filteredDeleteList = toCompressList.filter(item => {
            // Don't delete excluded folders or files
            return !gtnh.isExcluded(item);
        });

        const preflight = await runPreflight(allServerIds, {
            oldSizes: patchedJars.sizesFromDir(`./${pack.tag}/compare/old/mods`),
            deletions: filteredChangeList.deletions,
            force: options.force === true,
            loader: null
        }, report);
        if (!preflight) return;

        const syncFreeze = await freezeAndShutdown(pack, allServerIds, { reason: `update ${pack.tag} ${newestVersion}` }, report);

        // PHASE A - back up every instance before anything destructive happens
        const vaultFileName = `${pack.tag}_${pack.modpackVersion}_${currentVersion}.tar.gz`;
        progressLog += ` Done!\n- Backing up ${allServerIds.length > 1 ? `all ${allServerIds.length} instances` : 'the server'}...`;
        await editProgress(interaction, progressLog);

        let archives;
        try {
            archives = await backupAllInstances(pack, allServerIds, toCompressList, vaultFileName, protectedFiles);
        } catch (error) {
            sessionLogger.error('UpdateManager', 'Backup phase failed:', error.message);
            progressLog += `\n\n**Aborting: backup failed (${error.message}). Server files are untouched, starting everything back up.**`;
            await editProgress(interaction, progressLog);
            const notRestarted = await startInstances(allServerIds);
            if (notRestarted.length > 0) {
                progressLog += `\n**${notRestarted.join(', ')} did not come back up - start them from the panel.**`;
                await editProgress(interaction, progressLog);
            }
            await playerSync.releaseFreeze(syncFreeze, {
                report,
                stayReason: notRestarted.length > 0 ? `${notRestarted.join(', ')} did not come back up` : null
            });
            return;
        }

        progressLog += ` Done!`;
        await editProgress(interaction, progressLog);

        // PHASE B - each instance is merged from its OWN files and deployed on its own
        const instanceManifests = {};
        const failedInstances = [];
        const wipedInstances = [];
        const mainDir = `./${pack.tag}/compare/main`;

        for (const sid of allServerIds) {
            progressLog += `\n- Merging and deploying \`${sid}\`...`;
            await editProgress(interaction, progressLog);

            try {
                const result = await mergeAndDeployInstance(pack, sid, {
                    archivePath: archives[sid],
                    mainDir,
                    applyMerge: async () => merger.merge(`./${pack.tag}`, filteredChangeList),
                    protectedFiles,
                    zipName: `update_${pack.tag}_${sid}_${newestVersion}.zip`,
                    deleteList: filteredDeleteList,
                    inspect: async (dir) => {
                        const customChanges = await comparator.findCustomChanges(dir, `./${pack.tag}/compare/old`);
                        return ` custom: ${customChanges.customFiles.length}, edited: ${customChanges.editedFiles.length}.`;
                    }
                });
                instanceManifests[sid] = result.manifest;
                progressLog += `${result.note} Done!`;
            } catch (error) {
                sessionLogger.error('UpdateManager', `Deploy failed on ${sid}:`, error.message);
                progressLog += ` **FAILED: ${error.message}**`;
                failedInstances.push(sid);
                if (error.serverWiped) wipedInstances.push(sid);
                safeRm(mainDir);
            }
            await editProgress(interaction, progressLog);
        }

        // An instance whose deploy failed must not boot in a half-written state
        progressLog += `\n- Starting ${allServerIds.length > 1 ? 'all instances' : 'the server'}...`;
        await editProgress(interaction, progressLog);
        const notStarted = await startInstances(allServerIds, failedInstances);

        progressLog += ` Done!${notStartedWarning(notStarted)}${await safeInstanceDiff(instanceManifests, allServerIds)}`;
        progressLog += `\n- Update sequence completed. Cleaning up...`;
        await editProgress(interaction, progressLog);
        safeRm(`./${pack.tag}`); // Clean up temp directory

        if (failedInstances.length > 0) {
            const safeToRetry = failedInstances.filter(sid => !wipedInstances.includes(sid));
            progressLog += ` Done!\n\n**WARNING: ${failedInstances.join(', ')} failed to deploy and were NOT started. The database was left unchanged.${safeToRetry.length > 0 ? ` ${safeToRetry.join(', ')} still have their files, so the update can be run again. Backups are in \`./vault/${pack.tag}/instances/\`.` : ""}**${wipedWarning(wipedInstances, pack.tag)}`;
            await editProgress(interaction, progressLog);
            await playerSync.releaseFreeze(syncFreeze, { report, stayReason: `${failedInstances.join(', ')} failed to deploy` });
            return;
        }

        progressLog += ` Done!\n- Updating data and sending update message...`;
        await editProgress(interaction, progressLog);
        // Use consistent database update
        await yggdrasil.updateServer(pack.tag, {
            modpack_version: newestVersion,
            requiresUpdate: false
        });

        // Runs after the database write, so its wait can never cost the version update.
        await playerSync.releaseFreeze(syncFreeze, {
            report,
            stayReason: notStarted.length > 0 ? `${notStarted.join(', ')} did not start` : null
        });

        // Use consistent webhook structure
        // Note: GTNH doesn't have a specific pack data endpoint like CF/FTB for logo/summary
        const changelogUrl = `https://wiki.gtnewhorizons.com/wiki/Upcoming_Features`; // Standard GTNH changelog link
        const updateMessageContent = updateMessage.replace("[PACKNAME]", pack.name)
            .replace("[NEWVERSION]", newestVersion)
            .replace("[OLDVERSION]", currentVersion) // Use the extracted currentVersion
            .replace("[CHANGELOGURL]", changelogUrl)
            .replace("[PINGROLE]", `<@&${pack.discordRoleId}>`)
            .replace("[SUMMARY]", "Check the GTNH wiki for detailed changes."); // Placeholder summary

        const updateWebhook = {
            content: updateMessageContent,
            allowedMentions: announcementMentions(pack),
            username: `${pack.name} Updater`, // Consistent username
            avatarURL: "", // No standard avatar for GTNH packs
        };

        if (active) {
            await announceUpdate(pack, allServerIds, updateWebhook, { oldVersion: currentVersion, newVersion: newestVersion });
        }

        // In-game "pack updated" card for players who join on the old client version.
        // Fire-and-forget on purpose: it swallows its own errors and never delays an update.
        notices.postPackUpdateEvent({
            tag: pack.tag,
            name: pack.name,
            version: newestVersion,
            changelogUrl: changelogUrl
        });

        progressLog += ` Done!\n\n**Update completed successfully!** The server **${pack.name}** is now running GTNH version **${newestVersion}**.`;
        await editProgress(interaction, progressLog);
    },

    /**
     * Updates the server with a version of GregTech Odyssey from GitHub releases.
     * Multi-instance aware: per-server files (difficulty, ports) are snapshotted from each
     * instance before deploy and written back after, so instances keep their identity.
     * @param {object} pack Object with the server data.
     * @param {string} versionOverride Release tag to update to (latest release if omitted).
     * @param {object} interaction Object with the interaction data (for Discord).
     * @param {Array} serverIds Pterodactyl server ids of all instances sharing the tag.
     */
    updateGTO: async function (pack, versionOverride, interaction, serverIds = null, options = {}) {
        assertSafeTag(pack);
        // Sorted so the order is deterministic rather than however the API listed them
        const allServerIds = (serverIds && serverIds.length > 0 ? [...serverIds] : [pack.serverId]).sort();
        const gto = require('../modules/gregtechodyssey');
        const protectedFiles = gto.perServerFiles;

        // Resolve the target release
        let newRelease;
        if (versionOverride) {
            newRelease = await gto.resolveVersion(versionOverride);
            if (!newRelease) {
                const errorMsg = `Version ${versionOverride} not found in GTO releases (or it has no server pack asset)!`;
                sessionLogger.error('UpdateManager', errorMsg);
                await editProgress(interaction, errorMsg);
                return;
            }
        } else {
            newRelease = await gto.getLatestVersion();
        }

        // The old reference pack is mandatory: without it the three-way merge cannot
        // separate admin changes from pack changes, so abort instead of guessing.
        const oldRelease = await gto.resolveVersion(pack.modpackVersion);
        if (!oldRelease) {
            const errorMsg = `Current version ${pack.modpackVersion} not found in GTO releases! The old reference pack is required for a safe three-way merge. Aborting - nothing was touched.`;
            sessionLogger.error('UpdateManager', errorMsg);
            await editProgress(interaction, errorMsg);
            return;
        }

        const currentVersion = oldRelease.tag;
        const newestVersion = newRelease.tag;

        if (currentVersion === newestVersion) {
            const msg = `Server is already on the latest version (${currentVersion})!`;
            sessionLogger.info('UpdateManager', msg);
            await editProgress(interaction, msg);
            return;
        }

        const alert = alertScheduledUpdate.replace("[NEWVERSION]", newestVersion);
        let progressLog = `Update sequence started for **${pack.name}** (${currentVersion} -> ${newestVersion}).`;
        await editProgress(interaction, progressLog);
        const report = async (text) => {
            progressLog += text;
            await editProgress(interaction, progressLog);
        };

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);
        // Clear working directory
        safeRm(`./${pack.tag}`);

        // Download server packs
        progressLog += `\n- Downloading new server pack (version ${newestVersion})...`;
        await editProgress(interaction, progressLog);
        await download(newRelease.url, `./${pack.tag}/downloads/new/${pack.tag}_${newestVersion}.zip`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        progressLog += ` Done!\n- Downloading reference server pack (version ${currentVersion})...`;
        await editProgress(interaction, progressLog);
        await download(oldRelease.url, `./${pack.tag}/downloads/old/${pack.tag}_${currentVersion}.zip`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        // Extract packs (checkMods hoists the zip's top-level server/ directory)
        progressLog += ` Done!\n- Decompressing new pack files...`;
        await editProgress(interaction, progressLog);
        await decompress(`./${pack.tag}/downloads/new/${pack.tag}_${newestVersion}.zip`, `./${pack.tag}/compare/new`);
        await checkMods(`./${pack.tag}/compare/new`);

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        progressLog += ` Done!\n- Decompressing reference pack files...`;
        await editProgress(interaction, progressLog);
        await decompress(`./${pack.tag}/downloads/old/${pack.tag}_${currentVersion}.zip`, `./${pack.tag}/compare/old`);
        await checkMods(`./${pack.tag}/compare/old`);

        // The zips nest everything under server/ - if hoisting failed the comparison
        // would diff garbage and the merge would wreck the server, so verify mods/ landed.
        if (!fs.existsSync(`./${pack.tag}/compare/new/mods`) || !fs.existsSync(`./${pack.tag}/compare/old/mods`)) {
            const errorMsg = `Pack layout check failed: no mods folder after extraction. The GTO zip layout may have changed. Aborting - nothing was touched.`;
            sessionLogger.error('UpdateManager', errorMsg);
            await editProgress(interaction, progressLog + `\n\n**${errorMsg}**`);
            return;
        }

        for (const sid of allServerIds) await pterodactyl.sendCommand(sid, alert);

        const packZip = `./${pack.tag}/downloads/new/${pack.tag}_${newestVersion}.zip`;
        const diskError = checkDiskSpace(packZip, allServerIds.length) || await checkVolumeSpace(fileSize(packZip), allServerIds);
        if (diskError) {
            progressLog += `\n\n**Aborting: ${diskError} Nothing was touched.**`;
            await editProgress(interaction, progressLog);
            return;
        }

        // Get current server files
        let toCompressList = [];
        await fs.readdirSync(`./${pack.tag}/compare/old`).forEach(file => {
            toCompressList.push(file);
        });

        progressLog += ` Done!\n- Comparing pack versions...`;
        await editProgress(interaction, progressLog);
        // Compare old reference pack with new reference pack - same for every instance.
        // Before the stop: the pre-flight checks read it.
        const changeList = await comparator.compare(`./${pack.tag}/compare/old`, `./${pack.tag}/compare/new`);
        progressLog += ` Done!\n- **Files to delete**: ${changeList.deletions.length}, **Files to add**: ${changeList.additions.length}`;
        await editProgress(interaction, progressLog);

        // Helper function to get full relative path from various possible inputs
        function getPathFromEntry(entry) {
            if (typeof entry === 'string') {
                return entry.startsWith('/') ? entry.substring(1) : entry;
            } else if (typeof entry === 'object' && entry !== null) {
                const objPath = entry.path;
                const objName = entry.name || entry.name1 || entry.name2;

                if (typeof objPath === 'string' && typeof objName === 'string') {
                    let fullPath = objPath.endsWith('/') ? objPath + objName : objPath + '/' + objName;
                    fullPath = fullPath.replace(/\/+/g, '/');
                    return fullPath.startsWith('/') ? fullPath.substring(1) : fullPath;
                } else if (typeof entry.relativePath === 'string') {
                    return entry.relativePath.startsWith('/') ? entry.relativePath.substring(1) : entry.relativePath;
                }
            }
            sessionLogger.warn('UpdateManager', 'Could not determine path from entry:', entry);
            return null;
        }

        // Filter out excluded files/folders from the standard change list BEFORE merging
        progressLog += `\n- Filtering excluded files from change list...`;
        await editProgress(interaction, progressLog);

        const originalDeletionCount = changeList.deletions.length;
        const originalAdditionCount = changeList.additions.length;

        const filteredDeletions = changeList.deletions.filter(entry => {
            const path = getPathFromEntry(entry);
            return typeof path === 'string' && !gto.isExcluded(path);
        });

        const filteredAdditions = changeList.additions.filter(entry => {
            const path = getPathFromEntry(entry);
            return typeof path === 'string' && !gto.isExcluded(path);
        });

        const filteredChangeList = {
            deletions: filteredDeletions,
            additions: filteredAdditions
        };

        progressLog += ` Done! Filtered ${originalDeletionCount - filteredDeletions.length} deletions and ${originalAdditionCount - filteredAdditions.length} additions.`;
        await editProgress(interaction, progressLog);

        const filteredDeleteList = toCompressList.filter(item => {
            // Don't delete excluded folders or files
            return !gto.isExcluded(item);
        });

        const preflight = await runPreflight(allServerIds, {
            oldSizes: patchedJars.sizesFromDir(`./${pack.tag}/compare/old/mods`),
            deletions: filteredChangeList.deletions,
            force: options.force === true,
            loader: null
        }, report);
        if (!preflight) return;

        const syncFreeze = await freezeAndShutdown(pack, allServerIds, { reason: `update ${pack.tag} ${newestVersion}` }, report);

        // PHASE A - back up every instance before anything destructive happens
        const vaultFileName = `${pack.tag}_${pack.modpackVersion}_${currentVersion}.tar.gz`;
        progressLog += ` Done!\n- Backing up ${allServerIds.length > 1 ? `all ${allServerIds.length} instances` : 'the server'} (protecting ${protectedFiles.join(', ')})...`;
        await editProgress(interaction, progressLog);

        let archives;
        try {
            archives = await backupAllInstances(pack, allServerIds, toCompressList, vaultFileName, protectedFiles);
        } catch (error) {
            sessionLogger.error('UpdateManager', 'Backup phase failed:', error.message);
            progressLog += `\n\n**Aborting: backup failed (${error.message}). Server files are untouched, starting everything back up.**`;
            await editProgress(interaction, progressLog);
            const notRestarted = await startInstances(allServerIds);
            if (notRestarted.length > 0) {
                progressLog += `\n**${notRestarted.join(', ')} did not come back up - start them from the panel.**`;
                await editProgress(interaction, progressLog);
            }
            await playerSync.releaseFreeze(syncFreeze, {
                report,
                stayReason: notRestarted.length > 0 ? `${notRestarted.join(', ')} did not come back up` : null
            });
            return;
        }

        progressLog += ` Done!`;
        await editProgress(interaction, progressLog);

        // PHASE B - each instance is merged from its OWN files and deployed on its own.
        // Difficulty and ports ride along in the archive rather than being written back
        // afterwards, so there is no post-deploy write that can fail and strand an instance.
        const instanceManifests = {};
        const failedInstances = [];
        const wipedInstances = [];
        const mainDir = `./${pack.tag}/compare/main`;

        for (const sid of allServerIds) {
            progressLog += `\n- Merging and deploying \`${sid}\`...`;
            await editProgress(interaction, progressLog);

            try {
                const result = await mergeAndDeployInstance(pack, sid, {
                    archivePath: archives[sid],
                    mainDir,
                    applyMerge: async () => merger.merge(`./${pack.tag}`, filteredChangeList),
                    protectedFiles,
                    zipName: `update_${pack.tag}_${sid}_${newestVersion}.zip`,
                    deleteList: filteredDeleteList,
                    inspect: async (dir) => {
                        const customChanges = await comparator.findCustomChanges(dir, `./${pack.tag}/compare/old`);
                        return ` custom: ${customChanges.customFiles.length}, edited: ${customChanges.editedFiles.length}.`;
                    }
                });
                instanceManifests[sid] = result.manifest;
                progressLog += `${result.note} Done!`;
            } catch (error) {
                sessionLogger.error('UpdateManager', `Deploy failed on ${sid}:`, error.message);
                progressLog += ` **FAILED: ${error.message}**`;
                failedInstances.push(sid);
                if (error.serverWiped) wipedInstances.push(sid);
                safeRm(mainDir);
            }
            await editProgress(interaction, progressLog);
        }

        // An instance whose deploy failed must not boot with another one's identity
        progressLog += `\n- Starting ${allServerIds.length > 1 ? 'all instances' : 'the server'}...`;
        await editProgress(interaction, progressLog);
        const notStarted = await startInstances(allServerIds, failedInstances);

        progressLog += ` Done!${notStartedWarning(notStarted)}${await safeInstanceDiff(instanceManifests, allServerIds)}`;
        progressLog += `\n- Update sequence completed. Cleaning up...`;
        await editProgress(interaction, progressLog);
        safeRm(`./${pack.tag}`); // Clean up temp directory

        if (failedInstances.length > 0) {
            const safeToRetry = failedInstances.filter(sid => !wipedInstances.includes(sid));
            progressLog += ` Done!\n\n**WARNING: ${failedInstances.join(', ')} failed to deploy and were NOT started. The database was left unchanged.${safeToRetry.length > 0 ? ` ${safeToRetry.join(', ')} still have their files, so the update can be run again. Backups are in \`./vault/${pack.tag}/instances/\`, per-server files in \`./vault/${pack.tag}/per-server/\`.` : ""}**${wipedWarning(wipedInstances, pack.tag)}`;
            await editProgress(interaction, progressLog);
            await playerSync.releaseFreeze(syncFreeze, { report, stayReason: `${failedInstances.join(', ')} failed to deploy` });
            return;
        }

        progressLog += ` Done!\n- Updating data and sending update message...`;
        await editProgress(interaction, progressLog);
        await yggdrasil.updateServer(pack.tag, {
            modpack_version: newestVersion,
            requiresUpdate: false
        });

        // Runs after the database write, so its wait can never cost the version update.
        await playerSync.releaseFreeze(syncFreeze, {
            report,
            stayReason: notStarted.length > 0 ? `${notStarted.join(', ')} did not start` : null
        });

        const changelogUrl = newRelease.htmlUrl;
        const updateMessageContent = updateMessage.replace("[PACKNAME]", pack.name)
            .replace("[NEWVERSION]", newestVersion)
            .replace("[OLDVERSION]", currentVersion)
            .replace("[CHANGELOGURL]", changelogUrl)
            .replace("[PINGROLE]", `<@&${pack.discordRoleId}>`)
            .replace("[SUMMARY]", "Check the GitHub release for detailed changes.");

        const updateWebhook = {
            content: updateMessageContent,
            allowedMentions: announcementMentions(pack),
            username: `${pack.name} Updater`,
            avatarURL: "",
        };

        if (active) {
            await announceUpdate(pack, allServerIds, updateWebhook, { oldVersion: currentVersion, newVersion: newestVersion });
        }

        // In-game "pack updated" card for players who join on the old client version.
        // Fire-and-forget on purpose: it swallows its own errors and never delays an update.
        notices.postPackUpdateEvent({
            tag: pack.tag,
            name: pack.name,
            version: newestVersion,
            changelogUrl: changelogUrl
        });

        progressLog += ` Done!\n\n**Update completed successfully!** The server **${pack.name}** is now running GTO version **${newestVersion}**.`;
        await editProgress(interaction, progressLog);
    },
};
