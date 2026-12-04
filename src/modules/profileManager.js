import { logger } from './logger.js';
import { timeNav } from './perf-probe.js';
import { updateWorkflow,sendProfile, getWorkflow, getValueFromStore, setValueInStore, getProfiles, deleteProfile, updateProfileVisibility, uploadProfile, uploadProfileWithParent, updateProfile, updateProfileMetadata, getShots, getKVKeys, getKVValue, DYE2_KV_NAMESPACE, deleteKVValue, setTargetSteamDuration, setTargetSteamFlow } from './api.js';
import { updateProfileName, updateTemperatureDisplay, updateDrinkOut, updateDrinkRatio, updateDoseInDisplay, updateGrindDisplay, updateSteamDisplay, updateHotWaterDisplay, updateFlushDisplay, showToast, setupPressAndHold} from './ui.js';
import { openContextMenu } from './context-menu.js';
import { pluginMenuEntries } from './plugin-menu-items.js';
import { openDB, getSetting, setSetting } from './idb.js';
import { loadPage } from './router.js'; // Singular and correctly formatted import
import { getTranslation, fitTextToBox } from './i18n.js';
import { resolveProfileKeyByTitle } from './active-profile.js';
import { planAssignmentsLoad, mayPersistAutoPopulate } from './favorites-load.js';
import { loadProfileOverrides, saveProfileOverride, clearProfileOverride, getProfileOverride, applyOverridesToRecords, profileSwitchDial } from './profile-overrides.js';
import { applyFlowCalibrationForProfile } from './flow-calibration.js';
import { recipeIdPatch } from './dye-selection.js';
import { profileSendBlocked, setPendingProfileSend, clearPendingProfileSend } from './profile-send-gate.js';
import { profileAtBrewTemp } from './brew-temp.js';
import { profileFingerprint } from './dye-selection.js';
import { workflowHoldsProfile } from './wake-profile.js';
import { parseProfileFile } from './tcl-profile.js';

/**
 * Rename a profile by ID
 * @param {string} profileId - The profile ID
 * @param {string} newTitle - The new title for the profile
 * @returns {Promise} - Resolves when rename is complete
 */
export async function renameProfile(profileId, newTitle) {
    try {
        // Get the current profile data
        const profiles = await getProfiles();
        const profileData = profiles.find(p => p.id === profileId);
        
        if (!profileData) {
            throw new Error(`Profile with ID ${profileId} not found`);
        }
        
        // Update the title
        profileData.profile.title = newTitle;
        
        // Save to API
        await updateProfile(profileId, profileData.profile);
        
        // Update local cache
        if (availableProfiles[profileId]) {
            availableProfiles[profileId].profile.title = newTitle;
            await setSetting(PROFILES_CACHE_KEY, availableProfiles);
        }
        
        logger.info(`Profile renamed to: ${newTitle}`);
        return { success: true, title: newTitle };
    } catch (error) {
        logger.error('Failed to rename profile:', error);
        throw error;
    }
}

const FAV_COUNT = 5;
const PROFILES_PATH = 'profiles/';

const SETTINGS_NAMESPACE = 'streamline-app';
const FAVORITES_KEY = 'favorite-profiles';
const FAVORITES_INITIALIZED_KEY = 'favorite-profiles-initialized';
const UPLOADED_PROFILES_KEY = 'uploaded-profiles';
const DEFAULT_PROFILES_KEY = 'default-profiles';
const DEFAULT_PROFILES_MIGRATED_KEY = 'default-profiles-migrated';
const PROFILES_CACHE_KEY = 'available-profiles-cache';
const DRAFTS_KEY = 'profile-drafts';
let favoriteButtons = [];
export let availableProfiles = {};
export let favoriteAssignments = {};
// Local-only "copy now, edit later" profiles: kept in the streamline-app KV
// bucket instead of POST /profiles, because POST is content-addressed
// (ProfileController.create) and a duplicate with unedited content would just
// dedup back onto the profile it was copied from (see forkDeduped in
// profile_editor.js). A draft only reaches the server once its content
// actually diverges and the user saves.
export let profileDrafts = {};
let activeProfileId = null;

function validateButtonIndices() {
    const validAssignments = {};
    let hasInvalid = false;
    for (let i = 0; i < FAV_COUNT; i++) {
        if (favoriteAssignments.hasOwnProperty(i)) {
            validAssignments[i] = favoriteAssignments[i];
        }
    }
    for (const key of Object.keys(favoriteAssignments)) {
        if (!Number.isInteger(+key) || +key < 0 || +key >= FAV_COUNT) {
            hasInvalid = true;
            logger.warn(`Removing invalid button index: ${key}`);
        }
    }
    const changed = hasInvalid || Object.keys(validAssignments).length !== Object.keys(favoriteAssignments).length;
    if (changed) {
        favoriteAssignments = validAssignments;
        logger.info('Validated and normalized button assignments to valid indices (0-' + (FAV_COUNT - 1) + ')');
    }
    return changed;
}

// Global flag to prevent duplicate execution of profile updates
let profileUpdateInProgress = false;

// --- Helper Functions ---

/**
 * Translates a profile title if a translation exists.
 * Looks for a translation key in the format "profile:{title}".
 * If no translation is found, returns the original title.
 * @param {string} title The profile title to translate
 * @returns {string} The translated or original title
 */
export function translateProfileTitle(title) {
    if (!title) return title;
    
    // Try to find a translation for the profile title
    // Translation key format: "profile:{title}"
    
    // Sanitize the title to create a valid translation key
    
    const translatedTitle = getTranslation(title);
    logger.info(`Translating profile title. Original: '${title}', Translation key: '${title}', Translated: '${translatedTitle}'`);
    // If the translation is the same as the key, it means no translation was found
    // Return the original title in that case
    return translatedTitle === title ? title : translatedTitle;
}

const KV_MIGRATED_FLAG = 'kv-profiles-migrated';

// One-time migration: move legacy user profiles out of the private `streamline`
// KV namespace and into the shared /api/v1/profiles store so every skin sees
// them. Idempotent — guarded by a persisted flag; only flips the flag once all
// records moved, so a partial failure retries on next load. KV records are
// deleted only after a successful POST, so nothing is lost on error.
/** @returns {Promise<boolean>} whether anything actually moved into /profiles. */
async function migrateKvProfilesToRest() {
    // An unreadable flag counts as migrated: the legacy KV move is a one-off
    // for a handful of installs, and it must not take the profile list down
    // with it when IndexedDB is unavailable. It gets another chance next boot.
    if (await getSetting(KV_MIGRATED_FLAG).catch(() => true)) return false;

    let kvKeys = [];
    try {
        kvKeys = await getKVKeys('streamline');
    } catch (e) {
        // No KV namespace or server unreachable — nothing to migrate now.
        return false;
    }
    if (!kvKeys || kvKeys.length === 0) {
        await setSetting(KV_MIGRATED_FLAG, true);
        return false;
    }

    let migrated = 0;
    for (const key of kvKeys) {
        try {
            const rec = await getKVValue('streamline', key);
            if (!rec || !rec.profile) { migrated++; continue; } // nothing usable — count as handled
            // Only carry a parentId that points at a real REST profile id (defaults), not a kv: id.
            const parent = rec.parentId && !String(rec.parentId).startsWith('kv:') ? rec.parentId : null;
            const saved = await uploadProfileWithParent(rec.profile, parent);
            if (rec.metadata && Object.keys(rec.metadata).length) {
                try { await updateProfileMetadata(saved.id, rec.metadata); } catch (_) {}
            }
            await deleteKVValue('streamline', key);
            migrated++;
        } catch (e) {
            logger.warn(`KV→REST migrate failed for ${key}; leaving KV record intact.`, e);
        }
    }
    logger.info(`Migrated ${migrated}/${kvKeys.length} legacy KV profile(s) to /profiles.`);
    if (migrated === kvKeys.length) await setSetting(KV_MIGRATED_FLAG, true);
    return migrated > 0;
}

// Repoint any favorite slot holding oldId to newId. Called after an edit whose
// content-hash id changed, so the favorite follows the edited profile.
export async function remapFavorite(oldId, newId) {
    let changed = false;
    for (const [slot, id] of Object.entries(favoriteAssignments)) {
        if (id === oldId) { favoriteAssignments[slot] = newId; changed = true; }
    }
    if (changed) await saveAssignments({ markUserInitialized: false });
    // The wake profile is stored by id too; without this it keeps pointing at the
    // retired (hidden) pre-edit record.
    try {
        if (localStorage.getItem('wakeProfileId') === oldId) localStorage.setItem('wakeProfileId', newId);
    } catch (_) { /* storage unavailable */ }
}

// A hard-deleted profile cannot be the wake profile. Leaving the id behind left
// the toggle switched on over a picker showing "Select a profile", and every
// wake logging "not found -- skipping" with nothing the user could see.
function forgetWakeProfile(profileId) {
    try {
        if (localStorage.getItem('wakeProfileId') === profileId) localStorage.removeItem('wakeProfileId');
    } catch (_) { /* storage unavailable */ }
}

