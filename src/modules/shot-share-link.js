// Pure link/record helpers for sharing one shot to a phone on the same wifi.
// DOM-free so node:test can import it.

export const SHARE_PAGE_PATH = 'share.html';

// Decaid serves the skin folder from 0.0.0.0, so the phone reaches share.html
// at the tablet's wifi address on the same port the tablet itself is using.
//
// The Decent serial and shot second ride in the link because the tablet is the
// device holding the account token and the device that answers the native
// consent prompt; the phone page only renders what it is handed.
export function buildShotShareUrl({ host, port, shotId, decent = null }) {
    if (!host || !shotId) return null;
    const authority = port ? `${host}:${port}` : host;
    const params = new URLSearchParams({ shot: String(shotId) });
    if (decent?.serial && Number.isInteger(decent.ts)) {
        params.set('sn', String(decent.serial));
        params.set('dts', String(decent.ts));
    }
    return `http://${authority}/${SHARE_PAGE_PATH}?${params}`;
}

// Captured at shot start by decaid; a mock machine has no account behind it.
export function shotMachineSerial(shot) {
    const serial = shot?.workflow?.machine?.serialNumber;
    if (!serial || /^mock/i.test(String(serial))) return null;
    return String(serial);
}

// createdAt first: decaid writes it as a UTC instant, while `timestamp` is a
// naive local-time string that any other device would parse into its own zone.
export function shotPulledAtSeconds(shot) {
    const stamp = shot?.createdAt || shot?.timestamp;
    const parsed = stamp ? Date.parse(stamp) : NaN;
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
    const first = shot?.measurements?.[0]?.machine?.timestamp;
    const fallback = first ? Date.parse(first) : NaN;
    return Number.isNaN(fallback) ? null : Math.floor(fallback / 1000);
}

export function wasUploadedToDecent(shot) {
    return !!shot?.annotations?.extras?.uploaded_to_decent;
}

// decentespresso.com addresses a shared shot by machine serial and the second
// the shot was pulled, and renders the graph itself at the same path + `.png`.
// The seconds must be the server's own `ts`, not a local guess, which is why
// this takes it rather than deriving it -- see findDecentShotTs.
export function decentShotUrls(serial, pulledAtSeconds) {
    if (!serial || !Number.isInteger(pulledAtSeconds)) return null;
    const page = `https://decentespresso.com/shot/${encodeURIComponent(serial)}/${pulledAtSeconds}`;
    return { page, png: `${page}.png` };
}

// Authoritative `ts` for this shot out of a `support/api/shots` page.
export function findDecentShotTs(rows, shotId) {
    if (!Array.isArray(rows) || !shotId) return null;
    const row = rows.find(candidate => String(candidate?.id) === String(shotId));
    const ts = Number(row?.ts);
    return Number.isInteger(ts) ? ts : null;
}

export function shotProfileDocument(shot) {
    return shot?.workflow?.profile ?? null;
}

export function shotShareFilenameStem(shot) {
    const seconds = shotPulledAtSeconds(shot);
    const stamp = Number.isInteger(seconds)
        ? new Date(seconds * 1000).toISOString().slice(0, 19).replace(/[:T]/g, '-')
        : 'shot';
    const title = shot?.workflow?.profile?.title || shot?.workflow?.name || 'shot';
    const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    return slug ? `${stamp}-${slug}` : stamp;
}

export function decentShareSupportedFromStatus(status) {
    return status !== 403;
}
