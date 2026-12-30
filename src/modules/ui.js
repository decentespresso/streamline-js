import { autoSteamPitcherDisabled, autoSteamPitcherLabel, compactAutoSteamTargetLabel, shouldKeepAutoSteamMode, steamAdjustmentControls } from './auto-steam-flow.js';
import { manualSteamMode, steamModeCycle } from './auto-steam-capability.js';

import { getProfile, getWorkflow, updateWorkflow, setMachineState, setTargetHotWaterVolume, getScaleReading, setTargetHotWaterTemp, setTargetHotWaterDuration, setDe1Settings, setTargetSteamFlow, setTargetSteamDuration, setSteamHeaterEnabled, setStopAtTemperature, resyncSteamFromStore, MachineState, persistSharedValue, FLUSH_DURATION_LAST_VALUE_KEY, isBlackScreenSaver, getSaverBrightness, getReaSettings } from './api.js';
import { DECAID_THEME_KEY, resolveTheme } from './theme-policy.js';
import { resolveStatusStateKey, machineErrorLabel, isActionTailSubstate, offerPumpPurge, offerRefillRetry } from './machine-status-policy.js';
import { createSteamTimer, foldSteamFrame, steamElapsedSeconds, steamElapsedMs, steamAuditFrame, isSteamDelivering, steamStopReason } from './steam-timer.js';
import { openDB, getSetting } from './idb.js';
import { SCREENSAVER_CLOCK_FORMATS, SCREENSAVER_CLOCK_POSITIONS, SCREENSAVER_DATE_FORMATS, formatScreensaverClockDate, formatScreensaverClockTime, screensaverClockPositionStyle } from './screensaver-clock.js';
import { deriveReturnWake, deriveSleepButtonAction, isWakePending, mayTapWakeMachine } from './screensaver-policy.js';
import { isBengleMachine, isBengleModel, isRefillKitPresent } from './machine.js';
import { MAX_STEAM_DURATION_S, MIN_STEAM_DURATION_S, STEAM_FLOW_PRESETS_BY_MODEL, MILK_STOP_PRESETS, resolveSteamFlowPresetsForModel, resolveSteamTileMode, milkModeSteamDuration, steamSlotField as resolveSteamSlotField, milkTelemetryValue, steamFlowHighlightIndex, STEAM_SYNC_SYNCED, steamSyncField, foldSteamSyncState, shouldRetrySteamSync, steamSyncRetryDelay } from './steam-mode.js';
import { API_DEBOUNCE_MS } from './workflow-watch.js';
import { shouldUseNumpad } from './numpad-policy.js';
import { openContextMenu } from './context-menu.js';
import { initCalibratedSteam } from './calibrated-steam-ui.js';
import { logger } from './logger.js';
import { shouldWriteStatus } from './machine-status-render.js';
import { loadPage } from './router.js';
import { writeSettingsLocation } from '../settings/settings-location.js';
import { SETTINGS_RESTORED_EVENT } from './settingsSync.js';
import * as chart from './chart.js';

function openNumpadModal(...args) {
    import('./numpad-modal.js').then(module => {
        module.initNumpadModal();
        module.openModal(...args);
    });
}
import { getSupportedLanguages, getCurrentLanguage, setLanguage, getTranslation, fitTextToWidth } from './i18n.js';
import { getTotalTime as getShotTotalTime } from './shotData.js';
import { formatTemp, fromDisplayTemp, displayStepToCelsius, boundToDisplay, getTempUnit } from './units.js';
import { stepValue, formatGrind, formatRatio } from './value-format.js';
import { targetWeightProfilePatch, brewTempProfilePatch } from './brew-temp.js';
import { resolveStepSize, yieldForRatio, doseForRatio } from './plugin-surfaces.js';
import { clampSetValue } from './plugin-surfaces.js';


function initLanguageSwitcher() {
    const switcher = document.getElementById('language-switcher');
    if (!switcher) return;

    const supportedLanguages = getSupportedLanguages();
    const currentLanguage = getCurrentLanguage();

    // Populate the dropdown
    switcher.innerHTML = ''; // Clear existing options
    supportedLanguages.forEach(lang => {
        const option = document.createElement('option');
        option.value = lang;
        option.textContent = new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) || lang;
        if (lang === currentLanguage) {
            option.selected = true;
        }
        switcher.appendChild(option);
    });

    // Add event listener
    switcher.addEventListener('change', async (event) => {
        event.target.disabled = true;
        try {
            await setLanguage(event.target.value);
            event.target.value = getCurrentLanguage();
        } finally {
            event.target.disabled = false;
        }
    });
}

export function formatStateForDisplay(state) {
    if (!state) return '';
    if (state === MachineState.FW_UPGRADE) return 'FW Upgrade';
    const withSpaces = state.replace(/([A-Z])/g, ' ');
    return withSpaces.charAt(0).toUpperCase() + withSpaces.slice(1);
}

export function formatTimeAbbreviated(seconds) {
    if (seconds === null || seconds === undefined || isNaN(seconds)) {
        return '--s';
    }
    return `${Math.round(seconds)}s`;
}

let currentBrewTempC = 93; // brew temp tile, tracked so +/- steps survive a unit toggle
let brewTempApiDebounce = null;
let currentHotWaterVolume = 0;
let currentHotWaterTemp = 0;
let hotWaterMode = 'volume'; // 'volume' or 'temperature'
let hotWaterTempPresets = [75, 80, 85, 92];
let hotWaterVolPresets = [50, 100, 150, 200];
const DEFAULT_HOT_WATER_TEMP_PRESETS = [75, 80, 85, 92];
const DEFAULT_HOT_WATER_VOL_PRESETS = [50, 100, 150, 200];

let currentSteamDuration = 0;
let currentSteamFlow = 1.5;
let steamMode = 'time'; // 'time' | 'flow' | 'temperature' (temperature = milk auto-stop, Bengle only)
let calibratedSteam = null;
let calibratedSteamAvailable = false;
let calibratedSteamApplying = false;
let calibratedSteamPitcher = null;
let calibratedSteamPitchers = [];
let calibratedSteamConfigured = false;
let calibratedSteamState = {};
let autoSteamTargetLabel = null;
let autoSteamTargetTimer = null;

function clearAutoSteamTargetPreview() {
    clearTimeout(autoSteamTargetTimer);
    autoSteamTargetTimer = null;
    autoSteamTargetLabel = null;
}

function showAutoSteamTargetBriefly(label) {
    clearAutoSteamTargetPreview();
    if (steamMode !== 'auto' || typeof label !== 'string' || !label) return;
    autoSteamTargetLabel = label;
    updateSteamDisplay({});
    autoSteamTargetTimer = setTimeout(() => {
        autoSteamTargetTimer = null;
        autoSteamTargetLabel = null;
        updateSteamDisplay({});
    }, 1500);
}

function currentManualSteamMode() {
    return manualSteamMode({ milkAvailable: milkTileAvailable() });
}

// Can the tile offer the Milk|Flow pair at all? Bengle + a live probe. This is
// what decides whether a TOGGLE can reach Milk and arm the stop, so it must not
// depend on the stop already being armed.
function milkTileAvailable() {
    return isBengleMachine() && milkProbePresent;
}

// Does the pair READ as Milk|Flow right now? Only with the stop actually armed.
// Unarmed, the non-flow number is a steam duration, so a "Milk" label would
// contradict the value it labels -- the pair falls back to Time|Flow until a
// toggle arms the stop (toggleSteamMode arms on any non-auto mode while
// milkTileAvailable()).
function milkPairArmed() {
    return milkTileAvailable() && milkStopArmed;
}

function disposeCalibratedSteamUI() {
    clearAutoSteamTargetPreview();
    calibratedSteam?.dispose();
    calibratedSteam = null;
    for (const button of document.querySelectorAll('[data-auto-pitcher]')) button.onclick = null;
}

async function fallbackToManual(error) {
    clearAutoSteamTargetPreview();
    try {
        await calibratedSteam?.fallbackToManual();
    } catch (fallbackError) {
        logger.error('Failed to restore manual steam settings:', fallbackError);
    }
    steamMode = currentManualSteamMode();
    calibratedSteamApplying = false;
    updateSteamDisplay({});
    updateSteamPresetDisplay();
    showToast(`${error.message} Using manual steam.`, 5000, 'error');
}

async function handleAutoSteamCalculationError(error) {
    if (shouldKeepAutoSteamMode(error)) {
        showToast(error.message, 5000, 'error');
        return;
    }
    await fallbackToManual(error);
}

export function isAutoSteamMode() { return steamMode === 'auto' || calibratedSteamApplying; }

// Plugin steam tile-modes are not offered while Auto is on (its -/+ are taken), so
// tell them when that changes.
let announcedAutoSteam = false;
function announceAutoSteamChange() {
    const auto = isAutoSteamMode();
    if (auto === announcedAutoSteam) return;
    announcedAutoSteam = auto;
    document.dispatchEvent(new CustomEvent('streamline:steamautochange', { detail: { auto } }));
}
let currentMilkStop = 60; // milk auto-stop target °C (workflow.stopAtTemperature)
let milkProbePresent = false; // live probe presence, fed by app.js (setMilkProbePresent)
let milkStopArmed = false;    // workflow stopAtTemperature > 0, as last seen/written
let milkStopLostToProbe = false; // an armed Milk stop was un-armed by probe loss; restore it on probe return
let steamTimePresets = [15, 30, 45, 60];
let steamFlowPresets = [0.5, 1.0, 1.5, 2.0];
let milkStopPresets = [...MILK_STOP_PRESETS]; // Milk-mode stop-target presets (°C), see steam-mode.js
const DEFAULT_STEAM_TIME_PRESETS = [15, 30, 45, 60];
const STEAM_TIME_PRESETS_KEY = 'steam-time-presets-user';
const DEFAULT_MILK_STOP_PRESETS = [...MILK_STOP_PRESETS];
const MILK_STOP_PRESETS_KEY = 'milk-stop-presets-user';
// Machine-model-specific steam-flow preset groups live in steam-mode.js
// (pure, node-tested). Resolved at boot via setSteamFlowPresetsFromMachineModel().
let DEFAULT_STEAM_FLOW_PRESETS = [...STEAM_FLOW_PRESETS_BY_MODEL.standard];
const STEAM_FLOW_PRESETS_KEY = 'steam-flow-presets-user';
const STEAM_FLOW_PRESET_INDEX_KEY = 'steam-flow-preset-selected-index';
const STEAM_FLOW_PRESETS_MODEL_KEY = 'steam-flow-presets-model';
let selectedSteamFlowPresetIndex = 1; // default = second leftmost
// Last model app.js resolved the flow presets for; replayed by a late KV restore.
let lastSteamFlowModel = null;
let steamApiDebounce = null;
let hotWaterApiDebounce = null;

// When a tile last scheduled a write. The workflow watch reads this: repainting a
// tile from the server between a debounced push and the next keypress would
// reassign the module variable the pending push is about to send, so the user's
// newest value is lost and the number jumps backwards.
let lastTileInteractionAt = 0;
function markTileInteraction() { lastTileInteractionAt = Date.now(); }
export function msSinceTileInteraction() { return Date.now() - lastTileInteractionAt; }

let grindStep = 0.1;
// The -/+ step a connected grinder declares for its grind setting; null when none is connected.
let grinderDeclaredStep = null;
export function setGrinderGrindStep(step) { grinderDeclaredStep = Number.isFinite(step) && step > 0 ? step : null; }
// The small step of the grinder the workflow names (context.grinderId); null when none or not numeric.
let workflowGrinderStep = null;
export function setWorkflowGrindStep(step) { workflowGrinderStep = Number.isFinite(step) && step > 0 ? step : null; }
// The -/+ bounds that same grinder declares (DYE2 writes them to its `extras`); either may be
// null, meaning it declares none -- which is what every grinder did before the range existed.
// The Grind tile's floor falls back to 0, its ceiling to no ceiling at all.
let workflowGrinderRange = { min: null, max: null };
export function setWorkflowGrindRange(range) {
    const bound = v => (Number.isFinite(v) ? v : null);
    workflowGrinderRange = { min: bound(range?.min), max: bound(range?.max) };
}

// Delivered-steam time for the status line. Folded from every frame in
// updateMachineStatus and read by the steam branch; the policy, including what
// counts as delivery and when a session restarts, is in steam-timer.js.
let steamTimer = createSteamTimer();
// Last state/substate the steam debug trail reported; null while out of steam.
let lastSteamAuditKey = null;

// Tap feedback for icon buttons: flashes the active blue (see .icon-flash in
// main.css). Restarts cleanly on rapid taps.
export function flashIconButton(button) {
    button.classList.remove('icon-flash');
    void button.offsetWidth;
    button.classList.add('icon-flash');
    setTimeout(() => button.classList.remove('icon-flash'), 350);
}

export function flashPlusMinusButton(button) {
    // Add the flash animation class
    button.classList.add('flash-animation');

    // Remove the class after the animation duration (280ms as defined in CSS)
    // This allows the button to revert to its original styling
    setTimeout(() => {
        button.classList.remove('flash-animation');
    }, 280);
}

// Plugin `keepRatio` (a Drink hint or line that says so): a new dose carries the
// yield with it. Set by the surface renderer, null when no such surface is shown.
let keepRatio = null;
let keepRatioMoves = 'both'; // 'both' | 'yield' | 'dose': which tile a change moves
export function setDrawnKeepRatio(ratio, moves = 'both') { keepRatio = ratio || null; keepRatioMoves = moves; }
const ratioMovesYield = () => keepRatio && keepRatioMoves !== 'dose';
const ratioMovesDose = () => keepRatio && keepRatioMoves !== 'yield';

// The profile fragment to send with a new stop-at-weight: only target_weight. Decaid
// deep-merges it into the workflow's profile, so the temperatures the Brew tile (or a
// plugin) wrote survive without reading the workflow back, which could be stale while
// an earlier write is still going out to the machine.
function profileWithTargetWeight(targetWeight) {
    return Promise.resolve(targetWeightProfilePatch(targetWeight));
}

function updateDoseValue(type, newValue) {
    const doseInEl = document.getElementById('dose-in-value');
    const drinkOutEl = document.getElementById('drink-out-value');
    const currentDoseIn = doseInEl ? parseFloat(doseInEl.textContent) : 0;
    const currentDoseOut = drinkOutEl ? parseFloat(drinkOutEl.textContent) : 0;

    let targetYield = type === 'out' ? parseFloat(newValue) : currentDoseOut;
    // The yield is worked out here, not by the plugin afterwards, so dose and yield
    // reach Decaid together and the ratio on screen never shows the new dose over the
    // old yield. The callers repaint the ratio label from what is on screen.
    let ratioYield = null;
    let targetDose = type === 'in' ? parseFloat(newValue) : currentDoseIn;
    let ratioDose = null;
    if (type === 'in' && ratioMovesYield()) {
        ratioYield = yieldForRatio(parseFloat(newValue), keepRatio);
        if (ratioYield !== null) {
            targetYield = ratioYield;
            updateDrinkOut(ratioYield);
        }
    } else if (type === 'out' && ratioMovesDose()) {
        ratioDose = doseForRatio(parseFloat(newValue), keepRatio);
        if (ratioDose !== null) {
            targetDose = ratioDose;
            updateDoseInDisplay(ratioDose);
        }
    }
    // Paint both tiles from the pair that is about to be sent. A dose tap and a drink
    // tap inside one debounce each fire later with their own number; without this the
    // later write left the other tile showing the earlier tap's value.
    if (ratioYield !== null || ratioDose !== null) {
        updateDoseInDisplay(targetDose);
        updateDrinkOut(targetYield);
    }
    const payload = {
        context: {
            targetDoseWeight: targetDose,
            targetYield
        }
    };
    // Non-autonomous machines stop on profile.target_weight, not context.targetYield —
    // fold the yield into the sent profile so the stop matches the UI number.
    return profileWithTargetWeight(targetYield).then(profile => {
        if (profile) payload.profile = profile;
        return updateWorkflow(payload, 'tiles.doseYield');
    }).then(() => {
        logger.debug(`Dose ${type} value updated via workflow:`, newValue);
        if (type === 'in') {
            window.app?.saveContextToActiveProfile?.({ targetDoseWeight: parseFloat(newValue),
                ...(ratioYield !== null && { targetYield: ratioYield }) });
        } else {
            window.app?.saveContextToActiveProfile?.({ targetYield: parseFloat(newValue),
                ...(ratioDose !== null && { targetDoseWeight: ratioDose }) });
        }
    }).catch(error => {
        tileWriteFailed(`dose ${type} value`, error);
    });
}

// A tile write Decaid refused (503 machine unavailable, 409 superseded, ...). The
// tile was painted optimistically, so put the workflow's value back at once
// instead of leaving the failed number up until the next poll: the forced
// workflow-refresh event repaints the tiles through app.js's normal path.
export function tileWriteFailed(what, error) {
    logger.error(`Failed to update ${what} via workflow:`, error);
    showToast(getTranslation('Update failed'), 4000, 'error');
    document.dispatchEvent(new Event('streamline:workflow-refresh'));
}

export function updateDoseAndDrinkOutValue(newDoseIn, newDrinkOut) {
    const payload = {
        context: {
            targetDoseWeight: newDoseIn,
            targetYield: newDrinkOut
        }
    };
    // Keep the machine stop-at-weight (profile.target_weight) in sync with the yield.
    profileWithTargetWeight(newDrinkOut).then(profile => {
        if (profile) payload.profile = profile;
        return updateWorkflow(payload, 'tiles.doseYield');
    }).then(() => {
        logger.debug(`Dose In and Drink Out values updated via workflow: ${newDoseIn}g : ${newDrinkOut}g`);
        // Same per-profile save the +/- buttons and the numpad do — without it a
        // ratio preset was the one way to set dose/yield that did not stick.
        window.app?.saveContextToActiveProfile?.({ targetDoseWeight: newDoseIn, targetYield: newDrinkOut });
    }).catch(error => {
        tileWriteFailed('dose in and drink out values', error);
    });
}

export function updateDrinkOutPresetsDisplay(doseIn, drinkOut) {
    const doseInEl = document.getElementById('dose-in-value');
    const drinkOutEl = document.getElementById('drink-out-value');
    const ratioEl = document.getElementById('drink-ratio-value');

    if (doseInEl) {
        doseInEl.textContent = `${doseIn}g`;
    }
    if (drinkOutEl) {
        drinkOutEl.textContent = `${drinkOut}g`;
    }

    if (doseInEl && drinkOutEl && ratioEl) {
        if (!isNaN(doseIn) && !isNaN(drinkOut) && doseIn > 0) {
            const ratio = drinkOut / doseIn;
            ratioEl.textContent = `(1:${formatRatio(ratio)})`;
        } else {
            ratioEl.textContent = '(1:--)';
        }
    }

    const target = `${doseIn}:${drinkOut}`;
    syncPresetHighlight(document.getElementById('drink-out-presets'), t => t === target);
}

// Moves the whole curve so the first step sits at `newValue` and every other step
// keeps its distance from it (brew-temp.js). The distances come from the saved
// profile when it is the one running, so a copy that was already flattened gets
// its shape back; otherwise from the live steps.
export function updateTemperatureValue(newValue) {
    return getWorkflow().then(workflow => {
        const saved = window.app?.getActiveProfileRecord?.()?.profile;
        const patch = brewTempProfilePatch(workflow?.profile, saved, newValue);
        if (patch) {
            // Only the steps go out: Decaid merges the rest of the profile, so a stale
            // target_weight or title from this read cannot revert a concurrent write.
            return updateWorkflow({ profile: patch }, 'tiles.brewTemp').then(() => {
                logger.debug('Temperature updated via workflow:', newValue);
                // Save it as a per-profile override, same as dose/yield/grind.
                // The live workflow alone survives an app restart but NOT a
                // profile switch, which re-sends the cached record and would
                // silently restore the profile's baked-in temperature.
                window.app?.saveContextToActiveProfile?.({ brewTemperature: parseFloat(newValue) });
            }).catch(error => {
                tileWriteFailed('temperature', error);
            });
        }
    });
}

// A plugin's `set` action (see docs/plugin-surfaces.md). Goes through the same
// setters a tile edit uses, so it also becomes the active profile's override.
// Dose and yield are refused (false) until both tiles show numbers: the dose
// setter reads the other tile's value from the DOM and would send NaN.
function runPluginSet(field, value) {
    const none = { ok: false, done: Promise.resolve() };
    const n = clampSetValue(field, value);
    if (n === null) return none;
    const dose = parseFloat(document.getElementById('dose-in-value')?.textContent);
    const drink = parseFloat(document.getElementById('drink-out-value')?.textContent);
    if (field === 'grinderSetting') {
        markTileInteraction();
        const done = updateGrindValue(n);
        updateGrindDisplay({ grinderSetting: String(n) });
        flashElement(document.getElementById('grind-value'));
        return { ok: true, done };
    }
    if (field === 'brewTemperature') {
        // Celsius, like the workflow. Same setter as the tile: the first step goes
        // here and the other steps keep their distance from it.
        markTileInteraction();
        const done = updateTemperatureValue(n);
        updateTemperatureDisplay(n);
        flashElement(document.getElementById('temp-value'));
        return { ok: true, done };
    }
    if (isNaN(dose) || isNaN(drink)) return none;
    markTileInteraction();
    if (field === 'targetDoseWeight') {
        const done = updateDoseValue('in', n);
        // A Drink keepRatio may have moved the yield with it.
        updateDrinkOutPresetsDisplay(n, parseFloat(document.getElementById('drink-out-value')?.textContent) || drink);
        flashElement(document.getElementById('dose-in-value'));
        return { ok: true, done };
    }
    if (field === 'targetYield') {
        const done = updateDoseValue('out', n);
        // A Drink keepRatio may have moved the dose with it.
        updateDrinkOutPresetsDisplay(parseFloat(document.getElementById('dose-in-value')?.textContent) || dose, n);
        flashElement(document.getElementById('drink-out-value'));
        return { ok: true, done };
    }
    return none;
}

export function applyPluginSet(field, value) {
    return runPluginSet(field, value).ok;
}

// Same as applyPluginSet, but resolves once the workflow write has settled, so a
// caller can re-read plugin surfaces after the value has really been stored.
export async function applyPluginSetAsync(field, value) {
    const { ok, done } = runPluginSet(field, value);
    if (ok) await Promise.resolve(done).catch(() => {});
    return ok;
}

// A plugin `step`: the tile's value now, moved by `by`, through the same path as
// `set` (so it is clamped and becomes the profile's override). False when the
// tile is not showing a number yet.
const STEP_VALUE_IDS = { targetDoseWeight: 'dose-in-value', targetYield: 'drink-out-value', grinderSetting: 'grind-value' };

// Plugin `stepsize`: the dose / yield / grind -/+ step, kept per field on this device
// (plain localStorage, not the synchronized KV). It applies only while a
// stepsize surface for the field is drawn; otherwise the step is 1.
const STEPSIZE_KEY = field => `plugin-stepsize:${field}`;
let drawnStepSizes = {}; // field -> offered sizes, set by the surface renderer
let drawnStepCustom = {}; // field -> true when the user may type a step of their own
export function setDrawnStepSizes(map, custom = {}) { drawnStepSizes = map || {}; drawnStepCustom = custom || {}; }
export function getStoredStepSize(field) {
    try {
        const n = parseFloat(localStorage.getItem(STEPSIZE_KEY(field)));
        return Number.isFinite(n) ? n : null;
    } catch (e) { return null; }
}
export function storeStepSize(field, size) {
    try { localStorage.setItem(STEPSIZE_KEY(field), String(size)); } catch (e) { /* non-fatal */ }
}
export function activeStepSize(field) {
    const sizes = drawnStepSizes[field];
    if (!sizes) return 1;
    return resolveStepSize(sizes, getStoredStepSize(field), drawnStepCustom[field] === true);
}

