import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseProfileFile, UNSUPPORTED_PROFILE_FILE } from '../src/modules/tcl-profile.js';

const tclText = readFileSync(new URL('./fixtures/visualizer-profile.tcl', import.meta.url), 'utf8');
const simpleTclText = readFileSync(new URL('./fixtures/de1app-simple-pressure.tcl', import.meta.url), 'utf8');

const jsonProfile = {
    title: 'Some JSON Profile',
    author: 'Decaid',
    notes: '',
    beverage_type: 'espresso',
    steps: [{ name: 'preinfusion', pressure: 3, seconds: 10, temperature: 92, transition: 'fast', pump: 'pressure', sensor: 'coffee' }],
    version: '2',
    target_volume: 0,
    target_weight: 36,
    target_volume_count_start: 0,
    tank_temperature: 0,
};
const jsonText = JSON.stringify(jsonProfile);

test('a .tcl file is parsed as Tcl and converted to the JSON profile shape', () => {
    const parsed = parseProfileFile('Londinium.tcl', tclText);
    assert.equal(parsed.version, '2');
    assert.ok(parsed.title);
    assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0);
});

test('an uppercase .TCL extension is still routed to the Tcl parser', () => {
    const parsed = parseProfileFile('LONDINIUM.TCL', tclText);
    assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0);
});

test('a .json file is parsed as JSON', () => {
    const parsed = parseProfileFile('profile.json', jsonText);
    assert.equal(parsed.title, 'Some JSON Profile');
});

test('an extensionless Tcl file is sniffed from its content', () => {
    const parsed = parseProfileFile('download', tclText);
    assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0);
});

test('an extensionless JSON file is sniffed from its content', () => {
    const parsed = parseProfileFile('download', jsonText);
    assert.equal(parsed.title, 'Some JSON Profile');
});

test('a Tcl profile saved with a misleading .txt name is still parsed as Tcl', () => {
    const parsed = parseProfileFile('Londinium.tcl.txt', tclText);
    assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0);
});

test('a missing file name falls back to the content sniff', () => {
    assert.equal(parseProfileFile(undefined, jsonText).title, 'Some JSON Profile');
    assert.ok(parseProfileFile(undefined, tclText).steps.length > 0);
});

test('a .json name wins over the sniff, so a mislabelled file reports a JSON error', () => {
    assert.throws(() => parseProfileFile('profile.json', tclText), SyntaxError);
});

test('a picked file that is neither format is rejected with the uploadable-types reminder', () => {
    const cases = [
        ['shot.png', '\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'],
        ['notes.txt', 'just some prose about espresso'],
        ['readme.md', '# Espresso notes\n\nsome text'],
        ['screenshot', 'JFIF binary-ish bytes'],
    ];
    for (const [name, body] of cases) {
        assert.throws(() => parseProfileFile(name, body), { message: UNSUPPORTED_PROFILE_FILE }, name);
    }
});

test('a name that states the format keeps its own parser error, not the reminder', () => {
    assert.throws(() => parseProfileFile('profile.json', '{"title": "Half a pro'), SyntaxError);
    assert.throws(() => parseProfileFile('empty.tcl', ''), (err) => {
        assert.notEqual(err.message, UNSUPPORTED_PROFILE_FILE);
        return /empty/i.test(err.message);
    });
});

test('a real Tcl profile is never mistaken for an unsupported file', () => {
    for (const name of ['Londinium.tcl', 'download', 'profile.tcl']) {
        assert.doesNotThrow(() => parseProfileFile(name, tclText), name);
        assert.doesNotThrow(() => parseProfileFile(name, simpleTclText), name);
    }
});

test('a .tcl file with profile keys but no steps keeps its specific parser error', () => {
    assert.throws(() => parseProfileFile('broken.tcl', 'profile_title {No Steps}\nauthor JW\n'),
        (err) => err.message !== UNSUPPORTED_PROFILE_FILE && /advanced_shot/.test(err.message));
});
