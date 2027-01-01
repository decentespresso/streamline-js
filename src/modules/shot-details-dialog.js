// The Shot details dialog: a list of rows from shot-details.js, plus rows that arrive later
// (the dial-in plugin's answer). Uses a native top-layer <dialog> and its own stylesheet.

import { getTranslation } from './i18n.js';
import { loadStyle } from './vendor-loader.js';

const styleReady = loadStyle(new URL('../css/shot-details.css', import.meta.url).href).catch(() => {});
let activeDialog = null;
let detailsRequest = 0;

function rowElements(rows) {
    return rows.flatMap(({ label, value, translate }) => {
        const term = document.createElement('dt');
        term.textContent = label ? getTranslation(label) : '';
        const detail = document.createElement('dd');
        detail.textContent = translate ? getTranslation(value) : value;
        if (!label) detail.className = 'shot-details-note';
        return [term, detail];
    });
}

function paintRows(dialog, rows) {
    const list = dialog.querySelector('.shot-details-list');
    list.replaceChildren(...(rows.length ? rowElements(rows) : rowElements([{ label: '', value: getTranslation('No details recorded for this shot.') }])));
}

export async function openShotDetails(title, rows, laterRows = null, isStillCurrent = null) {
    const opener = document.activeElement;
    const request = ++detailsRequest;
    await styleReady;
    if (request !== detailsRequest) return null;
    if (typeof isStillCurrent === 'function' && !isStillCurrent()) return null;

    const attachLaterRows = dialog => {
        laterRows?.then(extra => {
            if (request !== detailsRequest || !dialog.isConnected || !extra?.length) return;
            paintRows(dialog, [...rows, ...extra]);
        }).catch(() => {});
    };

    if (activeDialog?.isConnected) {
        activeDialog.querySelector('.shot-details-title').textContent = title;
        paintRows(activeDialog, rows);
        attachLaterRows(activeDialog);
        return activeDialog;
    }

    const dialog = document.createElement('dialog');
    activeDialog = dialog;
    dialog.className = 'shot-details-dialog';
    dialog.setAttribute('aria-labelledby', 'shot-details-title');
    dialog.innerHTML = `
        <div class="shot-details-card">
            <div class="shot-details-header">
                <h2 id="shot-details-title" class="shot-details-title"></h2>
                <button type="button" class="shot-details-close"><span aria-hidden="true">×</span><span data-label></span></button>
            </div>
            <dl class="shot-details-list"></dl>
        </div>`;
    dialog.querySelector('.shot-details-title').textContent = title;
    const closeLabel = getTranslation('Close');
    dialog.querySelector('[data-label]').textContent = closeLabel;
    dialog.querySelector('.shot-details-close').setAttribute('aria-label', closeLabel);
    paintRows(dialog, rows);

    const close = () => {
        if (activeDialog === dialog) activeDialog = null;
        if (!dialog.isConnected) return;
        if (dialog.open) dialog.close();
        dialog.remove();
        if (opener?.isConnected) opener.focus?.();
    };
    dialog.addEventListener('close', close);
    dialog.querySelector('.shot-details-close').addEventListener('click', close);
    dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.querySelector('.shot-details-close').focus();

    attachLaterRows(dialog);
    return dialog;
}
