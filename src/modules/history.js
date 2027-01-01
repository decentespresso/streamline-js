import * as chart from './chart.js';
import { logger } from './logger.js';
import { openDB, getLatestShotSummaries, getLatestCachedShotSummaries, getLatestCachedShot, getShot, addShot, addShots, deleteShot as idbDeleteShot, pruneShotsInRange, clearShots } from './idb.js';
import { API_BASE_URL, getPlugins, getPluginSettings, callPluginEndpoint, getDialInRecommendation } from './api.js';
import { shotDetailRows, pickDialInRecommendation, dialInRecommendationRows } from './shot-details.js';
import { createHistoryPager, isShotAlreadyDeleted } from './history-pager.js';
import { renderPastShot, clearShotData, setPaintSuspended } from './shotData.js';
import { getTranslation } from './i18n.js';
import { formatGrind } from './value-format.js';
import { translateProfileTitle } from './profileManager.js';
import { generateShotSummary } from './shotSummary.js';
import { openContextMenu } from './context-menu.js';
import { showToast, setupPressAndHold } from './ui.js';
import { pluginMenuEntries } from './plugin-menu-items.js';
import { ASSISTED_DIALIN_PLUGIN_ID, findAssistedDialInPlugin, buildAssistedDialInUrl } from './assisted-dialin.js';
import { openBeanScaleCaptureModal } from './bean-scale-modal.js';
import { openBeanSelectionModal } from './bean-selection-modal.js';
import { VISUALIZER_PLUGIN_ID, visualizerAccountConfigured } from './visualizer-account.js';
// Gate only -- the 90K dyeStrip.js that owns openPluginOverlay is imported at
// tap time below, so it stays off the boot graph.
import { isDye2Enabled } from './dye2-enabled.js';
import { historyNavBlocked, neighbourInList } from './history-nav-gate.js';
import { isSubPage } from './router.js';

const PAGE_SIZE = 20;
let shots = [];
let currentShotIndex = -1;
let historyHasMore = false;
let shotList = null;
// id of the shot currently drawn on the chart -- lets displayShot() skip a
// redundant redraw right after paintNewestShotFast() already drew this exact
// shot during boot. Not touched by refreshCurrentShot(), which must always
// force a redraw (it exists specifically to repaint over whatever the
// profile selector left on the shared chart element).
let paintedShotId = null;

// Paints whatever the newest shot in the local IDB cache is, instantly --
// an indexed cursor read, no network wait. May be stale (a shot pulled since
// this cache was last written won't be here yet); paintNewestShotFast()
// below confirms/corrects it against the network moments later.
async function paintFromCacheFast() {
    try {
        const cached = await getLatestCachedShot();
        if (cached?.measurements) {
            chart.plotHistoricalShot(cached.measurements, cached.workflow);
            paintedShotId = cached.id;
            return cached;
        }
    } catch (error) {
        logger.warn('Cache-first shot paint failed:', error);
    }
    return null;
}

// Confirms/corrects the newest shot against the network: /shots/latest
// (cheap, no measurements) tells us the real newest id. If it matches what
// paintFromCacheFast() already painted, cache was current -- no further
// fetch or redraw needed. Otherwise fetches /shots/{id} for the full record
// and draws it. Runs in parallel with loadShotHistory()'s slower 20-item
// list + IDB sync in initHistory(), so the chart isn't gated behind fetching
// shots it doesn't need yet just to confirm/show the first one.
async function paintNewestShotFast(alreadyPaintedId = null, alreadyPaintedShot = null) {
    try {
        const latestResponse = await fetch(`${API_BASE_URL}/shots/latest`);
        if (!latestResponse.ok) return null;
        const latestSummary = await latestResponse.json();
        if (!latestSummary?.id) return null;

        if (latestSummary.id === alreadyPaintedId) {
            return alreadyPaintedShot; // cache was already correct
        }

        const fullResponse = await fetch(`${API_BASE_URL}/shots/${latestSummary.id}`);
        if (!fullResponse.ok) return null;
        const fullShot = { ...latestSummary, ...(await fullResponse.json()) };

        if (fullShot.measurements) {
            chart.plotHistoricalShot(fullShot.measurements, fullShot.workflow);
            paintedShotId = fullShot.id;
        }
        addShot(fullShot); // fire-and-forget cache write, doesn't gate the paint
        return fullShot;
    } catch (error) {
        logger.warn('Fast newest-shot paint failed:', error);
        return null;
    }
}

