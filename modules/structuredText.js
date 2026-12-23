/*
 * File: structuredText.js
 * Project: valhalla-updater
 * -----
 * Reads JSON, JSON5 and SNBT strictly enough to answer two questions for the three-way merge:
 * do two files hold the same data, and is a merged file still valid?
 *
 * JSON.parse is no help for either: it knows one of the three formats and silently keeps the
 * last of two equal keys. FTB Quests refuses the whole chapter for a doubled key.
 */

const path = require('path');

// Strictest first. Packs ship .json files with comments or trailing commas for mods that read them.
const GRAMMARS = new Map([
    ['.json', ['json', 'json5']],
    ['.json5', ['json5']],
    ['.snbt', ['snbt']]
]);

const BARE_VALUE = {
    json: /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.$+-])/y,
    json5: /(?:true|false|null|[+-]?(?:Infinity|NaN|0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?))(?![\w.$+-])/y,
    snbt: /[\w.+\-\u221E]+/y
};

const BARE_KEY = {
    json: null,
    json5: /[\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{M}\p{Nd}\p{Pc}$\u200C\u200D]*/yu,
    snbt: BARE_VALUE.snbt
};

const SPACE = {
    json: /\s*/y,
    json5: /(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*/y,
    snbt: /(?:\s|(?:\/\/|#)[^\n]*|\/\*[^]*?\*\/)*/y
};

const TYPED_ARRAY = /\[\s*([BIL])\s*;/iy;

const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' };

/** Reads one text into a canonical string: keys sorted, comments and layout dropped, numbers as written. */
class Reader {
    constructor(text, grammar) {
        this.text = text.replace(/\r\n?/g, '\n');
        this.grammar = grammar;
        this.pos = 0;
    }

    fail(message, at = this.pos) {
        const line = this.text.slice(0, at).split('\n').length;
        throw new SyntaxError(`${message} on line ${line}`);
    }

    match(regex) {
        if (!regex) return null;
        regex.lastIndex = this.pos;
        const found = regex.exec(this.text);
        if (found) this.pos = regex.lastIndex;
        return found;
    }

    skipSpace() {
        this.match(SPACE[this.grammar]);
    }

    atQuote() {
        const char = this.text[this.pos];
        return char === '"' || (char === "'" && this.grammar !== 'json');
    }

    document() {
        this.skipSpace();
        const root = this.value();
        this.skipSpace();
        if (this.pos < this.text.length) this.fail('text after the end');
        return root;
    }

    value() {
        const char = this.text[this.pos];
        if (char === '{') return this.object();
        if (char === '[') return this.array();
        if (this.atQuote()) return JSON.stringify(this.string());
        const bare = this.match(BARE_VALUE[this.grammar]);
        if (!bare) this.fail('expected a value');
        return bare[0];
    }

    object() {
        const entries = new Map();
        this.pos++;
        this.skipSpace();
        while (this.text[this.pos] !== '}') {
            const start = this.pos;
            const bare = this.atQuote() ? null : this.match(BARE_KEY[this.grammar]);
            if (!bare && !this.atQuote()) this.fail('expected a key');
            const key = JSON.stringify(bare ? bare[0] : this.string());
            if (entries.has(key)) this.fail(`duplicate key ${key}`, start);
            this.skipSpace();
            if (this.text[this.pos] !== ':') this.fail(`expected ":" after ${key}`);
            this.pos++;
            this.skipSpace();
            entries.set(key, this.value());
            this.separator('}');
        }
        this.pos++;
        return `{${[...entries].map(([key, value]) => `${key}:${value}`).sort().join()}}`;
    }

    array() {
        const typed = this.grammar === 'snbt' && this.match(TYPED_ARRAY);
        if (!typed) this.pos++;
        const items = [];
        this.skipSpace();
        while (this.text[this.pos] !== ']') {
            items.push(this.value());
            this.separator(']');
        }
        this.pos++;
        return `[${typed ? `${typed[1].toUpperCase()};` : ''}${items.join()}]`;
    }

    /** SNBT from FTB mods puts one entry per line without commas. */
    separator(close) {
        this.skipSpace();
        const comma = this.text[this.pos] === ',';
        if (comma) {
            this.pos++;
            this.skipSpace();
        }
        const closed = this.text[this.pos] === close;
        if (comma && closed && this.grammar === 'json') this.fail('trailing comma');
        if (!comma && !closed && this.grammar !== 'snbt') this.fail(`expected "," or "${close}"`);
    }

    string() {
        const start = this.pos;
        const quote = this.text[this.pos++];
        let out = '';
        for (;;) {
            const char = this.text[this.pos++];
            if (char === quote) return out;
            if (char === undefined || (char === '\n' && this.grammar !== 'snbt')) this.fail('unterminated string', start);
            if (char !== '\\') {
                out += char;
                continue;
            }
            const escaped = this.text[this.pos++];
            const hex = this.match(escaped === 'u' ? /[\da-fA-F]{4}/y : escaped === 'x' ? /[\da-fA-F]{2}/y : null);
            if (hex) out += String.fromCharCode(parseInt(hex[0], 16));
            else out += ESCAPES[escaped] ?? escaped;
        }
    }
}

const read = (text, grammar) => new Reader(text, grammar).document();

function parses(text, grammar) {
    try {
        read(text, grammar);
        return true;
    } catch {
        return false;
    }
}

function grammarsFor(relPath) {
    return GRAMMARS.get(path.extname(String(relPath)).toLowerCase());
}

/**
 * Whether two files hold the same data. Key order, layout and comments do not count.
 * @param {string} first
 * @param {string} second
 * @param {string} relPath Path inside the pack, its extension picks the format.
 * @returns {boolean} False when the format is not one of ours or a file does not parse.
 */
function sameData(first, second, relPath) {
    const grammars = grammarsFor(relPath);
    if (!grammars) return false;
    const loosest = grammars[grammars.length - 1];
    try {
        return read(first, loosest) === read(second, loosest);
    } catch {
        return false;
    }
}

/**
 * Checks that a merged file parses and has no key twice in one object.
 * @param {string} merged
 * @param {string} packFile The pack's own file, which sets the bar: a .json that needs JSON5 there
 *   may need it merged too. When the pack file fails the check itself, nothing is reported, because
 *   falling back to it would lose our edits and gain nothing (a pack ranks.snbt has doubled keys).
 * @param {string} relPath Path inside the pack, its extension picks the format.
 * @returns {string|null} What is wrong, or null when the file is fine or cannot be judged.
 */
function findProblem(merged, packFile, relPath) {
    const grammar = (grammarsFor(relPath) || []).find(name => parses(packFile, name));
    if (!grammar) return null;
    try {
        read(merged, grammar);
        return null;
    } catch (error) {
        return error.message;
    }
}

module.exports = {
    sameData,
    findProblem
};
