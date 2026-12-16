const axios = require('axios');

// The ServerPacks "?raw" listing is gone (HTTP 404 since the host moved to a bucket, 2026-12-16).
// The version history page links the server zips of every release by their full name.
const VERSION_HISTORY_URL = 'https://www.gtnewhorizons.com/version-history/';
// Betas sit under ServerPacks/betas/ and April Fools zips have no version number, so neither matches.
const SERVER_ZIP_LINK = /https:\/\/downloads\.gtnewhorizons\.com\/ServerPacks\/GT_New_Horizons_(\d+(?:\.\d+)+)_Server_Java_(8|\d+-\d+)\.zip/g;

/**
 * Compares two release versions part by part, so 2.10.0 sorts after 2.9.3.
 * @returns {number} Below 0 when a is older, 0 when equal, above 0 when a is newer.
 */
function compareVersions(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

module.exports = {
    VERSION_HISTORY_URL,
    compareVersions,

    /**
     * Reads the release server zips from the version history page.
     * @param {string} html Page text.
     * @returns {Array} {version, javaMin, javaMax, name, url}, oldest version first. Java_8 gives 8-8.
     */
    parseServerPacks: function (html) {
        const byUrl = new Map();
        for (const [url, version, java] of String(html).matchAll(SERVER_ZIP_LINK)) {
            const [javaMin, javaMax] = java === '8' ? [8, 8] : java.split('-').map(Number);
            byUrl.set(url, { version, javaMin, javaMax, name: url.split('/').pop(), url });
        }
        return [...byUrl.values()].sort((a, b) => compareVersions(a.version, b.version) || a.javaMin - b.javaMin);
    },

    /**
     * Fetches the release server zips of GTNH.
     * @param {object} [http] axios-like client, for tests.
     * @returns {Promise<Array>} See parseServerPacks.
     * @throws When the page has no server zip links.
     */
    getServerPacks: async function (http = axios) {
        const response = await http.get(VERSION_HISTORY_URL, { responseType: 'text' });
        const packs = this.parseServerPacks(response.data);
        if (packs.length === 0) throw new Error(`no server zip links on ${VERSION_HISTORY_URL}`);
        return packs;
    },

    /**
     * @param {Array} packs From getServerPacks.
     * @returns {string|null} The newest release version.
     */
    latestVersion: function (packs) {
        return packs.length > 0 ? packs[packs.length - 1].version : null;
    },

    /**
     * Reads the Java major version from a panel docker image, for example
     * `ghcr.io/parkervcp/yolks:java_25` gives 25.
     * @param {string} image Docker image of the server.
     * @returns {number|null} Null when the tag names no Java version.
     */
    javaFromImage: function (image) {
        if (typeof image !== 'string') return null;
        const match = image.split(':').pop().match(/java[_-]?(\d+)/i);
        return match ? Number(match[1]) : null;
    },

    /**
     * The server zip of a version whose Java range holds the given Java version.
     * @returns {object|null} An entry of packs.
     */
    serverPackFor: function (packs, version, java) {
        return packs.find(p => p.version === version && java >= p.javaMin && java <= p.javaMax) || null;
    },

    /**
     * The reference zip of the version a server runs now. Older releases list a smaller Java
     * range (2.7.x is 17-21), and a server can run a newer Java since then. Its files still
     * come from the same zip line, Java 8 or Java 17+, so that line is enough here.
     * @returns {object|null} An entry of packs.
     */
    referencePackFor: function (packs, version, java) {
        return this.serverPackFor(packs, version, java)
            || packs.find(p => p.version === version && (p.javaMin === 8) === (java === 8))
            || null;
    },
    /**
     * Checks if the given file path should be preserved during update (not overwritten)
     * @param {String} path File path to check
     * @returns {Boolean} True if the file should be preserved (not overwritten)
     */
    isExcluded: function (path) {
        const preserveFiles = [
            'server.properties',
            'usercache.json',
            'ops.json',
            'banned-players.json',
            'banned-ips.json',
            'startserver-java9.bat',
            'eula.txt',
            'startserver-java9.sh',
            'java9args.txt'
        ];
        
        const preserveFolders = [
            'serverutilities'
        ];
        
        // Check if the path matches a file that should be preserved
        if (preserveFiles.some(file => path.endsWith(file))) {
            console.log(`Preserving server config file: ${path}`);
            return true;
        }
        
        // Check if the path is within a folder that should be preserved
        if (preserveFolders.some(folder => path.includes(`/${folder}/`) || path.includes(`\\${folder}\\`))) {
            console.log(`Preserving server config folder content: ${path}`);
            return true;
        }
        
        return false;
    }
};