const historyPager = createHistoryPager({
    pageSize: PAGE_SIZE,
    async fetchServerPage(offset, limit) {
        const response = await fetch(`${API_BASE_URL}/shots?limit=${limit}&offset=${offset}&order=desc`);
        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        const data = await response.json();
        await addShots(data.items ?? []);
        return data;
    },
    fetchSummaryPage: (offset, limit) => getLatestShotSummaries(limit, offset),
    fetchCachedPage: (offset, limit) => getLatestCachedShotSummaries(limit, offset),
    pruneShots: pruneShotsInRange
});

function applyHistoryPage(page) {
    // Index 0 is a position -- "newest" -- not a particular shot. Following it
    // by id shifted a user sitting on NEWEST to index 1 the moment a shot
    // landed, which made isReviewingHistory() true for good: the panel never
    // returned to 0 and app.js silently held the live chart back for the next
    // shot until the user stepped through history and back.
    const selectedId = currentShotIndex > 0 ? shots[currentShotIndex]?.id : null;
    shots = page.shots;
    if (selectedId) {
        const index = shots.findIndex(shot => shot.id === selectedId);
        if (index !== -1) {
            currentShotIndex = index;
        } else if (shots.length === 0) {
            currentShotIndex = -1;
        } else {
            // Selected shot was pruned: land on the neighbour AND repaint it so
            // the on-screen shot is the one Delete/edit act on.
            currentShotIndex = Math.min(currentShotIndex, shots.length - 1);
            displayShot(currentShotIndex).catch(error => logger.warn('Could not repaint neighbour shot:', error));
        }
    }
    historyHasMore = page.hasMore;
    page.errors.forEach(error => logger.warn('Could not load shot history source:', error));
}

async function loadShotHistory() {
    const selected = currentShotIndex > 0 ? shots[currentShotIndex] : null;
    const firstPage = await historyPager.initial();
    applyHistoryPage(selected ? await historyPager.loadUntilListed(selected, firstPage) : firstPage);
    if (shots.length === 0) {
        const cached = await getLatestCachedShot();
        if (cached) shots = historyPager.update(cached);
    }
    logger.info('Shot history loaded:', shots.length, 'shots');
}

async function loadMoreShots() {
    if (!historyHasMore) return;
    applyHistoryPage(await historyPager.more());
}

async function loadFullShot(shot) {
    try {
        const cached = await getShot(shot.id);
        if (cached?.measurements) return { ...cached, ...shot, measurements: cached.measurements };
        const response = await fetch(`${API_BASE_URL}/shots/${shot.id}`);
        if (!response.ok) return shot;
        const fullShot = { ...shot, ...(await response.json()) };
        await addShot(fullShot);
        return fullShot;
    } catch (error) {
        logger.warn('Could not load full shot data:', error);
        return shot;
    }
}

export function setHistoryLabel(key) {
    const label = document.getElementById('shot-history-label');
    if (!label) return;
    label.setAttribute('data-i18n-key', key);
    label.textContent = getTranslation(key);
}

function paintHistoryPosition() {
    const isOldest = currentShotIndex >= shots.length - 1 && !historyHasMore;
    const place = shotList ? shotList.ids.indexOf(shots[currentShotIndex]?.id) : -1;
    if (shotList) {
        const label = document.getElementById('shot-history-label');
        label?.removeAttribute('data-i18n-key');
        if (label) label.textContent = `${getTranslation('HISTORY')} ${place + 1}/${shotList.ids.length}`;
    } else {
        setHistoryLabel(currentShotIndex <= 0 ? 'NEWEST' : isOldest ? 'OLDEST' : 'HISTORY');
    }
    document.getElementById('history-prev-btn')?.classList.toggle('invisible', shotList ? place >= shotList.ids.length - 1 : isOldest);
    document.getElementById('history-next-btn')?.classList.toggle('invisible', shotList ? place <= 0 : currentShotIndex <= 0);
}

function showEmptyHistoryPlaceholders() {
    setHistoryLabel('SHOT HISTORY');
    for (const [id, key] of [['history-dose-in', 'Dose In'], ['history-grind-size', 'Grind Size']]) {
        const element = document.getElementById(id);
        if (!element) continue;
        element.setAttribute('data-i18n-key', key);
        element.textContent = getTranslation(key);
    }
    for (const id of ['history-date', 'history-profile-name']) {
        const element = document.getElementById(id);
        if (element) element.textContent = '';
    }
}

