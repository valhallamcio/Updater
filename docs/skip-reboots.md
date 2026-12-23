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
- Checks, in order: boot time and limit, active `scheduled_reboot` and `end_reset` jobs, flag files, panel settings against the startup picture, heap floor plus one day of growth (80 % of the heap), tick time (45 ms, and at most 10 ms more than after the boot), files changed since the boot.
- A missing, failed or old answer fails its check. A failed check means the reboot runs.
- Each verdict is one log line: `Daily reboot skipped: ...` or `Daily reboot as usual: ...`. Skips are also in `reboot_history` as `skippedByRule`.
- `dryRun: true` logs the verdicts and reboots everything.
- The startup picture (`.cache/skip-reboots.json`, hashes only) is taken within 5 min of a start. A server can skip from the first daily run after a start that VU saw with the rule on.
- Prometheus needs `PROMETHEUS_RO_TOKEN` in `.env`, like the quiet slots.

Dry run, reads only: `node scripts/skip-reboots.js [--only nfu,tj] [--limit 2]`. It runs every check and names the folders it does not look at. Read that list before a server gets a limit.

### Tools that need the next stop or boot must flag the server

Watchers that wait for a stop, files staged outside the server dir and offline edits are invisible to the checks. Such a tool writes a flag after its arm checks:

- on a node: `scripts/reboot-needed.sh <server dir> <job> "<reason>" [--keep]`
- over the panel: `node scripts/reboot-needed.js <serverId> <job> "<reason>" [--keep]`
- by hand: `mkdir -p <server dir>/.reboot-needed && echo "<reason>" > <server dir>/.reboot-needed/<job>`

The flag counts until the next boot. With `--keep` it counts at every boot until `--clear`; use it for a watcher that can let a stop pass. A `.keep` flag also ends a skip at once, without a config change.

### Limits

- A config file edited between the start of the JVM and 2 min after the server is up looks like the boot's own writes. Flag such an edit. Jars are seen at any time.
- Servers that start through the standby supervisor always reboot.
- The file check costs one panel request per folder (150 to 250 on the 1.12.2 and 1.7.10 packs, up to 2400 on the big ones; `maxDirs` 1500 stops it).
- ftbquests, FTB Ranks and Lootr files are rewritten or edited live on some packs. They count as changed. `ignoreFiles` takes regexes for files a server writes itself.

## Calm moment (`modules/calmMoment.js`)

```json
"calmMoment": { "enabled": true, "servers": ["<serverId>"], "windowMinutes": 5 }
```

After the countdown of a daily reboot the stop waits until no player is busy, at most `windowMinutes` (10 is the maximum: Bifrost counts a stop later than 15 min after `fireAt` as an outage). VU writes `calmUntil` into the `reboot_events` doc and reads `valhallamc.reboot_calm`, one doc per server, which Bifrost has to write. The shape is at the top of the module. No fresh doc means no wait, so without the Bifrost side nothing changes.
