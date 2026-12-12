// Check of the no-op guard and save routing in saveProfile() /
// src/modules/profile_editor.js (mirrored here — the module touches the DOM at
// import time). Bugs this pins down:
//   1. A brand-new profile arrives as a stub record with id null, so treating
//      the record itself as the source made an untouched new profile look
//      "unchanged" — Save silently dropped it without ever POSTing.
//   2. The guard compared the editor's normalised copy against the raw source,
//      so any profile still carrying legacy fields read as an execution change
//      the instant it opened and forked itself on a no-op Save.
//   3. SAVE and SAVE AS NEW used to infer fork-vs-overwrite from whether the
//      title changed, which meant the one case the buttons exist for — the
//      title changed, and the user gets to choose — was exactly the case
//      where both buttons did the identical thing (fork). Routing is now
//      explicit: SAVE (asNew=false) always overwrites the source record
//      (whatever changed); SAVE AS NEW (asNew=true) always mints a separate
//      one, leaving the source untouched — except neither can honor a save
//      with no execution change at all, where POST would dedup by content
//      hash and silently drop the new title (a record's id hashes only its
//      execution fields, not title/author/notes).
// Run: node test/profile-save-routing.test.mjs
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const deepCopy = o => JSON.parse(JSON.stringify(o));

function normalizeLegacySteps(profile) {
    for (const step of profile.steps ?? []) {
        if (step.pump === 'flow') delete step.pressure;
        else if (step.pump === 'pressure') delete step.flow;
        if (step.limiter && step.limiter.value === 0) step.limiter = null;
        if (step.exit && step.exit.type !== 'pressure' && step.exit.type !== 'flow') step.exit = null;
    }
    return profile;
}

const PRESENTATION_FIELDS = ['title', 'author', 'notes'];
function executionChanged(orig, edited) {
    const strip = p => {
        const c = { ...p };
        PRESENTATION_FIELDS.forEach(k => delete c[k]);
        return JSON.stringify(c);
    };
    return strip(orig) !== strip(edited);
}

// Mirrors resolveSaveTarget() in profile_editor.js: the pure put/post/blocked
// decision, before saveProfile picks which of the three POST call sites to
// use (fork-default / plain save-as / hide+replace overwrite).
function resolveSaveTarget({ hasSource, isDefault, execChanged, asNew }) {
    if (!hasSource) return 'post';
    if (!execChanged) return (isDefault || asNew) ? 'blocked' : 'put';
    return 'post';
}