// requestIdleCallback is absent on iOS/older Safari WebViews (dual target), so
// fall back to a plain timer well clear of the navigation it is getting out of.
function whenIdle(fn) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 5000 });
    else setTimeout(fn, 2000);
}

export async function loadAvailableProfiles() {
    // Split from profile_manager:init so the tablet says which half of it is
    // slow: waiting on the reads, or the per-record work after they land.
    const nav = timeNav('profiles:load');
    try {
        logger.info('Attempting to load profiles from API...');
        // All three reads go out before anything here touches IndexedDB, and
        // before the migration check below, which does. An IndexedDB request
        // cannot complete while the main thread is busy, and the profile
        // selector runs its chart init and first paint -- about 130 ms on the
        // tablet -- immediately after calling us: measured there, that delayed
        // these requests by 240 ms, longer than the reads themselves take.
        // Neither KV read needs the profiles array to fetch, only to merge.
        const profilesFetch = getProfiles(); // This is an array of ProfileRecords
        const draftsFetch = fetchProfileDrafts();
        const overridesLoaded = loadProfileOverrides();

        // Now that the requests are out, the IndexedDB handle the migration
        // check and the fallback cache need. Memoized, and already open on a
        // warm page -- init() deliberately no longer awaits it ahead of us. A
        // failure to open must not throw away a perfectly good /profiles
        // response, so it is swallowed here and handled where IDB is read.
        await openDB().catch(() => {});

        // Legacy KV profiles move into /profiles once per device, ever. The
        // fetch above predates that move, so on the one visit that migrates
        // anything, take a fresh one.
        const migrated = await migrateKvProfilesToRest();
        // The first fetch is then orphaned; keep its rejection from surfacing
        // as an unhandled one, since nothing awaits it any more.
        if (migrated) profilesFetch.catch(() => {});
        const profilesFromApi = migrated ? await getProfiles() : await profilesFetch;
        nav.mark('fetched');

        // Process and populate in-memory cache
        availableProfiles = {};
        for (const profileRecord of profilesFromApi) {
            // DELETE is a soft delete (visibility='deleted'); includeHidden=true
            // still returns those records, so drop them or they reappear on reload.
            // 'hidden' covers two cases on the same field: a profile the user
            // explicitly hid (deleteOrHideProfile) -- revealed again by the
            // "show hidden profiles" toggle -- and a superseded version saveProfile
            // retires on an overwrite, kept for the editor's revert history. There
            // is no separate field to tell them apart, so 'hidden' records stay in
            // availableProfiles; renderProfiles()'s isShowingHidden check is what
            // keeps them out of the plain list. Dropping them here (as before) left
            // the toggle with nothing to reveal.
            if (profileRecord.visibility === 'deleted') continue;
            availableProfiles[profileRecord.id] = profileRecord;
        }

        logger.info(`Successfully loaded ${Object.keys(availableProfiles).length} profiles from API.`);

        // Local-only duplicates, merged in before overrides are folded on — a
        // draft's saved tile edits are keyed to its draft id, so the record
        // has to already be in availableProfiles or applyOverridesToRecords
        // below has nothing to attach them to. The read was started above; only
        // the merge is ordered here.
        nav.mark('records');
        mergeProfileDrafts(await draftsFetch);

        // The user's tile edits live in KV, not on the record — fold them on so
        // every `record.metadata.targetDoseWeight` read below sees them.
        await overridesLoaded;
        applyOverridesToRecords(availableProfiles);
        nav.mark('merged');

        // The IndexedDB copy is read only by a cold start that cannot reach
        // Decaid, so nothing on screen waits for it. Not awaiting it was not
        // enough: handing ~100 full profile records to IndexedDB
        // structured-clones them synchronously on the main thread, and on the
        // tablet that showed up as a 167 ms gap with no network traffic in it,
        // between the overrides read and the favorites reads. So it waits for
        // idle, by which time the list has been on screen for a while.
        whenIdle(() => {
            setSetting(PROFILES_CACHE_KEY, availableProfiles)
                .then(() => logger.info('Successfully synced profiles to IndexedDB cache.'))
                .catch(e => logger.warn('Could not sync profiles to the IndexedDB cache:', e));
        });

        nav.done();
        return { profilesFrom: 'API' };

    } catch (apiError) {
        logger.warn('API failed. Attempting to load profiles from IndexedDB fallback.', apiError);

        try {
            const profilesFromCache = await getSetting(PROFILES_CACHE_KEY);
            if (profilesFromCache && Object.keys(profilesFromCache).length > 0) {
                availableProfiles = profilesFromCache;
                await loadProfileDrafts();
                await loadProfileOverrides();
                applyOverridesToRecords(availableProfiles);
                logger.info(`Successfully loaded ${Object.keys(availableProfiles).length} profiles from IndexedDB cache.`);
                return { profilesFrom: 'IDB_CACHE' };
            } else {
                logger.error('API failed and IndexedDB cache is empty. No profiles could be loaded.');
                availableProfiles = {};
                return { profilesFrom: 'NONE' };
            }
        } catch (idbError) {
            logger.error('CRITICAL: API failed and also failed to read from IndexedDB cache.', idbError);
            availableProfiles = {};
            return { profilesFrom: 'NONE' };
        }
    }
}

// --- Local profile drafts (copy now, edit later) ---

