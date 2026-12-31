import { logger } from './logger.js';
import { loadQrCodeGen } from './vendor-loader.js';
import { copyToClipboard } from './qrShare.js';
import { getTranslation } from './i18n.js';
import { showToast } from './ui.js';
import { API_BASE_URL } from './api.js';
import {
    buildShotShareUrl,
    decentShareSupportedFromStatus,
    findDecentShotTs,
    shotMachineSerial,
    shotPulledAtSeconds,
    wasUploadedToDecent,
} from './shot-share-link.js';

// Long-press a shot -> QR code the phone scans to reach share.html on this
// tablet. Nothing leaves the local network: the page the phone opens is served
// by decaid from this same skin folder, and it reads the shot from the same
// API this skin uses.

const DIALOG_ID = 'shot-share-qr-modal';
const QR_QUIET_ZONE = 4;
const QR_MODULE_PX = 8;
const DECENT_PAGE_SIZE = 1000;
const LOG_TAG = '[shot-share]';

const OPEN_IN_BROWSER_ICON = '<svg aria-hidden="true" width="52%" height="52%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>';

let currentLinkUrl = null;
let decentShareSupport = null;

function renderQrToCanvas(qr, canvas) {
    const modules = qr.size + QR_QUIET_ZONE * 2;
    canvas.width = modules * QR_MODULE_PX;
    canvas.height = modules * QR_MODULE_PX;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let y = 0; y < qr.size; y++) {
        for (let x = 0; x < qr.size; x++) {
            if (!qr.getModule(x, y)) continue;
            ctx.fillRect((x + QR_QUIET_ZONE) * QR_MODULE_PX, (y + QR_QUIET_ZONE) * QR_MODULE_PX, QR_MODULE_PX, QR_MODULE_PX);
        }
    }
}

// Built here rather than in index.html: shot sharing and the phone profile
// editor are its only callers.
function ensureDialog() {
    const existing = document.getElementById(DIALOG_ID);
    if (existing) return existing;
    const dialog = document.createElement('dialog');
    dialog.id = DIALOG_ID;
    dialog.className = 'modal';
    dialog.innerHTML = `
        <div class="modal-box bg-[var(--box-color)] flex flex-col items-center" style="font-size:min(2vh, 2.8vw); max-width:42.5em; padding:2em; gap:1em; border-radius:1.25em">
            <h3 id="shot-share-qr-title" class="font-bold text-[var(--text-primary)]" style="font-size:max(16px, 1.625em); line-height:1.35; text-align:center"></h3>
            <canvas id="shot-share-qr-canvas" class="bg-white" style="image-rendering:pixelated; border-radius:0.5em; flex:0 1 26.25em; min-height:0"></canvas>
            <p id="shot-share-qr-hint" style="font-size:max(12px, 1em); line-height:1.5; color:var(--low-contrast-white); text-align:center; margin:0"></p>
            <p id="shot-share-qr-url" style="font-size:max(12px, 1em); line-height:1.5; color:var(--text-primary); text-align:center; margin:0; word-break:break-all"></p>
            <div class="flex items-center" style="gap:0.75em">
                <button id="shot-share-qr-copy" type="button" style="font-size:max(14px, 1.125em); min-height:40px; font-weight:700; color:var(--text-primary); background:transparent; border:1px solid var(--profile-button-outline-color); border-radius:999px; padding:0.45em 1.35em">Copy</button>
                <button id="shot-share-qr-open" type="button" style="display:flex; align-items:center; justify-content:center; color:var(--text-primary); background:transparent; border:1px solid var(--profile-button-outline-color); border-radius:999px; width:max(40px, 2.875em); height:max(40px, 2.875em)">
                    ${OPEN_IN_BROWSER_ICON}
                </button>
            </div>
        </div>
        <form method="dialog" class="modal-backdrop"><button>close</button></form>`;
    document.body.append(dialog);
    // Same-frame navigation: in the WebView the host hands the link to the OS
    // browser, so the tablet can open the page itself instead of scanning it.
    for (const id of ['#shot-share-qr-canvas', '#shot-share-qr-hint']) {
        const target = dialog.querySelector(id);
        target.style.cursor = 'pointer';
        target.addEventListener('click', () => {
            if (currentLinkUrl) window.location.assign(currentLinkUrl);
        });
    }
    const openBtn = dialog.querySelector('#shot-share-qr-open');
    openBtn.addEventListener('click', () => {
        if (currentLinkUrl) window.location.assign(currentLinkUrl);
    });
    const copyBtn = dialog.querySelector('#shot-share-qr-copy');
    copyBtn.addEventListener('click', async () => {
        if (!currentLinkUrl) return;
        const original = copyBtn.textContent;
        try {
            await copyToClipboard(currentLinkUrl);
            copyBtn.textContent = 'Copied';
        } catch (error) {
            logger.warn('Clipboard copy failed:', error);
            copyBtn.textContent = 'Copy failed';
        }
        setTimeout(() => { copyBtn.textContent = original; }, 2000);
    });
    return dialog;
}

export async function showPhoneLinkQr({ url, title, hint, openLabel }) {
    currentLinkUrl = url;
    const dialog = ensureDialog();
    dialog.querySelector('#shot-share-qr-title').textContent = title;
    dialog.querySelector('#shot-share-qr-hint').textContent = hint;
    dialog.querySelector('#shot-share-qr-url').textContent = url;
    const openBtn = dialog.querySelector('#shot-share-qr-open');
    openBtn.title = openLabel;
    openBtn.setAttribute('aria-label', openLabel);

    const canvas = dialog.querySelector('#shot-share-qr-canvas');
    try {
        const qrcodegen = await loadQrCodeGen();
        renderQrToCanvas(qrcodegen.QrCode.encodeText(url, qrcodegen.QrCode.Ecc.LOW), canvas);
        canvas.style.display = '';
    } catch (error) {
        logger.error('Could not draw the QR code:', error);
        canvas.style.display = 'none';
    }
    if (!dialog.open) dialog.showModal();
}

