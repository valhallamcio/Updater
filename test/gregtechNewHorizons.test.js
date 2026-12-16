/*
 * Unit tests for modules/gregtechnewhorizons.js and updateManager's gtnhServerPacks().
 * Run: npm test   (node --test test/*.test.js)
 *
 * The version history page and the panel are fakes passed in as parameters.
 * Nothing here may reach gtnewhorizons.com or the panel.
 */

const { test } = require('node:test');
const assert = require('node:assert');

const gtnh = require('../modules/gregtechnewhorizons');
const { _internals } = require('../managers/updateManager');

const BASE = 'https://downloads.gtnewhorizons.com/ServerPacks/';
const link = (name) => `<a href="${BASE}${name}" target="_blank">`;

/** Links in the shape of www.gtnewhorizons.com/version-history/ on 2026-12-16, plus a 2.10.0. */
const PAGE = [
    'GT_New_Horizons_2.10.0_Server_Java_17-26.zip',
    'GT_New_Horizons_2.10.0_Server_Java_8.zip',
    'GT_New_Horizons_2.9.3_Server_Java_17-26.zip',
    'GT_New_Horizons_2.9.3_Server_Java_8.zip',
    'GT_New_Horizons_2.9.3_Server_Java_17-26.zip',
    'GT_New_Horizons_2.9.2_Server_Java_17-26.zip',
    'GT_New_Horizons_2.9.2_Server_Java_8.zip',
    'betas/GT_New_Horizons_2.9.0-RC-2_Server_Java_17-26.zip',
    'GT_New_Horizons_2.8.4_Server_Java_17-25.zip',
    'GT_New_Horizons_2.7.4_Server_Java_17-21.zip',
    'GT_New_Horizons_2.7.4_Server_Java_8.zip',
    'GT_New_Horizons_Aprils_Fool_2025_Edition_Server_Java_17-21.zip'
].map(link).join('\n') + `<a href="https://downloads.gtnewhorizons.com/ClientPacks/GT_New_Horizons_2.9.3_Client_Java_8.zip">`;

/** Page without 2.10.0, so 2.9.3 is the newest release. */
const PAGE_293 = PAGE.split('\n').filter(line => !line.includes('2.10.0')).join('\n');

/** axios-like fake that answers the version history page. */
function http(body, status = 200) {
    return {
        calls: [],
        async get(url) {
            this.calls.push(url);
            if (status !== 200) {
                const error = new Error(`Request failed with status code ${status}`);
                error.response = { status };
                throw error;
            }
            return { data: url === gtnh.VERSION_HISTORY_URL ? body : '' };
        }
    };
}

/** Panel fake: docker image by server id; an Error value is thrown. */
function panel(images) {
    return {
        calls: [],
        async getDockerImage(sid) {
            this.calls.push(sid);
            if (images[sid] instanceof Error) throw images[sid];
            return images[sid];
        }
    };
}

function collector() {
    const log = { text: '' };
    log.report = async (line) => { log.text += line; };
    return log;
}

const gtnhPack = { tag: 'gtnh', name: 'GT New Horizons', modpackVersion: '2.9.2' };

test('parseServerPacks keeps release server zips, drops betas, April Fools and client zips', () => {
    const packs = gtnh.parseServerPacks(PAGE);
    assert.deepStrictEqual(packs.map(p => p.name), [
        'GT_New_Horizons_2.7.4_Server_Java_8.zip',
        'GT_New_Horizons_2.7.4_Server_Java_17-21.zip',
        'GT_New_Horizons_2.8.4_Server_Java_17-25.zip',
        'GT_New_Horizons_2.9.2_Server_Java_8.zip',
        'GT_New_Horizons_2.9.2_Server_Java_17-26.zip',
        'GT_New_Horizons_2.9.3_Server_Java_8.zip',
        'GT_New_Horizons_2.9.3_Server_Java_17-26.zip',
        'GT_New_Horizons_2.10.0_Server_Java_8.zip',
        'GT_New_Horizons_2.10.0_Server_Java_17-26.zip'
    ]);
    const zip = packs.find(p => p.name === 'GT_New_Horizons_2.9.3_Server_Java_17-26.zip');
    assert.deepStrictEqual(zip, {
        version: '2.9.3', javaMin: 17, javaMax: 26,
        name: 'GT_New_Horizons_2.9.3_Server_Java_17-26.zip',
        url: `${BASE}GT_New_Horizons_2.9.3_Server_Java_17-26.zip`
    });
    assert.strictEqual(packs.find(p => p.name.endsWith('2.9.3_Server_Java_8.zip')).javaMax, 8);
});

