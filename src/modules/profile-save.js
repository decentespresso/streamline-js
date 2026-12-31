import {
    classifySavedRecord, deepCopy, executionChanged, normalizeLegacySteps, PRESENTATION_FIELDS, resolveFinalTitle,
    resolveSaveTarget,
} from './profile-edit-rules.js';

export const SAVE_REFUSALS = {
    'invalid-name': { key: 'Invalid name', duration: 3000, type: 'error' },
    'no-steps': { key: 'Insert a step', duration: 3000, type: 'error' },
    'needs-name': { key: 'Pick a new name to save', duration: 3000, type: 'info' },
    blocked: { key: 'Change a setting to save a copy', duration: 3500, type: 'info' },
    duplicate: { key: 'This change matches an existing profile — nothing new was saved', duration: 4000, type: 'info' },
};

const refused = (reason) => ({ record: null, previousId: null, refusal: SAVE_REFUSALS[reason] });
const saved = (record, previousId = null) => ({ record, previousId, refusal: null });

function executionDiffers(source, profile) {
    if (!source?.profile) return true;
    return executionChanged(normalizeLegacySteps(deepCopy(source.profile)), profile);
}

export function canSaveAsNew(source, profile) {
    return !source || executionDiffers(source, profile);
}

async function loadStore() {
    const [api, manager, overrides] = await Promise.all([
        import('./api.js'), import('./profileManager.js'), import('./profile-overrides.js'),
    ]);
    return {
        profiles: manager.availableProfiles,
        createProfile: api.uploadProfileWithParent,
        updateProfile: api.updateProfile,
        setVisibility: api.updateProfileVisibility,
        remapFavorite: manager.remapFavorite,
        uniqueTitle: manager.uniqueProfileTitle,
        updateDraft: manager.createOrUpdateDraft,
        deleteDraft: manager.deleteProfileDraft,
        ensureOverrides: overrides.ensureProfileOverridesLoaded,
        getOverride: overrides.getProfileOverride,
        saveOverride: overrides.saveProfileOverride,
        clearOverride: overrides.clearProfileOverride,
    };
}

async function carryOverrides(store, fromId, record) {
    await store.ensureOverrides();
    const carried = store.getOverride(fromId);
    if (!carried) return;
    const merged = await store.saveOverride(record.id, carried);
    record.metadata = { ...(record.metadata || {}), ...merged };
    await store.clearOverride(fromId);
}

async function updateInPlace(store, source, profile) {
    const record = await store.updateProfile(source.id, profile);
    await store.ensureOverrides();
    record.metadata = { ...record.metadata, ...store.getOverride(record.id) };
    store.profiles[record.id] = record;
    return saved(record);
}

async function revive(store, record, profile) {
    const shown = await store.setVisibility(record.id, 'visible');
    const renamed = PRESENTATION_FIELDS.some(field => (shown.profile?.[field] ?? '') !== (profile[field] ?? ''));
    return renamed && !shown.isDefault ? store.updateProfile(shown.id, profile) : shown;
}

async function saveDraft(store, draft, profile) {
    profile.title = store.uniqueTitle(profile.title.trim(), draft.id);

    if (!executionDiffers(draft, profile)) {
        return saved(await store.updateDraft({ draftId: draft.id, profile, parentId: draft.parentId }));
    }

    const knownIds = new Set(Object.keys(store.profiles));
    let record = await store.createProfile(profile, draft.parentId);
    const outcome = classifySavedRecord(record, draft.parentId ?? null, knownIds);
    if (outcome === 'revive') record = await revive(store, record, profile);
    else if (outcome !== 'new') return refused('duplicate');

    await store.deleteDraft(draft.id);
    await store.remapFavorite(draft.id, record.id);
    await carryOverrides(store, draft.id, record);
    store.profiles[record.id] = record;
    return saved(record, draft.id);
}

async function saveCopy(store, source, profile) {
    const knownIds = new Set(Object.keys(store.profiles));
    let record = await store.createProfile(profile, source?.id ?? null);
    const outcome = classifySavedRecord(record, source?.id ?? null, knownIds);
    if (outcome === 'revive') record = await revive(store, record, profile);
    else if (outcome !== 'new') return refused('duplicate');
    store.profiles[record.id] = record;
    return saved(record);
}

async function replaceSource(store, source, profile) {
    const knownIds = new Set(Object.keys(store.profiles));
    let record = await store.createProfile(profile, source.id);
    const outcome = classifySavedRecord(record, source.id, knownIds);
    if (outcome === 'source' && !source.isDefault) return updateInPlace(store, source, profile);
    if (outcome !== 'new' && outcome !== 'revive') return refused('duplicate');

    if (record.visibility !== 'visible') record = await revive(store, record, profile);
    try { await store.setVisibility(source.id, 'hidden'); } catch (_) {}

    store.profiles[record.id] = record;
    delete store.profiles[source.id];
    await store.remapFavorite(source.id, record.id);
    await carryOverrides(store, source.id, record);
    return saved(record, source.id);
}

export async function saveEditedProfile({ source, profile, asNew = false, untouchedTemplate = false }, store) {
    if (!profile.title?.trim()) return refused('invalid-name');
    if (!profile.steps?.length) return refused('no-steps');

    const target = store ?? await loadStore();
    if (source?.isDraft) return saveDraft(target, source, profile);

    if (source) {
        const unchanged = JSON.stringify(normalizeLegacySteps(deepCopy(source.profile))) === JSON.stringify(profile);
        if (unchanged) return saved(source);
    } else if (untouchedTemplate) {
        return refused('needs-name');
    }

    const route = resolveSaveTarget({
        hasSource: !!source,
        isDefault: !!source?.isDefault,
        execChanged: executionDiffers(source, profile),
        asNew,
    });
    if (route === 'blocked') return refused('blocked');

    profile.title = resolveFinalTitle({
        title: profile.title,
        existingTitles: new Set(
            Object.values(target.profiles)
                .filter(record => record.id !== source?.id)
                .map(record => record.profile?.title)
                .filter(Boolean)
        ),
        sourceId: source?.id ?? null,
        sourceTitle: source?.profile?.title ?? null,
        asNew,
        target: route,
    });

    if (route === 'put') return updateInPlace(target, source, profile);
    return !source || asNew ? saveCopy(target, source, profile) : replaceSource(target, source, profile);
}