// crypto.randomUUID() needs a secure context, which some WebView builds don't
// grant even on 127.0.0.1 — this app targets both, so stay with a plain
// timestamp+random id (same style as handleProfileClick's callId above).
function newDraftId() {
    return `draft:${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function draftRecord({ id, profile, parentId }) {
    return { id, profile, parentId: parentId ?? null, isDraft: true, isDefault: false, visibility: 'visible' };
}

async function persistDrafts() {
    await setValueInStore(SETTINGS_NAMESPACE, DRAFTS_KEY, profileDrafts);
}

/**
 * The KV read alone. Split out from the merge so the request can be in flight
 * while getProfiles() is still running: the fetch needs nothing from
 * availableProfiles, but the merge below overwrites entries in it and so has to
 * land after loadAvailableProfiles() has rebuilt it.
 */
async function fetchProfileDrafts() {
    try {
        const stored = await getValueFromStore(SETTINGS_NAMESPACE, DRAFTS_KEY);
        return (stored && typeof stored === 'object') ? stored : {};
    } catch (e) {
        logger.warn('Could not load profile drafts from KV:', e);
        return {};
    }
}

function mergeProfileDrafts(stored) {
    profileDrafts = stored;
    for (const [id, record] of Object.entries(profileDrafts)) {
        availableProfiles[id] = record;
    }
}

export async function loadProfileDrafts() {
    mergeProfileDrafts(await fetchProfileDrafts());
}

// Suffix `baseTitle` with " (n)" until it no longer collides with any known
// profile or draft title (excluding `excludeId`, so renaming a record in
// place doesn't collide with itself).
export function uniqueProfileTitle(baseTitle, excludeId) {
    const taken = new Set(
        Object.entries(availableProfiles)
            .filter(([id]) => id !== excludeId)
            .map(([, r]) => r.profile?.title)
            .filter(Boolean)
    );
    if (!taken.has(baseTitle)) return baseTitle;
    let n = 2;
    while (taken.has(`${baseTitle} (${n})`)) n++;
    return `${baseTitle} (${n})`;
}

// Duplicate an existing profile (real or already a draft) into a brand-new
// local-only draft. Give it a distinct title up front so it doesn't render as
// an exact duplicate of its source in the list before the user has touched it.
export async function duplicateProfileAsDraft(sourceId) {
    const source = availableProfiles[sourceId];
    if (!source?.profile) throw new Error('Profile not found');
    const id = newDraftId();
    // No excludeId: this is a new record, so the source's own title counts as
    // taken too — otherwise an untouched duplicate would keep its exact title.
    const title = uniqueProfileTitle(source.profile.title || 'Untitled', null);
    const profile = { ...JSON.parse(JSON.stringify(source.profile)), title };
    // Chain to the nearest real (server-backed) ancestor, not an intermediate
    // draft — draft ids aren't valid parentIds once this is eventually POSTed.
    const parentId = source.isDraft ? (source.parentId ?? null) : sourceId;
    const record = draftRecord({ id, profile, parentId });
    profileDrafts[id] = record;
    availableProfiles[id] = record;
    await persistDrafts();
    return record;
}

// Create a new draft, or overwrite an existing one in place (draftId given),
// from the editor's "Save as Draft" action.
export async function createOrUpdateDraft({ draftId, profile, parentId }) {
    const id = draftId || newDraftId();
    const record = draftRecord({ id, profile, parentId });
    profileDrafts[id] = record;
    availableProfiles[id] = record;
    await persistDrafts();
    return record;
}

export async function deleteProfileDraft(draftId) {
    delete profileDrafts[draftId];
    delete availableProfiles[draftId];
    await persistDrafts();
}

// A share-code (or other) import dedupes on the backend by content hash: if the
// imported profile's content matches one already on the device, REA silently
// returns that EXISTING record instead of creating a new one -- including one
// that is currently 'hidden' (a superseded revision kept for the editor's undo
// history) or 'deleted' (soft-deleted). loadAvailableProfiles() filters both
// out of `availableProfiles`, so a dedup hit on either would otherwise look
// exactly like "profile not found" to the importer even though nothing failed.
// Restore it to 'visible' and return it instead of leaving it invisible.
export async function resolveImportedProfile(profileId) {
    if (availableProfiles[profileId]) return availableProfiles[profileId];

    const allRecords = await getProfiles(); // includeHidden=true, see getProfiles()
    const record = allRecords.find((r) => r.id === profileId);
    if (!record) return null;

    const resolved = (record.visibility === 'hidden' || record.visibility === 'deleted')
        ? await updateProfileVisibility(profileId, 'visible')
        : record;

    availableProfiles[profileId] = resolved;
    await setSetting(PROFILES_CACHE_KEY, availableProfiles);
    return resolved;
}

function isValidAssignments(v) {
    return v && typeof v === 'object' && !Array.isArray(v);
}

async function getFavoritesInitializedFlag() {
    try {
        const reaFlag = await getValueFromStore(SETTINGS_NAMESPACE, FAVORITES_INITIALIZED_KEY);
        if (reaFlag === true) return true;
    } catch (e) {
        logger.warn('Could not read favorites-initialized flag from REA store:', e);
    }
    try {
        // This now runs concurrently with loadAvailableProfiles() rather than
        // after it, so the handle it used to be able to assume may still be
        // opening. Reading "not initialized" because the DB was not ready yet
        // is what triggers auto-populate over the user's own empty slots.
        await openDB();
        const idbFlag = await getSetting(FAVORITES_INITIALIZED_KEY);
        if (idbFlag === true) return true;
    } catch (e) {
        logger.warn('Could not read favorites-initialized flag from IDB:', e);
    }
    return false;
}

let assignmentsReadOk = true; // false when the last loadAssignments() could not reach the Decaid store

export async function loadAssignments() {
    logger.info('Loading assignments...');
    assignmentsReadOk = true;
    try {
        // 1. Try to fetch from the primary source (REA store)
        const reaAssignments = await getValueFromStore(SETTINGS_NAMESPACE, FAVORITES_KEY);

        if (isValidAssignments(reaAssignments)) {
            logger.info('Loaded assignments from REA store.');
            favoriteAssignments = reaAssignments;
            const changed = validateButtonIndices();
            // REA already has this data — only write back (REA round trip + IDB)
            // when validation actually changed something. Otherwise it's a
            // pointless ~200ms round trip writing back what we just read.
            if (changed) {
                await setValueInStore(SETTINGS_NAMESPACE, FAVORITES_KEY, favoriteAssignments);
                await setSetting(FAVORITES_KEY, favoriteAssignments);
            }
            return favoriteAssignments;
        }

        // 2. If REA has no data, try the local backup (IndexedDB)
        logger.warn('No assignments in REA store, checking IndexedDB backup...');
        const idbAssignments = await getSetting(FAVORITES_KEY);

        // The read above succeeded and found nothing, so restoring the backup into
        // the store is safe (first-run migration / wiped store).
        if (planAssignmentsLoad({ readOk: true, remote: reaAssignments, backup: idbAssignments }).writeBack) {
            logger.info('Loaded assignments from IndexedDB backup.');
            favoriteAssignments = idbAssignments;
            validateButtonIndices();
            // Save validated data back to REA store AND local backup to prevent stale data on next load
            await setValueInStore(SETTINGS_NAMESPACE, FAVORITES_KEY, favoriteAssignments);
            await setSetting(FAVORITES_KEY, favoriteAssignments);
            return favoriteAssignments;
        }

        // 3. If neither source has data, leave slots null so init() auto-populates from history/fallbacks.
        logger.info('No assignments found in REA or IDB. Deferring to auto-populate.');
        favoriteAssignments = {};
        for (let i = 0; i < FAV_COUNT; i++) {
            favoriteAssignments[i] = null;
        }

    } catch (error) {
        // This catch block handles network failures when trying to reach the REA store.
        assignmentsReadOk = false;
        logger.error('Failed to load from REA store. Falling back to IndexedDB.', error);
        try {
            const idbAssignments = await getSetting(FAVORITES_KEY);
            if (planAssignmentsLoad({ readOk: false, remote: null, backup: idbAssignments }).source === 'backup') {
                logger.info('Successfully loaded from IndexedDB backup during fallback.');
                favoriteAssignments = idbAssignments;
                validateButtonIndices();
                // Local use only. The read failed, so the store may hold another
                // device's newer favourites; writing the backup over them would
                // lose those. The next successful save or load reconciles.
            } else {
                 // Both stores empty — leave slots null so init() auto-populates.
                 logger.warn('IndexedDB backup is also empty. Deferring to auto-populate.');
                 favoriteAssignments = {};
                 for (let i = 0; i < FAV_COUNT; i++) {
                     favoriteAssignments[i] = null;
                 }
            }
        } catch (idbError) {
            logger.error('CRITICAL: Failed to load from both REA store and IndexedDB backup.', idbError);
        }
    }
    return favoriteAssignments;
}

async function saveAssignments({ markUserInitialized = true } = {}) {
    logger.info('Saving assignments to REA store and IndexedDB backup...');

    // markUserInitialized: when true, persist a flag indicating user has intentionally
    // set assignments (even an all-empty state via clearing slots). init() reads this
    // to decide whether to auto-populate defaults. autoPopulate passes false so a
    // failed first-run populate can retry on the next launch.
    const tasks = [
        setValueInStore(SETTINGS_NAMESPACE, FAVORITES_KEY, favoriteAssignments),
        setSetting(FAVORITES_KEY, favoriteAssignments)
    ];
    if (markUserInitialized) {
        tasks.push(setValueInStore(SETTINGS_NAMESPACE, FAVORITES_INITIALIZED_KEY, true));
        tasks.push(setSetting(FAVORITES_INITIALIZED_KEY, true));
    }
    const results = await Promise.allSettled(tasks);

    if (results[0].status === 'fulfilled') {
        logger.info('Assignments saved to REA store successfully.');
    } else {
        logger.error('Failed to save assignments to REA store:', results[0].reason);
    }

    if (results[1].status === 'fulfilled') {
        logger.info('Assignments saved to IndexedDB backup successfully.');
    } else {
        logger.error('Failed to save assignments to IndexedDB backup:', results[1].reason);
    }
}

export function setActiveProfile(profileId) {
    activeProfileId = profileId;
    // Flow calibration is an app-wide Decaid setting, so "this profile's
    // multipliers" only exist while the profile is active: push them here, and
    // fall back to the user's own baseline for a profile that has none. Not
    // awaited — a switch must not wait on a settings round-trip, and the call
    // swallows its own failures.
    applyFlowCalibrationForProfile(profileId);
}

// Bind activeProfileId to the profile the machine has loaded, by title.
//
// Tile edits are saved onto the active record's metadata, and until this
// existed the id was only ever set by tapping a favourite / picking in the
// selector, plus a boot-time match that scanned ONLY the five favourite slots.
// So after a reload with a profile that is not on a favourite button, every
// dose/yield/grind/temp edit was written to the workflow and then dropped on
// the floor -- and the next profile switch showed the profile's own numbers
// again. Called on every loadInitialData, which is also the path a profile
// switch made elsewhere goes through.
export function syncActiveProfileFromTitle(title) {
    let key = resolveProfileKeyByTitle(availableProfiles, title, translateProfileTitle);
    // Several records can share a title (an edited copy of a favourite). Keep the one
    // already active, or the one a favourite slot holds, so the slot's highlight
    // survives the rebind (#150).
    if (key) {
        // A hidden (superseded) record never wins the tie-break: it is not what the user runs.
        const sameTitle = k => !!k && availableProfiles[k]?.visibility !== 'hidden'
            && availableProfiles[k]?.profile?.title === availableProfiles[key]?.profile?.title;
        if (sameTitle(activeProfileId)) key = activeProfileId;
        else key = Object.values(favoriteAssignments || {}).find(sameTitle) ?? key;
    }
    if (key) {
        activeProfileId = key;
        applyFlowCalibrationForProfile(key);
        logger.info(`Active profile bound to ${key} ("${title}")`);
    } else {
        activeProfileId = null;
        logger.warn(`No stored profile matches loaded profile "${title}" — tile edits will not persist.`);
    }
    return key;
}

export function getActiveProfileRecord() {
    if (!activeProfileId || !availableProfiles[activeProfileId]) return null;
    return availableProfiles[activeProfileId];
}

export function getActiveProfileId() {
    return availableProfiles[activeProfileId] ? activeProfileId : null;
}

// The last rung of the steam re-arm chain (api.setSteamProfileFallback): what
// the user saved against the profile that is loaded, a favourite included.
// Reached only when neither a DYE2 recipe nor the remembered last-used value
// can say what the heater should come back to.
//
// 0 is skipped on purpose. It is not a duration, it is the heater switched off,
// and feeding it back into the re-arm would switch it straight off again.
export function activeProfileSteamFallback() {
    const overrides = getProfileOverride(getActiveProfileId()) || {};
    const positive = (v) => (typeof v === 'number' && v > 0 ? v : null);
    return {
        duration: positive(overrides.targetSteamDuration),
        flow: positive(overrides.targetSteamFlow),
    };
}

// getActiveProfileId() answers null for an id the cache has not caught up with
// (a page reached before loadAvailableProfiles, a profile just saved under a
// new id). For "is this the profile the machine is running?" that is the wrong
// answer, so compare the id itself.
export function isActiveProfile(profileId) {
    return !!profileId && activeProfileId === profileId;
}

// Serialize override read-modify-write so concurrent edits and resets can't
// clobber each other. Without this, two writers read the same base values and
// the last write to resolve wins — silently dropping the other's user-entered
// numbers. Each task re-reads the overrides inside the chain, after the prior write.
// ponytail: single global chain; fine because all writes target the one active
// profile. Per-id queues only if multiple profiles ever mutate concurrently.
let metadataWriteChain = Promise.resolve();
function queueMetadataWrite(task) {
    const run = metadataWriteChain.then(task, task);
    metadataWriteChain = run.catch(() => {}); // keep the queue alive past failures
    return run;
}

// Write an override for `profileId` to KV, then fold it onto the cached record
// so the metadata reads elsewhere (and the IDB fallback cache) agree with it.
function mutateProfileOverrides(profileId, fields) {
    return queueMetadataWrite(async () => {
        const merged = await saveProfileOverride(profileId, fields);
        const record = availableProfiles[profileId];
        if (!record) return null;
        record.metadata = { ...(record.metadata || {}), ...merged };
        await setSetting(PROFILES_CACHE_KEY, availableProfiles);
        return record;
    });
}

// Drop every saved override for `profileId`: KV first, then the cached record.
// Numbers written by an older build still sit in the profile's server-side
// metadata, so strip those too or the reset comes back on the next reload.
const OVERRIDE_METADATA_KEYS = ['targetDoseWeight', 'targetYield', 'grinderSetting', 'brewTemperature', 'targetSteamDuration', 'targetSteamFlow'];
function dropProfileOverrides(profileId) {
    return queueMetadataWrite(async () => {
        await clearProfileOverride(profileId);
        const record = availableProfiles[profileId];
        if (!record) return null;
        const meta = record.metadata || {};
        const { targetDoseWeight, targetYield, grinderSetting, brewTemperature, targetSteamDuration, targetSteamFlow,
            weightFlowMultiplier, volumeFlowMultiplier, ...rest } = meta;
        record.metadata = rest;
        if (OVERRIDE_METADATA_KEYS.some(key => key in meta)) {
            try {
                availableProfiles[profileId] = await updateProfileMetadata(profileId, rest);
            } catch (e) {
                logger.warn(`Failed to strip legacy metadata overrides for ${profileId}:`, e);
            }
        }
        await setSetting(PROFILES_CACHE_KEY, availableProfiles);
        return availableProfiles[profileId];
    });
}

// Fold the user's saved brew temperature onto a COPY of a profile. The saved
// number is where the profile's first step sits; every other step keeps its own
// distance from it (brew-temp.js), so the profile's shape survives. A profile
// with no saved override, or with no steps, comes back untouched. Never mutates
// the cached record, which is what the shape is measured from.
export function withSavedBrewTemp(profile, metadata) {
    const temp = metadata?.brewTemperature;
    if (!Number.isFinite(temp) || !Array.isArray(profile?.steps)) return profile;
    return profileAtBrewTemp(profile, temp);
}

// Steam duration/flow aren't profile fields (they live on the workflow, not
// profile.steps), so unlike dose/yield/grind they can't ride along in an
// updateWorkflow call -- they need their own setter calls. Only push
// when this profile actually has a saved value; with no record, leave whatever
// the machine is currently set to alone. Every way into a profile switch calls
// this -- the favourite buttons, the selector's Confirm and its context-menu
// assign -- so a saved steam setting is not lost depending on which one is used.
export async function applySavedSteamSettings(metadata) {
    const savedSteamDuration = metadata?.targetSteamDuration;
    const savedSteamFlow = metadata?.targetSteamFlow;
    if (savedSteamDuration == null && savedSteamFlow == null) return;
    try {
        // Sequential, not Promise.all: both PUT the same workflow record's
        // steamSettings sub-object -- running them concurrently
        // risks one write clobbering the other depending on Decaid's merge
        // order. One extra await here is once per profile switch.
        if (savedSteamDuration != null) await setTargetSteamDuration(savedSteamDuration);
        if (savedSteamFlow != null) await setTargetSteamFlow(savedSteamFlow);
        updateSteamDisplay({
            ...(savedSteamDuration != null && { targetSteamDuration: savedSteamDuration }),
            ...(savedSteamFlow != null && { targetSteamFlow: savedSteamFlow }),
        });
    } catch (e) {
        logger.warn('Failed to apply saved steam settings for profile:', e);
    }
}

// The dose 'Use Profile Defaults' falls back to. A grind setting belongs to the
// grinder and the beans, and a dose to the basket -- neither is a property of the
// profile, and Decaid's Profile schema carries no dose at all (profile.dart
// toJson(): version, title, notes, author, beverage_type, steps, target_volume,
// target_weight, target_volume_count_start, tank_temperature). The dose lives
// only on the workflow context, so a reset that is asked to forget the user's
// number has no recipe number to go back to and needs a stock basket.
//
// NOT a fallback for a profile switch: a switch sends the profile's own override
// or nothing at all, so the live dose stands whoever set it (profileSwitchDial).
export const DEFAULT_DOSE_WEIGHT = 18;

// What the grind tile reads after 'Use Profile Defaults'. There is no grind in a
// profile, so a reset has no recipe number to go back to -- it blanks the tile to
// zero, and pins that so coming back to the profile still reads zero.
export const RESET_GRINDER_SETTING = '0';

// The one way a profile record reaches the machine. Every entry point -- the
// favourite buttons, the selector's Confirm, the editor's SAVE -- goes through
// here so the mid-shot guard and the saved dose/yield/grind/brew-temp folds
// cannot drift apart again (they were three copies, see the stale
// "applyProfileToMachine" comments this replaces).
//
// Returns 'sent', 'deferred' (held until the shot ends) or 'failed'.
export async function sendProfileRecordToMachine(record) {
    if (!record?.profile) return 'failed';
    const { currentMachineState } = await import('./api.js');
    if (profileSendBlocked(currentMachineState)) {
        setPendingProfileSend(record);
        return 'deferred';
    }
    const meta = record.metadata || {};
    const dial = profileSwitchDial(meta, record.profile.target_weight);
    const targetYield = dial.targetYield;
    // The UI yield override lives in metadata, but a non-autonomous machine
    // stops on profile.target_weight -- fold it into a copy so the sent profile
    // matches the number the user set, and fold a saved brew temp the same way.
    const profile = withSavedBrewTemp(
        targetYield > 0 ? { ...record.profile, target_weight: targetYield } : record.profile, meta);
    try {
        await updateWorkflow({
            profile,
            context: {
                ...dial,
                // The profile changed, so the recipe being dialled in is no
                // longer this one (dye2#36).
                ...recipeIdPatch(null),
            },
        }, 'profile.send');
    } catch (err) {
        logger.warn('Could not send profile to the machine:', err);
        return 'failed';
    }
    // The machine runs this record now, so tile edits belong to its id.
    clearPendingProfileSend();
    setActiveProfile(record.id);
    return 'sent';
}

// Called when the machine leaves espresso. Sends whatever the user asked for
// during the shot; nothing held means nothing to do.
export async function flushPendingProfileSend() {
    const { takePendingProfileSend } = await import('./profile-send-gate.js');
    const held = takePendingProfileSend();
    if (!held) return 'idle';
    const result = await sendProfileRecordToMachine(held);
    if (result === 'sent') {
        showToast(`${getTranslation('Profile Set')}: ${translateProfileTitle(held.profile.title)}`, 3000, 'success');
    }
    return result;
}

export async function saveContextToActiveProfile(fields) {
    // Last-ditch bind: the machine's profile is on screen even when nothing has
    // set the id this session. Better than dropping the user's number.
    if (!activeProfileId || !availableProfiles[activeProfileId]) {
        syncActiveProfileFromTitle(document.getElementById('profile-name')?.textContent);
    }
    if (!activeProfileId || !availableProfiles[activeProfileId]) {
        logger.warn('No active profile — tile edit not persisted:', fields);
        return;
    }
    const profileId = activeProfileId; // pin target across the async queue wait
    try {
        // Straight to KV, keyed by profile id: Decaid replaces a bundled
        // profile's metadata map wholesale when it re-seeds it, and used to take
        // the user's numbers with it.
        await mutateProfileOverrides(profileId, fields);
        logger.info(`Saved context to profile ${profileId}:`, fields);
    } catch (error) {
        logger.error('Failed to save context to profile:', error);
    }
}

// Push a stored profile onto the machine using its own dose/yield defaults.
// Used by the wake-lock "load profile on wake" setting, so it targets an
// arbitrary profileId rather than activeProfileId.
// DYE2 has a recipe selected and the workflow already holds `profile`: re-sending the
// profile's saved dose/yield/grind/temperature (wake, tapping the loaded profile's
// button) would overwrite the recipe being dialled in, and DYE2 would record it (#153).
async function recipeHoldsDial(profile) {
    try {
        if (localStorage.getItem('streamline.dye2Enabled') !== 'true') return false;
        const sel = await getKVValue(DYE2_KV_NAMESPACE, 'selection');
        if (sel?.kind !== 'recipe' || sel.id == null) return false;
        const live = (await getWorkflow())?.profile;
        return !!live && profileFingerprint(live) === profileFingerprint(profile);
    } catch (e) { return false; }
}

export async function loadProfileForWake(profileId) {
    let profile = availableProfiles[profileId]?.profile;

    // The stored id can go stale: editing a profile retires the source record
    // (visibility 'hidden', kept in availableProfiles for revert history) and
    // promotes a new id for the edited copy (profile_editor.js's save flow).
    // A hidden record would load the pre-edit content, so resolve forward by
    // title to the visible record, same fallback active-profile.js uses.
    const stored = availableProfiles[profileId];
    if (!stored || stored.visibility === 'hidden') {
        try {
            const staleTitle = stored?.profile?.title
                ?? (await getProfiles()).find(r => r.id === profileId)?.profile?.title; // includeHidden=true
            const resolvedKey = staleTitle && resolveProfileKeyByTitle(availableProfiles, staleTitle, translateProfileTitle);
            if (resolvedKey && resolvedKey !== profileId) {
                profile = availableProfiles[resolvedKey].profile;
                logger.audit(`wake-profile: ${profileId} superseded, resolved by title to ${resolvedKey}`);
                profileId = resolvedKey;
                localStorage.setItem('wakeProfileId', profileId);
            }
        } catch (error) {
            logger.warn('Failed to resolve superseded wake profile by title:', error);
        }
    }

    if (!profile) {
        logger.warn(`Wake profile ${profileId} not found — skipping.`);
        return false;
    }
    if (await recipeHoldsDial(profile)) {
        setActiveProfile(profileId);
        logger.audit(`wake-profile: ${profileId} already loaded under a DYE2 recipe, dial left alone`);
        return true;
    }
    // Waking onto a profile is a profile switch, so it owes the same saved
    // overrides as the three interactive paths -- and leaves the live dial-in
    // alone where this profile has none (profileSwitchDial).
    const meta = availableProfiles[profileId]?.metadata || {};
    const dial = profileSwitchDial(meta, profile.target_weight);
    const targetYield = dial.targetYield;
    // Same fold as sendProfileRecordToMachine: a non-autonomous machine stops on
    // profile.target_weight, so a yield override has to reach the sent profile,
    // and a saved brew temp has to survive the wake.
    const profileToSend = withSavedBrewTemp(
        targetYield > 0 ? { ...profile, target_weight: targetYield } : profile, meta);
    try {
        const wakePatch = { profile: profileToSend, context: { ...dial, ...recipeIdPatch(null) } };
        let held = false;
        for (let attempt = 0; attempt < 2 && !held; attempt++) {
            if (attempt) logger.warn(`Wake profile ${profileId} did not stick; retrying once.`);
            try {
                const written = await updateWorkflow(wakePatch, 'profile.wake');
                held = workflowHoldsProfile(await getWorkflow(), written?.profile);
            } catch (error) {
                logger.warn(`Wake profile ${profileId} write failed:`, error);
            }
        }
        if (!held) {
            logger.error(`Wake profile ${profileId} still not on the machine after retry.`);
            return false;
        }
        logger.audit(`wake-profile: ${profileId} verified on /workflow`);
        setActiveProfile(profileId);
        // Steam rides its own setters, not the workflow context.
        await applySavedSteamSettings(meta);
        // Don't rely on the racy, unawaited loadInitialData() call app.js fires
        // alongside this one to catch #profile-name up — its GET /workflow can
        // resolve before this PUT commits and paint the pre-sleep title.
        updateProfileName(translateProfileTitle(profile.title));
        logger.info(`Wake profile loaded: ${profileId}`);
        return true;
    } catch (error) {
        logger.error('Failed to load wake profile:', error);
        return false;
    }
}

// Strip the user's saved overrides (dose/yield/grind) from the active profile's
// metadata and re-apply the profile's own baked-in numbers to the machine + UI.
export async function resetActiveProfileToDefaults() {
    if (!activeProfileId || !availableProfiles[activeProfileId]) return false;
    const profileId = activeProfileId; // pin target across the async queue wait
    const profile = availableProfiles[profileId].profile;
    if (!profile) return false;

    // Drop override keys, going through the same write queue as edits so a
    // reset and an in-flight edit can't clobber each other. Strip is computed
    // against the freshest metadata (spread-merge can't delete, so rebuild).
    try {
        await dropProfileOverrides(profileId);
    } catch (error) {
        logger.error('Failed to clear profile overrides:', error);
        return false;
    }

    // If the user switched profiles while we were queued, the machine/UI now
    // reflect a different profile — don't stomp it with these defaults.
    if (activeProfileId !== profileId) return true;

    // The dropped overrides included any per-profile flow calibration, so put
    // the user's baseline multipliers back on the machine. After the guard:
    // the profile that is loaded now owns the live setting, not this one.
    applyFlowCalibrationForProfile(profileId);

    // Re-send the profile using its own defaults (no overrides). WorkflowContext
    // requires numeric targetDoseWeight/targetYield (schema: number/double), and
    // target_weight can be a legacy TCL string, so coerce it. The dose is not a
    // profile field at all (see DEFAULT_DOSE_WEIGHT): with the user's override
    // dropped, the stock basket is the only default there is to reset to.
    const targetDoseWeight = DEFAULT_DOSE_WEIGHT;
    const parsedYield = parseFloat(profile.target_weight);
    const targetYield = isNaN(parsedYield) ? 0 : parsedYield;
    let sentWorkflow;
    try {
        sentWorkflow = await updateWorkflow({ profile, context: { targetDoseWeight, targetYield, grinderSetting: null, ...recipeIdPatch(null) } }, 'profile.resetDefaults');
    } catch (error) {
        logger.error('Failed to re-apply profile defaults to workflow:', error);
        return false;
    }

    // Tiles come from what Rea echoed back, so they show the machine's numbers.
    applyWorkflowToMainPageUI(sentWorkflow, { updateName: false });
    const grindEl = document.getElementById('grind-value');
    if (grindEl) grindEl.textContent = RESET_GRINDER_SETTING;

    // Pin what the reset landed on as this profile's own numbers, exactly as if
    // the user had typed them -- but only for the two fields the profile schema
    // cannot answer for. Dose and grind are not profile fields, so with nothing
    // saved the next switch back here would fall through to the last dose and
    // grind set on some other profile and quietly undo the reset. Yield and brew
    // temperature need no pin: they come from the recipe, which is what the reset
    // put on the machine. Not remembered as the last values set either -- a reset
    // is this profile's business and must not follow the user onto others.
    try {
        await mutateProfileOverrides(profileId, { targetDoseWeight, grinderSetting: RESET_GRINDER_SETTING });
    } catch (error) {
        logger.warn(`Reset applied but its numbers were not pinned for ${profileId}:`, error);
    }
    logger.info(`Reset profile ${activeProfileId} to its default numbers.`);
    return true;
}

export async function saveGrindToActiveProfile(grindValue) {
    logger.debug(`[saveGrindToActiveProfile] grindValue=${grindValue} activeProfileId=${activeProfileId} profileFound=${!!availableProfiles[activeProfileId]}`);
    return saveContextToActiveProfile({ grinderSetting: String(grindValue) });
}

// Favourite-profile button text follows skin.tcl exactly: one fixed size, wrap
// only. skin.tcl:263 loads Inter-Bold13 -- load_font size 13, so int(0.65 * 13)
// = 8pt = 24px at the 1920x1200 / fontm 0.65 reference -- and skin.tcl:2255 sets
// dbutton_label width 300 canvas px = 225 here, which is the button's content
// box. dui has no shrink-to-fit, so neither do we; long titles wrap and, past
// what fits, clip. Size and wrap width live in index.html on the buttons.

export function updateButtonUI() {
    const mainPage = document.getElementById('main-page');
    if (mainPage && mainPage.style.display === 'none') return;
    for (let i = 0; i < FAV_COUNT; i++) {
        const button = favoriteButtons[i];
        const profileKey = favoriteAssignments[i];
        const profileRecord = availableProfiles[profileKey];

        if (button && profileRecord && profileRecord.profile) {
            let translatedTitle = translateProfileTitle(profileRecord.profile.title);
            // Strip category prefix: any " / " (space-slash-space) is treated as a
            // category delimiter — keep only the tail. Covers "A. Espresso-Advanced /",
            // "A-Flow /", "B. Espresso-Pressure /" etc.
            if (translatedTitle && translatedTitle.includes(' / ')) {
                translatedTitle = translatedTitle.split(' / ').pop();
            }
            // Strip short uppercase tag prefix like "GHC/", "DE1/" without spaces.
            // Requires 2+ uppercase/digit chars so "A/B testing" or "Light/Medium" stay intact.
            if (translatedTitle) {
                translatedTitle = translatedTitle.replace(/^[A-Z][A-Z0-9]+\s*\/\s*/, '');
            }
            // Any remaining "/" (e.g. "Tea portafilter/Yunnan green") is treated as a
            // category delimiter too — keep only the tail so long category+name
            // combos don't get shrunk illegibly small on the button.
            if (translatedTitle && translatedTitle.includes('/')) {
                translatedTitle = translatedTitle.split('/').pop().trim();
            }
            button.textContent = translatedTitle || 'Untitled';
            fitTextToBox(button); // long names wrap past the fixed 98px box
            if (activeProfileId && profileKey === activeProfileId) {
                button.classList.remove('text-[var(--mimoja-blue-v2)]', 'text-[var(--profile-button-text-color)]', 'bg-[var(--profile-button-background-color)]');
                button.classList.add('text-[var(--button-primary-text)]', 'bg-[var(--mimoja-blue-v2)]');
            } else {
                button.classList.remove('text-[var(--button-primary-text)]', 'bg-[var(--mimoja-blue-v2)]');
                button.classList.add('text-[var(--mimoja-blue-v2)]', 'text-[var(--profile-button-text-color)]', 'bg-[var(--profile-button-background-color)]');
            }
        }
        else if (button) {
            button.textContent = '';
            fitTextToBox(button); // clears any shrink left by a previous long name
            button.classList.remove('text-[var(--button-primary-text)]', 'bg-[var(--mimoja-blue-v2)]');
            button.classList.add('text-[var(--mimoja-blue-v2)]', 'text-[var(--profile-button-text-color)]', 'bg-[var(--profile-button-background-color)]');
        }
    }
}

export async function verifyProfileChange(sentProfileTitle, retries = 5, delay = 300) {
    if (retries <= 0) {
        logger.error(`Profile verification failed after multiple retries. Sent '${sentProfileTitle}'.`);
        return false;
    }

    const currentWorkflow = await getWorkflow();
    const activeProfileTitle = currentWorkflow?.profile?.title;

    if (sentProfileTitle === activeProfileTitle) {
        logger.info('Verification successful. Active profile matches sent profile.');
        return true;
    } else {
        logger.warn(`Verification attempt failed. Retrying... (${retries - 1} left). Sent: '${sentProfileTitle}', Active: '${activeProfileTitle}'`);
        await new Promise(resolve => setTimeout(resolve, delay));
        return verifyProfileChange(sentProfileTitle, retries - 1, delay);
    }
}

async function handleProfileClick(index) {
    if (index < 0 || index >= FAV_COUNT) {
        logger.error(`Invalid button index ${index} in handleProfileClick - must be between 0 and ${FAV_COUNT - 1}`);
        return;
    }

    // Empty slot: route straight to selector for assignment instead of nagging with a toast
    if (!favoriteAssignments[index] || !availableProfiles[favoriteAssignments[index]]) {
        logger.info(`Tap on unassigned favorite button ${index}. Navigating to profile selector.`);
        sessionStorage.setItem('pendingAssignmentIndex', index);
        loadPage('src/profiles/profile_selector.html');
        return;
    }

    // Never write profile frames into a shot the machine is running -- see
    // profile-send-gate.js. Hold the switch; app.js sends it when the shot ends.
    const { currentMachineState } = await import('./api.js');
    if (profileSendBlocked(currentMachineState)) {
        setPendingProfileSend(availableProfiles[favoriteAssignments[index]]);
        showToast(getTranslation('The machine is brewing — this profile loads when the shot ends.'), 4000, 'info');
        return;
    }

    // Add a unique identifier to track this specific call
    const callId = Date.now() + Math.random();
    logger.info(`handleProfileClick called with index ${index}, callId: ${callId}, profileUpdateInProgress: ${profileUpdateInProgress}`);

    // Check the global flag to prevent duplicate execution
    if (profileUpdateInProgress) {
        logger.warn(`Profile update already in progress. Skipping duplicate call with callId: ${callId}`);
        return;
    }

    // Set the global flag to indicate a profile update is in progress
    profileUpdateInProgress = true;

    // Get the button element to apply waiting state
    const button = favoriteButtons[index];

    // Apply waiting state to the button by replacing the background class
    if (button) {
        button.classList.remove('bg-[var(--profile-button-background-color)]');
        button.classList.add('bg-[var(--fav-button-wait)]');
    }

    const profileKey = favoriteAssignments[index];
    const profileRecord = availableProfiles[profileKey];

    const profile = profileRecord.profile;

    logger.info(`Sending profile '${profile.title}' to REA (callId: ${callId})...`);
    let profileSuccessfullySet = false;
    const meta = profileRecord.metadata || {};
    // This profile's own saved dose and grind, and silence where it has none, so
    // the live dial-in stands (profileSwitchDial). Yield is a profile field, so
    // the recipe answers for it.
    const dial = profileSwitchDial(meta, profile.target_weight);
    const displayYield = dial.targetYield;
    // The UI yield override lives in metadata (targetYield), but on non-autonomous
    // machines Rea's stop-at-weight reads profile.target_weight — so a metadata-only
    // yield never reaches the machine's stop and the shot runs past it. Fold the
    // override into a *copy* of the profile (don't mutate the cached record) so the
    // sent target_weight matches the number the user set.
    // Brew temp is a saved override like dose/yield/grind -- without this the
    // cached record's baked-in temperature would silently undo the user's edit
    // every time they switch away and back.
    const profileToSend = withSavedBrewTemp(
        displayYield > 0 ? { ...profile, target_weight: displayYield } : profile, meta);
    try {
        // Skip the sendProfile call since updateWorkflow can handle sending the profile
        logger.info(`Skipping sendProfile call, using updateWorkflow directly (callId: ${callId})`);

        const held = await recipeHoldsDial(profile);
        const workflowResponse = held
            ? await getWorkflow()
            : await updateWorkflow({
                profile: profileToSend,
                context: { ...dial, ...recipeIdPatch(null) }
            }, 'profile.send');
        // Paint the tiles from the workflow Rea echoed back rather than from the
        // numbers we meant to send, so what the user reads is what the machine
        // will actually brew with -- no guessing whether a value stuck.
        applyWorkflowToMainPageUI(workflowResponse, { updateName: false });

        // Use the response from updateWorkflow to confirm the profile was set
        if (workflowResponse && workflowResponse.profile && workflowResponse.profile.title === profile.title) {
            profileSuccessfullySet = true;
            logger.info(`Profile successfully set (callId: ${callId})`);
            // Not from the workflow: the tile shows the translated title.
            const translatedTitle = translateProfileTitle(profile.title);
            updateProfileName(translatedTitle);

            // The one tile applyWorkflowToMainPageUI cannot paint: a null grind
            // means nothing is known, and leaving the previous profile's number
            // standing would claim the machine is set to it.
            if (workflowResponse.context?.grinderSetting == null) {
                const grindEl = document.getElementById('grind-value');
                if (grindEl) grindEl.textContent = '—';
            }

            if (!held) await applySavedSteamSettings(meta);

            activeProfileId = profileKey;

            favoriteButtons.forEach((btn, i) => {
                const activeBgClass = 'bg-[var(--mimoja-blue-v2)]';
                const activeTextClass = 'text-[var(--button-primary-text)]';
                const inactiveTextClass = 'text-[var(--mimoja-blue-v2)]';
                const defaultTextClass = 'text-[var(--profile-button-text-color)]';
                const defaultBgClass = 'bg-[var(--profile-button-background-color)]';

                if (i === index) {
                    btn.classList.add(activeBgClass, activeTextClass);
                    btn.classList.remove(inactiveTextClass, defaultTextClass, defaultBgClass);
                } else {
                    btn.classList.remove(activeBgClass, activeTextClass);
                    btn.classList.add(inactiveTextClass, defaultTextClass, defaultBgClass);
                }
            });
        } else {
            logger.warn(`Profile may not have been set correctly (callId: ${callId}). Response did not match expected profile.`);
        }
    }
    catch (error) {
        logger.error(`Failed to update profile (callId: ${callId}):`, error);
    } finally {
        // Always reset the flag in the finally block to ensure it gets reset even if there's an error
        profileUpdateInProgress = false;
        // Remove the waiting state from the button and restore original background only on failure
        if (button) {
            button.classList.remove('bg-[var(--fav-button-wait)]');
            if (!profileSuccessfullySet) {
                button.classList.add('bg-[var(--profile-button-background-color)]');
            }
        }
        logger.info(`handleProfileClick completed (callId: ${callId}), reset profileUpdateInProgress flag`);
    }
}

// Reports what actually happened, so callers can pick the right toast:
//   'assigned'  - a new assignment was made; show a success toast
//   'rejected'  - refused because the profile is already on a favourite (any of
//                 them, the pressed one included); this function has already shown
//                 the error toast naming that button, so the caller must not
//                 overwrite it with a success message of its own
//   'unchanged' - no-op: invalid button index
export async function assignProfile(buttonIndex, profileKey) {
    if (buttonIndex < 0 || buttonIndex >= FAV_COUNT) {
        logger.error(`Invalid button index ${buttonIndex} passed to assignProfile - must be between 0 and ${FAV_COUNT - 1}`);
        return 'unchanged';
    }

    // Reject if profileKey is already on ANY favorite button — including the one
    // being pressed. Re-assigning to the same button is a no-op, but staying silent
    // there reads as "nothing happened", so it is reported the same as any other
    // duplicate: the user always gets told which button already holds the profile.
    if (profileKey) {
        for (let i = 0; i < FAV_COUNT; i++) {
            if (favoriteAssignments[i] === profileKey) {
                logger.info(`Rejecting assign: profile '${profileKey}' already on button ${i}.`);
                const title = translateProfileTitle(availableProfiles[profileKey]?.profile?.title);
                showToast(`${title ? `'${title}'` : 'Profile'} already assigned to favorite ${i + 1}`, 3000, 'error');
                document.getElementById('profile_modal')?.close();
                return 'rejected';
            }
        }
    }

    logger.info(`Assigning profile '${profileKey}' to button ${buttonIndex}`);
    favoriteAssignments[buttonIndex] = profileKey;
    await saveAssignments();
    updateButtonUI();
    document.getElementById('profile_modal')?.close();
    return 'assigned';
}

function openProfileSelectionModal(buttonIndex) {
    currentButtonIndex = buttonIndex;
    const modal = document.getElementById('profile_modal');
    const container = document.getElementById('profile-list-container');
    if (!modal || !container) return;

    container.innerHTML = ''; // Clear previous list

    for (const profileKey in availableProfiles) {
        const profileRecord = availableProfiles[profileKey];
        if (profileRecord && profileRecord.profile) {
            const item = document.createElement('button');
            item.className = 'btn btn-ghost justify-start';
            const translatedTitle = translateProfileTitle(profileRecord.profile.title);
            item.textContent = translatedTitle;
            item.addEventListener('click', () => {
                assignProfile(buttonIndex, profileKey);
            });
            container.appendChild(item);
        }
    }

    modal.showModal();
}

function openFavoriteContextMenu(button, index) {
    const profileKey = favoriteAssignments[index];
    const profileRecord = profileKey ? availableProfiles[profileKey] : null;
    const assigned = !!profileRecord;
    const title = assigned ? translateProfileTitle(profileRecord.profile.title) : null;

    const items = assigned
        ? [
            { label: `${getTranslation('Edit')} "${title}"`, onSelect: () => {
                window.__pendingEditProfile = profileRecord;
                loadPage('src/profiles/profile_editor.html');
            } },
            { label: getTranslation('Replace with'), onSelect: () => {
                sessionStorage.setItem('pendingAssignmentIndex', index);
                loadPage('src/profiles/profile_selector.html');
            } },
            { divider: true },
            { label: getTranslation('Clear button'), danger: true, onSelect: async () => {
                favoriteAssignments[index] = null;
                await saveAssignments();
                updateButtonUI();
                showToast(`Favorite ${index + 1} cleared`, 2000, 'info');
            } },
        ]
        : [
            { label: getTranslation('Browse Profiles'), onSelect: () => {
                sessionStorage.setItem('pendingAssignmentIndex', index);
                loadPage('src/profiles/profile_selector.html');
            } },
        ];

    // Entries plugins add (kind `menu-item`, menu `favourite`): the slot, 1-based as the
    // user counts them, and the profile on it when there is one.
    items.push(...pluginMenuEntries('favourite', { slot: index + 1, ...(assigned && { profileId: String(profileKey) }) }));

    openContextMenu(button, items);
}

export async function handleProfileUpload(event) {
    const file = event.target.files[0];
    if (!file) return;

    try {
        const fileContent = await file.text();
        const profile = parseProfileFile(file.name, fileContent);

        // Enhanced client-side validation before sending
        const validationResult = validateProfileStructure(profile);
        if (!validationResult.isValid) {
            throw new Error(validationResult.errorMessage);
        }

        logger.info(`Uploading new profile: ${profile.title}`);

        // Try API, then update local cache on success
        const newProfileRecord = await uploadProfile(profile);

        // API call succeeded, now update local state and cache
        availableProfiles[newProfileRecord.id] = newProfileRecord;
        await setSetting(PROFILES_CACHE_KEY, availableProfiles);

        logger.info(`Profile '${newProfileRecord.profile.title}' uploaded successfully with ID ${newProfileRecord.id}.`);
        showToast(`Profile '${translateProfileTitle(newProfileRecord.profile.title)}' uploaded.`, 3000, 'success');

        // Dispatch a custom event to notify the UI that the profile list has been updated.
        // The page-specific JS (e.g., profile_selector.js) should listen for this.
        document.dispatchEvent(new CustomEvent('profiles-updated'));

    } catch (error) {
        logger.error('Failed to upload profile:', error);
        showToast(`${getTranslation('# Errors').replace(/^#\s*/, '')}: ${getTranslation(error.message)}`, 5000, 'error');
    } finally {
        // Reset the input so the user can upload the same file again
        event.target.value = '';
    }
}

// Enhanced validation function to check for specific missing fields
export function validateProfileStructure(profile) {
    // Check if profile is a valid object
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        return {
            isValid: false,
            errorMessage: 'Uploaded file does not contain a valid profile object.'
        };
    }

    // Define required keys for a valid profile
    const requiredKeys = [
        'title',
        'author',
        'notes',
        'beverage_type',
        'steps',
        'version',
        'target_volume',
        'target_weight',
        'target_volume_count_start',
        'tank_temperature'
    ];

    // Find missing keys
    const missingKeys = requiredKeys.filter(key => !Object.prototype.hasOwnProperty.call(profile, key));

    if (missingKeys.length > 0) {
        const missingKeysString = missingKeys.join(', ');
        return {
            isValid: false,
            errorMessage: `Uploaded profile is missing required field(s): ${missingKeysString}.`
        };
    }

    // Validate that 'steps' is an array
    if (!Array.isArray(profile.steps)) {
        return {
            isValid: false,
            errorMessage: "Uploaded profile's 'steps' property is not an array."
        };
    }

    // If all validations pass
    return {
        isValid: true,
        errorMessage: null
    };
}

