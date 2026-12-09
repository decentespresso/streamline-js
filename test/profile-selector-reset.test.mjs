// Reset's version picker: summarizeProfileDiff (the label shown next to each
// row's date) and the strictly-older filter (no offering a later fork as
// something to "revert" to). Both pinned directly from source -- the module
// itself touches document/window at import time, so it can't be imported here.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profileChanges, stepsDiffer } from '../src/modules/profile-version-diff.js';

const source = readFileSync(new URL('../src/modules/profile_selector.js', import.meta.url), 'utf8');

const start = source.indexOf('const DIFF_FIELD_LABELS');
const end = source.indexOf('\nfunction el(');
assert.ok(start >= 0 && end > start, 'summarizeProfileDiff not found in profile_selector.js');
const summarizeProfileDiff = new Function('stepsDiffer', `${source.slice(start, end)}\nreturn summarizeProfileDiff;`)(stepsDiffer);

const step = (extra) => ({ name: 'Step', pump: 'flow', flow: 2, temperature: 93, seconds: 10, ...extra });
const profile = (extra) => ({ title: 'X', target_weight: 36, target_volume: 0, beverage_type: 'espresso', tank_temperature: 0, steps: [step()], ...extra });

test('identical profiles report no changes', () => {
    assert.equal(summarizeProfileDiff(profile(), profile()), 'No changes');
});

test('a different step count is reported by the other version\'s count', () => {
    const other = profile({ steps: [step(), step()] });
    assert.equal(summarizeProfileDiff(profile(), other), '2 steps');
});

test('same step count but different content reports how many steps changed', () => {
    const other = profile({ steps: [step({ flow: 3 })] });
    assert.equal(summarizeProfileDiff(profile(), other), '1 step changed');
});

test('an execution field difference is named', () => {
    const other = profile({ target_weight: 30 });
    assert.equal(summarizeProfileDiff(profile(), other), 'target weight');
});

test('multiple differences are joined in one line', () => {
    const other = profile({ target_weight: 30, beverage_type: 'pourover', steps: [step({ flow: 3 })] });
    assert.equal(summarizeProfileDiff(profile(), other), '1 step changed, target weight, beverage type');
});

test('a title-only rename is not reported -- execution fields only', () => {
    const other = profile({ title: 'Renamed' });
    assert.equal(summarizeProfileDiff(profile(), other), 'No changes');
});

test('missing either side returns an empty string rather than throwing', () => {
    assert.equal(summarizeProfileDiff(null, profile()), '');
    assert.equal(summarizeProfileDiff(profile(), null), '');
});

// ── Strictly-older filter ────────────────────────────────────────────────────
// /lineage returns the whole chain -- parents AND children -- so the Reset
// handler must exclude anything not strictly older than the current record,
// or a later fork could be offered as something to "revert" to.
const handlerStart = source.indexOf('// /lineage returns the whole chain');
const handlerEnd = source.indexOf('if (!versions.length)', handlerStart);
assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'the strictly-older version filter not found in profile_selector.js');
const filterSrc = source.slice(handlerStart, handlerEnd);
assert.ok(/new Date\(r\.createdAt\) < currentCreatedAt/.test(filterSrc),
    'lineage entries must be filtered to strictly older than the current record');

const rec = (id, createdAt) => ({ id, createdAt, profile: { title: id } });
const filterVersions = (lineage, selectedProfileKey, profileRecord) => {
    const currentCreatedAt = new Date(profileRecord.createdAt);
    return lineage
        .filter(r => r.id !== selectedProfileKey && r.profile && new Date(r.createdAt) < currentCreatedAt)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
};

test('a later fork is excluded, not offered as a revert target', () => {
    const current = rec('cur', '2026-06-01T00:00:00Z');
    const older = rec('old', '2026-01-01T00:00:00Z');
    const newer = rec('new', '2026-09-01T00:00:00Z');
    const versions = filterVersions([current, older, newer], 'cur', current);
    assert.deepEqual(versions.map(v => v.id), ['old']);
});