async function displayShot(index) {
    if (navLocked && index > 0) return;
    if (index < 0 || index >= shots.length) {
        logger.warn('Invalid shot index', index);
        return;
    }

    currentShotIndex = index;
    // Anything but the newest shot means the user asked to look at a past one:
    // stop the live shot repainting the chart and the data panel over it
    // (a cleaning profile runs as espresso frames, so this bites mid-cycle).
    setPaintSuspended(index > 0);
    const shot = shots[currentShotIndex];
    if (shotList && !shotList.ids.includes(shot.id)) shotList = null;

    // Update footer text
    const dateEl = document.getElementById('history-date');
    const profileNameEl = document.getElementById('history-profile-name');

    if (dateEl) {
        const date = new Date(shot.timestamp);
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        dateEl.textContent = `${year}/${month}/${day} ${hours}:${minutes}`;
    }
    if (profileNameEl && shot.workflow && shot.workflow.profile) {
        profileNameEl.textContent = translateProfileTitle(shot.workflow.profile.title);
    }
    paintHistoryPosition();

    const doseInEl = document.getElementById('history-dose-in');
    const grindSizeEl = document.getElementById('history-grind-size');

    if (doseInEl) {
        doseInEl.removeAttribute('data-i18n-key');
        const doseIn = shot.annotations?.actualDoseWeight
            ?? shot.workflow?.context?.targetDoseWeight
            ?? shot.workflow?.doseData?.doseIn;
        if (typeof doseIn !== 'undefined' && doseIn !== null) {
            doseInEl.textContent = `In ${doseIn}g`;
        } else {
            doseInEl.textContent = `In: N/A`;
        }
    }

    if (grindSizeEl) {
        grindSizeEl.removeAttribute('data-i18n-key');
        const grindSetting = shot.workflow?.context?.grinderSetting ?? shot.workflow?.grinderData?.setting;
        grindSizeEl.textContent = `Grind ${formatGrind(grindSetting) || 'N/A'}`;
    }

    // Lazy-load measurements if not present
    if (!shots[index].measurements) {
        const fullShot = await loadFullShot(shot);
        if (currentShotIndex !== index || shots[index]?.id !== shot.id) return;
        shots = historyPager.update(fullShot);
        currentShotIndex = shots.findIndex(item => item.id === shot.id);
    }

    if (shots[currentShotIndex].measurements) {
        // Skip the redraw if paintNewestShotFast() already drew this exact
        // shot moments ago during boot -- same data, avoid a pointless second
        // the chart renderer.
        if (paintedShotId !== shot.id) {
            chart.plotHistoricalShot(shots[currentShotIndex].measurements, shots[currentShotIndex].workflow);
            paintedShotId = shot.id;
        }
        renderPastShot(shots[currentShotIndex]);
    } else {
        // No measurements, and the fetch above could not get any -- the record
        // is a list entry the server no longer has (a reset or re-pointed
        // Decaid leaves the local cache holding shots whose /shots/{id} now
        // 404s). Draw the empty chart rather than leaving whatever was there,
        // or nothing at all: at boot nothing has drawn yet, so skipping this
        // left the dashboard with no chart whatsoever -- no axes, no grid.
        logger.warn(`Shot ${shot.id} has no measurements available; showing an empty chart.`);
        chart.clearChart();
        clearShotData();
        paintedShotId = null;
    }

    paintHistoryPosition();

    // Transparently prefetch next page when approaching the end
    if (currentShotIndex >= shots.length - 3 && historyHasMore) {
        loadMoreShots();
    }

}

const SHOW_SHOT_GAP_MS = 1000;
let requestedShot = null;
let queuedShot = null;
let showShotTimer = null;
let waitingForMainPage = false;

export function requestShot(request) {
    if (showShotTimer !== null) {
        queuedShot = request;
        return;
    }
    showShotTimer = setTimeout(() => {
        const next = queuedShot;
        showShotTimer = null;
        queuedShot = null;
        if (next !== null) requestShot(next);
    }, SHOW_SHOT_GAP_MS);
    showRequestedShot(request).catch(error => logger.warn('Could not show the requested shot:', error));
}

function cancelRequestedShot() {
    requestedShot = null;
    queuedShot = null;
}

async function showRequestedShot(request) {
    if (navLocked) return;
    requestedShot = request;
    if (isSubPage()) {
        if (waitingForMainPage) return;
        waitingForMainPage = true;
        document.addEventListener('streamline:mainpagevisible', () => {
            waitingForMainPage = false;
            if (requestedShot !== null) showRequestedShot(requestedShot).catch(error => logger.warn('Could not show the requested shot:', error));
        }, { once: true });
        return;
    }
    const { id, ids, owner } = request;
    if (!shots.some(shot => shot.id === id)) {
        const response = await fetch(`${API_BASE_URL}/shots/${encodeURIComponent(id)}`);
        if (!response.ok) throw Object.assign(new Error(`HTTP error! status: ${response.status}`), { status: response.status });
        const fullShot = await response.json();
        applyHistoryPage(await historyPager.loadUntilListed(fullShot, { shots, hasMore: historyHasMore, errors: [] }));
        if (requestedShot !== request || navLocked) return;
        if (isSubPage()) return showRequestedShot(request);
        shots = historyPager.update(fullShot);
    }
    shotList = ids ? { ids, owner } : null;
    await displayShot(shots.findIndex(shot => shot.id === id));
}

