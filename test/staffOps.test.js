/*
 * Unit tests for the staff commands that send an operation for a player: /give-item, /remove-item,
 * /rescue, /inventory, /quest, /account-reset and /restore-inventory.
 * Run: npm test
 *
 * The rule: the operation reaches the player staff picked, also when somebody else has their old
 * name today. The backend is a fake that finds its player the way each jar does (docs/ops-by-id.md).
 * Mongo, Yggdrasil and Discord are fakes too. Nothing here reaches a real one.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { Binary } = require('mongodb');
const mongo = require('../modules/mongo');
const yggdrasil = require('../modules/yggdrasil');
const { uuidToMongoBase64 } = require('../modules/uuidUtils');

const { runOp, apiClient } = yggdrasil;

const command = name => require(`../discord/commands/${name}`);

// Rowan gave the name up and is Rowan2 now. The second account has it today.
const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const SOLO = '33333333-3333-4333-8333-333333333333';
const TWIN_BACK = '44444444-4444-4444-8444-444444444444';
const TWIN_GONE = '55555555-5555-4555-8555-555555555555';
const MOVED = '66666666-6666-4666-8666-666666666666';
const CHATTY = '77777777-7777-4777-8777-777777777777';

const day = d => new Date(`2026-12-${String(d).padStart(2, '0')}T12:00:00Z`);
const seen = (uuid, username, d) => ({ uuid, username, last_seen: { gtnh: day(d) }, last_activity: day(d) });
const legacy = (uuid, username) => ({ uuid: new Binary(Buffer.from(uuidToMongoBase64(uuid), 'base64'), 3), username });

let stores;    // the fake Mongo: 'db.collection' -> docs
let online;    // who is on the server: { uuid, name }
let jar;       // key of JARS
let snapshots;
let sent;      // every operation that reached Yggdrasil from a command
let hits;      // [type, uuid] the server ran an operation on

const isString = v => typeof v === 'string';
function matches(doc, filter) {
    return Object.entries(filter).every(([key, want]) => {
        const value = doc[key];
        if (want.$regex) return new RegExp(want.$regex, want.$options).test(value);
        if (want.$in) return want.$in.includes(value);
        if (want.$type) return want.$type === 'string' && isString(value);
        if (want.$gte) return value >= want.$gte;
        throw new Error(`the fake Mongo does not know ${JSON.stringify(want)}`);
    });
}
function find(docs, filter) {
    let rows = docs.filter(d => matches(d, filter));
    return {
        sort(by) { const [[key, order]] = Object.entries(by); rows = [...rows].sort((a, b) => (a[key] - b[key]) * order); return this; },
        limit(n) { rows = rows.slice(0, n); return this; },
        async toArray() { return rows; }
    };
}

// How each jar finds the player of an operation. The old ones: bifrost-lib 6354bc2, ServerPlayerOps,
// ServerInvSnapshots, ServerInvRestore and QuestOps of each tree. The new one: branch ops-by-id, OpTarget.
const byId = t => p => Boolean(t.uuid) && p.uuid === t.uuid;
const byName = t => p => Boolean(t.name) && p.name.toLowerCase() === t.name.toLowerCase();
const isQuest = type => type.startsWith('quest_') || type === 'account_reset';
const JARS = {
    'old 1.7.10 or 1.12.2': (type, t) => {
        if (isQuest(type)) return online.find(byName(t));
        if (type === 'restore_inventory') return online.find(byName(t)) || online.find(byId(t));
        return online.find(p => byId(t)(p) || byName(t)(p));
    },
    'old modern': (type, t) => (isQuest(type) ? online.find(byName(t)) : online.find(byId(t)) || online.find(byName(t))),
    'new': (type, t) => (t.uuid ? online.find(byId(t)) : online.find(byName(t)))
};

function execute(op) {
    const player = JARS[jar](op.type, op.target);
    if (!player) {
        const err = new Error('op OP1 not in completed/failed/expired/cancelled after 15000ms');
        err.opId = 'OP1';
        throw err;
    }
    hits.push([op.type, player.uuid]);
    return { _id: 'OP1', state: 'completed', result: { data: { player: player.name, given: 1, totalRemoved: 1, removed: [{ slot: 0, id: 'x', removed: 1 }], written: 1, notes: [] } } };
}

beforeEach(() => {
    jar = 'old 1.7.10 or 1.12.2';
    online = [];
    sent = [];
    hits = [];
    stores = {
        'bifrost.players': [
            seen(FIRST, 'Rowan2', 10), seen(SECOND, 'Rowan', 20), seen(SOLO, 'Solo', 21),
            seen(TWIN_BACK, 'Twin', 22), seen(TWIN_GONE, 'Twin', 1), seen(MOVED, 'NewName', 15), seen(CHATTY, 'Quiet', 16)
        ],
        'valhallamc.players': [legacy(FIRST, 'Rowan'), legacy(SOLO, 'Solo'), legacy(MOVED, 'OldName')],
        'bifrost.logs': [
            { username: 'Solo', uuid: SOLO, timestamp: day(1) }, { username: 'Solo', timestamp: day(2) },
            { username: 'Chatty', uuid: CHATTY, timestamp: day(3) }
        ]
    };
    mongo.getClient = async () => ({
        db: db => ({ collection: name => ({ find: filter => find(stores[`${db}.${name}`], filter) }) })
    });

    snapshots = {
        snapFirst: { _id: 'snapFirst', uuid: FIRST, name: 'Rowan', reason: 'logout', dim: '0', items: [{ slot: 0, id: 'x', count: 1 }], takenAt: day(9).toISOString() },
        snapSecond: { _id: 'snapSecond', uuid: SECOND, name: 'Rowan', reason: 'logout', dim: '0', items: [], takenAt: day(19).toISOString() }
    };
    yggdrasil.runOp = async (server, op) => { sent.push(op); return execute(op); };
    yggdrasil.createOp = async (server, op) => {
        sent.push(op);
        try { execute(op); } catch { /* it waits for the login */ }
        return { op: { _id: 'OP1' } };
    };
    yggdrasil.getOp = async () => ({ _id: 'OP1', state: 'completed', children: [] });
    yggdrasil.listOps = async () => [];
    // The endpoint sends its own inspect_inventory, by id when it gets an id. Offline: the newest snapshot.
    yggdrasil.getPlayerInventory = async (server, player) => {
        const target = /^[0-9a-f-]{36}$/.test(player) ? { uuid: player } : { name: player };
        const found = JARS[jar]('inspect_inventory', target);
        if (found) return { source: 'live', stale: false, inventory: { uuid: found.uuid, name: found.name, dim: '0', pos: [0, 0, 0], items: [] } };
        const snapshot = Object.values(snapshots).find(s => s.uuid === player);
        if (snapshot) return { source: 'snapshot', stale: true, snapshot };
        throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } });
    };
    yggdrasil.listInventorySnapshots = async (server, uuid) => Object.values(snapshots).filter(s => s.uuid === uuid);
    yggdrasil.getInventorySnapshot = async id => snapshots[id];

    // Asked to stop at waiting_player, the wait ends there for somebody offline and not with a timeout.
    const { runOp: runToTheEnd } = yggdrasil;
    yggdrasil.runOp = (server, op, timeoutMs, until = []) => runToTheEnd(server, op).catch(err => {
        if (until.includes('waiting_player')) return { _id: err.opId, state: 'waiting_player', result: null };
        throw err;
    });
});

