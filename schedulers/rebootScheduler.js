const mongo = require("../modules/mongo");
const yggdrasil = require("../modules/yggdrasil");
const pterodactyl = require("../modules/pterodactyl");
const timeManager = require("../modules/timeManager");
const functions = require("../modules/functions");
const rebootAlerts = require("../modules/rebootAlerts");
const managementClient = require("../modules/managementClient");
const supervisorState = require("../modules/supervisorState");
const quietSlots = require("../modules/quietSlots");
const skipReboots = require("../modules/skipReboots");
const calmMoment = require("../modules/calmMoment");
const secondSave = require("../modules/secondSave");
const { EmbedBuilder } = require("discord.js");
const sessionLogger = require("../modules/sessionLogger");

module.exports = {
    name: 'rebootScheduler',
    defaultConfig: {
        "active": true,
        "interval": 300, // Check for reboots every 5 minutes (300 seconds)
        "maxConcurrentReboots": 4, // Per node capacity
        "rebootRetryLimit": 3,
        "serverStartupTimeout": 20, // Minutes
        "batchingStrategy": "auto", // "auto" = dynamic based on nodes, "fixed" = use maxBatchSize
        "maxBatchSize": 12, // Only used if batchingStrategy is "fixed"
        "playerThreshold": 250, // Reboot when this many players or fewer are online
        "apiRetryDelay": 2000, // NEW: Delay between API retries
        "apiMaxRetries": 3, // NEW: Max API call retries
        "nodeRebootDelay": 5000, // NEW: Delay between nodes
        "serverRebootDelay": 3000, // NEW: Delay between servers
        "rebootEvents": true, // Write every countdown into valhallamc.reboot_events (the proxy renders it)
        "syncGroupStaggerMinutes": 15 // Instances of one synced group: the next one starts this long after the one before is back up
    },

    // Player sync client (modules/playerSync). A test puts a fake here.
    playerSync: require("../modules/playerSync"),

    // Open countdown docs (serverId -> { startedAt, id: Promise<insertedId|null> }), so the
    // stop step can stamp the doc it started and a retry inside the same minute can't double-write.
    rebootEventState: new Map(),

    // serverIds whose management-protocol save fell back to save-all; the warning is logged once per run.
    managementFallbackLogged: new Set(),
    // serverId -> the pre-stop save the countdown started (preStopSave's promise). ensureServerStopped takes it.
    preStopSaves: new Map(),
    // serverId -> { startedAt, seconds, sent } of the second save of this reboot (startSecondSave).
    secondSaves: new Map(),

    // Start send timings (startServerWithMonitoring). Wings can drop a start without an API error.
    // A start sent while Wings still holds the stop lock is refused. A start whose container create
    // fails goes starting, then offline. Both left the server offline for the full boot budget.
    // Poll interval of waitForServerState. The start follows the stop wait, so each second of
    // poll lag is a second the server sits offline. A 30 s poll gave 19 to 32 s of it (10-29).
    statePollMs: 2000,

    startRetry: {
        // Wait after "offline" before the first send, so Wings releases its stop lock. Wings frees
        // it after Docker's exit cleanup: 0.6 to 0.9 s typical, 2.5 s max over 652 stops (10-29).
        lockSettleMs: 5000,
        pollMs: 10000,           // state poll interval while a start send is watched
        droppedAfterMs: 45000,   // still offline this long after a send, no other state seen: resend
        failedBootWaitMs: 60000, // offline this long after a starting state (failed boot): resend
        maxSends: 3,             // start sends per reboot attempt
        bootTimeoutMs: 1200000,  // 20 min for a boot that took, counted from its send
    },

    // Warm reboot of a server that starts through the standby supervisor (modules/supervisorState).
    // config.json scheduler.rebootScheduler.supervisor.warmReboot: false turns the warm path off;
    // the uptime and restart checks still read state.json.
    supervisorTiming: {
        prepareSeconds: 180,          // `supervisor warm-reboot` this long before the end of the countdown
        preSaveSeconds: [30, 5],      // extra saves before `now`, so the old JVM's save at its stop is small
        preSaveTimeoutMs: 20000,      // management save budget of each extra save
        pollMs: 3000,                 // state.json read interval while a warm reboot runs
        acceptMs: 30000,              // phase still live and no new boot this long after `now`: refused or no answer
        // The wait for `now` is the supervisor's worst case: park wait + stop + takeover (each from
        // its supervisor.json, supervisorState.readTimeouts) + the last cold boot + this margin.
        marginSeconds: 60,
        coldBootSecondsDefault: 600,  // when state.json has no cold boot time yet
        killHoldMaxSeconds: 1200,     // longest a booting or stopping supervisor holds off a panel kill
    },

    // serverId -> the warm reboot plan of the running attempt (warmRebootPlan).
    warmPlans: new Map(),

    // serverId -> when a stop-only job (opts.noStart) stopped it, in this process. heldByStopOnly reads it.
    stopOnlyHolds: new Map(),
    stopOnlyHoldMs: 12 * 3600 * 1000,

    // Quietest-moment daily reboots (modules/quietSlots), config.json
    // scheduler.rebootScheduler.quietSlots.enabled. Today's plan: { date, entries, started }.
    quietPlan: null,
    quietBusy: false,
    quietTickMs: 30000,

    // Skipped daily reboots (modules/skipReboots), config.json scheduler.rebootScheduler.skipReboots.
    // How often the startup picture of a server with a limit above 1 day is checked.
    skipPictureMs: 300000,
    skipPictureBusy: false,

    // A daily run longer than this counts as stuck and is reset (mainLoop).
    runLimitMs: 2 * 60 * 60 * 1000,
    // serverId -> latest stop of the running daily batch (planCalmWaits). The calm waits end there.
    calmLatest: new Map(),
    // Kept free before the reset: mainLoop looks every 5 min, and a boot can take longer than planned.
    calmReserveMs: 5 * 60 * 1000,

    // Enhanced state tracking with thread-safe operations
    state: {
        isRebootInProgress: false,
        rebootStartTime: null,
        rebootQueue: [],
        activeReboots: new Map(), // serverId -> { attempts, startTime, nodeId }
        failedServers: new Set(), // NEW: Track failed servers
        completedServers: new Set(), // NEW: Track completed servers
        cancelRequested: new Set(), // serverIds whose in-progress warning window should abort before stop
        staggerWaiting: new Set(), // serverIds of synced instances that wait for the one before them
        apiCallCount: 0, // NEW: Track API calls
        lastApiCall: 0, // NEW: Rate limiting
        lastCheckedDate: null, // Track current date for daily reset
        todayStats: {
            lowestPlayerCount: null,
            lowestPlayerTime: null,
            rebootTriggered: false,
            rebootCompleted: false,
            retryAttempts: {}
        }
    },

    // NEW: Thread-safe state operations
    stateOperations: {
        addActiveReboot(serverId, data) {
            if (module.exports.state.activeReboots.has(serverId)) {
                sessionLogger.warn('RebootScheduler', `Server ${serverId} already in active reboots`);
                return false;
            }
            module.exports.state.activeReboots.set(serverId, {
                ...data,
                startTime: Date.now(),
                attempts: 0
            });
            return true;
        },
        
        removeActiveReboot(serverId) {
            return module.exports.state.activeReboots.delete(serverId);
        },
        
        // ignoreCompleted: scheduled/ad-hoc reboots (vote-restart, staff /reboot) must NOT be
        // blocked just because the daily batch already rebooted this server today. completedServers
        // is only cleared on the GMT+3 day rollover, so otherwise the FIRST vote/reboot of a
        // batch-rebooted server, fired any time later that day, is wrongly skipped as "duplicate".
        // They still honor activeReboots (a genuinely in-flight reboot of the same server).
        isServerActive(serverId, ignoreCompleted = false) {
            return module.exports.state.activeReboots.has(serverId) ||
                   (!ignoreCompleted && module.exports.state.completedServers.has(serverId));
        },
        
        markServerFailed(serverId) {
            module.exports.state.failedServers.add(serverId);
            module.exports.state.activeReboots.delete(serverId);
        },
        
        markServerCompleted(serverId) {
            module.exports.state.completedServers.add(serverId);
            module.exports.state.activeReboots.delete(serverId);
        }
    },



    /**
     * Starts the reboot scheduler
     * @param {object} options Configuration options
     */
    start: async function (options) {
        sessionLogger.info('RebootScheduler', `Reboot Scheduler started - checking every ${options.interval} seconds`);
        sessionLogger.info('RebootScheduler', `Max concurrent reboots per node: ${options.maxConcurrentReboots}`);
        sessionLogger.info('RebootScheduler', `Player threshold for reboot: ${options.playerThreshold}`);
        
        // Store runtime config for use throughout the module
        this.runtimeConfig = options;

        // Best effort: the countdown relay works without its indexes, just slower.
        if (this.rebootEventsEnabled()) {
            mongo.ensureRebootEventIndexes().catch(error =>
                sessionLogger.warn('RebootScheduler', `reboot_events indexes not ensured: ${error.message}`));
        }
        
        // Initialize today's stats
        try {
            await this.initializeTodayStats();
            sessionLogger.info('RebootScheduler', 'Today stats initialized successfully');
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Failed to initialize today stats', error.message);
        }
        
        // Perform state recovery check
        try {
            await this.recoverFromInterruptedReboot();
            sessionLogger.info('RebootScheduler', 'State recovery check completed');
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Failed state recovery check', error.message);
        }
        
        // Start the main monitoring loop
        setInterval(() => this.mainLoop(options), options.interval * 1000);
        if (this.quietConfig().enabled) {
            sessionLogger.info('RebootScheduler', 'Quiet slots on: each server with player history reboots at its quietest slot');
            setInterval(() => this.quietTick().catch(error =>
                sessionLogger.error('RebootScheduler', 'Quiet slot tick failed', error.message)), this.quietTickMs);
        }
        if (this.skipConfig().enabled) {
            sessionLogger.info('RebootScheduler', `Skip rule on${this.skipConfig().dryRun ? ' (dry run)' : ''}: limits ${JSON.stringify(this.skipConfig().limitDays)}`);
            this.skipPictureTick();
            setInterval(() => this.skipPictureTick(), this.skipPictureMs);
        }
        // No separate first run: it was a setTimeout of the same interval, so tick one ran twice at once
    },

    /**
     * Main monitoring loop
     * @param {object} options Configuration options
     */
    mainLoop: async function (options) {
        try {
            // Check if the date has changed — reset daily stats
            const today = timeManager.getTodayDateString();
            if (this.state.lastCheckedDate && this.state.lastCheckedDate !== today) {
                sessionLogger.info('RebootScheduler', `New day detected (${this.state.lastCheckedDate} → ${today}), resetting daily stats`);
                this.state.todayStats = {
                    date: today,
                    lowestPlayerCount: null,
                    lowestPlayerTime: null,
                    rebootTriggered: false,
                    rebootCompleted: false,
                    rebootStartTime: null,
                    rebootEndTime: null,
                    successfulReboots: 0,
                    failedReboots: 0,
                    totalServers: 0,
                    retryAttempts: {}
                };
                // Also clear accumulated state from previous day
                this.state.failedServers.clear();
                this.state.completedServers.clear();
                this.state.activeReboots.clear();
                this.state.apiCallCount = 0;
                this.state.isRebootInProgress = false;
            }
            this.state.lastCheckedDate = today;

            // Unstick reboot if it's been running for over 2 hours
            if (this.state.isRebootInProgress && this.state.rebootStartTime) {
                const elapsed = Date.now() - this.state.rebootStartTime;
                if (elapsed > this.runLimitMs) {
                    sessionLogger.warn('RebootScheduler', `Reboot has been stuck for ${Math.round(elapsed / 60000)} minutes. Force-resetting state.`);
                    this.state.isRebootInProgress = false;
                    this.state.activeReboots.clear();
                }
            }

            // Update player statistics
            await this.updatePlayerStats();

            // Check for reboot scheduling
            if (!this.state.isRebootInProgress && !this.state.todayStats.rebootCompleted) {
                await this.checkRebootSchedule(options);
            }
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error in rebootScheduler.mainLoop:', error.message);
        }
    },

    /**
     * Initialize today's statistics
     */
    initializeTodayStats: async function () {
        const today = timeManager.getTodayDateString();
        this.state.lastCheckedDate = today;
        const existingStats = await mongo.getRebootHistory(today);

        if (existingStats) {
            this.state.todayStats = existingStats;
            // Ensure retryAttempts exists for backward compatibility
            if (!this.state.todayStats.retryAttempts) {
                this.state.todayStats.retryAttempts = {};
            }
        } else {
            this.state.todayStats = {
                date: today,
                lowestPlayerCount: null,
                lowestPlayerTime: null,
                rebootTriggered: false,
                rebootCompleted: false,
                rebootStartTime: null,
                rebootEndTime: null,
                successfulReboots: 0,
                failedReboots: 0,
                totalServers: 0,
                retryAttempts: {}
            };
        }
    },

    /**
     * Update current player statistics (with time window validation like original)
     */
    updatePlayerStats: async function () {
        try {
            const playersData = await yggdrasil.getPlayers();
            let totalPlayers = 0;
            
            // Count total players across all servers
            for (const serverName in playersData) {
                totalPlayers += playersData[serverName].length;
            }
            
            const currentTime = timeManager.getCurrentTimeGMT3();
            const timeWindow = timeManager.checkRebootWindow();
            
            // Update lowest player count only if in reboot window (original working logic)
            if (timeWindow.isInWindow) {
                if (this.state.todayStats.lowestPlayerCount === null || totalPlayers < this.state.todayStats.lowestPlayerCount) {
                    this.state.todayStats.lowestPlayerCount = totalPlayers;
                    this.state.todayStats.lowestPlayerTime = currentTime.toISOString();
                    
                    // Save to database
                    await mongo.updateRebootHistory(timeManager.getTodayDateString(), this.state.todayStats);
                }
            }
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error updating player stats:', error.message);
        }
    },

    /**
     * Check if reboot should be scheduled (with time window validation)
     */
    checkRebootSchedule: async function (options) {
        try {
            // Check time window first (original working logic)
            const timeWindow = timeManager.checkRebootWindow();
            const playersData = await yggdrasil.getPlayers();
            
            let totalPlayers = 0;
            for (const serverName in playersData) {
                totalPlayers += playersData[serverName].length;
            }
            
            // PREVENT DUPLICATE TRIGGERS - Only start if not already running
            if (this.state.isRebootInProgress) {
                sessionLogger.info('RebootScheduler', 'Reboot already in progress, skipping trigger check');
                return;
            }
            
            // Enhanced trigger logic: both time window AND player count (original working approach)
            let shouldTrigger = false;
            let triggerReason = '';
            
            // Only trigger during optimal reboot window (9:00-11:00 AM GMT+3) AND low player count
            if (timeWindow.isInWindow && totalPlayers <= options.playerThreshold) {
                shouldTrigger = true;
                triggerReason = `Optimal time window + Low player count (${totalPlayers} <= ${options.playerThreshold})`;
            }
            
            // Log debug info about why we're not triggering
            if (!timeWindow.isInWindow && totalPlayers <= options.playerThreshold) {
                sessionLogger.debug('RebootScheduler', 
                    `Low player count (${totalPlayers}) but outside reboot window (${timeWindow.timeString})`);
            } else if (timeWindow.isInWindow && totalPlayers > options.playerThreshold) {
                sessionLogger.debug('RebootScheduler', 
                    `In reboot window (${timeWindow.timeString}) but too many players (${totalPlayers})`);
            }
            
            if (shouldTrigger) {
                await this.triggerRebootSequence(triggerReason, totalPlayers, options);
            }
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error checking reboot schedule:', error.message);
        }
    },

    /**
     * Live uptime in whole hours from a SINGLE getStatus response, or null when the reading can't be
     * trusted (server not 'running', uptime field missing, or an API error — getStatus's error default
     * is state 'unknown'). getServerUptime can't serve here: it swallows API errors and returns 0,
     * which reads exactly like a freshly restarted server. One call, so the state and the uptime are
     * always from the same panel snapshot.
     */
    getConfirmedUptimeHours: async function (serverId) {
        const st = await this.effectiveStatus(serverId);
        if (st.state !== 'running') return null;
        if (typeof st.uptimeMs !== 'number') return null;
        return Math.floor(st.uptimeMs / (1000 * 3600));
    },

    /**
     * Power state and uptime of the Minecraft server from one getStatus read. A server that runs
     * through the standby supervisor reboots inside its container (warm reboot, crash restore,
     * cold reboot), and Wings stays running with the container's uptime. While Wings says
     * running, such a server's state.json gives the state (a boot phase reads as 'starting')
     * and the uptime (time since the last boot, if shorter than the container's). With no
     * fresh state.json, or Wings not running, the Wings reading stands.
     * @returns {Promise<{state: string, uptimeMs: (number|undefined), supervisor: (object|null)}>}
     */
    effectiveStatus: async function (serverId) {
        const st = await pterodactyl.getStatus(serverId);
        const attrs = (st && st.attributes) || {};
        const result = {
            state: attrs.current_state || 'unknown',
            uptimeMs: attrs.resources ? attrs.resources.uptime : undefined,
            supervisor: null,
        };
        if (result.state !== 'running') return result;
        const sup = await supervisorState.current(serverId);
        if (!sup) return result;
        const v = supervisorState.view(sup);
        result.supervisor = sup;
        result.state = v.state;
        if (v.sinceBootMs !== null) {
            result.uptimeMs = typeof result.uptimeMs === 'number' ? Math.min(result.uptimeMs, v.sinceBootMs) : v.sinceBootMs;
        }
        return result;
    },

    /** "phase=live lastBoot=crash-restore bootCount=4" for a log line, or '' without supervisor info. */
    supervisorNote: function (sup) {
        return sup ? ` (supervisor phase=${sup.phase} lastBoot=${sup.lastBoot.kind || '?'} bootCount=${sup.bootCount})` : '';
    },

    /**
     * True when someone else restarted the server after sinceMs, the start of this reboot attempt.
     * We have sent no stop yet at that point, so 'starting' or a running server with uptime shorter
     * than the attempt can only come from another stop/start (staff, another session, a crash
     * restart). Any other reading, or an API error, returns false and the reboot goes on.
     * This holds for vote and staff reboots too: the restart they asked for has already happened.
     * (evol #3 2026-10-11: a vote reboot sent its stop 7 s after an external restart, waited out
     * the boot, then force-killed the fresh server with players on it.)
     * On a supervisor server a reboot inside the container counts too: a crash restore, a warm or
     * cold reboot someone else started (effectiveStatus).
     */
    restartedSince: async function (server, sinceMs) {
        try {
            const st = await this.effectiveStatus(server.serverId);
            let restarted = false;
            if (st.state === 'starting') restarted = true;
            else if (st.state === 'running') {
                restarted = typeof st.uptimeMs === 'number' && st.uptimeMs > 0 && st.uptimeMs < Date.now() - sinceMs;
            }
            if (restarted && st.supervisor) {
                sessionLogger.info('RebootScheduler', `[${server.name}] Rebooted inside its container${this.supervisorNote(st.supervisor)}`);
            }
            return restarted;
        } catch (e) {
            sessionLogger.warn('RebootScheduler',
                `[${server.name}] Restart check failed (${e.message}), proceeding`);
            return false;
        }
    },

    /**
     * Tell players a batch reboot was abandoned because their server was already restarted recently.
     * Used when a skip happens AFTER the warning countdown ran (players would otherwise wait for a
     * restart that never comes). Best-effort: a failed send never blocks the skip.
     */
    sendFreshRestartCancelNotice: async function (server) {
        const ver = server.serverVersion || server.minecraftVersion || server.version;
        if (!rebootAlerts.caps(ver).known) return;
        await pterodactyl.sendCommand(server.serverId,
            `tellraw @a ${JSON.stringify({ text: '[!] Restart cancelled — server was already restarted recently.', color: 'green' })}`)
            .catch(() => {});
    },

    /**
     * Batch-path guard against double-rebooting a freshly restarted server (see executeFullServerReboot).
     * Returns true when the caller must abandon the reboot: a CONFIRMED running server whose uptime is
     * below the minimum. An unconfirmed reading (null) returns false — fail-safe, the reboot proceeds.
     * Caller MUST hold the activeReboots lock; markServerCompleted releases it here.
     */
    maybeSkipRecentlyRestarted: async function (server) {
        const minUptime = this.runtimeConfig?.minimumUptimeHours != null
            ? this.runtimeConfig.minimumUptimeHours : 6;
        let uptimeHours = null;
        try {
            uptimeHours = await this.getConfirmedUptimeHours(server.serverId);
        } catch (e) {
            sessionLogger.warn('RebootScheduler',
                `[${server.name}] Uptime re-check failed (${e.message}) — proceeding (fail-safe)`);
        }
        if (uptimeHours === null || uptimeHours >= minUptime) return false;

        sessionLogger.info('RebootScheduler',
            `[${server.name}] Skipping: uptime ${uptimeHours}h < ${minUptime}h, confirmed running (recently restarted since batch start)`);
        this.stateOperations.markServerCompleted(server.serverId); // not failed; counts as done for the day
        this.state.todayStats.skippedReboots = (this.state.todayStats.skippedReboots || 0) + 1;
        if (this.state.todayStats.totalServers > 0) this.state.todayStats.totalServers--; // keep success/total balanced
        return true;
    },

    /**
     * Filter servers based on uptime requirement (minimum 6 hours)
     * @param {Array} servers Array of server objects
     * @param {number} minimumUptimeHours Minimum uptime in hours (default: 6)
     * @returns {object} Object with eligible and skipped servers
     */
    filterServersByUptime: async function (servers, minimumUptimeHours = 6) {
        const eligible = [];
        const skipped = [];
        
        sessionLogger.info('RebootScheduler', `Checking uptime for ${servers.length} servers (minimum: ${minimumUptimeHours}h)...`);
        
        // Check uptime for all servers using simple REST API (original working approach)
        const uptimePromises = servers.map(async (server) => {
            try {
                let uptimeHours = await pterodactyl.getServerUptime(server.serverId);
                // Above 0 means Wings says running, so state.json is current. A reboot inside
                // the container (warm reboot, crash restore) lowers the uptime.
                if (uptimeHours > 0) {
                    const sup = await supervisorState.current(server.serverId);
                    if (sup) {
                        const v = supervisorState.view(sup);
                        const supHours = v.state !== 'running' ? 0
                            : v.sinceBootMs !== null ? Math.floor(v.sinceBootMs / (1000 * 3600)) : uptimeHours;
                        if (supHours < uptimeHours) {
                            sessionLogger.info('RebootScheduler',
                                `${server.name}: container up ${uptimeHours}h, server up ${supHours}h${this.supervisorNote(sup)}`);
                            uptimeHours = supHours;
                        }
                    }
                }
                return { server, uptimeHours };
            } catch (error) {
                sessionLogger.error('RebootScheduler', `Error checking uptime for ${server.name}:`, error.message);
                // On error, assume server needs reboot (include it)
                return { server, uptimeHours: minimumUptimeHours };
            }
        });
        
        const uptimeResults = await Promise.allSettled(uptimePromises);
        
        uptimeResults.forEach((result, index) => {
            const server = servers[index];
            
            if (result.status === 'fulfilled') {
                const { uptimeHours } = result.value;
                
                if (uptimeHours >= minimumUptimeHours) {
                    eligible.push(server);
                    sessionLogger.info('RebootScheduler', `✅ ${server.name}: ${uptimeHours}h uptime - eligible for reboot`);
                } else {
                    skipped.push({ server, uptimeHours });
                    sessionLogger.info('RebootScheduler', `⏭️ ${server.name}: ${uptimeHours}h uptime - skipping (too recent)`);
                }
            } else {
                // On error, include server in eligible list (fail-safe approach)
                eligible.push(server);
                sessionLogger.warn('RebootScheduler', `⚠️ ${server.name}: uptime check failed - including in reboot (fail-safe)`);
            }
        });
        
        sessionLogger.info('RebootScheduler', `Uptime filtering complete: ${eligible.length} eligible, ${skipped.length} skipped`);
        
        return { eligible, skipped };
    },

    /**
     * Trigger the complete reboot sequence
     * @param {string} reason Reason for triggering
     * @param {number} currentPlayerCount Current player count
     * @param {object} config Runtime configuration
     */
    triggerRebootSequence: async function (reason, currentPlayerCount, config) {
        sessionLogger.info('RebootScheduler', `Triggering reboot sequence: ${reason}`);
        
        this.state.isRebootInProgress = true;
        this.state.rebootStartTime = Date.now();
        this.state.todayStats.rebootTriggered = true;
        this.state.todayStats.rebootStartTime = new Date().toISOString();
        this.state.todayStats.triggerReason = reason;
        this.state.todayStats.triggerPlayerCount = currentPlayerCount;
        
        // Fresh per-sequence stats — a re-trigger must not inherit leftovers from an earlier
        // interrupted run (2026-08-03: stale successfulReboots + recovered note lingered in mongo).
        // null (not delete) so mongo $set actually overwrites them. rebootCompleted resets so an
        // interrupted re-trigger is still recognized as incomplete by recovery.
        this.state.todayStats.rebootCompleted = false;
        this.state.todayStats.successfulReboots = 0;
        this.state.todayStats.failedReboots = 0;
        this.state.todayStats.skippedReboots = 0;
        if (this.state.todayStats.skippedByRule) this.state.todayStats.skippedByRule = null;
        this.state.todayStats.retryAttempts = {};
        this.state.todayStats.rebootEndTime = null;
        this.state.todayStats.totalDuration = null;
        this.state.todayStats.notes = null;
        
        // Get all servers that need rebooting
        const servers = await yggdrasil.getServers();
        
        // Debug: Log all servers and their exclusion status
        sessionLogger.info('RebootScheduler', `Total servers found: ${servers.length}`);
        servers.forEach(server => {
            const excluded = server.excludeFromServerList;
            const earlyAccess = server.earlyAccess;
            const shouldReboot = this.shouldRebootServer(server);
            sessionLogger.info('RebootScheduler', `Server ${server.tag}: excludeFromServerList=${excluded}, earlyAccess=${earlyAccess}, shouldReboot=${shouldReboot}`);
        });
        
        // earlyAccess is no longer an exclusion: supporter early-access instances (e.g. il2/mg2
        // SUP) are live, populated servers that need the same reboot rotation as everything else.
        // A server with a quiet slot today reboots at that slot (quietTick), not in this batch.
        const quiet = this.quietSlotServerIds();
        const initialEligibleServers = servers.filter(server =>
            this.shouldRebootServer(server) && !quiet.has(server.serverId)
        );
        if (quiet.size) sessionLogger.info('RebootScheduler', `${quiet.size} server(s) reboot at their quiet slot instead of this batch`);
        
        sessionLogger.info('RebootScheduler', `Initial eligible servers: ${initialEligibleServers.map(s => s.tag).join(', ')}`);
        
        // Check for missing GTSE/GTNG specifically
        const gtseServer = servers.find(s => s.tag === 'GTSE');
        const gtngServer = servers.find(s => s.tag === 'GTNG');
        if (gtseServer) sessionLogger.info('RebootScheduler', `GTSE status: excludeFromServerList=${gtseServer.excludeFromServerList}, earlyAccess=${gtseServer.earlyAccess}`);
        if (gtngServer) sessionLogger.info('RebootScheduler', `GTNG status: excludeFromServerList=${gtngServer.excludeFromServerList}, earlyAccess=${gtngServer.earlyAccess}`);
        
        // Apply uptime filtering - only reboot servers with >6 hours uptime
        const uptimeFilterResult = await this.filterServersByUptime(initialEligibleServers, 6);
        const finalEligibleServers = await this.withoutSkippedReboots(uptimeFilterResult.eligible);
        // The run limit is for the reboots; the checks of the skip rule do not use it up
        if (this.skipConfig().enabled) this.state.rebootStartTime = Date.now();
        
        sessionLogger.info('RebootScheduler', `Final servers for reboot after uptime filtering: ${finalEligibleServers.map(s => s.tag).join(', ')}`);
        
        if (uptimeFilterResult.skipped.length > 0) {
            sessionLogger.info('RebootScheduler', `Skipped servers (insufficient uptime): ${uptimeFilterResult.skipped.map(s => `${s.server.tag}(${s.uptimeHours}h)`).join(', ')}`);
        }
        
        this.state.todayStats.totalServers = finalEligibleServers.length;
        this.state.rebootQueue = [...finalEligibleServers];
        
        // Save initial stats with error handling
        try {
            await mongo.updateRebootHistory(timeManager.getTodayDateString(), this.state.todayStats);
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error saving initial reboot stats:', error.message);
            // Continue anyway - don't let DB failures stop the reboot
        }
        
        // Send notification to staff channel with error handling
        try {
            await this.sendRebootNotification('start', { reason, playerCount: currentPlayerCount, serverCount: finalEligibleServers.length });
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error sending start notification:', error.message);
            // Continue anyway - don't let Discord failures stop the reboot
        }
        
        // Start processing the queue
        await this.processRebootQueue(config);
    },

    /**
     * Check if server should be rebooted based on uptime and eligibility
     * @param {object} server Server object
     * @returns {boolean} Should reboot
     */
    shouldRebootServer: function (server) {
        // Skip servers with specific tags or conditions
        const excludedTags = ["BINGO", "ALP", "PLUS"];
        if (excludedTags.includes(server.tag)) {
            sessionLogger.info('RebootScheduler', `Excluding ${server.tag}: in excludedTags list`);
            return false;
        }
        
        // DEBUG: Check for any other exclusion reasons
        if (server.tag === 'GTSE' || server.tag === 'GTNG') {
            sessionLogger.info('RebootScheduler', `${server.tag}: Passed shouldRebootServer check`);
        }
        
        // Check if server has been up for reasonable time
        // This would require tracking server start times
        // For now, return true for all eligible servers
        return true;
    },

    /**
     * Process reboot queue with enhanced batching and error recovery
     */
    processRebootQueue: async function (config = this.defaultConfig) {
        sessionLogger.info('RebootScheduler', 
            `Starting enhanced reboot of ${this.state.rebootQueue.length} servers`);
        
        // Reset tracking states
        this.state.failedServers.clear();
        this.state.completedServers.clear();
        this.state.apiCallCount = 0;

        try {
            await this.runRebootBatches(this.state.rebootQueue, config);
        } finally {
            this.calmLatest = new Map();
        }

        sessionLogger.info('RebootScheduler',
            `Reboot queue processing completed. API calls made: ${this.state.apiCallCount}`);

        await this.completeRebootSequence();
    },

    /**
     * Reboots a list of servers in batches: round-robin over the nodes, maxBatchSize per batch,
     * serverRebootDelay between the servers of a batch, nodeRebootDelay between batches, and
     * synced group instances one at a time (planSyncGroupStagger). The daily batch and the quiet
     * slots both run through here.
     * @param {Array} servers The servers to reboot.
     * @param {object} config Runtime configuration.
     * @param {object} [followerOpts] rebootSyncFollowers opts.
     */
    runRebootBatches: async function (servers, config = this.defaultConfig, followerOpts = {}) {
        // Discover nodes with error handling
        let realNodes = [];
        try {
            realNodes = await this.discoverRealNodes();
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Failed to discover nodes, using defaults');
            realNodes = [
                { id: 'node-1', name: 'Default Node 1', capacity: 4 },
                { id: 'node-2', name: 'Default Node 2', capacity: 4 },
                { id: 'node-3', name: 'Default Node 3', capacity: 4 }
            ];
        }
        
        // Simple round-robin server distribution
        const serverNodeMapping = new Map();
        servers.forEach((server, index) => {
            const nodeIndex = index % realNodes.length;
            serverNodeMapping.set(server.serverId, realNodes[nodeIndex].id);
        });

        // The batches run the first instance of each synced group. The others follow one at a
        // time once the one before is back up, so players can switch to a running instance.
        const { queue, followers } = await this.planSyncGroupStagger(servers);
        const staggered = [];

        // Process in smaller, manageable batches
        const batchSize = Math.min(
            config.maxBatchSize || 12,
            realNodes.length * (config.maxConcurrentReboots || 4)
        );
        
        const totalBatches = Math.ceil(queue.length / batchSize);
        if (!followerOpts.quiet) this.planCalmWaits(queue, followers, batchSize, config);
        
        for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
            const batchStart = batchIndex * batchSize;
            const batchEnd = Math.min(batchStart + batchSize, queue.length);
            const currentBatch = queue.slice(batchStart, batchEnd);
            
            sessionLogger.info('RebootScheduler', 
                `Processing batch ${batchIndex + 1}/${totalBatches} (${currentBatch.length} servers)`);
            
            // Process servers in batch with controlled concurrency
            const batchPromises = currentBatch.map(async (server) => {
                const nodeId = serverNodeMapping.get(server.serverId);
                
                // Add small delay between server starts to prevent API overload
                const serverIndex = currentBatch.indexOf(server);
                await functions.sleep(serverIndex * (config.serverRebootDelay || 3000));
                
                let result;
                try {
                    result = await this.executeFullServerReboot(server, nodeId);
                } catch (error) {
                    sessionLogger.error('RebootScheduler', 
                        `[${server.name}] Unhandled error: ${error.message}`);
                    result = { success: false, reason: error.message };
                }
                const rest = followers.get(server.serverId);
                if (rest) staggered.push(this.rebootSyncFollowers(server, result, rest, serverNodeMapping, followerOpts));
                return result;
            });
            
            // Wait for batch completion
            const batchResults = await Promise.allSettled(batchPromises);
            
            // Log batch results
            const batchSuccess = batchResults.filter(r => 
                r.status === 'fulfilled' && r.value?.success).length;
            const batchFailed = batchResults.length - batchSuccess;
            
            sessionLogger.info('RebootScheduler', 
                `Batch ${batchIndex + 1} completed: ${batchSuccess} success, ${batchFailed} failed`);
            
            // Delay between batches
            if (batchIndex + 1 < totalBatches) {
                const batchDelay = config.nodeRebootDelay || 30000;
                sessionLogger.info('RebootScheduler', 
                    `Waiting ${batchDelay / 1000} seconds before next batch...`);
                await functions.sleep(batchDelay);
            }
        }
        
        if (staggered.length > 0) {
            sessionLogger.info('RebootScheduler', `Waiting for the staggered reboots of ${staggered.length} sync group(s)`);
            await Promise.allSettled(staggered);
        }
    },

    /** quietSlots config from config.json scheduler.rebootScheduler.quietSlots, with defaults. */
    quietConfig: function () {
        return quietSlots.config(this.runtimeConfig && this.runtimeConfig.quietSlots);
    },

    /**
     * Today's quiet slot plan for the servers the daily batch would reboot. A Prometheus failure
     * gives a plan with no slots, so every server keeps the fixed batch.
     * @param {string} day timeManager.getTodayDateString().
     */
    buildQuietPlan: async function (day, cfg = this.quietConfig()) {
        const servers = (await yggdrasil.getServers()).filter(s => s && s.serverId && this.shouldRebootServer(s));
        let history = null;
        let error = null;
        try {
            history = await quietSlots.fetchHistory(cfg);
        } catch (e) {
            error = e.message;
            sessionLogger.warn('RebootScheduler', `Quiet slots: Prometheus read failed (${e.message}); every server keeps the fixed batch today`);
        }
        const result = quietSlots.plan(servers, history, cfg, error);
        quietSlots.format(result, cfg).split('\n').forEach(line => sessionLogger.info('RebootScheduler', line));
        return { date: day, entries: result.entries, started: new Set() };
    },

    /** serverIds with a quiet slot in today's plan; empty when the feature is off or there is no plan. */
    quietSlotServerIds: function () {
        if (!this.quietConfig().enabled || !this.quietPlan || this.quietPlan.date !== timeManager.getTodayDateString()) {
            return new Set();
        }
        return new Set(this.quietPlan.entries.filter(e => e.slot !== null).map(e => e.serverId));
    },

    /**
     * Entries of the plan whose countdown is due: from the default warning window before the
     * slot until the end of the allowed window (a slot missed while VU was down still runs, late).
     */
    quietDue: function (plan, cfg, now = Date.now()) {
        const warnMs = this.getAlertConfig().defaultWarnWindowMinutes * 60000;
        const windowEndMs = quietSlots.slotTimeMs(plan.date, cfg.windowEnd, cfg);
        return plan.entries.filter(e => e.slot !== null && !plan.started.has(e.serverId)
            && now >= quietSlots.slotTimeMs(plan.date, e.slot, cfg) - warnMs && now < windowEndMs);
    },

    /**
     * One quiet slot pass: builds today's plan once, then starts the servers whose countdown is
     * due. The reboots run in the background; the next tick does not wait for them.
     */
    quietTick: async function () {
        const cfg = this.quietConfig();
        if (!cfg.enabled || this.quietBusy) return;
        this.quietBusy = true;
        try {
            const today = timeManager.getTodayDateString();
            if (!this.quietPlan || this.quietPlan.date !== today) {
                this.quietPlan = await this.buildQuietPlan(today, cfg);
            }
            const due = this.quietDue(this.quietPlan, cfg);
            if (!due.length) return;
            due.forEach(e => this.quietPlan.started.add(e.serverId));
            const servers = (await yggdrasil.getServers()).filter(s => due.some(e => e.serverId === s.serverId));
            this.runQuietBatch(servers).catch(error =>
                sessionLogger.error('RebootScheduler', `Quiet slot reboot failed: ${error.message}`));
        } finally {
            this.quietBusy = false;
        }
    },

    /**
     * Reboots the servers of one quiet slot like the daily batch does: the 6 h uptime filter,
     * then runRebootBatches. Adds them to today's stats.
     */
    runQuietBatch: async function (servers) {
        sessionLogger.info('RebootScheduler', `Quiet slot: ${servers.map(s => s.name || s.tag).join(', ')}`);
        const eligible = await this.withoutSkippedReboots((await this.filterServersByUptime(servers, 6)).eligible);
        if (!eligible.length) return;
        this.state.todayStats.totalServers = (this.state.todayStats.totalServers || 0) + eligible.length;
        await this.runRebootBatches(eligible, this.runtimeConfig || this.defaultConfig, { quiet: true });
        try {
            await mongo.updateRebootHistory(timeManager.getTodayDateString(), this.state.todayStats);
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `Quiet slot stats not saved: ${error.message}`);
        }
    },

    /** skipReboots config from config.json scheduler.rebootScheduler.skipReboots, with defaults. */
    skipConfig: function () {
        return skipReboots.config(this.runtimeConfig && this.runtimeConfig.skipReboots);
    },

    /**
     * The servers that reboot today: those the skip rule (modules/skipReboots) lets go without their
     * daily reboot are left out, one log line each. Rule off, dry run or an error: all of them.
     */
    withoutSkippedReboots: async function (servers, deps = {}) {
        const cfg = this.skipConfig();
        if (!cfg.enabled) return servers;
        const candidates = servers.filter(s => skipReboots.limitFor(s.serverId, cfg) > 1);
        let verdicts;
        try {
            verdicts = await skipReboots.decide(candidates, cfg, skipReboots.context(cfg, deps));
        } catch (error) {
            sessionLogger.error('RebootScheduler', `Skip rule failed (${error.message}); every server reboots`);
            return servers;
        }
        [...verdicts.map(skipReboots.format), skipReboots.summary(verdicts)]
            .forEach(line => sessionLogger.info('RebootScheduler', `${cfg.dryRun ? '(dry run) ' : ''}${line}`));
        const skipped = verdicts.filter(v => v.skip);
        if (cfg.dryRun || !skipped.length) return servers;
        this.state.todayStats.skippedByRule = [
            ...(this.state.todayStats.skippedByRule || []),
            ...skipped.map(v => ({ serverId: v.serverId, tag: v.tag, reason: skipReboots.format(v) })),
        ];
        const ids = new Set(skipped.map(v => v.serverId));
        return servers.filter(s => !ids.has(s.serverId));
    },

    /** Takes the startup pictures the skip rule compares the panel settings with. Never throws. */
    skipPictureTick: async function (deps = {}) {
        if (this.skipPictureBusy) return;
        this.skipPictureBusy = true;
        try {
            const cfg = this.skipConfig();
            await skipReboots.takePictures(await yggdrasil.getServers(), cfg, skipReboots.context(cfg, deps));
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `Startup pictures not taken: ${error.message}`);
        } finally {
            this.skipPictureBusy = false;
        }
    },

    /** calmMoment config from config.json scheduler.rebootScheduler.calmMoment, with defaults. */
    calmConfig: function () {
        return calmMoment.config(this.runtimeConfig && this.runtimeConfig.calmMoment);
    },

    /** True when this reboot waits for a calm moment after its countdown. */
    calmApplies: function (server, opts = {}) {
        return !opts.noStart && calmMoment.applies(this.calmConfig(), server.serverId, this.rebootEventSource(opts));
    },

    /**
     * Works out how long the servers of this daily run may wait for a calm moment, all together:
     * the run must end before mainLoop resets it, or the servers at its end do not reboot.
     */
    planCalmWaits: function (queue, followers, batchSize, config = this.defaultConfig) {
        const cfg = this.calmConfig();
        if (!cfg.enabled) return;
        this.calmLatest = calmMoment.latestStops({
            queue: queue.map(s => s.serverId),
            followers: new Map([...followers].map(([id, rest]) => [id, rest.map(s => s.serverId)])),
            batchSize,
            endsAt: (this.state.rebootStartTime || Date.now()) + this.runLimitMs - this.calmReserveMs,
            countdownMs: this.getAlertConfig().defaultWarnWindowMinutes * 60000,
            rebootMs: cfg.rebootMinutes * 60000,
            staggerMs: this.syncStaggerMs(),
            batchGapMs: config.nodeRebootDelay || 30000,
        });
    },

    /** How long a countdown that ends at `at` may wait for a calm moment: 0 when the run has no time left. */
    calmWindowMs: function (server, at) {
        const latest = this.calmLatest.get(server.serverId);
        const left = latest === undefined ? Infinity : latest - at;
        return Math.max(0, Math.min(this.calmConfig().windowMs, left));
    },

    /**
     * After the countdown, right before the stop: waits until no player is busy (modules/calmMoment).
     * Returns false when staff cancelled the reboot meanwhile, else true. The countdown's save stays
     * the one the flush wait counts from, so a calm moment is not waited away.
     */
    awaitCalmMoment: async function (server, opts = {}, io = {}) {
        if (!this.calmApplies(server, opts)) return true;
        const now = Date.now();
        const open = this.rebootEventState.get(server.serverId);
        // Not past the calmUntil of the countdown doc: a cancel finds the doc by it
        const untilDoc = open && open.calmUntil ? open.calmUntil - now : Infinity;
        const cfg = { ...this.calmConfig(), windowMs: Math.min(this.calmWindowMs(server, now), untilDoc) };
        if (cfg.windowMs <= 0) {
            sessionLogger.info('RebootScheduler', `[${server.name}] No calm wait: the daily run has no time left for it`);
            return true;
        }
        const minutes = Math.ceil(cfg.windowMs / 60000);
        const ver = server.serverVersion || server.minecraftVersion || server.version;
        const say = async (text, color) => {
            if (!rebootAlerts.caps(ver).known) return;
            await this.sendAlertCommands(server, [`tellraw @a ${JSON.stringify({ text, color })}`], 0, this.getAlertConfig().dryRun);
        };
        const result = await calmMoment.waitForCalm(cfg, {
            read: () => mongo.getRebootCalm(server.serverId),
            sleep: functions.sleep,
            now: Date.now,
            cancelled: () => this.state.cancelRequested.has(server.serverId),
            onWait: (status) => {
                sessionLogger.info('RebootScheduler',
                    `[${server.name}] Waiting for a calm moment, at most ${minutes} min: ${calmMoment.describe(status)}`);
                say(`[!] The restart waits for a calm moment, at most ${minutes} min. Land, step off and close your screens.`, 'yellow');
            },
            ...io,
        });
        if (result.outcome === 'cancelled') {
            this.state.cancelRequested.delete(server.serverId);
            this.preStopSaves.delete(server.serverId);
            this.secondSaves.delete(server.serverId);
            await say('[!] Restart cancelled.', 'green');
            return false;
        }
        sessionLogger.info('RebootScheduler', `[${server.name}] Calm moment: ${result.outcome} after ${Math.round(result.waitedMs / 1000)} s` +
            (result.last ? `, ${calmMoment.describe(result.last)}` : ''));
        return true;
    },

    /** Gap between two instances of one synced group: config syncGroupStaggerMinutes, default 15. */
    syncStaggerMs: function () {
        const minutes = this.runtimeConfig?.syncGroupStaggerMinutes;
        return (typeof minutes === 'number' && minutes >= 0 ? minutes : 15) * 60000;
    },

    /**
     * Splits the reboot queue so that the instances of one synced group reboot one after another.
     * Only a group that passes the player sync gate (two or more queued instances share a
     * non-empty group, and Yggdrasil answers mode shadow or live) is split. Every other server
     * keeps today's timing, and a gate error keeps today's timing too.
     * @param {Array} servers The queue.
     * @param {string} [label] Names the run in the log.
     * @returns {Promise<{queue: Array, followers: Map}>} queue: what the batches run, groups first.
     *   followers: serverId of a group's first instance -> the instances after it, in order.
     */
    planSyncGroupStagger: async function (servers, label = 'Daily reboot') {
        const followers = new Map();
        let groups;
        try {
            groups = await this.playerSync.activeGroupsAmong(servers, label);
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `Sync group check failed (${error.message}), normal timing for every server`);
            return { queue: servers, followers };
        }

        const held = new Set();
        for (const [group, [first, ...rest]] of groups) {
            followers.set(first.serverId, rest);
            rest.forEach(server => held.add(server.serverId));
            sessionLogger.info('RebootScheduler',
                `Sync group ${group}: ${first.name} reboots with its batch. ${rest.map(s => s.name).join(', ')} follow one at a time, ${this.syncStaggerMs() / 60000} min after the one before is back up`);
        }
        // Groups go first: their chain takes the longest, and mainLoop resets the run after 2 h
        const rest = servers.filter(server => !held.has(server.serverId) && !followers.has(server.serverId));
        return { queue: [...servers.filter(server => followers.has(server.serverId)), ...rest], followers };
    },

    /**
     * Reboots the other instances of a synced group, one at a time. Each one starts its warning
     * window syncStaggerMs after the one before is back up. An instance that is not back up stops
     * the chain, so the group never has all of its instances down. A cancel for a waiting
     * instance stops the chain too.
     * @param {object} first The instance the batch rebooted.
     * @param {object} firstResult Its executeFullServerReboot result.
     * @param {Array} rest The instances that follow, in order.
     * @param {Map} nodeOf serverId -> nodeId.
     * @param {object} [opts] { scheduled, rebootOpts }. scheduled: a staff or vote reboot, which
     *   does not touch the daily stats. rebootOpts goes to executeFullServerReboot.
     * @returns {Promise<Array<{s: object, r: object}>>} One entry per instance in rest. An instance
     *   that did not run has success false and the reason.
     */
    rebootSyncFollowers: async function (first, firstResult, rest, nodeOf, opts = {}) {
        const results = [];
        const skip = (notRun, reason) => {
            notRun.forEach(s => this.state.staggerWaiting.delete(s.serverId));
            results.push(...notRun.map(s => ({ s, r: { success: false, reason } })));
        };
        rest.forEach(s => this.state.staggerWaiting.add(s.serverId));
        try {
            let previous = first;
            let previousResult = firstResult;
            for (let i = 0; i < rest.length; i++) {
                const server = rest[i];
                const notRun = rest.slice(i);
                if (!previousResult || !previousResult.success) {
                    sessionLogger.warn('RebootScheduler',
                        `Sync group: ${notRun.map(s => s.name).join(', ')} not rebooted, because ${previous.name} is not back up (${previousResult ? previousResult.reason : 'no result'})`);
                    if (!opts.scheduled) {
                        this.state.todayStats.skippedReboots = (this.state.todayStats.skippedReboots || 0) + notRun.length;
                        this.state.todayStats.totalServers = Math.max(0, (this.state.todayStats.totalServers || 0) - notRun.length);
                    }
                    skip(notRun, `not rebooted: ${previous.name} is not back up`);
                    return results;
                }

                const staggerMs = this.syncStaggerMs();
                sessionLogger.info('RebootScheduler',
                    `[${server.name}] Sync group: reboot starts in ${staggerMs / 60000} min (${previous.name} is back up)`);
                await functions.sleep(staggerMs);
                // The warning window clears a cancel request when it starts, so a cancel for a
                // waiting instance is read here.
                if (this.state.cancelRequested.has(server.serverId)) {
                    sessionLogger.warn('RebootScheduler',
                        `Sync group: ${notRun.map(s => s.name).join(', ')} not rebooted, because staff cancelled the reboot`);
                    notRun.forEach(s => this.state.cancelRequested.delete(s.serverId));
                    skip(notRun, 'cancelled');
                    return results;
                }
                if (!opts.scheduled && !opts.quiet && !this.state.isRebootInProgress) {
                    sessionLogger.warn('RebootScheduler',
                        `Sync group: ${notRun.map(s => s.name).join(', ')} not rebooted, because the reboot sequence ended`);
                    skip(notRun, 'not rebooted: the reboot sequence ended');
                    return results;
                }

                this.state.staggerWaiting.delete(server.serverId);
                try {
                    previousResult = await this.executeFullServerReboot(server, nodeOf.get(server.serverId), opts.rebootOpts || {});
                } catch (error) {
                    sessionLogger.error('RebootScheduler', `[${server.name}] Unhandled error: ${error.message}`);
                    previousResult = { success: false, reason: error.message };
                }
                results.push({ s: server, r: previousResult });
                previous = server;
            }
            return results;
        } finally {
            rest.forEach(s => this.state.staggerWaiting.delete(s.serverId));
        }
    },

    /**
     * Discover REAL Pterodactyl node infrastructure via API
     * Replaces fake "node-x" assignments with actual node discovery
     */
    discoverRealNodes: async function () {
        try {
            sessionLogger.info('RebootScheduler', 'Discovering real Pterodactyl nodes...');
            const realNodes = await pterodactyl.getNodes();
            
            if (realNodes && realNodes.length > 0) {
                sessionLogger.info('RebootScheduler', `Discovered ${realNodes.length} real nodes:`);
                realNodes.forEach(node => {
                    const memUsage = ((node.memory.allocated / node.memory.total) * 100).toFixed(1);
                    const diskUsage = ((node.disk.allocated / node.disk.total) * 100).toFixed(1);
                    sessionLogger.info('RebootScheduler', `  ${node.name} (${node.fqdn}): RAM ${memUsage}%, Disk ${diskUsage}%`);
                });
                return realNodes;
            } else {
                throw new Error('No nodes returned from API');
            }
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error discovering real nodes, using fallback:', error.message);
            return [
                { id: 'lithium-fallback', name: 'Lithium (Fallback)', capacity: 4 },
                { id: 'uranium-fallback', name: 'Uranium (Fallback)', capacity: 4 },
                { id: 'neptunium-fallback', name: 'Neptunium (Fallback)', capacity: 4 }
            ];
        }
    },

    /**
     * Map servers to real nodes with simple round-robin distribution
     * Simplified to avoid API timeouts during reboot operations
     */
    mapServersToRealNodes: async function (servers, realNodes) {
        const mapping = new Map();
        
        sessionLogger.info('RebootScheduler', 'Mapping servers to nodes with round-robin distribution...');
        
        // Simple round-robin distribution
        servers.forEach((server, index) => {
            const nodeIndex = index % realNodes.length;
            const assignedNode = realNodes[nodeIndex];
            mapping.set(server.serverId, assignedNode.id);
        });
        
        // Log distribution
        const nodeStats = new Map();
        realNodes.forEach(node => {
            nodeStats.set(node.id, { name: node.name, count: 0, servers: [] });
        });
        
        mapping.forEach((nodeId, serverId) => {
            const server = servers.find(s => s.serverId === serverId);
            if (server && nodeStats.has(nodeId)) {
                const stats = nodeStats.get(nodeId);
                stats.count++;
                stats.servers.push(server.tag);
            }
        });
        
        sessionLogger.info('RebootScheduler', 'Server distribution across nodes:');
        nodeStats.forEach((stats, nodeId) => {
            sessionLogger.info('RebootScheduler', `  ${stats.name}: ${stats.count} servers (${stats.servers.join(', ')})`);
        });
        
        return mapping;
    },

    /**
     * Calculate optimal batching strategy based on available nodes
     * @param {Array} realNodes Array of node objects
     * @param {number} totalServers Total number of servers to reboot
     * @param {object} config Runtime configuration
     * @returns {object} Batching configuration
     */
    calculateOptimalBatching: function (realNodes, totalServers, config = this.defaultConfig) {
        if (config.batchingStrategy === "fixed") {
            // Use fixed batch size from config
            return {
                strategy: "fixed",
                batchSize: config.maxBatchSize,
                totalBatches: Math.ceil(totalServers / config.maxBatchSize)
            };
        }
        
        // Auto strategy: Calculate based on node capacity
        const maxPerNode = config.maxConcurrentReboots;
        const totalCapacity = realNodes.length * maxPerNode;
        
        // Calculate optimal batch size
        let optimalBatchSize;
        if (totalServers <= totalCapacity) {
            // All servers fit in one batch
            optimalBatchSize = totalServers;
        } else {
            // Use full node capacity per batch
            optimalBatchSize = totalCapacity;
        }
        
        const totalBatches = Math.ceil(totalServers / optimalBatchSize);
        
        return {
            strategy: "auto",
            batchSize: optimalBatchSize,
            totalBatches: totalBatches,
            nodesUsed: realNodes.length,
            maxPerNode: maxPerNode,
            totalCapacity: totalCapacity
        };
    },

    /**
     * Group servers by node with real node mapping
     * @param {Array} servers Array of server objects
     * @param {Map} serverNodeMapping Server to node mapping
     * @returns {Map} Map of nodeId to servers array
     */
    groupServersByNode: function (servers, serverNodeMapping = null) {
        const serversByNode = new Map();
        
        for (const server of servers) {
            // Use real node mapping if available, otherwise fallback
            const nodeId = serverNodeMapping ? 
                serverNodeMapping.get(server.serverId) || 'node-fallback' :
                server.nodeId || `node-${server.tag?.charAt(0) || 'default'}`;
            
            if (!serversByNode.has(nodeId)) {
                serversByNode.set(nodeId, []);
            }
            serversByNode.get(nodeId).push(server);
        }
        
        return serversByNode;
    },

    /**
     * Process all servers on a single node in parallel
     * @param {string} nodeId Node identifier
     * @param {Array} servers Array of servers for this node
     * @param {object} config Runtime configuration
     */
    processNodeBatch: async function (nodeId, servers, config = this.defaultConfig) {
        const maxConcurrent = config.maxConcurrentReboots;
        
        if (servers.length <= maxConcurrent) {
            // All servers fit within node capacity - process simultaneously
            sessionLogger.info('RebootScheduler', `Node ${nodeId}: Starting ${servers.length} servers SIMULTANEOUSLY (within capacity ${maxConcurrent})`);
            
            const serverPromises = servers.map(server => {
                sessionLogger.info('RebootScheduler', `Starting ${server.name} on ${nodeId}`);
                return this.executeFullServerReboot(server, nodeId);
            });
            
            const serverResults = await Promise.allSettled(serverPromises);
            
            // Process individual server results
            let successfulServers = 0;
            let failedServers = 0;
            
            serverResults.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    successfulServers++;
                } else {
                    failedServers++;
                    const serverName = servers[index]?.name || `Server ${index + 1}`;
                    sessionLogger.error('RebootScheduler', `[${serverName}] Failed:`, result.reason?.message || result.reason);
                }
            });
            
            sessionLogger.info('RebootScheduler', `Node ${nodeId}: ${successfulServers} servers successful, ${failedServers} servers failed`);
        } else {
            // Too many servers - process in sub-batches
            sessionLogger.info('RebootScheduler', `Node ${nodeId}: Processing ${servers.length} servers in sub-batches of ${maxConcurrent}`);
            
            for (let i = 0; i < servers.length; i += maxConcurrent) {
                const subBatch = servers.slice(i, i + maxConcurrent);
                sessionLogger.info('RebootScheduler', `Node ${nodeId}: Sub-batch ${Math.floor(i/maxConcurrent) + 1} - ${subBatch.length} servers`);
                
                const subBatchPromises = subBatch.map(server => {
                    sessionLogger.info('RebootScheduler', `Starting ${server.name} on ${nodeId}`);
                    return this.executeFullServerReboot(server, nodeId);
                });
                
                const subBatchResults = await Promise.allSettled(subBatchPromises);
                
                // Process sub-batch results
                let subBatchSuccess = 0;
                let subBatchFailed = 0;
                
                subBatchResults.forEach((result, subIndex) => {
                    if (result.status === 'fulfilled') {
                        subBatchSuccess++;
                    } else {
                        subBatchFailed++;
                        const serverName = subBatch[subIndex]?.name || `Server ${subIndex + 1}`;
                        sessionLogger.error('RebootScheduler', `[${serverName}] Sub-batch failed:`, result.reason?.message || result.reason);
                    }
                });
                
                sessionLogger.info('RebootScheduler', `Node ${nodeId}: Sub-batch completed - ${subBatchSuccess} success, ${subBatchFailed} failed`);
                
                // Brief pause between sub-batches on same node
                if (i + maxConcurrent < servers.length) {
                    await functions.sleep(5000); // 5 second pause
                }
            }
            
            sessionLogger.info('RebootScheduler', `Node ${nodeId}: All ${servers.length} servers completed`);
        }
    },

    /**
     * Execute complete reboot for a single server with enhanced error handling
     */
    executeFullServerReboot: async function (server, nodeId, opts = {}) {
        // opts.noStart => a stop-only job (node maintenance). It runs the same lock, countdown, save
        // and stop, then ends with the server offline: no warm reboot, no start, no boot watch.
        // A player vote that passed in the last seconds of a stop-only countdown fires after that job
        // let go of its lock. It must not start the server the stop-only job stopped.
        if (!opts.noStart && this.rebootEventSource(opts) === 'vote' && await this.heldByStopOnly(server)) {
            sessionLogger.warn('RebootScheduler', `[${server.name}] Vote restart skipped: a stop-only job stopped this server`);
            return { success: false, reason: 'held: stopped by a stop-only job' };
        }

        // opts.scheduled => a vote/staff scheduled reboot: ignore completedServers (stale from the
        // daily batch) so it isn't wrongly skipped as a "duplicate"; still skip a genuinely in-flight one.
        if (this.stateOperations.isServerActive(server.serverId, opts.scheduled)) {
            sessionLogger.warn('RebootScheduler', `[${server.name}] Already being processed, skipping`);
            return { success: false, reason: 'duplicate' };
        }

        if (!this.stateOperations.addActiveReboot(server.serverId, {
            server: server,
            nodeId: nodeId,
            stage: 'starting'
        })) {
            return { success: false, reason: 'state_conflict' };
        }

        // Re-validate uptime before rebooting (batch path only). filterServersByUptime snapshots
        // uptime ONCE at queue build, but a server near the end of the batch reboots up to ~1h later —
        // meanwhile a /voterestart, crash, or staff action may have bounced it. Rebooting that fresh
        // server again is the aero 2026-08-10 double-reboot (vote @06:13, batch re-reboot @06:51).
        // The batch opts.scheduled is falsy, so this only guards the automated batch; a deliberate
        // player/staff reboot is never vetoed.
        //
        // The lock is taken BEFORE the check on purpose: any scheduled reboot arriving while we await
        // sees us as in-flight, so markServerCompleted below can only release OUR entry.
        // Two checkpoints: here (avoid a pointless 15min warning when the server was bounced long
        // before its slot) and again right before the stop (a crash/bounce DURING the warning window
        // leaves the first reading stale). maybeSkipRecentlyRestarted does the stats bookkeeping.
        if (!opts.scheduled && await this.maybeSkipRecentlyRestarted(server)) {
            return { success: true, reason: 'recently_restarted', skipped: true };
        }

        const maxRetries = this.runtimeConfig?.rebootRetryLimit || 3;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            sessionLogger.info('RebootScheduler', `[${server.name}] Reboot attempt ${attempt}/${maxRetries}`);
            const attemptStartedAt = Date.now();
            let warmDone = false;
            try {
                // A retry on a server that is already offline has no players to warn and nothing
                // to stop, so it goes straight to the start. Before this, a start that did not take
                // ran the full 15 min warning window again (2026-09-30 Storage Box stall).
                if (attempt > 1 && await this.readServerState(server) === 'offline') {
                    sessionLogger.info('RebootScheduler', opts.noStart
                        ? `[${server.name}] Server is offline on retry: stop-only job, nothing more to do`
                        : `[${server.name}] Server is offline on retry: skipping warnings and stop, starting now`);
                } else {
                    // A supervisor server reboots inside its container at the end of the countdown.
                    // The countdown sends `supervisor warm-reboot` prepareSeconds before its end.
                    // A stop-only job must stop the container, so it never takes the warm path.
                    const warm = opts.noStart ? null : await this.warmRebootPlan(server);
                    if (warm) this.warmPlans.set(server.serverId, warm);

                    // Warning window also honors a cancel request: returning false means a
                    // staff member cancelled mid-countdown — abort without stopping the server.
                    const warned = await this.executeRebootWarningsEnhanced(server, opts);
                    if (warned === false || !(await this.awaitCalmMoment(server, opts))) {
                        sessionLogger.warn('RebootScheduler', `[${server.name}] Reboot cancelled before stop`);
                        await this.cancelWarmPrep(server);
                        this.stateOperations.removeActiveReboot(server.serverId);
                        return { success: false, reason: 'cancelled' };
                    }
                    // Final uptime checkpoint AFTER the warning window: a crash or external restart
                    // during the countdown means the server is fresh again — don't stop it a second
                    // time. Players just saw the countdown, so tell them it's cancelled.
                    if (!opts.scheduled && await this.maybeSkipRecentlyRestarted(server)) {
                        // Close the countdown doc as reached before walking away: the window did run to
                        // its end, and a cancel stamp only matches a doc whose fireAt is still ahead —
                        // this one's isn't, so left alone it stays open and the proxy keeps the bar up.
                        this.finishRebootEvent(server.serverId);
                        await this.cancelWarmPrep(server);
                        await this.sendFreshRestartCancelNotice(server);
                        return { success: true, reason: 'recently_restarted', skipped: true };
                    }
                    this.finishRebootEvent(server.serverId);
                    // A stop-only job stops the server even when someone restarted it in the countdown.
                    const stopOpts = { checkFreshUptime: !opts.scheduled, since: opts.noStart ? null : attemptStartedAt };
                    const stoppedResult = warm
                        ? await this.warmRebootServer(server, warm, stopOpts)
                        : await this.ensureServerStopped(server, stopOpts);
                    if (stoppedResult === 'skipped') {
                        // Server bounced during the save flush — same handling as the post-warning checkpoint.
                        await this.cancelWarmPrep(server);
                        await this.sendFreshRestartCancelNotice(server);
                        return { success: true, reason: 'recently_restarted', skipped: true };
                    }
                    if (stoppedResult === 'restarted') {
                        // Someone else restarted it during this attempt. The reboot already happened,
                        // so release the lock without stopping it again. Scheduled reboots leave the
                        // daily stats alone.
                        await this.cancelWarmPrep(server);
                        this.stateOperations.markServerCompleted(server.serverId);
                        if (!opts.scheduled) {
                            this.state.todayStats.skippedReboots = (this.state.todayStats.skippedReboots || 0) + 1;
                            if (this.state.todayStats.totalServers > 0) this.state.todayStats.totalServers--;
                        }
                        await this.sendFreshRestartCancelNotice(server);
                        return { success: true, reason: 'restarted_during_reboot', skipped: true };
                    }
                    warmDone = stoppedResult === 'warm';
                }
                if (opts.noStart) {
                    // stopViaPanel returns only after it read the offline state.
                    sessionLogger.info('RebootScheduler', `[${server.name}] Stopped, not started (stop-only job)`);
                    this.stopOnlyHolds.set(server.serverId, Date.now());
                    this.stateOperations.markServerCompleted(server.serverId);
                    return { success: true, stopped: true, started: false, reason: 'stopped, not started' };
                }
                if (!warmDone) await this.startServerWithMonitoring(server);

                // Safety net: clear any reboot bossbar that survived into the fresh world
                // (covers a save race), so rejoining players never see a stuck countdown bar.
                if (rebootAlerts.caps(server.serverVersion).hasBossbar) {
                    await pterodactyl.sendCommand(server.serverId, `bossbar remove ${rebootAlerts.BOSSBAR_ID}`).catch(() => {});
                }

                sessionLogger.info('RebootScheduler', `[${server.name}] ${warmDone ? 'Warm reboot' : 'Reboot'} completed successfully`);
                this.stateOperations.markServerCompleted(server.serverId);
                if (!this.state.todayStats.successfulReboots) this.state.todayStats.successfulReboots = 0;
                this.state.todayStats.successfulReboots++;
                return warmDone ? { success: true, warm: true } : { success: true };

            } catch (error) {
                await this.cancelWarmPrep(server);
                sessionLogger.error('RebootScheduler', `[${server.name}] Attempt ${attempt} failed: ${error.message}`);
                // This attempt's countdown doc dies with the attempt. recordRebootEvent runs at every
                // entry into the warning window and its 60s dedupe cannot cover a window that threw at
                // minute 10, so without the stamp the retry inserts a SECOND still-open doc and the
                // proxy renders two bars for one server.
                if (this.rebootEventState.has(server.serverId)) this.markRebootEventsCancelled(server.serverId);
                if (attempt < maxRetries) {
                    const delay = 10000 * attempt;
                    sessionLogger.info('RebootScheduler', `[${server.name}] Waiting ${delay/1000}s before retry...`);
                    await functions.sleep(delay);
                }
            } finally {
                this.warmPlans.delete(server.serverId);
            }
        }

        // All retries exhausted
        this.stateOperations.markServerFailed(server.serverId);
        if (!this.state.todayStats.failedReboots) this.state.todayStats.failedReboots = 0;
        this.state.todayStats.failedReboots++;
        await this.alertStaffServerFailure(server, `Failed after ${maxRetries} attempts`);
        return { success: false, reason: `Failed after ${maxRetries} attempts` };
    },

    /**
     * True while a stop-only job's stop holds this server: stopped by one in this process less than
     * stopOnlyHoldMs ago, and offline now (or unread). A server seen up again drops the hold.
     */
    heldByStopOnly: async function (server) {
        const at = this.stopOnlyHolds.get(server.serverId);
        if (at === undefined) return false;
        if (Date.now() - at <= this.stopOnlyHoldMs) {
            const state = await this.readServerState(server);
            if (state === 'offline' || state === 'unknown') return true;
        }
        this.stopOnlyHolds.delete(server.serverId);
        return false;
    },

    /** Countdown relay to the proxy: on unless config.json turns it off. */
    rebootEventsEnabled: function () {
        return !this.runtimeConfig || this.runtimeConfig.rebootEvents !== false;
    },

    /**
     * Where a countdown came from, from what the caller actually knows: no opts = the daily
     * batch; opts.scheduled = a schedule_jobs job, which is a player vote when vote-restart
     * wrote it ("Player vote (4/6)") and staff otherwise. A caller with better information
     * (a path that is neither) passes its own opts.source.
     */
    rebootEventSource: function (opts = {}) {
        const given = String(opts.source || '');
        if (['daily', 'scheduled', 'manual', 'vote', 'unknown'].includes(given)) return given;
        if (!opts.scheduled) return 'daily';
        return /^player vote/i.test(String(opts.requestedBy || '')) ? 'vote' : 'scheduled';
    },

    /**
     * Records a starting countdown in valhallamc.reboot_events. Bifrost reads ONLY this
     * collection to render the countdown in game and to keep the restart from being relayed
     * as a crash, so every path lands here — daily batch, staff schedule and player vote alike.
     * Fire-and-forget by design: a Mongo outage must never fail or delay a reboot.
     * @param {object} server Server being rebooted.
     * @param {object} opts executeFullServerReboot opts (scheduled, requestedBy, reason).
     * @param {number} warnSeconds The warning window actually used.
     */
    recordRebootEvent: function (server, opts = {}, warnSeconds = 0) {
        if (!this.rebootEventsEnabled()) return;

        const startedAt = new Date();
        // One doc per countdown: a second path reaching the same server (or a retry attempt
        // in the same minute) must not write a second bar for the players to see.
        const open = this.rebootEventState.get(server.serverId);
        if (open && startedAt.getTime() - open.startedAt < 60000) return;

        const doc = {
            type: 'countdown',
            tag: server.tag || null,
            serverId: server.serverId,
            serverName: server.name || server.tag || null,
            source: this.rebootEventSource(opts),
            startedAt: startedAt,
            warnSeconds: warnSeconds,
            fireAt: new Date(startedAt.getTime() + warnSeconds * 1000),
            cancelledAt: null,
            completedAt: null,
            createdAt: startedAt,
        };
        if (opts.requestedBy) doc.requestedBy = opts.requestedBy;
        if (opts.reason) doc.reason = opts.reason;
        if (opts.noStart) doc.noStart = true;
        // Bifrost watches the players from here until calmUntil (modules/calmMoment)
        const calmMs = this.calmApplies(server, opts) ? this.calmWindowMs(server, doc.fireAt.getTime()) : 0;
        if (calmMs > 0) doc.calmUntil = new Date(doc.fireAt.getTime() + calmMs);

        let id = Promise.resolve(null);
        try {
            id = Promise.resolve(mongo.insertRebootEvent(doc)).catch(error => {
                sessionLogger.warn('RebootScheduler', `[${server.name}] reboot_events insert failed: ${error.message}`);
                return null;
            });
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `[${server.name}] reboot_events insert failed: ${error.message}`);
        }
        this.rebootEventState.set(server.serverId, { startedAt: startedAt.getTime(), id: id, calmUntil: doc.calmUntil || null });
    },

    /**
     * Stamps this server's countdown doc as reached (the stop step is running now).
     * @param {string} serverId Pterodactyl server id.
     */
    finishRebootEvent: function (serverId) {
        const open = this.rebootEventState.get(serverId);
        if (!open) return;
        this.rebootEventState.delete(serverId);
        try {
            Promise.resolve(open.id)
                .then(id => (id ? mongo.completeRebootEvent(id) : null))
                .catch(() => {});
        } catch (_) { /* best effort */ }
    },

    /**
     * Stamps every open countdown doc of a server as cancelled, so the proxy drops the bar
     * instead of counting down to a restart that is no longer coming.
     * @param {string} serverId Pterodactyl server id.
     */
    markRebootEventsCancelled: function (serverId) {
        this.rebootEventState.delete(serverId);
        try {
            Promise.resolve(mongo.cancelRebootEvents(serverId)).catch(error => {
                sessionLogger.warn('RebootScheduler', `reboot_events cancel failed for ${serverId}: ${error.message}`);
            });
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `reboot_events cancel failed for ${serverId}: ${error.message}`);
        }
    },

    /**
     * Resolved player-alert config (config.json -> scheduler.rebootScheduler.playerAlerts),
     * with defaults so the scheduler works even before the config block is added.
     */
    getAlertConfig: function () {
        const a = (this.runtimeConfig && this.runtimeConfig.playerAlerts) || {};
        return {
            enabled: a.enabled !== false,
            dryRun: a.dryRun === true,
            commandGapMs: a.commandGapMs != null ? a.commandGapMs : 250,
            // save-all then idle this long before stop/kill so a slow modded world finishes
            // flushing to disk (a later force-kill can't lose chunks). 0 disables the wait.
            preStopSaveWaitSeconds: a.preStopSaveWaitSeconds != null ? a.preStopSaveWaitSeconds : 90,
            // One more save-all this long before the stop (modules/secondSave). 0 turns it off.
            secondSaveSeconds: a.secondSaveSeconds,
            // How long a graceful `stop` gets to bring the server offline before we consider a kill.
            // A clean modded shutdown does its own world save; give it room so kill stays a last resort.
            stopGraceSeconds: a.stopGraceSeconds != null ? a.stopGraceSeconds : 120,
            // A `kill` is SIGKILL — never send it while the JVM is mid-write (region corruption).
            // Only kill once CPU is below this (save finished / process hung), or the cap below elapses.
            killIdleCpuPercent: a.killIdleCpuPercent != null ? a.killIdleCpuPercent : 20,
            killIdleMaxWaitSeconds: a.killIdleMaxWaitSeconds != null ? a.killIdleMaxWaitSeconds : 120,
            defaultWarnWindowMinutes: a.defaultWarnWindowMinutes != null ? a.defaultWarnWindowMinutes : 15,
            maxWarnWindowMinutes: a.maxWarnWindowMinutes != null ? a.maxWarnWindowMinutes : 15,
            milestonesSeconds: Array.isArray(a.milestonesSeconds) ? a.milestonesSeconds : [900, 600, 300, 60],
            channels: a.channels,
            sounds: a.sounds,
        };
    },

    /**
     * Send a batch of console commands to a server with a small gap between them.
     * In dry-run mode the commands are logged instead of sent (safe testing).
     */
    sendAlertCommands: async function (server, cmds, gapMs, dryRun) {
        for (const cmd of cmds) {
            if (dryRun) {
                sessionLogger.info('RebootScheduler', `[DRYRUN ${server.tag || server.name}] ${cmd}`);
                continue;
            }
            try {
                await pterodactyl.sendCommand(server.serverId, cmd);
            } catch (error) {
                sessionLogger.warn('RebootScheduler', `[${server.name}] alert command failed: ${error.message}`);
            }
            if (gapMs) await functions.sleep(gapMs);
        }
    },

    /**
     * Request cancellation of an in-progress (or about-to-run) warning window for a server.
     * The warning loop checks this each iteration and aborts before the server is stopped.
     * @returns {boolean} true if the server currently has an active reboot, or waits in a sync group stagger.
     */
    cancelServerReboot: function (serverId) {
        const active = this.state.activeReboots.has(serverId) || this.state.staggerWaiting.has(serverId);
        this.state.cancelRequested.add(serverId);
        // Stamp the countdown doc regardless: the abort below only reaches a warning window
        // this process is running, while the proxy is showing a bar for any open doc.
        this.markRebootEventsCancelled(serverId);
        return active;
    },

    /**
     * Clear per-server reboot bookkeeping so the same server can be rebooted again later.
     * The batch path resets these sets wholesale in processRebootQueue; single ad-hoc/scheduled
     * reboots must clean up after themselves or `isServerActive` would block the next one.
     */
    resetSingleServerState: function (serverId) {
        this.state.completedServers.delete(serverId);
        this.state.failedServers.delete(serverId);
        this.state.activeReboots.delete(serverId);
        this.state.cancelRequested.delete(serverId);
    },

    /**
     * Version-aware reboot warning sequence.
     *
     * Builds a mix of title / actionbar / bossbar / playsound / tellraw / say console commands
     * appropriate to the server's Minecraft version (see modules/rebootAlerts.js) and paces them
     * over a warning window so the server is stopped at the end. `say` is kept as a fallback so
     * something still shows if a fancier channel is unavailable.
     *
     * @param {object} server server object (needs serverId, serverVersion, tag/name)
     * @param {object} opts    { warnWindowMinutes } — defaults to config defaultWarnWindowMinutes
     * @returns {Promise<boolean>} false if cancelled mid-window (caller must NOT stop the server)
     */
    executeRebootWarningsEnhanced: async function (server, opts = {}) {
        const ac = this.getAlertConfig();
        const version = server.serverVersion || server.minecraftVersion || server.version;
        const dryRun = ac.dryRun;
        const gapMs = ac.commandGapMs;
        const serverName = server.name || server.tag;
        // enabled:false keeps the timing/save-all but suppresses every player-facing channel.
        const channels = ac.enabled
            ? ac.channels
            : { title: false, actionbar: false, bossbar: false, chat: false, sound: false, say: false };
        const buildOpts = { channels, sounds: ac.sounds, serverName };

        let warnMin = opts.warnWindowMinutes != null ? opts.warnWindowMinutes : ac.defaultWarnWindowMinutes;
        warnMin = Math.max(0, Math.min(Number(warnMin) || 0, ac.maxWarnWindowMinutes));
        const warnSeconds = Math.round(warnMin * 60);

        const milestones = ac.milestonesSeconds
            .filter(s => s > 0 && s <= warnSeconds)
            .sort((a, b) => b - a);
        // Always announce once at the start of the window (even for an odd window length).
        const announceAt = [...new Set([warnSeconds, ...milestones])].filter(s => s > 0).sort((a, b) => b - a);
        const FINAL = Math.min(60, warnSeconds); // final per-second countdown window

        // The pre-stop save starts this many seconds before the end, so its flush wait runs inside
        // the countdown and the stop goes out at 0. It used to start at 0, and players sat 90 s past
        // the end of the countdown before the stop.
        const saveWaitMs = (ac.preStopSaveWaitSeconds || 0) * 1000;
        const saveAtSeconds = Math.ceil(saveWaitMs / 1000);
        let saveStarted = false;
        // The second save. In a window shorter than the flush wait the stop comes later than the
        // end of the countdown, and awaitPreStopSave starts it.
        const secondAtSeconds = warnSeconds >= saveAtSeconds ? this.secondSaveSeconds(server, ac) : 0;
        let second = null;
        let bossbarHidden = false;

        // A supervisor server gets `supervisor warm-reboot` this long before the end, so a
        // reboot-only standby can park before the handover (executeFullServerReboot sets the plan).
        const warmPlan = this.warmPlans.get(server.serverId);
        const prepAtSeconds = warmPlan ? this.supervisorTiming.prepareSeconds : 0;

        sessionLogger.info('RebootScheduler',
            `[${serverName}] Reboot warnings: version=${version || 'unknown'} window=${warnMin}min` +
            `${dryRun ? ' (DRY RUN)' : ''}`);

        this.state.cancelRequested.delete(server.serverId);
        this.preStopSaves.delete(server.serverId);
        this.secondSaves.delete(server.serverId);
        // The countdown starts here for every path (batch, staff schedule, player vote), so this
        // is where the proxy's copy of it is written.
        this.recordRebootEvent(server, opts, warnSeconds);

        const rebootAt = Date.now() + warnSeconds * 1000;
        const doneMilestones = new Set();
        let bossbarUp = false;
        let lastCountdownSec = null; // dedup: render each countdown second once

        while (true) {
            if (this.state.cancelRequested.has(server.serverId)) {
                sessionLogger.warn('RebootScheduler', `[${serverName}] Warning window cancelled`);
                if (bossbarUp) {
                    await this.sendAlertCommands(server, rebootAlerts.buildBossbarTeardown(version), gapMs, dryRun);
                }
                if (channels?.chat !== false && rebootAlerts.caps(version).known) {
                    await this.sendAlertCommands(server,
                        [`tellraw @a ${JSON.stringify({ text: '[!] Restart cancelled.', color: 'green' })}`], gapMs, dryRun);
                }
                this.state.cancelRequested.delete(server.serverId);
                this.preStopSaves.delete(server.serverId);
                this.secondSaves.delete(server.serverId);
                return false;
            }

            const secondsLeft = Math.max(0, Math.round((rebootAt - Date.now()) / 1000));
            if (secondsLeft <= 0) break;

            // Not awaited: a protocol save can take seconds, and the countdown keeps its pace.
            if (saveWaitMs > 0 && !saveStarted && secondsLeft <= saveAtSeconds) {
                saveStarted = true;
                this.preStopSaves.set(server.serverId, this.preStopSave(server, saveWaitMs));
            }

            if (warmPlan && !warmPlan.prepared && !warmPlan.prepareTried && secondsLeft <= prepAtSeconds) {
                await this.prepareWarmReboot(server, warmPlan);
            }
            if (warmPlan) this.warmPreSave(server, warmPlan, secondsLeft);

            // Milestone announcements (skip ones inside the per-second window, except the initial).
            for (const m of announceAt) {
                if (secondsLeft <= m && !doneMilestones.has(m)) {
                    doneMilestones.add(m);
                    if (m > FINAL || m === warnSeconds) {
                        await this.sendAlertCommands(server,
                            rebootAlerts.buildMilestoneCommands(version, m, buildOpts), gapMs, dryRun);
                    }
                    break;
                }
            }

            // Enter the final window: stand up the bossbar once (no-op below 1.13).
            if (!bossbarUp && secondsLeft <= FINAL) {
                bossbarUp = true;
                const setup = rebootAlerts.buildBossbarSetup(version, FINAL);
                if (setup.length) await this.sendAlertCommands(server, setup, gapMs, dryRun);
            }

            if (secondAtSeconds > 0 && !second && secondsLeft <= secondAtSeconds) {
                bossbarHidden = bossbarUp;
                second = this.startSecondSave(server, secondAtSeconds,
                    bossbarUp ? rebootAlerts.buildBossbarVisible(version, false) : []);
            }
            // Only once the save-all is sent, so the server runs it with the bar hidden.
            if (bossbarHidden && second.sent) {
                bossbarHidden = false;
                await this.sendAlertCommands(server, rebootAlerts.buildBossbarVisible(version, true), 0, dryRun);
            }

            // Per-second countdown inside the final window — once per distinct second, sent as a
            // tight burst (no inter-command gap) so the send time can't make the countdown drift.
            if (secondsLeft <= FINAL && secondsLeft !== lastCountdownSec) {
                lastCountdownSec = secondsLeft;
                const cd = rebootAlerts.buildCountdownCommands(version, secondsLeft, buildOpts);
                if (cd.length) await this.sendAlertCommands(server, cd, 0, dryRun);
            }

            // Poll fast (200ms) inside the final window so each whole second is caught on time
            // regardless of how long the sends took; coarse polling (<=5s) in the dead zones,
            // which also keeps cancel requests responsive.
            let sleepMs;
            if (secondsLeft <= FINAL) {
                sleepMs = 200;
            } else {
                const nextMilestone = announceAt.filter(m => m < secondsLeft).sort((a, b) => b - a)[0] || 0;
                const saveAt = saveWaitMs > 0 && !saveStarted && saveAtSeconds < secondsLeft ? saveAtSeconds : 0;
                const prepAt = warmPlan && !warmPlan.prepareTried && prepAtSeconds < secondsLeft ? prepAtSeconds : 0;
                const target = Math.max(FINAL, nextMilestone, saveAt, prepAt);
                sleepMs = Math.min(5000, Math.max(1000, (secondsLeft - target) * 1000));
            }
            await functions.sleep(sleepMs);
        }

        // Tear down the bossbar BEFORE the stop: /bossbar is a PERSISTENT custom bossbar stored in
        // the world, so if it's still present when the world saves it survives the restart and
        // reappears (stuck) for rejoining players. The stop's own save persists the removal. The
        // pre-stop save ran before the bar went up (a window of 90 s or more) and the second save
        // with the bar hidden, so a kill keeps none that anyone sees.
        if (bossbarUp) {
            await this.sendAlertCommands(server, rebootAlerts.buildBossbarTeardown(version), gapMs, dryRun);
        }
        return true;
    },

    /**
     * Ensure server is properly stopped with verification.
     * opts.checkFreshUptime (batch path): re-check uptime after the save flush, right before the
     * first stop — a crash/auto-restart during the flush wait would otherwise get stopped again
     * seconds after coming back. Returns 'skipped' instead of true when that guard fires
     * (maybeSkipRecentlyRestarted already did the stats/lock bookkeeping).
     * opts.since (every path): start of the reboot attempt. Returns 'restarted' when the server was
     * restarted by someone else after it; the caller releases the lock.
     */
    ensureServerStopped: async function (server, opts = {}) {
        const ac = this.getAlertConfig();
        const secondSaveSeconds = await this.awaitPreStopSave(server, ac);

        if (opts.checkFreshUptime && await this.maybeSkipRecentlyRestarted(server)) {
            return 'skipped';
        }

        // Every path, vote and staff included: do not stop a server that someone else restarted
        // after this attempt began (see restartedSince). The caller does the bookkeeping.
        if (opts.since && await this.restartedSince(server, opts.since)) {
            sessionLogger.warn('RebootScheduler',
                `[${server.name}] Restarted by someone else during this reboot; not stopping it again`);
            return 'restarted';
        }

        // The server reads the stop only after the second save, so the grace starts that much later
        return this.stopViaPanel(server, { ...ac, stopGraceSeconds: ac.stopGraceSeconds + secondSaveSeconds });
    },

    /**
     * The stop step of a supervisor server (warmRebootPlan): the save wait and the restart checks
     * of ensureServerStopped, then `supervisor warm-reboot now`. The Wings container keeps running.
     * Returns 'warm' when the supervisor brought the server back, 'skipped' or 'restarted' as
     * ensureServerStopped does. When the supervisor refuses, does not answer or times out, the
     * server is stopped over the panel as before and true is returned; the caller then starts it.
     */
    warmRebootServer: async function (server, plan, opts = {}) {
        const ac = this.getAlertConfig();
        await this.awaitPreStopSave(server, ac);

        if (opts.checkFreshUptime && await this.maybeSkipRecentlyRestarted(server)) {
            return 'skipped';
        }
        if (opts.since && await this.restartedSince(server, opts.since)) {
            sessionLogger.warn('RebootScheduler',
                `[${server.name}] Restarted by someone else during this reboot; not rebooting it again`);
            return 'restarted';
        }

        const outcome = await this.triggerWarmReboot(server, plan);
        if (outcome.done) return 'warm';
        sessionLogger.warn('RebootScheduler',
            `[${server.name}] Warm reboot ${outcome.reason}; panel stop and start instead`);
        return this.stopViaPanel(server, ac);
    },

    /**
     * The warm reboot plan of one attempt, or null for the panel stop and start. One read of
     * state.json, past the detection cache, so a server switched to the supervisor is seen at
     * its next reboot. Pack updates do not come here: they keep the panel path.
     */
    warmRebootPlan: async function (server) {
        const cfg = this.runtimeConfig && this.runtimeConfig.supervisor;
        if (cfg && cfg.warmReboot === false) return null;
        const sup = await supervisorState.read(server.serverId);
        if (!supervisorState.isWarmMode(sup)) return null;
        if (!supervisorState.isFresh(sup)) {
            sessionLogger.warn('RebootScheduler',
                `[${server.name}] Supervisor state.json is stale (${Math.round((Date.now() - sup.updatedAtMs) / 1000)}s); panel stop and start`);
            return null;
        }
        sessionLogger.info('RebootScheduler',
            `[${server.name}] Supervisor mode=${sup.mode}: warm reboot at the end of the countdown`);
        return { mode: sup.mode, prepared: false, prepareTried: false, triggered: false, savedAt: new Set(), lastSave: null };
    },

    /**
     * The extra saves of a warm reboot (supervisorTiming.preSaveSeconds), the same save as the
     * T-90 s one (preStopSave: management protocol, else save-all). Not awaited here, so the
     * countdown keeps its pace. Each save starts after the one before has ended, and
     * triggerWarmReboot waits for the last one before `now`. A short window that skips past a
     * mark gives one save, not several.
     */
    warmPreSave: function (server, plan, secondsLeft) {
        const due = this.supervisorTiming.preSaveSeconds.filter(s => secondsLeft <= s && !plan.savedAt.has(s));
        if (!due.length) return;
        due.forEach(s => plan.savedAt.add(s));
        const timeoutMs = this.supervisorTiming.preSaveTimeoutMs;
        plan.lastSave = Promise.resolve(plan.lastSave).then(() => this.preStopSave(server, timeoutMs));
    },

    /** `supervisor warm-reboot`: a reboot-only standby boots now. Harmless in the other modes. */
    prepareWarmReboot: async function (server, plan) {
        plan.prepareTried = true;
        plan.prepared = await this.sendSupervisorCommand(server, 'supervisor warm-reboot');
    },

    /**
     * `supervisor warm-reboot cancel` when this attempt sent `supervisor warm-reboot` and not yet
     * `now`. A reboot-only standby is aborted, so it does not hold its memory. Never throws.
     */
    cancelWarmPrep: async function (server) {
        const plan = this.warmPlans.get(server.serverId);
        if (!plan || !plan.prepared || plan.triggered) return;
        plan.prepared = false;
        await this.sendSupervisorCommand(server, 'supervisor warm-reboot cancel');
    },

    /** One console command to the supervisor. Returns false when the send failed. */
    sendSupervisorCommand: async function (server, command) {
        try {
            await pterodactyl.sendCommand(server.serverId, command);
            sessionLogger.info('RebootScheduler', `[${server.name}] Sent: ${command}`);
            return true;
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `[${server.name}] ${command} failed: ${error.message}`);
            return false;
        }
    },

    /**
     * Sends `supervisor warm-reboot now` and reads state.json every pollMs until the server is
     * live again (supervisorState.rebootDone). Gives up when the phase is still live with no new
     * boot after acceptMs (refused or no answer), when the supervisor stops, or after the
     * supervisor's worst case: park wait, stop, takeover, the last cold boot and a margin.
     * @returns {Promise<{done: boolean, reason: (string|undefined)}>} done false: the server may
     *   still run, and the caller stops it over the panel.
     */
    triggerWarmReboot: async function (server, plan) {
        const t = this.supervisorTiming;
        if (!plan.prepared) await this.prepareWarmReboot(server, plan);
        if (plan.lastSave) await plan.lastSave;

        const before = await supervisorState.read(server.serverId);
        if (!supervisorState.isFresh(before) || !supervisorState.canWarmReboot(before)) {
            const what = !before ? 'unreadable'
                : `mode=${before.mode} phase=${before.phase}${supervisorState.isFresh(before) ? '' : ' stale'}`;
            return { done: false, reason: `not started (state.json ${what})` };
        }

        const sentAt = Date.now();
        try {
            await pterodactyl.sendCommand(server.serverId, 'supervisor warm-reboot now');
        } catch (error) {
            return { done: false, reason: `not started (command failed: ${error.message})` };
        }
        plan.triggered = true;
        const coldSeconds = supervisorState.coldBootSeconds(before) || t.coldBootSecondsDefault;
        const sup = await supervisorState.readTimeouts(server.serverId);
        const timeoutMs = (sup.parkWaitSeconds + sup.stopTimeoutSeconds + sup.takeoverTimeoutSeconds + coldSeconds + t.marginSeconds) * 1000;
        sessionLogger.info('RebootScheduler',
            `[${server.name}] Sent: supervisor warm-reboot now (mode=${before.mode}, bootCount=${before.bootCount}, timeout ${Math.round(timeoutMs / 1000)}s)`);

        let accepted = false;
        while (Date.now() - sentAt < timeoutMs) {
            await functions.sleep(t.pollMs);
            const now = await supervisorState.read(server.serverId);
            if (!now) continue;
            if (supervisorState.rebootDone(now, before)) {
                sessionLogger.info('RebootScheduler',
                    `[${server.name}] Back up after ${Math.round((Date.now() - sentAt) / 1000)}s inside the container` +
                    `${this.supervisorNote(now)}${now.lastBoot.fallback ? ` fallback=${JSON.stringify(now.lastBoot.fallback)}` : ''}`);
                return { done: true };
            }
            if (now.phase === 'stopping') return { done: false, reason: 'stopped: the supervisor is shutting down' };
            if (now.phase !== 'live' || now.bootCount !== before.bootCount
                || now.supervisorStartedAtMs !== before.supervisorStartedAtMs) {
                accepted = true;
            }
            if (!accepted && Date.now() - sentAt >= t.acceptMs) {
                return { done: false, reason: `refused or no answer (phase live, bootCount ${now.bootCount} after ${Math.round(t.acceptMs / 1000)}s)` };
            }
        }
        return { done: false, reason: `timed out after ${Math.round(timeoutMs / 1000)}s` };
    },

    /** Seconds before the stop at which the world is saved a second time, 0 = not (modules/secondSave). */
    secondSaveSeconds: function (server, ac = this.getAlertConfig()) {
        if (this.warmPlans.get(server.serverId)) return 0; // it has its own late saves (warmPreSave)
        const version = server.serverVersion || server.minecraftVersion || server.version;
        const seconds = secondSave.seconds(server.serverId, version, ac);
        return seconds < (ac.preStopSaveWaitSeconds || 0) ? seconds : 0;
    },

    /**
     * Starts the second save and returns its entry in secondSaves; `sent` turns true when the panel
     * has taken the command. Nobody awaits the save: the countdown keeps its pace, and a save that
     * does not answer cannot hold the stop. The flush wait goes on counting from the first save.
     * @param {string[]} [before] Commands that must reach the server before the save-all.
     */
    startSecondSave: function (server, seconds, before = []) {
        const entry = { startedAt: Date.now(), seconds, sent: false };
        this.secondSaves.set(server.serverId, entry);
        sessionLogger.info('RebootScheduler', `[${server.name}] Second save-all before the stop`);
        this.sendAlertCommands(server, before, 0, this.getAlertConfig().dryRun)
            .then(() => this.preStopSave(server, seconds * 1000))
            .catch(error => sessionLogger.warn('RebootScheduler', `[${server.name}] second save failed: ${error.message}`))
            .then(() => { entry.sent = true; });
        return entry;
    },

    /**
     * The pre-stop save of every reboot path, before any stop, kill or warm reboot.
     * @returns {Promise<number>} The lead of the second save in seconds, 0 when there was none.
     */
    awaitPreStopSave: async function (server, ac = this.getAlertConfig()) {
        // Hard guarantee for EVERY reboot path (daily batch, scheduled, vote): flush the world and
        // give it time to finish BEFORE any stop/kill. save-all is async on the backend, so the
        // wait — not the command — is what lets a slow modded save (PRI-class worlds) reach disk.
        // A server with a management entry confirms its save over the protocol and skips the wait.
        // The countdown starts the save saveWait before its end, so only the rest of the wait is
        // left here. With no countdown save (a window of 0), the save and the full wait run now.
        const saveWaitMs = (ac.preStopSaveWaitSeconds || 0) * 1000;
        if (saveWaitMs > 0) {
            const pending = this.preStopSaves.get(server.serverId);
            this.preStopSaves.delete(server.serverId);
            const savedAt = await (pending || this.preStopSave(server, saveWaitMs));
            if (savedAt !== null) {
                const waitMs = pending ? Math.max(0, saveWaitMs - (Date.now() - savedAt)) : saveWaitMs;
                if (waitMs > 0) {
                    sessionLogger.info('RebootScheduler',
                        `[${server.name}] save-all issued; waiting ${Math.ceil(waitMs / 1000)}s for world flush before stop`);
                } else {
                    sessionLogger.info('RebootScheduler',
                        `[${server.name}] save-all ran ${Math.round((Date.now() - savedAt) / 1000)}s ago in the countdown; flush wait done`);
                }
                // No countdown, or one shorter than the flush wait: the second save runs in this wait
                const seconds = this.secondSaves.has(server.serverId) ? 0 : this.secondSaveSeconds(server, ac);
                const lastMs = Math.min(waitMs, seconds * 1000);
                if (waitMs > lastMs) await functions.sleep(waitMs - lastMs);
                if (seconds > 0) this.startSecondSave(server, seconds);
                if (lastMs > 0) await functions.sleep(lastMs);
            }
        }

        const second = this.secondSaves.get(server.serverId);
        this.secondSaves.delete(server.serverId);
        if (!second) return 0;
        const gapMs = Math.min(second.seconds, secondSave.MIN_GAP_SECONDS) * 1000 - (Date.now() - second.startedAt);
        if (gapMs > 0) await functions.sleep(gapMs);
        return second.seconds;
    },

    /**
     * Panel stop until Wings says offline: the graceful stop, then a kill once the JVM is idle.
     * Returns true; throws when three stop attempts did not bring the server offline.
     */
    stopViaPanel: async function (server, ac = this.getAlertConfig()) {
        const stopGraceMs = (ac.stopGraceSeconds != null ? ac.stopGraceSeconds : 120) * 1000;
        const maxStopAttempts = 3;

        for (let attempt = 1; attempt <= maxStopAttempts; attempt++) {
            try {
                // Send stop command
                await pterodactyl.sendPowerAction(server.serverId, 'stop');

                // Wait for the graceful stop (which does its own world save) to bring it offline.
                const stopped = await this.waitForServerState(server, 'offline', stopGraceMs);

                if (stopped) {
                    sessionLogger.info('RebootScheduler',
                        `[${server.name}] Server stopped cleanly`);
                    return true;
                }

                // Still up after the grace window. A kill is SIGKILL — issuing it now could truncate
                // an in-flight region write. forceKillWhenIdle waits until the JVM is idle (save done
                // or hung) before killing, and returns early if the server stops on its own meanwhile.
                sessionLogger.warn('RebootScheduler',
                    `[${server.name}] Not offline after ${stopGraceMs / 1000}s — force-kill once idle`);

                if (await this.forceKillWhenIdle(server, ac)) {
                    return true; // stopped on its own during the kill-wait
                }

                // A kill was issued — confirm it actually brought the server offline before declaring
                // success (don't loop back and `stop` an already-dead server, which would error out).
                if (await this.waitForServerState(server, 'offline', 30000)) {
                    sessionLogger.info('RebootScheduler', `[${server.name}] Server killed and confirmed offline`);
                    return true;
                }

                await functions.sleep(5000);

            } catch (error) {
                sessionLogger.error('RebootScheduler',
                    `[${server.name}] Stop attempt ${attempt} failed: ${error.message}`);
            }
        }

        throw new Error('Failed to stop server after multiple attempts');
    },

    /**
     * The pre-stop save. Resolves to null when the world saved over the management protocol (on
     * disk, no flush wait). Else sends save-all and resolves to its send time, which the flush wait
     * counts from. Never rejects.
     */
    preStopSave: async function (server, timeoutMs) {
        if (await this.saveViaManagement(server, timeoutMs)) return null;
        try {
            await pterodactyl.sendCommand(server.serverId, 'save-all');
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `[${server.name}] pre-stop save-all failed: ${error.message}`);
        }
        return Date.now();
    },

    /**
     * Pre-stop save over the server management protocol, for a server with a `management` entry
     * in config.json. The reply comes once the save is on disk, so no flush wait is needed.
     * Returns false when the server has no entry, and on any error or a save slower than
     * timeoutMs (today's wait budget). The caller then runs save-all and the wait.
     */
    saveViaManagement: async function (server, timeoutMs) {
        try {
            const entry = managementClient.entryFor(server.serverId);
            if (!entry) return false;
            await managementClient.saveWorld(entry, timeoutMs);
        } catch (error) {
            if (!this.managementFallbackLogged.has(server.serverId)) {
                this.managementFallbackLogged.add(server.serverId);
                sessionLogger.warn('RebootScheduler',
                    `[${server.name}] management save failed (${error.message}); using save-all and the flush wait. Not logged again this run.`);
            }
            return false;
        }
        sessionLogger.info('RebootScheduler', `[${server.name}] world saved over the management protocol; no flush wait`);
        return true;
    },

    /**
     * Force-kill a server that ignored `stop`, but ONLY once it is safe to do so. A Pterodactyl
     * `kill` is a SIGKILL: if it lands while the JVM is mid-write (saving region/level data) it can
     * corrupt the world. So poll the server and only kill when:
     *   - CPU has dropped below `killIdleCpuPercent` (save finished, or the process is wedged idle), or
     *   - the `killIdleMaxWaitSeconds` hard cap elapses (server hung at high CPU — kill as last resort).
     * Returns true if the server reached 'offline' on its own first (no kill was needed).
     *
     * NOTE: pterodactyl.getStatus() returns current_state:'unknown' + cpu_absolute:0 on an API error.
     * We must NOT read that as "idle" and kill — an API blip during a save would then corrupt the
     * world. Only a CONFIRMED known state with a real low CPU triggers the idle kill.
     *
     * A supervisor server whose fresh state.json shows a boot, takeover or stopping phase is not
     * killed: CPU says nothing about a save in one of two JVMs, and a refused restore can turn
     * into a cold boot during this wait. The supervisor's own timeouts end a hang. The hold lasts
     * up to supervisorTiming.killHoldMaxSeconds; a stale file ends it at once.
     */
    forceKillWhenIdle: async function (server, ac = this.getAlertConfig()) {
        const idleCpu = ac.killIdleCpuPercent != null ? ac.killIdleCpuPercent : 20;
        const maxWaitMs = (ac.killIdleMaxWaitSeconds != null ? ac.killIdleMaxWaitSeconds : 120) * 1000;
        const holdMaxMs = this.supervisorTiming.killHoldMaxSeconds * 1000;
        const pollMs = 5000;
        const start = Date.now();
        let held = null;

        while (Date.now() - start < maxWaitMs || (held && Date.now() - start < holdMaxMs)) {
            const status = await pterodactyl.getStatus(server.serverId); // returns a safe default on error
            const state = status && status.attributes && status.attributes.current_state;
            const cpu = status && status.attributes && status.attributes.resources
                ? status.attributes.resources.cpu_absolute : null;

            if (state === 'offline') {
                sessionLogger.info('RebootScheduler', `[${server.name}] Stopped on its own — no kill needed`);
                return true;
            }

            held = await this.supervisorHoldsKill(server);
            if (held) {
                sessionLogger.info('RebootScheduler',
                    `[${server.name}] Supervisor phase ${held}: no kill while it boots, takes over or stops`);
                await functions.sleep(pollMs);
                continue;
            }

            // 'unknown' == getStatus swallowed an API error (cpu is a meaningless 0); keep waiting.
            if (state && state !== 'unknown' && typeof cpu === 'number' && cpu < idleCpu) {
                sessionLogger.warn('RebootScheduler',
                    `[${server.name}] Idle (CPU ${cpu.toFixed(1)}%) — sending kill`);
                await pterodactyl.sendPowerAction(server.serverId, 'kill')
                    .catch(e => sessionLogger.error('RebootScheduler', `[${server.name}] kill failed: ${e.message}`));
                return false;
            }

            sessionLogger.info('RebootScheduler',
                `[${server.name}] Still working (state=${state || '?'}, CPU ${typeof cpu === 'number' ? cpu.toFixed(1) + '%' : '?'}) — waiting before kill`);
            await functions.sleep(pollMs);
        }

        // Hard cap reached: server is wedged at high CPU (or status unreadable). Kill as last resort.
        sessionLogger.warn('RebootScheduler', held
            ? `[${server.name}] Supervisor still in phase ${held} after ${holdMaxMs / 1000}s — force-killing`
            : `[${server.name}] Kill grace (${maxWaitMs / 1000}s) exhausted — force-killing`);
        await pterodactyl.sendPowerAction(server.serverId, 'kill')
            .catch(e => sessionLogger.error('RebootScheduler', `[${server.name}] kill failed: ${e.message}`));
        return false;
    },

    /**
     * The phase of a supervisor that is booting, taking over or stopping a server JVM (fresh
     * state.json), or null: no supervisor info, or a phase a kill cannot cut short.
     */
    supervisorHoldsKill: async function (server) {
        const sup = await supervisorState.current(server.serverId);
        return supervisorState.holdsKill(sup) ? sup.phase : null;
    },

    /**
     * Start server with enhanced monitoring.
     * Each start send is watched (watchStartSend). A dropped send or a failed boot gets a new
     * send, up to startRetry.maxSends. When the sends run out, the attempt fails at once and
     * does not wait out the boot budget. A boot that stays starting keeps the full budget.
     */
    startServerWithMonitoring: async function (server) {
        const cfg = this.startRetry;

        // Wings releases its stop lock a moment after the panel reports offline. A start sent
        // inside that gap is dropped ("cannot acquire lock"), so let the lock go first.
        await functions.sleep(cfg.lockSettleMs);

        let outcome = null;
        for (let send = 1; send <= cfg.maxSends; send++) {
            if (send > 1) {
                const reason = outcome === 'failed'
                    ? `boot failed: went starting, then offline for ${cfg.failedBootWaitMs / 1000}s`
                    : `still offline ${cfg.droppedAfterMs / 1000}s after the start, no starting state seen (start dropped)`;
                sessionLogger.warn('RebootScheduler',
                    `[${server.name}] ${reason}. Resending start (${send}/${cfg.maxSends})`);
            }
            await pterodactyl.sendPowerAction(server.serverId, 'start');
            sessionLogger.info('RebootScheduler', `[${server.name}] Start command sent (${send}/${cfg.maxSends})`);

            outcome = await this.watchStartSend(server, cfg);
            if (outcome === 'running' || outcome === 'timeout') break;
        }

        if (outcome === 'timeout') {
            throw new Error('Server failed to start within timeout period');
        }
        if (outcome !== 'running') {
            throw new Error(`Server did not start after ${cfg.maxSends} start sends (last: ${outcome === 'failed' ? 'boot failed' : 'start dropped'})`);
        }

        sessionLogger.info('RebootScheduler', `[${server.name}] Server is running`);
        
        // Additional health check delay
        await functions.sleep(30000); // 30 seconds for server to stabilize
        
        return true;
    },

    /**
     * Watches one start send by polling the state every cfg.pollMs.
     * Returns 'running'; 'dropped' when the server is still offline cfg.droppedAfterMs after the
     * send and no other state was seen; 'failed' when the boot went starting (or stopping), then
     * stayed offline for cfg.failedBootWaitMs; 'timeout' when cfg.bootTimeoutMs runs out.
     * Wings keeps the state offline during its pre-boot steps. A resend in that time hits the
     * lock of the first start and does nothing.
     */
    watchStartSend: async function (server, cfg = this.startRetry) {
        const sentAt = Date.now();
        let booting = false;
        let offlineSince = null;

        while (Date.now() - sentAt < cfg.bootTimeoutMs) {
            await functions.sleep(cfg.pollMs);
            const state = await this.readServerState(server);

            if (state === 'running') return 'running';
            if (state === 'offline') {
                if (!booting) {
                    if (Date.now() - sentAt >= cfg.droppedAfterMs) return 'dropped';
                } else {
                    // A later starting state clears this, so a boot that picks up again is not resent.
                    if (offlineSince === null) offlineSince = Date.now();
                    if (Date.now() - offlineSince >= cfg.failedBootWaitMs) return 'failed';
                }
            } else if (state !== 'unknown') {
                booting = true;
                offlineSince = null;
            }
        }
        return 'timeout';
    },

    /**
     * Current power state from one status read. 'unknown' when the read fails
     * (getStatus also returns 'unknown' on an API error).
     */
    readServerState: async function (server) {
        try {
            const status = await pterodactyl.getStatus(server.serverId);
            return (status && status.attributes && status.attributes.current_state) || 'unknown';
        } catch (error) {
            sessionLogger.warn('RebootScheduler', `[${server.name}] Status check error: ${error.message}`);
            return 'unknown';
        }
    },

    /**
     * Polls the power state every statePollMs until it is targetState. Returns false when the
     * timeout runs out first. A failed read ('unknown') does not count as the target.
     */
    waitForServerState: async function (server, targetState, timeout) {
        const startTime = Date.now();

        while (Date.now() - startTime < timeout) {
            if (await this.readServerState(server) === targetState) {
                sessionLogger.info('RebootScheduler',
                    `[${server.name}] Reached target state: ${targetState}`);
                return true;
            }
            await functions.sleep(this.statePollMs);
        }

        sessionLogger.error('RebootScheduler', 
            `[${server.name}] TIMEOUT waiting for state: ${targetState} after ${timeout/1000}s`);
        return false;
    },

    /**
     * Execute the reboot warning sequence
     * @param {object} server Server object
     */
    executeRebootWarnings: async function (server) {
        // Keep original 15-minute warning sequence for proper player notification
        const warnings = [
            { command: 'say SCHEDULED REBOOT INCOMING NEXT 15 MINUTES. This process is automated. If problems appear, please ping alp in discord', delay: 300000 },
            { command: 'say SCHEDULED REBOOT INCOMING NEXT 10 MINUTES. This process is automated. If problems appear, please ping alp in discord', delay: 300000 },
            { command: 'say SCHEDULED REBOOT INCOMING NEXT 5 MINUTES. This process is automated. If problems appear, please ping alp in discord', delay: 120000 },
            { command: 'say SCHEDULED REBOOT INCOMING NEXT 3 MINUTES. This process is automated. If problems appear, please ping alp in discord', delay: 120000 },
            { command: 'say SCHEDULED REBOOT INCOMING NEXT ONE MINUTE. This process is automated. If problems appear, please ping alp in discord', delay: 45000 },
            { command: 'say SCHEDULED REBOOT INCOMING NEXT 15 SECONDS. FINAL SAY', delay: 15000 },
            { command: 'save-all', delay: 45000 },
            { command: 'stop', delay: 60000 }
        ];
        
        for (let i = 0; i < warnings.length; i++) {
            try {
                // Add timeout protection for each command
                const commandTimeout = setTimeout(() => {
                    throw new Error(`Command timeout: ${warnings[i].command}`);
                }, 15000); // 15 second timeout per command
                
                try {
                    await pterodactyl.sendCommand(server.serverId, warnings[i].command);
                    clearTimeout(commandTimeout);
                } catch (cmdError) {
                    clearTimeout(commandTimeout);
                    throw cmdError;
                }
                
                // Update stage tracking
                const rebootInfo = this.state.activeReboots.get(server.serverId);
                if (rebootInfo) {
                    rebootInfo.warningStep = i + 1;
                }
                
                // Wait for the specified delay (except for the last command)
                if (i < warnings.length - 1) {
                    await functions.sleep(warnings[i].delay);
                }
            } catch (error) {
                sessionLogger.error('RebootScheduler', `Error sending command to ${server.name}:`, error.message);
                // Continue with other commands even if one fails
            }
        }
        
        // After stop command, wait for clean shutdown
        await functions.sleep(60000); // Wait 1 minute after stop for clean shutdown
    },

    /**
     * Start server and monitor startup
     * @param {object} server Server object
     */
    startServerAndMonitor: async function (server) {
        try {
            // Start the server with timeout protection
            const startTimeout = setTimeout(() => {
                throw new Error(`Start command timeout after 30 seconds`);
            }, 30000);
            
            try {
                await pterodactyl.sendPowerAction(server.serverId, 'start');
                clearTimeout(startTimeout);
            } catch (startError) {
                clearTimeout(startTimeout);
                throw startError;
            }
            
            // Update stage
            const rebootInfo = this.state.activeReboots.get(server.serverId);
            if (rebootInfo) {
                rebootInfo.stage = 'starting';
                rebootInfo.startupStartTime = Date.now();
            }
            
            // Monitor startup with timeout and return success status
            const success = await this.monitorServerStartup(server);
            
            if (!success) {
                throw new Error('Server startup monitoring failed');
            }
            
            // SUCCESS - let executeFullServerReboot handle completion
            return true;
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', `Error starting server ${server.name}:`, error.message);
            throw error; // Re-throw to let executeFullServerReboot handle it
        }
    },

    /**
     * Monitor server startup with simple REST API (original working approach)
     * @param {object} server Server object
     * @returns {boolean} Success status
     */
    monitorServerStartup: async function (server) {
        const timeout = 20 * 60 * 1000; // 20 minutes
        const startTime = Date.now();
        
        sessionLogger.info('RebootScheduler', `[${server.name}] Monitoring startup...`);
        
        while (Date.now() - startTime < timeout) {
            try {
                const status = await pterodactyl.getStatus(server.serverId);
                
                if (status.attributes.current_state === 'running') {
                    // Server is running, consider it successful
                    sessionLogger.info('RebootScheduler', `[${server.name}] Server startup confirmed`);
                    return true;
                }
                
                // Wait 30 seconds before next check (original working interval)
                await functions.sleep(30000);
                
            } catch (error) {
                sessionLogger.error('RebootScheduler', `Error checking status for ${server.name}:`, error.message);
                await functions.sleep(30000);
            }
        }
        
        sessionLogger.error('RebootScheduler', `[${server.name}] Startup monitoring TIMEOUT after 20 minutes`);
        return false; // Timeout reached
    },

    /**
     * Complete server reboot (success)
     * @param {object} server Server object
     * @param {boolean} success Success status
     */
    completeServerReboot: async function (server, success) {
        const rebootInfo = this.state.activeReboots.get(server.serverId);
        
        // Ensure todayStats and retryAttempts exist
        if (!this.state.todayStats) {
            this.state.todayStats = { successfulReboots: 0, failedReboots: 0, retryAttempts: {} };
        }
        if (!this.state.todayStats.retryAttempts) {
            this.state.todayStats.retryAttempts = {};
        }
        
        if (success) {
            sessionLogger.info('RebootScheduler', `Successfully rebooted ${server.name}`);
            this.state.todayStats.successfulReboots++;
        } else {
            sessionLogger.warn('RebootScheduler', `Failed to reboot ${server.name}`);
            this.state.todayStats.failedReboots++;
        }
        
        // Track retry attempts safely
        if (rebootInfo && rebootInfo.attempts) {
            try {
                this.state.todayStats.retryAttempts[server.serverId] = rebootInfo.attempts;
            } catch (error) {
                sessionLogger.error('RebootScheduler', `Error tracking retry attempts for ${server.name}:`, error.message);
            }
        }
        
        // Remove from active reboots
        this.state.activeReboots.delete(server.serverId);
    },

    /**
     * Handle reboot failure with retry logic and circuit breaker protection
     * @param {object} server Server object
     */
    handleRebootFailure: async function (server) {
        const rebootInfo = this.state.activeReboots.get(server.serverId);
        
        if (!rebootInfo) return;
        
        rebootInfo.attempts++;
        
        // Circuit breaker: prevent infinite recursion
        const maxRetries = this.runtimeConfig?.rebootRetryLimit || 3;
        const timeSinceStart = Date.now() - rebootInfo.startTime;
        const maxRebootTime = 45 * 60 * 1000; // 45 minutes absolute maximum
        
        // Check circuit breaker conditions
        if (rebootInfo.attempts >= maxRetries) {
            sessionLogger.warn('RebootScheduler', `Circuit breaker: Max retries (${maxRetries}) reached for ${server.name}`);
            await this.alertStaffServerFailure(server);
            await this.completeServerReboot(server, false);
            return;
        }
        
        if (timeSinceStart > maxRebootTime) {
            sessionLogger.warn('RebootScheduler', `Circuit breaker: Max reboot time (45min) exceeded for ${server.name}`);
            await this.alertStaffServerFailure(server);
            await this.completeServerReboot(server, false);
            return;
        }
        
        if (rebootInfo.attempts < maxRetries) {
            sessionLogger.info('RebootScheduler', `Retrying reboot for ${server.name} (attempt ${rebootInfo.attempts + 1})`);
            
            try {
                // Kill the server first with timeout protection
                const killTimeout = setTimeout(() => {
                    throw new Error(`Kill command timeout after 30 seconds`);
                }, 30000);
                
                try {
                    await pterodactyl.sendPowerAction(server.serverId, 'kill');
                    clearTimeout(killTimeout);
                } catch (killError) {
                    clearTimeout(killTimeout);
                    sessionLogger.error('RebootScheduler', `Kill command failed for ${server.name}:`, killError.message);
                    // Continue anyway - server might already be down
                }
                
                await functions.sleep(10000); // Wait 10 seconds
                
                // Try starting again
                await this.startServerAndMonitor(server);
            } catch (error) {
                sessionLogger.error('RebootScheduler', `Error during retry for ${server.name}:`, error.message);
                // Prevent infinite recursion - circuit breaker will handle it
                await this.handleRebootFailure(server);
            }
        }
    },

    /**
     * Alert staff about server failure
     * @param {object} server Server object
     */
    alertStaffServerFailure: async function (server) {
        try {
            const { getClient } = require('../discord/bot');
            const client = await getClient();
            const channel = await client.channels.fetch('1358558826118381678');
            
            const embed = new EmbedBuilder()
                .setColor(0xff0000)
                .setTitle('Server Reboot Failure')
                .setDescription(`Server **${server.name}** (ID: ${server.serverId}, Tag: ${server.tag}) failed to reboot after 3 attempts.`)
                .addFields(
                    { name: 'Server ID', value: server.serverId, inline: true },
                    { name: 'Server Tag', value: server.tag.toUpperCase(), inline: true },
                    { name: 'Action Required', value: 'Manual intervention needed', inline: false }
                )
                .setTimestamp();
            
            await channel.send({ embeds: [embed] });
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error alerting staff:', error.message);
        }
    },

    /**
     * Complete the entire reboot sequence
     */
    completeRebootSequence: async function () {
        sessionLogger.info('RebootScheduler', 'Reboot sequence completed');
        
        this.state.isRebootInProgress = false;
        this.state.todayStats.rebootCompleted = true;
        this.state.todayStats.rebootEndTime = new Date().toISOString();
        
        const totalTime = Date.now() - this.state.rebootStartTime;
        this.state.todayStats.totalDuration = totalTime;
        
        // Save final stats with error handling
        try {
            await mongo.updateRebootHistory(timeManager.getTodayDateString(), this.state.todayStats);
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error saving final reboot stats:', error.message);
            // Log but continue - stats are important but not critical for completion
        }
        
        // Send completion notification with error handling
        try {
            await this.sendRebootNotification('complete', {
                successCount: this.state.todayStats.successfulReboots,
                failureCount: this.state.todayStats.failedReboots,
                totalTime: timeManager.formatDuration(totalTime),
                retryAttempts: this.state.todayStats.retryAttempts
            });
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error sending completion notification:', error.message);
            // Log but don't fail - notification is nice-to-have
        }
    },

    /**
     * Recover from interrupted reboot process on scheduler restart
     */
    recoverFromInterruptedReboot: async function () {
        try {
            const today = timeManager.getTodayDateString();
            const todayStats = await mongo.getRebootHistory(today);
            
            if (todayStats && todayStats.rebootTriggered && !todayStats.rebootCompleted) {
                sessionLogger.info('RebootScheduler', '🔄 Detected interrupted reboot process - performing recovery...');
                
                // Clear any stuck state
                this.state.isRebootInProgress = false;
                this.state.rebootQueue = [];
                this.state.activeReboots.clear();
                
                // Mark as completed with partial success
                todayStats.rebootCompleted = true;
                todayStats.rebootEndTime = new Date().toISOString();
                todayStats.notes = 'Recovered from interrupted process on scheduler restart';
                
                // ALSO arm the in-memory guard: initializeTodayStats() loads a SEPARATE copy into
                // this.state.todayStats, so without this a restart mid-run re-fires the whole daily
                // batch (observed 2026-08-03: 29 servers at 09:03, crash 09:58, re-trigger of 6
                // servers at 10:04 after "State recovery completed"). Before the save so a failed
                // mongo write still can't re-fire within this process.
                this.state.todayStats = todayStats;
                
                // Save recovery state
                await mongo.updateRebootHistory(today, todayStats);
                
                sessionLogger.info('RebootScheduler', '✅ State recovery completed - scheduler ready for new operations');
            }
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error during state recovery:', error.message);
            // Continue anyway - don't let recovery failures block the scheduler
        }
    },

    /**
     * Emergency cleanup with validation
     */
    emergencyCleanup: async function () {
        sessionLogger.warn('RebootScheduler', '🚨 Performing emergency cleanup...');
        
        try {
            // Save current stats before cleanup
            if (this.state.todayStats.rebootTriggered && !this.state.todayStats.rebootCompleted) {
                this.state.todayStats.notes = 'Emergency cleanup performed';
                this.state.todayStats.emergencyCleanupTime = new Date().toISOString();
                
                const today = timeManager.getTodayDateString();
                await mongo.updateRebootHistory(today, this.state.todayStats);
            }
            
            // Clear all state
            this.state.isRebootInProgress = false;
            this.state.rebootQueue = [];
            this.state.activeReboots.clear();
            this.state.failedServers.clear();
            this.state.completedServers.clear();
            this.state.apiCallCount = 0;
            
            
            // Reset today stats
            this.state.todayStats = {
                lowestPlayerCount: null,
                lowestPlayerTime: null,
                rebootTriggered: false,
                rebootCompleted: false,
                retryAttempts: {}
            };
            
            sessionLogger.info('RebootScheduler', '✅ Emergency cleanup completed');
            return true;
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', 
                'Emergency cleanup failed:', error.message);
            
            // Last resort - force clear everything
            this.state = {
                isRebootInProgress: false,
                rebootStartTime: null,
                rebootQueue: [],
                activeReboots: new Map(),
                failedServers: new Set(),
                completedServers: new Set(),
                apiCallCount: 0,
                lastApiCall: 0,
                todayStats: {
                    lowestPlayerCount: null,
                    lowestPlayerTime: null,
                    rebootTriggered: false,
                    rebootCompleted: false,
                    retryAttempts: {}
                }
            };
            
            return false;
        }
    },

    /**
     * Abort current reboot sequence safely
     */
    abortRebootSequence: async function (reason = 'Manual abort') {
        if (!this.state.isRebootInProgress) {
            sessionLogger.info('RebootScheduler', 'No reboot in progress to abort');
            return false;
        }
        
        sessionLogger.warn('RebootScheduler', `🛑 Aborting reboot sequence: ${reason}`);
        
        try {
            // Mark current process as completed
            this.state.isRebootInProgress = false;
            this.state.todayStats.rebootCompleted = true;
            this.state.todayStats.rebootEndTime = new Date().toISOString();
            this.state.todayStats.notes = `Aborted: ${reason}`;
            
            // Save abort state
            const today = timeManager.getTodayDateString();
            await mongo.updateRebootHistory(today, this.state.todayStats);
            
            // Clear queues and active reboots
            this.state.rebootQueue = [];
            this.state.activeReboots.clear();
            
            sessionLogger.info('RebootScheduler', '✅ Reboot sequence aborted successfully');
            return true;
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error aborting reboot sequence:', error.message);
            return false;
        }
    },

    /**
     * Send reboot notification to staff channel
     * @param {string} type Notification type ('start', 'complete', 'failure')
     * @param {object} data Notification data
     */
    sendRebootNotification: async function (type, data) {
        try {
            const { getClient } = require('../discord/bot');
            const client = await getClient();
            const channel = await client.channels.fetch('1358558826118381678');
            
            let embed;
            
            if (type === 'start') {
                embed = new EmbedBuilder()
                    .setColor(0xffa500)
                    .setTitle('Automated Reboot Sequence Started')
                    .setDescription(`Starting reboot of ${data.serverCount} servers`)
                    .addFields(
                        { name: 'Trigger Reason', value: data.reason, inline: false },
                        { name: 'Player Count', value: data.playerCount.toString(), inline: true },
                        { name: 'Server Count', value: data.serverCount.toString(), inline: true },
                        { name: 'Started At', value: timeManager.getCurrentTimeGMT3().toISOString(), inline: true }
                    )
                    .setTimestamp();
                    
            } else if (type === 'complete') {
                const retryDetails = Object.keys(data.retryAttempts).length > 0
                    ? Object.entries(data.retryAttempts).map(([id, attempts]) => `${id}: ${attempts} attempts`).join('\n')
                    : 'None';
                
                embed = new EmbedBuilder()
                    .setColor(data.failureCount > 0 ? 0xffa500 : 0x00ff00)
                    .setTitle('Automated Reboot Sequence Completed')
                    .addFields(
                        { name: 'Successful Reboots', value: data.successCount.toString(), inline: true },
                        { name: 'Failed Reboots', value: data.failureCount.toString(), inline: true },
                        { name: 'Total Duration', value: data.totalTime, inline: true },
                        { name: 'Retry Details', value: retryDetails, inline: false }
                    )
                    .setTimestamp();
                
                // Update any pending reboot requests
                try {
                    const mongo = require('../modules/mongo');
                    const webhook = require('../discord/webhook');
                    
                    // Get recent reboot requests that are not completed
                    const rebootRequests = await mongo.getRecentRebootRequests();
                    
                    // Update each request and send notification to the original channel
                    for (const request of rebootRequests) {
                        // Update the request status
                        await mongo.updateRebootRequest(
                            request.userId,
                            true,
                            `Completed with ${data.successCount} successful and ${data.failureCount} failed reboots`
                        );
                        
                        // Send notification to the original channel
                        try {
                            await webhook.sendWebhook(request.channelId, {
                                embeds: [
                                    new EmbedBuilder()
                                        .setColor(data.failureCount > 0 ? 0xffa500 : 0x00ff00)
                                        .setTitle('✅ Reboot Sequence Completed')
                                        .setDescription(`The reboot sequence you requested has completed.`)
                                        .addFields(
                                            { name: 'Successful Reboots', value: data.successCount.toString(), inline: true },
                                            { name: 'Failed Reboots', value: data.failureCount.toString(), inline: true },
                                            { name: 'Total Duration', value: data.totalTime, inline: true }
                                        )
                                        .setFooter({ text: `Requested by ${request.username}` })
                                        .setTimestamp()
                                ]
                            });
                        } catch (webhookError) {
                            sessionLogger.error('RebootScheduler', `Failed to send completion webhook to channel ${request.channelId}:`, webhookError.message);
                        }
                    }
                } catch (dbError) {
                    sessionLogger.error('RebootScheduler', 'Error updating reboot requests:', dbError.message);
                }
            }
            
            if (embed) {
                await channel.send({ embeds: [embed] });
            }
            
        } catch (error) {
            sessionLogger.error('RebootScheduler', 'Error sending reboot notification:', error.message);
        }
    }
};