async function stepInShotList(step) {
    const id = neighbourInList(shotList.ids, shots[currentShotIndex]?.id, step);
    if (id === null) return;
    const request = { ...shotList, id };
    try {
        await showRequestedShot(request);
    } catch (error) {
        logger.warn('Could not show the next shot of the list:', error);
        if (error.status !== 404 || requestedShot !== request || !shotList) return;
        shotList = { ...shotList, ids: shotList.ids.filter(listed => listed !== id) };
        paintHistoryPosition();
        await stepInShotList(step);
    }
}

function dropShotList() {
    if (!shotList) return;
    shotList = null;
    paintHistoryPosition();
}

export function endShotListOf(pluginId) {
    if (queuedShot?.owner === pluginId) queuedShot = null;
    if (requestedShot?.owner === pluginId) requestedShot = null;
    if (shotList?.owner === pluginId) dropShotList();
}

export function keepShotListOf(pluginIds) {
    if (shotList && !pluginIds.includes(shotList.owner)) dropShotList();
}

// Re-plot the currently selected history shot. The main-page chart shares the
// `plotly-chart` id with the profile selector, so the selector's plotProfile()
// paints over it; call this when returning to the main page to restore history.
export function refreshCurrentShot() {
    if (currentShotIndex >= 0 && shots[currentShotIndex]?.measurements) {
        chart.plotHistoricalShot(shots[currentShotIndex].measurements, shots[currentShotIndex].workflow);
        renderPastShot(shots[currentShotIndex]);
    } else {
        chart.clearChart();
    }
}

// After DYE2's edit-shot page closes, bring just that shot up to date instead of
// reloading the whole window (the user may be pages deep in history). A 404 is a
// delete made there; anything else is the saved record, whose profile/dose/grind
// this panel shows. Keeps the selected position, so returning lands where they left.
export async function refreshShotAfterDye2Edit(id) {
    if (!id || navLocked) return;
    const response = await fetch(`${API_BASE_URL}/shots/${id}`);
    if (response.status === 404) {
        await idbDeleteShot(id);
        shots = historyPager.remove(id);
        if (shots.length === 0) {
            chart.clearChart();
            clearShotData();
            showEmptyHistoryPlaceholders();
            document.getElementById('history-prev-btn')?.classList.add('invisible');
            document.getElementById('history-next-btn')?.classList.add('invisible');
        } else {
            await displayShot(Math.min(currentShotIndex, shots.length - 1));
        }
        return;
    }
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const updated = await response.json();
    const index = shots.findIndex(shot => shot.id === id);
    if (index === -1) return;
    shots = historyPager.update({ ...shots[index], ...updated });
    await addShots([shots.find(shot => shot.id === id)]);
    await displayShot(shots.findIndex(shot => shot.id === id));
}

export async function refreshHistoryAfterDye2() {
    if (navLocked) return;
    await loadShotHistory();
    if (navLocked || shots.length === 0) return;
    await displayShot(Math.max(0, currentShotIndex));
}

// Ensure the current shot has its measurements loaded (the list endpoint
// strips them; the summary needs the full record).
async function ensureCurrentShotMeasurements() {
    const index = currentShotIndex;
    const shot = shots[index];
    if (!shot) return null;
    if (shot.measurements) return shot;
    const fullShot = await loadFullShot(shot);
    if (currentShotIndex !== index || shots[index]?.id !== shot.id) return null;
    shots = historyPager.update(fullShot);
    currentShotIndex = shots.findIndex(item => item.id === shot.id);
    return shots[currentShotIndex];
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        // Clipboard API blocked (insecure context / webview) — fall back.
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    }
}

// Launch the plugin for the displayed shot. The plugin fetches the shot by ID
// and owns analysis/feedback; Streamline only verifies the installed manifest.
async function openAssistedDialIn(action, beanCapture = null) {
    const shot = shots[currentShotIndex];
    if (!shot?.id) {
        showToast(getTranslation('No shot selected'), 2400, 'warning');
        return;
    }
    try {
        const plugins = await getPlugins();
        const plugin = findAssistedDialInPlugin(plugins);
        if (!plugin) {
            showToast(getTranslation('Assisted dial-in plugin is not installed or enabled'), 4000, 'warning');
            return;
        }
        const returnUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
        const url = buildAssistedDialInUrl(API_BASE_URL, plugin, {
            shotId: shot.id,
            action,
            returnUrl,
            beanCapture,
        });
        if (!url) throw new Error(`Invalid ${ASSISTED_DIALIN_PLUGIN_ID} manifest`);
        window.location.href = url;
    } catch (error) {
        logger.warn('Assisted dial-in launch failed:', error);
        showToast(getTranslation('Could not open assisted dial-in'), 4000, 'error');
    }
}