/**
 * Runs a command as staff. `presses` are the answers to its menus and buttons in order: a custom id, or
 * [custom id, value]. With none left the wait times out, as after two minutes without a click.
 */
async function run(name, strings, presses = []) {
    const left = [...presses];
    const log = [];
    const show = payload => {
        const parts = isString(payload) ? { content: payload } : payload;
        log.push(JSON.stringify({
            content: parts.content,
            embeds: (parts.embeds || []).map(e => e.toJSON()),
            components: (parts.components || []).map(c => c.toJSON())
        }));
        return {
            async awaitMessageComponent() {
                if (left.length === 0) throw new Error('time');
                const [customId, ...values] = [].concat(left.shift());
                return { customId, values, user: { id: 'staff' }, update: async p => { show(p); } };
            }
        };
    };
    const interaction = {
        user: { id: 'staff', tag: 'staff' },
        options: { getSubcommand: () => strings.sub, getString: n => strings[n] ?? null, getInteger: () => null },
        async deferReply() {},
        editReply: async p => show(p),
        followUp: async p => show(p),
        reply: async p => show(p),
        async showModal(modal) { modal.toJSON(); },
        awaitModalSubmit: async () => ({ ...interaction, fields: { getTextInputValue: () => strings.typed ?? strings.player } })
    };
    await command(name).execute(interaction);
    return log.join('\n');
}

