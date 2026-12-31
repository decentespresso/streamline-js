const PHONE_EDIT_PAGE_PATH = 'edit.html';
export const NEW_PROFILE_PARAM = 'new';

const QUEUED_EDIT_MAX_AGE_MS = 10 * 60 * 1000;

export function buildPhoneEditUrl({ host, port, profileId }) {
    if (!host || !profileId) return null;
    const authority = port ? `${host}:${port}` : host;
    return `http://${authority}/${PHONE_EDIT_PAGE_PATH}?${new URLSearchParams({ profile: String(profileId) })}`;
}

export function isQueuedEdit(edit, now) {
    if (!edit?.queued || !edit.to) return false;
    const age = Math.abs(now - Date.parse(edit.at));
    return !(age > QUEUED_EDIT_MAX_AGE_MS);
}

export function queuedEditReplacesHeld(edit, heldSince, now) {
    return isQueuedEdit(edit, now) && Date.parse(edit.at) > heldSince;
}

export async function deliverQueuedEdit({ read, write, load, now }) {
    const edit = await read();
    if (!isQueuedEdit(edit, now)) return 'idle';
    const result = await load(edit);
    if (result === 'sent' || result === 'replaced') await write({ ...edit, queued: false, loaded: result === 'sent' });
    return result;
}