// A plugin `step` resolving true once the stored write has settled.
export async function applyPluginStepAsync(field, by) {
    const parse = field === 'grinderSetting' ? Number : parseFloat;
    const current = parse(document.getElementById(STEP_VALUE_IDS[field])?.textContent);
    if (isNaN(current) || !Number.isFinite(by)) return false;
    return applyPluginSetAsync(field, current + by);
}

export function updateGrindValue(newValue) {
    const workflowUpdate = {
        context: {
            grinderSetting: parseFloat(newValue).toFixed(2)
        }
    };
    // Override saved only once Decaid accepted the value: a refused write must
    // not become the profile's remembered grind.
    const done = updateWorkflow(workflowUpdate, 'tiles.grind').then(() => {
        logger.debug('Grind value updated successfully:', newValue);
        window.app?.saveGrindToActiveProfile?.(parseFloat(newValue).toFixed(2));
    }).catch(error => {
        tileWriteFailed('grind value', error);
    });
    return done;
}

export function updateFlushValue(newValue) {
    // Conform to expected rinseData schema:
    // {
    //   rinseData: {
    //     targetTemperature: number,
    //     duration: number,
    //     flow: number
    //   }
    // }
    const duration = parseFloat(newValue);

    const workflowUpdate = {
        rinseData: {
            // For now, use sensible defaults for targetTemperature and flow.
            // These can be wired to UI controls later if needed.
            duration: isNaN(duration) ? 0 : duration,
        }
    };

    updateWorkflow(workflowUpdate, 'tiles.flush').then(() => {
        logger.debug('Rinse value updated successfully:', workflowUpdate.rinseData);
        persistSharedValue(FLUSH_DURATION_LAST_VALUE_KEY, workflowUpdate.rinseData.duration);
    }).catch(error => {
        logger.error('Failed to update rinse value:', error);
    });
}

export function updateDrinkRatio() {
    const doseInEl = document.getElementById('dose-in-value');
    const drinkOutEl = document.getElementById('drink-out-value');
    const ratioEl = document.getElementById('drink-ratio-value');

    if (doseInEl && drinkOutEl && ratioEl) {
        const doseIn = parseFloat(doseInEl.textContent);
        const drinkOut = parseFloat(drinkOutEl.textContent);

        if (!isNaN(doseIn) && !isNaN(drinkOut) && doseIn > 0) {
            const ratio = drinkOut / doseIn;
            ratioEl.textContent = `(1:${formatRatio(ratio)})`;
        } else {
            ratioEl.textContent = '(1:--)';
        }
    }
}

function makeEditable(element, onCommit) {
    // Skip on mobile/tablet - numpad modal handles input
    if (shouldUseNumpad()) return;
    
    element.addEventListener('click', () => {
        if (['steam-duration-value', 'steam-flow-value'].includes(element.id) && isAutoSteamMode()) return;
        if (element.parentNode.querySelector('input')) return;

        let isProcessed = false;
        const currentValue = parseFloat(element.textContent);
        const input = document.createElement('input');
        input.type = 'number';
        input.value = currentValue;
        // Increased text size and made the input area bigger
        input.className = 'text-[19px] font-bold text-center w-18 bg-transparent absolute border-2 border-[var(--mimoja-blue-v2)] rounded-lg';
        input.name = element.id; // Recommended for accessibility and autofill
        input.setAttribute('aria-label', element.getAttribute('data-i18n-key') || element.id);

        // Position the input field exactly where the original element is.
        // Use getBoundingClientRect so CSS transforms (translate-x/y on the span,
        // scale on the #scaled-content container) are accounted for.
        const elementRect = element.getBoundingClientRect();
        const parentRect = element.parentNode.getBoundingClientRect();

        // Derive the container scale so we can convert viewport px → design-space px.
        const scaledContent = document.getElementById('scaled-content');
        // scaling.js scales x and y independently, so read both factors.
        const contentRect = scaledContent ? scaledContent.getBoundingClientRect() : null;
        const scale = (scaledContent && scaledContent.offsetWidth > 0)
            ? contentRect.width / scaledContent.offsetWidth
            : 1;
        const scaleY = (scaledContent && scaledContent.offsetHeight > 0)
            ? contentRect.height / scaledContent.offsetHeight
            : scale;

        const relLeft = (elementRect.left - parentRect.left) / scale;
        const relTop  = (elementRect.top  - parentRect.top)  / scaleY;

        input.style.position = 'absolute';
        input.style.left   = (relLeft - 5) + 'px';
        input.style.top    = (relTop  - 5) + 'px';
        input.style.width  = (elementRect.width  / scale + 20) + 'px';
        input.style.height = (elementRect.height / scaleY + 20) + 'px';
        input.style.display = 'flex';
        input.style.alignItems = 'center';
        input.style.justifyContent = 'center';
        input.style.textAlign = 'center';
        input.style.zIndex = '10'; // Ensure input appears above other elements
       // Remove default outline

        // Hide the original element but keep its space reserved
        element.style.visibility = 'hidden';

        // Insert the input into the same parent container
        element.parentNode.appendChild(input);
        input.focus();
        input.select();

        const processChange = (shouldCommit) => {
            if (isProcessed) return;
            isProcessed = true;

            if (shouldCommit && input.value !== String(currentValue)) {
                const newValue = parseFloat(input.value);
                if (!isNaN(newValue) && newValue >= 0) {
                    onCommit(newValue);
                }
            }

            // Restore the original element
            element.style.visibility = '';

            input.remove();
        };

        input.addEventListener('blur', () => processChange(true));
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') processChange(true);
            if (e.key === 'Escape') processChange(false);
        });
    });
}

// A two-value tile (Steam, Hot Water) shows the half the +/- buttons and the
// presets edit big and on TOP, the other half small underneath, so the number
// and the mode label never read in opposite orders.
//
// Both sizes and both weights are set here rather than left to the markup: the
// two spans used to carry their own size/weight classes, which stayed on while
// these were toggled, and equal-specificity ties went to stylesheet order --
// the pair ended up with four different looks instead of two.
//
// The stack reverses rather than the nodes moving, so the DOM order (and every
// id the numpad, zoom dial-in and plugin tiles look up) stays put.
const TILE_VALUE_BIG = ['text-[26px]', 'font-bold'];
const TILE_VALUE_SMALL = ['text-[20px]', 'font-semibold'];
function showActiveValue(activeEl, otherEl) {
    activeEl.classList.remove(...TILE_VALUE_SMALL);
    activeEl.classList.add(...TILE_VALUE_BIG, 'text-[var(--text-primary)]');
    otherEl.classList.remove(...TILE_VALUE_BIG);
    otherEl.classList.add(...TILE_VALUE_SMALL);
    activeEl.style.pointerEvents = '';
    otherEl.style.pointerEvents = 'none';
    const stack = activeEl.parentElement;
    if (stack) stack.style.flexDirection = activeEl === stack.firstElementChild ? 'column' : 'column-reverse';
}

let hotWaterByWeight = false;
let hotWaterTared = false;

export function hotWaterAmountUnit() {
    return hotWaterByWeight ? 'g' : 'ml';
}

export function setHotWaterByWeight(byWeight) {
    if (byWeight === hotWaterByWeight) return;
    hotWaterByWeight = byWeight;
    updateHotWaterDisplay({});
    updateHotWaterPresetDisplay();
    if (lastMachineStatusData) updateMachineStatus(lastMachineStatusData);
}

function hotWaterProgressText(targetText) {
    if (!hotWaterByWeight) return targetText;
    const { weight } = getScaleReading();
    if (!currentHotWaterVolume || (weight !== null && weight <= 3)) hotWaterTared = true;
    return `${(hotWaterTared ? Math.max(0, weight ?? 0) : 0).toFixed(1)}g`;
}

export function updateHotWaterDisplay(data) {
    const volEl = document.getElementById('hot-water-vol-value');
    const tempEl = document.getElementById('hot-water-temp-value');
    const modeTempEl = document.getElementById('hot-water-mode-temp');
    const modeVolEl = document.getElementById('hot-water-mode-vol');
    if (!volEl || !tempEl || !modeTempEl || !modeVolEl) return;
    if (data.targetHotWaterVolume !== undefined) {
        currentHotWaterVolume = Math.min(255, data.targetHotWaterVolume);
    }
    if (data.targetHotWaterTemp !== undefined) {
        currentHotWaterTemp = data.targetHotWaterTemp;
    }

    const amountKey = hotWaterByWeight ? 'Weight' : 'Vol';
    modeVolEl.setAttribute('data-i18n-key', amountKey);
    modeVolEl.textContent = getTranslation(amountKey);
    volEl.textContent = `${currentHotWaterVolume}${hotWaterAmountUnit()}`;
    tempEl.textContent = formatTemp(currentHotWaterTemp, 0);

    const hwTarget = hotWaterMode === 'volume'
        ? `${currentHotWaterVolume}${hotWaterAmountUnit()}`
        : formatTemp(currentHotWaterTemp, 0);
    syncPresetHighlight(document.getElementById('hotwater-presets'), t => t === hwTarget);

    const volActive = hotWaterMode === 'volume';
    showActiveValue(volActive ? volEl : tempEl, volActive ? tempEl : volEl);
    modeVolEl.className = volActive ? 'text-[var(--mimoja-blue-v2)]' : 'text-[var(--low-contrast-white)]';
    modeTempEl.className = volActive ? 'text-[var(--low-contrast-white)]' : 'text-[var(--mimoja-blue-v2)]';
}

function scheduleHotWaterApi() {
    markTileInteraction();
    clearTimeout(hotWaterApiDebounce);
    hotWaterApiDebounce = setTimeout(() => {
        if (hotWaterMode === 'volume') {
            setTargetHotWaterVolume(currentHotWaterVolume).catch(e => tileWriteFailed('hot water volume', e));
        } else {
            setTargetHotWaterTemp(currentHotWaterTemp).catch(e => tileWriteFailed('hot water temperature', e));
        }
    }, API_DEBOUNCE_MS);
}

function incrementHotWater() {
    const hotWaterPlusBtn = document.getElementById('hot-water-vol-plus');
    if (hotWaterPlusBtn) { flashPlusMinusButton(hotWaterPlusBtn); }
    if (hotWaterMode === 'volume') {
        if (currentHotWaterVolume < 255) {
            currentHotWaterVolume += 5;
            if (currentHotWaterVolume > 255) currentHotWaterVolume = 255;
        }
    } else {
        if (currentHotWaterTemp < 100) {
            currentHotWaterTemp = Math.min(100, currentHotWaterTemp + displayStepToCelsius(1));
        }
    }
    updateHotWaterDisplay({ targetHotWaterVolume: currentHotWaterVolume, targetHotWaterTemp: currentHotWaterTemp });
    scheduleHotWaterApi();
}

function decrementHotWater() {
    const hotWaterMinusBtn = document.getElementById('hot-water-vol-minus');
    if (hotWaterMinusBtn) { flashPlusMinusButton(hotWaterMinusBtn); }
    if (hotWaterMode === 'volume') {
        if (currentHotWaterVolume > 0) {
            currentHotWaterVolume -= 5;
            if (currentHotWaterVolume < 0) currentHotWaterVolume = 0;
        }
    } else {
        if (currentHotWaterTemp > 0) {
            currentHotWaterTemp = Math.max(0, currentHotWaterTemp - displayStepToCelsius(1));
        }
    }
    updateHotWaterDisplay({ targetHotWaterVolume: currentHotWaterVolume, targetHotWaterTemp: currentHotWaterTemp });
    scheduleHotWaterApi();
}

function updateHotWaterPresetDisplay() {
    const presetContainer = document.getElementById('hotwater-presets');
    if (!presetContainer) return;

    const presets = hotWaterMode === 'temperature' ? hotWaterTempPresets : hotWaterVolPresets;

    Array.from(presetContainer.children).forEach((button, index) => {
        if (presets[index] !== undefined) {
            button.textContent = hotWaterMode === 'temperature'
                ? formatTemp(presets[index], 0)
                : `${presets[index]}${hotWaterAmountUnit()}`;
        }
    });
}

function toggleHotWaterMode() {
    hotWaterMode = hotWaterMode === 'volume' ? 'temperature' : 'volume';
    logger.info(`Hot water mode switched to: ${hotWaterMode}`);
    updateHotWaterDisplay({ targetHotWaterVolume: currentHotWaterVolume, targetHotWaterTemp: currentHotWaterTemp });
    updateHotWaterPresetDisplay();
}

// Set the hot-water tile's displayed unit (volume vs temperature) directly,
// rather than cycling like toggleHotWaterMode. Used after applying a DYE2
// recipe so the tile's bold sub-value matches the unit the recipe actually
// wrote, instead of whatever unit happened to be showing before. Purely a
// display/interaction mode -- no hardware call either way.
export function setHotWaterTileMode(mode) {
    if (mode !== 'volume' && mode !== 'temperature') return;
    if (hotWaterMode === mode) return;
    hotWaterMode = mode;
    logger.info(`Hot water tile mode set to: ${hotWaterMode}`);
    updateHotWaterDisplay({ targetHotWaterVolume: currentHotWaterVolume, targetHotWaterTemp: currentHotWaterTemp });
    updateHotWaterPresetDisplay();
}

// `min` and the trailing `max` may each be a function as well as a number, like `step`: the
// Grind tile's bounds come from whichever grinder the workflow names, and that changes under
// the page. `max` is last so the eight other call sites keep their positions; a null or
// absent max means no ceiling, which is how every tile behaved before.
function setupValueAdjuster(minusBtnId, plusBtnId, valueElId, step, min, formatter, onUpdate, afterUpdate, max, parse = parseFloat) {
    const minusBtn = document.getElementById(minusBtnId);
    const plusBtn = document.getElementById(plusBtnId);

    if (!minusBtn || !plusBtn || !document.getElementById(valueElId)) return;

    const getStep = () => typeof step === 'function' ? step() : step;
    const getMin = () => { const v = typeof min === 'function' ? min() : min; return Number.isFinite(v) ? v : 0; };
    const getMax = () => { const v = typeof max === 'function' ? max() : max; return Number.isFinite(v) ? v : null; };
    const format = (v) => typeof formatter === 'function' ? formatter(v) : v;

    let debounceTimer = null;
    const scheduleUpdate = (value) => {
        clearTimeout(debounceTimer);
        markTileInteraction();
        debounceTimer = setTimeout(() => onUpdate(value), API_DEBOUNCE_MS);
    };

    minusBtn.addEventListener('click', (e) => {
        flashPlusMinusButton(e.currentTarget);
        const valueEl = document.getElementById(valueElId);
        if (!valueEl) return;
        let currentValue = parse(valueEl.textContent);
        const lo = getMin();
        if (currentValue > lo) {
            currentValue = stepValue(currentValue, getStep(), -1, lo);
            valueEl.textContent = format(currentValue);
            scheduleUpdate(currentValue);
            if (afterUpdate) afterUpdate(format(currentValue));
        }
    });

    plusBtn.addEventListener('click', (e) => {
        flashPlusMinusButton(e.currentTarget);
        const valueEl = document.getElementById(valueElId);
        if (!valueEl) return;
        let currentValue = parse(valueEl.textContent);
        if (!Number.isFinite(currentValue)) return;
        currentValue = stepValue(currentValue, getStep(), 1);
        const hi = getMax();
        if (hi != null && currentValue > hi) currentValue = hi;
        valueEl.textContent = format(currentValue);
        scheduleUpdate(currentValue);
        if (afterUpdate) afterUpdate(format(currentValue));
    });
}

export const LONG_PRESS_MS = 500;
// Longer than LONG_PRESS_MS on purpose: an accidental app exit is more disruptive than an accidental preset edit.
export const SLEEP_EXIT_HOLD_MS = 800;

function makeNumpadMockInput(initialValue) {
    return {
        value: String(initialValue ?? ''),
        setAttribute: () => {},
        getAttribute: () => null,
        dispatchEvent: () => {},
    };
}

export function setupPressAndHold(element, clickCallback, longPressCallback, options = {}) {
    if (element.dataset.pressHoldInit) return;
    element.dataset.pressHoldInit = '1';

    const duration = options.duration ?? LONG_PRESS_MS;
    const movementThreshold = options.movementThreshold ?? 10;
    element.style.touchAction = options.touchAction ?? 'manipulation';
    // Tapping a control the zoomed canvas has clipped (the Hot Water presets are
    // the bottom-most row, so they clip first) used to focus it, and the UA then
    // scrolled #scaling-container to reveal it -- shifting the WHOLE scaled page
    // (scaling.js only resets that scroll on the non-zoomed branch). Dropping
    // mousedown's default drops focus-on-tap; click still fires and keyboard
    // focus is untouched.
    element.addEventListener('mousedown', event => event.preventDefault());

    let timer;
    let pointerId = null;
    let pointerType = '';
    let startX = 0;
    let startY = 0;
    let suppressClick = false;
    let suppressClickReset;

    const setActiveRing = (on) => {
        if (on) element.classList.add('long-press-active');
        else element.classList.remove('long-press-active');
    };

    const cancelPress = () => {
        clearTimeout(timer);
        pointerId = null;
        setActiveRing(false);
    };

    const startPress = (event) => {
        if (event.isPrimary === false || (event.pointerType === 'mouse' && event.button !== 0)) return;
        clearTimeout(timer);
        pointerId = event.pointerId;
        pointerType = event.pointerType;
        startX = event.clientX;
        startY = event.clientY;
        suppressClick = false;
        clearTimeout(suppressClickReset);
        setActiveRing(true);
        timer = setTimeout(() => {
            suppressClick = true;
            suppressClickReset = setTimeout(() => { suppressClick = false; }, 1000);
            setActiveRing(false);
            if (pointerType === 'touch' && typeof navigator.vibrate === 'function') {
                try { navigator.vibrate(10); } catch {}
            }
            longPressCallback(element);
        }, duration);
    };

    const movePress = (event) => {
        if (event.pointerId !== pointerId) return;
        if (Math.hypot(event.clientX - startX, event.clientY - startY) > movementThreshold) cancelPress();
    };

    const endPress = (event) => {
        if (event.pointerId === pointerId) cancelPress();
    };

    element.addEventListener('contextmenu', event => {
        event.preventDefault();
        // A right-click, or a WebView raising its own menu at ~500 ms, lands here
        // with no hold at all. Fine for a preset edit; not for closing the app, so
        // that caller opts out and the timer stays the only way in. The press is
        // left running on purpose, so a genuine hold still fires at `duration`.
        if (options.contextMenuHolds === false) return;
        cancelPress();
        longPressCallback(element);
    });

    element.addEventListener('pointerdown', startPress);
    element.addEventListener('pointermove', movePress);
    element.addEventListener('pointerup', endPress);
    element.addEventListener('pointercancel', endPress);
    element.addEventListener('pointerleave', endPress);

    // The event lets a caller that owns a whole card tell a tap on a sub-region
    // from a tap on one of its buttons, without a second press tracker.
    element.addEventListener('click', (event) => {
        if (!suppressClick) return clickCallback(event);
        suppressClick = false;
        clearTimeout(suppressClickReset);
        event.preventDefault();
        event.stopImmediatePropagation();
    });
}

export function flashElement(element) {
    if (element) {
        element.classList.add('flash');
        setTimeout(() => {
            element.classList.remove('flash');
        }, 300); // 300ms flash duration
    }
}

// ── Milk-probe gating for the steam tile (Bengle) ───────────────────────────
// app.js feeds live probe presence here (same debounced tracker the settings
// steam page consumes). The tile's mode pair follows availability — Milk|Flow
// with the probe, Time|Flow without — and a probe loss un-arms an active milk
// stop and lands the tile on the user's recorded fallback stop mode, exactly
// like the settings page. The shared skin-local keys keep both views agreeing.

// Last non-temperature stop mode the user chose ('time') — recorded by
// the settings page; what both views fall back to when the probe disappears.
function readSteamStopFallback() {
    try { return localStorage.getItem('streamline.steamStopModeFallback'); } catch (e) { return null; }
}

// Land the resolved stop mode on the fallback so the settings page (which
// derives its mode from stopAtTemperature + this key) agrees with the tile.
// A stop displaced by probe LOSS is restored by the tile itself on probe
// return (setMilkProbePresent), which re-records 'temperature' then too.
function recordSteamStopMode(mode) {
    try { localStorage.setItem('streamline.steamStopMode', mode); } catch (e) { /* non-fatal */ }
}

// A stop mode the user picks BY HAND overrides any pending probe-loss restore.
// The tile's toggle clears the marker inline (toggleSteamMode); the settings
// page's stop-mode buttons (setSteamStopMode) call this — otherwise a Time
// stop chosen explicitly in Settings while the probe is away would be
// overridden by the auto-re-arm when the probe returns.
export function clearMilkStopProbeRestore() {
    milkStopLostToProbe = false;
}

// Show the tile's mode pair: "Milk | Flow" while the milk stop is offerable,
// else "Time | Flow" (non-Bengle, or Bengle with the probe absent/unplugged).
// Called from updateSteamDisplay, so it runs as often as the tile repaints:
// dedupe before writing, like every other per-frame writer on this page.
let lastMilkPairShown = null;
function updateSteamModeOptions(milkAvailable) {
    if (milkAvailable === lastMilkPairShown) return;
    const timeEl = document.getElementById('steam-mode-time');
    const milkEl = document.getElementById('steam-mode-milk');
    if (!timeEl || !milkEl) return;      // tile not mounted yet; nothing recorded
    timeEl.style.display = milkAvailable ? 'none' : '';
    milkEl.style.display = milkAvailable ? '' : 'none';
    lastMilkPairShown = milkAvailable;
}

export function setMilkProbePresent(present) {
    if (present === milkProbePresent) return;
    // Bengle check BEFORE the write: machine info can land after the first probe
    // reading, and storing the flag first would make this call the only one that
    // ever sees the flip -- every later call returns at the equality check above,
    // leaving the pair stuck on Time|Flow with a probe attached.
    if (!isBengleMachine()) return; // milk stop is Bengle-only; the tile pair is Time|Flow regardless
    milkProbePresent = present;
    if (isAutoSteamMode()) return;
    const fallback = readSteamStopFallback();
    if (!present && (milkStopArmed || steamMode === 'temperature')) {
        // Probe gone → the temperature stop can never trigger: un-arm it on the
        // machine and record the fallback as the stop mode, so the settings
        // page lands there too. Remember the displacement — probe return
        // restores the stop the loss took away (below); a mode the user picks
        // by hand in the meantime clears the marker (toggleSteamMode on the
        // tile, setSteamStopMode in Settings via clearMilkStopProbeRestore).
        milkStopArmed = false;
        milkStopLostToProbe = true;
        setStopAtTemperature(0).catch(e => logger.error(e));
        recordSteamStopMode(fallback === 'off' ? 'off' : 'time');
    }
    if (present && milkStopLostToProbe) {
        // Probe back → restore the Milk stop its loss displaced, exactly as a
        // tap on the tile would: re-arm on the machine, re-select Milk and
        // re-record the mode. Milk is pinned here rather than left to the
        // resolver, which keeps an armed stop in Flow mode now; the shared
        // display update below repaints the VALUE in the same breath — the
        // tile must never sit on Milk while still showing the fallback's
        // seconds.
        milkStopLostToProbe = false;
        milkStopArmed = true;
        steamMode = 'temperature';
        setStopAtTemperature(currentMilkStop).catch(e => logger.error(e));
        recordSteamStopMode('temperature');
    }
    steamMode = resolveSteamTileMode(steamMode, milkPairArmed(), milkStopArmed, fallback);
    updateSteamDisplay({ targetSteamDuration: currentSteamDuration, targetSteamFlow: currentSteamFlow });
    updateSteamPresetDisplay();
}