const COMMANDS = [
    { name: 'give-item', type: 'give_item', strings: { id: 'minecraft:cake' } },
    { name: 'remove-item', type: 'remove_item', strings: { id: 'minecraft:cake' }, after: ['confirm'] },
    { name: 'rescue', type: 'teleport', strings: {} },
    { name: 'quest', type: 'quest_complete', strings: { sub: 'complete', questid: '7' } },
    { name: 'quest', type: 'quest_reset', strings: { sub: 'reset' }, after: ['confirm'] },
    { name: 'account-reset', type: 'account_reset', strings: {} },
    { name: 'restore-inventory', type: 'restore_inventory', strings: { snapshot: 'snapFirst' }, after: ['confirm'] }
];
const call = (c, player, presses = []) => run(c.name, { ...c.strings, player, server: 'gtnh' }, [...presses, ...(c.after || [])]);

test('one player has the name and nobody had it before: no question, the reply shows name and id', async () => {
    online = [{ uuid: SOLO, name: 'Solo' }];
    snapshots.snapFirst.uuid = SOLO;
    for (const c of COMMANDS) {
        hits = [];
        const shown = await call(c, 'solo');
        assert.ok(hits.length > 0 && hits.every(([type, uuid]) => type === c.type && uuid === SOLO), `${c.type}: ${JSON.stringify(hits)}`);
        assert.doesNotMatch(shown, /pick-player/, c.type);
        assert.match(shown, new RegExp(`Solo.*${SOLO}`), c.type);
    }
});

test('a name that changed hands: both are shown with id and last seen, nothing goes out before the pick', async () => {
    online = [{ uuid: SECOND, name: 'Rowan' }, { uuid: FIRST, name: 'Rowan2' }];
    for (const c of COMMANDS) {
        const shown = await run(c.name, { ...c.strings, player: 'Rowan', server: 'gtnh' });
        assert.deepStrictEqual(sent, [], c.type);
        assert.match(shown, new RegExp(`Rowan.*${SECOND}.*<t:${day(20) / 1000}:R>, has this name now`), c.type);
        assert.match(shown, new RegExp(`Rowan2.*${FIRST}.*<t:${day(10) / 1000}:R>, had this name earlier`), c.type);
        assert.match(shown, /Nothing was sent/);
    }
});

for (const name of Object.keys(JARS)) {
    test(`jar ${name}: the earlier holder is picked and online under the new name, only they are hit`, async () => {
        jar = name;
        online = [{ uuid: SECOND, name: 'Rowan' }, { uuid: FIRST, name: 'Rowan2' }];
        for (const c of COMMANDS) {
            hits = [];
            await call(c, 'Rowan', [['pick-player', FIRST]]);
            assert.ok(hits.length > 0 && hits.every(([type, uuid]) => type === c.type && uuid === FIRST), `${c.type}: ${JSON.stringify(hits)}`);
        }
    });

    test(`jar ${name}: the earlier holder is offline and the new one online, the new one is never hit`, async () => {
        jar = name;
        online = [{ uuid: SECOND, name: 'Rowan' }];
        for (const c of COMMANDS) {
            sent = [];
            const shown = await call(c, FIRST);
            assert.deepStrictEqual(hits, [], c.type);
            if (isQuest(c.type)) {
                assert.deepStrictEqual(sent, [], 'by name on the old jars, so it does not wait without a click');
                assert.match(shown, /is not online on \*\*gtnh\*\*.*Nothing was sent/s);
            } else {
                assert.deepStrictEqual(sent[0].target, { uuid: FIRST }, `${c.type} waits for the id`);
            }
        }
    });
}