export async function deleteOrHideProfile(profileId, { forceHide = false } = {}) {
    const profileRecord = availableProfiles[profileId];
    if (!profileRecord) {
        logger.error(`Profile with ID ${profileId} not found in local cache.`);
        showToast(`Error: Profile not found.`, 5000, 'error');
        return;
    }
    // forceHide: always hide (long-press menu) regardless of default vs user-created
    const isDefault = profileRecord.isDefault;

    logger.info(`Requesting action for profile ID: ${profileId}. Is default: ${isDefault}, forceHide: ${forceHide}`);

    if (isDefault || forceHide) {
        // HIDE a default profile
        try {
            const updatedProfile = await updateProfileVisibility(profileId, 'hidden');
            availableProfiles[profileId] = updatedProfile;
            await setSetting(PROFILES_CACHE_KEY, availableProfiles);

            logger.info(`Profile ${profileId} successfully hidden.`);
            document.dispatchEvent(new CustomEvent('profiles-updated'));
            showToast('Profile hidden.', 3000, 'success');
        } catch (error) {
            logger.error(`Failed to hide profile ${profileId}:`, error);
            showToast(`Error hiding profile: ${error.message}`, 5000, 'error');
        }
    } else {
        // DELETE a user-uploaded profile
        try {
            await deleteProfile(profileId);

            delete availableProfiles[profileId];
            forgetWakeProfile(profileId);

            await setSetting(PROFILES_CACHE_KEY, availableProfiles);

            logger.info(`Profile ${profileId} successfully deleted from backend and removed from local cache.`);

            document.dispatchEvent(new CustomEvent('profiles-updated'));
            showToast('Profile deleted.', 3000, 'success');

        } catch (error) {
            logger.error(`Failed to delete profile ${profileId}:`, error);
            showToast(`Error deleting profile: ${error.message}`, 5000, 'error');
        }
    }
}

