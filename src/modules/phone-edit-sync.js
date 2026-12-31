import { getValueFromStore, setValueInStore } from './api.js';
import { getTranslation } from './i18n.js';
import { logger } from './logger.js';
import { buildPhoneEditUrl, deliverQueuedEdit, queuedEditReplacesHeld } from './phone-edit-link.js';
import { clearPendingProfileSend, pendingProfileSendSince } from './profile-send-gate.js';
import {
    availableProfiles, flushPendingProfileSend, loadAssignments, loadAvailableProfiles, remapFavorite,
    sendProfileRecordToMachine, setActiveProfile, translateProfileTitle, updateButtonUI,
} from './profileManager.js';
import { closePhoneLinkQr, fetchLocalIp, showPhoneLinkQr } from './shot-share-qr.js';
import { showToast } from './ui.js';

const NAMESPACE = 'streamline-app';
const EDIT_KEY = 'phone-edit';
const SEEN_KEY = 'phoneEditSeenAt';
const WATCH_INTERVAL_MS = 3000;
const WATCH_WINDOW_MS = 30 * 60 * 1000;

let watchTimer = null;
let watchUntil = 0;

export const readPhoneEdit = () => getValueFromStore(NAMESPACE, EDIT_KEY);
export const writePhoneEdit = (edit) => setValueInStore(NAMESPACE, EDIT_KEY, edit);

export async function adoptPhoneEdit() {
    const edit = await readPhoneEdit();
    if (!edit?.at || edit.at === localStorage.getItem(SEEN_KEY)) return;
    localStorage.setItem(SEEN_KEY, edit.at);

    await loadAvailableProfiles();
    await loadAssignments();
    if (edit.from && edit.from !== edit.to) await remapFavorite(edit.from, edit.to);
    if (edit.loaded) setActiveProfile(edit.to);
    updateButtonUI();
    document.dispatchEvent(new CustomEvent('profiles-updated', { detail: { selectKey: edit.to } }));
    document.dispatchEvent(new Event('streamline:workflow-refresh'));

    if (!watchTimer) return;
    watchUntil = Date.now() + WATCH_WINDOW_MS;
    closePhoneLinkQr();
    const title = availableProfiles[edit.to]?.profile?.title;
    showToast(`${getTranslation('Saved profile')}: ${translateProfileTitle(title)}`, 3000, 'success');
}

async function watchPhoneEdits() {
    watchUntil = Date.now() + WATCH_WINDOW_MS;
    if (watchTimer) return;
    const last = await readPhoneEdit().catch(() => null);
    if (last?.at) localStorage.setItem(SEEN_KEY, last.at);
    if (watchTimer) return;
    watchTimer = setInterval(() => {
        if (Date.now() > watchUntil) {
            clearInterval(watchTimer);
            watchTimer = null;
            return;
        }
        adoptPhoneEdit().catch(error => logger.warn('Could not pick up the phone edit:', error));
    }, WATCH_INTERVAL_MS);
}

export async function openPhoneEditor(profileId) {
    let url;
    try {
        url = buildPhoneEditUrl({ host: await fetchLocalIp(), port: window.location.port, profileId });
    } catch (error) {
        logger.warn('Could not build the phone editor link:', error);
        showToast(getTranslation('No Wifi network'), 2400, 'error');
        return;
    }
    watchPhoneEdits();
    await showPhoneLinkQr({
        url,
        title: getTranslation('Edit on your phone'),
        hint: getTranslation("Scan with your phone's camera. It must be on the same wifi as this tablet."),
        openLabel: getTranslation('Edit Profile'),
    });
}

async function loadQueuedEdit(edit) {
    await adoptPhoneEdit();
    const record = availableProfiles[edit.to];
    const result = await sendProfileRecordToMachine(record);
    if (result === 'sent') {
        showToast(`${getTranslation('Profile Set')}: ${translateProfileTitle(record.profile.title)}`, 3000, 'success');
        document.dispatchEvent(new Event('streamline:workflow-refresh'));
    }
    return result;
}

export async function flushHeldProfiles() {
    const edit = await readPhoneEdit().catch(() => null);
    if (queuedEditReplacesHeld(edit, pendingProfileSendSince(), Date.now())) clearPendingProfileSend();
    const held = await flushPendingProfileSend();
    await deliverQueuedEdit({
        read: readPhoneEdit,
        write: writePhoneEdit,
        load: held === 'idle' ? loadQueuedEdit : async () => (held === 'sent' ? 'replaced' : held),
        now: Date.now(),
    });
}