async function currentShotForSummary() {
    if (currentShotIndex < 0) { showToast(getTranslation('No shot selected'), 2400, 'warning'); return null; }
    const shot = await ensureCurrentShotMeasurements();
    if (!shot?.measurements?.length) { showToast(getTranslation('No shot data to summarize'), 3000, 'warning'); return null; }
    return shot;
}

async function copyMd(md) {
    const ok = await copyText(md);
    showToast(getTranslation(ok ? 'Summary copied to clipboard' : 'Could not copy summary'), 2400, ok ? 'success' : 'error');
}

// The Derek chat's way out of the webview: the whole conversation as markdown,
// ready to paste into notes, a mail or Derek's own web page.
async function copyConversation(text) {
    if (!text) { showToast(getTranslation('Nothing to copy yet'), 2400, 'warning'); return; }
    const ok = await copyText(text);
    showToast(getTranslation(ok ? 'Conversation copied to clipboard' : 'Could not copy conversation'), 2400, ok ? 'success' : 'error');
}

// Long-press the shot history panel -> options menu. Reuses the shared
// setupPressAndHold helper (same one profile cards use). The nav arrows stop
// their own press from bubbling so navigation taps still work.
//
// Summary actions load measurements only when selected; plugin actions can open
// directly from a selected shot even when its measurements are not cached.
let dialInAvailable = false;
function refreshDialInAvailability() {
    getPlugins().then(plugins => { dialInAvailable = !!findAssistedDialInPlugin(plugins); });
}

// Manual Visualizer upload is offered only to someone actually logged in: the
// plugin owns the account, so its own settings are the test. Same cached shape
// as the dial-in flag above, so the menu never waits on a request to open.
let visualizerLoggedIn = false;
function refreshVisualizerAvailability() {
    getPluginSettings(VISUALIZER_PLUGIN_ID)
        .then(settings => { visualizerLoggedIn = visualizerAccountConfigured(settings); })
        .catch(() => { visualizerLoggedIn = false; }); // not installed, or unreachable
}

// The four text lines are the only tap target: DYE2's edit page opens from them, while
// the block around them is layout and the arrows keep their own buttons.
const SHOT_HISTORY_EDIT_TAP_SELECTOR =
    '#history-date, #history-profile-name, #history-dose-in, #history-grind-size';

// Tap a shot-history text line -> DYE2's edit-shot page for the shot on screen, or
// with DYE2 off the Shot details dialog. DYE2 saves/deletes and comes back through the
// overlay's `return` URL; the close hook then repaints this panel with whatever actually
// landed on the bridge.
async function openShotInDye2() {
    if (!isDye2Enabled()) return;
    const shot = shots[currentShotIndex];
    if (!shot?.id) {
        showToast(getTranslation('No shot selected'), 2400, 'warning');
        return;
    }
    // ponytail: imported here, not at module scope -- this is dyeStrip.js's only
    // use on the main page, and the gate above already proved DYE2 is on.
    const { openPluginOverlay } = await import('./dyeStrip.js');
    openPluginOverlay('edit-shot', { shotId: shot.id }, (refresh, editedShotId) => {
        if (!refresh) return;
        // DYE2 hands back the shot it was showing on the way out: the arrows may have
        // moved it off the one we opened, so refresh that row, not our opening shot.
        refreshShotAfterDye2Edit(editedShotId || shot.id).catch(error =>
            logger.warn('Could not repaint the shot after editing it in DYE2:', error));
    });
}

let detailsOpenRequest = 0;

async function openCurrentShotDetails() {
    const request = ++detailsOpenRequest;
    const shot = shots[currentShotIndex];
    if (!shot?.id) {
        showToast(getTranslation('No shot selected'), 2400, 'warning');
        return;
    }
    const recommendation = (async () => {
        try {
            dialInAvailable = !!findAssistedDialInPlugin(await getPlugins());
            if (!dialInAvailable) return [];
            const body = await getDialInRecommendation(shot.id);
            return dialInRecommendationRows(pickDialInRecommendation(body, shot.id));
        } catch {
            dialInAvailable = false;
            return [];
        }
    })();
    const { openShotDetails } = await import('./shot-details-dialog.js');
    if (request !== detailsOpenRequest || shots[currentShotIndex]?.id !== shot.id) return;
    await openShotDetails(
        getTranslation('Shot details'),
        shotDetailRows(shot),
        recommendation,
        () => request === detailsOpenRequest && shots[currentShotIndex]?.id === shot.id,
    );
}

