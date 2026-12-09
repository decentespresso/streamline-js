import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const source = readFileSync(new URL('../src/modules/profileManager.js', import.meta.url), 'utf8');
const match = source.match(/export async function resolveImportedProfile\(profileId\) \{[\s\S]*?\r?\n\}/);
assert.ok(match);

function makeResolver({ getProfiles, updateProfileVisibility, availableProfiles }) {
    return new Function(
        'getProfiles', 'updateProfileVisibility', 'setSetting', 'availableProfiles', 'PROFILES_CACHE_KEY',
        `${match[0].replace('export ', '')}\nreturn resolveImportedProfile;`,
    )(getProfiles, updateProfileVisibility, async () => {}, availableProfiles, 'available-profiles-cache');
}

test('an already-visible profile already in the cache is returned as-is, no REST calls', async () => {
    const record = { id: 'p1', visibility: 'visible', profile: { title: 'Existing' } };
    const availableProfiles = { p1: record };
    const resolve = makeResolver({
        getProfiles: async () => { throw new Error('should not be called'); },
        updateProfileVisibility: async () => { throw new Error('should not be called'); },
        availableProfiles,
    });

    const result = await resolve('p1');
    assert.equal(result, record);
});

test('a dedup hit on a hidden profile is restored to visible', async () => {
    const hidden = { id: 'p1', visibility: 'hidden', profile: { title: 'Superseded' } };
    const restored = { ...hidden, visibility: 'visible' };
    const availableProfiles = {};
    let restoredId, restoredTo;
    const resolve = makeResolver({
        getProfiles: async () => [hidden],
        updateProfileVisibility: async (id, visibility) => { restoredId = id; restoredTo = visibility; return restored; },
        availableProfiles,
    });

    const result = await resolve('p1');
    assert.equal(restoredId, 'p1');
    assert.equal(restoredTo, 'visible');
    assert.equal(result, restored);
    assert.equal(availableProfiles.p1, restored);
});

test('a dedup hit on a soft-deleted profile is restored to visible', async () => {
    const deleted = { id: 'p1', visibility: 'deleted', profile: { title: 'Removed' } };
    const restored = { ...deleted, visibility: 'visible' };
    const availableProfiles = {};
    const resolve = makeResolver({
        getProfiles: async () => [deleted],
        updateProfileVisibility: async () => restored,
        availableProfiles,
    });

    const result = await resolve('p1');
    assert.equal(result, restored);
});

test('a profile id absent from the full record list resolves to null', async () => {
    const availableProfiles = {};
    const resolve = makeResolver({
        getProfiles: async () => [{ id: 'other', visibility: 'visible', profile: {} }],
        updateProfileVisibility: async () => { throw new Error('should not be called'); },
        availableProfiles,
    });

    const result = await resolve('missing');
    assert.equal(result, null);
});

test('a visible record missing only from the in-memory cache is adopted without a visibility write', async () => {
    const record = { id: 'p1', visibility: 'visible', profile: { title: 'Fine' } };
    const availableProfiles = {};
    const resolve = makeResolver({
        getProfiles: async () => [record],
        updateProfileVisibility: async () => { throw new Error('should not be called'); },
        availableProfiles,
    });

    const result = await resolve('p1');
    assert.equal(result, record);
    assert.equal(availableProfiles.p1, record);
});