export async function unhideProfile(profileId) {
    logger.info(`Requesting to unhide profile ID: ${profileId}`);
    try {
        // The new record is returned on success
        const updatedProfileRecord = await updateProfileVisibility(profileId, "visible");

        // Update local cache with the returned record
        availableProfiles[profileId] = updatedProfileRecord;

        // Update IndexedDB cache
        await setSetting(PROFILES_CACHE_KEY, availableProfiles);

        logger.info(`Profile ${profileId} successfully unhidden.`);

        // Dispatch event to notify UI
        document.dispatchEvent(new CustomEvent('profiles-updated'));
        showToast('Profile restored.', 3000, 'success');

    } catch (error) {
        logger.error(`Failed to unhide profile ${profileId}:`, error);
        showToast(`Error: ${error.message}`, 5000, 'error');
    }
}

export function getHiddenProfiles() {
    return Object.values(availableProfiles).filter(p => p.visibility === 'hidden');
}

// --- Auto-populate favorites from shot history "default" "best_practice" "80s_Espresso" "rao_allonge" "Gentle and sweet"---

const FALLBACK_PROFILE_TITLES = [
    'Default',
    'Best practice (light roast)',
    "80's Espresso",
    'Rao Allongé',
    'Gentle and sweet',
];

function findProfileKeyByTitle(title) {
    return resolveProfileKeyByTitle(availableProfiles, title, translateProfileTitle);
}