// 0s is the steam heater off, the same state the settings page's toggle shows.
// Never a bare "0", which reads as a very short steam time.
export function formatSteamDuration(v) {
    return v === 0 ? getTranslation('Off') : `${v}s`;
}

// Inverse of the above, for reading the tile's own text back ("save what the
// tile shows into this preset"). Off is a value the tile can hold, so it has
// to come back as 0 rather than the NaN a bare parseFloat gives.
export function parseSteamDurationLabel(text) {
    const trimmed = (text ?? '').trim();
    if (!trimmed) return NaN;
    if (trimmed === getTranslation('Off') || trimmed === 'Off') return 0;
    return parseFloat(trimmed);
}

export function updateSteamDisplay(data) {
    const durationEl = document.getElementById('steam-duration-value');
    const flowEl = document.getElementById('steam-flow-value');
    const modeTimeEl = document.getElementById('steam-mode-time');
    const modeFlowEl = document.getElementById('steam-mode-flow');
    const modeMilkEl = document.getElementById('steam-mode-milk');

    if (!durationEl || !flowEl || !modeTimeEl || !modeFlowEl) return;

    if (data.targetSteamDuration !== undefined) {
        currentSteamDuration = data.targetSteamDuration;
    }
    if (data.targetSteamFlow !== undefined) {
        currentSteamFlow = data.targetSteamFlow;
    }
    // Milk auto-stop rides workflow.steamSettings.stopAtTemperature (0 = off).
    // A non-zero target means an armed milk stop — but the tile only shows
    // Milk mode while the stop is actually usable (Bengle + probe present);
    // an armed value arriving with no probe stays gated off the display.
    if (data.stopAtTemperature !== undefined) {
        milkStopArmed = data.stopAtTemperature > 0;
        if (milkStopArmed) currentMilkStop = Math.round(data.stopAtTemperature);
        if (steamMode !== 'auto') steamMode = resolveSteamTileMode(
            steamMode, milkPairArmed(), milkStopArmed, readSteamStopFallback());
    }

    // Derived here, not only on a presence flip: the flip handler is skipped in
    // Auto mode and at boot before the machine model is known, and the pair also
    // follows the armed stop, which changes without any flip at all.
    const milkAvailable = milkPairArmed();
    updateSteamModeOptions(milkAvailable);
    document.querySelectorAll('[data-steam-mode]').forEach(label => {
        const selected = label.dataset.steamMode === steamMode || (label.dataset.steamMode === 'time' && steamMode === 'temperature');
        label.style.color = selected ? 'var(--mimoja-blue-v2)' : '';
        if (label.dataset.steamMode === 'time') {
            label.textContent = milkAvailable ? 'M' : 'T';
            label.title = getTranslation(milkAvailable ? 'Milk' : 'Time');
        }
    });
    flowEl.textContent = `${currentSteamFlow.toFixed(1)}`;
    durationEl.style.fontSize = '';
    durationEl.style.fontWeight = '';
    durationEl.style.whiteSpace = '';
    const ACTIVE = 'text-[var(--mimoja-blue-v2)]';
    const INACTIVE = 'text-[var(--low-contrast-white)]';
    if (modeMilkEl) modeMilkEl.className = INACTIVE;

    if (steamMode === 'temperature') {
        durationEl.textContent = formatTemp(currentMilkStop, 0);
        showActiveValue(durationEl, flowEl);
        if (modeMilkEl) modeMilkEl.className = ACTIVE;
        modeTimeEl.className = INACTIVE;
        modeFlowEl.className = INACTIVE;
    } else if (steamMode === 'time' || steamMode === 'auto') {
        const showingTarget = steamMode === 'auto' && autoSteamTargetLabel;
        durationEl.textContent = steamMode === 'auto'
            ? (compactAutoSteamTargetLabel(autoSteamTargetLabel) || formatSteamDuration(currentSteamDuration))
            : formatSteamDuration(currentSteamDuration);
        durationEl.style.fontSize = showingTarget ? '20px' : '';
        durationEl.style.fontWeight = showingTarget ? '400' : '';
        durationEl.style.whiteSpace = showingTarget ? 'nowrap' : '';
        showActiveValue(durationEl, flowEl);
        modeTimeEl.className = ACTIVE;
        modeFlowEl.className = INACTIVE;
    } else { // flow mode
        // The small slot belongs to the OTHER half of the pair, so it follows
        // the label: the milk target while the pair is Milk|Flow and the stop
        // is armed (the toggle keeps it armed in Flow), the steam time
        // otherwise -- including a Bengle whose stop was turned off in
        // Settings, where the seconds are what actually ends the steam.
        durationEl.textContent = milkAvailable
            ? formatTemp(currentMilkStop, 0)
            : formatSteamDuration(currentSteamDuration);
        showActiveValue(flowEl, durationEl);
        modeFlowEl.className = ACTIVE;
        modeTimeEl.className = INACTIVE;
    }

    paintSteamSyncMark(durationEl, flowEl);
}

// ── Unsynced steam values ────────────────────────────────────────────────────
// A steam write can 503 out of Rea's workflow queue 30s after it was sent
// (decaid#634) — long after the tile painted the new number, so the user is
// left reading a value the machine never got. Colour the number that didn't
// land, and replay it from the KV store, which api.setTargetSteam* now writes
// BEFORE the push precisely so the user's intent survives a failed one.
const STEAM_UNSYNCED_CLASS = 'text-[var(--status-red-color)]';
const STEAM_PRIMARY_CLASS = 'text-[var(--text-primary)]';
let steamSync = { ...STEAM_SYNC_SYNCED };
let steamSyncRetryTimer = null;

// Runs last in updateSteamDisplay: the per-mode branches above re-add
// STEAM_PRIMARY_CLASS on every render, and two colour classes on one element
// would be settled by stylesheet order rather than by us.
function paintSteamSyncMark(durationEl, flowEl) {
    [durationEl, flowEl].forEach(el => {
        el.classList.remove(STEAM_UNSYNCED_CLASS);
        el.classList.add(STEAM_PRIMARY_CLASS);
    });
    if (!steamSync.field) return;
    const target = steamSync.field === 'flow' ? flowEl : durationEl;
    target.classList.remove(STEAM_PRIMARY_CLASS);
    target.classList.add(STEAM_UNSYNCED_CLASS);
}

function applySteamSyncEvent(event) {
    const next = foldSteamSyncState(steamSync, event);
    if (next === steamSync) return;
    const changed = next.field !== steamSync.field;
    steamSync = next;
    if (changed) updateSteamDisplay({});
}

/**
 * Wrap a steam push so a failure is visible instead of silent. The tile has
 * already painted the value optimistically by the time this settles — on
 * failure the number goes red and a retry replays it from the store; on
 * success the same field's mark clears.
 * @param {'duration'|'flow'} field  which tile number this push backs
 * @param {Promise} promise  the in-flight api.setTargetSteam* call
 */
export function pushSteamSetting(field, promise) {
    return promise.then(() => {
        applySteamSyncEvent({ type: 'push-ok', field });
    }).catch(e => {
        logger.error(`Steam ${field} did not reach the machine:`, e);
        applySteamSyncEvent({ type: 'push-failed', field });
        showToast(getTranslation('Steam setting did not reach the machine. Retrying...'), 3000, 'error');
        clearTimeout(steamSyncRetryTimer);
        steamSyncRetryTimer = setTimeout(runSteamSyncRetry, steamSyncRetryDelay(steamSync));
    });
}

async function runSteamSyncRetry() {
    if (isAutoSteamMode()) return;
    try {
        await resyncSteamFromStore();
        applySteamSyncEvent({ type: 'retry-ok' });
    } catch (e) {
        logger.warn('Steam resync retry failed:', e);
        applySteamSyncEvent({ type: 'retry-failed' });
        if (shouldRetrySteamSync(steamSync)) {
            steamSyncRetryTimer = setTimeout(runSteamSyncRetry, steamSyncRetryDelay(steamSync));
        } else {
            showToast(getTranslation('Steam setting still not applied — check the machine connection.'), 4000, 'error');
        }
    }
}

function scheduleSteamApi() {
    if (isAutoSteamMode()) return;
    markTileInteraction();
    clearTimeout(steamApiDebounce);
    steamApiDebounce = setTimeout(() => {
        if (steamMode === 'time') {
            pushSteamSetting(steamSyncField(steamMode), setTargetSteamDuration(currentSteamDuration, { rearm: true }));
            // Per-profile save, same call the dose/yield/temp tiles make. Not a
            // 0: that is the heater off, and a profile holding it would switch
            // the heater off every time it was loaded.
            if (currentSteamDuration > 0) window.app?.saveContextToActiveProfile?.({ targetSteamDuration: currentSteamDuration });
        } else if (steamMode === 'temperature') {
            // Milk stop now has a KV record of its own, so it takes the same
            // marked-and-retried path as duration and flow (steamSyncField maps
            // it onto 'duration' -- they share the tile element).
            pushSteamSetting(steamSyncField(steamMode), setStopAtTemperature(currentMilkStop));
        } else {
            pushSteamSetting(steamSyncField(steamMode), setTargetSteamFlow(currentSteamFlow));
            window.app?.saveContextToActiveProfile?.({ targetSteamFlow: currentSteamFlow });
        }
    }, API_DEBOUNCE_MS);
}

function syncSteamPresets() {
    if (steamMode === 'auto') { updateSteamPresetDisplay(); return; }
    if (steamMode === 'temperature') {
        syncPresetHighlight(document.getElementById('steam-milk-presets'), t => t === formatTemp(currentMilkStop, 0));
    } else if (steamMode === 'time') {
        syncPresetHighlight(document.getElementById('steam-presets'), t => t === formatSteamDuration(currentSteamDuration));
    } else {
        highlightSteamFlowPreset(steamFlowHighlightIndex(steamFlowPresets, currentSteamFlow));
    }
}

// The heater on/off transition from the tile's duration stepper. One writer
// (api.setSteamHeaterEnabled) decides what comes back, and the workflow echo
// repaints the tile -- so this never has to invent a duration locally. Pushed
// through pushSteamSetting like every other steam write, so a failure marks the
// tile and gets retried.
function switchSteamHeater(on) {
    markTileInteraction();
    pushSteamSetting('duration', setSteamHeaterEnabled(on));
}

function incrementSteam() {
    if (steamMode === 'auto') { adjustAutoSteamSelection(0.1); return; }
    if (isAutoSteamMode()) return;
    const steamPlusBtn = document.getElementById('steam-plus');
    if (steamPlusBtn) { flashPlusMinusButton(steamPlusBtn); }
    if (steamMode === 'time') {
        // Off is one end of this stepper: plus from Off re-arms the heater at
        // the remembered duration (api.setSteamHeaterEnabled owns that rule),
        // and the tile repaints from the workflow echo rather than guessing it.
        if (currentSteamDuration === 0) { switchSteamHeater(true); return; }
        if (currentSteamDuration < MAX_STEAM_DURATION_S) currentSteamDuration += 1;
    } else if (steamMode === 'temperature') {
        if (currentMilkStop < 80) currentMilkStop = Math.min(80, currentMilkStop + displayStepToCelsius(1));
    } else {
        if (currentSteamFlow < 2.5) {
            currentSteamFlow += 0.1;
        }
    }
    updateSteamDisplay({ targetSteamDuration: currentSteamDuration, targetSteamFlow: currentSteamFlow });
    scheduleSteamApi();
    syncSteamPresets();
}

function decrementSteam() {
    if (steamMode === 'auto') { adjustAutoSteamSelection(-0.1); return; }
    if (isAutoSteamMode()) return;
    const steamMinusBtn = document.getElementById('steam-minus');
    if (steamMinusBtn) { flashPlusMinusButton(steamMinusBtn); }
    if (steamMode === 'time') {
        // Stepping below the shortest duration switches the heater off, so the
        // tile and the settings page mean the same thing by "Off".
        if (currentSteamDuration <= MIN_STEAM_DURATION_S) { switchSteamHeater(false); return; }
        currentSteamDuration -= 1;
    } else if (steamMode === 'temperature') {
        if (currentMilkStop > 30) currentMilkStop = Math.max(30, currentMilkStop - displayStepToCelsius(1));
    } else {
        // Steps down to 0. Rounding each step keeps repeated 0.1 subtractions off
        // float drift, which at a 0 floor lands on -0.0 (displayed "-0.0") rather
        // than 0.0.
        if (currentSteamFlow > 0) {
            currentSteamFlow = Math.max(0, Math.round((currentSteamFlow - 0.1) * 10) / 10);
        }
    }
    updateSteamDisplay({ targetSteamDuration: currentSteamDuration, targetSteamFlow: currentSteamFlow });
    scheduleSteamApi();
    syncSteamPresets();
}

async function adjustAutoSteamSelection(delta) {
    if (calibratedSteamApplying || !calibratedSteamState.adjustableSelection || currentMachineState !== 'idle') return;
    try {
        const state = await calibratedSteam.adjustSelection(delta);
        showAutoSteamTargetBriefly(state?.targetLabel);
    }
    catch (error) { await fallbackToManual(error); }
}

function updateSteamPresetDisplay() {
    announceAutoSteamChange();
    const timePresetContainer = document.getElementById('steam-presets');
    const flowPresetContainer = document.getElementById('steam-flow-presets');
    const milkPresetContainer = document.getElementById('steam-milk-presets');
    const autoPresetContainer = document.getElementById('steam-auto-presets');
    autoPresetContainer?.classList.toggle('hidden', steamMode !== 'auto');
    document.querySelectorAll('[data-auto-pitcher]').forEach(button => {
        const selected = button.dataset.autoPitcher === calibratedSteamPitcher;
        const selectedTarget = selected && calibratedSteamState.adjustmentKind === 'calibration'
            ? calibratedSteamState.targetLabel : null;
        button.classList.toggle('preset-active', selected);
        button.setAttribute('aria-pressed', String(selected));
        button.style.display = calibratedSteamPitchers.includes(button.dataset.autoPitcher) ? '' : 'none';
        button.textContent = autoSteamPitcherLabel(button.dataset.autoPitcher, calibratedSteamPitcher, selectedTarget);
        button.style.fontSize = '';
        button.style.minWidth = selectedTarget ? '92px' : '72px';
        button.style.whiteSpace = 'nowrap';
        button.disabled = autoSteamPitcherDisabled(currentMachineState, {
            busy: calibratedSteamApplying,
            configurationReady: calibratedSteamConfigured,
        });
    });
    const setup = document.getElementById('steam-auto-setup');
    if (setup) setup.style.display = calibratedSteamPitchers.length ? 'none' : '';
    const adjustment = steamAdjustmentControls(steamMode, calibratedSteamState, currentMachineState);
    for (const id of ['steam-minus', 'steam-plus']) {
        const button = document.getElementById(id);
        if (button) {
            button.style.display = '';
            const icon = button.querySelector('svg');
            if (icon) icon.style.visibility = adjustment.visible ? '' : 'hidden';
            button.disabled = id === 'steam-minus' ? adjustment.minusDisabled : adjustment.plusDisabled;
            const calibration = steamMode === 'auto' && calibratedSteamState.adjustmentKind === 'calibration';
            const label = id === 'steam-minus'
                ? (calibration ? 'Previous Auto steam calibration' : (steamMode === 'auto' ? 'Decrease Auto steam flow' : 'Decrease steam setting'))
                : (calibration ? 'Next Auto steam calibration' : (steamMode === 'auto' ? 'Increase Auto steam flow' : 'Increase steam setting'));
            button.setAttribute('aria-label', getTranslation(label));
        }
    }
    if (!timePresetContainer || !flowPresetContainer) return;
    if (steamMode === 'auto') {
        timePresetContainer.classList.add('hidden');
        flowPresetContainer.classList.add('hidden');
        milkPresetContainer?.classList.add('hidden');
        return;
    }

    if (steamMode === 'temperature') {
        // Milk stop-target presets — same presentation as the Time presets.
        // Only reachable with milk available (Bengle + probe present): the
        // tile-mode resolver never lands on 'temperature' otherwise.
        timePresetContainer.classList.add('hidden');
        flowPresetContainer.classList.add('hidden');
        if (!milkPresetContainer) return;
        milkPresetContainer.classList.remove('hidden');
        Array.from(milkPresetContainer.children).forEach((button, index) => {
            if (milkStopPresets[index] !== undefined) {
                button.textContent = formatTemp(milkStopPresets[index], 0);
            }
        });
        syncPresetHighlight(milkPresetContainer, t => t === formatTemp(currentMilkStop, 0));
        return;
    }

    milkPresetContainer?.classList.add('hidden');
    if (steamMode === 'flow') {
        timePresetContainer.classList.add('hidden');
        flowPresetContainer.classList.remove('hidden');
        const presets = steamFlowPresets;
        Array.from(flowPresetContainer.children).forEach((button, index) => {
            if (presets[index] !== undefined) {
                button.textContent = `${presets[index].toFixed(1)}`;
            }
        });
        // Highlight derives from the current flow VALUE (steam-mode.js, pure,
        // node-tested); a hand-dialed non-preset flow honestly shows none.
        highlightSteamFlowPreset(steamFlowHighlightIndex(presets, currentSteamFlow));
    } else { // time mode
        timePresetContainer.classList.remove('hidden');
        flowPresetContainer.classList.add('hidden');
        const presets = steamTimePresets;
        Array.from(timePresetContainer.children).forEach((button, index) => {
            if (presets[index] !== undefined) {
                button.textContent = formatSteamDuration(presets[index]);
            }
        });
        const timeTarget = formatSteamDuration(currentSteamDuration);
        syncPresetHighlight(timePresetContainer, t => t === timeTarget);
    }
}

// Preset edits are user intent, not machine state, and they used to live in
// IndexedDB — which belongs to the WebView's origin and is wiped by every
// Decaid app update, so a hand-dialed 14:28 had to be re-entered each time.
// localStorage is the store settingsSync mirrors into Decaid's KV box (see
// SYNCED_KEYS), so writing here is what makes a preset survive an update.
function savePresetSetting(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
        logger.warn(`Failed to persist ${key}:`, e);
    }
}

// Reads the durable copy, falling back once to the pre-mirror IndexedDB home so
// an install that still has its edits there keeps them (and promotes them).
async function readPresetSetting(key) {
    try {
        const raw = localStorage.getItem(key);
        if (raw !== null) return JSON.parse(raw);
    } catch (e) {
        logger.warn(`Failed to read ${key}:`, e);
    }
    try {
        await openDB();
        const legacy = await getSetting(key);
        if (legacy !== undefined) savePresetSetting(key, legacy);
        return legacy;
    } catch (e) {
        logger.warn(`Failed to migrate ${key}:`, e);
        return undefined;
    }
}

function persistSteamFlowPresets() {
    savePresetSetting(STEAM_FLOW_PRESETS_KEY, [...steamFlowPresets]);
}

function persistSteamFlowSelectedIndex(index) {
    savePresetSetting(STEAM_FLOW_PRESET_INDEX_KEY, index);
}

function persistSteamTimePresets() {
    savePresetSetting(STEAM_TIME_PRESETS_KEY, [...steamTimePresets]);
}

function persistMilkStopPresets() {
    savePresetSetting(MILK_STOP_PRESETS_KEY, [...milkStopPresets]);
}

// A hydrate that lands AFTER the page painted (Decaid answered on the retry
// ladder, not at boot) has written the restored presets to localStorage, but
// the buttons already rendered from what was there before. Re-run the loaders
// for exactly the keys that changed — they read localStorage, so this is the
// same path as boot, not a second source of truth.
function initPresetRestoreListener() {
    if (initPresetRestoreListener.attached) return;
    initPresetRestoreListener.attached = true;
    const byKey = {
        [DRINK_OUT_PRESETS_KEY]: () => withEl('drink-out-presets', loadDrinkOutPresets),
        [TEMP_PRESETS_KEY]: loadTempPresets,
        [FLUSH_PRESETS_KEY]: () => withEl('flush-presets', loadFlushPresets),
        [HOT_WATER_TEMP_PRESETS_KEY]: loadHotWaterPresets,
        [HOT_WATER_VOL_PRESETS_KEY]: loadHotWaterPresets,
        [STEAM_TIME_PRESETS_KEY]: loadSteamTimePresets,
        [MILK_STOP_PRESETS_KEY]: loadMilkStopPresets,
        // Steam flow is model-gated, so it re-runs the whole resolve with the
        // model app.js last reported rather than reading the array directly.
        [STEAM_FLOW_PRESETS_KEY]: () => setSteamFlowPresetsFromMachineModel(lastSteamFlowModel),
    };
    window.addEventListener(SETTINGS_RESTORED_EVENT, (event) => {
        const keys = Object.keys(event.detail || {}).filter(key => byKey[key]);
        // One run per loader: the two hot-water keys share one.
        new Set(keys.map(key => byKey[key])).forEach(load => {
            Promise.resolve().then(load).catch(e => logger.warn('Preset restore repaint failed:', e));
        });
    });
}

function withEl(id, load) {
    const el = document.getElementById(id);
    return el ? load(el) : undefined;
}

// Milk-stop presets were never persisted at all — edits died on the next
// reload, not just on an app update.
async function loadMilkStopPresets() {
    const stored = await readPresetSetting(MILK_STOP_PRESETS_KEY);
    if (Array.isArray(stored) && stored.length === milkStopPresets.length) {
        milkStopPresets = stored.map(Number);
        updateSteamPresetDisplay();
    }
}

// Restore user-edited steam time presets at boot. No machine-model dependency,
// unlike steam flow, so this just loads once — no per-model reset logic needed.
async function loadSteamTimePresets() {
    const stored = await readPresetSetting(STEAM_TIME_PRESETS_KEY);
    if (Array.isArray(stored) && stored.length === 4) {
        steamTimePresets = stored.map(Number);
        updateSteamPresetDisplay();
    }
}

// Flush presets have no backing JS array — the value lives directly on each
// button's textContent — so persist/restore work off the DOM instead.
const FLUSH_PRESETS_KEY = 'flush-presets-user';

function persistFlushPresets(flushPresetsEl) {
    const values = Array.from(flushPresetsEl.children).map(b => parseFloat(b.textContent));
    savePresetSetting(FLUSH_PRESETS_KEY, values);
}

async function loadFlushPresets(flushPresetsEl) {
    const stored = await readPresetSetting(FLUSH_PRESETS_KEY);
    const buttons = Array.from(flushPresetsEl.children);
    if (Array.isArray(stored) && stored.length === buttons.length) {
        buttons.forEach((btn, i) => {
            if (typeof stored[i] === 'number' && !isNaN(stored[i])) btn.textContent = `${stored[i]}s`;
        });
    }
}

// Brew temperature presets — canonical Celsius array (mirrors hotWaterTempPresets),
// seeded from the static index.html markup below before any unit-aware rendering runs.
let brewTempPresets = [75, 80, 85, 92];
const DEFAULT_BREW_TEMP_PRESETS = [75, 80, 85, 92];
const TEMP_PRESETS_KEY = 'brew-temp-presets-user';

function updateTempPresetDisplay() {
    const presetContainer = document.getElementById('temp-presets');
    if (!presetContainer) return;
    Array.from(presetContainer.children).forEach((button, index) => {
        if (brewTempPresets[index] !== undefined) {
            button.textContent = formatTemp(brewTempPresets[index], 0);
        }
    });
}

function persistTempPresets() {
    savePresetSetting(TEMP_PRESETS_KEY, [...brewTempPresets]);
}

