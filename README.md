# Valhalla Updater

Valhalla Updater is a comprehensive Minecraft server management platform built for the [ValhallaMC Network](https://dc.valhallamc.io/). What started as a simple modpack update tool has evolved into a full-featured automation suite handling everything from modpack updates and server reboots to player statistics and real-time monitoring — all managed through Discord.

## Multi-instance packs

Several packs are served by more than one Pterodactyl instance sharing a single mongo tag —
`il2`, `pri`, `mg2` and `gto`. Those instances legitimately differ: ports, AdvancedBackups
destination, prometheus metrics port, admin-added scripts.

Updates handle this by treating each instance as its own server. The reference packs are
downloaded once, then **every instance is backed up, three-way merged and deployed from its
own files** — one instance's files never enter another's merge, so instance-specific state
survives without anyone having to enumerate it.

Update sequence for a multi-instance tag:

1. Download the old and new reference packs (once, shared by all instances).
2. Stop every instance.
3. **Phase A** — archive each instance to `vault/<tag>/instances/<serverId>/` and snapshot its
   identity files to `vault/<tag>/per-server/<serverId>/`. If any of this fails the update
   aborts and restarts every instance with their files untouched.
4. **Phase B** — for each instance in turn: unpack its own archive, apply the pack's changes,
   lay its identity files back over the result, then upload and deploy. The upload is verified
   on the panel before anything is deleted.
5. Start the instances that succeeded; leave any that failed stopped and report them.
6. Only once every instance succeeded, update the database and send the announcement — so a
   partial failure leaves `requiresUpdate` set and the whole tag can simply be re-run.
7. Report a content-hashed diff of what still differs between instances.

On top of that, `modules/perInstanceFiles.js` force-protects the files that must never be taken
from the pack itself even when the pack ships a new copy:

- `server.properties` (ports, watchdog timeout)
- `config/AdvancedBackups.properties` (backup destination and schedule — a shared path corrupts
  the incremental chain for every instance writing into it)
- `config/prometheus_exporter-server.toml` (metrics `listen_port` — a shared port means one JVM
  fails to bind)

GTO adds `config/gtocore.yaml` for its Normal/Expert difficulty split; IL2 adds
`config/servercore/config.yml` + `config/immersive_optimization.json` (the MineColonies
citizen-distance exemptions in ServerCore + Immersive Optimization — a pack update re-shipping
them reverts the 2026-08-01 colonist fix). Per-tag additions can go
under `multiInstance.protectedFiles` in `config/config.json`.

`/restore` follows the same rule: each instance goes back to its own archive where one exists,
falling back to a legacy shared archive with the per-server snapshot laid over the top.

## Features

### Modpack Management

- **Automatic Updates** — Detects and applies modpack updates from CurseForge, FeedTheBeast, and GregTech New Horizons
- **Backup & Restore** — Automatically backs up server files before every update, with full restore capability
- **Two-Level File Comparison** — Detects which custom server files were overwritten during an update, so nothing slips through unnoticed

### Server Management

- **Intelligent Reboot Scheduling** — Reboots servers during configurable time windows, only when player count drops below a threshold
- **Batch Processing** — Groups servers by Pterodactyl node for efficient, staggered reboots
- **Remote Command Execution** — Run console commands on any server directly from Discord, with retry logic
- **Player-Triggered Commands** — Configure commands that execute automatically when specific players join

### Discord Integration

- **18 Slash Commands** — Full server management from Discord (see [Commands](#discord-commands) below)
- **Live Server Embeds** — Auto-updating Discord messages showing real-time server status
- **Webhook Notifications** — Update alerts, reboot progress, and error reporting pushed to Discord channels
- **Automatic Role Management** — Assigns Discord roles for each modpack server automatically

### Monitoring & Stats

- **ValhallaMC Wrapped** — Spotify Wrapped-style player statistics with playtime, activity breakdowns, and personalized summaries
- **Server Performance Metrics** — CPU, memory, and uptime stats for all servers
- **Live Player Tracking** — Real-time player counts and online player lists per server
- **Reboot History** — Detailed logs of all reboot activity with timing and outcome data

### Yggdrasil Integration

- **Real-Time Events** — WebSocket connection to ValhallaMC's Yggdrasil API for live server and player data
- **Player Event Tracking** — Monitors join/leave events across all servers in real time

### Infrastructure

- **Pterodactyl Panel Integration** — Full server control with API rate limiting and per-caller usage tracking
- **MongoDB Backend** — Persistent storage for server configs, tickets, reboot history, and live embed state
- **Modular Scheduler System** — Plug-and-play schedulers managed through a central scheduler manager
- **Advanced Logging** — Session logger with circular buffer, file rotation, multiple log levels, and memory snapshots

## Discord Commands

| Command | Description |
| --- | --- |
| `/update <server>` | Run an update sequence on a server |
| `/restore <server> <backup>` | Restore a server from a backup |
| `/checkForUpdates` | Manually check all servers for available updates |
| `/servers` | Show all servers with online status |
| `/servers-live` | Create an auto-updating server status embed |
| `/online` | Show online players across all servers |
| `/stats` | Show server performance stats |
| `/execute <server> <command>` | Execute a console command on a server. A tag runs on every instance and reports each one; an instance choice runs on that one only |
| `/give-item`, `/remove-item`, `/restore-inventory`, `/inventory`, `/rescue`, `/quest`, `/account-reset` | Look at or change one player over the server link. `player` takes a name or an id. A name with more than one holder, now or earlier, asks which player is meant. What goes out per operation: [docs/ops-by-id.md](docs/ops-by-id.md) |
| `/sync-group <status\|freeze\|unfreeze> <group>` | Read a player sync group, or pause and open moves between its instances. `unfreeze` refuses while an instance is down or on another pack unless `force:true` |
| `/schedule-reboot` | Manage automatic reboots (status, force, enable, disable, history, abort, cleanup) |
| `/schedule-execute` | Manually execute scheduled operations or run commands across servers |
| `/schedule-player` | Configure player-triggered commands (create, list, disable, delete) |
| `/schedule-status` | View comprehensive scheduler system status |
| `/wrapped [player]` | Get your personal ValhallaMC Wrapped player stats |
| `/tickets <user>` | Show a user's solved ticket count |
| `/cake [amount]` | Drop cakes to online players |
| `/banall <players> <reason>` | Ban a list of players across servers |
| `/notice` | Author the in-game notices players see (create, broadcast, list, expire, enable, translate, show) |
| `/reply <player> <text> [report]` | Send a player an in-game message from staff. With `report:<id>` it also closes that report of theirs |
| `/link <code>` | Link your Discord to your Minecraft account (code comes from `/link` in game) |
| `/unlink [player]` | Unlink a Minecraft account from your Discord |
| `/linked` | List the Minecraft accounts linked to your Discord |
| `/pingroles [pack] [hours]` | Report which linked members would qualify for which pack ping role (report only) |
| `/ping` | Health check |
| `/reloadCommands` | Reload all bot commands |

## In-game notices and mail (Bifrost contract)

`/notice` and `/reply` write straight into the Bifrost proxy's collections; the proxy watches
both with change streams, so a write reaches players in about a second. Nothing here deletes:
`/notice expire` flips `enabled:false` and keeps the doc. Both commands refuse a text carrying
`<click:` or `<hover:` — staff don't author clickable MiniMessage from Discord.

**`bifrost.notices`** (one doc per notice, keyed by `id`, upserted by `/notice`):

| Field | Notes |
| --- | --- |
| `id` | `[a-z0-9][a-z0-9._-]*`, max 128. Default `<prefix>.<slug>-<base36 ts>` (prefixes: `announcement`, `broadcast`, `pinned`, `issue`, `event`, `tip`) |
| `type` | `announcement` (rotation) · `broadcast` (one-shot to everyone online) · `pinned` / `known_issue` / `event` (join card + board) · `tip` (guide card override) |
| `enabled` | `false` retires it |
| `title` | max 48 chars; required for `pinned`, `known_issue`, `event` |
| `body` | `{ en: "..." }`, max 400 chars — **except `tip`, which stores its text under `card`** |
| `targets` | `{ tags: [...], newPlayersOnly, minProto, maxProto, langs }` — versions map to protocol numbers (1.7.10=5, 1.12.2=340, 1.20.1=763, 1.21.1=767, ...) |
| `buttons` | always written as `[]` from Discord |
| `startsAt` / `expiresAt` | `Nh` / `Nd` from now; an `event` uses `endsAt` instead and **requires** it |
| `createdAt` | always set — a `broadcast` without it is dropped by the proxy |
| `updatedAt`, `updatedBy`, `note` | authorship; `updatedBy` is the Discord tag |

**`bifrost.mail`** (one doc per message, inserted by `/reply`): `to` (uuid), `toName`,
`from: { uuid: null, name }`, `kind: 'admin'`, `body` (max 500), `sentAt`, `readAt: null`,
`expiresAt` (90 days), `meta: { via: 'discord', discordId }`. The proxy delivers an unread doc
inline when the player is online, otherwise it waits in their in-game inbox (`/mail`).

**`bifrost.reports`** (filed by the proxy's in-game `/report`): `/reply ... report:<id>` sends
the mail first. Then it closes the report with the fields the proxy's `/reports close <id> <note>`
writes: `status: 'closed'`, `closedBy` (the Discord username, same as the mail sender),
`closedAt`, `note` (the reply text, cut at 200 chars). The filter is `_id`, `reporter.uuid` and
`status: 'open'`. The id is the 6-character tail from the report embed, or the whole ObjectId.
Only one report of that player can match. For any other id the report stays open and the reply
says why. The player reads the note under the report in `/report list`.

A **`tip`** doc overrides the text of ONE guide card, and the guide looks that card up by its
fixed id — so `/notice create type:tip` **requires** an `id`, and it must start with `tip.`.
A generated id would match no card and the text would never be shown. Known ids:
`tip.welcome.help`, `tip.onboard.welcome`, `tip.onboard.chat`, `tip.onboard.stuck`,
`tip.crash.rejoin`, `tip.translate.offer`, `tip.translate.why`, `tip.channel_churn`,
`tip.reply`, `tip.pm_offline`, and `tip.closure.map.<tag>` (one per closed pack). An id outside
that list is a warning, not a refusal — the guide gains cards faster than the list does.

A finished pack update also posts an in-game `event` card automatically
(`modules/notices.js` → `event.update.<tag>.<yyyymmdd>`, targeted at that tag, visible 3 days),
telling players to restart their launcher. Gate it with `notices.packUpdateEvents: false` in
`config/config.json` — the call is fire-and-forget and can never fail or delay an update.

**`valhallamc.reboot_events`** (one doc per reboot countdown, written by the reboot scheduler):
the proxy renders reboot countdowns itself — boss bar / action bar per client era — and keeps a
planned restart from being relayed to players as a crash. This collection is its only source, so
a doc is written at the start of **every** countdown, at the one choke point all paths share
(`executeRebootWarningsEnhanced`): the daily batch, a staff `/reboot` and a player vote alike.

| Field | Notes |
| --- | --- |
| `type` | always `countdown` |
| `tag`, `serverId`, `serverName` | which server is going down (`serverId` is the Pterodactyl id) |
| `source` | `daily` (automated batch) · `scheduled` (a `schedule_jobs` job, i.e. staff `/reboot`) · `vote` (that job's `requestedBy` starts with `Player vote`) · `manual` / `unknown` for a caller passing its own |
| `startedAt`, `warnSeconds`, `fireAt` | the window actually used: `fireAt = startedAt + warnSeconds` |
| `requestedBy`, `reason` | only when the job carried them |
| `cancelledAt` | set by `/reboot-cancel` (and any other abort) on every still-open doc of that server |
| `completedAt` | set when the countdown reaches the stop step |
| `createdAt` | 2-day TTL index |

Writes are fire-and-forget and wrapped: a Mongo outage can never fail or delay a reboot. Turn the
relay off with `scheduler.rebootScheduler.rebootEvents: false` in `config/config.json`.

## Discord ↔ Minecraft linking (Bifrost contract)

The proxy mints a 6-character code in game (`/link`), the player brings it here with
`/link code:<code>`, and the link is written onto their `bifrost.players` doc. The proxy watches
that collection, so the in-game confirmation card lands about a second later.

**One Discord ↔ many Minecraft accounts, one Minecraft account ↔ one Discord.** A second Discord
claiming an already-linked account is refused — that account has to run `/unlink` in game (or here)
first.

**The code is claimed, not read.** `/link` burns it with the lookup (one `findOneAndUpdate` on
`usedAt: null`) and only then writes the player, with that update filtered on the account still
being free. Two Discords racing one code therefore make exactly one link, and an in-game link
landing mid-flow wins instead of being overwritten. A refusal still spends the code — the reply
says so, and the player just runs `/link` in game again for a fresh one.

**`bifrost.players`** (the three fields this writes):

| Field | Notes |
| --- | --- |
| `discord_id` | the snowflake **as a string** — a snowflake does not survive a JS number |
| `discord_name` | the Discord username at link time |
| `discord_linked_at` | `Date` |

**`bifrost.discord_link_codes`** (minted in game, burnt here): `code` (6 Crockford base32 chars, no
I/L/O/U), `uuid`, `username`, `createdAt`, `expiresAt` (10 min), `usedAt`, `usedBy` (Discord id).
A typed code is folded before the lookup: upper-cased, spaces, dashes and underscores stripped,
`O`→`0`, `I`/`L`→`1` (`discord/commands/util/linkCode.js`, the same rules as the proxy's
`codes.ts`). The indexes are created here under the proxy's exact names and options (`link_code`
unique, `link_uuid`, `link_ttl` on `expiresAt`), so whichever side gets there first the other finds
them already right.

**`bifrost.discord_link_audit`** (history, nothing reads it in flight): `uuid`, `discordId`,
`action` (`link` / `unlink`), `by: 'discord'`, `discordName`, `at`, plus `actor` when staff undid
someone else's link.

`/unlink [player]` removes a link: players only their own accounts (the `player` option
autocompletes over them, and is only needed with more than one linked), a member with **Manage
Guild** anyone's. `/linked` lists what this Discord holds.

**Optional Verified role:** set `discordLink.verifiedRoleId` in `config/config.json` to a role id
string and `/link` grants it, `/unlink` takes it back once that Discord has no linked accounts
left. `false` (the default) leaves roles alone — don't use `null` or `""`, the config check treats
an empty value as unfilled and stops the bot. The bot needs **Manage Roles** and its own top role
**above** the Verified role; a role failure is logged and never fails the link itself.

## Role sync (Bifrost contract)

`scheduler.roleSync` reconciles what `/link` and `/unlink` do per event, and mirrors Discord
boosts into Bifrost's permission groups. **Off by default, and dry by default** — it does nothing
until `enabled` is true and `guildId` is filled in, and while `dryRun` is true every intended
change is logged and nothing is written.

| Key | Default | Notes |
| --- | --- | --- |
| `enabled` | `false` | the feature switch (`active` is the scheduler loader's) |
| `guildId` | `""` | the guild to reconcile |
| `verifiedRoleId` | `false` | falls back to `discordLink.verifiedRoleId` |
| `boosterGroup` | `"booster"` | Bifrost permission group boosters land in |
| `dryRun` | `true` | log every grant/revoke, write nothing |
| `interval` | `30` | minutes between passes |
| `maxChangesPerRun` | `50` | circuit breaker: a bigger plan is reported, not fired |

**It needs the GuildMembers privileged intent, which is NOT enabled on this app.** Reading the
member list is the only way to see `premium_since` or who holds a role; without the intent Discord
answers 403/50001, the bot logs one warning naming the intent and every pass no-ops. `/link` and
`/unlink` are unaffected — a single member fetch by id needs no intent.

**Booster group membership is a permission entry on the player doc**, the shape Bifrost resolves
(`src/plugins/permission-api`): `{key: 'group.<name>', value: true}` in `permissions` — `value`
**must** be true, a `false` entry is an explicit denial. The sync's own entries carry
`context: [{key: 'source', value: 'discord-boost'}]` (Bifrost only scopes on a `server` context, so
the marker is inert there) and **only those are ever revoked** — a hand-made booster grant survives
every pass. A grant is skipped when any `group.<name>` entry already exists, so nothing is
duplicated or overwritten, and the group must exist in `permission_groups` or the half is skipped
(membership of a group that does not exist grants nothing). Only linked accounts are touched:
`bifrost.players.discord_id` is the only route from a member to a uuid. An empty linked-player read
skips the whole pass rather than stripping the guild.

`/pingroles` is the read-only half: per pack with a `discord_role_id`, the linked accounts with
enough `playtime.<tag>` (milliseconds on the player doc) to be worth its ping role. **Nothing is
assigned** — pack roles stay opt-in through the role assigner buttons.

## Server Management Protocol (26.x servers)

Minecraft 1.21.9+ servers can serve JSON-RPC over a websocket (`management-server-*` in
`server.properties`). `modules/managementClient.js` is the client. Turn it on per server in
`config/config.json`:

```json
"management": { "<serverId>": { "url": "ws://10.0.0.3:<port>", "secretEnv": "NOVA_MANAGEMENT_SECRET" } }
```

The secret (`management-server-secret`, 40 letters and digits) goes in `.env` under the name in
`secretEnv`. For `wss://` with a self-signed keystore, `caFile` names the PEM cert to trust.

The reboot scheduler uses it for the pre-stop save: `minecraft:server/save` with `flush: true`
answers once the world is on disk, so the 90 s flush wait is skipped. A server without an entry
keeps `save-all` and the wait. An error or a save slower than the wait falls back to the same
path, with one warning per server per run.

A planned stop (reboot or pack update) of a server newer than 1.12.2 without a `management` entry
runs `save-all` a second time, 15 s before the stop (`modules/secondSave.js`). The flush wait still
counts from the first one. `scheduler.rebootScheduler.playerAlerts.secondSaveSeconds` sets the
lead, 0 turns it off. Like the rest of that block it is read when the updater starts.

An update or restore kills an instance that is idle and still not down 90 s after the stop (105 s with
the second save). `updateStopGraceSeconds` in the same block changes the 90 for all servers,
`updateStopGraceSecondsByServer` (`{ "<serverId>": seconds }`) for single ones. Take a key out to
unset it: a null or empty value in `config.json` keeps the updater from starting. Reboots and stop-only
jobs use `stopGraceSeconds` (default 120).

## Schedulers

| Scheduler | Description |
| --- | --- |
| **Check for Updates** | Periodically checks all modpacks for new versions on CurseForge and FTB |
| **Reboot Scheduler** | Intelligent server rebooting with time windows, player thresholds, node-aware batching, and in-game warnings |
| **Cake Drop** | Randomly drops items to players on configured servers |
| **Role Assigner** | Automatically creates and assigns Discord roles for each server |
| **Staff Permissions** | Manages Pterodactyl panel permissions for staff members |
| **Player Event Scheduler** | Tracks player join/leave events and executes player-triggered commands |
| **Role Sync** | Reconciles the Verified role with the Minecraft links and mirrors Discord boosts into the Bifrost booster group (off by default, needs the GuildMembers intent) |

## Tech Stack

- **Runtime:** Node.js
- **Discord:** Discord.js
- **Database:** MongoDB
- **Server Panel:** Pterodactyl (REST API + WebSocket)
- **Modpack Platforms:** CurseForge API, FeedTheBeast API, GregTech New Horizons
- **Real-Time Data:** Yggdrasil API (WebSocket + REST)
- **Key Libraries:** Axios, Sharp, Archiver, ADM-ZIP, Moment.js

## Architecture

```text
├── server.js              # Entry point — launches all services concurrently
├── discord/               # Discord bot, slash commands, events, webhook
│   └── commands/          # 18 slash command implementations
├── modules/               # Core functionality (22 modules)
│   ├── curseforge.js      # CurseForge API
│   ├── modpacksch.js      # FeedTheBeast API
│   ├── pterodactyl.js     # Pterodactyl panel API
│   ├── yggdrasil.js       # Yggdrasil WebSocket & REST
│   ├── mongo.js           # MongoDB operations
│   ├── comparator.js      # File change detection
│   ├── sessionLogger.js   # Advanced logging system
│   └── ...                # Downloader, compressor, merger, etc.
├── managers/              # High-level orchestration
│   ├── updateManager.js   # Update workflow coordinator
│   └── schedulerManager.js# Scheduler lifecycle management
├── schedulers/            # 6 modular schedulers
└── config/                # Runtime configuration
```

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.

---

Built for [ValhallaMC](https://dc.valhallamc.io/).
