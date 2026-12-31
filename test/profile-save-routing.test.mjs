// Save routing for the tablet editor and the phone page (src/modules/profile-save.js),
// run against an in-memory store that dedups by content the way Decaid does.
//   1. A brand-new profile arrives as a stub record with id null, so treating
//      the record itself as the source made an untouched new profile look
//      "unchanged" and Save silently dropped it.
//   2. Comparing the editor's normalised copy against the raw source made any
//      profile still carrying legacy fields fork itself on a no-op Save.
//   3. SAVE always replaces the source record; SAVE AS NEW always mints a
//      separate one and leaves the source alone.
// Run: node test/profile-save-routing.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import {
    classifySavedRecord, deepCopy, newProfileTemplate, normalizeLegacySteps,
} from '../src/modules/profile-edit-rules.js';
import { SAVE_REFUSALS, saveEditedProfile } from '../src/modules/profile-save.js';

const contentKey = ({ title, author, notes, ...execution }) => JSON.stringify(normalizeLegacySteps(deepCopy(execution)));

function fakeStore(records = [], overrides = {}) {
    const calls = [];
    const server = new Map(records.filter(r => r?.id && !r.isDraft).map(r => [r.id, { visibility: 'visible', ...r }]));
    const profiles = {};
    for (const r of records) if (r?.id && r.visibility !== 'deleted') profiles[r.id] = server.get(r.id) ?? r;
    let minted = 0;
    return {
        calls, server, profiles, overrides,
        async createProfile(profile, parentId) {
            calls.push(['create', parentId]);
            const twin = [...server.values()].find(r => contentKey(r.profile) === contentKey(profile));
            if (twin) return { ...twin };
            const record = { id: `profile:new${++minted}`, profile: deepCopy(profile), parentId, visibility: 'visible', isDefault: false };
            server.set(record.id, record);
            return { ...record };
        },
        async updateProfile(id, profile) {
            calls.push(['update', id]);
            const record = { ...server.get(id), profile: deepCopy(profile) };
            server.set(id, record);
            return { ...record };
        },
        async setVisibility(id, visibility) {
            calls.push([visibility, id]);
            const record = { ...server.get(id), visibility };
            server.set(id, record);
            return { ...record };
        },
        async remapFavorite(from, to) { calls.push(['remap', from, to]); },
        uniqueTitle: (title, excludeId) => (Object.entries(profiles)
            .some(([id, r]) => id !== excludeId && r.profile.title === title) ? `${title} (2)` : title),
        async updateDraft({ draftId, profile, parentId }) {
            calls.push(['draft', draftId]);
            return { id: draftId, profile: deepCopy(profile), parentId, isDraft: true };
        },
        async deleteDraft(id) { calls.push(['delete-draft', id]); delete profiles[id]; },
        async ensureOverrides() {},
        getOverride: id => overrides[id] ?? null,
        async saveOverride(id, fields) { overrides[id] = { ...overrides[id], ...fields }; return overrides[id]; },
        async clearOverride(id) { delete overrides[id]; },
    };
}

async function route(record, edited, untouchedTemplate = false, asNew = false) {
    const source = record?.id ? record : null;
    const store = fakeStore([source]);
    const { refusal } = await saveEditedProfile({ source, profile: deepCopy(edited), asNew, untouchedTemplate }, store);
    if (refusal === SAVE_REFUSALS.blocked) return 'blocked';
    if (refusal) return refusal.key;
    const kinds = store.calls.map(([kind]) => kind);
    if (kinds.includes('hidden')) return 'overwrite';
    if (kinds.includes('create')) return 'post-new';
    return kinds.includes('update') ? 'put-metadata' : 'noop';
}

// A step shaped like the editor emits it, plus the legacy off-pump key the
// source record still carries.
const flowStep = extra => ({
    name: 'Preinfusion', pump: 'flow', flow: 2, temperature: 93, seconds: 10,
    exit: { type: 'pressure', condition: 'over', value: 4 },
    limiter: { value: 4, range: 0.6 }, ...extra,
});
const mkProfile = (title, steps) => ({ title, version: '2', author: '', notes: '', steps });

// The editor's view of a profile: what initializeProfileEditor built from it.
const asEdited = record => normalizeLegacySteps(deepCopy(record.profile));