async function loadTempPresets() {
    const stored = await readPresetSetting(TEMP_PRESETS_KEY);
    if (Array.isArray(stored) && stored.length === brewTempPresets.length) {
        brewTempPresets = stored.map(Number);
    }
    updateTempPresetDisplay();
}

// Drink-out presets store a "dose:out" pair, not a single number — persist
// the raw label text rather than parsing it.
const DRINK_OUT_PRESETS_KEY = 'drink-out-presets-user';

function persistDrinkOutPresets(drinkOutPresetsEl) {
    const values = Array.from(drinkOutPresetsEl.children).map(b => b.textContent.trim());
    savePresetSetting(DRINK_OUT_PRESETS_KEY, values);
}

async function loadDrinkOutPresets(drinkOutPresetsEl) {
    const stored = await readPresetSetting(DRINK_OUT_PRESETS_KEY);
    const buttons = Array.from(drinkOutPresetsEl.children);
    if (Array.isArray(stored) && stored.length === buttons.length) {
        buttons.forEach((btn, i) => {
            if (typeof stored[i] === 'string' && /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(stored[i])) btn.textContent = stored[i];
        });
    }
}

const HOT_WATER_TEMP_PRESETS_KEY = 'hot-water-temp-presets-user';
const HOT_WATER_VOL_PRESETS_KEY = 'hot-water-vol-presets-user';

function persistHotWaterPresets() {
    savePresetSetting(HOT_WATER_TEMP_PRESETS_KEY, [...hotWaterTempPresets]);
    savePresetSetting(HOT_WATER_VOL_PRESETS_KEY, [...hotWaterVolPresets]);
}

async function loadHotWaterPresets() {
    const storedTemp = await readPresetSetting(HOT_WATER_TEMP_PRESETS_KEY);
    const storedVol = await readPresetSetting(HOT_WATER_VOL_PRESETS_KEY);
    if (Array.isArray(storedTemp) && storedTemp.length === 4) hotWaterTempPresets = storedTemp.map(Number);
    if (Array.isArray(storedVol) && storedVol.length === 4) hotWaterVolPresets = storedVol.map(Number);
    if (storedTemp || storedVol) updateHotWaterPresetDisplay();
}

function syncPresetHighlight(container, matchFn) {
    if (!container) return;
    for (const btn of container.children) {
        const active = matchFn(btn.textContent.trim());
        btn.classList.toggle('preset-active', active);
        btn.classList.remove('text-gray-400', 'text-black');
    }
}

function syncDrinkOutPresets() {
    const dose = parseFloat(document.getElementById('dose-in-value')?.textContent);
    const drink = parseFloat(document.getElementById('drink-out-value')?.textContent);
    if (isNaN(dose) || isNaN(drink)) return;
    syncPresetHighlight(document.getElementById('drink-out-presets'), t => t === `${dose}:${drink}`);
}

// Numpad entry (app.js initMobileValueInputs) bypasses the inline editors that
// resync presets themselves, so it calls this after writing the value.
// What the tile's big/small duration slot currently HOLDS, which is not always
// a steam duration: with the milk stop armed on a Bengle it shows the milk
// target in both halves of the Milk|Flow pair (see updateSteamDisplay). Both
// editors for that slot -- the tablet numpad wired in app.js and the desktop
// inline editor below -- ask at interaction time, so a tap no longer offers
// "STEAM DURATION" over a value in °C.
export function steamSlotField() {
    return resolveSteamSlotField(milkTileAvailable(), milkStopArmed);
}

// Milk-stop writes are clamped to 30-80 °C everywhere (tile +/-, the settings
// page, preset edits): 80 is the API ceiling, rest_v1.yml SteamSettings
// .stopAtTemperature documents range 0..80.
export function clampMilkStop(celsius) {
    return Math.max(30, Math.min(80, Math.round(celsius)));
}

// Numpad presentation for a milk-stop entry. Shared by the preset editor and
// the tile-slot editor so the two can't drift on unit or range.
export function milkStopNumpadConfig() {
    return {
        title: 'MILK STOP',
        unit: getTempUnit() === 'F' ? '°F' : '°c',
        defaultValue: '60',
        min: boundToDisplay(30),
        max: boundToDisplay(80),
    };
}

/** Commit a milk auto-stop target (°C) typed into the tile slot or a numpad. */
export function applyMilkStopTarget(celsius) {
    if (!isFinite(celsius)) return;
    currentMilkStop = clampMilkStop(celsius);
    updateSteamDisplay({ stopAtTemperature: currentMilkStop });
    pushSteamSetting('duration', setStopAtTemperature(currentMilkStop));
    syncSteamPresets();
}

export function syncPresetsAfterManualEntry(type) {
    if (type === 'temperature') {
        const shown = document.getElementById('temp-value')?.textContent.trim();
        syncPresetHighlight(document.getElementById('temp-presets'), t => t === shown);
    } else if (type === 'dose-in' || type === 'drink-out') {
        syncDrinkOutPresets();
    } else if (type === 'steam-duration' || type === 'steam-flow' || type === 'milk-stop') {
        syncSteamPresets();
    }
}

function highlightSteamFlowPreset(index) {
    const container = document.getElementById('steam-flow-presets');
    if (!container) return;
    Array.from(container.children).forEach((btn, i) => {
        btn.classList.toggle('preset-active', i === index);
        btn.classList.remove('text-gray-400', 'text-black');
    });
}

export async function setSteamFlowPresetsFromMachineModel(model) {
    lastSteamFlowModel = model ?? null;
    // On a Bengle WITH the milk probe the main-screen steam-stop is by milk
    // temperature: replace the "Time" toggle label with "Milk". (Duration stays
    // settable in Settings.) Probe presence usually reports a beat after this
    // runs, so the labels/mode are re-resolved on the presence flip too
    // (setMilkProbePresent). The shared gate in machine.js was set from the
    // same machine info at boot, before the first updateSteamDisplay; this
    // uses the model arg directly so the label always matches the presets
    // resolved below.
    const milkAvailable = isBengleModel(model) && milkProbePresent && milkStopArmed;
    updateSteamModeOptions(milkAvailable);
    if (steamMode !== 'auto') steamMode = resolveSteamTileMode(steamMode, milkAvailable, milkStopArmed, readSteamStopFallback());
    try {
        const baseline = resolveSteamFlowPresetsForModel(model);
        DEFAULT_STEAM_FLOW_PRESETS = [...baseline];

        const storedModel = await readPresetSetting(STEAM_FLOW_PRESETS_MODEL_KEY);
        const userPresets = await readPresetSetting(STEAM_FLOW_PRESETS_KEY);
        const storedIndex = await readPresetSetting(STEAM_FLOW_PRESET_INDEX_KEY);

        // If model changed since last save, drop the old user array — its values
        // are tuned for a different group head and would be misleading.
        const sameModel = storedModel && storedModel === String(model || '');
        if (Array.isArray(userPresets) && userPresets.length === 4 && sameModel) {
            steamFlowPresets = userPresets.map(Number);
        } else {
            steamFlowPresets = [...baseline];
            savePresetSetting(STEAM_FLOW_PRESETS_KEY, [...steamFlowPresets]);
        }
        savePresetSetting(STEAM_FLOW_PRESETS_MODEL_KEY, String(model || ''));

        selectedSteamFlowPresetIndex = (Number.isInteger(storedIndex) && storedIndex >= 0 && storedIndex < 4)
            ? storedIndex
            : 1; // second leftmost

        // NO value-push on a routine boot. The persisted workflow flow is
        // the source of truth; restoring the last-tapped preset's VALUE here
        // (and PUTting it to the workflow) is exactly what silently reset a
        // hand-dialed flow on every app load. The tapped index is persisted
        // for preset UX only — it has no write authority over the flow, and
        // the highlight below derives from the flow value instead.
        //
        // The one exception is a genuine machine-model change — one KNOWN
        // model to a DIFFERENT known model: the stored flow was tuned for the
        // old group head, so re-baseline it to the selected preset of the new
        // group. At most once per switch, never on a routine boot, and never
        // from the offline fallback (model == null is "unknown", not a model
        // change — rebasing there would re-open the boot clobber whenever
        // machine info transiently fails).
        const modelChanged = Boolean(storedModel) && Boolean(model) && storedModel !== String(model);
        if (modelChanged) {
            const rebaseValue = steamFlowPresets[selectedSteamFlowPresetIndex];
            if (typeof rebaseValue === 'number' && !isNaN(rebaseValue)) {
                currentSteamFlow = rebaseValue;
                updateSteamDisplay({ targetSteamFlow: rebaseValue });
                try { await setTargetSteamFlow(rebaseValue); }
                catch (e) { logger.warn('Could not push model-change steam-flow re-baseline:', e); }
            }
        }

        // Highlight is derived from the current flow value (a flow matching
        // no preset shows no highlight) — never from the persisted tap index.
        updateSteamPresetDisplay();
        logger.info(`Steam flow presets initialized for model "${model}":`, steamFlowPresets, 'selected index:', selectedSteamFlowPresetIndex, modelChanged ? '(model changed — flow re-baselined)' : '');
    } catch (e) {
        logger.error('Failed to init steam flow presets from machine model:', e);
    }
}

async function toggleSteamMode() {
    if (calibratedSteamApplying) return;
    const milkAvailable = milkTileAvailable();   // ungated: toggling is what ARMS the stop
    const modes = steamModeCycle({
        autoAvailable: calibratedSteamAvailable,
        milkAvailable,
    });
    const currentIndex = modes.indexOf(steamMode);
    const next = modes[(currentIndex + 1 + modes.length) % modes.length];

    try {
        if (next !== 'auto') clearAutoSteamTargetPreview();
        clearTimeout(steamApiDebounce);
        clearTimeout(steamSyncRetryTimer);
        if (next === 'auto') {
            await calibratedSteam.enter();
            steamMode = 'auto';
            milkStopLostToProbe = false;
        } else {
            if (steamMode === 'auto') await calibratedSteam.leave();
            steamMode = next;
            milkStopLostToProbe = false;
            // With milk available the pair is Milk|Flow and the tile shows the
            // milk target in both, so the stop stays armed across the toggle --
            // Flow only changes which number +/- edits. Disarming it there used
            // to drop the steam back onto the fallback stop mode, which is why
            // Flow mode painted the fallback's seconds under a "Milk" label.
            const nextArmed = milkAvailable || next === 'temperature';
            if (nextArmed !== milkStopArmed) {
                milkStopArmed = nextArmed;
                await setStopAtTemperature(nextArmed ? currentMilkStop : 0);
            }
            recordSteamStopMode(milkStopArmed ? 'temperature' : (readSteamStopFallback() === 'off' ? 'off' : 'time'));
        }
    } catch (error) {
        await fallbackToManual(error);
        return;
    }

    logger.info(`Steam mode switched to: ${steamMode}`);
    updateSteamDisplay({ targetSteamDuration: currentSteamDuration, targetSteamFlow: currentSteamFlow });
    updateSteamPresetDisplay();
}

// Set the steam tile's displayed unit (time vs flow) directly, WITHOUT going
// through toggleSteamMode's mode-cycle logic. A DYE2 recipe's steamMode is
// only ever 'time' or 'flow' (recipe-edit.ts's UI offers no other choice), so
// this only ever moves between those two plain manual modes and deliberately
// refuses to touch 'auto' (calibrated steam) or 'temperature' (milk
// auto-stop) -- both drive real hardware/firmware calls (calibratedSteam
// .enter/.leave, setStopAtTemperature) that applying a recipe has no
// business triggering. No-ops unless the tile is already in a plain manual
// mode, so a calibrated or milk-stop session is left alone.
export function setSteamTileModeIfSafe(mode) {
    if (mode !== 'time' && mode !== 'flow') return;
    if (steamMode !== 'time' && steamMode !== 'flow') return;
    if (steamMode === mode) return;
    steamMode = mode;
    logger.info(`Steam tile mode set to: ${steamMode}`);
    updateSteamDisplay({ targetSteamDuration: currentSteamDuration, targetSteamFlow: currentSteamFlow });
    updateSteamPresetDisplay();
}


export function paintTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);

    // Dynamically import the chart module and apply theme if chart element exists
    if (document.getElementById('plotly-chart')) {
        import('./chart.js').then((chartModule) => {
            chartModule.setTheme(theme);
        }).catch(error => {
            console.error('Error importing chart module:', error);
        });
    }
}

// What is on screen right now, whoever chose it -- the user's stored theme, the
// one Decaid asked for, or the boot fallback. index.html sets the attribute
// before first paint, so it is always answerable.
export function activeTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

// Follow Decaid's own light/dark switch while the user has never touched ours.
// Runs after settingsReady, so a 'theme' restored from KV is already in place
// and short-circuits this. One REST read (cached), so index.html paints the
// remembered answer first and this only repaints when Decaid has changed its
// mind since the last boot. See theme-policy.js for the precedence rule.
export async function followDecaidTheme() {
    if (localStorage.getItem('theme')) return;

    let themeMode = null;
    try {
        themeMode = (await getReaSettings())?.themeMode;
    } catch (error) {
        logger.warn('Could not read Decaid theme:', error);
        return;
    }

    const theme = resolveTheme({
        decaidMode: themeMode,
        systemDark: !!window.matchMedia?.('(prefers-color-scheme: dark)').matches,
    });
    if (!theme) return;

    // The paint cache only. Writing 'theme' here would record Decaid's answer as
    // the user's own choice, freezing the skin on it and seeding it into KV.
    localStorage.setItem(DECAID_THEME_KEY, theme);
    if (theme !== activeTheme()) paintTheme(theme);
    const themeToggle = document.getElementById('theme-toggle');
    if (themeToggle) themeToggle.checked = theme === 'dark';
}

export function initThemeToggle() {
    const themeToggle = document.getElementById('theme-toggle');
    if (!themeToggle) return;

    // Paint only: persisting the effective theme would record a stock 'light',
    // or Decaid's answer, as a deliberate choice, and settingsSync would seed it
    // over the durable copy in Decaid's KV. Only the change handler below writes.
    const currentTheme = activeTheme();
    themeToggle.checked = currentTheme === 'dark';
    paintTheme(currentTheme);

    themeToggle.addEventListener('change', function() {
        const theme = this.checked ? 'dark' : 'light';
        paintTheme(theme);
        localStorage.setItem('theme', theme);
    });
}

export function initScaleClick(callback) {
    const weightEl = document.getElementById('data-weight');
    const weighttext = document.getElementById('weight-text');
    if (weightEl||weighttext) {
        weightEl.classList.add('cursor-pointer');
        weightEl.addEventListener('click', callback);
        weighttext.addEventListener('click', callback);
    }
}

export function showScaleInfo() {
    const scaleInfoContainer = document.getElementById('scale-info-container');
    if (scaleInfoContainer) {
        scaleInfoContainer.style.display = 'block';
    }
}

// Latest real machine state (source of truth for the sleep/wake button —
// never parse the displayed status text, it's translated/substate-laden).
let currentMachineState = null;

// Screensaver functionality
let screensaverActive = false;
let screensaverElement = null;
let screensaverButtonSlot = null;
let screensaverDimOverlay = null;
let screensaverImages = [];
let screensaverCurrentIndex = 0;
let screensaverCycleInterval = null;
let screensaverClockEl = null;
let screensaverClockTimeEl = null;
let screensaverClockDateEl = null;
let screensaverClockTimer = null;
let screensaverPanel = null;
let screensaverPanelFrame = null;
let screensaverPanelShown = false;
let screensaverPanelTimer = null;
const SCREENSAVER_PANEL_LOAD_MS = 5000;

// When we last sent a wake ('idle') the machine has not yet confirmed. 0 = none.
//
// A wake is the one place the skin legitimately gets ahead of the machine: the
// user tapped, so we hide the overlay immediately rather than making them stare
// at it for a round-trip. But for the next frame or three the machine still
// honestly reports 'sleeping', and app.js would dutifully raise the overlay again
// — a ~100–300 ms flash straight back into the user's face. This timestamp lets
// app.js recognise those frames as stale-by-our-own-doing and leave the overlay
// down. It is time-bounded (WAKE_CONFIRM_GRACE_MS), so a wake that is lost or
// refused simply expires and the overlay returns: the suppression can never latch
// the screensaver off.
let wakeRequestedAt = 0;
const DEFAULT_SCREENSAVER_CYCLE_SECONDS = 10;
const MIN_SCREENSAVER_CYCLE_SECONDS = 2;
const MAX_SCREENSAVER_CYCLE_SECONDS = 600;
const DEFAULT_SCREENSAVER = 'url("src/ui/saver-1.jpg")';

function getScreensaverCycleMs() {
    const raw = parseInt(localStorage.getItem('screensaverCycleSeconds'), 10);
    const secs = Number.isFinite(raw) ? raw : DEFAULT_SCREENSAVER_CYCLE_SECONDS;
    const clamped = Math.min(MAX_SCREENSAVER_CYCLE_SECONDS, Math.max(MIN_SCREENSAVER_CYCLE_SECONDS, secs));
    return clamped * 1000;
}

// Detect in-app webview (mirrors logic in app.js initialization). In a native
// webview the host OS dims the actual hardware display, so we skip the CSS
// overlay. In a regular browser there's no hardware control — apply a gray
// overlay so the user sees a visible "dim" while the screensaver is up.
function isInWebView() {
    const ua = navigator.userAgent;
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (ua.includes('Mac') && 'ontouchend' in document);
    const isStandalone = window.navigator.standalone === true;
    const isAndroidWebView = /Android/.test(ua) && /wv/.test(ua);
    const isIOSWebView = isIOS && !isStandalone && !/Safari\//.test(ua);
    const isDecentWebView = ua.includes('Decent');
    return isAndroidWebView || isIOSWebView || isDecentWebView;
}

/** The element a plugin's screensaver button is drawn into; null before init. */
export function getScreensaverButtonSlot() {
    return screensaverButtonSlot;
}

// Shown on every saver, image or black: the plugin's button is how a plugin page
// is reached without waking the machine, so it does not depend on the saver mode.
function _syncSaverButtonSlot() {
    if (!screensaverButtonSlot) return;
    screensaverButtonSlot.style.display = 'flex';
}

/** The plugin page drawn on the screensaver (`{ url, label }`), or null for none. */
export function setScreensaverPanel(panel) {
    const next = panel?.url ? { url: panel.url, label: panel.label || '' } : null;
    if (next?.url === screensaverPanel?.url && next?.label === screensaverPanel?.label) return;
    screensaverPanel = next;
    _removeScreensaverPanelFrame();
    _syncScreensaverPanel();
}

function _removeScreensaverPanelFrame() {
    clearTimeout(screensaverPanelTimer);
    screensaverPanelTimer = null;
    const hadFrame = !!screensaverPanelFrame;
    if (screensaverPanelFrame) {
        screensaverPanelFrame.src = 'about:blank';
        screensaverPanelFrame.remove();
        screensaverPanelFrame = null;
    }
    if (screensaverPanelShown) {
        screensaverPanelShown = false;
        _syncScreensaverClock();
    }
    if (hadFrame && screensaverActive && screensaverDimOverlay) {
        screensaverDimOverlay.style.display = isBlackScreenSaver() || isInWebView() ? 'none' : 'block';
    }
}

// The frame exists only while the saver is up, so nothing of the plugin runs while the
// machine is awake. pointer-events:none keeps every tap on the saver's own wake handler.
// A page that has not loaded after SCREENSAVER_PANEL_LOAD_MS is dropped: the saver stays.
function _syncScreensaverPanel() {
    if (!screensaverElement) return;
    if (!screensaverActive || !screensaverPanel) {
        _removeScreensaverPanelFrame();
        return;
    }
    if (screensaverPanelFrame) return;
    const frame = document.createElement('iframe');
    frame.id = 'screensaver-plugin-panel';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    frame.setAttribute('tabindex', '-1');
    if (screensaverPanel.label) frame.title = screensaverPanel.label;
    frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;'
        + 'pointer-events:none;opacity:0;background:transparent;';
    frame.addEventListener('load', () => {
        if (frame !== screensaverPanelFrame) return;
        clearTimeout(screensaverPanelTimer);
        screensaverPanelTimer = null;
        frame.style.opacity = '1';
        screensaverPanelShown = true;
        _syncScreensaverClock();
    }, { once: true });
    screensaverPanelTimer = setTimeout(() => {
        if (frame !== screensaverPanelFrame) return;
        logger.warn('Screensaver panel did not load; showing the plain screensaver');
        _removeScreensaverPanelFrame();
    }, SCREENSAVER_PANEL_LOAD_MS);
    screensaverPanelFrame = frame;
    if (screensaverDimOverlay) screensaverDimOverlay.style.display = 'none';
    screensaverElement.insertBefore(frame, screensaverElement.firstChild);
    frame.src = screensaverPanel.url;
}

export async function initScreensaver() {
    // Idempotent. This used to be called twice — once from initUI() and again
    // straight from app.js's DOMContentLoaded — and each call built ANOTHER
    // <div id="screensaver">, appended it to <body>, and bound another
    // click -> wakeFromScreensaver listener. The module only remembers the last
    // one, so the earlier node was orphaned: a duplicate id, a live listener on an
    // element nothing can ever show, and a second IndexedDB read of the image list.
    //
    // It was harmless only by luck (the orphan stays display:none, so it cannot be
    // clicked). A duplicate id is still a landmine — the first
    // getElementById('screensaver') anyone writes gets the dead one.
    if (screensaverElement) return;

    screensaverElement = document.createElement('div');
    screensaverElement.id = 'screensaver';
    screensaverElement.style.position = 'fixed';
    screensaverElement.style.top = '0';
    screensaverElement.style.left = '0';
    screensaverElement.style.width = '100vw';
    screensaverElement.style.height = '100vh';
    screensaverElement.style.backgroundSize = 'cover';
    screensaverElement.style.backgroundPosition = 'center';
    screensaverElement.style.zIndex = '10000';
    screensaverElement.style.display = 'none';
    screensaverElement.style.justifyContent = 'center';
    screensaverElement.style.alignItems = 'center';

    // Dim overlay child — gray semi-transparent layer used in browser mode.
    screensaverDimOverlay = document.createElement('div');
    screensaverDimOverlay.id = 'screensaver-dim-overlay';
    screensaverDimOverlay.style.position = 'absolute';
    screensaverDimOverlay.style.inset = '0';
    screensaverDimOverlay.style.backgroundColor = 'rgba(40, 40, 40, 0.55)';
    screensaverDimOverlay.style.pointerEvents = 'none';
    screensaverDimOverlay.style.display = 'none';
    screensaverElement.appendChild(screensaverDimOverlay);

    // Date/time block, shown only while the saver is up and the setting is on.
    screensaverClockEl = document.createElement('div');
    screensaverClockEl.id = 'screensaver-clock';
    screensaverClockEl.style.cssText = 'position:absolute;left:0;right:0;bottom:8%;display:none;'
        + 'flex-direction:column;align-items:center;gap:8px;color:#fff;pointer-events:none;'
        + 'text-shadow:0 2px 12px rgba(0,0,0,0.7);font-family:Inter,sans-serif;';
    screensaverClockTimeEl = document.createElement('div');
    screensaverClockTimeEl.style.cssText = 'font-size:120px;font-weight:700;line-height:1;';
    screensaverClockDateEl = document.createElement('div');
    screensaverClockDateEl.style.cssText = 'font-size:36px;font-weight:500;';
    screensaverClockEl.append(screensaverClockTimeEl, screensaverClockDateEl);
    screensaverElement.appendChild(screensaverClockEl);

    // Tapping the overlay is the one place a screensaver interaction may wake the
    // machine. Bind ONCE: a WebView synthesises `click` from a tap, so binding
    // `touchstart` as well (as this did) sent 'idle' twice per tap. The
    // !screensaverActive guard inside wakeFromScreensaver() is the backstop.
    // A plugin's screensaver button is drawn into this slot. Its own handler stops
    // the click; mayTapWakeMachine() is the second guard, so a tap there never wakes.
    screensaverButtonSlot = document.createElement('div');
    screensaverButtonSlot.id = 'screensaver-plugin-slot';
    screensaverButtonSlot.dataset.pluginSaverSlot = '1';
    screensaverButtonSlot.style.cssText = 'position:absolute;left:0;right:0;top:6%;display:none;'
        + 'justify-content:flex-end;padding-right:5%;box-sizing:border-box;pointer-events:none;';
    screensaverElement.appendChild(screensaverButtonSlot);

    screensaverElement.addEventListener('click', event => {
        const onPluginControl = !!event.target?.closest?.('[data-plugin-saver-slot]');
        if (mayTapWakeMachine({ screensaverActive, onPluginControl })) wakeFromScreensaver();
    });

    document.body.appendChild(screensaverElement);
    document.dispatchEvent(new Event('streamline:screensaverready'));

    try {
        await openDB();
        const stored = await getSetting('screensaverImages');
        if (Array.isArray(stored) && stored.length > 0) {
            screensaverImages = stored;
        }
    } catch (e) {
        // fall through to default
    }
    _applyScreensaverImage();
}