test('quest operations and the account reset carry the name the server has for the id, not the typed one', async () => {
    online = [{ uuid: SECOND, name: 'Rowan' }, { uuid: FIRST, name: 'Rowan2' }];
    for (const c of COMMANDS.filter(x => isQuest(x.type))) {
        sent = [];
        await call(c, FIRST);
        assert.deepStrictEqual(sent.map(op => op.target), [{ uuid: FIRST, name: 'Rowan2' }], c.type);
    }
});

const byNameOnly = COMMANDS.filter(c => isQuest(c.type));

test('quest operations and the account reset for somebody offline: one more click, and the text says what it does', async () => {
    for (const c of byNameOnly) {
        for (const [last, count] of [[[], 0], [['cancel'], 0], [['queue'], 1]]) {
            sent = [];
            const shown = await run(c.name, { ...c.strings, player: 'Solo', server: 'gtnh' }, [...(c.after || []), ...last]);
            assert.match(shown, new RegExp(`Solo.*${SOLO}.*not online on .*gtnh.*last seen <t:${day(21) / 1000}:R>.*runs at the next login.*finds the player by the name \\*\\*Solo\\*\\*, not by the id`), c.type);
            assert.deepStrictEqual(sent.map(op => op.target), Array(count).fill({ uuid: SOLO, name: 'Solo' }), `${c.type} ${last}`);
            if (!count) assert.match(shown, /Nothing was sent/);
        }
    }
});

test('quest operations and the account reset for somebody offline are refused when the name has or had another holder', async () => {
    // Rowan: the first account had the name before. Twin: two docs, and an id does not make the name safe.
    for (const player of [SECOND, TWIN_BACK, TWIN_GONE]) {
        for (const c of byNameOnly) {
            const shown = await call(c, player, []);
            assert.match(shown, /somebody else has or had this name. Nothing was sent/, c.type);
            assert.doesNotMatch(shown, /"queue"/, c.type);
        }
    }
    assert.deepStrictEqual(sent, []);
});

test('an answer from the player file of somebody offline is not "online"', async () => {
    yggdrasil.getPlayerInventory = async () => ({ source: 'live', stale: false, inventory: { player: SOLO, offline: true, items: [] } });
    const shown = await run('quest', { sub: 'complete', questid: '7', player: 'Solo', server: 'atm10' });
    assert.deepStrictEqual(sent, []);
    assert.match(shown, /is not online/);
});

test('two docs with one name: the one who has not been back is a candidate too', async () => {
    const shown = await run('give-item', { id: 'x', player: 'Twin', server: 'gtnh' }, [['pick-player', TWIN_GONE]]);
    assert.match(shown, new RegExp(TWIN_BACK));
    assert.deepStrictEqual(sent.map(op => op.target), [{ uuid: TWIN_GONE }]);
});

test('a name that was given up and that nobody has now: the player is shown and has to be picked', async () => {
    assert.match(await run('give-item', { id: 'x', player: 'oldname', server: 'gtnh' }), new RegExp(`Nobody has this name now.*NewName.*${MOVED}`));
    assert.deepStrictEqual(sent, []);
    await run('give-item', { id: 'x', player: 'OldName', server: 'gtnh' }, [['pick-player', MOVED]]);
    assert.deepStrictEqual(sent.map(op => op.target), [{ uuid: MOVED }]);
});

test('a name from the chat rows alone: found in its exact spelling', async () => {
    assert.match(await run('give-item', { id: 'x', player: 'Chatty', server: 'gtnh' }), new RegExp(`Quiet.*${CHATTY}`));
    assert.deepStrictEqual(sent, []);
});

