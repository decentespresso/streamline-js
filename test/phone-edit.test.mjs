import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPhoneEditUrl, deliverQueuedEdit, isQueuedEdit, queuedEditReplacesHeld } from '../src/modules/phone-edit-link.js';
import { isCompanionPage } from '../src/modules/settingsSync.js';
import { compareProfiles, profileVersions } from '../src/phone/profile-versions.js';
import { formatValue, parseTypedNumber, riverSegments } from '../src/phone/shot-river.js';

const now = Date.parse('2026-12-31T10:00:00');
const queued = { from: 'profile:a', to: 'profile:b', queued: true, loaded: false, at: '2026-12-31T09:59:00' };

const harness = (edit, result) => {
    const writes = [];
    const loads = [];
    return {
        writes,
        loads,
        run: () => deliverQueuedEdit({
            read: async () => edit,
            write: async value => { writes.push(value); },
            load: async value => { loads.push(value); return result; },
            now,
        }),
    };
};

test('phone link points at the page the tablet is served from', () => {
    assert.equal(
        buildPhoneEditUrl({ host: '192.168.1.20', port: '25261', profileId: 'profile:ab&c' }),
        'http://192.168.1.20:25261/edit.html?profile=profile%3Aab%26c');
    assert.equal(buildPhoneEditUrl({ host: '10.0.0.2', port: '', profileId: 'new' }), 'http://10.0.0.2/edit.html?profile=new');
    assert.equal(buildPhoneEditUrl({ host: null, port: '1', profileId: 'x' }), null);
});

test('a queued edit goes stale instead of replacing a later profile choice', () => {
    assert.equal(isQueuedEdit(queued, now), true);
    assert.equal(isQueuedEdit({ ...queued, at: '2026-12-31T09:49:00' }, now), false);
    assert.equal(isQueuedEdit({ ...queued, queued: false }, now), false);
    assert.equal(isQueuedEdit(null, now), false);
});

test('a queued edit is cleared only once the machine has it', async () => {
    const sent = harness(queued, 'sent');
    assert.equal(await sent.run(), 'sent');
    assert.deepEqual(sent.writes, [{ ...queued, queued: false, loaded: true }]);

    const replaced = harness(queued, 'replaced');
    assert.equal(await replaced.run(), 'replaced');
    assert.deepEqual(replaced.writes, [{ ...queued, queued: false, loaded: false }]);

    for (const result of ['queued', 'failed']) {
        const waiting = harness(queued, result);
        assert.equal(await waiting.run(), result);
        assert.deepEqual(waiting.writes, []);
    }

    const nothing = harness(null, 'sent');
    assert.equal(await nothing.run(), 'idle');
    assert.deepEqual(nothing.loads, []);
});

test('the last profile picked during a shot wins, on whichever device', () => {
    const savedAt = Date.parse(queued.at);
    assert.equal(queuedEditReplacesHeld(queued, savedAt - 1000, now), true);
    assert.equal(queuedEditReplacesHeld(queued, savedAt + 1000, now), false);
    assert.equal(queuedEditReplacesHeld({ ...queued, queued: false }, savedAt - 1000, now), false);
    assert.equal(queuedEditReplacesHeld(null, savedAt, now), false);
});

test('each step starts where the previous one ended', () => {
    const [first, second] = riverSegments([
        { pump: 'pressure', pressure: '6', transition: 'fast', seconds: '10' },
        { pump: 'flow', flow: 3, transition: 'smooth', seconds: 0, limiter: { value: 9 } },
    ]);
    assert.ok(first.line.startsWith('M0 0C'));
    assert.ok(first.line.endsWith('L50 100'));
    assert.equal(first.grip.x, 50);
    assert.equal(second.line, 'M50 0L25 100');
    assert.equal(second.seconds, 1);
    assert.equal(second.limit, 9);
});

test('targets above the usual range widen the scale instead of leaving the page', () => {
    const segments = riverSegments([{ pump: 'flow', flow: 16, seconds: 5 }, { pump: 'pressure', pressure: 8, seconds: 5 }]);
    assert.equal(segments[0].grip.x, 100);
    assert.equal(segments[1].grip.x, 50);
});