// ── 1. New profile, untouched: blocked, and blocked by the baseline ─────────
// Not by the stub-as-source path — that one silently navigated away and lost
// the profile. Here the user stays on the editor and gets told to rename.
const stub = { id: null, profile: mkProfile('New Profile', [flowStep()]) };
assert.strictEqual(await route(stub, asEdited(stub), true), SAVE_REFUSALS['needs-name'].key,
    'saving the untouched Add Profile template must prompt, not create a stock "New Profile"');

// ── 2. New profile, edited but never renamed: a plain POST ──────────────────
const stubEdited = asEdited(stub);
stubEdited.steps[0].temperature = 95;
assert.strictEqual(await route(stub, stubEdited), 'post-new',
    'a new profile keeping its default title must not take the hide-then-POST overwrite path');

// Renaming alone is enough to get a new profile saved.
const stubRenamed = asEdited(stub);
stubRenamed.title = 'Morning blend';
assert.strictEqual(await route(stub, stubRenamed), 'post-new',
    'renaming the template is the minimum change that makes Save work');

// ── 2b. Uploaded file, saved verbatim: must save ────────────────────────────
// Upload Local File resets the baseline and passes no source record, so the
// template check has to be skipped or saving an upload as-is would be blocked.
const uploaded = mkProfile('Londinium', [flowStep({ pressure: 9 })]);
assert.strictEqual(await route(null, uploaded), 'post-new',
    'an uploaded profile saved verbatim must be created — saving it as-is is the point');

// ── 3. Legacy profile opened and saved untouched: no-op, no fork ─────────────
// The source carries `pressure` on a flow step; the editor's copy drops it.
const legacy = { id: 'abc', profile: mkProfile('Londinium', [flowStep({ pressure: 9 })]) };
assert.strictEqual(await route(legacy, asEdited(legacy)), 'noop',
    'a legacy field the editor strips on load must not read as an execution change');

const legacyDefault = { id: 'def', isDefault: true, profile: deepCopy(legacy.profile) };
assert.strictEqual(await route(legacyDefault, asEdited(legacyDefault)), 'noop',
    'opening a stock default and saving it untouched must not fork it');

// ── 4. Real edits still route as before ─────────────────────────────────────
const edited = asEdited(legacy);
edited.steps[0].flow = 3;
assert.strictEqual(await route(legacy, edited), 'overwrite',
    'a real execution change on a user profile hides the old record and POSTs');

// A record's id is the hash of its execution fields only, so a rename with no
// execution change cannot mint a second record: POST would hit the server's
// content dedup and come back as the untouched original, losing the new name.
const renamed = asEdited(legacy);
renamed.title = 'Londinium v2';
assert.strictEqual(await route(legacy, renamed), 'put-metadata',
    'a rename with no execution change must PUT in place — POST dedups and drops the new name');

// ── 5. SAVE always overwrites in place, whatever changed — titleChanged no
//      longer routes to a fork on its own. This is the behavior the SAVE AS
//      NEW button exists to offer an alternative to. ──────────────────────
const renamedAndEdited = asEdited(legacy);
renamedAndEdited.title = 'Londinium v2';
renamedAndEdited.steps[0].flow = 3;
assert.strictEqual(await route(legacy, renamedAndEdited), 'overwrite',
    'plain SAVE overwrites the same record even when the title changed too');

// ── 6. SAVE AS NEW is the explicit fork, and only it reaches 'post-new' for
//      an existing (non-default) source. ───────────────────────────────────
assert.strictEqual(await route(legacy, renamedAndEdited, false, true), 'post-new',
    'SAVE AS NEW mints a separate record for the same edit that SAVE overwrites in place');

// The core contrast: identical edit, identical source — only the button
// pressed decides fork vs overwrite.
assert.notStrictEqual(
    await route(legacy, renamedAndEdited),
    await route(legacy, renamedAndEdited, false, true),
    'SAVE and SAVE AS NEW must differ once the title has changed'
);

// SAVE AS NEW with no execution change can't mint a genuinely separate record
// either — POST would dedup back to the same source by content hash and
// silently drop the new title, same hazard as the default-rename case below.
assert.strictEqual(await route(legacy, renamed, false, true), 'blocked',
    'Save As New with only a rename has nowhere to go — POST would dedup back to the source');

// Defaults reject PUT server-side and dedup on POST, so a rename-only save of a
// stock default has nowhere to go — it must say so, not report a phantom save.
assert.strictEqual(await route(legacyDefault, { ...asEdited(legacyDefault), title: 'My Londinium' }),
    'blocked',
    'renaming a default without changing it must be reported, not silently deduped away');