test('with only older entries, the newest-first order is kept', () => {
    const current = rec('cur', '2026-06-01T00:00:00Z');
    const a = rec('a', '2026-01-01T00:00:00Z');
    const b = rec('b', '2026-03-01T00:00:00Z');
    const versions = filterVersions([current, a, b], 'cur', current);
    assert.deepEqual(versions.map(v => v.id), ['b', 'a']);
});

console.log('profile-selector-reset: all assertions passed');

test('changes name each changed step field with its current and restored value', () => {
    const current = profile({ steps: [step({ name: 'Pour', pump: 'pressure', pressure: 9, seconds: 30 })] });
    const older = profile({ target_weight: 40, steps: [step({ name: 'Pour', pump: 'pressure', pressure: 8, seconds: 25 })] });
    assert.deepEqual(profileChanges(current, older), {
        steps: [{ index: 0, name: 'Pour', status: 'changed', fields: [
            { label: 'Pressure', from: '9 bar', to: '8 bar' },
            { label: 'Time', from: '30 s', to: '25 s' },
        ] }],
        profile: [{ label: 'Stop at weight', from: '36 g', to: '40 g' }],
    });
});

test('changes report added and removed steps and format exit and limiter', () => {
    const current = profile({ steps: [step({ exit: { type: 'flow', condition: 'over', value: 2.5 } }), step({ name: 'Decline' })] });
    const older = profile({ steps: [step({ exit: null, limiter: { value: 8.6, range: 0.6 } })] });
    const { steps } = profileChanges(current, older);
    assert.deepEqual(steps[0].fields, [
        { label: 'Exit', from: 'flow over 2.5 ml/s', to: 'None' },
        { label: 'Limit', from: 'None', to: '8.6 (range 0.6)' },
    ]);
    assert.deepEqual(steps[1], { index: 1, name: 'Decline', status: 'removed', fields: [] });
    assert.equal(profileChanges(older, current).steps[1].status, 'added');
});

test('a title-only difference, a zero limiter, or a missing side, lists nothing', () => {
    const none = { steps: [], profile: [] };
    assert.deepEqual(profileChanges(profile(), profile({ title: 'Renamed' })), none);
    assert.deepEqual(profileChanges(null, profile()), none);
    assert.deepEqual(profileChanges(profile(), profile({ steps: [step({ limiter: { value: 0, range: 0.6 } })] })), none);
});

// ── Reset's version dialog (promptVersionRestore) ───────────────────────────
// Driven for real in a DOM stub, with the module's own el() helper: the dialog
// resolves a Promise, so a selection that never reaches it (or a Cancel that
// resolves the selected version anyway) silently restores the wrong profile.
// The editor once carried a dead copy of this; only the selector's is live.