function _applyScreensaverImage() {
    if (!screensaverElement) return;
    if (screensaverImages.length > 0) {
        screensaverElement.style.backgroundImage = `url("${screensaverImages[screensaverCurrentIndex]}")`;
    } else {
        screensaverElement.style.backgroundImage = DEFAULT_SCREENSAVER;
    }
}

export function setScreensaverImages(images) {
    screensaverImages = images;
    screensaverCurrentIndex = 0;
    _applyScreensaverImage();
}

// Called by settings UI when user changes cycle seconds — restart the
// interval so the new cadence takes effect immediately if active.
export function setScreensaverCycleSeconds(seconds) {
    const clamped = Math.min(MAX_SCREENSAVER_CYCLE_SECONDS, Math.max(MIN_SCREENSAVER_CYCLE_SECONDS, parseInt(seconds, 10) || DEFAULT_SCREENSAVER_CYCLE_SECONDS));
    localStorage.setItem('screensaverCycleSeconds', String(clamped));
    if (screensaverActive && screensaverCycleInterval) {
        clearInterval(screensaverCycleInterval);
        screensaverCycleInterval = setInterval(() => {
            screensaverCurrentIndex = (screensaverCurrentIndex + 1) % screensaverImages.length;
            _applyScreensaverImage();
        }, getScreensaverCycleMs());
    }
    return clamped;
}

function _updateScreensaverClock() {
    if (!screensaverClockEl) return;
    const now = new Date();
    Object.assign(screensaverClockEl.style, screensaverClockPositionStyle(localStorage.getItem('screensaverClockPosition')));
    screensaverClockTimeEl.textContent = formatScreensaverClockTime(now, localStorage.getItem('screensaverClockFormat'));
    screensaverClockDateEl.textContent = formatScreensaverClockDate(now, localStorage.getItem('screensaverDateFormat'));
}

// Show/hide the clock to match (active && enabled) and run its ticker only then.
// Default on: only an explicit 'false' turns it off.
function _syncScreensaverClock() {
    if (screensaverClockTimer) {
        clearInterval(screensaverClockTimer);
        screensaverClockTimer = null;
    }
    if (!screensaverClockEl) return;
    const show = screensaverActive && !screensaverPanelShown && localStorage.getItem('screensaverShowClock') !== 'false';
    screensaverClockEl.style.display = show ? 'flex' : 'none';
    if (!show) return;
    _updateScreensaverClock();
    screensaverClockTimer = setInterval(_updateScreensaverClock, 5000);
}

// Called by settings UI; applies immediately if the saver is currently up.
export function setScreensaverClockEnabled(enabled) {
    localStorage.setItem('screensaverShowClock', enabled ? 'true' : 'false');
    _syncScreensaverClock();
}

export function setScreensaverClockFormat(format) {
    if (!SCREENSAVER_CLOCK_FORMATS.some(option => option.value === format)) {
        throw new RangeError('Invalid screensaver clock format');
    }
    localStorage.setItem('screensaverClockFormat', format);
    _syncScreensaverClock();
}

export function setScreensaverDateFormat(format) {
    if (!SCREENSAVER_DATE_FORMATS.some(option => option.value === format)) {
        throw new RangeError('Invalid screensaver date format');
    }
    localStorage.setItem('screensaverDateFormat', format);
    _syncScreensaverClock();
}

export function setScreensaverClockPosition(position) {
    if (!SCREENSAVER_CLOCK_POSITIONS.some(option => option.value === position)) {
        throw new RangeError('Invalid screensaver clock position');
    }
    localStorage.setItem('screensaverClockPosition', position);
    _syncScreensaverClock();
}

export function activateScreensaver() {
    if (!screensaverElement) {
        console.error('Screensaver element not initialized');
        return;
    }

    // Black screen saver: a plain black cover, no image and no cycling. It reuses
    // this same element deliberately -- the click -> wakeFromScreensaver listener
    // bound in initScreensaver() is what makes tapping anywhere wake the machine,
    // exactly as it does for the image saver.
    if (isBlackScreenSaver()) {
        screensaverElement.style.backgroundImage = 'none';
        screensaverElement.style.backgroundColor = '#000';
        if (screensaverDimOverlay) screensaverDimOverlay.style.display = 'none';
        screensaverElement.style.display = 'flex';
        screensaverActive = true;
        _syncSaverButtonSlot();
        _syncScreensaverClock();
        _syncScreensaverPanel();
        return;
    }

    screensaverElement.style.backgroundColor = '';
    screensaverCurrentIndex = 0;
    _applyScreensaverImage();
    if (screensaverDimOverlay) {
        screensaverDimOverlay.style.display = isInWebView() ? 'none' : 'block';
    }
    screensaverElement.style.display = 'flex';
    screensaverActive = true;
    _syncSaverButtonSlot();
    _syncScreensaverClock();
    _syncScreensaverPanel();

    if (screensaverImages.length > 1) {
        screensaverCycleInterval = setInterval(() => {
            screensaverCurrentIndex = (screensaverCurrentIndex + 1) % screensaverImages.length;
            _applyScreensaverImage();
        }, getScreensaverCycleMs());
    }
}

/**
 * PURE UI: take the overlay down. Sends NOTHING. Idempotent.
 *
 * This was deactivateScreensaver(), which hid the overlay AND sent
 * setMachineState('idle') — so tearing the overlay down WOKE THE MACHINE. Three
 * of its four callers did not want a wake, and one of them (app.js's snapshot
 * handler, on a branch whose precondition is "the machine is awake") turned a
 * stale frame into the command that cancelled the user's sleep press.
 *
 * A UI teardown must never command the machine. Everything that merely hides the
 * overlay calls this; only wakeFromScreensaver() below may command.
 */
export function hideScreensaver() {
    if (!screensaverActive) return; // idempotent — also kills the click/touchstart double-fire
    if (screensaverCycleInterval) {
        clearInterval(screensaverCycleInterval);
        screensaverCycleInterval = null;
    }
    if (screensaverElement) {
        screensaverElement.style.display = 'none';
    }
    screensaverActive = false;
    _syncScreensaverClock();
    _syncScreensaverPanel();
}

/**
 * The user tapped the screensaver to wake the machine.
 *
 * The ONLY screensaver path allowed to emit a machine command, and it is bound to
 * exactly one thing: a tap on the overlay itself. The hide is a paint; the wake is
 * this explicit, user-initiated command sitting next to it — never inside it.
 */
export function wakeFromScreensaver() {
    if (!screensaverActive) return; // a tap that lands twice only wakes once
    hideScreensaver();
    noteWakeRequested();
    // Until the machine confirms this, its snapshots still say 'sleeping'. If the
    // wake fails, drop the suppression at once rather than making the user wait out
    // the grace period for the overlay they are looking at to come back.
    setMachineState('idle').catch((err) => {
        logger.error('Screensaver tap: failed to wake the machine:', err);
        clearWakeRequest();
    });
}

// Marker left by a long-press Sleep that exits Decaid; consumed on return.
const SLEEP_EXIT_KEY = 'sleepExitPending';
// Settings > Screen Saver > Sleep button. Default ON: absent key means enabled.
const SLEEP_EXIT_ENABLED_KEY = 'sleepExitEnabled';
let sleepExitReturnWired = false;

/** Is the long-press sleep-and-exit gesture switched on? */
function isSleepExitEnabled() {
    try { return localStorage.getItem(SLEEP_EXIT_ENABLED_KEY) !== 'false'; } catch (e) { return true; }
}

/** Does this host offer the exit the gesture needs? Decides whether the setting is shown. */
function canExitApp() {
    // __DECENT_HOST__ is exactly what exitApp() itself checks before doing
    // anything: the skin API script is served to any browser Decaid serves, so
    // the function exists in a desktop tab pointed at the tablet, where it only
    // ever returns false.
    return !!window.__DECENT_HOST__ && typeof window.decentApp?.exitApp === 'function';
}

/** Nothing is pending any more: drop the marker. */
function clearSleepExitPending() {
    try { localStorage.removeItem(SLEEP_EXIT_KEY); } catch (e) { /* private mode */ }
}

/**
 * We came back after a sleep-and-exit: wake the machine unless it is busy, and
 * take the overlay down ourselves. No marker means nothing to do. The marker is
 * cleared first so this can never fire twice.
 */
function handleSleepExitReturn() {
    let pending = null;
    try { pending = localStorage.getItem(SLEEP_EXIT_KEY); } catch (e) { /* private mode */ }
    if (pending === null) return;
    // Drained whatever the setting now says: the gesture may have been switched
    // off (here or on another synced tablet) while this marker was pending.
    clearSleepExitPending();
    if (deriveReturnWake(currentMachineState) !== 'wake') return;
    hideScreensaver();
    noteWakeRequested();
    setMachineState('idle').catch((err) => {
        logger.error('Return from sleep exit: failed to wake the machine:', err);
        clearWakeRequest();
    });
}

// Registered once; a page reloaded by Decaid after its unload IS the return, so
// the call below covers that and the listener covers a page that stayed alive.
function initSleepExitReturn() {
    if (sleepExitReturnWired) return;
    sleepExitReturnWired = true;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') handleSleepExitReturn();
    });
    handleSleepExitReturn();
}

/** We have asked the machine to wake and are waiting for it to confirm. */
export function noteWakeRequested() {
    wakeRequestedAt = Date.now();
}

/** The wake is settled (confirmed, superseded by a sleep, or failed). */
export function clearWakeRequest() {
    wakeRequestedAt = 0;
}

/** Is a wake we sent still unconfirmed (and still within its grace window)? */
export function isWakeRequestPending() {
    return isWakePending(wakeRequestedAt);
}

export function isScreensaverActive() {
    return screensaverActive;
}