export function closePhoneLinkQr() {
    document.getElementById(DIALOG_ID)?.close();
}

// The wifi address decaid reports for itself. localhost would QR-code a link
// that only works on the tablet, which is the whole point of the code.
export async function fetchLocalIp() {
    const response = await fetch(`${API_BASE_URL}/info`);
    if (!response.ok) throw new Error(`info -> HTTP ${response.status}`);
    const info = await response.json();
    const ip = (info?.localIp || '').trim();
    if (!ip) throw new Error('decaid reports no wifi address');
    return ip;
}

// The public page at decentespresso.com/shot/<serial>/<second> is addressed by
// the second the server recorded, so the second is read back from the account
// rather than guessed from the local record. Nothing here is worth failing the
// QR code over: no account, no consent, or an older shot outside the window
// just means the phone page shows no Decent row.
// Each way out is logged: the row is missing from the phone page for one of
// half a dozen reasons, and only the trail says which.
async function decentShareIsSupported(token) {
    if (decentShareSupport !== null) return decentShareSupport;
    try {
        const response = await fetch(`${API_BASE_URL}/account/proxy/support/api/shot_share?action=share`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
        });
        decentShareSupport = decentShareSupportedFromStatus(response.status);
        logger.audit(`${LOG_TAG} decent share capability: HTTP ${response.status} -> ${decentShareSupport ? 'supported' : 'not supported by this decaid'}`);
    } catch (error) {
        decentShareSupport = false;
        logger.warn('Could not check whether decaid can share a shot:', error);
    }
    return decentShareSupport;
}

async function resolveDecentShot(shot) {
    try {
        if (!wasUploadedToDecent(shot)) {
            logger.audit(`${LOG_TAG} no decent link: shot ${shot.id} is not marked uploaded`);
            return null;
        }
        const serial = shotMachineSerial(shot);
        const pulledAt = shotPulledAtSeconds(shot);
        const token = window.__REA_PROXY_TOKEN__;
        if (!serial) {
            logger.audit(`${LOG_TAG} no decent link: shot ${shot.id} has no usable machine serial`);
            return null;
        }
        if (!token) {
            logger.audit(`${LOG_TAG} no decent link: no skin proxy token (skin not served by decaid?)`);
            return null;
        }
        // Newest-first page, no time window: the server's `ts` is its own, and
        // a window built from the local clock missed every row on a tablet
        // east of UTC (#217). Matching by shot id needs no clock at all.
        const query = new URLSearchParams({
            sn: serial,
            limit: String(DECENT_PAGE_SIZE),
            preview: '0',
        });
        logger.audit(`${LOG_TAG} decent lookup: sn ${serial}, newest ${DECENT_PAGE_SIZE}`);
        const response = await fetch(`${API_BASE_URL}/account/proxy/support/api/shots?${query}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) {
            logger.audit(`${LOG_TAG} no decent link: proxy answered HTTP ${response.status}`);
            return null;
        }
        const body = await response.json();
        const rows = Array.isArray(body?.shots) ? body.shots : [];
        const ts = findDecentShotTs(rows, shot.id);
        if (!Number.isInteger(ts)) {
            // What the account holds decides what to tell the user: nothing at
            // all means the upload never landed, while a newest row with a
            // different id means this shot in particular is missing.
            const newest = rows[0];
            logger.audit(`${LOG_TAG} no decent link: id ${shot.id} not among the newest ${rows.length} of ${body?.total ?? '?'} shot(s) for this machine` +
                (newest ? ` (newest is ${newest.id} at ts ${newest.ts}, local createdAt ${pulledAt})` : ''));
            return null;
        }
        if (!await decentShareIsSupported(token)) {
            logger.audit(`${LOG_TAG} no decent link: this decaid cannot share a shot yet`);
            return null;
        }
        logger.audit(`${LOG_TAG} decent link: shot ${shot.id} is ${serial}/${ts}`);
        return { serial, ts };
    } catch (error) {
        logger.warn('Could not resolve the Decent share link for this shot:', error);
        return null;
    }
}

export async function openShotShareQr(shot) {
    const shotId = shot?.id;
    if (!shotId) {
        logger.audit(`${LOG_TAG} nothing to share: the selected shot has no id`);
        return;
    }
    logger.audit(`${LOG_TAG} sharing shot ${shotId}, uploaded=${wasUploadedToDecent(shot)}, serial=${shotMachineSerial(shot) ?? 'none'}`);
    let url = null;
    try {
        const [host, decent] = await Promise.all([fetchLocalIp(), resolveDecentShot(shot)]);
        // ponytail: the port the skin itself was served on. Loaded from a dev
        // server on another machine this points at that machine's port, which
        // is a developer's problem, not a user's.
        url = buildShotShareUrl({ host, port: window.location.port, shotId, decent });
    } catch (error) {
        logger.warn('Could not build the shot share link:', error);
        showToast(getTranslation('No Wifi network'), 2400, 'error');
        return;
    }
    logger.audit(`${LOG_TAG} share link: ${url}`);
    await showPhoneLinkQr({
        url,
        title: getTranslation('Download this shot'),
        hint: getTranslation('Scan QR or tap here to open the shot in the system browser'),
        openLabel: getTranslation('Tap here to open the shot in the system browser'),
    });
}
