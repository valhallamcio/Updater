/*
 * Unit tests for modules/commandDeny.js and its hook in discord/events/interactionCreate.js.
 * Run: npm test   (node --test test/)
 *
 * The rule: a listed user cannot run any command whose bar is Moderate Members (the Helper bar),
 * and nothing else changes for them or for anyone else.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const commandDeny = require('../modules/commandDeny');
const interactionCreate = require('../discord/events/interactionCreate');

const DENIED = '232516503348445184';
const OTHER = '293835384691884042';
const MODERATE_NAMES = ['account-reset', 'creativeok', 'execute', 'give-item', 'inventory', 'investigate',
    'quest', 'remove-item', 'rescue', 'restore-inventory', 'schedule-execute', 'schedule-player'];

function load(name) {
    return require('../discord/commands/' + name);
}

function fakeInteraction(userId, commandName, command, calls) {
    return {
        user: { id: userId },
        commandName,
        client: { commands: new Map([[commandName, command]]) },
        inGuild: () => true,
        isAutocomplete: () => calls.autocomplete === true,
        isChatInputCommand: () => calls.autocomplete !== true,
        reply: async (body) => { calls.replies.push(body); },
        respond: async (body) => { calls.responses.push(body); },
    };
}

test('every Moderate Members command is denied for the listed user and no other user', () => {
    for (const name of MODERATE_NAMES) {
        const command = load(name);
        assert.strictEqual(commandDeny.isDenied(DENIED, command), true, name + ' must be denied');
        assert.strictEqual(commandDeny.isDenied(OTHER, command), false, name + ' must stay open for others');
    }
});

test('the deny list covers exactly the commands with the Moderate Members bar', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '..', 'discord', 'commands');
    const denied = fs.readdirSync(dir).filter(f => f.endsWith('.js'))
        .map(f => load(f))
        .filter(c => commandDeny.isDenied(DENIED, c))
        .map(c => c.data.name)
        .sort();
    assert.deepStrictEqual(denied, [...MODERATE_NAMES].sort());
});

test('public commands and other staff bars stay open for the listed user', () => {
    for (const name of ['link', 'online', 'ping', 'servers', 'wrapped', 'reboot', 'cake', 'tickets']) {
        assert.strictEqual(commandDeny.isDenied(DENIED, load(name)), false, name + ' must not be affected');
    }
});

test('the handler refuses a denied command before it runs and answers privately', async () => {
    let ran = 0;
    const command = { data: load('execute').data, execute: async () => { ran++; } };
    const calls = { replies: [], responses: [] };
    await interactionCreate.execute(fakeInteraction(DENIED, 'execute', command, calls));
    assert.strictEqual(ran, 0);
    assert.strictEqual(calls.replies.length, 1);
    assert.strictEqual(calls.replies[0].ephemeral, true);
});

test('the handler gives a denied user no autocomplete choices', async () => {
    let asked = 0;
    const command = { data: load('give-item').data, autocomplete: async () => { asked++; }, execute: async () => {} };
    const calls = { replies: [], responses: [], autocomplete: true };
    await interactionCreate.execute(fakeInteraction(DENIED, 'give-item', command, calls));
    assert.strictEqual(asked, 0);
    assert.deepStrictEqual(calls.responses, [[]]);
});

test('the handler still runs the same command for another user', async () => {
    let ran = 0;
    const command = { data: load('execute').data, execute: async () => { ran++; } };
    const calls = { replies: [], responses: [] };
    await interactionCreate.execute(fakeInteraction(OTHER, 'execute', command, calls));
    assert.strictEqual(ran, 1);
    assert.strictEqual(calls.replies.length, 0);
});

test('the handler still runs a public command for the listed user', async () => {
    let ran = 0;
    const command = { data: load('online').data, execute: async () => { ran++; } };
    const calls = { replies: [], responses: [] };
    await interactionCreate.execute(fakeInteraction(DENIED, 'online', command, calls));
    assert.strictEqual(ran, 1);
});