test('chat rows that cannot be read hold nothing up', async () => {
    const { getClient } = mongo;
    mongo.getClient = async () => {
        const client = await getClient();
        return { db: db => ({ collection: name => (name === 'logs' ? { find() { throw new Error('operation exceeded time limit'); } } : client.db(db).collection(name)) }) };
    };
    await run('give-item', { id: 'x', player: 'Solo', server: 'gtnh' });
    assert.deepStrictEqual(sent.map(op => op.target), [{ uuid: SOLO }]);
});

test('an id goes straight through, with or without dashes', async () => {
    for (const id of [FIRST, FIRST.replace(/-/g, '').toUpperCase()]) {
        sent = [];
        const shown = await run('give-item', { id: 'x', player: id, server: 'gtnh' });
        assert.doesNotMatch(shown, /pick-player/);
        assert.deepStrictEqual(sent.map(op => op.target), [{ uuid: FIRST }]);
    }
});

test('an unknown name, an unknown id, a cancel and a failed lookup send nothing', async () => {
    for (const c of COMMANDS) {
        assert.match(await call(c, 'Nobody'), /Nobody is known as \*\*Nobody\*\*. Nothing was sent/, c.type);
        assert.match(await call(c, '99999999-9999-4999-8999-999999999999'), /Nothing was sent/, c.type);
        assert.match(await call(c, 'Rowan', ['cancel']), /Cancelled. Nothing was sent/, c.type);
    }
    mongo.getClient = async () => { throw new Error('connect ETIMEDOUT'); };
    for (const c of COMMANDS) assert.match(await call(c, 'Solo'), /lookup failed .*Nothing was sent/, c.type);
    assert.deepStrictEqual(sent, []);
});

test('a dot in the typed name is a dot', async () => {
    await run('give-item', { id: 'x', player: 'Sol.', server: 'gtnh' });
    assert.deepStrictEqual(sent, []);
});

test('/give-item and /rescue for somebody offline: queued with its id and no error text', async () => {
    for (const c of COMMANDS.filter(x => x.name === 'give-item' || x.name === 'rescue')) {
        sent = [];
        const shown = await call(c, 'Solo');
        assert.strictEqual(sent.length, 1, c.name);
        assert.match(shown, new RegExp(`${SOLO}.*is offline: .*queued, runs at the next login on .*gtnh.*op .OP1.*Do not send it again`), c.name);
        assert.doesNotMatch(shown, /❌|not in completed|waiting_player/, c.name);
    }
});

test('/give-item and /rescue without an answer in time: the operation can still run, so no error text either', async () => {
    yggdrasil.runOp = async () => { throw Object.assign(new Error('op OP1 not in completed after 15000ms'), { opId: 'OP1' }); };
    for (const c of COMMANDS.filter(x => x.name === 'give-item' || x.name === 'rescue')) {
        const shown = await call(c, 'Solo');
        assert.match(shown, /can still run \(op .OP1.\). Do not send it again/, c.name);
        assert.doesNotMatch(shown, /❌|not in completed/, c.name);
    }
    yggdrasil.runOp = async () => { throw new Error('connect ECONNREFUSED'); };
    for (const c of COMMANDS.filter(x => x.name === 'give-item' || x.name === 'rescue')) {
        assert.match(await call(c, 'Solo'), /❌.*connect ECONNREFUSED/, `${c.name}: never created, that is an error`);
    }
});

test('runOp stops at waiting_player only when it is asked to', async t => {
    const { post } = apiClient;
    const { getOp } = yggdrasil;
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    try {
        yggdrasil.getOp = async () => ({ _id: 'OP1', state: 'waiting_player' });
        for (const state of ['waiting_player', 'dispatched']) {
            apiClient.post = async () => ({ data: { data: { op: { _id: 'OP1', state }, replayed: false } } });
            const asked = runOp('gtnh', {}, 15000, ['completed', 'waiting_player']);
            await new Promise(setImmediate);
            t.mock.timers.tick(5000);
            assert.strictEqual((await asked).state, 'waiting_player', state);

            const plain = assert.rejects(runOp('gtnh', {}, 15000), err => err.opId === 'OP1');
            await new Promise(setImmediate);
            t.mock.timers.tick(15000);
            await plain;
        }
    } finally {
        apiClient.post = post;
        yggdrasil.getOp = getOp;
    }
});