assert.strictEqual(await route(legacyDefault, { ...asEdited(legacyDefault), title: 'My Londinium' }, false, true),
    'blocked',
    'Save As New on an unmodified default is blocked the same way SAVE is');

const renoted = asEdited(legacy);
renoted.notes = 'pulled 18g in';
assert.strictEqual(await route(legacy, renoted), 'put-metadata',
    'a presentation-only change keeps the id');

const forked = asEdited(legacyDefault);
forked.steps[0].seconds = 12;
// Plain SAVE on a bundled default is still a POST (Decaid refuses content edits
// on a default), but it takes the hide+replace route, not the bare fork: leaving
// the bundled record visible minted a twin under the same title while the
// original kept the name, the favorite slot and wakeProfileId.
assert.strictEqual(await route(legacyDefault, forked), 'overwrite',
    'editing a default with plain SAVE replaces it and retires the bundled record');
assert.strictEqual(await route(legacyDefault, forked, false, true), 'post-new',
    'Save As New on a default leaves the bundled record visible, like any other source');

// ── What a replace, a copy and a collision leave behind ─────────────────────
{
    const store = fakeStore([legacy], { abc: { targetDoseWeight: 19 } });
    const { record, previousId } = await saveEditedProfile({ source: legacy, profile: deepCopy(edited) }, store);
    assert.deepStrictEqual(store.calls, [['create', 'abc'], ['hidden', 'abc'], ['remap', 'abc', record.id]],
        'the replacement must exist before its predecessor is hidden, and the favourite follows it');
    assert.strictEqual(previousId, 'abc');
    assert.ok(!store.profiles.abc && store.profiles[record.id], 'the list holds the new record only');
    assert.deepStrictEqual(store.overrides, { [record.id]: { targetDoseWeight: 19 } }, 'saved dial-in numbers move with it');
}
{
    const store = fakeStore([legacy], { abc: { targetDoseWeight: 19 } });
    const { record, previousId } = await saveEditedProfile({ source: legacy, profile: deepCopy(edited), asNew: true }, store);
    assert.strictEqual(previousId, null);
    assert.strictEqual(record.profile.title, 'Londinium (2)', 'a copy never shares a title with its visible source');
    assert.deepStrictEqual(store.calls, [['create', 'abc']], 'Save As New leaves the source and its favourite alone');
    assert.deepStrictEqual(Object.keys(store.overrides), ['abc']);
}
{
    const retired = { id: 'old', visibility: 'hidden', profile: { ...deepCopy(edited), title: 'Londinium' } };
    const store = fakeStore([legacy, retired]);
    const { record } = await saveEditedProfile({ source: legacy, profile: deepCopy(edited) }, store);
    assert.strictEqual(record.id, 'old');
    assert.deepStrictEqual(store.calls.slice(0, 3), [['create', 'abc'], ['visible', 'old'], ['hidden', 'abc']],
        'going back to values saved before revives that snapshot before the current record is hidden');
}
for (const asNew of [false, true]) {
    const retired = { id: 'old', visibility: 'hidden', profile: { ...deepCopy(edited), title: 'Name from last year' } };
    const store = fakeStore([legacy, retired]);
    const { record } = await saveEditedProfile({ source: legacy, profile: { ...deepCopy(edited), title: 'New name' }, asNew }, store);
    assert.strictEqual(record.id, 'old');
    assert.strictEqual(record.profile.title, 'New name', 'an earlier version that comes back takes the name just typed');
    assert.strictEqual(record.visibility, 'visible');
}
{
    const bundled = { id: 'stock', visibility: 'hidden', isDefault: true, profile: { ...deepCopy(edited), title: 'Bundled' } };
    const store = fakeStore([legacy, bundled]);
    const { record } = await saveEditedProfile({ source: legacy, profile: { ...deepCopy(edited), title: 'New name' } }, store);
    assert.strictEqual(record.profile.title, 'Bundled');
    assert.ok(!store.calls.some(([kind]) => kind === 'update'), 'Decaid refuses content edits on a bundled profile');
}
{
    const twin = { id: 'twin', profile: { ...deepCopy(edited), title: 'Another' } };
    const store = fakeStore([legacy, twin]);
    const { refusal } = await saveEditedProfile({ source: legacy, profile: deepCopy(edited) }, store);
    assert.strictEqual(refusal, SAVE_REFUSALS.duplicate);
    assert.deepStrictEqual(store.calls, [['create', 'abc']], 'a collision must not hide the source');
}
{
    const store = fakeStore([legacy]);
    store.createProfile = async () => ({ ...store.server.get('abc') });
    const { record, previousId } = await saveEditedProfile({ source: legacy, profile: deepCopy(edited) }, store);
    assert.strictEqual(record.id, 'abc');
    assert.strictEqual(previousId, null);
    assert.deepStrictEqual(store.calls, [['update', 'abc']], 'the same record coming back is updated in place, never hidden');
}
{
    const template = newProfileTemplate();
    assert.strictEqual((await saveEditedProfile({ source: null, profile: { ...template, title: ' ' } }, fakeStore())).refusal,
        SAVE_REFUSALS['invalid-name']);
    assert.strictEqual((await saveEditedProfile({ source: null, profile: { ...template, steps: [] } }, fakeStore())).refusal,
        SAVE_REFUSALS['no-steps']);
}