async function autoPopulateFavoritesFromHistory() {
    const THREE_WEEKS_MS = 21 * 24 * 60 * 60 * 1000;
    const cutoff = new Date(Date.now() - THREE_WEEKS_MS).toISOString();

    let shots = [];
    try {
        const data = await getShots({ limit: 200, order: 'desc' });
        shots = (data.items ?? []).filter(s => s.timestamp >= cutoff);
    } catch (e) {
        logger.warn('autoPopulateFavoritesFromHistory: could not fetch shots, using fallbacks', e);
        shots = [];
    }
    if (shots.length === 0) {
        logger.info('autoPopulateFavoritesFromHistory: no history, assigning FALLBACK_PROFILE_TITLES by position');
        for (let i = 0; i < FAV_COUNT; i++) {
            const title = FALLBACK_PROFILE_TITLES[i];
            favoriteAssignments[i] = title ? (findProfileKeyByTitle(title) || null) : null;
        }
    } else {
        // Count frequency by profile key from shot history.
        const freq = new Map();
        for (const shot of shots) {
            const title = shot.workflow?.profile?.title;
            if (!title) continue;
            const key = findProfileKeyByTitle(title);
            if (!key) continue;
            freq.set(key, (freq.get(key) || 0) + 1);
        }

        const topKeys = [...freq.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, FAV_COUNT)
            .map(([k]) => k);

        logger.info('autoPopulateFavoritesFromHistory: top by frequency',
            topKeys.map(k => ({ key: k, title: availableProfiles[k]?.profile?.title, count: freq.get(k) })));

        for (let i = 0; i < FAV_COUNT; i++) {
            favoriteAssignments[i] = topKeys[i] || null;
        }
    }

    // Secondary fallback: if all assignments are still null (named profiles not found,
    // or history profiles unresolvable), fill with first FAV_COUNT profiles alphabetically.
    const allStillNull = Object.values(favoriteAssignments).every(v => v === null || v === undefined);
    if (allStillNull) {
        logger.warn('autoPopulateFavoritesFromHistory: named/history profiles not found, falling back to first available profiles');
        const sortedKeys = Object.keys(availableProfiles)
            .filter(k => availableProfiles[k]?.profile?.title)
            .sort((a, b) => (availableProfiles[a].profile.title).localeCompare(availableProfiles[b].profile.title));
        for (let i = 0; i < FAV_COUNT; i++) {
            favoriteAssignments[i] = sortedKeys[i] || null;
        }
    }

    if (mayPersistAutoPopulate(assignmentsReadOk)) {
        await saveAssignments({ markUserInitialized: false });
    } else {
        logger.warn('Decaid favourites read failed; auto-populated favourites kept local, not saved.');
    }
    updateButtonUI();

    // Best-effort: recipe sidebar pre-fill from the most recent shot.
    const latest = shots[0];
    if (latest?.workflow) applyWorkflowToMainPageUI(latest.workflow, { updateName: false });
}