test('/remove-item: the dry run and the apply name the same id', async () => {
    online = [{ uuid: FIRST, name: 'Rowan2' }];
    await run('remove-item', { id: 'x', player: FIRST, server: 'gtnh' }, ['confirm']);
    assert.deepStrictEqual(sent.map(op => [op.target, op.flags, op.confirmedFromDryRun]),
        [[{ uuid: FIRST }, { dryRun: true }, undefined], [{ uuid: FIRST }, undefined, 'OP1']]);
});

test('/inventory and the inventory of /rescue read by id', async () => {
    online = [{ uuid: SECOND, name: 'Rowan' }];
    const asked = [];
    const { getPlayerInventory } = yggdrasil;
    yggdrasil.getPlayerInventory = async (server, player) => { asked.push(player); return getPlayerInventory(server, player); };
    assert.match(await run('inventory', { player: FIRST, server: 'gtnh' }), /Stale snapshot/);
    await run('rescue', { player: SECOND, server: 'gtnh' });
    assert.deepStrictEqual(asked, [FIRST, SECOND]);
});

test('/account-reset: the typed confirmation has to match before anything is looked up', async () => {
    online = [{ uuid: SOLO, name: 'Solo' }];
    assert.match(await run('account-reset', { player: 'Solo', typed: 'Sola', server: 'gtnh' }), /aborted/);
    assert.deepStrictEqual(sent, []);
});

test('/restore-inventory: id and date of the snapshot are shown, the own one goes out after one confirmation', async () => {
    online = [{ uuid: SECOND, name: 'Rowan' }, { uuid: FIRST, name: 'Rowan2' }];
    const shown = await run('restore-inventory', { player: FIRST, server: 'gtnh', snapshot: 'snapFirst' }, ['confirm']);
    assert.match(shown, new RegExp(`Snapshot of:\\*\\* \\*\\*Rowan\\*\\* .*${FIRST}.*<t:${day(9) / 1000}:f>`));
    assert.deepStrictEqual(sent, [{
        type: 'restore_inventory', params: { snapshotId: 'snapFirst', mode: 'replace' }, target: { uuid: FIRST }, flags: { confirm: true }
    }]);
    assert.deepStrictEqual(hits, [['restore_inventory', FIRST]]);
});

test('/restore-inventory: a snapshot of another id with the same name is refused without its own confirmation', async () => {
    online = [{ uuid: SECOND, name: 'Rowan' }];
    for (const presses of [[], ['confirm'], ['cancel']]) {
        const shown = await run('restore-inventory', { player: SECOND, server: 'gtnh', snapshot: 'snapFirst' }, presses);
        assert.match(shown, /Refused: this snapshot belongs to another player/);
        assert.match(shown, new RegExp(`Restore to:.*${SECOND}.*Snapshot of:.*${FIRST}`));
        assert.deepStrictEqual(sent, []);
    }
    await run('restore-inventory', { player: SECOND, server: 'gtnh', snapshot: 'snapFirst' }, ['confirm-other']);
    assert.deepStrictEqual(sent.map(op => [op.target, op.params.snapshotId, op.flags]),
        [[{ uuid: SECOND }, 'snapFirst', { confirm: true, snapshotOwner: FIRST }]], 'Yggdrasil gets the id staff confirmed');
});

test('/restore-inventory without a snapshot id lists only the snapshots of the picked id', async () => {
    online = [{ uuid: SECOND, name: 'Rowan' }];
    const shown = await run('restore-inventory', { player: SECOND, server: 'gtnh' }, [['pick-snapshot', 'snapSecond'], 'confirm']);
    assert.match(shown, /2026-12-19 12:00 UTC/);
    assert.doesNotMatch(shown, /snapFirst/);
    assert.deepStrictEqual(sent.map(op => op.params.snapshotId), ['snapSecond']);
    assert.match(await run('restore-inventory', { player: SOLO, server: 'gtnh' }), /No snapshot of/);
});