function setupHistoryLongPress() {
    const panel = document.getElementById('shot-history-panel');
    if (!panel) return;

    // Stop BOTH press and release from reaching the panel. Release matters on
    // touch: the panel's press-and-hold endPress preventDefaults touchend,
    // which suppresses the button's synthetic click — arrows dead on tablets.
    ['history-prev-btn', 'history-next-btn'].forEach((id) => {
        const btn = document.getElementById(id);
        ['mousedown', 'touchstart', 'pointerdown', 'mouseup', 'touchend', 'pointerup'].forEach((ev) =>
            btn?.addEventListener(ev, (e) => e.stopPropagation()));
    });

    refreshDialInAvailability();
    refreshVisualizerAvailability();
    setupPressAndHold(panel, (event) => {
        // Not while the machine is pulling espresso: DYE2 owns the whole screen,
        // and closing it runs refreshShotAfterDye2Edit() -> displayShot(), which
        // repaints the chart the running shot is drawing on. Same reason the
        // arrows are locked (see updateHistoryNavLock).
        if (navLocked) return;
        // Only the four info lines open the shot: an arrow tap bubbles here too, and
        // the block's own padding is not a control. A long press is swallowed by
        // setupPressAndHold.
        if (!event?.target?.closest?.(SHOT_HISTORY_EDIT_TAP_SELECTOR)) return;
        // Async now that dyeStrip.js loads on demand: catch, or a failed import
        // surfaces as an unhandled rejection instead of a log line.
        (isDye2Enabled() ? openShotInDye2() : openCurrentShotDetails())
            .catch(error => logger.warn('Could not open the shot:', error));
    }, () => {
        // Locked during espresso too: half the menu (DYE2 analysis, dial-in,
        // Visualizer upload, plugin entries) acts on the shot on screen, and
        // several of those paths repaint the chart mid-shot.
        if (navLocked) return;
        // Dial-in entries only appear when the plugin is installed and loaded, so
        // nobody taps one just to get a "not installed" toast. Uses the cached
        // answer so the menu opens instantly; the refresh catches installs for next time.
        const hasDialIn = dialInAvailable;
        const canUpload = visualizerLoggedIn;
        refreshDialInAvailability();
        refreshVisualizerAvailability();
        const items = [
            {
                label: getTranslation('Shot details'),
                onSelect: () => openCurrentShotDetails().catch(error => logger.warn('Could not open the shot details:', error)),
            },
            {
                label: getTranslation('Discuss with Derek'),
                onSelect: async () => {
                    const shot = await currentShotForSummary();
                    if (shot) {
                        const { openDerekModal } = await import('./derek-modal.js');
                        if (shots[currentShotIndex]?.id === shot.id) openDerekModal(shot, { onCopyText: copyConversation });
                    }
                },
            },
            {
                label: getTranslation('Copy Shot Summary'),
                onSelect: async () => {
                    const shot = await currentShotForSummary();
                    if (shot) copyMd(generateShotSummary(shot));
                },
            },
        ];
        if (shotList) {
            items.unshift({
                label: getTranslation('Show all shots'),
                onSelect: () => { cancelRequestedShot(); dropShotList(); },
            });
        }
        const selectedShot = shots[currentShotIndex];
        if (selectedShot?.id) {
            items.push({
                label: getTranslation('Download this shot'),
                onSelect: () => import('./shot-share-qr.js')
                    .then(m => m.openShotShareQr(selectedShot))
                    .catch(error => logger.warn('Could not open the shot share code:', error)),
            });
        }
        if (hasDialIn) {
            items.push(
                {
                    label: getTranslation('Select coffee batch for next shot'),
                    onSelect: () => openBeanSelectionModal({
                        onSaved: () => showToast(getTranslation('Coffee for next shot updated'), 2400, 'success'),
                    }).catch(error => {
                        logger.warn('Coffee batch selection failed:', error);
                        showToast(getTranslation('Could not open coffee selection'), 4000, 'error');
                    }),
                },
                { label: getTranslation('Assisted dial-in analysis'), onSelect: () => openAssistedDialIn('analyze') },
                { label: getTranslation('Assisted dial-in feedback'), onSelect: () => openAssistedDialIn('feedback') },
                {
                    label: getTranslation('Capture bean weight'),
                    onSelect: () => openBeanScaleCaptureModal({
                        onCapture: capture => openAssistedDialIn('feedback', capture),
                    }).catch(error => {
                        logger.warn('Bean scale capture failed:', error);
                        showToast(getTranslation('Could not open bean scale capture'), 4000, 'error');
                    }),
                },
            );
        }
        // Only for an account that logged in: without one the upload can only fail
        // with a credentials error, and the plugin's settings already say so.
        if (canUpload) {
            items.push({
                label: getTranslation('Upload to Visualizer'),
                onSelect: () => uploadCurrentShotToVisualizer(),
            });
        }
        // Entries plugins add (kind `menu-item`, menu `shot-history`) for the shot on screen.
        const shotId = shots[currentShotIndex]?.id;
        if (shotId) items.push(...pluginMenuEntries('shot-history', { shotId: String(shotId) }));
        openContextMenu(panel, items);
    });
}