// ── 5. What POST handed back, by outcome ────────────────────────────────────
// POST /profiles is content-addressed and ProfileController.create looks the
// hash up REGARDLESS OF VISIBILITY, so a save can get back: a genuine new
// record, the record being edited, another profile that already holds these
// values, or — the common one — a hidden snapshot THIS editor retired on an
// earlier save of the same profile. Reading that last case as a collision made
// every value the user had already saved once permanently unsaveable (change
// 9 bar to 8.6, save, change it back, save: refused). Pin the split from the
// real source rather than a hand-written mirror.
const classify = (knownIds, record, sourceId) => classifySavedRecord(record, sourceId, knownIds);
// Everything the editor had loaded before the POST. Titles are deliberately not
// part of this: they are not unique (a de1app import can carry a bundled
// profile's exact title), so a title-based tell both missed a dedup onto a
// same-titled stranger and would misread a legitimate mint.
const known = new Set(['profile:old', 'profile:twin']);

assert.strictEqual(
    classify(known, { id: 'profile:new', visibility: 'visible', profile: { title: 'My Fork' } }, 'profile:old'),
    'new',
    'an id nothing holds, visible and not a default, is the record the save minted');
assert.strictEqual(
    classify(known, { id: 'profile:other', visibility: 'visible', profile: { title: 'Some Other Profile' } }, 'profile:old'),
    'new',
    'an unknown visible id is a mint, whatever title comes back with it');
assert.strictEqual(
    classify(known, { id: 'profile:old', visibility: 'visible', profile: { title: 'Original' } }, 'profile:old'),
    'source',
    'the record being edited coming back means our diff is wider than the server hash');
assert.strictEqual(
    classify(known, { id: 'profile:twin', visibility: 'visible', profile: { title: 'My Fork' } }, 'profile:old'),
    'duplicate',
    'another profile already holding these values is caught by its id, not its title');
assert.strictEqual(
    classify(known, { id: 'profile:bundled', visibility: 'visible', isDefault: true, profile: { title: 'My Fork' } }, 'profile:old'),
    'duplicate',
    'a visible bundled default handed back by the content hash is never our new record');
assert.strictEqual(
    classify(known, { id: 'profile:retired', visibility: 'hidden', profile: { title: 'My Fork' } }, 'profile:old'),
    'revive',
    'a hidden snapshot of these values is this profile\'s own earlier version — revive it, do not refuse the save');
assert.strictEqual(
    classify(known, { id: 'profile:retired-default', visibility: 'hidden', isDefault: true, profile: { title: 'Blooming' } }, 'profile:old'),
    'revive',
    'editing back to a retired default\'s values brings the default back (setVisibility accepts visible for a default)');
assert.strictEqual(
    classify(known, { id: 'profile:gone', visibility: 'deleted', profile: { title: 'Old Favourite' } }, 'profile:old'),
    'revive',
    'a soft-deleted record (Decaid never purges on delete) must not dead-end the hash forever');
assert.strictEqual(
    classify(new Set(['profile:old', 'profile:retired']), { id: 'profile:retired', visibility: 'hidden' }, 'profile:old'),
    'revive',
    'visibility decides before the known-id check: a snapshot still listed somewhere is still a revive');
assert.strictEqual(classify(known, null, 'profile:old'), 'failed',
    'no record at all is a failed save, not a silent success');
assert.strictEqual(classify(known, { visibility: 'visible', profile: { title: 'My Fork' } }, 'profile:old'), 'failed',
    'a response with no id cannot be rebound to, so it is not a save');