export function initUI(callbacks) {
    disposeCalibratedSteamUI();
    initThemeToggle();
    initFullscreenHandler();
    initLanguageSwitcher();
    initScaleClick(callbacks.onWeightClick);
    initScreensaver(); // Initialize screensaver functionality
    initPresetRestoreListener();
    const drinkOutValueEl = document.getElementById('drink-out-value');
    const tempValueEl = document.getElementById('temp-value');
    const doseInValueEl = document.getElementById('dose-in-value');
    const grindValueEl = document.getElementById('grind-value');
    const sleepButton = document.getElementById('sleep-button');
    const hotWaterMinusBtn = document.getElementById('hot-water-vol-minus');
    const hotWaterPlusBtn = document.getElementById('hot-water-vol-plus');
    const hotWaterModeToggle = document.getElementById('hot-water-mode-toggle');
    const hotWaterVolValueEl = document.getElementById('hot-water-vol-value');
    const hotWaterTempValueEl = document.getElementById('hot-water-temp-value');
    const tempPresets = document.getElementById('temp-presets');
    const drinkOutPresets = document.getElementById('drink-out-presets');
    const flushPresets = document.getElementById('flush-presets');
    const flushValueEl = document.getElementById('flush-value');
    const hotwaterPresets = document.getElementById('hotwater-presets');
    const steamMinusBtn = document.getElementById('steam-minus');
    const steamPlusBtn = document.getElementById('steam-plus');
    const steamModeToggle = document.getElementById('steam-mode-toggle');
    const steamPresets = document.getElementById('steam-presets');
    const steamFlowPresetsEl = document.getElementById('steam-flow-presets');
    const steamMilkPresetsEl = document.getElementById('steam-milk-presets');
    const machineStateEl = document.getElementById('machine-status');
    if (tempPresets) {
        updateTempPresetDisplay();
        loadTempPresets(); // async restore of user edits, re-renders once loaded

        Array.from(tempPresets.children).forEach((button, index) => {
            button.classList.add('no-select', 'has-context-menu');
            const clickCallback = () => {
                const newValue = brewTempPresets[index];
                if (newValue === undefined) return;

                updateTemperatureValue(newValue);
                updateTemperatureDisplay(newValue);

                syncPresetHighlight(tempPresets, t => t === button.textContent.trim());

                flashElement(document.getElementById('temp-value'));
            };

            const longPressCallback = () => {
                const tempValueEl = document.getElementById('temp-value');
                const currentValueC = fromDisplayTemp(parseFloat(tempValueEl.textContent));
                const presetValue = brewTempPresets[index];
                const defaultValue = DEFAULT_BREW_TEMP_PRESETS[index];
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', formatTemp(presetValue, 0)), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        openNumpadModal(makeNumpadMockInput(boundToDisplay(presetValue)), {
                            fieldType: 'temperature',
                            onConfirm: (newVal) => {
                                const num = fromDisplayTemp(parseFloat(newVal));
                                if (isNaN(num)) return;
                                brewTempPresets[index] = num;
                                updateTempPresetDisplay();
                                flashElement(button);
                                showToast(`Preset saved as ${formatTemp(num, 0)}`, 2000, 'success');
                                persistTempPresets();
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', tempValueEl.textContent), disabled: isNaN(currentValueC), onSelect: () => {
                        brewTempPresets[index] = currentValueC;
                        updateTempPresetDisplay();
                        flashElement(button);
                        flashElement(tempValueEl);
                        persistTempPresets();
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', formatTemp(defaultValue, 0)), danger: true, onSelect: () => {
                        brewTempPresets[index] = defaultValue;
                        updateTempPresetDisplay();
                        flashElement(button);
                        showToast(`Preset reverted to ${formatTemp(defaultValue, 0)}`, 2000, 'info');
                        persistTempPresets();
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        });
    }

    if (drinkOutPresets) {
        loadDrinkOutPresets(drinkOutPresets); // async restore of user edits

        for (const button of drinkOutPresets.children) {
            button.classList.add('no-select', 'has-context-menu');
            button.dataset.defaultValue = button.textContent;
            const clickCallback = () => {
                const [doseInStr, drinkOutStr] = button.textContent.split(':');
                const newDoseIn = parseFloat(doseInStr);
                const newDrinkOut = parseFloat(drinkOutStr);

                if (!isNaN(newDoseIn) && !isNaN(newDrinkOut)) {
                    updateDoseAndDrinkOutValue(newDoseIn, newDrinkOut);
                    updateDrinkOutPresetsDisplay(newDoseIn, newDrinkOut);
                    flashElement(document.getElementById('dose-in-value'));
                    flashElement(document.getElementById('drink-out-value'));

                    syncPresetHighlight(drinkOutPresets, t => t === button.textContent.trim());
                }
            };

            const longPressCallback = () => {
                const doseInValue = parseFloat(document.getElementById('dose-in-value').textContent);
                const drinkOutValue = parseFloat(document.getElementById('drink-out-value').textContent);
                const currentLabel = `${doseInValue}:${drinkOutValue}`;
                const [presetDoseStr, presetOutStr] = button.textContent.split(':');
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', button.textContent), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        openNumpadModal(makeNumpadMockInput(presetDoseStr), {
                            fieldType: 'dose-in',
                            onConfirm: (doseVal) => {
                                const dose = parseFloat(doseVal);
                                if (isNaN(dose)) return;
                                // Open second numpad for drink-out after dose is confirmed
                                setTimeout(() => {
                                    openNumpadModal(makeNumpadMockInput(presetOutStr), {
                                        fieldType: 'drink-out',
                                        onConfirm: (outVal) => {
                                            const out = parseFloat(outVal);
                                            if (isNaN(out)) return;
                                            button.textContent = `${dose}:${out}`;
                                            flashElement(button);
                                            showToast(`Preset saved as ${button.textContent}`, 2000, 'success');
                                            persistDrinkOutPresets(drinkOutPresets);
                                        },
                                    });
                                }, 150);
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', currentLabel), onSelect: () => {
                        button.textContent = currentLabel;
                        flashElement(button);
                        flashElement(document.getElementById('dose-in-value'));
                        flashElement(document.getElementById('drink-out-value'));
                        persistDrinkOutPresets(drinkOutPresets);
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', button.dataset.defaultValue), danger: true, onSelect: () => {
                        button.textContent = button.dataset.defaultValue;
                        flashElement(button);
                        showToast(`Preset reverted to ${button.dataset.defaultValue}`, 2000, 'info');
                        persistDrinkOutPresets(drinkOutPresets);
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        }
    }

    if (flushPresets) {
        loadFlushPresets(flushPresets); // async restore of user edits

        for (const button of flushPresets.children) {
            button.classList.add('no-select', 'has-context-menu');
            button.dataset.defaultValue = button.textContent;
            const clickCallback = () => {
                const newValue = parseFloat(button.textContent);
                if (isNaN(newValue)) return;

                // Use workflow-based update for flush/rinse settings
                updateFlushValue(newValue);
                updateFlushDisplay(newValue);

                syncPresetHighlight(flushPresets, t => t === button.textContent.trim());
                flashElement(document.getElementById('flush-value'));
            };

            const longPressCallback = () => {
                const flushValueEl = document.getElementById('flush-value');
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', button.textContent), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        const current = parseFloat(button.textContent);
                        openNumpadModal(makeNumpadMockInput(isNaN(current) ? '' : current), {
                            fieldType: 'flush',
                            onConfirm: (newVal) => {
                                button.textContent = `${newVal}s`;
                                flashElement(button);
                                showToast(`Preset saved as ${button.textContent}`, 2000, 'success');
                                persistFlushPresets(flushPresets);
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', flushValueEl.textContent), onSelect: () => {
                        button.textContent = flushValueEl.textContent;
                        flashElement(button);
                        flashElement(flushValueEl);
                        persistFlushPresets(flushPresets);
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', button.dataset.defaultValue), danger: true, onSelect: () => {
                        button.textContent = button.dataset.defaultValue;
                        flashElement(button);
                        showToast(`Preset reverted to ${button.dataset.defaultValue}`, 2000, 'info');
                        persistFlushPresets(flushPresets);
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        }
    }

    if (hotwaterPresets) {
        // Initial display update
        updateHotWaterPresetDisplay();
        loadHotWaterPresets(); // async restore of user edits, re-renders once loaded

        Array.from(hotwaterPresets.children).forEach((button, index) => {
            button.classList.add('no-select', 'has-context-menu');
            const clickCallback = () => {
                const isTempMode = hotWaterMode === 'temperature';
                const presets = isTempMode ? hotWaterTempPresets : hotWaterVolPresets;
                const newValue = presets[index];

                if (newValue === undefined) return;

                if (isTempMode) {
                    setTargetHotWaterTemp(newValue).catch(e => tileWriteFailed('hot water temperature', e));
                    updateHotWaterDisplay({ targetHotWaterTemp: newValue });

                    flashElement(document.getElementById('hot-water-temp-value'));

                } else {
                    setTargetHotWaterVolume(newValue).catch(e => tileWriteFailed('hot water volume', e));
                    updateHotWaterDisplay({ targetHotWaterVolume: newValue });
                    flashElement(document.getElementById("hot-water-vol-value"));
                }

                syncPresetHighlight(hotwaterPresets, t => t === button.textContent.trim());
            };

            const longPressCallback = () => {
                const isTempMode = hotWaterMode === 'temperature';
                const valueEl = document.getElementById(isTempMode ? 'hot-water-temp-value' : 'hot-water-vol-value');
                const currentValue = isTempMode ? fromDisplayTemp(parseFloat(valueEl.textContent)) : parseFloat(valueEl.textContent);
                const presetValue = (isTempMode ? hotWaterTempPresets : hotWaterVolPresets)[index];
                const defaultValue = (isTempMode ? DEFAULT_HOT_WATER_TEMP_PRESETS : DEFAULT_HOT_WATER_VOL_PRESETS)[index];
                const unit = isTempMode ? '' : hotWaterAmountUnit();
                const fieldType = isTempMode ? 'hot-water-temp' : 'hot-water-vol';
                const fmt = (v) => isTempMode ? formatTemp(v, 0) : `${v}${unit}`;
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', fmt(presetValue)), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        openNumpadModal(makeNumpadMockInput(isTempMode ? boundToDisplay(presetValue) : presetValue), {
                            fieldType,
                            onConfirm: (newVal) => {
                                const raw = parseFloat(newVal);
                                if (isNaN(raw)) return;
                                const num = isTempMode ? fromDisplayTemp(raw) : raw;
                                if (isTempMode) hotWaterTempPresets[index] = num;
                                else hotWaterVolPresets[index] = num;
                                updateHotWaterPresetDisplay();
                                persistHotWaterPresets();
                                flashElement(button);
                                showToast(`Preset saved as ${fmt(num)}`, 2000, 'success');
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', valueEl.textContent), disabled: isNaN(currentValue), onSelect: () => {
                        if (isTempMode) hotWaterTempPresets[index] = currentValue;
                        else hotWaterVolPresets[index] = currentValue;
                        updateHotWaterPresetDisplay();
                        persistHotWaterPresets();
                        flashElement(button);
                        flashElement(valueEl);
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', fmt(defaultValue)), danger: true, onSelect: () => {
                        if (isTempMode) hotWaterTempPresets[index] = defaultValue;
                        else hotWaterVolPresets[index] = defaultValue;
                        updateHotWaterPresetDisplay();
                        persistHotWaterPresets();
                        flashElement(button);
                        showToast(`Preset reverted to ${fmt(defaultValue)}`, 2000, 'info');
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        });
    }

    if (steamPresets) {
        updateSteamPresetDisplay();
        loadSteamTimePresets(); // async restore of user edits, re-renders once loaded

        Array.from(steamPresets.children).forEach((button, index) => {
            button.classList.add('no-select', 'has-context-menu');
            const clickCallback = () => {
                const newValue = steamTimePresets[index];
                if (newValue === undefined) return;

                pushSteamSetting('duration', setTargetSteamDuration(newValue, { rearm: true }));
                if (newValue > 0) window.app?.saveContextToActiveProfile?.({ targetSteamDuration: newValue });
                updateSteamDisplay({ targetSteamDuration: newValue });

                syncPresetHighlight(steamPresets, t => t === button.textContent.trim());
                flashElement(document.getElementById('steam-duration-value'));
            };

            const longPressCallback = () => {
                const valueEl = document.getElementById('steam-duration-value');
                const currentValue = parseSteamDurationLabel(valueEl.textContent);
                const presetValue = steamTimePresets[index];
                const defaultValue = DEFAULT_STEAM_TIME_PRESETS[index];
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', formatSteamDuration(presetValue)), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        openNumpadModal(makeNumpadMockInput(presetValue), {
                            fieldType: 'steam-duration',
                            onConfirm: (newVal) => {
                                const num = parseFloat(newVal);
                                if (isNaN(num)) return;
                                steamTimePresets[index] = num;
                                updateSteamPresetDisplay();
                                persistSteamTimePresets();
                                flashElement(button);
                                showToast(`Preset saved as ${formatSteamDuration(num)}`, 2000, 'success');
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', valueEl.textContent), disabled: isNaN(currentValue), onSelect: () => {
                        steamTimePresets[index] = currentValue;
                        updateSteamPresetDisplay();
                        persistSteamTimePresets();
                        flashElement(button);
                        flashElement(valueEl);
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', formatSteamDuration(defaultValue)), danger: true, onSelect: () => {
                        steamTimePresets[index] = defaultValue;
                        updateSteamPresetDisplay();
                        persistSteamTimePresets();
                        flashElement(button);
                        showToast(`Preset reverted to ${formatSteamDuration(defaultValue)}`, 2000, 'info');
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        });
    }

    if (steamMilkPresetsEl) {
        updateSteamPresetDisplay();
        loadMilkStopPresets(); // async restore of user edits, re-renders once loaded

        Array.from(steamMilkPresetsEl.children).forEach((button, index) => {
            button.classList.add('no-select', 'has-context-menu');
            const clickCallback = () => {
                const newValue = milkStopPresets[index];
                if (newValue === undefined) return;

                // Same write path as the tile's +/- and mode toggle: the milk
                // stop rides workflow.steamSettings.stopAtTemperature. Feeding
                // the value back through updateSteamDisplay keeps the armed
                // flag and displayed target in step, exactly as a workflow
                // echo would.
                setStopAtTemperature(newValue).catch(e => logger.error(e));
                updateSteamDisplay({ stopAtTemperature: newValue });

                syncPresetHighlight(steamMilkPresetsEl, t => t === button.textContent.trim());
                flashElement(document.getElementById('steam-duration-value'));
            };

            const longPressCallback = () => {
                const valueEl = document.getElementById('steam-duration-value');
                const currentValueC = fromDisplayTemp(parseFloat(valueEl.textContent));
                const presetValue = milkStopPresets[index];
                const defaultValue = DEFAULT_MILK_STOP_PRESETS[index];
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', formatTemp(presetValue, 0)), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        openNumpadModal(makeNumpadMockInput(boundToDisplay(presetValue)), {
                            fieldType: 'milk-stop',
                            config: milkStopNumpadConfig(),
                            onConfirm: (newVal) => {
                                const num = fromDisplayTemp(parseFloat(newVal));
                                if (isNaN(num)) return;
                                milkStopPresets[index] = clampMilkStop(num);
                                persistMilkStopPresets();
                                updateSteamPresetDisplay();
                                flashElement(button);
                                showToast(`Preset saved as ${formatTemp(milkStopPresets[index], 0)}`, 2000, 'success');
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', valueEl.textContent), disabled: isNaN(currentValueC), onSelect: () => {
                        milkStopPresets[index] = clampMilkStop(currentValueC);
                        persistMilkStopPresets();
                        updateSteamPresetDisplay();
                        flashElement(button);
                        flashElement(valueEl);
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', formatTemp(defaultValue, 0)), danger: true, onSelect: () => {
                        milkStopPresets[index] = defaultValue;
                        persistMilkStopPresets();
                        updateSteamPresetDisplay();
                        flashElement(button);
                        showToast(`Preset reverted to ${formatTemp(defaultValue, 0)}`, 2000, 'info');
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        });
    }

    if (steamFlowPresetsEl) {
        updateSteamPresetDisplay();

        Array.from(steamFlowPresetsEl.children).forEach((button, index) => {
            button.classList.add('no-select', 'has-context-menu');
            const clickCallback = () => {
                const newValue = steamFlowPresets[index];
                if (newValue === undefined) return;

                setTargetSteamFlow(newValue).catch(e => logger.error(e));
                window.app?.saveContextToActiveProfile?.({ targetSteamFlow: newValue });
                updateSteamDisplay({ targetSteamFlow: newValue });

                highlightSteamFlowPreset(index);
                selectedSteamFlowPresetIndex = index;
                persistSteamFlowSelectedIndex(index);
                flashElement(document.getElementById('steam-flow-value'));
            };

            const longPressCallback = () => {
                const valueEl = document.getElementById('steam-flow-value');
                const currentValue = parseFloat(valueEl.textContent);
                const presetValue = steamFlowPresets[index];
                const defaultValue = DEFAULT_STEAM_FLOW_PRESETS[index];
                openContextMenu(button, [
                    { label: getTranslation('Apply {value}').replace('{value}', `${presetValue.toFixed(1)}ml/s`), onSelect: clickCallback },
                    { label: getTranslation('Enter value'), onSelect: () => {
                        openNumpadModal(makeNumpadMockInput(presetValue.toFixed(1)), {
                            fieldType: 'steam-flow',
                            onConfirm: (newVal) => {
                                const num = parseFloat(newVal);
                                if (isNaN(num)) return;
                                steamFlowPresets[index] = num;
                                updateSteamPresetDisplay();
                                persistSteamFlowPresets();
                                flashElement(button);
                                showToast(`Preset saved as ${num.toFixed(1)}ml/s`, 2000, 'success');
                            },
                        });
                    } },
                    { label: getTranslation('Save current ({value}) here').replace('{value}', `${valueEl.textContent}ml/s`), disabled: isNaN(currentValue), onSelect: () => {
                        steamFlowPresets[index] = currentValue;
                        updateSteamPresetDisplay();
                        persistSteamFlowPresets();
                        flashElement(button);
                        flashElement(valueEl);
                    } },
                    { label: getTranslation('Revert to {value}').replace('{value}', `${defaultValue.toFixed(1)}ml/s`), danger: true, onSelect: () => {
                        steamFlowPresets[index] = defaultValue;
                        updateSteamPresetDisplay();
                        persistSteamFlowPresets();
                        flashElement(button);
                        showToast(`Preset reverted to ${defaultValue.toFixed(1)}ml/s`, 2000, 'info');
                    } },
                ]);
            };

            setupPressAndHold(button, clickCallback, longPressCallback);
        });
    }

    if (sleepButton) {
        // One tap used to send 'sleeping' and then 'idle' 46 ms later, so the
        // machine slept and instantly woke. Two defects, both closed here:
        //
        //  1. The button raised the screensaver OPTIMISTICALLY, before the machine
        //     had confirmed the sleep. The next snapshot still said 'idle', so
        //     app.js's "machine is awake, tidy the overlay away" branch tore the
        //     overlay down — and the teardown used to wake the machine. There is no
        //     optimistic activation any more: app.js raises the screensaver when the
        //     machine CONFIRMS 'sleeping', which is the only source of truth.
        //  2. A fast double-tap could read a stale currentMachineState (it lags the
        //     machine by a snapshot) and derive the OPPOSITE action, undoing the
        //     first press. The in-flight guard makes the second tap a no-op.
        let sleepRequestInFlight = false;

        const handleSleepPress = async (isHold) => {
            if (sleepRequestInFlight) return;
            sleepRequestInFlight = true;

            const action = deriveSleepButtonAction({
                machineState: currentMachineState,
                screensaverActive: isScreensaverActive(),
            });

            try {
                // The hide is a paint. The command below is the only command — and
                // when the machine is already awake, `action.command` is 'sleeping',
                // so no path through here can wake a machine the user just slept.
                if (action.hideScreensaver) hideScreensaver();

                // Waking hides the overlay ahead of the machine's confirmation, so
                // tell app.js to ignore the 'sleeping' frames still in flight (they
                // are stale by our own doing) rather than flashing the overlay back
                // up. Sleeping must CLEAR any pending wake instead: a wake followed
                // within the grace window by a sleep would otherwise suppress the
                // screensaver the sleep is supposed to raise.
                if (action.command === 'idle') noteWakeRequested();
                else clearWakeRequest();

                await setMachineState(action.command);
                logger.info(`Sleep button: machine reported "${currentMachineState}" -> requested "${action.command}".`);

                // Long-press while the machine is going to sleep also leaves Decaid.
                // A hold on "Awake" derives 'idle', so it can never exit on a wake.
                if (isHold && action.command === 'sleeping' && canExitApp() && isSleepExitEnabled()) {
                    try { localStorage.setItem(SLEEP_EXIT_KEY, String(Date.now())); } catch (e) { /* private mode */ }
                    // Its own try: a host that throws here must not be reported as a
                    // failed sleep -- the machine is already asleep either way.
                    let leaving = false;
                    try { leaving = window.decentApp.exitApp() === true; } catch (e) { logger.error('Sleep exit: exitApp() failed:', e); }
                    if (!leaving) {
                        // Decaid 0.9.2+ returns false without doing anything when it is
                        // not the host or the nonce is missing. Nothing to come back
                        // from, so don't leave a marker that would wake the machine on
                        // the next visibilitychange.
                        clearSleepExitPending();
                    } else {
                        // iOS returns true and then does nothing, because an app cannot
                        // close itself there. Decaid pauses background timers, so a timer
                        // that fires on time while the page is still visible means the
                        // app never left: drop the marker so the next time the user
                        // comes back to Decaid it does not wake the machine.
                        setTimeout(() => {
                            if (document.visibilityState === 'visible') clearSleepExitPending();
                        }, 3000);
                    }
                }
            } catch (err) {
                logger.error(`Sleep button: failed to set machine state to "${action.command}":`, err);
                clearWakeRequest(); // the wake never landed — let the overlay come back
            } finally {
                sleepRequestInFlight = false;
            }
        };

        setupPressAndHold(sleepButton, () => handleSleepPress(false), () => handleSleepPress(true), { duration: SLEEP_EXIT_HOLD_MS, contextMenuHolds: false });
        initSleepExitReturn();
    }

    if (doseInValueEl) {
        makeEditable(doseInValueEl, (newValue) => {
            let value = newValue;
            if (value > 30) {
                alert('Dose weight is limited to 30g.');
                value = 30;
            }
            if (value < 0) {
                alert('Dose weight must be at least 0g.');
                value = 0;
            }
            doseInValueEl.textContent = `${value}g`;
            updateDoseValue('in', value);
            updateDrinkRatio();
        });
    }

    if (tempValueEl) {
        makeEditable(tempValueEl, (newValue) => {
            // newValue is whatever the inline editor was seeded with — the
            // currently DISPLAYED number, so it's in the active unit.
            let value = Math.round(newValue);
            const maxDisplay = boundToDisplay(105);
            const minDisplay = boundToDisplay(0);
            if (value > maxDisplay) {
                alert(`Brew temperature is limited to ${formatTemp(105, 0)}.`);
                value = maxDisplay;
            }
            if (value < minDisplay) {
                alert(`Brew temperature must be at least ${formatTemp(0, 0)}.`);
                value = minDisplay;
            }
            currentBrewTempC = fromDisplayTemp(value);
            const target = formatTemp(currentBrewTempC, 0);
            tempValueEl.textContent = target;
            updateTemperatureValue(currentBrewTempC);
            syncPresetHighlight(document.getElementById('temp-presets'), t => t === target);
        });
    }

    if (drinkOutValueEl) {
        makeEditable(drinkOutValueEl, (newValue) => {
            let value = newValue;
            if (value > 2000) {
                alert('Drink weight is limited to 2000g.');
                value = 2000;
            }
            if (value < 0) {
                alert('Drink weight must be at least 0g.');
                value = 0;
            }
            drinkOutValueEl.textContent = `${value}g`;
            updateDoseValue('out', value);
            updateDrinkRatio();
            syncDrinkOutPresets();
        });
    }

    if (grindValueEl) {
        makeEditable(grindValueEl, (newValue) => {
            let value = newValue;
            if (value > 9999) {
                alert('Grind setting is limited to 9999.');
                value = 9999;
            }
            if (value < 0) {
                alert('Grind setting must be at least 0.');
                value = 0;
            }
            grindStep = Number.isInteger(value) ? 1 : 0.1;
            grindValueEl.textContent = formatGrind(value);
            updateGrindValue(value);
        });
    }

    if (hotWaterVolValueEl) {
        makeEditable(hotWaterVolValueEl, (newValue) => {
            let value = newValue;
            if (value > 255) {
                alert(`Hot water volume is limited to 255 ${hotWaterAmountUnit()}.`);
                value = 255;
            }
            if (value < 0) {
                value = 0; // 0 = no volume limit (stop by time/manual)
            }
            currentHotWaterVolume = value;
            setTargetHotWaterVolume(currentHotWaterVolume).catch(e => tileWriteFailed('hot water volume', e));
            updateHotWaterDisplay({ targetHotWaterVolume: currentHotWaterVolume });
        });
    }

    if (hotWaterTempValueEl) {
        makeEditable(hotWaterTempValueEl, (newValue) => {
            // newValue is the displayed number, so it's in the active unit.
            let value = newValue;
            const maxDisplay = boundToDisplay(100);
            const minDisplay = boundToDisplay(0);
            if (value > maxDisplay) {
                alert(`Hot water temperature is limited to ${formatTemp(100, 0)}.`);
                value = maxDisplay;
            }
            if (value < minDisplay) {
                alert(`Hot water temperature must be at least ${formatTemp(0, 0)}.`);
                value = minDisplay;
            }
            currentHotWaterTemp = fromDisplayTemp(value);
            setTargetHotWaterTemp(currentHotWaterTemp).catch(e => tileWriteFailed('hot water temperature', e));
            updateHotWaterDisplay({ targetHotWaterTemp: currentHotWaterTemp });
        });
    }

    if (flushValueEl) {
        makeEditable(flushValueEl, (newValue) => {

            if (newValue > 255) {
                alert('Flush time is limited to 255s.');
                newValue = 255;
            }
            if (newValue < 0) {
                newValue = 0; // 0 = no flush
            }
            flushValueEl.textContent = `${newValue}s`;
            updateFlushDisplay(newValue);
            updateFlushValue(newValue);
        });
    }

    const steamDurationValueEl = document.getElementById('steam-duration-value');
    if (steamDurationValueEl) {
        makeEditable(steamDurationValueEl, (newValue) => {
            // The slot holds the milk target whenever the stop is armed, and the
            // inline input was seeded from it in the display unit.
            if (steamSlotField() === 'milk-stop') {
                applyMilkStopTarget(fromDisplayTemp(newValue));
                return;
            }
            let value = newValue;
            if (value > 255) {
                alert('Steam time is limited to 255s.');
                value = 255;
            }
            if (value < 0) {
                alert('Steam time must be at least 0s.');
                value = 0;
            }
            currentSteamDuration = value;
            pushSteamSetting('duration', setTargetSteamDuration(currentSteamDuration, { rearm: true }));
            if (currentSteamDuration > 0) window.app?.saveContextToActiveProfile?.({ targetSteamDuration: currentSteamDuration });
            updateSteamDisplay({ targetSteamDuration: currentSteamDuration });
            syncSteamPresets();
        });
    }

    const steamFlowValueEl = document.getElementById('steam-flow-value');
    if (steamFlowValueEl) {
        makeEditable(steamFlowValueEl, (newValue) => {
            let value = newValue;
            if (value > 2.5) {
                alert('Steam flow is limited to 2.5 ml/s.');
                value = 2.5;
            }
            if (value < 0.4) {
                alert('Steam flow must be at least 0.4 ml/s.');
                value = 0.4;
            }
            currentSteamFlow = value;
            setTargetSteamFlow(currentSteamFlow).catch(e => logger.error(e));
            window.app?.saveContextToActiveProfile?.({ targetSteamFlow: currentSteamFlow });
            updateSteamDisplay({ targetSteamFlow: currentSteamFlow });
            syncSteamPresets();
        });
    }

    setupValueAdjuster('drink-out-minus', 'drink-out-plus', 'drink-out-value', () => activeStepSize('targetYield'), 0, (val) => `${val}g`, (val) => { updateDoseValue('out', val); updateDrinkRatio(); }, (fmt) => {
        // With the ratio locked both ways each tap moves the dose on screen at once too.
        const ratioDose = ratioMovesDose() ? doseForRatio(parseFloat(fmt), keepRatio) : null;
        if (ratioDose !== null) { updateDoseInDisplay(ratioDose); updateDrinkRatio(); }
        syncDrinkOutPresets(fmt);
    });
    {
        const tempMinusBtn = document.getElementById('temp-minus');
        const tempPlusBtn = document.getElementById('temp-plus');
        if (tempMinusBtn && tempPlusBtn) {
            tempMinusBtn.addEventListener('click', decrementBrewTemp);
            tempPlusBtn.addEventListener('click', incrementBrewTemp);
        }
    }
    setupValueAdjuster('dose-in-minus', 'dose-in-plus', 'dose-in-value', () => activeStepSize('targetDoseWeight'), 0, (val) => `${val}g`, (val) => { updateDoseValue('in', val); updateDrinkRatio(); }, (fmt) => {
        // Each tap moves the yield on screen at once (the write itself waits for the debounce).
        const ratioYield = ratioMovesYield() ? yieldForRatio(parseFloat(fmt), keepRatio) : null;
        if (ratioYield !== null) { updateDrinkOut(ratioYield); updateDrinkRatio(); }
        syncDrinkOutPresets(fmt);
    });
    // A plugin `stepsize` on grind wins, then the step the connected grinder declares, then
    // the workflow grinder's settingSmallStep, then the built-in whole-number/0.1 rule.
    const grindStepNow = () => drawnStepSizes.grinderSetting ? activeStepSize('grinderSetting') : (grinderDeclaredStep ?? workflowGrinderStep ?? grindStep);
    // The grinder the workflow names declares its own floor and ceiling (DYE2's grinders page
    // writes them); without one the tile keeps its 0 floor and no ceiling.
    setupValueAdjuster('grind-minus', 'grind-plus', 'grind-value', grindStepNow,
        () => workflowGrinderRange.min,
        formatGrind, updateGrindValue, undefined, () => workflowGrinderRange.max, Number);
    setupValueAdjuster('flush-minus', 'flush-plus', 'flush-value', 1, 0, (val) => `${val}s`, (val) => {
        updateFlushValue(val);
        updateFlushDisplay(val);
    }, (fmt) => syncPresetHighlight(document.getElementById('flush-presets'), t => t === fmt));

    if (hotWaterMinusBtn) {
        hotWaterMinusBtn.addEventListener('click', decrementHotWater);
    }

    if (hotWaterPlusBtn) {
        hotWaterPlusBtn.addEventListener('click', incrementHotWater);
    }

    if (hotWaterModeToggle) {
        hotWaterModeToggle.addEventListener('click', toggleHotWaterMode);
        hotWaterModeToggle.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleHotWaterMode(); } });
    }

    if (steamMinusBtn) {
        steamMinusBtn.addEventListener('click', decrementSteam);
    }

    if (steamPlusBtn) {
        steamPlusBtn.addEventListener('click', incrementSteam);
    }

    if (steamModeToggle) {
        steamModeToggle.onclick = toggleSteamMode;
        steamModeToggle.onkeydown = (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggleSteamMode();
            }
        };
    }

    calibratedSteam = initCalibratedSteam({
        onAvailability(available) {
            calibratedSteamAvailable = available;
            if (!available && steamMode === 'auto') {
                clearAutoSteamTargetPreview();
                steamMode = currentManualSteamMode();
            }
            const standard = document.getElementById('steam-mode-standard');
            const auto = document.getElementById('steam-mode-auto');
            if (standard) standard.style.display = available ? 'none' : '';
            if (auto) {
                auto.style.display = available ? 'inline-block' : 'none';
                if (available) fitTextToWidth(auto);
            }
            steamModeToggle?.setAttribute('aria-label', getTranslation(available ? 'Cycle Auto, Flow and Time' : 'Toggle Steam Mode'));
            updateSteamDisplay({});
            updateSteamPresetDisplay();
        },
        onChange(state) {
            calibratedSteamState = state;
            calibratedSteamApplying = state.busy;
            calibratedSteamPitcher = state.pitcher;
            calibratedSteamPitchers = state.availablePitchers;
            calibratedSteamConfigured = state.configurationReady;
            if (calibratedSteamAvailable && state.active) steamMode = 'auto';
            else if (steamMode === 'auto') {
                clearAutoSteamTargetPreview();
                steamMode = currentManualSteamMode();
            }
            if (state.busy) {
                clearTimeout(steamApiDebounce);
                clearTimeout(steamSyncRetryTimer);
            }
            updateSteamDisplay({});
            updateSteamPresetDisplay();
        },
        onSteamSettings(steam) {
            updateSteamDisplay({ targetSteamDuration: steam.duration, targetSteamFlow: steam.flow, stopAtTemperature: steam.stopAtTemperature });
            updateSteamPresetDisplay();
        },
        onError(error) { showToast(`${error.message} Using manual steam.`, 5000, 'error'); },
    });
    for (const button of document.querySelectorAll('[data-auto-pitcher]')) {
        button.onclick = async () => {
            try {
                const result = await calibratedSteam.select(button.dataset.autoPitcher);
                if (!result) return;
                const pitcherKey = result.pitcher[0].toUpperCase() + result.pitcher.slice(1);
                const pitcher = result.pitcherSource === 'tared' ? getTranslation('Milk only') : getTranslation(pitcherKey);
                showToast(`${pitcher} · ${result.milkGrams} g · ${result.durationSeconds} s`, 4000);
            } catch (error) {
                await handleAutoSteamCalculationError(error);
            }
        };
    }
    updateDrinkRatio(); // Initial calculation
}

export function updateSleepButton(state) {
    calibratedSteam?.observeMachine(state);
    const machineStateChanged = currentMachineState !== state;
    currentMachineState = state;
    if (machineStateChanged) updateSteamPresetDisplay();
    const sleepButton = document.getElementById('sleep-button');
    if (sleepButton) {
        if (state === 'sleeping') {
            const awake = getTranslation('awake');
            const label = awake.charAt(0).toUpperCase() + awake.slice(1);
            if (sleepButton.textContent !== label) sleepButton.textContent = label;
            sleepButton.setAttribute('data-i18n-key', 'awake');
        } else {
            const label = getTranslation('Sleep');
            if (sleepButton.textContent !== label) sleepButton.textContent = label;
            sleepButton.setAttribute('data-i18n-key', 'Sleep');
        }
    }
}

// "Heating: 12s remaining" is composed in English upstream (app.js:490) because the
// state detection in updateMachineStatus pattern-matches on it, so it can only be
// translated at render time. Returns the two halves separately: they are painted in
// different colours, and the countdown must not be swallowed by the label.
// Sheet rows: 'Heating:' (fr "Chauffant :"), 'Heating', 'remaining' (fr "restant").
function heatingStatusParts(raw) {
    const seconds = /(\d+)\s*s\b/.exec(raw || '')?.[1];
    return seconds
        ? { label: getTranslation('Heating:'), remaining: ` ${seconds}s ${getTranslation('remaining')}` }
        : { label: getTranslation('Heating'), remaining: '' };
}

// Skip-step affordance in the machine-status line. Replaces the old ">>" text
// glyph; kept as one constant because the live counter interval re-renders the
// same line every second and must not fall back to the text arrows. The arrow
// itself is a CSS mask (.skip-step-glyph in main.css) rather than an <img> so
// it can be recoloured with a fixed token (var(--mimoja-blue-v2), matching the
// Figma icon's #385A92 exactly in light mode) instead of the fixed fill baked
// into the exported SVG. Boxed in the same bordered 72x45 frame as
// #profile-select-btn / #profile-edit-btn (Figma node 2662:781, "Frame 311",
// border #C9C9C9) instead of a bare glyph.
// id + cursor-pointer live on the glyph itself (not wrapped separately at each
// call site) because a 1s setInterval re-render (below) replaces this markup
// wholesale — wrapping it externally only at one call site meant the click
// target vanished a second after every render.
const SKIP_STEP_GLYPH = '<span id="skip-step-indicator" class="skip-step-icon-box header-icon-btn cursor-pointer"><span class="pe-icon-mask skip-step-glyph" aria-hidden="true"></span></span>';

// Retry for a refill kit that has stopped with the tank still full. Same shape
// as the skip-step glyph above: the markup lives in the status line, which the
// 1s counter re-renders wholesale, so the handler is bound after every render
// rather than once. 'Retry' and 'Out of water' are both already translated.
const REFILL_RETRY_ID = 'refill-retry-indicator';

function refillRetryMarkup() {
    return ` <span id="${REFILL_RETRY_ID}" role="button" tabindex="0" class="text-[var(--status-clickable-color)] cursor-pointer">| ${getTranslation('Retry')}</span>`;
}

function bindRefillRetryHandler() {
    const retry = document.getElementById(REFILL_RETRY_ID);
    if (!retry) return;
    const send = (e) => {
        e.stopPropagation();
        logger.info('Refill kit retry tapped');
        // The same request de1app's start_refill_kit sends: decaid turns
        // needsWater into the firmware's Refill request (De1StateEnum.refill).
        setMachineState(MachineState.NEEDS_WATER).catch(error => {
            logger.error('Failed to retry the refill kit:', error);
        });
    };
    retry.onclick = send;
    // A span with role=button gets no click from the keyboard on its own.
    retry.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') send(e);
    };
}

const PUMP_PURGE_ID = 'pump-purge-indicator';
let pumpPurgeStarting = false;

function pumpPurgeMarkup() {
    return `<span id="${PUMP_PURGE_ID}" role="button" tabindex="0" class="text-[var(--status-red-color)] cursor-pointer">${getTranslation('Run Pump Purge Now')}</span>`;
}

async function startPumpPurge() {
    if (pumpPurgeStarting) return;
    pumpPurgeStarting = true;
    try {
        logger.info('Pump purge started from the status line');
        await setMachineState('pistonPurge');
        writeSettingsLocation('maintenance', 'maint_pistonpurge');
        await loadPage('src/settings/settings.html');
    } catch (error) {
        logger.error('Failed to start the pump purge:', error);
        showToast(`${getTranslation('Failed to start')}: ${error.message}`, 5000, 'error');
    } finally {
        pumpPurgeStarting = false;
    }
}

function bindPumpPurgeHandler() {
    const purge = document.getElementById(PUMP_PURGE_ID);
    if (!purge) return;
    const run = (e) => {
        e.stopPropagation();
        startPumpPurge();
    };
    purge.onclick = run;
    purge.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') run(e);
    };
}

function bindSkipStepHandler() {
    const skipIndicator = document.getElementById('skip-step-indicator');
    if (!skipIndicator) return;
    skipIndicator.onclick = (e) => {
        e.stopPropagation(); // Prevent event bubbling
        logger.info('Skip step indicator clicked');
        setMachineState('skipStep').catch(error => {
            logger.error('Failed to skip step:', error);
        });
    };
}

// updateMachineStatus fires at the shot snapshot-stream cadence (~10Hz) during
// a shot, so the puck-visibility DOM write below is guarded on actual change
// rather than re-set every call, matching the "don't repeat per-frame work"
// idiom app.js already applies to machine-state transitions.
let lastPuckVisible = null;

// One cache per element, shared by snapshot renders and the 1s counters.
// Compare the original strings rather than browser-normalized innerHTML.
const lastMachineStatusContent = new WeakMap();
let lastMachineStatusData = null;

function setMachineStatusContent(element, content, type = 'html') {
    const next = { type, content };
    if (!shouldWriteStatus(lastMachineStatusContent.get(element), next)) return;
    // Dynamic status owns translation; page-wide translation must not restore
    // the static "Connecting" placeholder during navigation.
    element.removeAttribute('data-i18n-key');
    if (type === 'text') element.textContent = content;
    else element.innerHTML = content;
    lastMachineStatusContent.set(element, next);
}

// Rebuild translated output immediately, including active counter labels.
document.addEventListener('streamline:languagechange', () => {
    if (lastMachineStatusData) updateMachineStatus(lastMachineStatusData);
});

export function updateMachineStatus(data) {
    lastMachineStatusData = data;
    const { status, state, substate, stepName, profileStepName, timeValue, isClickable,  isHeating, isHeatingFromTimeToReady, steamTemperature, pumpPurgeRequired } = data;
    // Before any branching, so the count follows the machine rather than
    // whichever message won the status line. A language change replays the last
    // frame through here; folding it again is a no-op while frozen, and while
    // steam is running it only advances the clock that is running anyway.
    const steamNow = Date.now();
    steamTimer = foldSteamFrame(steamTimer, { state, substate, now: steamNow });
    const delivering = isSteamDelivering(state, substate);
    if (steamWasDelivering && !delivering && (state !== 'steam' || isActionTailSubstate(substate))) {
        announceSteamStop(steamElapsedMs(steamTimer, steamNow));
    }
    steamWasDelivering = delivering;
    // Steam debug trail (issue #192): a counter that read wrong is reported as a
    // submitted log, and nothing in one shows the substates the count follows.
    // One audit line per substate change in steam, and one on the way out.
    const steamAudit = steamAuditFrame(lastSteamAuditKey, {
        state, substate, seconds: steamElapsedSeconds(steamTimer, steamNow),
    });
    if (steamAudit) {
        lastSteamAuditKey = steamAudit.nextKey;
        logger.audit('steam', steamAudit.line);
    }
    const mainPage = document.getElementById('main-page');
    mainPage?.classList.toggle('steaming', state === MachineState.STEAM);
    mainPage?.classList.toggle('pouring-water', state === MachineState.HOT_WATER);
    mainPage?.classList.toggle('flushing', state === MachineState.FLUSH);
    // Puck (group-head) temperature only means anything while a shot is pulling,
    // so it joins the telemetry row for espresso and leaves again afterwards.
    const puckVisible = state === MachineState.ESPRESSO;
    if (puckVisible !== lastPuckVisible) {
        lastPuckVisible = puckVisible;
        const puckInfoEl = document.getElementById('puck-info-container');
        if (puckInfoEl) puckInfoEl.style.display = puckVisible ? '' : 'none';
    }
    // Steam boiler is considered ready at/above 135°C, matching the enabled
    // range floor in rest_v1.yml SteamSettings. Below that it still needs
    // warming, which is the only time we surface a steam "Heating" message.
    const STEAM_HEATER_READY_C = 135;
    const steamHeaterCold = typeof steamTemperature === 'number' && steamTemperature < STEAM_HEATER_READY_C;
    // logger.debug(`Updating machine status to: ${status}, substate: ${substate}, stepName: ${stepName}, time: ${timeValue}, clickable: ${isClickable}`);
    const machineStatusEl = document.getElementById('machine-status');
    const hotWaterVolValueEl = document.getElementById('hot-water-vol-value');
    const flushtimevalue = document.getElementById('flush-value');
    if (!machineStatusEl) {
        return;
    }

    // Define state checks early
    const isEspressoPreparingForShot = status?.toLowerCase().includes('espresso') &&
                                      (substate?.toLowerCase().includes('preparingforshot') ||
                                       substate?.toLowerCase().includes('preparing for shot'));


    const isPreinfusionState = status?.toLowerCase().includes('preinfusion') ||
                               substate?.toLowerCase().includes('preinfusion') ||

                               substate?.toLowerCase().includes('preinfusing') ||
                               (status?.toLowerCase().includes('idle') && substate?.toLowerCase().includes('preinfusion')) ;
                            //    (status?.toLowerCase().includes('espresso') && substate?.toLowerCase().includes('preparingforshot')); substate?.toLowerCase().includes('preparingforshot') ||
    const isPouringState = status?.toLowerCase().includes('pouring') ||
                           substate?.toLowerCase().includes('pouring') ||
                           substate?.toLowerCase().includes('pour') ;
                        //    (status?.toLowerCase().includes('idle') && substate?.toLowerCase().includes('pouring')) ||
                        //    (status?.toLowerCase().includes('espresso') && substate?.toLowerCase().includes('pouring') && !isPreinfusionState) ||
                        //    (status?.toLowerCase().includes('espresso') && substate?.toLowerCase().includes('espresso') && !isPreinfusionState && !substate?.toLowerCase().includes('preparingforshot') && !substate?.toLowerCase().includes('preinfusing'));
    const isFlushState = status?.toLowerCase().includes('flush') ||
                         substate?.toLowerCase().includes('flush') ||
                         status?.includes('Flush (Pouring)');
    const isreadystate = status?.toLowerCase().includes('preparing') ||
                         substate?.toLowerCase().includes('preparing for shot') ;
    // Steam uses its own display and should NOT reuse the shot preinfusion/pouring timer.
    // We care specifically about steam states regardless of substate (e.g. "Steam (Preparing for Shot)", "Steam (Pouring)").
    const isSteamState = (
        (status?.toLowerCase().includes('steam') || status?.toLowerCase().includes('steaming'))
    );

    // Hot water uses its own display and should NOT reuse the preinfusion/pouring timer.
    const isHotWaterState = status?.toLowerCase().includes('hotwater') ||
                            status?.toLowerCase().includes('hot water') ||
                            substate?.toLowerCase().includes('hotwater');
    // "Out of water" is the DE1's own needsWater state, nothing else. Gate on the
    // raw state from the snapshot: the old text match ran on the display string
    // and `includes('need')` caught anything with "need" in it, so the skin could
    // sit on "Out of water" while decaid reported another state entirely.
    const isNeedsWaterState = state === 'needsWater';
    // pouringDone / puffing are the post-action tail (e.g. steam auto-purge). DE1 keeps
    // state='steam' during this window but the user-visible action is over —
    // exit the steam counter immediately rather than counting through the purge.
    const isPouringDone = isActionTailSubstate(substate);

    // Flush should take priority over preinfusion/pouring when both match,
    // e.g. "Flush (Pouring)" should be treated as a flush state, not a shot pour.
    const isCurrentlyFlushState = isFlushState && !isPouringDone;
    const isCurrentlySteamState = isSteamState && !isPouringDone;
    const isCurrentlyHotWaterState = isHotWaterState && !isPouringDone;
    if (!isHotWaterState) hotWaterTared = false;

    // When we're in a steam, hot water, or flush state, we must NOT treat it as
    // preinfusion/pouring, otherwise the shot timer interval will keep
    // running and overwrite those UIs.
    const isCurrentlyPreinfusionOrPouring =
        !isCurrentlyFlushState &&
        !isCurrentlySteamState &&
        !isCurrentlyHotWaterState &&
        (isPreinfusionState || isPouringState);

    // Log the evaluated state checks (retained as per user request)
    // logger.debug(`isPreinfusionState: ${isPreinfusionState}, status: ${status}, substate: ${substate}`);
    // logger.debug(`isPouringState: ${isPouringState}, status: ${status}, substate: ${substate}`);

    // Clear previous classes and intervals to prevent conflicts
    machineStatusEl.classList.remove('status-msg-green', 'status-msg-red', 'status-msg-busy', 'status-msg-clickable', 'text-red-500', 'text-[var(--status-ready-green)]', 'text-[var(--status-needs-water-red)]', 'text-[var(--status-water-blue)]');
    machineStatusEl.onclick = null; // Clear previous click handler

    // Manage preinfusion/pouring interval lifecycle
    if (!isCurrentlyPreinfusionOrPouring && machineStatusEl.preinfusionOrPouringIntervalId) {
        clearInterval(machineStatusEl.preinfusionOrPouringIntervalId);
        delete machineStatusEl.preinfusionOrPouringIntervalId;
    }

    // Manage flush interval lifecycle
    if (!isCurrentlyFlushState && machineStatusEl.flushIntervalId) {
        clearInterval(machineStatusEl.flushIntervalId);
        delete machineStatusEl.flushIntervalId;
    }

    // Steam/flush/hotwater pouringDone/puffing is the post-action tail (e.g. auto-purge).
    // Freeze the last counter value so the UI doesn't keep ticking through the
    // purge, and don't fall into the espresso pouring branch. Once state leaves
    // steam/flush/hotwater, the normal path renders Ready.
    if (isPouringDone && (isSteamState || isFlushState || isHotWaterState)) {
        if (isSteamState) {
            // Delivery is over, so the counter goes with it (issue #193). Two Tap
            // Stop holds the machine in the tail for ~10 s -- 5.7 s of puffing
            // and 4.5 s of pouringDone in that capture -- and a frozen
            // "Steaming: 18s" sat there for all of it, reading as a counter that
            // had stuck rather than a steam that had finished. The fold above
            // already stopped the clock at the last delivered millisecond; this
            // drops the number from the line too and names the phase instead.
            const tailText = substate === 'puffing' ? 'Steam done, tap stop to exit' : 'Cleaning';
            setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-ready-green)]">${getTranslation(tailText)}</span>`);
        } else if (isFlushState) {
            const flushText = getTranslation('Flush');
            const frozenValue = typeof machineStatusEl.currentFlushValue === 'number'
                ? machineStatusEl.currentFlushValue
                : 0;
            setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-ready-green)]">${flushText}:</span> <span class="text-[var(--status-clickable-color)]">${frozenValue}s</span>`);
        } else {
            const pouringText = getTranslation('Pouring');
            const mlText = (hotWaterVolValueEl && hotWaterVolValueEl.textContent)
                ? hotWaterVolValueEl.textContent.trim()
                : '';
            setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-green-color)]">${pouringText}:</span> <span class="text-[var(--status-clickable-color)]">${hotWaterProgressText(mlText)}</span>`);
        }
        return;
    }

    // Check if this is a heating state with time remaining and apply special formatting
    const isHeatingWithTimeRemaining = isHeating && isHeatingFromTimeToReady && status && status.includes('Heating: ') && status.includes('s remaining');

    
    if (offerPumpPurge(state, substate, pumpPurgeRequired)) {
        setMachineStatusContent(machineStatusEl, pumpPurgeMarkup());
        bindPumpPurgeHandler();
    } else if (isNeedsWaterState) {
        const outOfWaterText = getTranslation('Out of water') || 'Out of water';
        // With a refill kit this state also covers the kit having stopped with
        // water still in the tank, and the machine then waits to be told to try
        // again -- with nothing here to tell it, staff had to start something at
        // the group head to get out (issue #178).
        const retry = offerRefillRetry(state, isRefillKitPresent()) ? refillRetryMarkup() : '';
        setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-red-color)]">${outOfWaterText}</span>${retry}`);
        if (retry) bindRefillRetryHandler();
        logger.debug('DEBUG: Out of water state - Set machine status with red styling');
    } else if (isEspressoPreparingForShot) {
        logger.debug('Entering isEspressoPreparingForShot condition');
        const espressoHeatingWaitText = getTranslation('Heating');
        setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-red-color)]">${espressoHeatingWaitText}</span>`);
    } else if (isHeatingWithTimeRemaining) {
        // Apply different colors to the "Heating:" label and the "Xs remaining" countdown
        const { label: heatingPart, remaining: timeRemainingPart } = heatingStatusParts(status);

        // Apply --status-red-color to "Heating" and --heatingstatus to "Xs remaining" <span class="text-[var(--heatingstatus)]">${timeRemainingPart}</span>
        setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-red-color)]">${heatingPart}</span><span class="text-[var(--heatingstatus)]">${timeRemainingPart}</span>`);
        // logger.info(`DEBUG: Heating with time remaining - Set machine status to: ${machineStatusEl.innerHTML}`);
    } else {
        // Check if this is a preinfusion or pouring state and apply special formatting
        // More comprehensive matching to catch all possible espresso-related states
        // Check for preinfusion states first (more specific)


        if (isCurrentlyPreinfusionOrPouring) { // Use the new combined state check
            // Special handling for preinfusion/pouring state to show time counting up
            // NOTE: We want the label to be able to change from "Preinfusion" to "Pouring"
            // without resetting the timer when the state transitions.
            // The profile's own step name when known; profile text is untrusted and lands in innerHTML.
            const stageText = profileStepName
                ? Object.assign(document.createElement('div'), { textContent: profileStepName }).innerHTML
                : isPreinfusionState ? getTranslation('Preinfusion') : getTranslation('Pouring');

            // Always store the latest stage text so the running interval can pick it up
            machineStatusEl.currentPreinfusionOrPouringStageText = stageText;

            // Only start a new interval if one is NOT already running.
            if (!machineStatusEl.preinfusionOrPouringIntervalId) {
                machineStatusEl.currentPreinfusionOrPouringValue = Math.floor(getShotTotalTime());

                machineStatusEl.preinfusionOrPouringIntervalId = setInterval(() => {
                    // Drive from the same source as shot-data-total-time so the two stay in sync.
                    // Math.floor: integer never reads ahead of the XX.X decimal shown in shot-data.
                    machineStatusEl.currentPreinfusionOrPouringValue = Math.floor(getShotTotalTime());

                    const currentStageText = machineStatusEl.currentPreinfusionOrPouringStageText || stageText;
                    setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-green-color)]">${currentStageText}</span> <span class="text-[var(--status-clickable-color)]">| ${machineStatusEl.currentPreinfusionOrPouringValue}s ${SKIP_STEP_GLYPH}</span>`);
                    bindSkipStepHandler();
                    logger.debug(`DEBUG: Preinfusion/Pouring live counter update: ${machineStatusEl.innerHTML}`); // Keep log
                }, 1000);
            }

            // Whenever updateMachineStatus is called in a preinfusion/pouring state,
            // make sure the label and value reflect the *current* stage.
            const displayValue = Math.floor(getShotTotalTime());
            machineStatusEl.currentPreinfusionOrPouringValue = displayValue;
            setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-green-color)]">${stageText}</span> <span class="text-[var(--status-clickable-color)]">| ${displayValue}s ${SKIP_STEP_GLYPH}</span>`);
            bindSkipStepHandler();
        } else {
            // Check if this is a flush state and apply special formatting


            if (isCurrentlyFlushState) { // Use the new combined state check
                // Special handling for flush state to have different colors for "Flushing" and the value
                const flushText = getTranslation('Flush');
                logger.info(`DEBUG: Detected flush state: ${flushText}`); // Retained as per user request to inspect flush state updates
                // Only start a new interval if one is NOT already running for this state.
                if (!machineStatusEl.flushIntervalId) {
                    machineStatusEl.currentFlushValue = 0; // Start from 0

                    // Start the continuous count-up effect from 0
                    machineStatusEl.flushIntervalId = setInterval(() => {
                        machineStatusEl.currentFlushValue += 1;

                        setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-ready-green)]">${getTranslation('Flush')}:</span> <span class="text-[var(--status-clickable-color)]">${machineStatusEl.currentFlushValue}s</span>`);
                        logger.debug(`DEBUG: Flush live counter update: ${machineStatusEl.innerHTML}`);
                    }, 1000);
                }
                // Also refresh the label on language changes while the counter runs.
                setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-ready-green)]">${flushText}:</span> <span class="text-[var(--status-clickable-color)]">${machineStatusEl.currentFlushValue}s</span>`);
            } else if (isCurrentlySteamState) {
                // Special handling for steam "pouring" state to show a live time counter.
                const steamText = getTranslation('Steaming');
                const steamwaitingText = getTranslation('Please Wait');
                const steamonlytext = getTranslation('Steam');
                const steamheatingtext = getTranslation('Heating');
                
                // Steam boiler warm-up. Flush/hot water never surface a heating
                // message, so steam shouldn't either unless the heater genuinely
                // needs warming: only show "Steam Heating" below 130°C, otherwise
                // drop straight into the steaming counter (Steaming: 0s).
                const isSteamHeatingPhase =
                    substate?.toLowerCase().includes('preparingforshot') ||
                    substate?.toLowerCase().includes('preparing for shot') ||
                    isreadystate;
                if (isSteamHeatingPhase && steamHeaterCold) {
                    setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-red-color)]">${steamonlytext}${steamheatingtext}:</span><span class="text-[var(--status-clickable-color)]">${steamwaitingText}</span>`);
                } else {
                    // Painted from the frames themselves, with no interval of its
                    // own: steam frames arrive several times a second, so the
                    // second ticks over on its own, and a feed that stops leaves
                    // the last delivered value on screen rather than counting
                    // through a gap it cannot see.
                    const milkTemp = milkStopArmed ? milkTelemetryValue(lastMilkTelemetry?.present, lastMilkTelemetry?.tempC) : null;
                    const steamValue = milkTemp !== null ? formatTemp(milkTemp, 1) : `${steamElapsedSeconds(steamTimer, Date.now(), milkModeSteamDuration(currentSteamDuration, milkStopArmed))}s`;
                    setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-ready-green)]">${steamText}:</span> <span class="text-[var(--status-clickable-color)]">${steamValue}</span>`);
                }
            } else {
                // Check if this is a hotwater state and apply special formatting
                if (isCurrentlyHotWaterState) {
                    // Special handling for hotwater state to have different colors for "Pouring" and the value.
                    // Use the original hotWaterVolValueEl text (e.g. "150ml") instead of flowAmount.
                    const pouringText = getTranslation('Pouring');
                    const mlText = (hotWaterVolValueEl && hotWaterVolValueEl.textContent)
                        ? hotWaterVolValueEl.textContent.trim()
                        : '';

                    setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-green-color)]">${pouringText}:</span> <span class="text-[var(--status-clickable-color)]">${hotWaterProgressText(mlText)}</span>`);
                    logger.info(`DEBUG: Hot Water state - Set machine status to: ${machineStatusEl.innerHTML}`);
                } else {
                    // Determine message and class based on status and substate using a mapping approach
                    const statusConfig = getStatusConfiguration(status, substate, stepName, timeValue, isClickable);

                    // Handle plain "Heating" message (without time remaining)
                    if (isHeating && status === "Heating") {
                        setMachineStatusContent(machineStatusEl, `<span class="text-[var(--status-red-color)]">${getTranslation('Heating')}</span>`);
                        logger.info(`DEBUG: Generic Heating state - Set machine status to: ${machineStatusEl.innerHTML}`);
                    } else {
                        setMachineStatusContent(machineStatusEl, statusConfig.message, 'text');
                        // logger.info(`DEBUG: Generic state from getStatusConfiguration - Set machine status to: ${machineStatusEl.textContent}`);
                        
                    }
                    
                    if (statusConfig.messageClass) {
                        machineStatusEl.classList.add(statusConfig.messageClass);
                    }
                    if (statusConfig.clickHandler) {
                        machineStatusEl.onclick = statusConfig.clickHandler;
                    }
                }
            }
        }
    }
}