// Returns what saveProfile would do: 'noop' | 'post-new' | 'fork-default'
// | 'overwrite' (hide + POST) | 'put-metadata' | 'blocked'.
// `baseline` is _baselineProfileJson — the editor's copy as it stood on load.
// `imported` is _hasImportedInSession — a file was uploaded into this session.
// `asNew` is which button was pressed — false for SAVE, true for SAVE AS NEW.
function route(record, edited, baseline = null, imported = false, asNew = false) {
    const src = record?.id ? record : null;
    const sourceProfile = src?.profile ? normalizeLegacySteps(deepCopy(src.profile)) : null;
    const sourceProfileJson = sourceProfile ? JSON.stringify(sourceProfile) : null;
    const editedJson = JSON.stringify(edited);
    const unchanged = sourceProfileJson
        ? sourceProfileJson === editedJson
        : (!imported && editedJson === baseline);
    if (unchanged) return 'noop';

    const execChanged = !src || executionChanged(sourceProfile, edited);
    const target = resolveSaveTarget({ hasSource: !!src, isDefault: !!src?.isDefault, execChanged, asNew });

    if (target === 'blocked') return 'blocked';
    if (target === 'put') return 'put-metadata';
    if (!src || asNew) return 'post-new';
    return 'overwrite';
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
const stubBaseline = JSON.stringify(asEdited(stub));
assert.strictEqual(route(stub, asEdited(stub), stubBaseline), 'noop',
    'saving the untouched Add Profile template must prompt, not create a stock "New Profile"');

// ── 2. New profile, edited but never renamed: a plain POST ──────────────────
const stubEdited = asEdited(stub);
stubEdited.steps[0].temperature = 95;
assert.strictEqual(route(stub, stubEdited, stubBaseline), 'post-new',
    'a new profile keeping its default title must not take the hide-then-POST overwrite path');

// Renaming alone is enough to get a new profile saved.
const stubRenamed = asEdited(stub);
stubRenamed.title = 'Morning blend';
assert.strictEqual(route(stub, stubRenamed, stubBaseline), 'post-new',
    'renaming the template is the minimum change that makes Save work');

// ── 2b. Uploaded file, saved verbatim: must save ────────────────────────────
// Upload Local File resets the baseline and passes no source record, so the
// template check has to be skipped or saving an upload as-is would be blocked.
const uploaded = mkProfile('Londinium', [flowStep({ pressure: 9 })]);
const uploadedBaseline = JSON.stringify(uploaded);
assert.strictEqual(route(null, uploaded, uploadedBaseline, true), 'post-new',
    'an uploaded profile saved verbatim must be created — saving it as-is is the point');

// ── 3. Legacy profile opened and saved untouched: no-op, no fork ─────────────
// The source carries `pressure` on a flow step; the editor's copy drops it.
const legacy = { id: 'abc', profile: mkProfile('Londinium', [flowStep({ pressure: 9 })]) };
assert.strictEqual(route(legacy, asEdited(legacy)), 'noop',
    'a legacy field the editor strips on load must not read as an execution change');

const legacyDefault = { id: 'def', isDefault: true, profile: deepCopy(legacy.profile) };
assert.strictEqual(route(legacyDefault, asEdited(legacyDefault)), 'noop',
    'opening a stock default and saving it untouched must not fork it');

// ── 4. Real edits still route as before ─────────────────────────────────────
const edited = asEdited(legacy);
edited.steps[0].flow = 3;
assert.strictEqual(route(legacy, edited), 'overwrite',
    'a real execution change on a user profile hides the old record and POSTs');

// A record's id is the hash of its execution fields only, so a rename with no
// execution change cannot mint a second record: POST would hit the server's
// content dedup and come back as the untouched original, losing the new name.
const renamed = asEdited(legacy);
renamed.title = 'Londinium v2';
assert.strictEqual(route(legacy, renamed), 'put-metadata',
    'a rename with no execution change must PUT in place — POST dedups and drops the new name');

// ── 5. SAVE always overwrites in place, whatever changed — titleChanged no
//      longer routes to a fork on its own. This is the behavior the SAVE AS
//      NEW button exists to offer an alternative to. ──────────────────────
const renamedAndEdited = asEdited(legacy);
renamedAndEdited.title = 'Londinium v2';
renamedAndEdited.steps[0].flow = 3;
assert.strictEqual(route(legacy, renamedAndEdited), 'overwrite',
    'plain SAVE overwrites the same record even when the title changed too');

// ── 6. SAVE AS NEW is the explicit fork, and only it reaches 'post-new' for
//      an existing (non-default) source. ───────────────────────────────────
assert.strictEqual(route(legacy, renamedAndEdited, null, false, true), 'post-new',
    'SAVE AS NEW mints a separate record for the same edit that SAVE overwrites in place');

// The core contrast: identical edit, identical source — only the button
// pressed decides fork vs overwrite.
assert.notStrictEqual(
    route(legacy, renamedAndEdited, null, false, false),
    route(legacy, renamedAndEdited, null, false, true),
    'SAVE and SAVE AS NEW must differ once the title has changed'
);

// SAVE AS NEW with no execution change can't mint a genuinely separate record
// either — POST would dedup back to the same source by content hash and
// silently drop the new title, same hazard as the default-rename case below.
assert.strictEqual(route(legacy, renamed, null, false, true), 'blocked',
    'Save As New with only a rename has nowhere to go — POST would dedup back to the source');

// Defaults reject PUT server-side and dedup on POST, so a rename-only save of a
// stock default has nowhere to go — it must say so, not report a phantom save.
assert.strictEqual(route(legacyDefault, { ...asEdited(legacyDefault), title: 'My Londinium' }),
    'blocked',
    'renaming a default without changing it must be reported, not silently deduped away');
assert.strictEqual(route(legacyDefault, { ...asEdited(legacyDefault), title: 'My Londinium' }, null, false, true),
    'blocked',
    'Save As New on an unmodified default is blocked the same way SAVE is');

const renoted = asEdited(legacy);
renoted.notes = 'pulled 18g in';
assert.strictEqual(route(legacy, renoted), 'put-metadata',
    'a presentation-only change keeps the id');

const forked = asEdited(legacyDefault);
forked.steps[0].seconds = 12;
// Plain SAVE on a bundled default is still a POST (Decaid refuses content edits
// on a default), but it takes the hide+replace route, not the bare fork: leaving
// the bundled record visible minted a twin under the same title while the
// original kept the name, the favorite slot and wakeProfileId.
assert.strictEqual(route(legacyDefault, forked), 'overwrite',
    'editing a default with plain SAVE replaces it and retires the bundled record');
assert.strictEqual(route(legacyDefault, forked, null, false, true), 'post-new',
    'Save As New on a default leaves the bundled record visible, like any other source');

// ── Structural checks against the real source ───────────────────────────────
// resolveSaveTarget's own full put/post/blocked matrix is covered in
// test/profile-editor-cards.test.mjs, alongside the rest of this task's pure
// routing/state logic — not duplicated here.
const editorSource = readFileSync(new URL('../src/modules/profile_editor.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// The overwrite branch: hides the old visible record only after the
// replacement exists, and reactivates a deduplicated hidden replacement
// before hiding the predecessor.
const overwriteStart = editorSource.indexOf('// Plain SAVE overwriting an existing profile');
const overwriteEnd = editorSource.indexOf('const oldId = editorState.sourceProfileId;', overwriteStart);
assert.ok(overwriteStart >= 0 && overwriteEnd > overwriteStart, 'the overwrite branch not found in profile_editor.js');
const overwriteBranch = editorSource.slice(overwriteStart, overwriteEnd);
const uploadIndex = overwriteBranch.indexOf('saved = await uploadProfileWithParent');
const hideIndex = overwriteBranch.indexOf("await updateProfileVisibility(src.id, 'hidden')");
assert.ok(uploadIndex >= 0 && hideIndex >= 0 && uploadIndex < hideIndex,
    'the replacement must exist before the visible predecessor is hidden');
const reactivateIndex = overwriteBranch.indexOf("saved = await updateProfileVisibility(saved.id, 'visible')");
assert.ok(reactivateIndex >= 0 && uploadIndex < reactivateIndex && reactivateIndex < hideIndex,
    'a deduplicated hidden replacement must be reactivated before the predecessor is hidden');

const reactivateBlock = overwriteBranch.match(/ {16}if \(saved\.visibility !== 'visible'\) \{[\s\S]*? {16}\}/)?.[0];
assert.ok(reactivateBlock, 'the save path must handle a deduplicated hidden replacement');
const runReactivation = new Function('saved', 'updateProfileVisibility',
    `return (async () => { ${reactivateBlock} return saved; })();`);
const calls = [];
const deduplicated = { id: 'profile:a', visibility: 'hidden' };
const visibleReplacement = await runReactivation(deduplicated, async (id, visibility) => {
    calls.push([id, visibility]);
    return { ...deduplicated, visibility };
});
assert.strictEqual(visibleReplacement.visibility, 'visible',
    'a deduplicated hidden profile must be reactivated');
assert.deepStrictEqual(calls, [['profile:a', 'visible']],
    'reactivation must target the deduplicated replacement id');

// Outcome handling inside the overwrite branch: only 'new'/'revive' may retire
// the predecessor, 'source' must PUT in place (hiding src there would erase the
// user's only copy of what they just saved), and a branch that bails must clear
// retiredSource or the favourite/override remap below runs against a dead id.
assert.ok(/if \(outcome === 'source' && !src\.isDefault\) \{[\s\S]*?retiredSource = false;[\s\S]*?saved = await updateProfile\(src\.id, editorState\.profile\);/.test(overwriteBranch),
    "an unchanged-by-hash save must PUT src in place, never hide it");
assert.ok(/else if \(outcome !== 'new' && outcome !== 'revive'\) \{\n(?: *\/\/[^\n]*\n)* *retiredSource = false;/.test(overwriteBranch),
    'a bailing outcome must clear retiredSource before returning');
const reviveBlock = overwriteBranch.slice(overwriteBranch.indexOf("} else {"));
assert.ok(reviveBlock.includes("await updateProfileVisibility(src.id, 'hidden')"),
    "only the 'new'/'revive' path may retire the predecessor");

// ── 5. What POST handed back, by outcome ────────────────────────────────────
// POST /profiles is content-addressed and ProfileController.create looks the
// hash up REGARDLESS OF VISIBILITY, so a save can get back: a genuine new
// record, the record being edited, another profile that already holds these
// values, or — the common one — a hidden snapshot THIS editor retired on an
// earlier save of the same profile. Reading that last case as a collision made
// every value the user had already saved once permanently unsaveable (change
// 9 bar to 8.6, save, change it back, save: refused). Pin the split from the
// real source rather than a hand-written mirror.
const classifySrc = editorSource.match(/function classifySavedRecord\(record, sourceId, knownIds\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(classifySrc, 'classifySavedRecord must exist in the editor source');
const classify = new Function('knownIds', 'record', 'sourceId',
    `${classifySrc}\nreturn classifySavedRecord(record, sourceId, knownIds);`);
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

// Every uploadProfileWithParent call in the POST branches must be guarded by
// forkDeduped before the routine touches availableProfiles/editorState or
// reports success — a branch added later without the guard would reintroduce
// the false-success bug this fix closes.
const saveProfileStart = editorSource.indexOf('async function saveProfile({');
const saveProfileEnd = editorSource.indexOf('\nfunction promptConfirm(', saveProfileStart + 1);
assert.ok(saveProfileStart >= 0 && saveProfileEnd > saveProfileStart, 'saveProfile() must be found in the editor source');
const saveProfileSrc = editorSource.slice(saveProfileStart, saveProfileEnd);
const uploadCallRe = /saved = await uploadProfileWithParent\([^)]*\);/g;
const uploadCallMatches = [...saveProfileSrc.matchAll(uploadCallRe)];
assert.strictEqual(uploadCallMatches.length, 2,
    'expected exactly two POST (uploadProfileWithParent) call sites in saveProfile — post-new and hide+replace; '
    + 'a forked default shares the post-new call');
uploadCallMatches.forEach((m, i) => {
    const sliceStart = m.index + m[0].length;
    const sliceEnd = uploadCallMatches[i + 1]?.index ?? saveProfileSrc.length;
    const afterCall = saveProfileSrc.slice(sliceStart, sliceEnd);
    assert.ok(/classifySaved\(saved,/.test(afterCall),
        `uploadProfileWithParent call #${i + 1} must classify what came back before the next branch`);
});

// ── 6. Draft save routing (copy now, edit later) ────────────────────────────
// A draft (profileManager.js duplicateProfileAsDraft / createOrUpdateDraft)
// lives only in the streamline-app KV bucket until its content actually
// diverges from what it was copied with — see saveDraftEdit in
// profile_editor.js. Mirrors the same execChanged split saveProfile uses,
// so a rename-only edit of a draft never round-trips to the server.
function routeDraft(draftRecord, edited) {
    const sourceProfile = normalizeLegacySteps(deepCopy(draftRecord.profile));
    return executionChanged(sourceProfile, edited) ? 'promote' : 'stay-draft';
}

const draft = { id: 'draft:1', parentId: 'profile:parent', profile: mkProfile('Rao Allongé (2)', [flowStep()]) };
assert.strictEqual(routeDraft(draft, asEdited(draft)), 'stay-draft',
    'opening a draft and saving it untouched must not reach the server');

const draftRenamed = asEdited(draft);
draftRenamed.title = 'Rao Allongé (3)';
assert.strictEqual(routeDraft(draft, draftRenamed), 'stay-draft',
    'renaming a draft with no execution change must update the KV copy in place, not POST');

const draftEdited = asEdited(draft);
draftEdited.steps[0].flow = 3;
assert.strictEqual(routeDraft(draft, draftEdited), 'promote',
    'a real execution change on a draft must promote it to a server-backed profile');

// Promoting a draft runs the same POST and carries the same dedup risk, so it
// must use the same id-based guard — its old title-based test let a dedup onto
// a same-titled stranger through, and the code then deleted the draft and
// remapped the favourite slot and the KV overrides onto that stranger.
const draftEditStart = editorSource.indexOf('async function saveDraftEdit(draftRecord) {');
const draftEditEnd = editorSource.indexOf('\nasync function saveProfile({', draftEditStart + 1);
assert.ok(draftEditStart >= 0 && draftEditEnd > draftEditStart, 'saveDraftEdit must exist in the editor source');
const draftEditSrc = editorSource.slice(draftEditStart, draftEditEnd);
assert.ok(/classifySavedRecord\(saved, draftRecord\.parentId \?\? null, knownProfileIds\)/.test(draftEditSrc),
    'saveDraftEdit must classify its POST result by id, not by comparing titles');
assert.ok(/const knownProfileIds = new Set\(Object\.keys\(availableProfiles\)\);[\s\S]*?await uploadProfileWithParent/.test(draftEditSrc),
    'saveDraftEdit must snapshot the known profile ids BEFORE the POST, or the new record is already in the set');
assert.ok(!/sentTitle/.test(draftEditSrc),
    'saveDraftEdit must not compare titles to detect a dedup — titles are not unique');

assert.strictEqual(
    classify(new Set(['profile:parent', 'profile:twin']),
        { id: 'profile:twin', visibility: 'visible', profile: { title: 'My Draft' } }, 'profile:parent'),
    'duplicate', 'a draft promotion that lands on a same-titled stranger must be caught by its id');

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

// Retiring the old record is what repoints everything keyed by its id: the
// favorite slot, wakeProfileId, and the streamlineProfileOverrides entry. A
// plain SAVE on a bundled default used to skip it — the default stayed visible
// while the edit landed beside it, so the user's own favorite button put the
// PRE-EDIT profile back on the machine right after the save had pushed the
// edited one. It now takes the same hide+replace route a user profile does.
// Save As New stays excluded from both: it means "keep the original".
const retiredGuard = /if \(retiredSource && oldId && oldId !== saved\.id\) \{/g;
assert.equal((editorSource.match(retiredGuard) || []).length, 2,
    'the favorite remap and the override move run only when the source was retired');
assert.ok(/retiredSource = true;/.test(editorSource.slice(
        editorSource.indexOf('// Plain SAVE overwriting an existing profile'),
        editorSource.indexOf('const oldId = editorState.sourceProfileId;'))),
    'only the hide+replace branch may set retiredSource');
assert.ok(/else if \(!src \|\| asNew\) \{/.test(editorSource),
    'only a sourceless save and an explicit Save As New take the plain POST branch');
assert.ok(!/forkingDefault/.test(editorSource),
    'a default fork must not be routed around the hide+replace branch');

console.log('profile-save-routing: all assertions passed');
