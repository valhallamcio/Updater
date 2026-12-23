/*
 * File: pterodactyl.js
 * Project: valhalla-updater
 * File Created: Saturday, 11th May 2024 8:15:21 pm
 * Author: flaasz
 * -----
 * Last Modified: Wednesday, 3rd July 2024 10:37:31 pm
 * Modified By: flaasz
 * -----
 * Copyright 2024 flaasz
 */

const axios = require('axios');
const progress = require('progress');
const sessionLogger = require('./sessionLogger');
require('dotenv').config();


const pterodactylAPIKey = process.env.PTERODACTYL_APIKEY;
const {
    pterodactylHostName
} = require("../config/config.json").pterodactyl;

const header = {
    "Accept": "application/json",
    "Content-Type": "application/json",
    "Authorization": `Bearer ${pterodactylAPIKey}`,
};

// API call tracking for debugging rate limits
const apiCallTracker = {
    calls: [],
    callerStats: {},

    track(endpoint, caller) {
        const now = Date.now();
        this.calls.push({ endpoint, caller, timestamp: now });

        // Track per-caller stats
        if (!this.callerStats[caller]) {
            this.callerStats[caller] = { count: 0, endpoints: {} };
        }
        this.callerStats[caller].count++;
        this.callerStats[caller].endpoints[endpoint] = (this.callerStats[caller].endpoints[endpoint] || 0) + 1;

        // Clean old entries (older than 60 seconds)
        this.calls = this.calls.filter(c => now - c.timestamp < 60000);
    },

    getStats() {
        const now = Date.now();
        const recentCalls = this.calls.filter(c => now - c.timestamp < 60000);
        const last10Seconds = this.calls.filter(c => now - c.timestamp < 10000);

        // Group by endpoint
        const byEndpoint = {};
        for (const call of recentCalls) {
            byEndpoint[call.endpoint] = (byEndpoint[call.endpoint] || 0) + 1;
        }

        // Group by caller
        const byCaller = {};
        for (const call of recentCalls) {
            byCaller[call.caller] = (byCaller[call.caller] || 0) + 1;
        }

        return {
            totalLast60s: recentCalls.length,
            totalLast10s: last10Seconds.length,
            byEndpoint,
            byCaller
        };
    },

    logStats() {
        const stats = this.getStats();
        sessionLogger.info('Pterodactyl', `API Stats: ${stats.totalLast10s}/10s, ${stats.totalLast60s}/60s`);
        sessionLogger.info('Pterodactyl', `By Caller: ${JSON.stringify(stats.byCaller)}`);
        sessionLogger.info('Pterodactyl', `By Endpoint: ${JSON.stringify(stats.byEndpoint)}`);
    }
};

// Log stats every 10 seconds. unref so this telemetry timer never keeps the process alive on its
// own (prod stays up via the schedulers/Discord/HTTP handles; lets `node --test` exit cleanly).
setInterval(() => {
    const stats = apiCallTracker.getStats();
    if (stats.totalLast60s > 0) {
        apiCallTracker.logStats();
    }
}, 10000).unref();

// Warn when approaching rate limit
setInterval(() => {
    const stats = apiCallTracker.getStats();
    if (stats.totalLast60s > 100) {
        sessionLogger.warn('Pterodactyl', `HIGH API USAGE: ${stats.totalLast60s} calls in last 60s!`);
    }
}, 5000).unref();

// Helper to extract caller from stack trace
function getCaller() {
    const stack = new Error().stack;
    const lines = stack.split('\n');
    // Find the first line that's not in pterodactyl.js
    for (let i = 2; i < lines.length; i++) {
        if (!lines[i].includes('pterodactyl.js') && !lines[i].includes('node:internal')) {
            const match = lines[i].match(/at (?:async )?(?:(\S+)\s)?\(?(.+?):(\d+):\d+\)?/);
            if (match) {
                const fnName = match[1] || 'anonymous';
                const file = match[2].split('/').pop();
                return `${file}:${fnName}`;
            }
        }
    }
    return 'unknown';
}