function machineErrorText(substate) {
    const { key, code } = machineErrorLabel(substate);
    return code ? `${getTranslation(key)}: ${code}` : getTranslation(key);
}

function getStatusConfiguration(status, substate, stepName, timeValue, isClickable) {
    // logger.info(`getStatusConfiguration called with: status=${status}, substate=${substate}, stepName=${stepName}, timeValue=${timeValue}, isClickable=${isClickable}`);
    const configMap = {
        'disconnected': {
            message: getTranslation('Disconnected') || 'Disconnected',
            messageClass: 'status-msg-red'
        },
        // Shown only when the screensaver is off (otherwise its overlay hides this).
        'sleeping': {
            message: getTranslation('Sleeping') || 'Sleeping',
            messageClass: 'status-msg-red'
        },
        'error': {
            message: machineErrorText(substate),
            messageClass: 'status-msg-red'
        },
        'heating': (inputStatus) => {
            const { label, remaining } = heatingStatusParts(inputStatus);
            return { message: `${label}${remaining}`, additionalClass: 'text-red-500' };
        },
        'idle': {
            message: getTranslation('Ready'),
            messageClass: 'status-msg-green'
        },
        'busy': {
            message: status,
            messageClass: 'status-msg-busy'
        },
        'preinfusion': {
            message: `${stepName} | ${formatTimeAbbreviated(timeValue)} >>`,
            messageClass: isClickable ? 'status-msg-clickable' : 'status-msg-green',
            clickHandler: isClickable ? createStepAdvanceHandler() : null
        },
        'pouring': {
            
            message: `${stepName} | ${formatTimeAbbreviated(timeValue)} >>`,
            messageClass: isClickable ? 'status-msg-clickable' : 'status-msg-green',
            clickHandler: isClickable ? createStepAdvanceHandler() : null
        },
        'flushing': {
            message: `${getTranslation('Flushing')}: ${formatTimeAbbreviated(timeValue)}`,
            messageClass: 'status-msg-red'
        },
        'steaming': {
            message: `${getTranslation('Steaming')}: ${formatTimeAbbreviated(timeValue)}`,
            messageClass: 'status-msg-red'
        },
    };

    const effectiveState = resolveStatusStateKey(status, substate);

    if (effectiveState && configMap[effectiveState]) {
        const config = configMap[effectiveState];
        if (typeof config === 'function') {
            return config(status); // Pass original status for 'heating' as it expects it
        } else {
            // Apply custom formatting for specific states based on requirements
            if (effectiveState === 'steaming') {
                // For steaming, show "Steaming: x s" with seconds counting up
                return {
                    message: `${getTranslation('Steaming')}: ${formatTimeAbbreviated(timeValue)}`,
                    messageClass: config.messageClass
                };
            } else if (effectiveState === 'flushing') {
                // For flush, show "Flushing: x s"
                return {
                    message: `${getTranslation('Flushing')}: ${formatTimeAbbreviated(timeValue)}`,
                    messageClass: config.messageClass
                };
            } else {
                return config;
            }
        }
    }

    // Fallback if no specific match
    return {
        message: status || '',
        messageClass: 'status-msg-green'
    };
}