const elSrc = source.match(/function el\(tag, className, text\) \{[\s\S]*?\n\}/)?.[0];
const promptSrc = source.match(/function promptVersionRestore\(versions, currentProfile\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(elSrc && promptSrc, 'el/promptVersionRestore not found in profile_selector.js');

function makeDom() {
    const body = { children: [], appendChild(node) { this.children.push(node); return node; } };
    const create = (tag) => {
        const node = {
            tag, className: '', textContent: '', style: {}, children: [], attrs: {}, listeners: {}, scrollTop: 0,
            appendChild(child) { this.children.push(child); return child; },
            append(...kids) { this.children.push(...kids); },
            replaceChildren(...kids) { this.children = kids; },
            setAttribute(k, v) { this.attrs[k] = v; },
            addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
            fire(ev, event = {}) { (this.listeners[ev] || []).forEach(fn => fn(event)); },
            remove() { this.removed = true; },
            close() { this.closed = true; },
            showModal() { this.open = true; },
        };
        return node;
    };
    return { document: { createElement: create, body }, body };
}

function openDialog(versions, currentProfile = { title: 'Current' }) {
    const { document, body } = makeDom();
    const detailCalls = [];
    const run = new Function('document', 'getTranslation', 'translateProfileTitle', 'formatVersionDate',
        'summarizeProfileDiff', 'renderVersionDetail', 'VERSION_ROW_IDLE', 'VERSION_ROW_SELECTED',
        `${elSrc}\n${promptSrc}\nreturn promptVersionRestore;`)(
        document, (k) => k, (t) => t, () => ({ day: '1 Jul', time: '10:00' }),
        () => '1 step changed', (...args) => detailCalls.push(args), 'IDLE', 'SELECTED');
    const promise = run(versions, currentProfile);
    const dlg = body.children[0];
    const [, dialogBody, footer] = dlg.children[0].children;
    const rows = dialogBody.children[0].children;
    const [cancelBtn, confirmBtn] = footer.children;
    return { promise, dlg, rows, cancelBtn, confirmBtn, detailCalls };
}

const VERSIONS = [
    { id: 'v1', createdAt: '2026-07-01T10:00:00Z', profile: { title: 'Current' } },
    { id: 'v2', createdAt: '2026-07-20T10:00:00Z', profile: { title: 'Older name' } },
];

test('the dialog opens with one row per version and the newest preselected', async () => {
    const d = openDialog(VERSIONS);
    assert.equal(d.rows.length, 2);
    assert.equal(d.rows[0].attrs['aria-selected'], 'true');
    assert.equal(d.rows[1].attrs['aria-selected'], 'false');
    assert.equal(d.rows[0].className, 'SELECTED');
    assert.equal(d.detailCalls.length, 1, 'the detail pane is painted for the preselected version');
    d.cancelBtn.fire('click');
    assert.equal(await d.promise, null);
});

test('selecting a row moves the selection and repaints the detail pane', async () => {
    const d = openDialog(VERSIONS);
    d.rows[1].fire('click');
    assert.equal(d.rows[0].attrs['aria-selected'], 'false');
    assert.equal(d.rows[1].attrs['aria-selected'], 'true');
    assert.equal(d.rows[1].className, 'SELECTED');
    assert.equal(d.detailCalls.length, 2);
    assert.equal(d.detailCalls[1][2], VERSIONS[1], 'the detail pane is painted for the row just clicked');
    d.cancelBtn.fire('click');
    await d.promise;
});

test('Confirm resolves the selected version, not the one it opened on', async () => {
    const d = openDialog(VERSIONS);
    d.rows[1].fire('click');
    d.confirmBtn.fire('click');
    assert.equal(await d.promise, VERSIONS[1]);
    assert.ok(d.dlg.closed && d.dlg.removed, 'the dialog is closed and detached once it resolves');
});

test('Cancel resolves null even with a selection made', async () => {
    const d = openDialog(VERSIONS);
    d.rows[1].fire('click');
    d.cancelBtn.fire('click');
    assert.equal(await d.promise, null);
});

test('Esc resolves null and does not let the dialog close itself first', async () => {
    const d = openDialog(VERSIONS);
    let defaultPrevented = false;
    d.dlg.fire('cancel', { preventDefault: () => { defaultPrevented = true; } });
    assert.equal(await d.promise, null);
    assert.ok(defaultPrevented, 'the native cancel must be preventDefault()ed so done() owns the resolve');
});

test('a version title is rendered as text, never as markup', async () => {
    const xss = '<img src=x onerror=alert(1)>';
    const d = openDialog([{ id: 'v1', createdAt: '2026-07-01T10:00:00Z', profile: { title: xss } }]);
    const titleLine = d.rows[0].children[1];
    assert.equal(titleLine.textContent, xss, 'the title goes in through textContent');
    assert.equal(titleLine.innerHTML, undefined, 'nothing in the row path sets innerHTML');
    assert.doesNotMatch(promptSrc, /innerHTML/);
    assert.doesNotMatch(elSrc, /innerHTML/);
    d.cancelBtn.fire('click');
    await d.promise;
});

test('a version carrying the current title adds no redundant title line', async () => {
    const d = openDialog(VERSIONS);
    assert.equal(d.rows[0].children.length, 2, 'same title: stamp + diff summary only');
    assert.equal(d.rows[1].children.length, 3, 'different title: stamp + title + diff summary');
    d.cancelBtn.fire('click');
    await d.promise;
});
