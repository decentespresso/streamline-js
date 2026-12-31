import { resolveProfileKeyByTitle } from '../modules/active-profile.js';
import { getKVValue, getMachineInfo, getMachineState, getWorkflow, setKVValue } from '../modules/api.js';
import { logger } from '../modules/logger.js';
import { setMachineModel } from '../modules/machine.js';
import { deliverQueuedEdit, isQueuedEdit } from '../modules/phone-edit-link.js';
import { readPhoneEdit, writePhoneEdit } from '../modules/phone-edit-sync.js';
import { ensureProfileOverridesLoaded } from '../modules/profile-overrides.js';
import { saveEditedProfile } from '../modules/profile-save.js';
import {
    availableProfiles, loadAssignments, loadAvailableProfiles, sendProfileRecordToMachine, translateProfileTitle,
} from '../modules/profileManager.js';
import { profileSendBlocked } from '../modules/profile-send-gate.js';
import { SETTINGS_NAMESPACE } from '../modules/settingsSync.js';
import { profileVersions } from './profile-versions.js';

const POLL_MS = 2000;
const TABLET_HEAD_START_MS = 4000;

export async function loadLibrary() {
    const [{ profilesFrom }] = await Promise.all([
        loadAvailableProfiles(),
        loadAssignments(),
        ensureProfileOverridesLoaded(),
        getMachineInfo().then(info => setMachineModel(info?.model ?? null)).catch(() => {}),
    ]);
    return profilesFrom;
}

export function visibleProfiles() {
    return Object.values(availableProfiles)
        .filter(record => record.profile && (record.visibility ?? 'visible') === 'visible')
        .map(record => ({ record, title: translateProfileTitle(record.profile.title) || '' }))
        .sort((a, b) => a.title.localeCompare(b.title));
}

export function findProfile(id) {
    const record = availableProfiles[id];
    if (!record) return null;
    if (record.visibility !== 'hidden') return record;
    const current = availableProfiles[resolveProfileKeyByTitle(availableProfiles, record.profile?.title, translateProfileTitle)];
    return current && current.visibility !== 'hidden' ? current : record;
}

export async function loadVersions(id) {
    const { profilesFrom } = await loadAvailableProfiles();
    return profilesFrom === 'NONE' ? null : profileVersions(availableProfiles, id);
}

export async function loadedProfileId() {
    const workflow = await getWorkflow().catch(() => null);
    return resolveProfileKeyByTitle(availableProfiles, workflow?.profile?.title, translateProfileTitle);
}

const machineSnapshot = () => getMachineState().catch(() => null);

export async function loadOntoMachine(record, previousId = null) {
    const snapshot = await machineSnapshot();
    const queued = profileSendBlocked(snapshot?.state?.state);
    const result = queued ? 'queued' : await sendProfileRecordToMachine(record);
    const edit = {
        from: previousId, to: record.id, queued, loaded: result === 'sent',
        at: snapshot?.timestamp ?? new Date().toISOString(),
    };
    try {
        await writePhoneEdit(edit);
    } catch (error) {
        if (queued) return 'failed';
        logger.warn('The tablet was not told about this edit:', error);
    }
    return result;
}

const tabletSetting = (key) => getKVValue(SETTINGS_NAMESPACE, key).catch(() => null);

export const tabletLanguage = () => tabletSetting('language');

async function moveWakeProfile(previousId, id) {
    if (!previousId || previousId === id || await tabletSetting('wakeProfileId') !== previousId) return;
    await setKVValue(SETTINGS_NAMESPACE, 'wakeProfileId', id)
        .catch(error => logger.warn('The wake profile still points at the old version:', error));
}

export async function saveProfile(request) {
    if (await loadLibrary() !== 'API') throw new Error('Decaid did not answer');
    const source = request.source && (findProfile(request.source.id) ?? request.source);
    const { record, previousId, refusal } = await saveEditedProfile({ ...request, source });
    if (refusal) return { refusal };
    await moveWakeProfile(previousId, record.id);
    return { record, load: await loadOntoMachine(record, previousId) };
}

export async function hasQueuedLoad() {
    return isQueuedEdit(await readPhoneEdit().catch(() => null), Date.now());
}

let watching = false;
let reportOutcome = null;
export async function watchQueuedLoad(onDone) {
    reportOutcome = onDone;
    if (watching) return;
    watching = true;
    let clearSince = null;
    let outcome = null;
    while (!outcome) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
        const snapshot = await machineSnapshot();
        if (!snapshot || profileSendBlocked(snapshot.state?.state)) {
            clearSince = null;
            continue;
        }
        clearSince ??= Date.now();
        const edit = await readPhoneEdit().catch(() => undefined);
        if (edit === undefined) continue;
        if (!edit?.queued) outcome = edit?.loaded === false ? 'replaced' : 'sent';
        else if (Date.now() - clearSince >= TABLET_HEAD_START_MS) {
            outcome = await deliverQueuedEdit({
                read: readPhoneEdit,
                write: writePhoneEdit,
                load: edit => sendProfileRecordToMachine(availableProfiles[edit.to]),
                now: Date.parse(snapshot.timestamp),
            }).catch(() => 'failed');
        }
    }
    watching = false;
    reportOutcome(outcome);
}