// Upload the shot on screen now, whatever the plugin's auto-upload setting is.
// The plugin fetches the shot from Decaid by id and pushes it on; its own error
// message (too short, offline, credentials) is what the user sees.
async function uploadCurrentShotToVisualizer() {
    const shot = shots[currentShotIndex];
    if (!shot?.id) return;
    showToast(getTranslation('Uploading to Visualizer…'), 2000, 'info');
    try {
        await callPluginEndpoint(VISUALIZER_PLUGIN_ID, 'upload', { shotId: shot.id });
        showToast(getTranslation('Shot uploaded to Visualizer'), 2400, 'success');
    } catch (error) {
        logger.warn('Manual Visualizer upload failed:', error);
        showToast(`${getTranslation('Upload to Visualizer failed')}: ${error.message}`, 4000, 'error');
    }
}

// Live-shot navigation lock. While the machine is pulling espresso the panel
// and the chart belong to the running shot, so the arrows are dimmed and inert
// (matching how ui.js dims the sidebar groups for the running state). The flag
// is the authority; the DOM is only its paint, so it survives displayShot()
// re-toggling the arrows' own `invisible` class.
let navLocked = false;

function paintNavLock() {
    for (const id of ['history-prev-btn', 'history-next-btn']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        // `disabled` rather than pointer-events:none: the arrows' own
        // stopPropagation listeners must keep running, or a touch over a
        // locked arrow reaches the panel and opens its press-and-hold menu.
        btn.disabled = navLocked;
        btn.style.opacity = navLocked ? '0.25' : '';
    }
}

export function endHistoryReview() {
    if (!isReviewingHistory()) return false;
    currentShotIndex = 0;
    setPaintSuspended(false);
    paintedShotId = null;
    setHistoryLabel('NEWEST');
    return true;
}

// Called from app.js on every machine-state change.
export function updateHistoryNavLock(state) {
    const next = historyNavBlocked(state);
    if (next === navLocked) return;
    navLocked = next;
    // Locking while the user is pages deep would strand them on a past shot
    // with no way back and no live chart (app.js holds the live feed while
    // isReviewingHistory()), so end the review here.
    //
    // Synchronous, and it does not touch the chart: displayShot(0) would plot
    // the past shot's curves, and because this runs from handleData() the live
    // frames of the shot now starting append straight onto those arrays. Ending
    // the review inline instead lets the same frame's shot-start branch clear
    // the chart and draw the running shot from empty. The footer keeps the old
    // shot's date and profile until the shot ends and refreshToNewestShot()
    // repaints -- the same one-shot staleness a user who never reviewed sees.
    if (navLocked) {
        endHistoryReview();
        dropShotList();
    }
    paintNavLock();
}

export async function initHistory() {
    try {
        await openDB();
    } catch (error) {
        logger.error('Failed to open IndexedDB:', error);
        return;
    }

    setupHistoryLongPress();

    const prevBtn = document.getElementById('history-prev-btn');
    const nextBtn = document.getElementById('history-next-btn');

    prevBtn.onclick = async () => {
        if (navLocked) return;
        cancelRequestedShot();
        if (shotList) return stepInShotList(1);
        if (currentShotIndex < shots.length - 1) {
            displayShot(currentShotIndex + 1);
        } else if (historyHasMore) {
            await loadMoreShots();
            if (currentShotIndex < shots.length - 1) {
                displayShot(currentShotIndex + 1);
            }
        }
    };

    nextBtn.onclick = () => {
        if (navLocked) return;
        cancelRequestedShot();
        if (shotList) return stepInShotList(-1);
        if (currentShotIndex > 0) {
            displayShot(currentShotIndex - 1);
        }
    };

    paintNavLock();

    // Paint instantly from whatever's cached locally, then confirm/correct it
    // against the network in parallel with the slower list+IDB sync below --
    // the chart no longer waits on caching 20 shots it doesn't need yet just
    // to show shot #0.
    const cachedShot = await paintFromCacheFast();
    const fastPaintPromise = paintNewestShotFast(cachedShot?.id, cachedShot);

    await loadShotHistory();
    const fastShot = await fastPaintPromise;

    // Reuse the already-fetched full record so displayShot() below skips its
    // own network fetch (and the paintedShotId guard skips the redraw too).
    if (fastShot && shots.length > 0 && shots[0].id === fastShot.id) {
        shots = historyPager.update(fastShot);
    }

    if (shots.length > 0) {
        displayShot(0);
    } else {
        chart.clearChart();
        clearShotData();
    }
}