test('latestVersion compares numbers, so 2.10.0 is newer than 2.9.3', () => {
    assert.strictEqual(gtnh.latestVersion(gtnh.parseServerPacks(PAGE)), '2.10.0');
    assert.strictEqual(gtnh.latestVersion(gtnh.parseServerPacks(PAGE_293)), '2.9.3');
    assert.strictEqual(gtnh.latestVersion([]), null);
    assert.ok(gtnh.compareVersions('2.10.0', '2.9.3') > 0);
    assert.strictEqual(gtnh.compareVersions('2.9', '2.9.0'), 0);
});

test('getServerPacks reads the version history page and refuses a page without zips', async () => {
    const client = http(PAGE_293);
    const packs = await gtnh.getServerPacks(client);
    assert.deepStrictEqual(client.calls, ['https://www.gtnewhorizons.com/version-history/']);
    assert.strictEqual(packs.length, 7);
    await assert.rejects(gtnh.getServerPacks(http('<html>moved</html>')), /no server zip links/);
});

test('javaFromImage reads the Java version from the image tag', () => {
    assert.strictEqual(gtnh.javaFromImage('ghcr.io/parkervcp/yolks:java_25'), 25);
    assert.strictEqual(gtnh.javaFromImage('ghcr.io/pterodactyl/yolks:java_8'), 8);
    assert.strictEqual(gtnh.javaFromImage('registry.local:5000/yolks:java-21'), 21);
    assert.strictEqual(gtnh.javaFromImage('ghcr.io/parkervcp/yolks:nodejs_21'), null);
    assert.strictEqual(gtnh.javaFromImage(undefined), null);
});

test('serverPackFor takes the zip whose Java range holds the server Java', () => {
    const packs = gtnh.parseServerPacks(PAGE);
    assert.strictEqual(gtnh.serverPackFor(packs, '2.9.3', 25).name, 'GT_New_Horizons_2.9.3_Server_Java_17-26.zip');
    assert.strictEqual(gtnh.serverPackFor(packs, '2.9.3', 17).name, 'GT_New_Horizons_2.9.3_Server_Java_17-26.zip');
    assert.strictEqual(gtnh.serverPackFor(packs, '2.9.3', 8).name, 'GT_New_Horizons_2.9.3_Server_Java_8.zip');
    assert.strictEqual(gtnh.serverPackFor(packs, '2.9.3', 27), null);
    assert.strictEqual(gtnh.serverPackFor(packs, '2.9.4', 25), null);
});

test('referencePackFor falls back to the same zip line when the old range is smaller', () => {
    const packs = gtnh.parseServerPacks(PAGE);
    assert.strictEqual(gtnh.referencePackFor(packs, '2.7.4', 25).name, 'GT_New_Horizons_2.7.4_Server_Java_17-21.zip');
    assert.strictEqual(gtnh.referencePackFor(packs, '2.7.4', 8).name, 'GT_New_Horizons_2.7.4_Server_Java_8.zip');
    assert.strictEqual(gtnh.referencePackFor(packs, '2.9.2', 25).name, 'GT_New_Horizons_2.9.2_Server_Java_17-26.zip');
    assert.strictEqual(gtnh.referencePackFor(packs, '2.8.4', 8), null);
});

test('gtnhServerPacks picks the 2.9.2 and 2.9.3 Java 17-26 zips for a java_25 server', async () => {
    const client = panel({ '68534657': 'ghcr.io/parkervcp/yolks:java_25' });
    const log = collector();
    const found = await _internals.gtnhServerPacks(gtnhPack, null, ['68534657'], log.report, { client, http: http(PAGE_293) });
    assert.strictEqual(found.newest.url, `${BASE}GT_New_Horizons_2.9.3_Server_Java_17-26.zip`);
    assert.strictEqual(found.current.url, `${BASE}GT_New_Horizons_2.9.2_Server_Java_17-26.zip`);
    assert.deepStrictEqual(client.calls, ['68534657']);
    assert.match(log.text, /Found `GT_New_Horizons_2\.9\.3_Server_Java_17-26\.zip` and `GT_New_Horizons_2\.9\.2_Server_Java_17-26\.zip` \(Java 25\)\./);
    assert.doesNotMatch(log.text, /Aborting/);
});