test('typed numbers accept a decimal comma and refuse text', () => {
    assert.equal(parseTypedNumber(' 8,5 '), 8.5);
    assert.equal(parseTypedNumber('abc'), null);
    assert.equal(parseTypedNumber(''), null);
    assert.equal(formatValue({ min: 0, max: 12, step: 0.1 }, 9), '9.0');
});

test('only the phone page is kept from syncing its own settings to the tablet', () => {
    const rootOf = file => {
        const tag = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').match(/<html[^>]*>/)[0];
        return { hasAttribute: name => tag.includes(` ${name}`) };
    };
    assert.equal(isCompanionPage(rootOf('edit.html')), true);
    assert.equal(isCompanionPage(rootOf('index.html')), false);
});

const record = (id, parentId, visibility, day) => ({ id, parentId, visibility, createdAt: `2026-12-${day}T08:00:00` });
const library = (...records) => Object.fromEntries(records.map(entry => [entry.id, entry]));
const ids = versions => versions.map(version => version.id);

test('history lists the overwritten versions of a profile, newest first', () => {
    const profiles = library(record('v1', null, 'hidden', 10), record('v2', 'v1', 'hidden', 11), record('v3', 'v2', 'visible', 12));
    assert.deepEqual(ids(profileVersions(profiles, 'v3')), ['v3', 'v2', 'v1']);
    assert.deepEqual(profileVersions(profiles, 'missing'), []);
});

test('versions left behind by a restore stay in the history', () => {
    const restored = library(record('v1', null, 'visible', 10), record('v2', 'v1', 'hidden', 11), record('v3', 'v2', 'hidden', 12));
    assert.deepEqual(ids(profileVersions(restored, 'v1')), ['v3', 'v2', 'v1']);

    const editedAgain = library(record('v1', null, 'hidden', 10), record('v2', 'v1', 'hidden', 11), record('v3', 'v2', 'hidden', 12),
        record('v4', 'v1', 'visible', 13));
    assert.deepEqual(ids(profileVersions(editedAgain, 'v4')), ['v4', 'v3', 'v2', 'v1']);
});

test('history stops where another profile in the library begins', () => {
    const profiles = library(record('a1', null, 'hidden', 10), record('a2', 'a1', 'visible', 11),
        record('b1', 'a2', 'hidden', 12), record('b2', 'b1', 'visible', 13));
    assert.deepEqual(ids(profileVersions(profiles, 'b2')), ['b2', 'b1']);
    assert.deepEqual(ids(profileVersions(profiles, 'a2')), ['a2', 'a1']);
});

const flowStep = (name, flow, extra = {}) => ({ name, pump: 'flow', flow, seconds: 10, temperature: 90, limiter: null, exit: null, ...extra });
const outline = groups => groups.map(({ step, status, changes }) => [step?.name ?? null, status, changes.map(change => change.field)]);

test('an inserted step does not mark every later step as changed', () => {
    const current = { steps: [flowStep('Fill', 4), flowStep('Soak', 0), flowStep('Pour', 2), flowStep('Fade', 1)] };
    const version = { steps: [flowStep('Fill', 4), flowStep('Pour', 2.5), flowStep('Fade', 1)] };
    assert.deepEqual(outline(compareProfiles(current, version)), [['Soak', 'removed', ['flow', 'seconds']], ['Pour', 'changed', ['flow']]]);
    assert.deepEqual(outline(compareProfiles(version, current)), [['Soak', 'added', ['flow', 'seconds']], ['Pour', 'changed', ['flow']]]);
});

test('a renamed step is compared with the step it replaced', () => {
    const current = { steps: [flowStep('Fill', 4), flowStep('Pour', 2)], target_weight: 36 };
    const version = { steps: [flowStep('Wet', 4), flowStep('Pour', 2)], target_weight: 40 };
    assert.deepEqual(compareProfiles(current, version).map(group => group.changes), [
        [{ field: 'name', from: 'Fill', to: 'Wet' }],
        [{ field: 'target_weight', from: 36, to: 40 }],
    ]);
    assert.deepEqual(compareProfiles(current, current), []);
});