module.exports = {
    /**
     * Safe API request wrapper with response validation
     */
    safeApiRequest: async function(method, url, data = null, options = {}) {
        const maxRetries = 3;
        const retryDelay = 2000;

        // Track API call
        const endpoint = url.replace(pterodactylHostName, '').split('?')[0];
        const caller = getCaller();
        apiCallTracker.track(endpoint, caller);

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const config = {
                    method: method,
                    url: url,
                    headers: header,
                    timeout: 30000, // 30 second timeout
                    validateStatus: (status) => status < 500, // Don't throw on 4xx errors
                    ...options
                };
                
                if (data) {
                    config.data = data;
                }
                
                const response = await axios(config);
                
                // Check for error responses
                if (response.status >= 400) {
                    throw new Error(`API returned ${response.status}: ${response.statusText}`);
                }
                
                // Validate response structure (allow empty data for some endpoints)
                if (response.data === undefined) {
                    throw new Error('API returned undefined response');
                }
                
                return response;
                
            } catch (error) {
                sessionLogger.error('Pterodactyl', 
                    `API request failed (attempt ${attempt}/${maxRetries}): ${error.message}`);
                
                if (attempt < maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, retryDelay * attempt));
                } else {
                    // Enhanced error with more context
                    const enhancedError = new Error(
                        `Pterodactyl API error after ${maxRetries} attempts: ${error.message}`
                    );
                    enhancedError.originalError = error;
                    enhancedError.url = url;
                    enhancedError.method = method;
                    throw enhancedError;
                }
            }
        }
    },

    /**
     * Gets the status of a server with enhanced error handling.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns Object containing the status of the server.
     */
    getStatus: async function (serverID) {
        try {
            const response = await this.safeApiRequest(
                'GET',
                `${pterodactylHostName}api/client/servers/${serverID}/resources`
            );
            
            // Validate response structure
            if (!response.data || !response.data.attributes) {
                throw new Error('Invalid status response structure');
            }
            
            return response.data;
            
        } catch (error) {
            sessionLogger.error('Pterodactyl', 
                `Failed to get status for server ${serverID}:`, error.message);
            
            // Return a safe default instead of undefined
            return {
                attributes: {
                    current_state: 'unknown',
                    resources: {
                        memory_bytes: 0,
                        cpu_absolute: 0,
                        disk_bytes: 0,
                        network_rx_bytes: 0,
                        network_tx_bytes: 0,
                        uptime: 0
                    }
                }
            };
        }
    },

    /**
     * Gets the disk limit and the used disk space of a server.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns {{limitBytes: number, usedBytes: number}} A limitBytes of 0 means no limit.
     * @throws If the panel gives no numbers.
     */
    getDiskSpace: async function (serverID) {
        const details = await this.safeApiRequest('GET', `${pterodactylHostName}api/client/servers/${serverID}`);
        const resources = await this.safeApiRequest('GET', `${pterodactylHostName}api/client/servers/${serverID}/resources`);
        const limitMb = Number(details.data?.attributes?.limits?.disk);
        const usedBytes = Number(resources.data?.attributes?.resources?.disk_bytes);
        if (!Number.isFinite(limitMb) || !Number.isFinite(usedBytes)) {
            throw new Error(`The panel gave no disk numbers for ${serverID}`);
        }
        return { limitBytes: limitMb * 1024 * 1024, usedBytes };
    },

    /**
     * Gets server uptime in hours
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns {number} Server uptime in hours, or 0 if server is not running
     */
    getServerUptime: async function (serverID) {
        try {
            const status = await this.getStatus(serverID);
            
            if (!status || status.attributes.current_state !== 'running') {
                return 0; // Server not running = 0 uptime
            }
            
            const resources = status.attributes.resources || {};
            
            // Pterodactyl returns uptime in milliseconds
            if (resources.uptime !== undefined) {
                const uptimeMs = resources.uptime;
                const uptimeHours = Math.floor(uptimeMs / (1000 * 3600));
                return uptimeHours;
            }
            
            // Fallback: check for seconds format (less common)
            if (resources.uptime_in_seconds !== undefined) {
                const uptimeSeconds = resources.uptime_in_seconds;
                const uptimeHours = Math.floor(uptimeSeconds / 3600);
                return uptimeHours;
            }
            
            // No uptime field found - log for debugging
            sessionLogger.warn('Pterodactyl', `Server ${serverID}: No uptime field found in API response`);
            return 0;
            
        } catch (error) {
            sessionLogger.error('Pterodactyl', `Error getting uptime for server ${serverID}`, error.message);
            return 0; // Return 0 on error to be safe
        }
    },

    /**
     * Gets the one-time download link of a file.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} path Path to the file to download on Pterodactyl.
     * @returns URL to download the file.
     */
    getDownloadLink: async function (serverID, path) {
        path = path.replace("+", "%2B");
        apiCallTracker.track('files/download', getCaller());
        try {
            let response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/download?file=${path}`, {
                headers: header
            });
            //console.log(response);
            return response.data.attributes.url;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    },

    /**
     * Lists the contents of a directory on the server.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} directory Directory to list. Defaults to the root directory.
     * @returns {Array} Entries as {name, size, is_file, ...}, or an empty array on failure.
     */
    listFiles: async function (serverID, directory = "/") {
        apiCallTracker.track('files/list', getCaller());
        try {
            let response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/list?directory=${encodeURIComponent(directory)}`, {
                headers: header
            });
            return response.data.data.map(entry => entry.attributes);
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
            return [];
        }
    },

    /**
     * Lists a directory for a caller that must tell a failure from an empty directory. One try.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} directory Directory to list.
     * @returns {Array} Entries as {name, size, is_file, is_symlink, created_at, modified_at, ...}.
     *   created_at is the inode change time (Wings sends ctime).
     * @throws On any failure. Wings answers 500 for a directory that is not there.
     */
    listFilesOnce: async function (serverID, directory) {
        apiCallTracker.track('files/list', getCaller());
        const response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/list?directory=${encodeURIComponent(directory)}`, {
            headers: header,
            timeout: 30000
        });
        if (!response.data || !Array.isArray(response.data.data)) throw new Error(`the panel gave no listing of ${directory}`);
        return response.data.data.map(entry => entry.attributes);
    },

    /**
     * Gets the one-time upload link of a file.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns URL of the upload link.
     */
    getUploadLink: async function (serverID) {
        apiCallTracker.track('files/upload', getCaller());
        try {
            let response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/upload`, {
                headers: header
            });
            //console.log(response);
            return response.data.attributes.url;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    },

    /**
     * Sends a power action to be executed on the server with validation.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} action Action to be executed on the server. Options: "start", "stop", "restart", "kill".
     * @returns 
     */
    sendPowerAction: async function (serverID, action) {
        try {
            const validActions = ['start', 'stop', 'restart', 'kill'];
            if (!validActions.includes(action)) {
                throw new Error(`Invalid power action: ${action}`);
            }
            
            const response = await this.safeApiRequest(
                'POST',
                `${pterodactylHostName}api/client/servers/${serverID}/power`,
                { signal: action }
            );
            
            return response.data || { success: true };
            
        } catch (error) {
            sessionLogger.error('Pterodactyl', 
                `Failed to send power action ${action} to server ${serverID}:`, error.message);
            throw error;
        }
    },

    /**
     * Sends a request to compress a list of files on the server.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {Array} fileList List of files to compress.
     * @param {string} listPath Path to the folder containing the files to compress. Defaults to the root directory.
     * @returns 
     */
    compressFile: async function (serverID, fileList, listPath = "/", ) {
        apiCallTracker.track('files/compress', getCaller());
        try {
            let response = await axios.post(`${pterodactylHostName}api/client/servers/${serverID}/files/compress`, {
                root: listPath,
                files: fileList,
            }, {
                headers: header
            });
            //console.log(response);
            return response.data.attributes.name;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    },

    /**
     * Sends a request to decompress a file on the server. The panel extracts synchronously,
     * so a resolved call means the archive is unpacked.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} fileName Name of the file to decompress.
     * @param {string} filePath Path to the folder containing the file to decompress. Defaults to the root directory.
     * @returns {boolean} Whether the panel accepted and performed the extraction. A success
     * response body is empty, so the caller cannot tell success from failure by its content -
     * and updateManager deletes the archive on the strength of this answer.
     */
    decompressFile: async function (serverID, fileName, filePath = "/") {
        apiCallTracker.track('files/decompress', getCaller());
        try {
            await axios.post(`${pterodactylHostName}api/client/servers/${serverID}/files/decompress`, {
                root: filePath,
                file: fileName,
            }, {
                headers: header
            });
            return true;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
            return false;
        }
    },

    /**
     * Sends a request to delete a list of files on the server.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {Array} fileList List of files to delete.
     * @param {string} listPath Path to the folder containing the files to delete. Defaults to the root directory.
     * @returns {boolean} Whether the panel accepted the deletion. Same reason as above: the
     * success body is empty, and updateManager treats a failed wipe as a reason to abort
     * before it unpacks anything on top of files that are still there.
     */
    deleteFile: async function (serverID, fileList, filePath = "/") {
        apiCallTracker.track('files/delete', getCaller());
        try {
            await axios.post(`${pterodactylHostName}api/client/servers/${serverID}/files/delete`, {
                root: filePath,
                files: fileList,
            }, {
                headers: header
            });
            return true;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
            return false;
        }
    },

    /**
     * Reads a small file with one request and no retry, for a probe that runs on every server.
     * Wings answers 404, or 500 since the 10-2026 update, for a missing file. Both give null
     * without the listing check of getFileContents, so a probe of a missing file costs one call.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} filePath Path to the file on the server.
     * @returns {Buffer|null} File contents, or null when the panel answers 404 or 500.
     * @throws On any other failure (timeout, 429, no answer).
     */
    readFileOnce: async function (serverID, filePath) {
        apiCallTracker.track('files/contents', getCaller());
        try {
            const response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/contents?file=${encodeURIComponent(filePath)}`, {
                headers: header,
                responseType: 'arraybuffer',
                timeout: 15000
            });
            return Buffer.from(response.data);
        } catch (error) {
            const status = error.response && error.response.status;
            if (status === 404 || status === 500) return null;
            throw error;
        }
    },

    /**
     * Reads the raw contents of a file on the server.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} filePath Path to the file on the server.
     * @returns {Buffer|null} File contents, or null if the file does not exist.
     */
    getFileContents: async function (serverID, filePath) {
        apiCallTracker.track('files/contents', getCaller());
        const maxRetries = 3;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                let response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/contents?file=${encodeURIComponent(filePath)}`, {
                    headers: header,
                    responseType: 'arraybuffer',
                    timeout: 30000
                });
                return Buffer.from(response.data);
            } catch (error) {
                if (error.response && error.response.status === 404) {
                    return null;
                }
                // Wings since the 10-2026 update answers 500 ("openat2 ...: file does not exist")
                // for a missing file. The parent listing tells it apart from a real failure.
                if (error.response && error.response.status === 500 && await this.fileMissing(serverID, filePath)) {
                    return null;
                }
                sessionLogger.error('Pterodactyl', `Failed to read ${filePath} on ${serverID} (attempt ${attempt}/${maxRetries}):`, error.response?.status || error.message);
                if (attempt === maxRetries) throw error;
                await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
            }
        }
    },

    /**
     * True only when the parent directory lists fine and has no entry with this name.
     * A failed listing gives false, so the caller keeps its error.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} filePath Path to the file on the server.
     * @returns {boolean}
     */
    fileMissing: async function (serverID, filePath) {
        const parts = String(filePath).replace(/^\/+/, '').split('/');
        const name = parts.pop();
        const dir = '/' + parts.join('/');
        apiCallTracker.track('files/list', getCaller());
        try {
            const response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/files/list?directory=${encodeURIComponent(dir)}`, {
                headers: header,
                timeout: 30000
            });
            return !response.data.data.some(entry => entry.attributes && entry.attributes.name === name);
        } catch (error) {
            return false;
        }
    },

    /**
     * Writes raw contents to a file on the server, creating or overwriting it.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} filePath Path to the file on the server.
     * @param {Buffer|string} content Contents to write.
     */
    writeFile: async function (serverID, filePath, content) {
        apiCallTracker.track('files/write', getCaller());
        const maxRetries = 3;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                await axios.post(`${pterodactylHostName}api/client/servers/${serverID}/files/write?file=${encodeURIComponent(filePath)}`, content, {
                    headers: {
                        ...header,
                        "Content-Type": "text/plain"
                    },
                    timeout: 30000
                });
                return;
            } catch (error) {
                sessionLogger.error('Pterodactyl', `Failed to write ${filePath} on ${serverID} (attempt ${attempt}/${maxRetries}):`, error.response?.status || error.message);
                if (attempt === maxRetries) throw error;
                await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
            }
        }
    },

    /**
     * Sends a request to rename the specified file on the server.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} path Path to the file to rename on the server.
     * @param {string} newName New name of the file.
     * @param {string} filePath Path to the file to rename. Defaults to the root directory.
     * @returns 
     */
    renameFile: async function (serverID, path, newName, filePath = "/") {
        apiCallTracker.track('files/rename', getCaller());
        try {
            let response = await axios.put(`${pterodactylHostName}api/client/servers/${serverID}/files/rename`, {
                root: filePath,
                files: path,
                name: newName
            }, {
                headers: header
            });
            //console.log(response);
            return response.data;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    },

    /**
     * Executes a command on the server with validation.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {string} command Command to be executed on the server.
     */
    sendCommand: async function (serverID, command) {
        apiCallTracker.track('command', getCaller());
        try {
            if (!command || typeof command !== 'string') {
                throw new Error('Invalid command: must be a non-empty string');
            }

            // Use axios directly for commands since they often return empty responses
            const response = await axios.post(
                `${pterodactylHostName}api/client/servers/${serverID}/command`,
                { command: command },
                { 
                    headers: header,
                    timeout: 15000, // 15 second timeout for commands
                    validateStatus: (status) => status < 500
                }
            );
            
            // Commands often return empty responses - this is normal
            if (response.status >= 200 && response.status < 300) {
                return { success: true, data: response.data };
            } else if (response.status >= 400) {
                throw new Error(`Command failed with status ${response.status}`);
            }
            
            return response.data || { success: true };
            
        } catch (error) {
            // Don't throw on 502 errors (server might be restarting)
            if (error.response && error.response.status === 502) {
                sessionLogger.debug('Pterodactyl', 
                    `502 error sending command to ${serverID} (server may be restarting)`);
                return { success: true };
            }
            
            // Handle timeout errors gracefully
            if (error.code === 'ECONNABORTED' || error.message.includes('timeout')) {
                sessionLogger.warn('Pterodactyl', 
                    `Command timeout for server ${serverID} - command may still execute`);
                return { success: true, timeout: true };
            }
            
            sessionLogger.error('Pterodactyl', 
                `Failed to send command to server ${serverID}:`, error.message);
            throw error;
        }
    },

    /**
     * Lists all subusers of a server.
     * @param {*} serverID Id of the server on Pterodactyl.
     * @returns Object containing the list of subusers.
     */
    listUsers: async function (serverID) {
        apiCallTracker.track('users/list', getCaller());
        try {
            let response = await axios.get(`${pterodactylHostName}api/client/servers/${serverID}/users`, {
                headers: header
            });
            //console.log(response);
            return response.data;
        }
        catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    }, 

    /**
     * Creates a subuser on the server.
     * @param {*} serverID Id of the server on Pterodactyl.
     * @param {*} subUserData Object containing the subuser data.
     */
    createSubUser: async function (serverID, subUserData) {
        apiCallTracker.track('users/create', getCaller());
        try {
            let response = await axios.post(`${pterodactylHostName}api/client/servers/${serverID}/users`, subUserData, {
                headers: header
            });
            //console.log(response);
            return response.data;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    },

    /**
     * Updates a subuser on the server.
     * @param {*} serverID Id of the server on Pterodactyl.
     * @param {*} subUserID Id of the subuser on Pterodactyl.
     * @param {*} subUserData Object containing the updated subuser data.
     */
    updateSubUser: async function (serverID, subUserID, subUserData) {
        apiCallTracker.track('users/update', getCaller());
        try {
            let response = await axios.post(`${pterodactylHostName}api/client/servers/${serverID}/users/${subUserID}`, subUserData, {
                headers: header
            });
            //console.log(response);
            return response.data;
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'API request failed', error.response?.data || error.message);
        }
    },

    /**
     * Begins a shutdown sequence on the server. If the server takes longer than the specified time to shut down, it will wait for it to idle and forcibly kill it.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @param {number} timeToKill Time in seconds to wait before killing the server. Default is 30 seconds.
     * @param {number} interval Interval in seconds to check the server status. Default interval is 3 seconds.
     * @param {number} preSaveWaitSeconds save-all then idle this long before stopping, so a slow modded
     *                                     world finishes flushing to disk before the stop/kill. Default 90s; 0 disables.
     * @param {object} [opts] holdKill: async () => a reason not to kill yet, or null (a standby
     *                        supervisor that boots or stops a JVM); it can hold the kill for up to
     *                        holdMaxSeconds (default 1200) of kill wait.
     *                        secondSaveSeconds: send save-all once more this long before the stop
     *                        (modules/secondSave), inside the same wait. Default 0: one save.
     *                        idleCpuPercent: after timeToKill, a CPU below this means idle and gets
     *                        the kill. Default 10. killMaxWaitSeconds: a server that is still busy
     *                        gets it this long after timeToKill. Default 600.
     */
    shutdown: async function (serverID, timeToKill = 30, interval = 3, preSaveWaitSeconds = 90, opts = {}) {
        // Flush the world and let it settle BEFORE the stop. shutdown() force-kills an idling server
        // after timeToKill, so without this an in-flight modded save could be truncated.
        if (preSaveWaitSeconds > 0) {
            try {
                await this.sendCommand(serverID, "save-all");
            } catch (error) {
                // server may already be offline / unreachable — nothing to flush, proceed to stop.
                sessionLogger.warn('Pterodactyl', `Pre-stop save-all failed for ${serverID}: ${error.message}`);
            }
            sessionLogger.info('Pterodactyl', `save-all issued for ${serverID}; waiting ${preSaveWaitSeconds}s for world flush before stop`);
            const wait = (seconds) => new Promise(resolve => setTimeout(resolve, seconds * 1000));
            const second = opts.secondSaveSeconds > 0 && opts.secondSaveSeconds < preSaveWaitSeconds ? opts.secondSaveSeconds : 0;
            await wait(preSaveWaitSeconds - second);
            if (second) {
                // Not awaited: a save that does not answer cannot hold the stop
                this.sendCommand(serverID, "save-all").then(
                    () => sessionLogger.info('Pterodactyl', `Second save-all issued for ${serverID}`),
                    error => sessionLogger.warn('Pterodactyl', `Second save-all failed for ${serverID}: ${error.message}`));
                await wait(second);
                // The server reads the stop only after this save, so the kill grace starts that much later
                timeToKill += second;
            }
        }

        const progressBar = new progress(`Shutting down the server [:bar] :percent :etas`, {
            width: 40,
            complete: '=',
            incomplete: ' ',
            renderThrottle: 100,
            total: timeToKill + 1
        });

        let iterator = 0;
        let killWaitSeconds = 0; // time spent waiting in the kill phase (iterator freezes at timeToKill)
        // never wait longer than this before a last-resort kill
        const killHardCapSeconds = opts.killMaxWaitSeconds != null ? opts.killMaxWaitSeconds : 600;
        const idleCpuPercent = opts.idleCpuPercent != null ? opts.idleCpuPercent : 10;
        await this.sendPowerAction(serverID, "stop");

        return new Promise((resolve, reject) => {
            let shutdownSequence = setInterval(async () => {
                try {
                    let status = await this.getStatus(serverID);
                    const state = status.attributes.current_state;
                    const cpu = status.attributes.resources.cpu_absolute;

                    if (state === "offline") {
                        progressBar.update(1);
                        clearInterval(shutdownSequence);
                        return resolve(); // stop here — don't fall through into the kill block
                    } else if (iterator < timeToKill) {
                        progressBar.tick(interval);
                        iterator += interval;
                    }
                    if (iterator >= timeToKill) {
                        killWaitSeconds += interval;
                        progressBar.update(0.99);
                        sessionLogger.warn('Pterodactyl', 'Server shutdown taking longer than expected...');
                        // Off a TTY moveCursor does not exist. The throw killed this tick and the kill below never ran.
                        if (process.stdout.isTTY) process.stdout.moveCursor(76, -2);

                        // A kill is SIGKILL — only send it when the JVM is CONFIRMED idle (save done /
                        // hung), never mid-write. getStatus() returns state 'unknown' + cpu 0 on an API
                        // error, so guard on a known state; a hard cap stops an API outage hanging the
                        // update (or a server wedged at high CPU) forever.
                        const idle = state !== 'unknown' && cpu < idleCpuPercent;
                        const capped = killWaitSeconds >= killHardCapSeconds;
                        let held = null;
                        if ((idle || capped) && opts.holdKill && killWaitSeconds < (opts.holdMaxSeconds || 1200)) {
                            held = await Promise.resolve(opts.holdKill()).catch(() => null);
                            if (held) sessionLogger.info('Pterodactyl', `${serverID}: ${held}, no kill yet`);
                        }
                        if ((idle || capped) && !held) {
                            progressBar.update(1);
                            sessionLogger.info('Pterodactyl',
                                idle ? 'Server is idling. Killing it...' : 'Kill grace exhausted. Killing it...');
                            await this.sendPowerAction(serverID, "kill");
                            clearInterval(shutdownSequence);
                            resolve();
                        }
                    }
                } catch (error) {
                    clearInterval(shutdownSequence);
                    reject(error);
                }
            }, interval * 1000);
        });
    },

    /**
     *  Discovers all available nodes from Pterodactyl admin API with validation
     * @returns {Array} Array of node objects with resource information
     */
    getNodes: async function () {
        try {
            const response = await this.safeApiRequest(
                'GET',
                `${pterodactylHostName}api/application/nodes`
            );
            
            // Validate response structure
            if (!response.data || !response.data.data || !Array.isArray(response.data.data)) {
                throw new Error('Invalid nodes response structure');
            }
            
            return response.data.data.map(node => {
                // Validate node structure
                if (!node.attributes) {
                    throw new Error('Invalid node structure: missing attributes');
                }
                
                return {
                    id: node.attributes.uuid || `node-${node.attributes.name}`,
                    name: node.attributes.name || 'Unknown Node',
                    fqdn: node.attributes.fqdn || 'unknown.fqdn',
                    memory: {
                        total: node.attributes.memory || 0,
                        allocated: node.attributes.allocated_resources?.memory || 0
                    },
                    disk: {
                        total: node.attributes.disk || 0,
                        allocated: node.attributes.allocated_resources?.disk || 0
                    },
                    capacity: 4 // Default safe concurrent server capacity
                };
            });
        } catch (error) {
            sessionLogger.error('Pterodactyl', 'Error fetching nodes:', error.message);
            return [];
        }
    },

    /**
     *  Gets the node assignment for a specific server with validation
     * @param {string} serverID Server ID
     * @returns {string|null} Node UUID/ID or null if not found
     */
    getServerNode: async function (serverID) {
        try {
            const response = await this.safeApiRequest(
                'GET',
                `${pterodactylHostName}api/client/servers/${serverID}`
            );
            
            // Validate response structure
            if (!response.data || !response.data.attributes) {
                throw new Error('Invalid server response structure');
            }
            
            return response.data.attributes.node || null;
        } catch (error) {
            sessionLogger.error('Pterodactyl', `Error getting node for server ${serverID}:`, error.message);
            return null;
        }
    },

    /**
     * Reads the docker image a server runs, through the client API.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns {string} For example `ghcr.io/parkervcp/yolks:java_25`.
     * @throws If the panel gives no image.
     */
    getDockerImage: async function (serverID) {
        const response = await this.safeApiRequest('GET', `${pterodactylHostName}api/client/servers/${serverID}`);
        const image = response.data && response.data.attributes && response.data.attributes.docker_image;
        if (typeof image !== 'string' || image === '') throw new Error(`the panel gave no docker image for ${serverID}`);
        return image;
    },

    /**
     * Reads a server through the client API: invocation (the startup command with the variables filled
     * in), docker_image, limits, and the allocations and variables under relationships.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns {Object} The server's attributes.
     * @throws If the panel gives none.
     */
    getServerDetails: async function (serverID) {
        const response = await this.safeApiRequest('GET', `${pterodactylHostName}api/client/servers/${serverID}`);
        if (!response.data || !response.data.attributes) throw new Error(`the panel gave no details for ${serverID}`);
        return response.data.attributes;
    },

    /**
     * Reads a server's startup command through the client API.
     * @param {string} serverID Id of the server on Pterodactyl.
     * @returns {{startup_command: string, raw_startup_command: string}} startup_command has the variables filled in.
     * @throws If the panel gives no startup.
     */
    getStartup: async function (serverID) {
        const response = await this.safeApiRequest('GET', `${pterodactylHostName}api/client/servers/${serverID}/startup`);
        const meta = response.data && response.data.meta;
        if (!meta || typeof meta.startup_command !== 'string') throw new Error(`the panel gave no startup for ${serverID}`);
        return meta;
    },

    /**
     * Finds a server in the application API, which needs the ptla_ key in
     * PTERODACTYL_ADMIN_APIKEY. The client key cannot change a startup.
     * @param {string} identifier The 8-character id the client API uses.
     * @returns {Object} Application API attributes (id, uuid, egg, container...).
     * @throws If the key is missing or no server matches.
     */
    getApplicationServer: async function (identifier) {
        const options = { headers: adminHeader() };
        for (let page = 1; ; page++) {
            const response = await this.safeApiRequest('GET', `${pterodactylHostName}api/application/servers?per_page=100&page=${page}`, null, options);
            const hit = (response.data.data || []).map(entry => entry.attributes)
                .find(server => server.identifier === identifier || String(server.uuid).startsWith(identifier));
            if (hit) return hit;
            const pagination = response.data.meta && response.data.meta.pagination;
            if (!pagination || pagination.current_page >= pagination.total_pages) break;
        }
        throw new Error(`no panel server matches ${identifier}`);
    },

    /**
     * Changes a server's startup through the application API. Wings reads the startup at
     * each start, so the change applies at the next start.
     * @param {number} internalId The application API's numeric server id.
     * @param {Object} body {startup, environment, egg, image, skip_scripts}, see modloader.planStartupSwitch.
     * @returns {Object} The server's attributes after the change.
     */
    updateStartup: async function (internalId, body) {
        const response = await this.safeApiRequest('PATCH', `${pterodactylHostName}api/application/servers/${internalId}/startup`, body, { headers: adminHeader() });
        return response.data.attributes;
    }

};

/** Application API headers. Read at call time, so the key is only needed for a loader switch. */
function adminHeader() {
    const key = process.env.PTERODACTYL_ADMIN_APIKEY;
    if (!key) throw new Error('PTERODACTYL_ADMIN_APIKEY (the panel application key, ptla_) is not set in the updater .env');
    return {
        ...header,
        "Authorization": `Bearer ${key}`
    };
}