export function applyWorkflowToMainPageUI(workflow, { updateName = true } = {}) {
    if (!workflow) return;
    const context = workflow.context;

    const dose = context?.targetDoseWeight ?? workflow.doseData?.doseIn;
    const yield_ = context?.targetYield ?? workflow.doseData?.drinkOut;
    const grind = context?.grinderSetting ?? workflow.grinderData?.setting;
    const brewTemp = workflow.profile?.steps?.[0]?.temperature;
    const steamDuration = workflow.steamSettings?.duration;
    const steamFlow = workflow.steamSettings?.flow;
    const hotWaterVol = workflow.hotWaterData?.volume;
    const hotWaterTemp = workflow.hotWaterData?.targetTemperature;
    const flushDuration = workflow.rinseData?.duration;

    if (updateName && workflow.profile?.title) updateProfileName(workflow.profile.title);

    if (dose != null) updateDoseInDisplay(dose);
    if (yield_ != null) { updateDrinkOut(yield_); updateDrinkRatio(); }
    if (grind != null) updateGrindDisplay({ grinderSetting: String(grind) });
    if (brewTemp != null) updateTemperatureDisplay(brewTemp);
    if (steamDuration != null || steamFlow != null) {
        updateSteamDisplay({
            ...(steamDuration != null && { targetSteamDuration: steamDuration }),
            ...(steamFlow != null && { targetSteamFlow: steamFlow }),
        });
    }
    if (hotWaterVol != null || hotWaterTemp != null) {
        updateHotWaterDisplay({
            ...(hotWaterVol != null && { targetHotWaterVolume: hotWaterVol }),
            ...(hotWaterTemp != null && { targetHotWaterTemp: hotWaterTemp }),
        });
    }
    if (flushDuration != null) updateFlushDisplay(flushDuration);
}

