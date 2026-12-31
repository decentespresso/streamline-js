// Regression pins for the "copy now, edit later" draft feature
// (profileManager.js draft CRUD + profile_selector.js's delete button). Both
// touch the DOM at import time, so these inspect the real source text rather
// than importing the modules. Saving a draft is covered in
// profile-save-routing.test.mjs.
// Run: node --test test/profile-drafts.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pmSource = readFileSync(new URL('../src/modules/profileManager.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const selectorSource = readFileSync(new URL('../src/modules/profile_selector.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('loadAvailableProfiles merges drafts in before overrides are folded on, in both branches', () => {
    // A draft's saved tile overrides are keyed to its draft id — if
    // applyOverridesToRecords runs before the draft record exists in
    // availableProfiles, it has nothing to attach the override to and the
    // draft silently reverts to its unmodified numbers on every reload.
    const successBlock = pmSource.slice(
        pmSource.indexOf('export async function loadAvailableProfiles()'),
        pmSource.indexOf('} catch (apiError)'));
    // The drafts read is started early so it overlaps getProfiles(), so what
    // matters is where the MERGE lands, not where the fetch is issued.
    const draftsIdx = successBlock.indexOf('mergeProfileDrafts(await draftsFetch)');
    const applyIdx = successBlock.indexOf('applyOverridesToRecords(availableProfiles)');
    assert.ok(draftsIdx >= 0 && applyIdx >= 0, 'both calls must exist in the API-success branch');
    assert.ok(draftsIdx < applyIdx, 'the drafts merge must run before applyOverridesToRecords() in the API-success branch');

    // ...and the merge must come after availableProfiles is rebuilt, or the
    // rebuild wipes every draft row out of the list.
    const rebuildIdx = successBlock.indexOf('availableProfiles = {}');
    assert.ok(rebuildIdx >= 0 && rebuildIdx < draftsIdx,
        'the drafts merge must land after availableProfiles is rebuilt from the API response');

    const fallbackBlock = pmSource.slice(
        pmSource.indexOf('} catch (apiError)'),
        pmSource.indexOf('export function isValidAssignments') === -1
            ? pmSource.indexOf('function isValidAssignments')
            : pmSource.indexOf('export function isValidAssignments'));
    const fbDraftsIdx = fallbackBlock.indexOf('await loadProfileDrafts()');
    const fbApplyIdx = fallbackBlock.indexOf('applyOverridesToRecords(availableProfiles)');
    assert.ok(fbDraftsIdx >= 0 && fbApplyIdx >= 0, 'both calls must exist in the IndexedDB-fallback branch');
    assert.ok(fbDraftsIdx < fbApplyIdx, 'loadProfileDrafts() must run before applyOverridesToRecords() in the IndexedDB-fallback branch too');
});

test('the profile-selector delete button routes a draft to deleteProfileDraft, not the REST delete/hide call', () => {
    const fnSrc = selectorSource.slice(
        selectorSource.indexOf('function initDeleteButton()'),
        selectorSource.indexOf('function initSearchButton'));
    assert.match(fnSrc, /profileRecord\.isDraft/,
        'the delete button must branch on isDraft — deleteOrHideProfile 404s on an id that was never POSTed to the server');
    assert.match(fnSrc, /deleteProfileDraft\(keyToActOn\)/,
        'a draft must be removed via deleteProfileDraft, the same local-only cleanup the long-press menu uses');
});

console.log('profile-drafts: all assertions passed');