// ─── Visualizer share-code import failures ──────────────────────────────────
// callPluginEndpoint throws on any non-2xx, so the editor's `if
// (!result.success)` branch — the one carrying the "log in to Visualizer" hint
// — could never run: the user got api.js's raw diagnostic envelope ("Failed to
// call plugin endpoint visualizer/import. Status: 400, Body: {…}") instead.
// Lifted from the real source: profile_editor.js touches the DOM at import time.
const editorSource = readFileSync(new URL('../src/modules/profile_editor.js', import.meta.url), 'utf8');
const failureTextMatch = editorSource.match(/function shareImportFailureText\([\s\S]*?\r?\n\}/);
const failureMessageMatch = editorSource.match(/function pluginFailureMessage\([\s\S]*?\r?\n\}/);
assert.ok(failureTextMatch, 'shareImportFailureText not found in profile_editor.js');
assert.ok(failureMessageMatch, 'pluginFailureMessage not found in profile_editor.js');
const shareImportFailureText = new Function(`${failureTextMatch[0]}\nreturn shareImportFailureText;`)();
const pluginFailureMessage = new Function(`${failureMessageMatch[0]}\nreturn pluginFailureMessage;`)();

const LOGIN_HINT = ' — Go to Settings → Extensions → Visualizer to log in.';

test('a credentials failure keeps the hint that says where to log in', () => {
    const thrown = Object.assign(new Error('Visualizer credentials rejected'),
        { status: 400, pluginMessage: 'Visualizer credentials rejected' });
    assert.equal(
        shareImportFailureText(pluginFailureMessage(thrown), thrown.status),
        `Visualizer credentials rejected${LOGIN_HINT}`);
});

test('a 401/403 earns the login hint even when the plugin said nothing useful', () => {
    for (const status of [401, 403]) {
        const thrown = Object.assign(new Error('envelope'), { status, pluginMessage: null });
        assert.equal(shareImportFailureText(pluginFailureMessage(thrown), status), `Import failed${LOGIN_HINT}`);
    }
});

test('the raw diagnostic envelope never reaches the user', () => {
    const thrown = Object.assign(
        new Error('Failed to call plugin endpoint visualizer.reaplugin/import. Status: 400, Body: {"shareCode":"ABCD"}'),
        { status: 400, pluginMessage: null });
    assert.equal(shareImportFailureText(pluginFailureMessage(thrown), thrown.status), 'Import failed');
});

test('an unknown share code is reported in the plugin\'s own words, with no login hint', () => {
    const thrown = Object.assign(new Error('Share code not found'), { status: 404, pluginMessage: 'Share code not found' });
    assert.equal(shareImportFailureText(pluginFailureMessage(thrown), thrown.status), 'Share code not found');
});

test('an error with no status at all is the editor\'s own, so its message stands', () => {
    const thrown = new Error('Profile not found after import');
    assert.equal(shareImportFailureText(pluginFailureMessage(thrown), thrown.status), 'Profile not found after import');
    // A dead network throws a bare TypeError with no status and no message
    // worth showing — the ellipsis-free fallback covers it.
    assert.equal(shareImportFailureText(pluginFailureMessage(new TypeError('')), undefined), 'Import failed');
});

test('a 200 envelope that reports failure goes through the same wording', () => {
    assert.equal(shareImportFailureText('Login required'), `Login required${LOGIN_HINT}`);
    assert.equal(shareImportFailureText(undefined), 'Import failed');
});

test('plugin-supplied text is set as text, never as markup', () => {
    // AGENTS.md: untrusted text is never injected as HTML. The status line used
    // to take innerHTML, so a plugin message could carry markup into the page.
    const shareBlock = editorSource.slice(
        editorSource.indexOf('shareImportBtn.addEventListener'),
        editorSource.indexOf('shareRow.appendChild(shareInput);'));
    assert.ok(shareBlock.length > 0, 'share import handler not found');
    assert.match(shareBlock, /shareStatus\.textContent = shareImportFailureText/);
    // The only innerHTML left is the app's own "no Visualizer account" hint,
    // a constant with no interpolation in it. Anything the plugin or the
    // server supplies goes through textContent.
    const innerHtmlWrites = shareBlock.match(/shareStatus\.innerHTML = [^\n]*/g) || [];
    assert.equal(innerHtmlWrites.length, 1);
    assert.match(innerHtmlWrites[0], /^shareStatus\.innerHTML = '[^$`]*';$/);
});
