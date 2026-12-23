# Skipped daily reboots and the calm moment

Both are off by default. They live in `config.json` under `scheduler.rebootScheduler` and are read at the start of VU.

## Skip rule (`modules/skipReboots.js`)

```json
"skipReboots": {
  "enabled": true,
  "dryRun": false,
  "limitDays": { "<serverId>": 2 },
  "prometheusUrl": "<the prom-ro address, valhalla-monitoring/docker-compose.override.yml>"
}
```

- A server that is not in `limitDays` has limit 1: it reboots every day and costs no request.
- With limit 2 a server skips one daily reboot and takes the next. The rule compares the uptime at the next daily run with the limit plus `graceHours` (3).
- Checks, in order: boot time and limit, active `scheduled_reboot` and `end_reset` jobs, flag files, panel settings against the startup picture, no top-level folder or root file gone since the picture, heap floor plus one day of growth (80 % of the heap), container memory plus one day of growth (90 % of its limit), tick time (45 ms, and at most 10 ms more than after the boot), files changed since the boot.
- Every folder of the server dir is looked at, also one nobody knows. Left out are the world (except `datapacks` and `serverconfig`), logs, backups, caches and copies of load folders that were put aside (`config-old293`): `LEFT_OUT` in the module. A folder that is renamed, away or into place, counts as a change.
- A missing, failed or old answer fails its check. A failed check means the reboot runs.
- Each verdict is one log line: `Daily reboot skipped: ...` or `Daily reboot as usual: ...`. A skip names the folders that were not looked at. Skips are also in `reboot_history` as `skippedByRule`.
- One run has 3 minutes for all servers, because its numbers are read once and a tick sample may be 3 minutes old. That is about 15 small packs at 11 s each; a pack with 1000 folders alone takes about a minute. The servers after that reboot, and the line `Skip rule: 20 with a limit, 16 skipped, 0 reboot as usual, 4 not decided in time` tells how many.
- `dryRun: true` logs the verdicts and reboots everything.
- The startup picture (`.cache/skip-reboots.json`, hashes of the settings and the top-level names) is taken within 5 min of a start. A server can skip from the first daily run after a start that VU saw with the rule on.
- Prometheus needs `PROMETHEUS_RO_TOKEN` in `.env`, like the quiet slots.

Dry run, reads only: `node scripts/skip-reboots.js [--only nfu,tj] [--limit 2]`. It runs every check. Read the failed ones before a server gets a limit: a file that the server writes itself blocks every skip until it is in `ignoreFiles`.

### Tools that need the next stop or boot must flag the server

Watchers that wait for a stop, files staged outside the server dir and offline edits are invisible to the checks. Such a tool writes a flag after its arm checks:

- on a node: `scripts/reboot-needed.sh <server dir> <job> "<reason>" [--keep]`
- over the panel: `node scripts/reboot-needed.js <serverId> <job> "<reason>" [--keep]`
- by hand: `mkdir -p <server dir>/.reboot-needed && echo "<reason>" > <server dir>/.reboot-needed/<job>`

The flag counts until the next boot. With `--keep` it counts at every boot until `--clear`; use it for a watcher that can let a stop pass. A `.keep` flag also ends a skip at once, without a config change.

### Limits

- A config file edited between the start of the JVM and 2 min after the server is up looks like the boot's own writes. Flag such an edit. A new or replaced jar is seen at any time, a removed one only after these 2 min.
- A panel change between the start and the startup picture (up to 5 min) is part of the picture and is not seen. Flag it.
- Servers that start through the standby supervisor always reboot.
- The file check costs one panel request per folder (150 to 300 on the 1.12.2 and 1.7.10 packs, up to 3300 on the big ones; `maxDirs` 1500 stops it).
- ftbquests, FTB Ranks and Lootr files are rewritten or edited live on some packs. They count as changed. `ignoreFiles` takes regexes for files a server writes itself.

## Calm moment (`modules/calmMoment.js`)

```json
"calmMoment": { "enabled": true, "servers": ["<serverId>"], "windowMinutes": 5 }
```

After the countdown of a daily reboot the stop waits until no player is busy, at most `windowMinutes` (10 is the maximum: Bifrost counts a stop later than 15 min after `fireAt` as an outage).

VU resets a daily run after 2 h, and then the servers at its end do not reboot. So all waits of one run share the time that is left: `latestStops` works out for each server how late it may stop so that every server after it still ends 5 min before the reset, with `rebootMinutes` (8) for each reboot. A server without time left does not wait, and its countdown doc has no `calmUntil`. With the run of 2026-12-22 (118 min) only batches 3 and 4 can wait; batches 1 and 2 and the three evol servers cannot.

A `/reboot-cancel` during the wait closes the countdown doc like one during the countdown. VU writes `calmUntil` into the `reboot_events` doc and reads `valhallamc.reboot_calm`, one doc per server, which Bifrost has to write. The shape is at the top of the module. No fresh doc means no wait, so without the Bifrost side nothing changes.