// ── 6. Draft save routing (copy now, edit later) ────────────────────────────
// A draft lives only in the streamline-app KV bucket until its content actually
// diverges from what it was copied with, so a rename-only edit of a draft never
// round-trips to the server.
async function saveDraftWith(edited, records, overrides) {
    const store = fakeStore([draft, ...records], overrides);
    return { store, ...await saveEditedProfile({ source: draft, profile: deepCopy(edited) }, store) };
}

const draft = { id: 'draft:1', parentId: 'profile:parent', isDraft: true, profile: mkProfile('Rao Allongé (2)', [flowStep()]) };
assert.deepStrictEqual((await saveDraftWith(asEdited(draft), [])).store.calls, [['draft', 'draft:1']],
    'opening a draft and saving it untouched must not reach the server');

const draftRenamed = asEdited(draft);
draftRenamed.title = 'Rao Allongé (3)';
assert.deepStrictEqual((await saveDraftWith(draftRenamed, [])).store.calls, [['draft', 'draft:1']],
    'renaming a draft with no execution change must update the KV copy in place, not POST');

const draftEdited = asEdited(draft);
draftEdited.steps[0].flow = 3;
{
    const { store, record, previousId } = await saveDraftWith(draftEdited, [], { 'draft:1': { targetYield: 40 } });
    assert.deepStrictEqual(store.calls, [['create', 'profile:parent'], ['delete-draft', 'draft:1'], ['remap', 'draft:1', record.id]],
        'a real execution change on a draft must promote it to a server-backed profile');
    assert.strictEqual(previousId, 'draft:1');
    assert.deepStrictEqual(store.overrides, { [record.id]: { targetYield: 40 } }, 'its dial-in numbers must not be orphaned under the draft id');
}
{
    const stranger = { id: 'profile:twin', profile: { ...deepCopy(draftEdited), title: draftEdited.title } };
    const { store, refusal } = await saveDraftWith(draftEdited, [stranger]);
    assert.strictEqual(refusal, SAVE_REFUSALS.duplicate, 'landing on a same-titled stranger is caught by its id, not its title');
    assert.deepStrictEqual(store.calls, [['create', 'profile:parent']], 'and the draft survives it');
    assert.ok(store.profiles['draft:1']);
}
{
    const other = { id: 'profile:other', profile: mkProfile('Taken', [flowStep({ seconds: 99 })]) };
    const taken = { ...asEdited(draft), title: 'Taken' };
    const { record } = await saveDraftWith(taken, [other]);
    assert.strictEqual(record.profile.title, 'Taken (2)', 'a draft is de-duped even when it stays a draft');
}

{
    const mine = { id: 'profile:mine', profile: mkProfile('Mine', [flowStep()]) };
    const store = fakeStore([mine], { 'profile:mine': { targetYield: 44 } });
    const { record } = await saveEditedProfile({ source: mine, profile: { ...asEdited(mine), title: 'Renamed' } }, store);
    assert.strictEqual(record.profile.title, 'Renamed');
    assert.strictEqual(record.metadata.targetYield, 44, 'a rename must not send the profile without its saved numbers');
}

// Pin profileManager.js's uniqueProfileTitle directly from source.
const pmSource = readFileSync(new URL('../src/modules/profileManager.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const uniqueTitleSrc = pmSource.match(/function uniqueProfileTitle\(baseTitle, excludeId\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(uniqueTitleSrc, 'uniqueProfileTitle must exist in profileManager.js');
const runUniqueTitle = new Function('availableProfiles', 'baseTitle', 'excludeId',
    `${uniqueTitleSrc}\nreturn uniqueProfileTitle(baseTitle, excludeId);`);

const existing = {
    a: { profile: { title: 'Rao Allongé' } },
    b: { profile: { title: 'Rao Allongé (2)' } },
};
assert.strictEqual(runUniqueTitle(existing, 'Londinium', null), 'Londinium',
    'a title with no collision is returned unchanged');
assert.strictEqual(runUniqueTitle(existing, 'Rao Allongé', null), 'Rao Allongé (3)',
    'a collision skips past every already-taken suffix');
assert.strictEqual(runUniqueTitle(existing, 'Rao Allongé', 'a'), 'Rao Allongé',
    'a record keeping its own title is excluded from its own collision check');

console.log('profile-save-routing: all assertions passed');