export function getNewestShotId() {
    return shots[0]?.id ?? null;
}

// The user has stepped back off the newest shot, so the panel and the chart
// belong to that shot, not to whatever the machine is doing. app.js stops
// feeding the live chart while this is true; tapping -> back to NEWEST ends it.
export function isReviewingHistory() {
    return currentShotIndex > 0;
}

// After a shot finishes, REA can take several seconds to persist it to /shots.
// A single fixed-delay reload races that write and silently shows the previous
// shot. Poll the list until a shot newer than `knownNewestId` appears, then
// render it. ponytail: fixed retry budget, not a server-side watcher.
let newestRefreshInFlight = null;

export function refreshToNewestShot(knownNewestId, tries = 6, intervalMs = 2000, expectedId = null) {
    if (newestRefreshInFlight) return newestRefreshInFlight;
    newestRefreshInFlight = runRefreshToNewestShot(knownNewestId, tries, intervalMs, expectedId)
        .finally(() => { newestRefreshInFlight = null; });
    return newestRefreshInFlight;
}

async function runRefreshToNewestShot(knownNewestId, tries, intervalMs, expectedId) {
    for (let i = 0; i < tries; i++) {
        await loadShotHistory();
        // Success = the expected shot id is on top (exact, from the shotState
        // feed) — or, without one, any id newer than what we knew before.
        if (shots.length > 0 && (expectedId ? shots[0].id === expectedId : shots[0].id !== knownNewestId)) {
            // The list is refreshed either way; the jump is not. A cleaning
            // profile finishes five times, and each one would drag the user off
            // the shot they are reading. applyHistoryPage keeps their selection
            // by id, so the new shot just shifts it along.
            if (!isReviewingHistory()) await displayShot(0); // labels itself NEWEST
            return;
        }
        await new Promise(r => setTimeout(r, intervalMs));
    }
    // Gave up waiting — show whatever is newest so the panel isn't left stale.
    if (shots.length === 0) showEmptyHistoryPlaceholders();
    if (shots.length > 0 && !isReviewingHistory()) displayShot(0);
}

export async function clearShotHistory() {
    try {
        await openDB();
        await clearShots();
        shots = [];
        historyHasMore = false;
        logger.info('Shot history cleared.');
        await loadShotHistory();
        if (shots.length > 0) {
            displayShot(0);
        } else {
            chart.clearChart();
            clearShotData();
            showEmptyHistoryPlaceholders();
            document.getElementById('history-prev-btn')?.classList.add('invisible');
            document.getElementById('history-next-btn')?.classList.add('invisible');
        }
    } catch (error) {
        logger.error('Error clearing shot history:', error);
    }
}

export async function updateShot(id, updates) {
    const response = await fetch(`${API_BASE_URL}/shots/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates)
    });
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const updated = await response.json();
    const idx = shots.findIndex(s => s.id === id);
    if (idx !== -1) {
        shots = historyPager.update({ ...shots[idx], ...updated });
        await addShots([shots.find(shot => shot.id === id)]);
    }
    return updated;
}

export async function deleteCurrentShot() {
    const shot = shots[currentShotIndex];
    const response = await fetch(`${API_BASE_URL}/shots/${shot.id}`, { method: 'DELETE' });
    if (!response.ok && !isShotAlreadyDeleted(response.status)) throw new Error(`HTTP error! status: ${response.status}`);
    await idbDeleteShot(shot.id);
    shots = historyPager.remove(shot.id);
    if (shots.length === 0) {
        chart.clearChart();
        clearShotData();
        showEmptyHistoryPlaceholders();
        document.getElementById('history-prev-btn')?.classList.add('invisible');
        document.getElementById('history-next-btn')?.classList.add('invisible');
    } else {
        displayShot(Math.min(currentShotIndex, shots.length - 1));
    }
}