function createStepAdvanceHandler() {
    return () => {
        logger.info('Clickable status message clicked to advance step.');
        // Call the appropriate function to advance the step
        // This would need to be implemented based on the app's architecture
        // window.advanceStep ? window.advanceStep() : null;
    };
}
// Last-seen values, so a unit-preference toggle can re-render instantly
// instead of waiting for the next WebSocket frame.
let lastTemperatures = null;
let lastMilkTelemetry = null;
let steamWasDelivering = false;

function announceSteamStop(elapsedMs) {
    const durationS = milkModeSteamDuration(currentSteamDuration, milkStopArmed);
    const reason = steamStopReason({
        elapsedMs, durationS, milkArmed: milkStopArmed, milkTarget: currentMilkStop, milkTemp: lastMilkTelemetry?.tempC,
    });
    if (reason === 'milk') showToast(`${getTranslation('Auto stop:')} ${formatTemp(currentMilkStop, 0)}`, 5000);
    if (reason === 'time') showToast(`${getTranslation('Stopped by time:')} ${durationS}s`, 5000);
}

export function updateTemperatures({ mix, group, steam }) {
    lastTemperatures = { mix, group, steam };
    const mixTempEl = document.getElementById('data-mix-temp');
    const groupTempEl = document.getElementById('data-group-temp');
    const steamTempEl = document.getElementById('data-steam-temp');

    // Compare against the element, not a cache: a language or unit re-render
    // and a re-injected page both stay correct.
    const setIfChanged = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
    setIfChanged(mixTempEl, formatTemp(mix, 1));
    setIfChanged(groupTempEl, formatTemp(group, 1));
    setIfChanged(steamTempEl, formatTemp(steam, 0));
}

// Live milk-probe temperature in the top telemetry row.
// Fed per snapshot frame by app.js alongside the presence tracker. The field
// only exists while the probe is present — milkTelemetryValue returns null
// (hide entirely, no dashes) for absent probes and unusable readings.
export function updateMilkTelemetry(present, tempC) {
    lastMilkTelemetry = { present, tempC };
    const container = document.getElementById('milk-info-container');
    if (!container) return;
    const value = milkTelemetryValue(present, tempC);
    const steamRowMilk = document.getElementById('steam-row-milk');
    container.style.display = value === null ? 'none' : '';
    if (steamRowMilk) steamRowMilk.style.display = value === null ? 'none' : '';
    if (value !== null) {
        const text = formatTemp(value, 1);
        const el = document.getElementById('data-milk-temp');
        if (el) el.textContent = text;
        const steamRowEl = document.getElementById('steam-row-milk-temp');
        if (steamRowEl) steamRowEl.textContent = text;
    }
}

// Re-render every temperature-bearing control in the newly chosen unit,
// without waiting for the next WebSocket frame or user interaction. Each
// tracked value (currentBrewTempC, currentHotWaterTemp, currentMilkStop,
// the preset arrays) stays Celsius-canonical — only the re-render changes.
document.addEventListener('streamline:unitchange', () => {
    if (lastTemperatures) updateTemperatures(lastTemperatures);
    if (lastMilkTelemetry) updateMilkTelemetry(lastMilkTelemetry.present, lastMilkTelemetry.tempC);
    updateTemperatureDisplay(currentBrewTempC);
    updateTempPresetDisplay();
    updateHotWaterDisplay({});
    updateHotWaterPresetDisplay();
    updateSteamDisplay({});
    updateSteamPresetDisplay();
});

export function updateWeight(weight, classUpdates = {}) {
    const { dataWeight, weightText } = classUpdates;
    const weightEl = document.getElementById('data-weight');
    const weightTextEl = document.getElementById('weight-text');

    if (weightEl) {
        if (typeof weight === 'number' && !isNaN(weight)) {
            weightEl.textContent = `${weight.toFixed(1)}g`;
        } else {
            weightEl.textContent = weight;
        }

        if (dataWeight) {
            if (dataWeight.add) {
                weightEl.classList.add(...dataWeight.add);
            }
            if (dataWeight.remove) {
                weightEl.classList.remove(...dataWeight.remove);
            }
        }
    }

    if (weightTextEl) {
        if (weightText) {
            if (weightText.add) {
                weightTextEl.classList.add(...weightText.add);
            }
            if (weightText.remove) {
                weightTextEl.classList.remove(...weightText.remove);
            }
        }
    }
}

export function updateSteamReadings({ temp, pressure, flow }) {
    const set = (id, text) => {
        const el = document.getElementById(id);
        if (el && el.textContent !== text) el.textContent = text;
    };
    const oneDecimal = n => (Number.isFinite(n) ? n.toFixed(1) : '-');
    set('steam-row-temp', formatTemp(temp, 0));
    set('steam-row-pressure', oneDecimal(pressure));
    set('steam-row-flow', oneDecimal(flow));
}

export function updateWaterReadings({ temp, flow }) {
    const set = (id, text) => {
        const el = document.getElementById(id);
        if (el && el.textContent !== text) el.textContent = text;
    };
    set('water-row-temp', formatTemp(temp, 1));
    set('water-row-flow', Number.isFinite(flow) ? flow.toFixed(1) : '-');
    set('water-row-volume', `${currentHotWaterVolume}${hotWaterAmountUnit()}`);
}

export function updateProfileName(name) {
    logger.debug(`Updating profile name to: ${name}`);
    const profileNameEl = document.getElementById('profile-name');
    if (profileNameEl) {
        profileNameEl.firstChild.textContent = getTranslation(name);
    }
}

export function updateDrinkOut(doseOut) {
    logger.debug(`Updating drink out to: ${doseOut}g`);
    const drinkOutValueEl = document.getElementById('drink-out-value');
    if (drinkOutValueEl) {
        drinkOutValueEl.textContent = `${doseOut}g`;
    }
}

export function updateTemperatureDisplay(temperature) {
    currentBrewTempC = parseFloat(temperature);
    const tempValueEl = document.getElementById('temp-value');
    const target = formatTemp(currentBrewTempC, 0);
    if (tempValueEl) {
        tempValueEl.textContent = target;
    }
    syncPresetHighlight(document.getElementById('temp-presets'), t => t === target);
}

// Brew temp +/- steppers. Hand-rolled rather than the generic
// setupValueAdjuster (used by dose/drink/grind/flush): those read the
// displayed number straight off the DOM and treat it as the model value,
// which breaks once the display can show °F — the model must stay Celsius
// while the button step feels like "1 degree" in whichever unit is showing.
function scheduleBrewTempApi() {
    markTileInteraction();
    clearTimeout(brewTempApiDebounce);
    brewTempApiDebounce = setTimeout(() => updateTemperatureValue(currentBrewTempC), API_DEBOUNCE_MS);
}

function incrementBrewTemp(e) {
    flashPlusMinusButton(e.currentTarget);
    currentBrewTempC = Math.min(105, currentBrewTempC + displayStepToCelsius(1));
    updateTemperatureDisplay(currentBrewTempC);
    scheduleBrewTempApi();
}

function decrementBrewTemp(e) {
    flashPlusMinusButton(e.currentTarget);
    currentBrewTempC = Math.max(0, currentBrewTempC - displayStepToCelsius(1));
    updateTemperatureDisplay(currentBrewTempC);
    scheduleBrewTempApi();
}

export function updateFlushDisplay(duration) {
    const flushValueEl = document.getElementById('flush-value');
    if (flushValueEl) {
        flushValueEl.textContent = `${parseFloat(duration).toFixed(0)}s`;
    }
    const target = `${parseFloat(duration).toFixed(0)}s`;
    syncPresetHighlight(document.getElementById('flush-presets'), t => t === target);
}

export function updateGrindDisplay(grinderData) {
    const grindValueEl = document.getElementById('grind-value');
    // Support both new context format (grinderData.grinderSetting) and legacy format (grinderData.setting)
    // Prefer grinderSetting over setting (context takes precedence)
    const grindValue = grinderData?.grinderSetting ?? grinderData?.setting;
    if (grindValueEl && grindValue !== undefined) {
        grindValueEl.textContent = formatGrind(grindValue) || '—';
    }
}

export function updateDoseInDisplay(doseInValue) {
    const doseInValueEl = document.getElementById('dose-in-value');
    // != null, not truthiness: a profile whose own dose really is 0 must read 0.
    // Dropping the write left the previous profile's number on the tile while the
    // machine was set to zero.
    if (doseInValueEl && doseInValue != null && doseInValue !== '') {
        doseInValueEl.textContent = `${doseInValue}g`;
    }
}

// --- Fullscreen Handling ---

function toggleFullScreen() {
    const doc = window.document;
    const docEl = doc.documentElement;

    const requestFullScreen = docEl.requestFullscreen || docEl.mozRequestFullScreen || docEl.webkitRequestFullScreen || docEl.msRequestFullscreen;
    const cancelFullScreen = doc.exitFullscreen || doc.mozCancelFullScreen || doc.webkitExitFullscreen || doc.msExitFullscreen;

    // Check if fullscreen is active using vendor-prefixed properties
    const isFullScreen = doc.fullscreenElement || doc.mozFullScreenElement || doc.webkitFullscreenElement || doc.msFullscreenElement;

    if (!isFullScreen) {
        if (requestFullScreen) {
            requestFullScreen.call(docEl)
                .then(() => {
                    if (screen.orientation?.lock) {
                        screen.orientation.lock('landscape').catch(err => {
                            logger.warn(`Orientation lock failed: ${err.message}`);
                        });
                    }
                })
                .catch(err => {
                    logger.error(`Error attempting to enable full-screen mode: ${err.message} (${err.name})`);
                });
        }
    } else {
        if (cancelFullScreen) {
            if (screen.orientation?.unlock) {
                screen.orientation.unlock();
            }
            cancelFullScreen.call(doc).catch(err => {
                logger.error(`Error attempting to exit full-screen mode: ${err.message} (${err.name})`);
            });
        }
    }
}

export function updateFullscreenState() {
    const isFullScreen = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement;

    const enterIcon = document.querySelector('#fullscreen-toggle-btn .enter-fullscreen-icon');
    const exitIcon = document.querySelector('#fullscreen-toggle-btn .exit-fullscreen-icon');

    if (!enterIcon || !exitIcon) {
        return; // Exit if icons aren't found
    }

    if (isFullScreen) {
        document.body.setAttribute('fullscreen', '');
        enterIcon.style.display = 'none';
        exitIcon.style.display = 'block';
    } else {
        document.body.removeAttribute('fullscreen');
        enterIcon.style.display = 'block';
        exitIcon.style.display = 'none';
    }
}

export function initFullscreenHandler() {
    const fullscreenButton = document.getElementById('fullscreen-toggle-btn'); // Assuming a button with this ID exists

    if (fullscreenButton) {
        const fsEnabled = document.fullscreenEnabled || document.webkitFullscreenEnabled || document.mozFullScreenEnabled || document.msFullscreenEnabled;

        if (fsEnabled) {
            fullscreenButton.addEventListener('click', toggleFullScreen);

            document.addEventListener('fullscreenchange', updateFullscreenState);
            document.addEventListener('webkitfullscreenchange', updateFullscreenState);
            document.addEventListener('mozfullscreenchange', updateFullscreenState);
            document.addEventListener('MSFullscreenChange', updateFullscreenState);

            updateFullscreenState(); // Set initial state
        } else {
            fullscreenButton.style.display = 'none'; // Hide button if not supported
        }
    } else {
        logger.warn('Fullscreen toggle button with id "fullscreen-toggle-btn" not found.');
    }
}

// Single shared timer: without cancelling the previous one, a short toast's hide
// timer fires while a later, longer toast is on screen and cuts it off early --
// e.g. the 1.5s "Hold to assign profile." hint killing the assign error 1.1s in.
let toastHideTimer = null;

// Set while a tappable toast is on screen (the "tap to reload" update prompt).
// One listener for the toast's whole lifetime: re-binding per toast would stack
// handlers on the shared element.
let toastClickFn = null;

export function showToast(message, duration = 2400, type = 'info', { onClick = null } = {}) {
    const toastEl = document.getElementById('app-toast');
    const messageEl = document.getElementById('app-toast-message');
    if (toastEl && messageEl) {
        clearTimeout(toastHideTimer);
        toastHideTimer = null;
        // Translate here rather than at 260-odd call sites. getTranslation
        // returns the key untouched when the sheet has no row for it, so an
        // already-translated message, a machine error relayed verbatim, or a
        // string carrying an interpolated value all pass through unchanged.
        messageEl.textContent = getTranslation(message);

        toastClickFn = typeof onClick === 'function' ? onClick : null;
        toastEl.style.cursor = toastClickFn ? 'pointer' : '';
        // Paint below, once the alert's own type class is set.
        if (!toastEl.dataset.clickBound) {
            toastEl.dataset.clickBound = '1';
            toastEl.addEventListener('click', () => {
                const fn = toastClickFn;
                hideToast();
                fn?.();
            });
        }

        const alertEl = toastEl.querySelector('.alert');
        if (alertEl) {
            alertEl.classList.remove('alert-info', 'alert-success', 'alert-error');
            alertEl.classList.add(`alert-${type}`);
            // A toast the user is meant to tap says so: blue action text on the
            // card surface rather than a solid fill with nothing to press.
            alertEl.classList.toggle('toast-tappable', !!toastClickFn);
        }

        // Set accessibility roles based on type
        if (type === 'error' || type === 'alert') {
            toastEl.setAttribute('role', 'alert');
            toastEl.setAttribute('aria-live', 'assertive');
        } else {
            toastEl.setAttribute('role', 'status');
            toastEl.setAttribute('aria-live', 'polite');
        }

        toastEl.style.display = 'grid';

        if (duration > 0) {
            toastHideTimer = setTimeout(() => {
                toastHideTimer = null;
                hideToast();
            }, duration);
        }
    } else {
        logger.warn('App toast element not found.');
    }
}

export function hideToast() {

    clearTimeout(toastHideTimer);
    toastHideTimer = null;
    toastClickFn = null;

    const toastEl = document.getElementById('app-toast');

    if (toastEl) {

        toastEl.style.display = 'none';
        toastEl.style.cursor = '';
        toastEl.querySelector('.alert')?.classList.remove('toast-tappable');

    }

}



export function initResizablePanels(separatorId) {
    const separator = document.getElementById(separatorId);
    if (!separator) {
        logger.warn(`Separator with id #${separatorId} not found.`);
        return;
    }

    const container = separator.parentElement;
    if (!container) {
        logger.warn('Separator has no parent container.');
        return;
    }

    const leftPanel = separator.previousElementSibling;
    if (!leftPanel) {
        logger.warn('Left panel not found for separator.');
        return;
    }

    let isDragging = false;
    let initialX = 0;
    let initialLeftWidth = 0;

    // Color-only drag feedback -- the separator stays the same 1px width as
    // every other panel border; only its color changes while dragging (a
    // stray mouseup outside the window used to leave a widened 'w-2' bar
    // stuck on screen since stopDrag never ran to restore it).
    const thicken = () => {
        separator.classList.add('bg-blue-500');
    };
    const restore = () => {
        separator.classList.remove('bg-blue-500');
    };

    const startDrag = (e) => {
        isDragging = true;
        thicken();

        const clientX = e.clientX || e.touches[0].clientX;
        initialX = clientX;

        initialLeftWidth = leftPanel.offsetWidth;

        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';

        document.addEventListener('mousemove', drag);
        document.addEventListener('mouseup', stopDrag);

        document.addEventListener('touchmove', drag, { passive: false });
        document.addEventListener('touchend', stopDrag);
        // A touch interrupted by the system (e.g. a webview reinterpreting it as a
        // scroll) fires touchcancel instead of touchend -- without this, stopDrag
        // never runs and the separator is stuck highlighted (bg-blue-500) forever.
        document.addEventListener('touchcancel', stopDrag);
    };

    const drag = (e) => {
        if (!isDragging) return;

        if (e.type === 'touchmove') {
            e.preventDefault();
        }

        requestAnimationFrame(() => {
            const clientX = e.clientX || e.touches[0].clientX;
            const deltaX = clientX - initialX;
            let newLeftWidth = initialLeftWidth + deltaX;

            const containerRect = container.getBoundingClientRect();
            // Calculate minimum width to ensure right panel has enough space for buttons
            const minRightPanelWidth = 300; // Minimum width needed for buttons in right panel
            const minWidth = containerRect.width * 0.2;
            const maxWidth = containerRect.width - minRightPanelWidth;

            if (newLeftWidth < minWidth) newLeftWidth = minWidth;
            if (newLeftWidth > maxWidth) newLeftWidth = maxWidth;

            container.style.gridTemplateColumns = `${newLeftWidth}px auto minmax(${minRightPanelWidth}px, 1fr)`;
        });
    };

    const stopDrag = () => {
        isDragging = false;
        restore();

        document.body.style.cursor = '';
        document.body.style.userSelect = '';

        document.removeEventListener('mousemove', drag);
        document.removeEventListener('mouseup', stopDrag);

        document.removeEventListener('touchmove', drag);
        document.removeEventListener('touchend', stopDrag);
        document.removeEventListener('touchcancel', stopDrag);
    };

    separator.addEventListener('mousedown', startDrag);
    separator.addEventListener('touchstart', startDrag);
}

// Export functions needed by app.js
export { updateDoseValue };

export function showGhcControls() {
    const el = document.getElementById('ghc-controls');
    if (!el || el.style.display === 'flex') return; // already visible, skip
    el.style.display = 'flex';

    const panel = document.getElementById('shot-data-panel');
    // 885px = GHC left edge (1748) - panel left (863): panel's right edge meets the
    // GHC column so their borders form one continuous line (was 878 -> 7px gap).
    if (panel) panel.style.width = '885px';

    const status = document.getElementById('machine-status');
    if (status) {
        // No right override here: the status line's own positioning container
        // already ends at the GHC column's left edge when these controls are
        // shown, so the old `right: 100px` counted the GHC width a second time
        // and left the line short of the telemetry row beneath it -- the Retry
        // offered in needsWater sat inboard of the scale's own Retry (#178).
        // right-[44px] from the markup now anchors both layouts to one edge.
        status.style.width = 'auto';  // size to content; right edge stays anchored, box grows leftward
    }

    // Shrink Pressure column so it doesn't overlap GHC
    document.querySelectorAll('.shot-data-cols').forEach(grid => {
        grid.dataset.columnsWithoutGhc = grid.style.gridTemplateColumns;
        grid.style.gridTemplateColumns = '90px 90px 90px 100px 200px 110px';
    });

    const chartEl = document.getElementById('plotly-chart');
    if (chartEl) {
        chartEl.style.width = '';
        requestAnimationFrame(() => requestAnimationFrame(() => {
            chart.refreshLabelMargin();
        }));
    }
}

export function hideGhcControls() {
    const el = document.getElementById('ghc-controls');
    if (!el || el.style.display === 'none') return; // already hidden, skip
    el.style.display = 'none';

    const panel = document.getElementById('shot-data-panel');
    if (panel) panel.style.width = '';

    const status = document.getElementById('machine-status');
    if (status) {
        status.style.width = '';
    }

    // Restore Pressure column width
    document.querySelectorAll('.shot-data-cols').forEach(grid => {
        grid.style.gridTemplateColumns = grid.dataset.columnsWithoutGhc;
    });

    const chartEl = document.getElementById('plotly-chart');
    if (chartEl) {
        chartEl.style.width = '';
        requestAnimationFrame(() => requestAnimationFrame(() => {
            chart.refreshLabelMargin();
        }));
    }
}

const SIDEBAR_GROUPS = {
    grind:    ['grind-section'],
    dose:     ['dose-section'],
    drink:    ['drink-section', 'drink-out-presets'],
    brew:     ['brew-section', 'temp-presets'],
    steam:    ['steam-section', 'steam-presets', 'steam-flow-presets', 'steam-milk-presets', 'steam-auto-presets'],
    flush:    ['flush-section', 'flush-presets'],
    hotwater: ['hotwater-section', 'hotwater-presets'],
};

const ALL_GROUPS = Object.keys(SIDEBAR_GROUPS);

const STATE_DIM_MAP = {
    'espresso':   ALL_GROUPS,
    'steam':      ALL_GROUPS.filter(g => g !== 'steam'),
    'steamRinse': ALL_GROUPS.filter(g => g !== 'steam'),
    'hotWater':   ALL_GROUPS.filter(g => g !== 'hotwater'),
    'flush':      ALL_GROUPS.filter(g => g !== 'flush'),
};

let lastSidebarState = null;
let lastGhcActive = null;

export function updateSidebarOverlay(state) {
    if (state === lastSidebarState) return;
    const groupsToDim = STATE_DIM_MAP[state] || [];
    let painted = false;
    for (const groupName of ALL_GROUPS) {
        const shouldDim = groupsToDim.includes(groupName);
        for (const id of SIDEBAR_GROUPS[groupName]) {
            const el = document.getElementById(id);
            if (!el) continue;
            painted = true;
            el.style.opacity = shouldDim ? '0.25' : '';
            el.style.pointerEvents = shouldDim ? 'none' : '';
            el.style.transition = 'opacity 0.3s ease';
        }
    }
    if (painted) lastSidebarState = state; // retry until the elements exist
}

export function updateGhcStopButton(isActive) {
    const stopBtn = document.getElementById('ghc-stop-btn');
    if (!stopBtn) return;
    if (isActive === lastGhcActive) return;
    lastGhcActive = isActive;
    const actionIds = ['ghc-coffee-btn', 'ghc-water-btn', 'ghc-steam-btn', 'ghc-flush-btn'];

    if (isActive) {
        // Machine running: stop button fully visible (red bg, white text already in HTML)
        stopBtn?.classList.remove('opacity-20');
        // Gray out the 4 action buttons
        for (const id of actionIds) {
            document.getElementById(id)?.classList.add('opacity-20');
        }
    } else {
        // Machine idle: stop button grayed out, action buttons normal
        stopBtn?.classList.add('opacity-20');
        for (const id of actionIds) {
            document.getElementById(id)?.classList.remove('opacity-20');
        }
    }
}