test('gtnhServerPacks takes the Java 8 zips for a java_8 server and honours the version override', async () => {
    const client = panel({ a: 'ghcr.io/pterodactyl/yolks:java_8' });
    const found = await _internals.gtnhServerPacks(gtnhPack, '2.9.3', ['a'], collector().report, { client, http: http(PAGE) });
    assert.strictEqual(found.newest.name, 'GT_New_Horizons_2.9.3_Server_Java_8.zip');
    assert.strictEqual(found.current.name, 'GT_New_Horizons_2.9.2_Server_Java_8.zip');
});

test('gtnhServerPacks aborts before the stop when no zip fits', async () => {
    const cases = [
        [{ a: 'ghcr.io/parkervcp/yolks:java_27' }, null, gtnhPack, /GTNH 2\.9\.3 has no server zip for Java 27 \(a\)\. Listed: `GT_New_Horizons_2\.9\.3_Server_Java_8\.zip`, `GT_New_Horizons_2\.9\.3_Server_Java_17-26\.zip`\. Aborting/],
        [{ a: 'ghcr.io/parkervcp/yolks:java_25' }, '2.9.9', gtnhPack, /GTNH 2\.9\.9 has no server zip for Java 25 \(a\)\. Listed: none\. Aborting/],
        [{ a: 'ghcr.io/parkervcp/yolks:java_25' }, null, { ...gtnhPack, modpackVersion: '2.9.1' }, /Current version 2\.9\.1 has no server zip for Java 25 \(a\)\. Listed: none\. Aborting/],
        [{ a: 'custom/gtnh:latest' }, null, gtnhPack, /The image of a \(`custom\/gtnh:latest`\) names no Java version\. Aborting/],
        [{ a: new Error('the panel gave no docker image for a') }, null, gtnhPack, /Could not read the docker image of a: the panel gave no docker image for a\. Aborting/]
    ];
    for (const [images, override, pack, expected] of cases) {
        const log = collector();
        const found = await _internals.gtnhServerPacks(pack, override, ['a'], log.report, { client: panel(images), http: http(PAGE_293) });
        assert.strictEqual(found, null);
        assert.match(log.text, expected);
        assert.match(log.text, /Aborting update, nothing was touched\.$/);
    }
});

test('gtnhServerPacks aborts when the page cannot be read', async () => {
    const log = collector();
    const client = panel({ a: 'ghcr.io/parkervcp/yolks:java_25' });
    const found = await _internals.gtnhServerPacks(gtnhPack, null, ['a'], log.report, { client, http: http('', 404) });
    assert.strictEqual(found, null);
    assert.match(log.text, /Could not read the GTNH server zips: Request failed with status code 404\. Aborting/);
    assert.deepStrictEqual(client.calls, []);
});

test('gtnhServerPacks aborts when instances of one tag need different zips', async () => {
    const client = panel({ a: 'ghcr.io/parkervcp/yolks:java_25', b: 'ghcr.io/pterodactyl/yolks:java_8' });
    const log = collector();
    const found = await _internals.gtnhServerPacks(gtnhPack, null, ['a', 'b'], log.report, { client, http: http(PAGE_293) });
    assert.strictEqual(found, null);
    assert.match(log.text, /a \(Java 25\) and b \(Java 8\) need different server zips\. Aborting/);
});

test('gtnhServerPacks accepts instances on different Java versions that share a zip', async () => {
    const client = panel({ a: 'ghcr.io/parkervcp/yolks:java_21', b: 'ghcr.io/parkervcp/yolks:java_25' });
    const log = collector();
    const found = await _internals.gtnhServerPacks(gtnhPack, null, ['a', 'b'], log.report, { client, http: http(PAGE_293) });
    assert.strictEqual(found.newest.name, 'GT_New_Horizons_2.9.3_Server_Java_17-26.zip');
    assert.match(log.text, /\(Java 21, 25\)\.$/);
});