// --- Initialization ---

export async function init() {
    logger.info('Profile Manager init started.');
    // Decaid answers every read here within ~150 ms of the tap, yet init() took
    // ~290 ms more to resolve -- all of it main-thread work after the data
    // landed. Marked rather than guessed at: the last two rounds each cost a
    // wrong theory about which part of this file was slow.
    const nav = timeNav('profile_manager:init');
    let profileLoadStatus = {};

    try {
        // Clear the existing button array to ensure we're working with fresh DOM elements
        favoriteButtons = [];

        for (let i = 0; i < FAV_COUNT; i++) {
            const button = document.getElementById(`fav-profile-btn-${i}`);
            if (button) {
                favoriteButtons.push(button);
            } else {
                logger.warn(`Favorite button fav-profile-btn-${i} not found in DOM`);
            }
        }

        // openDB() is NOT awaited here: it resolves in a microtask, and a
        // microtask only runs once this call stack unwinds -- by which time the
        // profile selector has done its chart init and first paint, ~150 ms on
        // the tablet. Awaiting it here is what still delayed the three reads
        // below by 132 ms after they were moved to the top of
        // loadAvailableProfiles(). It awaits openDB() itself, once the requests
        // are out; openDB is memoized, so this is the same single open.
        // Invoked, not awaited: this issues the profile reads (and starts
        // openDB) synchronously, so the two favorites reads below can go out in
        // the same tick instead of waiting for the profile list to be built.
        // Neither of them looks at availableProfiles -- validateButtonIndices
        // only range-checks slot numbers -- so there is no ordering to keep.
        // Measured on the tablet, they were the last 30-50 ms of a chain that
        // had nothing left to wait for.
        const profilesLoading = loadAvailableProfiles();
        const favoritesLoading = Promise.all([
            loadAssignments(),
            getFavoritesInitializedFlag(),
        ]);

        profileLoadStatus = await profilesLoading;
        nav.mark('profiles');
        const [, userInitialized] = await favoritesLoading;
        nav.mark('favorites');

        const allEmpty = Object.values(favoriteAssignments).every(v => v === null || v === undefined);
        // If user has previously saved assignments (even all-empty via clearing slots),
        // respect that choice and skip auto-populate.
        if (allEmpty && !userInitialized) {
            logger.info('No favorite assignments found — auto-populating from shot history.');
            await autoPopulateFavoritesFromHistory();
        } else {
            if (allEmpty) logger.info('All favorites empty but user-initialized marker set — skipping auto-populate.');
            updateButtonUI();
        }

        nav.mark('buttonUI');
        document.addEventListener('streamline:languagechange', () => updateButtonUI());

        // Only attach event listeners to buttons that were found in the DOM
        favoriteButtons.forEach((originalButton, index) => {
            // Remove any existing listeners first to prevent duplicates by cloning the element
            const clonedButton = originalButton.cloneNode(true);
            originalButton.parentNode.replaceChild(clonedButton, originalButton);

            // Update our reference to point to the cloned button
            favoriteButtons[index] = clonedButton;

            clonedButton.classList.add('no-select', 'has-context-menu');
            // Clear the dataset flag so setupPressAndHold re-wires after the cloneNode
            delete clonedButton.dataset.pressHoldInit;

            const clickCallback = () => {
                handleProfileClick(index).catch(err => logger.error('handleProfileClick failed', err));
            };

            const longPressCallback = () => {
                openFavoriteContextMenu(clonedButton, index);
            };

            setupPressAndHold(clonedButton, clickCallback, longPressCallback);
        });

        // Note: This assumes a specific DOM structure which may not exist on all pages using this module.
        const uploadButton = document.getElementById('upload-profile-btn');
        const fileInput = document.getElementById('profile-upload-input');
        if (uploadButton && fileInput) {
            // Remove existing listeners to prevent duplicates by cloning the element
            const newUploadButton = uploadButton.cloneNode(true);
            uploadButton.parentNode.replaceChild(newUploadButton, uploadButton);

            newUploadButton.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                fileInput.click();
            });
            fileInput.addEventListener('change', handleProfileUpload);
        }

    } catch (error) {
        logger.error('CRITICAL: Error during Profile Manager initialization:', error);
    }

    logger.info('Profile Manager initialized.');
    nav.done();
    return profileLoadStatus;
}