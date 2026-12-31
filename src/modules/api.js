import * as ui from './ui.js';
import { logger ,setDebug} from './logger.js';
import { createSocketSlot, RECONNECT_POLICY } from './socket-slot.js';
import { PLUGIN_MANAGEMENT_PROBE_KEY, pluginManagementProbeTarget } from '../settings/plugin-view.js';
import { decideResync } from './resync-policy.js';
import { createScaleSampleBuffer } from './calibrated-steam.js';
import { clampAutoSteamSettings } from './auto-steam-safety.js';
import { AUTO_STEAM_SESSION_KEY, readAutoSteamSession } from './auto-steam-session.js';
import { openDB, getSetting, setSetting } from './idb.js';
import { deriveDisplayAction, isScreensaverSuppressed } from './screensaver-policy.js';
import { parseSse } from './derek-stream.js';
import { assertDeclaredFields, workflowPatchKeys } from './workflow-fields.js';
import { selectedRecipeSteam } from './dye-selection.js';
import { isSteamOff, steamOffPatch, steamOnPatch, steamDurationWrite, MIN_STEAM_DURATION_S, milkModeDurationPatch, chosenSteamDuration } from './steam-mode.js';
import {
    SAVER_BRIGHTNESS_KEY, SAVER_BRIGHTNESS_CUSTOM_KEY,
    resolveSaverBrightness, parseSaverBrightnessSetting,
} from './saver-brightness.js';
export { SAVER_BRIGHTNESS_DEFAULT } from './saver-brightness.js';

export let reaHostname = localStorage.getItem('reaHostname') || window.location.hostname;
export const REA_PORT = 8080;
export let API_BASE_URL = `http://${reaHostname}:${REA_PORT}/api/v1`;
export const WS_PROTOCOL = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

// ponytail: in-flight dedupe, no TTL -- a caller can never be handed a value
// older than its own call, so this is free correctness-wise. Boot has several
// modules asking for /plugins, /devices and /workflow in the same tick (five
// /plugins reads inside 16ms, measured); they now share one round trip.
// Applied only to the small read-only GETs below, never to a write.
const inFlightGets = new Map();
function dedupedGet(key, request) {
    let pending = inFlightGets.get(key);
    if (!pending) {
        pending = request().finally(() => inFlightGets.delete(key));
        inFlightGets.set(key, pending);
    }
    // Each waiter gets its own copy: callers merge into these objects
    // (workflow especially), and a shared one would couple them. JSON
    // round-trip, not structuredClone -- these are JSON wire payloads, so it
    // is lossless here, and structuredClone is Chromium 98 (see
    // test/webview-compat.test.mjs; the tablets run older WebViews).
    return pending.then(value => (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value));
}

export const MachineState = {
    BOOTING: 'booting',
    BUSY: 'busy',
    IDLE: 'idle',
    SCHED_IDLE: 'schedIdle',
    SLEEPING: 'sleeping',
    HEATING: 'heating',
    PREHEATING: 'preheating',
    ESPRESSO: 'espresso',
    HOT_WATER: 'hotWater',
    FLUSH: 'flush',
    STEAM: 'steam',
    STEAM_RINSE: 'steamRinse',
    SKIP_STEP: 'skipStep',
    CLEANING: 'cleaning',
    DESCALING: 'descaling',
    CALIBRATION: 'calibration',
    SELF_TEST: 'selfTest',
    AIR_PURGE: 'airPurge',
    NEEDS_WATER: 'needsWater',
    ERROR: 'error',
    FW_UPGRADE: 'fwUpgrade',
    READY: 'ready', // Note: Not in the official API doc, but used in app.js for shot completion logic
};

export let reconnectingWebSocket = null; // Exporting for app.js access
export let currentMachineState = null;
let previousMachineState = null;
const scaleSocketSlot = createSocketSlot('scale');
const calibratedSteamSamples = createScaleSampleBuffer();
let calibratedSteamSamplingEnabled = false;

export function setCalibratedSteamSampling(enabled) {
    const next = enabled === true;
    if (calibratedSteamSamplingEnabled === next) return;
    calibratedSteamSamplingEnabled = next;
    calibratedSteamSamples.clear();
}

export function getCalibratedSteamSamples() {
    return calibratedSteamSamples.read();
}

let sensorSnapshotWebSocket = null;
let sensorSnapshotWebSocketId = null; // sensor `id` the open socket is bound to
let displayWebSocket = null;
let displayWebSocketReady = false;
let pendingDisplayCommand = null;
// setBrightness is held apart so a later wake-lock/other command cannot displace it.
let pendingBrightnessCommand = null;
// Latest DisplayState frame from ws/v1/display. Null until the socket delivers
// its first snapshot.
let lastDisplayState = null;
const displayListeners = new Set();
/** Last DisplayState REA pushed, or null before the first frame. */
export function getLastDisplayState() {
    return lastDisplayState;
}
// Brightness to return to on wake, captured just before we dim.
let brightnessBeforeDim = null;
// The level the last restoreDisplay() sent. A dim that follows before the display
// socket reports it back would otherwise find only the saver level in lastDisplayState.
let lastRestoredBrightness = null;
let updateWebSocket = null;
let updateWebSocketReady = false;

// Local cache for current shot settings, initialized with default values and correct types
let currentShotSettings = {
    steamSetting: 0, // integer
    targetSteamTemp: 0, // integer
    targetSteamDuration: 0, // integer
    targetHotWaterTemp: 0, // integer
    targetHotWaterVolume: 0, // integer
    targetHotWaterDuration: 0, // integer
    targetShotVolume: 0, // integer
    groupTemp: 0.0, // number (float/double)
};

// A firmware flash owns the DE1's BLE radio for 10+ minutes: ~29,000 16-byte
// writeWithResponse round-trips, unpaced. GET /machine/settings is nine MMR
// reads, and MMR is gated behind the firmware (firmware_mmr_gate.dart), so each
// one sits in the BLE queue until the flash ends — in reaprime's log the whole
// batch was released at once at the moment the queue faulted and the upload
// died. Whether they caused that fault or merely rode along with it, a settings
// refresh nobody asked for is not worth putting in that queue.
//
// Serving the cache is enough because a flash cannot change these values, and
// only a REFRESH is skipped: with no cache at all the fetch still runs, so a
// first read is never broken by this.
let firmwareFlashInFlight = false;

/** Hold MMR-backed reads while the DE1 is being flashed. */
export function setFirmwareFlashInFlight(value) {
    firmwareFlashInFlight = !!value;
}

// Caching for DE1 settings to avoid multiple API calls
const de1SettingsCache = {
    data: null,
    timestamp: null,
    TTL: 60000,
    inFlight: null,
    generation: 0
};

// Caching for DE1 advanced settings to improve performance when navigating to settings page
const de1AdvancedSettingsCache = {
    data: null,
    timestamp: null,
    TTL: 40000,
    inFlight: null,
    generation: 0
};
const reatsettingscache = {
    data: null,
    timestamp: null,
    TTL: 40000,
    inFlight: null,
    generation: 0
};


// True once a shotSettings frame has actually landed. sendShotSettings posts the
// WHOLE cache, so posting before the first frame would write the all-zero
// initializer above onto the machine.
let shotSettingsSeen = false;

export function updateShotSettingsCache(newSettings) {
    if (newSettings) {
        currentShotSettings = { ...currentShotSettings, ...newSettings };
        shotSettingsSeen = true;
        logger.debug('Shot settings cache updated:', currentShotSettings);
    }
}

export async function getDevices() {
    return dedupedGet('devices', async () => {
        const response = await fetch(`${API_BASE_URL}/devices`);
        if (!response.ok) {
            throw new Error('Failed to get devices');
        }
        return response.json();
    });
}

export async function getScaleInfo() {
    const response = await fetch(`${API_BASE_URL}/scale/info`);
    if (!response.ok) {
        const error = new Error(`Failed to get scale info (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return response.json();
}

/** Connected scale inventory, including the host-owned connection role. */
export async function getScaleDevices() {
    const devices = await getDevices();
    return Array.isArray(devices) ? devices.filter(device => device?.type === 'scale') : [];
}

// ── Connected grinder ───────────────────────────────────────────────────────
// Runtime device, separate from the persisted /grinders catalogue. 503 means none is
// connected, which is a normal answer here, not an error.

/** Grinder devices Decaid knows about (connected or found by a scan). */
export async function getGrinderDevices() {
    const devices = await getDevices();
    return Array.isArray(devices) ? devices.filter(device => device?.type === 'grinder') : [];
}

/** GET /grinder/info -> { deviceId, capabilities, observations?, controls?, surfaces? }, or null. */
export async function getGrinderInfo() {
    return dedupedGet('grinder/info', async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/grinder/info`);
            return response.ok ? await response.json() : null;
        } catch (error) {
            logger.debug('Grinder info unavailable:', error);
            return null;
        }
    });
}

/** PUT /devices/disconnect. Throws when Decaid refuses. */
export async function disconnectDevice(deviceId) {
    const response = await fetch(`${API_BASE_URL}/devices/disconnect?deviceId=${encodeURIComponent(deviceId)}`, { method: 'PUT' });
    if (!response.ok) throw new Error(`Failed to disconnect device ${deviceId}`);
}

// ── Sensors (Bengle milk probe et al.) ──────────────────────────────────────
// GET /api/v1/sensors lists devices currently registered on the sensor bus
// (e.g. a Bengle's onboard milk probe, auto-registered by reaprime's
// BengleProbeBridge while it is physically attached). Each entry is
// `{ id, info: { name, vendor, data: DataChannel[], commands } }` — note the
// wire key is `info.data`, not `info.dataChannels` as rest_v1.yml's
// SensorManifest schema states; the schema is stale here, confirmed against
// reaprime's SensorInfo.toJson(). Returns [] (not a throw) on any failure so
// callers can poll this without special-casing errors.
export async function getSensors() {
    return dedupedGet('sensors', async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/sensors`);
            if (!response.ok) {
                logger.warn(`Failed to get sensors (status ${response.status})`);
                return [];
            }
            return await response.json();
        } catch (error) {
            logger.warn('Error fetching sensors:', error);
            return [];
        }
    });
}

// How long we are willing to hold a caller on a scan before answering from the
// device list instead. A scan window is ~15 s (reaprime's own scan reports),
// and the connect attempt that follows is what stretched one call to 41.6 s in
// the field. 20 s clears a normal scan, so the usual path still returns the
// real post-scan list; only the pathological one gets cut short.
const SCAN_RESPONSE_BUDGET_MS = 20000;

/**
 * Ask REA to scan (and connect). Bounded: the endpoint takes its slow branch for
 * us — `quick` defaults false and `connect` defaults TRUE (devices_handler.dart:217),
 * so it holds the response open for the whole scan AND the connect that follows.
 * One such call blocked 41.6 s in reaprime's log while our reconnect path sat on it.
 *
 * Aborting only drops OUR read: the handler awaits a plain future, so the scan and
 * connect carry on server-side and land on the devices socket either way. What we
 * give up by timing out is the freshness of the returned list, so fall back to the
 * device list as it stands — which the scan has been updating all along.
 */
export async function scanForDevices({ timeoutMs = SCAN_RESPONSE_BUDGET_MS, connect = true } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const query = connect ? '' : '?connect=false';
        const response = await fetch(`${API_BASE_URL}/devices/scan${query}`, { signal: controller.signal });
        if (!response.ok) {
            throw new Error('Failed to scan for devices');
        }
        return await response.json();
    } catch (error) {
        if (error.name !== 'AbortError') throw error;
        logger.warn(`Device scan still open after ${timeoutMs} ms — answering from the device list; the scan continues in REA.`);
        return getDevices();
    } finally {
        clearTimeout(timer);
    }
}

export async function reconnectDevice(deviceId) {
    try {
        logger.info(`Attempting to reconnect to device: ${deviceId}`);
        if (!deviceId||deviceId==null) {
            logger.warn('No device ID provided for reconnection attempt.');
            return;
            
        }
        const response = await fetch(`${API_BASE_URL}/devices/connect?deviceId=${deviceId}`, {
            method: 'PUT',
        });
        if (!response.ok) {
            throw new Error(`Failed to send reconnect request for device ${deviceId}`);
        }
        logger.info(`Successfully sent reconnect request for device: ${deviceId}`);
    } catch (error) {
        logger.error(`Error during device reconnection attempt for ${deviceId}:`, error);
    }
}





export async function connectScaleDevice() {
    try {
        logger.info('Attempting to connect to scale...');
        const response = await fetch(`${API_BASE_URL}/devices/scan?connect=true`, {
            method: 'GET',
        });
        if (!response.ok) {
            logger.error(`Failed to send connect request for scale: ${response.statusText}`);
            return response.json();
            
        }
        logger.info('Successfully sent connect request for scale.');
         return response.json();
    } catch (error) {
        logger.error('Error during scale connection attempt:', error);
        throw error;
    }
}





export async function tareScale() {
    try {
        logger.info('Taring scale...');
        const response = await fetch(`${API_BASE_URL}/scale/tare`, {
            method: 'PUT',
        });
        if (!response.ok) {
            throw new Error(`Failed to tare scale: ${response.statusText}`);
        }
        logger.info('Successfully tared scale.');
    } catch (error) {
        logger.error('Error taring scale:', error);
        throw error;
    }
}

// Close-before-open. app.js re-opens these sockets after a machine power-cycle to
// force reaprime to re-bind them to the live De1 (resyncMachineSockets); the slot
// guarantees the old socket is closed and silenced first, so a resync cannot leak
// a socket or double-deliver frames.
const snapshotSocketSlot = createSocketSlot('machine snapshot');
const shotSettingsSocketSlot = createSocketSlot('shot settings');

// The firmware settles + averages for ~15 s per step, so the PUT only
// stages the command; the wizard polls the state register until the step
// leaves its busy phase.
const CAL_POLL_INTERVAL_MS = 500;
const CAL_POLL_TIMEOUT_MS = 60000;

// An abort lands while a run is still polling. Firmware-side an aborted
// step just drops back to idle, which is indistinguishable from a clean
// finish, so the poll loop reads this flag instead of guessing.
let calAbortRequested = false;

/**
 * Read the Bengle load-cell calibration state register (Bengle only;
 * 404 elsewhere).
 * @returns {Promise<object>} ScaleCalibrationState — `{step, detectedCell,
 *   subState, secondsRemaining, status}`.
 */
export async function getScaleCalibrationState() {
    const response = await fetch(`${API_BASE_URL}/machine/scaleCalibration`);
    if (!response.ok) {
        throw new Error(`Failed to read scale calibration state. Status: ${response.status}`);
    }
    return await response.json();
}

/** GET /machine/capabilities -> string[]; empty on a plain DE1. */
export async function getMachineCapabilities() {
    const response = await fetch(`${API_BASE_URL}/machine/capabilities`);
    if (!response.ok) throw new Error(`Failed to read machine capabilities. Status: ${response.status}`);
    const { capabilities } = await response.json();
    return Array.isArray(capabilities) ? capabilities : [];
}

/** GET /machine/pistonPurge -> { required, cause, stage, lastResult }. 404 when unsupported. */
export async function getPistonPurgeStatus() {
    const response = await fetch(`${API_BASE_URL}/machine/pistonPurge`);
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw Object.assign(new Error(`Failed to read pump purge status. Status: ${response.status}`), { status: response.status, detail });
    }
    return await response.json();
}

async function pollScaleCalibration(command) {
    // ponytail: loaded on demand. Load-cell calibration is a Bengle-only
    // Settings flow, so its helpers have no business on the boot graph.
    const { classifyCalState } = await import('./loadcell-cal.js');
    const deadline = Date.now() + CAL_POLL_TIMEOUT_MS;
    for (;;) {
        await new Promise((resolve) => setTimeout(resolve, CAL_POLL_INTERVAL_MS));
        if (calAbortRequested) return { success: false, message: 'aborted', state: null };
        let state;
        try {
            state = await getScaleCalibrationState();
        } catch (error) {
            // The firmware keeps calibrating regardless; a dropped MMR read
            // must not fail a step that is still running. Retry until the
            // deadline and only then give up.
            if (Date.now() > deadline) {
                return { success: false, message: error.message, state: null };
            }
            logger.warn('Scale calibration poll read failed, retrying:', error);
            continue;
        }
        const verdict = classifyCalState(state, command === 'latch');
        if (!verdict.busy) return { success: verdict.done, message: verdict.error, state };
        if (Date.now() > deadline) {
            return { success: false, message: 'Calibration timed out', state };
        }
    }
}

/**
 * Drive one step of the Bengle integrated-scale two-point load-cell
 * calibration (Bengle machines only; 404 elsewhere).
 *
 * Wraps PUT /api/v1/machine/scaleCalibration, which answers 202 as soon as
 * the command is staged (409 when the machine is busy or a shot is
 * running). zero/latch then poll GET /api/v1/machine/scaleCalibration until
 * the firmware finishes the step (~15 s), so the returned promise still
 * resolves once per completed step.
 * @param {'zero'|'latch'|'abort'} command
 * @param {number} [grams] known reference mass — required for 'latch'.
 * @returns {Promise<{success: boolean, message?: string, state: object|null}>}
 */
export async function calibrateScale(command, grams) {
    try {
        logger.info(`Scale calibration: ${command}${grams != null ? ` @ ${grams}g` : ''}`);
        if (command === 'abort') calAbortRequested = true;
        else calAbortRequested = false;
        const { buildCalibrateBody } = await import('./loadcell-cal.js');
        const response = await fetch(`${API_BASE_URL}/machine/scaleCalibration`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildCalibrateBody(command, grams)),
        });
        // 409 = staged nothing (machine busy / shot in progress), body carries the reason.
        if (response.status === 409) {
            const rejected = await response.json().catch(() => null);
            return {
                success: false,
                message: rejected?.reason || 'Machine busy',
                state: rejected?.state || null,
            };
        }
        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`Scale calibration (${command}) failed. Status: ${response.status}, Body: ${errorBody}`);
        }
        const accepted = await response.json().catch(() => null);
        if (command === 'abort') return { success: true, state: accepted?.state || null };
        return await pollScaleCalibration(command);
    } catch (error) {
        logger.error('Error calibrating scale:', error);
        throw error;
    }
}

/**
 * Read one DE1 sensor calibration (temperature | pressure | flow).
 * The stored calibration is in `measuredValue`; `de1ReportedValue` is 1.0
 * for the ratiometric targets (flow, pressure) and 0.0 for temperature.
 * @param {'temperature'|'pressure'|'flow'} target
 * @param {'current'|'factory'} [source] 'factory' reads the factory values,
 *   which is how the page offers a reset without a dedicated endpoint.
 * @returns {Promise<{target: string, source: string, de1ReportedValue: number, measuredValue: number}>}
 */
export async function getSensorCalibration(target, source = 'current') {
    const response = await fetch(`${API_BASE_URL}/machine/calibration/${target}?source=${source}`);
    if (!response.ok) {
        throw new Error(`Failed to read ${target} calibration. Status: ${response.status}`);
    }
    return await response.json();
}

/**
 * Write a sensor calibration CORRECTION — not an absolute set. The firmware
 * folds it into the value it already holds: flow/pressure multiply the
 * stored calibration by measuredValue/de1ReportedValue, temperature adds the
 * difference. Writing the same pair twice therefore corrects twice; see
 * absoluteSetCorrection() in sensor-cal.js for the read-then-write form that
 * lands on a value exactly.
 *
 * 202 means the machine acknowledged the BLE write, 504 that it never did.
 * The ack is the write ack, not a settled read, so callers re-read the
 * calibration rather than assume the new value.
 * @param {'temperature'|'pressure'|'flow'} target
 * @param {number} de1ReportedValue what the machine reported
 * @param {number} measuredValue what the reference instrument measured
 */
export async function setSensorCalibration(target, de1ReportedValue, measuredValue) {
    logger.info(`Sensor calibration ${target}: reported ${de1ReportedValue}, measured ${measuredValue}`);
    const response = await fetch(`${API_BASE_URL}/machine/calibration/${target}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ de1ReportedValue, measuredValue }),
    });
    if (response.status === 504) {
        throw new Error('The machine did not acknowledge the calibration write');
    }
    if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        throw new Error(errorBody?.error || `Calibration write failed. Status: ${response.status}`);
    }
}

// The DE1's flow-estimation calibration (MMR calFlowEst), at
// /machine/calibration — NOT the per-sensor /machine/calibration/{target}
// above. Unlike those, this one is an ABSOLUTE set: POSTing 1.0 twice lands
// on 1.0 twice. Decaid accepts 0.13–2.0 and answers 202 once the write is
// queued, so callers re-read rather than assume.

/** @returns {Promise<{flowMultiplier: number}>} */
export async function getMachineCalibration() {
    const response = await fetch(`${API_BASE_URL}/machine/calibration`);
    if (!response.ok) {
        throw new Error(`Failed to read flow calibration. Status: ${response.status}`);
    }
    return await response.json();
}

/** @param {number} flowMultiplier absolute value, 0.13–2.0 */
export async function setMachineCalibration(flowMultiplier) {
    logger.info(`Flow estimation calibration: set ${flowMultiplier}`);
    const response = await fetch(`${API_BASE_URL}/machine/calibration`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ flowMultiplier }),
    });
    if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        throw new Error(errorBody?.error || `Flow calibration write failed. Status: ${response.status}`);
    }
}

// Last machine snapshot frame seen on the singleton snapshot socket. Null
// until the first frame lands (machine asleep, or nothing connected).
let lastMachineSnapshot = null;
let lastMachineSnapshotAt = null;

/** @returns {object|null} the most recent MachineSnapshot frame. */
export function getLastMachineSnapshot() {
    return lastMachineSnapshot;
}

/** @returns {number|null} milliseconds since the last frame, or null before the first one. */
export function getMachineSnapshotAge() {
    return lastMachineSnapshotAt === null ? null : Date.now() - lastMachineSnapshotAt;
}

/**
 * Make sure *something* is streaming machine snapshots, so pages that only
 * read the cache (the sensor calibration goal column) still get frames.
 *
 * Booting straight onto a sub-page skips initMainPageOnce(), and with it the
 * only call that opens this socket — see app.js. This opens it with a no-op
 * handler when nobody owns it yet; a later main-page init replaces the slot
 * with the real handler, since the slot closes before it opens.
 */
export function ensureMachineSnapshotSocket() {
    if (reconnectingWebSocket) return;
    logger.info('No machine snapshot socket yet — opening one for the cached snapshot.');
    connectWebSocket(() => {}, () => {});
}

export function connectWebSocket(onData, onReconnect) {
    reconnectingWebSocket = snapshotSocketSlot.replace(() => new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/machine/snapshot`, [], { ...RECONNECT_POLICY.critical }));

    reconnectingWebSocket.onopen = () => {
        logger.info('WebSocket (re)connected.');
        ui.updateMachineStatus({ status: "Connecting..." }); // Show a temporary status
        if (onReconnect) {
            onReconnect(); // Trigger the logic in app.js
        }
        logger.debug('DE1 WebSocket re-opened. Status set to Connected.'); // Added debug log
    };

    reconnectingWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            // logger.info('Raw WebSocket data:', data);
            
            // Handle both cases: data.state could be a string or an object with .state property
            const stateValue = typeof data.state === 'object' ? data.state.state : data.state;
            // logger.info('Extracted state value:', stateValue);
            
            previousMachineState = currentMachineState;
            currentMachineState = stateValue;
            if (previousMachineState === 'espresso' && stateValue !== 'espresso') {
                espressoEndedAt = Date.now();
                // A profile switch asked for during the shot was held rather than
                // written into the frames the machine was running. It can go out now.
                document.dispatchEvent(new Event('streamline:espresso-end'));
            }
            // Plugin overlays that asked for it close when a shot starts (see `closeOnShot`).
            if (stateValue === 'espresso' && previousMachineState !== 'espresso') document.dispatchEvent(new Event('streamline:espresso-start'));
            // Keep the last frame so pages that need a live reading (the
            // sensor calibration capture) can take one without opening a
            // second socket -- this one is a process-wide singleton.
            lastMachineSnapshot = data;
            lastMachineSnapshotAt = Date.now();
            // logger.info('Current state after assignment:', currentMachineState);
            
            // Brightness follows the machine's confirmed state. See
            // deriveDisplayAction() for why 'error' has to release the dim.
            const displayAction = deriveDisplayAction(previousMachineState, currentMachineState);
            // Suppressed = a foreground op (firmware flash) is the reason the
            // machine slept. Skip the dim; the 'restore' side still runs.
            if (displayAction === 'dim' && !isScreensaverSuppressed()) {
                logger.info(`Machine state changed to ${currentMachineState}. Dimming display.`);
                dimDisplay();
            } else if (displayAction === 'restore') {
                logger.info(`Machine state changed to ${currentMachineState}. Restoring display.`);
                restoreDisplay();
            }
            
            onData(data);
        } catch (error) {
            logger.error('Error parsing WebSocket message:', error);
        }
    };

    reconnectingWebSocket.onclose = () => {
        logger.info('WebSocket disconnected. Attempting to reconnect...');
        ui.updateMachineStatus({ status: "Disconnected" });
    };

    reconnectingWebSocket.onerror = (error) => {
        logger.error('WebSocket error:', error);
        ui.updateMachineStatus({ status: "Disconnected" }); // Ensure this is present
    };

    reconnectingWebSocket.onreconnect = null;
}

const addressedScaleSocketSlot = createSocketSlot('addressed scale snapshot');

/** Stream raw snapshots for one explicitly selected scale (primary or auxiliary). */
export function connectAddressedScaleWebSocket(deviceId, onData, onReconnect, onDisconnect) {
    return openAddressedScaleSocket(addressedScaleSocketSlot, deviceId, onData, onReconnect, onDisconnect);
}

function openAddressedScaleSocket(slot, deviceId, onData, onReconnect, onDisconnect) {
    if (!String(deviceId || '').trim()) throw new Error('Invalid scale selection');
    const socket = slot.replace(() => new ReconnectingWebSocket(
        `${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/scales/${encodeURIComponent(String(deviceId))}/snapshot`,
        [],
        { ...RECONNECT_POLICY.standard },
    ));
    socket.onopen = () => onReconnect?.();
    socket.onmessage = event => {
        try {
            const data = JSON.parse(event.data);
            if (data?.status === 'connected') onReconnect?.();
            else if (data?.status === 'disconnected') onDisconnect?.();
            else if (!data?.error) onData?.(data);
        } catch (error) {
            logger.warn('Error parsing addressed scale snapshot:', error);
        }
    };
    socket.onerror = error => logger.warn('Addressed scale snapshot error:', error);
    socket.onclose = () => onDisconnect?.();
    socket.onreconnect = null;
    return socket;
}

export function closeAddressedScaleWebSocket() {
    addressedScaleSocketSlot.close();
}

const scaleBatterySocketSlots = new Map();

export function syncScaleBatteryWebSockets(deviceIds, onBattery) {
    const wanted = new Set(deviceIds.map(String).filter(id => id.trim()));
    for (const [id, slot] of scaleBatterySocketSlots) {
        if (wanted.has(id)) continue;
        slot.close();
        scaleBatterySocketSlots.delete(id);
    }
    for (const id of wanted) {
        if (scaleBatterySocketSlots.has(id)) continue;
        const slot = createSocketSlot(`scale ${id} battery`);
        scaleBatterySocketSlots.set(id, slot);
        openAddressedScaleSocket(slot, id, data => {
            if (Number.isFinite(data?.batteryLevel)) onBattery(id, data.batteryLevel);
        });
    }
}

export function connectScaleWebSocket(onData, onReconnect, onDisconnect) {
    calibratedSteamSamples.clear();
    // The slot silences the previous socket before closing it, so a deliberate
    // replace (settings wizard takeover/release, post-scan reopen) never fires the
    // old owner's onDisconnect. Genuine drops still reach onclose below.
    const scaleWebSocket = scaleSocketSlot.replace(() => new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/scale/snapshot`, [], { ...RECONNECT_POLICY.standard }));

    scaleWebSocket.onopen = () => {
        calibratedSteamSamples.clear();
        logger.info('Scale WebSocket (re)connected.');
        // Socket-open is not scale-connected: onReconnect fires only from the
        // server's {"status":"connected"} frame below (replayed on open).
    };

    scaleWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.status === 'disconnected') {
                calibratedSteamSamples.clear();
                logger.info('Scale disconnected (server status frame).');
                if (onDisconnect) onDisconnect();
            } else if (data.status === 'connected') {
                calibratedSteamSamples.clear();
                logger.info('Scale connected (server status frame).');
                if (onReconnect) onReconnect();
            } else {
                if (calibratedSteamSamplingEnabled) calibratedSteamSamples.push(data);
                onData(data);
            }
        } catch (error) {
            logger.error('Error parsing scale WebSocket message:', error);
        }
    };

    scaleWebSocket.onclose = () => {
        calibratedSteamSamples.clear();
        logger.info('Scale WebSocket disconnected.');
        if (onDisconnect) {
            onDisconnect();
        }
    };

    scaleWebSocket.onerror = (error) => {
        logger.error('Scale WebSocket error:', error);
    };

    scaleWebSocket.onreconnect = null;
}

// ── Generic per-sensor snapshot (Bengle milk probe today) ───────────────────
// ws/v1/sensors/<id>/snapshot streams whatever the sensor's own `data` map
// looks like — for the Bengle milk probe that is `{ timestamp, temperature }`
// (BengleMilkProbe in reaprime), not the `{ id, values }` SensorSnapshot shape
// rest_v1.yml documents. The id is only valid while reaprime has that sensor
// registered (see getSensors()); a probe that later detaches is not reflected
// by the socket closing, only by no further frames arriving, so callers must
// re-poll getSensors() and treat a stale/missing id as absence themselves.
export function connectSensorSnapshotWebSocket(sensorId, onData) {
    if (sensorSnapshotWebSocket && sensorSnapshotWebSocketId === sensorId) {
        return; // already bound to this sensor
    }
    if (sensorSnapshotWebSocket) {
        logger.info('Closing existing sensor snapshot WebSocket before opening a new one.');
        sensorSnapshotWebSocket.close();
    }

    sensorSnapshotWebSocketId = sensorId;
    sensorSnapshotWebSocket = new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/sensors/${sensorId}/snapshot`, [], { ...RECONNECT_POLICY.background });

    sensorSnapshotWebSocket.onmessage = (event) => {
        try {
            onData(JSON.parse(event.data));
        } catch (error) {
            logger.error('Error parsing sensor snapshot WebSocket message:', error);
        }
    };

    sensorSnapshotWebSocket.onerror = (error) => {
        logger.error('Sensor snapshot WebSocket error:', error);
    };

    sensorSnapshotWebSocket.onreconnect = null;
}

/** Close and clear the sensor snapshot socket (no matching sensor found). */
export function closeSensorSnapshotWebSocket() {
    if (sensorSnapshotWebSocket) {
        sensorSnapshotWebSocket.close();
    }
    sensorSnapshotWebSocket = null;
    sensorSnapshotWebSocketId = null;
}

export function connectShotSettingsWebSocket(onData) {
    const shotSettingsWebSocket = shotSettingsSocketSlot.replace(() => new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/machine/shotSettings`, [], { ...RECONNECT_POLICY.standard }));

    shotSettingsWebSocket.onopen = () => {
        logger.info('Shot Settings WebSocket connected');
    };

    shotSettingsWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            onData(data);
            logger.info('shotsettings data',data);
        } catch (error) {
            logger.error('Error parsing Shot Settings WebSocket message:', error);
        }
    };

    shotSettingsWebSocket.onclose = () => {
        logger.info('Shot Settings WebSocket disconnected. Attempting to reconnect...');
    };

    shotSettingsWebSocket.onerror = (error) => {
        logger.error('Shot Settings WebSocket error:', error);
    };
}

// Water tank feed (ws/v1/machine/waterLevels). Bound to a De1 *instance* on the
// server (de1handler.dart `_withDe1Ws`), so app.js re-opens it after a machine
// power-cycle; the slot closes and silences the previous socket first.
const waterLevelSocketSlot = createSocketSlot('water level');

export function connectWaterLevelsWebSocket(onData) {
    const socket = waterLevelSocketSlot.replace(() => new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/machine/waterLevels`, [], { ...RECONNECT_POLICY.standard }));

    socket.onopen = () => {
        logger.info('Water tank WebSocket connection established.');
    };

    socket.onmessage = (event) => {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch (error) {
            logger.error('Error parsing water level data:', error);
            return;
        }
        try {
            onData(data);
        } catch (error) {
            logger.error('Error handling water level data:', error);
        }
    };

    socket.onclose = (event) => {
        logger.info('Water tank WebSocket connection closed.', event && event.reason);
    };

    socket.onerror = () => {
        logger.error('Water tank WebSocket error. See library logs for details.');
    };

    return socket;
}

// ShotState feed (ws/v1/machine/shotState): shot phase + decision frames from
// Rea's shot sequencer. The server replays the latest frame on connect and the
// socket is not gated on a connected machine — attach once and keep it open.
export function connectShotStateWebSocket(onData) {
    const shotStateWebSocket = new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/machine/shotState`, [], { ...RECONNECT_POLICY.standard });

    shotStateWebSocket.onopen = () => {
        logger.info('Shot State WebSocket connected');
    };

    shotStateWebSocket.onmessage = (event) => {
        try {
            onData(JSON.parse(event.data));
        } catch (error) {
            logger.error('Error parsing Shot State WebSocket message:', error);
        }
    };

    shotStateWebSocket.onclose = () => {
        logger.info('Shot State WebSocket disconnected. Attempting to reconnect...');
    };

    shotStateWebSocket.onerror = (error) => {
        logger.error('Shot State WebSocket error:', error);
    };
}

// A plugin's own websocket used only as "something changed": `onPush` runs for
// every message, whatever its body. One socket per plugin, closed before it is
// replaced, and reconnecting with a growing wait while the plugin is away.
const pluginPushSlots = new Map();

// `onOpen(firstOpen)` fires on every open, so a caller can catch up on what was
// pushed while the socket was down -- Decaid pushes only to the sockets open at
// the time. The cap is 5 s, not a minute: the plugin runs on the same tablet and
// a reload takes seconds, so a long wait only hides its changes (issue #174).
export function connectPluginPush(pluginId, endpoint, onPush, onOpen) {
    let slot = pluginPushSlots.get(pluginId);
    if (!slot) {
        slot = createSocketSlot(`plugin ${pluginId} push`);
        pluginPushSlots.set(pluginId, slot);
    }
    return slot.replace(() => {
        const socket = new ReconnectingWebSocket(
            `${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(endpoint)}`,
            [], { ...RECONNECT_POLICY.background, maxReconnectInterval: 5000 });
        let opened = false;
        socket.onopen = () => {
            const firstOpen = !opened;
            opened = true;
            try { onOpen?.(firstOpen); } catch (error) { logger.warn('Plugin push open handler failed:', error); }
        };
        socket.onmessage = (event) => { try { onPush(event?.data); } catch (error) { logger.warn('Plugin push handler failed:', error); } };
        return socket;
    });
}

export function closePluginPush(pluginId) {
    const slot = pluginPushSlots.get(pluginId);
    if (!slot) return;
    slot.close();
    pluginPushSlots.delete(pluginId);
}

export function connectTimeToReadyWebSocket(onData) {
    const timeToReadyWebSocket = new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/plugins/time-to-ready.reaplugin/timeToReady`, [], { ...RECONNECT_POLICY.standard });

    timeToReadyWebSocket.onopen = () => {
        logger.info('Time-to-ready WebSocket connected');
    };

    timeToReadyWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            onData(data);
        } catch (error) {
            logger.error('Error parsing time-to-ready WebSocket message:', error);
        }
    };

    timeToReadyWebSocket.onclose = () => {
        logger.info('Time-to-ready WebSocket disconnected. Attempting to reconnect...');
    };

    timeToReadyWebSocket.onerror = (error) => {
        logger.error('Time-to-ready WebSocket error:', error);
    };
}

let profileGeneratedWebSocket = null;

export function connectProfileGeneratedWebSocket(onData) {
    if (profileGeneratedWebSocket) return profileGeneratedWebSocket;
    profileGeneratedWebSocket = new ReconnectingWebSocket(
        `${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/plugins/decent-profile.reaplugin/profileGenerated`,
        [],
        { ...RECONNECT_POLICY.background, debug: false }
    );

    profileGeneratedWebSocket.onopen = () => {
        logger.info('profileGenerated WebSocket connected');
    };

    profileGeneratedWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            onData(data);
        } catch (error) {
            logger.error('Error parsing profileGenerated WebSocket message:', error);
        }
    };

    profileGeneratedWebSocket.onclose = () => {
        logger.info('profileGenerated WebSocket disconnected. Attempting to reconnect...');
    };

    profileGeneratedWebSocket.onerror = (error) => {
        logger.error('profileGenerated WebSocket error:', error);
    };

    return profileGeneratedWebSocket;
}

let deviceWebSocket = null; // Module-level variable to track device WebSocket connection
// Latest devices frame, so a late subscriber (e.g. Settings opened after boot)
// is current at once instead of waiting for the next message.
let lastDeviceData = null;
let deviceLastErrorTimestamp = null;
const deviceDataListeners = new Set();
const deviceReconnectListeners = new Set();
const deviceDisconnectListeners = new Set();
const deviceErrorListeners = new Set();

export function subscribeMachineConnectionChanges(listener) {
    return subscribeConnectionChanges('machine', listener);
}

/** Fires when the set of connected grinders changes (a connect, a disconnect, a swap). */
export function subscribeGrinderConnectionChanges(listener) {
    return subscribeConnectionChanges('grinder', listener);
}

function subscribeConnectionChanges(type, listener) {
    const identity = data => JSON.stringify((data?.devices || []).filter(device => device.type === type && device.state === 'connected').map(device => device.id).sort());
    let previous = identity(lastDeviceData);
    const onData = data => {
        if (!Array.isArray(data?.devices)) return;
        const next = identity(data);
        if (next !== previous) { previous = next; listener(); }
    };
    const onDisconnect = () => { previous = 'disconnected'; listener(); };
    deviceDataListeners.add(onData);
    deviceDisconnectListeners.add(onDisconnect);
    return () => { deviceDataListeners.delete(onData); deviceDisconnectListeners.delete(onDisconnect); };
}

export function connectDeviceWebSocket(onData, onReconnect, onDisconnect, onError) {
    // Every caller is a subscriber (mirrors connectDisplayWebSocket). This used to
    // close and replace the whole connection per call, so app.js connecting at boot
    // then Settings connecting again on first open silently evicted app.js's
    // callback -- machineLink's onLinkUp (and therefore setMachineModel) never fired
    // again for the rest of the session, so a live machine swap left Bengle-only UI
    // (e.g. the header cup-warmer button) stuck showing the old machine's gate.
    if (onData) {
        deviceDataListeners.add(onData);
        if (lastDeviceData) onData(lastDeviceData);
    }
    if (onReconnect) deviceReconnectListeners.add(onReconnect);
    if (onDisconnect) deviceDisconnectListeners.add(onDisconnect);
    if (onError) deviceErrorListeners.add(onError);

    if (deviceWebSocket && deviceWebSocket.readyState < WebSocket.CLOSING) {
        logger.info('Device WebSocket already active');
        return;
    }

    deviceWebSocket = new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/devices`, [], { ...RECONNECT_POLICY.critical });

    deviceWebSocket.onopen = () => {
        logger.info('Device WebSocket (re)connected.');
        deviceReconnectListeners.forEach((fn) => {
            try { fn(); } catch (e) { logger.error('Device reconnect listener failed:', e); }
        });
    };

    deviceWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (Array.isArray(data.devices)) lastDeviceData = data;
            const err = data.connectionStatus?.error;
            deviceDataListeners.forEach((fn) => {
                try { fn(data); } catch (e) { logger.error('Device data listener failed:', e); }
            });
            // Errors dispatch AFTER the data listeners, not before: a subscriber
            // that judges an error against live device state (app.js's
            // machineLink) has to see THIS frame's device list, or it would rule
            // on the previous one and suppress a genuine drop.
            if (err && err.timestamp !== deviceLastErrorTimestamp) {
                deviceLastErrorTimestamp = err.timestamp;
                logger.warn(`Device connection error: ${err.kind ?? 'unknown'} ${err.deviceId ?? err.deviceName ?? '-'}: ${err.message ?? ''}`);
                deviceErrorListeners.forEach((fn) => {
                    try { fn(err); } catch (e) { logger.error('Device error listener failed:', e); }
                });
            }
            logger.debug('Device data:', data);
        } catch (error) {
            logger.error('Error parsing Device WebSocket message:', error);
        }
    };

    deviceWebSocket.onclose = () => {
        logger.info('Device WebSocket disconnected.');
        deviceDisconnectListeners.forEach((fn) => {
            try { fn(); } catch (e) { logger.error('Device disconnect listener failed:', e); }
        });
    };

    deviceWebSocket.onerror = (error) => {
        logger.error('Device WebSocket error:', error);
    };

    deviceWebSocket.onreconnect = null;
}

/**
 * Send a command to the devices WebSocket channel
 * @param {Object} command - The command payload
 * @param {string} command.command - The command type: 'scan', 'connect', or 'disconnect'
 * @param {string} [command.deviceId] - Device identifier (required for connect/disconnect)
 * @param {boolean} [command.connect] - Whether to auto-connect discovered devices (scan only)
 * @param {boolean} [command.quick] - Fire-and-forget scan without waiting for results (scan only)
 */
export function sendDeviceCommand(command) {
    if (!deviceWebSocket || deviceWebSocket.readyState !== WebSocket.OPEN) {
        logger.error('Device WebSocket is not connected. Cannot send command.');
        throw new Error('Device WebSocket is not connected. Cannot send command.');
    }

    try {
        deviceWebSocket.send(JSON.stringify(command));
        logger.info('Device command sent:', command);
    } catch (error) {
        logger.error('Error sending device command:', error);
        throw error;
    }
}

/**
 * Waits for the DeviceConnectResult that reaprime sends over the devices
 * WebSocket after a 'connect' command (reaprime #591). The channel is a
 * broadcast with no request id, so the result is matched by deviceId +
 * operation. Resolves null if nothing matches within timeoutMs (WS drop) --
 * a real server-side timeout still arrives as its own outcome: 'timedOut'.
 */
export function awaitDeviceConnectResult(deviceId, timeoutMs = 20000) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            deviceDataListeners.delete(listener);
            clearTimeout(timer);
            resolve(result);
        };
        const listener = (data) => {
            if (data?.operation === 'connect' && data?.deviceId === deviceId) {
                finish(data);
                return;
            }
            if (data?.error && !Array.isArray(data?.devices)) {
                finish({ deviceId, operation: 'connect', outcome: 'failed', error: String(data.error) });
            }
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        connectDeviceWebSocket(listener, null, null, null);
    });
}

export function getDeviceWebSocket() {
    return deviceWebSocket;
}

const SCALE_DEVICE_ID_KEY = 'streamline_scale_device_id';

export function saveScaleDeviceId(deviceId) {
    try {
        localStorage.setItem(SCALE_DEVICE_ID_KEY, deviceId);
        logger.info('Scale device ID saved:', deviceId);
    } catch (error) {
        logger.error('Error saving scale device ID:', error);
    }
}

export function getScaleDeviceId() {
    try {
        return localStorage.getItem(SCALE_DEVICE_ID_KEY);
    } catch (error) {
        logger.error('Error getting scale device ID:', error);
        return null;
    }
}

/**
 * Initialize display WebSocket connection
 * @param {Function} onData - Callback for display state updates
 */
export function connectDisplayWebSocket(onData) {
    // Every caller is a subscriber. This used to return early when the socket was
    // already open, silently dropping the callback -- app.js connects at boot, so
    // the settings page's callback never fired, its displayStateCache stayed null
    // and every brightness control rendered its `?? 75` fallback instead of the
    // real level. Replay the cached frame so a late subscriber is current at once.
    if (onData) {
        displayListeners.add(onData);
        if (lastDisplayState) onData(lastDisplayState);
    }

    if (displayWebSocket && displayWebSocket.readyState < WebSocket.CLOSING) {
        logger.info('Display WebSocket already active');
        return;
    }

    displayWebSocket = new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/display`, [], { ...RECONNECT_POLICY.standard });

    displayWebSocket.onopen = () => {
        logger.info('Display WebSocket connected');
        displayWebSocketReady = true;
        // REA scopes the wake-lock override to this connection and drops it
        // whenever the socket closes, so a reconnect (network blip, REA
        // restart) silently lets the tablet sleep again unless we re-request it.
        if (isWakeLockEnabled()) {
            enableWakeLock().catch((e) => logger.warn('Failed to re-arm wake-lock on connect:', e));
        }
        const queuedCommands = [pendingDisplayCommand, pendingBrightnessCommand].filter(Boolean);
        pendingDisplayCommand = null;
        pendingBrightnessCommand = null;
        for (const queued of queuedCommands) sendDisplayCommand(queued);
    };

    displayWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            // REA replays a DisplayState snapshot on connect and pushes one on
            // every change, so this cache is current without polling. Kept here
            // (not just in the settings page) because restoreDisplay needs the
            // user's brightness even when settings was never opened.
            if (data && typeof data.requestedBrightness === 'number') {
                lastDisplayState = data;
            }
            displayListeners.forEach((fn) => {
                try { fn(data); } catch (e) { logger.error('Display listener failed:', e); }
            });
        } catch (error) {
            logger.error('Error parsing display WebSocket message:', error);
        }
    };

    displayWebSocket.onerror = (error) => {
        logger.error('Display WebSocket error:', error);
    };

    displayWebSocket.onclose = () => {
        logger.info('Display WebSocket closed');
        displayWebSocketReady = false;
    };
}

/**
 * Send a command to the display WebSocket channel
 * @param {Object} command - The command payload
 * @param {string} command.command - The command type: 'setBrightness', 'requestWakeLock', or 'releaseWakeLock'
 * @param {number} [command.brightness] - Brightness value 0-100 (required for setBrightness)
 * @returns {'sent'|'queued'} 'queued' = the socket was not ready; only the latest setBrightness and the latest other command are kept
 *   and go out when the socket opens.
 */
export function sendDisplayCommand(command) {
    if (!displayWebSocket || !displayWebSocketReady || displayWebSocket.readyState !== WebSocket.OPEN) {
        logger.warn('Display WebSocket not ready. Queuing command:', command?.command);
        if (command?.command === 'setBrightness') pendingBrightnessCommand = command;
        else pendingDisplayCommand = command;
        return 'queued';
    }

    try {
        displayWebSocket.send(JSON.stringify(command));
        logger.info('Display command sent:', command);
        return 'sent';
    } catch (error) {
        logger.error('Error sending display command:', error);
        throw error;
    }
}

export function getDisplayWebSocket() {
    return displayWebSocket;
}

/**
 * Initialize the app-update WebSocket connection (ws/v1/update).
 * Emits an AppUpdateState snapshot on connect and on every state change,
 * plus direct {error} replies for bad commands. Both are passed to onData.
 * @param {Function} onData - Callback for update-state / error messages
 */
export function connectUpdateWebSocket(onData, onOpen) {
    if (updateWebSocket && updateWebSocket.readyState < WebSocket.CLOSING) {
        logger.info('Update WebSocket already active');
        // Only when the socket is genuinely ready. onOpen sends a command immediately,
        // and this branch now also covers CONNECTING sockets, which would throw and
        // toast on entry to the settings page.
        if (onOpen && updateWebSocketReady) onOpen();
        return;
    }

    updateWebSocket = new ReconnectingWebSocket(`${WS_PROTOCOL}//${reaHostname}:${REA_PORT}/ws/v1/update`, [], { ...RECONNECT_POLICY.background });

    updateWebSocket.onopen = () => {
        logger.info('Update WebSocket connected');
        updateWebSocketReady = true;
        if (onOpen) onOpen();
    };

    updateWebSocket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (onData) onData(data);
        } catch (error) {
            logger.error('Error parsing update WebSocket message:', error);
        }
    };

    updateWebSocket.onerror = (error) => {
        logger.error('Update WebSocket error:', error);
    };

    updateWebSocket.onclose = () => {
        logger.info('Update WebSocket closed');
        updateWebSocketReady = false;
    };
}

/**
 * Send a command to the app-update WebSocket channel.
 * @param {Object} command - { command: 'check' | 'install' }
 */
export function sendUpdateCommand(command) {
    if (!updateWebSocket || !updateWebSocketReady || updateWebSocket.readyState !== WebSocket.OPEN) {
        const error = new Error('Update WebSocket is not connected');
        logger.error(error.message);
        throw error;
    }

    try {
        updateWebSocket.send(JSON.stringify(command));
        logger.info('Update command sent:', command);
    } catch (error) {
        logger.error('Error sending update command:', error);
        throw error;
    }
}

export function getUpdateWebSocket() {
    return updateWebSocket;
}

export function initDeviceWebSocketWithCallback(onReady, onData, onReconnect, onDisconnect, onError) {
    if (deviceWebSocket && deviceWebSocket.readyState === WebSocket.OPEN) {
        logger.info('Device WebSocket already connected');
        if (onReady) onReady();
        if (onData) {
            connectDeviceWebSocket(onData, onReconnect, onDisconnect, onError);
        }
        return;
    }

    const handleFirstOpen = () => {
        deviceWebSocket.removeEventListener('open', handleFirstOpen);
        logger.info('Device WebSocket ready for commands');
        if (onReady) onReady();
        connectDeviceWebSocket(onData, onReconnect, onDisconnect, onError);
    };

    connectDeviceWebSocket(onData, onReconnect, onDisconnect, onError);
    deviceWebSocket.addEventListener('open', handleFirstOpen);
}



export async function getProfiles() {
    const response = await fetch(`${API_BASE_URL}/profiles?includeHidden=true`);
    if (!response.ok) {
        throw new Error('Failed to get profiles');
    }
    return response.json();
}

export async function uploadProfile(profileData) {
    profileData = sanitizeProfileForRea(profileData);
    const response = await fetch(`${API_BASE_URL}/profiles`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ profile: profileData }), // Wrap the profile data as required by the API
    });
    if (!response.ok) {
        const errorBody = await response.text();
        ui.showToast(`Error uploading profile: ${errorBody}`, 5000, 'error');
        throw new Error(`Failed to upload profile. Status: ${response.status}, Body: ${errorBody}`);
    }
    return response.json();
}

// ─── KV Store Helpers ────────────────────────────────────────────────────────

export async function getKVKeys(namespace) {
    const response = await fetch(`${API_BASE_URL}/store/${encodeURIComponent(namespace)}`);
    if (!response.ok) throw new Error(`KV getKeys failed: ${response.status}`);
    return response.json(); // array of key strings
}

// Decaid stores a key exactly as the request path spelled it, so a key we had
// to escape on the way in ('plugin-stepsize:dose' -> 'plugin-stepsize%3Adose')
// is listed escaped. Undo that, or the caller never matches it to the name it
// wrote (settingsSync.hydrate would silently skip the key).
export function decodeKVKey(key) {
    try { return decodeURIComponent(key); } catch { return key; }
}

// Whole namespace in one request. `?full=1` is newer than the plain key list —
// an older Decaid ignores it and answers with the key array, so fall back to
// fetching each key rather than failing the caller.
export async function getKVAll(namespace) {
    const response = await fetch(`${API_BASE_URL}/store/${encodeURIComponent(namespace)}?full=1`);
    if (!response.ok) throw new Error(`KV getAll failed: ${response.status}`);
    const body = await response.json();
    const out = {};
    if (!Array.isArray(body)) {
        for (const [key, value] of Object.entries(body || {})) out[decodeKVKey(key)] = value;
        return out;
    }
    // getKVValue escapes what it is given, so ask for the decoded name.
    for (const key of body.map(decodeKVKey)) out[key] = await getKVValue(namespace, key);
    return out;
}

export async function getKVValue(namespace, key) {
    const response = await fetch(`${API_BASE_URL}/store/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`);
    if (!response.ok) throw new Error(`KV getValue failed: ${response.status}`);
    return response.json();
}

export async function setKVValue(namespace, key, value) {
    // keepalive: settingsSync's mirror fires this right after a localStorage
    // write and never awaits it before the page can navigate (e.g. switching
    // skins). Without keepalive that in-flight POST is cancelled on unload,
    // the durable copy stays stale, and the next hydrate() overwrites the
    // fresh local value back to the old one ("KV wins on conflict").
    const response = await fetch(`${API_BASE_URL}/store/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
        keepalive: true,
    });
    if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`KV setValue failed: ${response.status} ${errorBody}`);
    }
    // 204 No Content — no body to parse
}

export async function deleteKVValue(namespace, key) {
    // keepalive: see setKVValue -- same drop-on-unload race for a removeItem.
    const response = await fetch(`${API_BASE_URL}/store/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`, {
        method: 'DELETE',
        keepalive: true,
    });
    if (!response.ok) throw new Error(`KV deleteValue failed: ${response.status}`);
}

// ─── DYE2 KV bridge ──────────────────────────────────────────────────────────
// DYE2 (a separate flutter_js plugin) persists auto-favourites and recipes as a
// single JSON array per key under this namespace. Streamline is a read-only
// consumer of it (see dye2-plugin/KV_CONTRACT.md). The one write left is
// dyeStrip.js's recipe/favourite auto-save, and it is a FALLBACK: a DYE2 that
// declares a `selection` endpoint records dial-in edits itself and the skin then
// writes nothing. Against an older DYE2 the auto-save patches a single item's
// dashboardVariables/snapshot fields onto a freshly re-read array. There is no
// field-level API (DYE2's own pages mutate the same way — read the whole array,
// edit one item client-side, POST the whole array back), and no version/ETag on
// this endpoint, so a write here races any concurrent DYE2 write the same way
// DYE2's own pages would race each other.
export const DYE2_KV_NAMESPACE = 'dye2.reaplugin';

// Read one DYE2 collection key as an array. A never-written key makes the bridge
// return 200 with a non-array body (a known quirk), so coerce anything that
// isn't an array (Decaid answers a missing key with 200 `null`) to [] so the
// header degrades to "no DYE2 data". A transport/HTTP error returns null, NOT [],
// so callers can tell "the read failed" from "genuinely empty" and keep what
// they already have instead of wiping it. Never throws.
export async function getDye2KvArray(key) {
    try {
        const val = await getKVValue(DYE2_KV_NAMESPACE, key);
        return Array.isArray(val) ? val : [];
    } catch (e) {
        logger.info(`getDye2KvArray(${key}) → null (${e.message})`);
        return null;
    }
}

// Write a whole DYE2 collection array back — see the module note above: this
// is only ever called with an array freshly read moments earlier and patched
// in place, never a stale cached copy.
export async function setDye2KvArray(key, items) {
    await setKVValue(DYE2_KV_NAMESPACE, key, items);
}

// ─── Profile API ─────────────────────────────────────────────────────────────

// Adapt an internal DE1 v2 profile to REA's stricter Profile model before any
// write. Returns a sanitized clone; the caller's object is left untouched.
//  - Strips legacy TCL fields not part of Rea's Profile model (it tolerates
//    them, but they bloat records). See profile.dart for the canonical shape.
//  - REA's StepExitCondition.type enum is [pressure, flow] only — a
//    weight-triggered step exit (a valid DE1 feature the old KV store accepted
//    raw) is rejected; REA represents "stop at weight" via the step's `weight`
//    field instead, so fold the threshold in and drop the unsupported exit.
function sanitizeProfileForRea(profileData) {
    // Not structuredClone: unsupported in the tablet's embedded webview (old Chromium).
    // Profile data is plain JSON, so a stringify/parse round-trip clones it fine.
    const profile = JSON.parse(JSON.stringify(profileData));

    profile.version = profile.version || '2';
    for (const k of ['type', 'legacy_profile_type', 'lang', 'hidden', 'reference_file', 'changes_since_last_espresso']) {
        delete profile[k];
    }

    if (Array.isArray(profile?.steps)) {
        for (const step of profile.steps) {
            if (!step?.exit) continue;
            // 'weight' folds into the step's weight field; everything that
            // isn't pressure/flow (notably the UI-only 'off') has no REA exit.
            if (step.exit.type === 'weight') {
                if (!step.weight) step.weight = step.exit.value;
                delete step.exit;
            } else if (step.exit.type !== 'pressure' && step.exit.type !== 'flow') {
                step.exit = null;
            }
        }
    }
    return profile;
}

export async function uploadProfileWithParent(profileData, parentId = null) {
    profileData = sanitizeProfileForRea(profileData);
    const body = { profile: profileData };
    if (parentId) body.parentId = parentId;
    const response = await fetch(`${API_BASE_URL}/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!response.ok) {
        const errorBody = await response.text();
        ui.showToast(`Error saving profile: ${errorBody}`, 5000, 'error');
        throw new Error(`Failed to save profile. Status: ${response.status}`);
    }
    return response.json();
}

// Full version chain (parents + children) for a profile. Array of ProfileRecords.
export async function getProfileLineage(profileId) {
    const response = await fetch(`${API_BASE_URL}/profiles/${encodeURIComponent(profileId)}/lineage`);
    if (!response.ok) {
        throw new Error(`Failed to get lineage for profile ${profileId}`);
    }
    return response.json();
}

export async function deleteProfile(profileId) {
    const response = await fetch(`${API_BASE_URL}/profiles/${encodeURIComponent(profileId)}`, {
        method: 'DELETE',
    });
    if (!response.ok) {
        throw new Error(`Failed to delete profile ${profileId}`);
    }
}

export async function updateProfileVisibility(profileId, visibility) {
    const response = await fetch(`${API_BASE_URL}/profiles/${encodeURIComponent(profileId)}/visibility`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ visibility: visibility }),
    });
    if (!response.ok) {
        throw new Error(`Failed to update visibility for profile ${profileId}`);
    }
    return response.json();
}

export async function updateProfile(profileId, profileData) {
    profileData = sanitizeProfileForRea(profileData);
    const response = await fetch(`${API_BASE_URL}/profiles/${encodeURIComponent(profileId)}`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ profile: profileData }),
    });
    if (!response.ok) {
        throw new Error(`Failed to update profile ${profileId}`);
    }
    return response.json();
}

export async function updateProfileMetadata(profileId, metadata) {
    const response = await fetch(`${API_BASE_URL}/profiles/${encodeURIComponent(profileId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ metadata }),
    });
    if (!response.ok) throw new Error(`Failed to update profile metadata ${profileId}`);
    return response.json();
}

export async function getProfile() {
    const response = await fetch(`${API_BASE_URL}/workflow`, { targetAddressSpace: 'local' });
    if (!response.ok) {
        throw new Error('Failed to get profile');
    }
    const data = await response.json();
    return data.profile || null;
}

function isValidProfile(profile) {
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

    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        const errorMessage = 'Profile validation failed: Profile is not a valid object.';
        logger.error(errorMessage);
        alert(errorMessage); // Pop-up message
        return false;
    }

    for (const key of requiredKeys) {
        if (!Object.prototype.hasOwnProperty.call(profile, key)) {
            const errorMessage = `Profile validation failed: Profile is missing required key: '${key}'.`;
            logger.error(errorMessage);
            alert(errorMessage); // Pop-up message
            return false;
        }
    }

    if (!Array.isArray(profile.steps)) {
        const errorMessage = `Profile validation failed: 'steps' property is not an array.`;
        logger.error(errorMessage);
        alert(errorMessage); // Pop-up message
        return false;
    }

    logger.info('Profile validation successful.');
    return true;
}

export async function sendProfile(profileJson) {
    if (!isValidProfile(profileJson)) {
        throw new Error('Profile validation failed. Not sending to REA.');
    }
    return updateWorkflow({ profile: profileJson }, 'api.sendProfile');
}

export async function getWorkflow() {
    const response = await fetch(`${API_BASE_URL}/workflow`);
    if (!response.ok) {
        logger.info('Failed to get workflow');
        throw new Error('Failed to get workflow');
    }
    logger.info('workflow returned');
    return response.json();

}

// PUT /workflow requests on the wire. The dashboard's read-back waits for zero so
// it never paints a value older than a write that has not landed yet.
let workflowWritesInFlight = 0;
let workflowWritesStarted = 0;
export function getWorkflowWriteCount() { return workflowWritesStarted; }
export function hasWorkflowWriteInFlight() { return workflowWritesInFlight > 0; }

// The scale's latest weight, kept here so a plugin's "use the scale as the dose" tap can
// read it without reaching into app.js. The caller judges how old it may be.
let scaleReading = { weight: null, at: 0 };
export function setLatestScaleReading(weight) { scaleReading = { weight, at: Date.now() }; }
export function clearLatestScaleReading() { scaleReading = { weight: null, at: 0 }; }
export function getScaleReading() { return scaleReading; }
// When the last espresso ended, so the cup left on the scale is not taken for a dose.
let espressoEndedAt = null;
export function getEspressoEndedAt() { return espressoEndedAt; }

// Every write to the live workflow goes through here, and every caller says
// which writer it is. The workflow deep-merges whatever it is given and has no
// revision, so a writer that sends a field it does not own silently overwrites
// a newer value -- see workflow-fields.js for the ownership table.
export async function updateWorkflow(data, writer) {
    assertDeclaredFields(writer, data);
    workflowWritesInFlight += 1;
    workflowWritesStarted += 1;
    try {
        return await putWorkflow(data, writer);
    } finally {
        workflowWritesInFlight -= 1;
    }
}

async function putWorkflow(data, writer = 'unknown') {
    // Deep copy to avoid side effects on the original object.
    const dataToSend = JSON.parse(JSON.stringify(data));

    // Helper to find and convert grinder setting to an integer.
    const convertGrinderSettingToFloat = (obj) => {
        if (obj && obj.grinderData && typeof obj.grinderData.setting !== 'undefined') {
            const floatValue = parseFloat(obj.grinderData.setting);
            if (!isNaN(floatValue)) {
                obj.grinderData.setting = String(floatValue);
            }
        }
    };

    // Check for grinderData at the top level and within a profile object.
    convertGrinderSettingToFloat(dataToSend);
    if (dataToSend.profile) {
        convertGrinderSettingToFloat(dataToSend.profile);
        // Strip legacy TCL profile fields not in Rea v2 schema. Rea's strict
        // Dart deserializer rejects them; keeping them stalls PUT /workflow.
        delete dataToSend.profile.type;
        delete dataToSend.profile.legacy_profile_type;
        delete dataToSend.profile.lang;
        delete dataToSend.profile.hidden;
        delete dataToSend.profile.reference_file;
        delete dataToSend.profile.changes_since_last_espresso;
        // Step shape sanitization: Rea's ProfileStep is discriminated on
        // `pump`, and ExitType enum is {pressure, flow} only. Sending mixed
        // pump fields or weight/time/off exits trips ArgumentError inside a
        // Timer callback in WorkflowHandler → completer never resolves → hang.
        if (Array.isArray(dataToSend.profile.steps)) {
            for (const step of dataToSend.profile.steps) {
                if (step.pump === 'flow') delete step.pressure;
                else if (step.pump === 'pressure') delete step.flow;
                if (step.limiter && step.limiter.value === 0) step.limiter = null;
                if (step.exit && step.exit.type !== 'pressure' && step.exit.type !== 'flow') {
                    step.exit = null;
                }
            }
        }
    }

    if (dataToSend.profile) {
        const steps = Array.isArray(dataToSend.profile.steps) ? dataToSend.profile.steps.length : 'n/a';
        logger.audit(`profile to machine: "${dataToSend.profile.title}" (${steps} steps)`);
    }

    // Which writer touched which fields, on every write. The workflow deep-merges
    // and has no revision, so a lost edit is only ever visible as the ORDER of
    // these lines (#189) -- and a report arrives as a log, not as a repro. Field
    // paths only, never values: the context carries coffee, barista and drinker
    // names.
    logger.audit(`workflow PUT by ${writer}: ${workflowPatchKeys(dataToSend).sort().join(' ') || '(nothing)'}`);

    const response = await fetch(`${API_BASE_URL}/workflow`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(dataToSend),
    });
    if (!response.ok) {
        const body = await response.text();
        logger.error('updateWorkflow failed', response.status, body);
        logger.error('updateWorkflow payload was', JSON.stringify(dataToSend));
        throw new Error(`Failed to update workflow: ${response.status} ${body}`);
    }
    const result = await response.json();
    for (const listener of workflowUpdateListeners) {
        try { listener(result, dataToSend); } catch (e) { logger.error('workflow update listener failed', e); }
    }
    return result;
}

// Fires after every successful PUT /workflow with the merged workflow and the
// exact partial payload that was sent — dyeStrip.js's recipe auto-save uses
// the payload to tell which single field a dashboard edit touched, so it
// patches only that field rather than resyncing everything. Returns an
// unsubscribe function; listener errors are caught so one bad subscriber
// can't break a tile write.
const workflowUpdateListeners = new Set();
export function onWorkflowUpdated(listener) {
    workflowUpdateListeners.add(listener);
    return () => workflowUpdateListeners.delete(listener);
}

export async function setMachineState(newState) {
    const response = await fetch(`${API_BASE_URL}/machine/state/${newState}`, {
        method: 'PUT',
    }).catch((error) => {
        ui.showToast('Disconnected', 4000, 'error');
        throw error;
    });
    if (!response.ok) {
        const refusal = response.status === 400 ? await response.json().catch(() => null) : null;
        if (refusal?.type === 'block_no_scale') ui.showToast('No scale connected — shot blocked', 4000, 'error');
        throw Object.assign(new Error(`Failed to set machine state to ${newState}`), { status: response.status });
    }
    return response;
}

async function sendShotSettings(overrides = {}) {
    const payload = {
        steamSetting: Math.round(currentShotSettings.steamSetting),
        targetSteamTemp: Math.round(currentShotSettings.targetSteamTemp),
        targetSteamDuration: Math.round(currentShotSettings.targetSteamDuration),
        targetHotWaterTemp: Math.round(currentShotSettings.targetHotWaterTemp),
        targetHotWaterVolume: Math.round(currentShotSettings.targetHotWaterVolume),
        targetHotWaterDuration: Math.round(currentShotSettings.targetHotWaterDuration),
        targetShotVolume: Math.round(currentShotSettings.targetShotVolume),
        groupTemp: parseFloat(currentShotSettings.groupTemp.toFixed(1)),
        ...overrides,
    };

    const response = await fetch(`${API_BASE_URL}/machine/shotSettings`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
    });

    if (!response.ok) {
        // The body might contain a useful error message
        const errorBody = await response.text();
        throw new Error(`Failed to set shot settings. Status: ${response.status}, Body: ${errorBody}`);
    }
    return;
}

/**
 * Push a steam target to the DE1 WITHOUT touching the stored workflow.
 *
 * The wire-level half of eco steam (see eco-steam.js). POST /machine/shotSettings
 * goes straight to the device in Decaid (de1handler._shotSettingsHandler ->
 * device.updateShotSettings) and never writes the workflow record, so the user's
 * configured steam temperature survives the eco round trip -- which is the whole
 * point: eco changes what the machine is told, not what the user set.
 *
 * Everything else in the payload is the machine's own last echo, so the post is
 * a no-op for every field but the steam target.
 */
export async function setMachineSteamTemp(temp) {
    if (!shotSettingsSeen) throw new Error('No shot settings frame yet; refusing to post a zeroed payload');
    return sendShotSettings({ targetSteamTemp: Math.round(temp) });
}

// Last-value-set-by-the-user cache, per main-page control. Kept fresh from
// every surface that can change these (dashboard +/-, presets, numpad),
// since each setter below writes here on success. Used at boot to tell
// "the device drifted from what the user set" apart from "nothing changed" —
// see resyncIfDrifted.
export const STEAM_DURATION_LAST_VALUE_KEY = 'last-steam-duration';
export const STEAM_FLOW_LAST_VALUE_KEY = 'last-steam-flow';
// The steam temperature to come back to when steam is re-armed after being
// switched off (duration 0). Only ever holds an ENABLED temperature -- 0 is the
// off state, not something to restore.
export const STEAM_TEMP_LAST_VALUE_KEY = 'last-steam-temp';
export const MILK_STOP_LAST_VALUE_KEY = 'last-milk-stop';
export const FLUSH_DURATION_LAST_VALUE_KEY = 'last-flush-duration';
export const HOT_WATER_VOLUME_LAST_VALUE_KEY = 'last-hot-water-volume';
export const HOT_WATER_TEMP_LAST_VALUE_KEY = 'last-hot-water-temp';
export const BRIGHTNESS_LAST_VALUE_KEY = 'last-brightness';

// Same namespace profileManager.js uses for favorites — keeps all
// per-installation (not per-device) settings in one KV bucket.
const SETTINGS_NAMESPACE = 'streamline-app';

// ponytail: 2s read cache, write-through on persist. resyncDriftedShotSettings
// re-runs the drift check on every shotSettings frame that moves a field, and
// its 30s cooldown is RELEASED whenever a check found nothing to push -- so a
// steam/hot-water tile being adjusted turned into one /store GET per field per
// frame. A hit this fresh cannot be stale in a way that matters: the only other
// writer is another device, and the very next frame re-checks it anyway.
// Ceiling: a cross-device write is seen up to 2s late. Set to 0 to disable.
const SHARED_VALUE_TTL_MS = 2000;
const sharedValueCache = new Map(); // key -> { value, at }

export async function persistLastValue(key, value) {
    try {
        await openDB();
        await setSetting(key, value);
    } catch (e) {
        logger.warn(`Failed to persist ${key}:`, e);
    }
}

// Like persistLastValue, but also pushes to Rea's KV store so the value is
// shared across every device instead of staying stuck on whichever one set
// it. IndexedDB stays as a local fallback for when the store is unreachable.
export async function persistSharedValue(key, value) {
    persistLastValue(key, value);
    try {
        await setValueInStore(SETTINGS_NAMESPACE, key, value);
        // Write-through, not invalidate: the value we just stored IS the
        // freshest truth, so the next read must not pay a round trip for it.
        sharedValueCache.set(key, { value, at: Date.now() });
    } catch (e) {
        // A failed write leaves the store holding something we don't know --
        // drop the entry rather than serve a value that never landed.
        sharedValueCache.delete(key);
        logger.warn(`Failed to persist ${key} to KV store:`, e);
    }
}

// The read side of persistSharedValue: shared KV first so every device agrees,
// per-device IndexedDB only when the store can't be reached. null when neither
// has a record (or both failed) -- callers treat that as "the user never set
// this", not as a value.
export async function readSharedValue(key) {
    const cached = sharedValueCache.get(key);
    // null is a real answer here ("never set"), so presence is the test, not truthiness.
    if (cached && Date.now() - cached.at < SHARED_VALUE_TTL_MS) return cached.value;
    try {
        // dedupedGet as well as the TTL: the cache only fills once a response
        // lands, so two reads of the same key issued in the same tick (boot
        // runs several resync passes at once) would both miss it.
        const value = await dedupedGet(`store:${key}`, () => getValueFromStore(SETTINGS_NAMESPACE, key));
        sharedValueCache.set(key, { value, at: Date.now() });
        return value;
    } catch (e) {
        logger.warn(`readSharedValue: KV lookup failed for ${key}, falling back to local cache:`, e);
        try {
            await openDB();
            return await getSetting(key);
        } catch (e2) {
            logger.warn(`readSharedValue failed for ${key}:`, e2);
            return null;
        }
    }
}

// Reconcile a main-page control with Rea's workflow record. See resync-policy.js
// for the rules; in short:
//   - our own push that has not landed (pending) is retried;
//   - a field the workflow does not have is filled from the remembered value;
//   - anything else that differs was written by something other than Streamline
//     (another skin, a plugin, a script) and is ADOPTED as the new remembered
//     value instead of being pushed back over;
//   - a stale echo of our own recent push is ignored (decaid gh-678).
//
// NOT about repairing the DE1 -- decaid re-applies the whole workflow (steam,
// hot water, rinse) to the machine on every connect, so a BLE reconnect does
// not leave the device holding stale targets (de1_controller.defaults.dart,
// _setDe1DefaultsFor). The KV store (not per-device IndexedDB) is the shared
// record so a phone and a tablet agree on the target; IndexedDB is only
// consulted if the store can't be reached.
//
// Returns the value pushed (so the caller can repaint its tile), else null.
// Adopting returns null: the tile already shows the workflow's value.
export async function resyncIfDrifted(key, fetchedValue, pushFn) {
    if (isAutoSteamActive() && [STEAM_DURATION_LAST_VALUE_KEY, STEAM_FLOW_LAST_VALUE_KEY, MILK_STOP_LAST_VALUE_KEY].includes(key)) return null;
    const remembered = await readSharedValue(key);
    const pending = await readPendingPush(key);
    // Auto can become active while the shared value is being read. Re-check
    // before an old manual target can be pushed over Auto's owned settings.
    if (isAutoSteamActive() && [STEAM_DURATION_LAST_VALUE_KEY, STEAM_FLOW_LAST_VALUE_KEY, MILK_STOP_LAST_VALUE_KEY].includes(key)) return null;
    const decision = decideResync({
        remembered, observed: fetchedValue, pending, lastPush: lastOwnPush.get(key), now: Date.now(),
    });
    if (decision.action === 'adopt') {
        if (key === STEAM_DURATION_LAST_VALUE_KEY) {
            const { stopAtTemperature } = (await getWorkflow().catch(() => null))?.steamSettings ?? {};
            if (chosenSteamDuration({ duration: decision.value, stopAtTemperature }, remembered) === remembered) return null;
        }
        await persistSharedValue(key, decision.value);
        return null;
    }
    if (decision.action !== 'push') return null;
    await pushFn(decision.value);
    return decision.value;
}

// Our own pushes, so resyncIfDrifted can tell them from outside writes.
//   lastOwnPush: in-memory, per key -- bounds the stale-echo window.
//   pending marker: per device (IndexedDB), set before the PUT and cleared once
//   it lands, so a push that 503s still gets retried after a reload.
const lastOwnPush = new Map();
const pendingPushKey = (key) => `pending-${key}`;

async function readPendingPush(key) {
    try {
        await openDB();
        return (await getSetting(pendingPushKey(key))) ?? null;
    } catch (e) {
        logger.warn(`readPendingPush failed for ${key}:`, e);
        return null;
    }
}

// Remember `value` as the user's choice, then send it. KV first, machine second:
// PUT /workflow can sit in Rea's request queue for 30s and come back 503
// (decaid#634), and the store must still hold what the user asked for. Storing
// after the PUT resolved left a window in which the workflow already held the
// NEW value while the store held the OLD one, and the echoing shotSettings frame
// read it as drift (see the stale-echo note in resync-policy.js).
async function pushRemembered(key, value, send) {
    await persistSharedValue(key, value);
    lastOwnPush.set(key, { value, at: Date.now() });
    await persistLastValue(pendingPushKey(key), value);
    const result = await send();
    lastOwnPush.set(key, { value, at: Date.now() });
    persistLastValue(pendingPushKey(key), null);
    return result;
}

export async function recordSavedValue(key, value) {
    lastOwnPush.set(key, { value, at: Date.now() });
    await Promise.all([persistLastValue(pendingPushKey(key), null), persistSharedValue(key, value)]);
}

async function pushHotWater(key, value, hotWaterData) {
    try {
        return await pushRemembered(key, value, () => updateWorkflow({ hotWaterData }, 'api.hotWater'));
    } catch (error) {
        const supersededByNewerPush = lastOwnPush.get(key)?.value !== value;
        if (!supersededByNewerPush) {
            lastOwnPush.delete(key);
            await persistLastValue(pendingPushKey(key), null);
        }
        throw error;
    }
}

export async function setTargetHotWaterVolume(volume) {
    const value = Math.min(255, parseFloat(volume));
    return pushHotWater(HOT_WATER_VOLUME_LAST_VALUE_KEY, value, { volume: value });
}

export async function setTargetHotWaterTemp(temp) {
    const value = parseFloat(temp);
    return pushHotWater(HOT_WATER_TEMP_LAST_VALUE_KEY, value, { targetTemperature: value });
}

export async function setTargetHotWaterDuration(duration) {
    return updateWorkflow({
        hotWaterData: {
            duration: parseFloat(duration)
        }
    }, 'api.hotWater');
}

export async function setTargetSteamTemp(temp) {
    // Schema: integer, 0 = heater off, enabled range 135-160 (DE1) / 135-165
    // (Bengle); Decaid also reads anything below that range as off.
    const value = Math.round(parseFloat(temp));
    if (value > 0) await persistSharedValue(STEAM_TEMP_LAST_VALUE_KEY, value);
    return updateWorkflow({ steamSettings: { targetTemperature: value } }, 'api.steamTemp');
}

// The steam-heater switch behind setSteamHeaterEnabled.
//
// The heater is switched off by targetTemperature 0 (same rule the DE1 firmware
// path has always had: de1app binary.tcl zeroes the target below 135C), and the
// skin zeroes the duration with it so no surface can show a bare "0" that reads
// as a very short steam time. This deliberately overrides rest_v1.yml, where
// SteamSettings.duration 0 means "no timer": the skin no longer offers
// unlimited steam, so 0 has only one meaning left.
//
// The values to come back to are read at the moment we switch off -- one GET,
// only on that transition -- with the shared last-* keys as the fallback and a
// selected DYE2 recipe winning over both, per field.
// Where the re-arm's last rung comes from: the loaded profile's own saved steam
// values. Injected rather than imported, because profileManager imports this
// module and owns which profile is active. app.js wires it at boot; unset, the
// chain simply falls through to steamOnPatch's defaults.
let steamProfileFallback = null;
export function setSteamProfileFallback(provider) { steamProfileFallback = provider; }

async function steamHeaterFor(on) {
    const current = (await getWorkflow().catch(() => null))?.steamSettings ?? {};
    if (!on) {
        if (current.targetTemperature > 0) await persistSharedValue(STEAM_TEMP_LAST_VALUE_KEY, current.targetTemperature);
        if (current.duration > 0) {
            const remembered = current.stopAtTemperature > 0 ? await readSharedValue(STEAM_DURATION_LAST_VALUE_KEY) : null;
            await persistSharedValue(STEAM_DURATION_LAST_VALUE_KEY, chosenSteamDuration(current, remembered));
        }
        return steamOffPatch();
    }
    // Re-arm only from off. A temperature already above 0 was set by the user or
    // another app since we last remembered one, and is not ours to put back (#143).
    if (!isSteamOff(current.targetTemperature)) return {};
    // A selected DYE2 recipe's own steam settings win over the remembered ones
    // (same DYE2 gate as recipeHoldsDial in profileManager.js).
    let recipe = {};
    if (localStorage.getItem('streamline.dye2Enabled') === 'true') {
        const [sel, recipes] = await Promise.all([
            getKVValue(DYE2_KV_NAMESPACE, 'selection').catch(() => null),
            getDye2KvArray('recipes').catch(() => null),
        ]);
        recipe = selectedRecipeSteam(sel, recipes);
    }
    const [temp, duration, flow] = await Promise.all([
        readSharedValue(STEAM_TEMP_LAST_VALUE_KEY),
        readSharedValue(STEAM_DURATION_LAST_VALUE_KEY),
        readSharedValue(STEAM_FLOW_LAST_VALUE_KEY),
    ]);
    let profile = {};
    try { profile = (await steamProfileFallback?.()) ?? {}; }
    catch (e) { logger.warn('Profile steam fallback failed:', e); }
    return steamOnPatch({ recipe, remembered: { temp, duration, flow }, profile, currentFlow: current.flow });
}

// KV first, machine second, like the hot-water setters above. PUT /workflow can
// sit in Rea's request queue for 30s and come back 503 (decaid#634), and
// persisting only on success leaves the store holding the OLD value: the boot
// resync would then push that stale value back over what the user asked for,
// and the tile's number would be the only trace of their intent left anywhere.
// Writing it first makes the store the record of intent, which is what
// resyncSteamFromStore replays when a push doesn't land.
export async function setTargetSteamDuration(duration, { rearm = false } = {}) {
    if (isAutoSteamActive()) throw new Error('Use a pitcher preset in Auto mode, or switch to Flow or Time.');
    const value = parseFloat(duration);
    // The duration and the target temperature are the two halves of the off
    // state, and they are never written apart -- see steamDurationWrite. Pass
    // rearm for a duration the USER set: it brings the temperature back with it
    // instead of leaving the tile counting seconds for a heater that is off.
    const current = (await getWorkflow().catch(() => null))?.steamSettings?.targetTemperature;
    switch (steamDurationWrite(current, value, { rearm })) {
        // 0 is the heater off, and it must not be remembered: the last-* keys
        // hold what we switch back ON to.
        case 'off': return setSteamHeaterEnabled(false);
        // A background replay into a heater the user switched off. Writing the
        // KV key here too would leave it disagreeing with the workflow for good,
        // and the drift check replaying this on every cooldown.
        case 'skip': return null;
        case 'rearm': {
            // Tagged as the heater writer, not the duration one: this write
            // carries the temperature back too, and api.steamDuration owns only
            // steamSettings.duration (workflow-fields.js).
            const patch = await steamHeaterFor(true);
            return pushRemembered(STEAM_DURATION_LAST_VALUE_KEY, value, async () =>
                updateWorkflow({ steamSettings: await withMilkModeDuration({ ...patch, duration: value }) }, 'api.steamHeater'));
        }
        default:
            return pushRemembered(STEAM_DURATION_LAST_VALUE_KEY, value, async () => updateWorkflow({ steamSettings: await withMilkModeDuration({ duration: value }) }, 'api.steamDuration'));
    }
}

export async function withMilkModeDuration(steamPatch) {
    const current = (await getWorkflow().catch(() => null))?.steamSettings ?? {};
    const leaving = steamPatch.stopAtTemperature === 0 && current.stopAtTemperature > 0;
    const remembered = leaving ? await readSharedValue(STEAM_DURATION_LAST_VALUE_KEY).catch(() => null) : null;
    return milkModeDurationPatch(steamPatch, current, remembered);
}

export function isAutoSteamActive() {
    return readAutoSteamSession(localStorage.getItem(AUTO_STEAM_SESSION_KEY)).active === true;
}

export async function writeAutoSteamSettings(steam) {
    return updateWorkflow({ steamSettings: clampAutoSteamSettings(steam) }, 'api.autoSteam');
}

// Steam-heater switch for procedures that must not run against a hot steam
// boiler (descaling), for the steam pages' toggle and for the main-page tile's
// duration stepping through 0: switching off stores the current temperature and
// duration, switching back on returns to them.
export async function setSteamHeaterEnabled(enabled) {
    return updateWorkflow({ steamSettings: await steamHeaterFor(!!enabled) }, 'api.steamHeater');
}

export async function setTargetSteamFlow(flow) {
    if (isAutoSteamActive()) throw new Error('Use a pitcher preset in Auto mode, or switch to Flow or Time.');
    const value = parseFloat(flow);
    return pushRemembered(STEAM_FLOW_LAST_VALUE_KEY, value, () => updateWorkflow({ steamSettings: { flow: value } }, 'api.steamFlow'));
}

// Re-push the remembered steam values wherever Rea's workflow record disagrees
// with them -- the same drift check loadInitialData runs at boot, hoisted into
// a function so a failed push can retry it without waiting for a page reload.
export async function resyncSteamFromStore() {
    const steam = (await getWorkflow())?.steamSettings;
    if (!steam) return;
    // Steam switched off: the remembered duration and flow would both read as
    // drift from the off state's zeros and push the heater straight back on.
    if (isSteamOff(steam.targetTemperature)) return resyncMilkStopIfDrifted(steam.stopAtTemperature);
    await resyncIfDrifted(STEAM_DURATION_LAST_VALUE_KEY, steam.duration, setTargetSteamDuration);
    await resyncIfDrifted(STEAM_FLOW_LAST_VALUE_KEY, steam.flow, setTargetSteamFlow);
    await resyncMilkStopIfDrifted(steam.stopAtTemperature);
}

// Milk-stop drift check. Guarded on an armed stop: with the stop off the
// workflow reads 0 and the remembered target would "drift" from it on every
// boot, re-arming a stop the user switched off.
export async function resyncMilkStopIfDrifted(stopAtTemperature) {
    if (!(stopAtTemperature > 0)) return null;
    return resyncIfDrifted(MILK_STOP_LAST_VALUE_KEY, stopAtTemperature, setStopAtTemperature);
}

// Milk-probe auto-stop target °C (0 = off). Bengle: the steam auto-stops when
// the milk reaches this temperature.
export async function setStopAtTemperature(celsius) {
    // Clamp at the choke point, not just in the UI: a value stored before the
    // ceiling moved (the tile used to allow 85) would otherwise be replayed
    // straight back out by the boot resync. rest_v1.yml documents range 0..80.
    const value = Math.min(80, Math.max(0, parseFloat(celsius) || 0));
    // Only an ARMED target is worth remembering. A 0 write means the stop was
    // turned off -- by the user's toggle or by a probe that vanished -- and
    // persisting it would erase the temperature they tuned; the armed/off
    // state itself is skin-local (streamline.steamStopMode), not a KV value.
    // KV first, machine second, for the same reason as setTargetSteamDuration.
    const send = async () => updateWorkflow({ steamSettings: await withMilkModeDuration({ stopAtTemperature: value }) }, 'api.steamStopAt');
    return value > 0 ? pushRemembered(MILK_STOP_LAST_VALUE_KEY, value, send) : send();
}

export async function getReaSettings() {
    if (reatsettingscache.data && reatsettingscache.timestamp) {
        const now = Date.now();
        if (now - reatsettingscache.timestamp < reatsettingscache.TTL) {
            // Return cached data if it's still fresh
            return reatsettingscache.data;
        }
    }
    if (reatsettingscache.inFlight?.generation === reatsettingscache.generation) return reatsettingscache.inFlight.promise;
    const generation = reatsettingscache.generation;
    const promise = (async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/settings`);
            if (!response.ok) {
                throw new Error(`Failed to get Rea settings: ${response.statusText}`);
            }
            const data = await response.json();
            if (generation === reatsettingscache.generation) {
                reatsettingscache.data = data;
                reatsettingscache.timestamp = Date.now();
            }
            return data;
        } catch (error) {
            logger.error("Error in getReaSettings:", error);
            return null;
        }
    })();
    reatsettingscache.inFlight = { generation, promise };
    try {
        return await promise;
    } finally {
        if (reatsettingscache.inFlight?.promise === promise) reatsettingscache.inFlight = null;
    }
}

export async function getMachineInfo() {
    return dedupedGet('machine/info', async () => {
        const response = await fetch(`${API_BASE_URL}/machine/info`);
        if (!response.ok) {
            throw new Error(`Failed to get machine info: ${response.statusText}`);
        }
        return response.json();
    });
}

// Current machine state as a MachineSnapshot (same shape as the snapshot WS).
// Lets callers sync status without waiting on a snapshot frame.
export async function getMachineState() {
    const response = await fetch(`${API_BASE_URL}/machine/state`);
    if (!response.ok) {
        throw new Error(`Failed to get machine state: ${response.statusText}`);
    }
    return response.json();
}

// ── Bengle: cup warmer ──────────────────────────────────────────────────────
// Two endpoints on the machine, one state object in the skin.
//
// GET /machine/cupWarmer → { temperature, enabled, currentTemperature }.
// `temperature` is the SETPOINT in °C (0 = off) — the field name reads like a
// measurement but it is a MatSetPoint read-back. `enabled` is the firmware's
// RAM-only CupWarmerMode, so the mat heats only when `enabled && temperature > 0`;
// it is ABSENT on older reaprime builds, where temperature alone is the signal.
// `currentTemperature` is the live mat temperature in °C, null with no valid
// firmware reading, and absent on older builds.
//
// GET /machine/cupWarmer/preheat → { enabled, leadMinutes, active }: the
// FIRMWARE-owned scheduled pre-warm. Merged into the same state object as
// prewarmEnabled / prewarmLeadMinutes / prewarmActive, left ABSENT when the
// endpoint is missing or fails, which cup-warmer.js reads as "unavailable".
//
// Both 404 on a non-Bengle.
export async function getCupWarmer() {
    const response = await fetch(`${API_BASE_URL}/machine/cupWarmer`);
    if (!response.ok) throw new Error(`Failed to get cup warmer (status ${response.status})`);
    const state = await response.json();
    return { ...state, ...(await readCupWarmerPrewarm()) };
}

async function readCupWarmerPrewarm() {
    try {
        const response = await fetch(`${API_BASE_URL}/machine/cupWarmer/preheat`);
        if (!response.ok) return {};
        const preheat = await response.json();
        if (typeof preheat?.enabled !== 'boolean') return {};
        return {
            prewarmEnabled: preheat.enabled,
            prewarmLeadMinutes: preheat.leadMinutes,
            prewarmActive: preheat.active === true,
        };
    } catch (e) {
        return {};
    }
}

/**
 * Turn the mat on at `temperature` °C, or off with `temperature` 0.
 *
 * Off is sent as `{ enabled: false }`, NOT as setpoint 0: the scheduled
 * pre-warm needs a non-zero setpoint to heat towards while manual mode is off,
 * and a 0 would destroy it.
 */
export function setCupWarmer(temperature) {
    return putCupWarmer(temperature > 0 ? { temperature, enabled: true } : { enabled: false });
}

/**
 * Change the setpoint of a mat that is off. `enabled: false` is required:
 * Decaid turns the mat on when a temperature arrives without it.
 */
export function setCupWarmerSetpointWhileOff(temperature) {
    return putCupWarmer({ temperature, enabled: false });
}

async function putCupWarmer(body) {
    const response = await fetch(`${API_BASE_URL}/machine/cupWarmer`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Failed to set cup warmer (status ${response.status})`);
}

/**
 * Write the scheduled pre-warm pair (MatPreheatEnable + MatPreheatLeadMin).
 * They are ONE firmware register pair and the API writes them together, so both
 * are always sent — passing only one would leave the other at whatever the
 * machine happens to hold.
 *
 * `leadMinutes` must be 0–120 (the caller clamps; out of range is a 400).
 *
 * Returns the machine's ECHO — { prewarmEnabled, prewarmLeadMinutes } read back
 * AFTER the write — because a write to firmware that lacks these registers lands
 * in unmapped space and is silently inert. Both come back `null` there, which is
 * how the caller learns the write did nothing. Never treat a 200 alone as proof
 * the setting took.
 */
export async function setCupWarmerPrewarm(enabled, leadMinutes) {
    const response = await fetch(`${API_BASE_URL}/machine/cupWarmer/preheat`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, leadMinutes }),
    });
    if (!response.ok) throw new Error(`Failed to set cup warmer pre-warm (status ${response.status})`);
    const echo = await readCupWarmerPrewarm();
    return {
        prewarmEnabled: echo.prewarmEnabled ?? null,
        prewarmLeadMinutes: echo.prewarmLeadMinutes ?? null,
        prewarmActive: echo.prewarmActive ?? null,
    };
}

// ── Bengle: LED strip ───────────────────────────────────────────────────────
// State = { frontStrip, backStrip, frontSwitch }, each { awake, sleeping } as a
// 12-char hex 'RRRRGGGGBBBB'. 404 on a non-Bengle.
//
// These three are the whole surface -- there is no preview endpoint. Per
// rest_v1.yml and reaprime's de1handler.dart / led_strip_capability.dart:
//   PUT    writes the four palette MMR registers straight through. It is
//          immediate AND persistent; there is no staging latch.
//   commit is a documented compatibility no-op (202, no side effects). Kept
//          because it is the contract's "persist" verb, not because it does
//          anything today.
//   reset  RE-READS the registers and returns them. It is a truthful reload,
//          NOT a rollback -- the firmware cannot undo a persisted write.
// So anything that paints the strip temporarily (a colour preview, a sequence
// step) must PUT the colour and then PUT the real palette back itself; nothing
// on the server side will restore it. `frontSwitch` is ignored on write.
export async function getLedStrip() {
    const response = await fetch(`${API_BASE_URL}/machine/ledStrip`);
    if (!response.ok) throw new Error(`Failed to get LED strip (status ${response.status})`);
    return response.json();
}

export async function setLedStrip(state) {
    const response = await fetch(`${API_BASE_URL}/machine/ledStrip`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
    });
    if (!response.ok) throw new Error(`Failed to set LED strip (status ${response.status})`);
    return true;
}

export async function commitLedStrip() {
    const response = await fetch(`${API_BASE_URL}/machine/ledStrip/commit`, { method: 'POST' });
    if (!response.ok) throw new Error(`Failed to commit LED strip (status ${response.status})`);
    return true;
}

// Bengle live preview: lights the strips at a colour WITHOUT storing it. The
// four stored palette registers are untouched, so GET /machine/ledStrip never
// reports a preview back -- preview state belongs to the page, not the machine.
// It is also the only way to show an asleep colour on an awake machine, since
// firmware applies a stored colour only when the machine is already in that
// state.
//
// 404 means the connected machine is not a Bengle. That is a capability answer,
// not a failure, so it comes back as false for the caller to hide the control
// rather than as a thrown error.
//
// Each colour is exactly 12 hex characters (16-bit RRRRGGGGBBBB); anything else
// is rejected with 400 before a machine-write slot is taken. Callers debounce:
// on firmware older than Bengle#114 the live registers are not yet PERM_RW, so
// every changed frame is a flash write.
export async function previewLedStrip(colours) {
    const response = await fetch(`${API_BASE_URL}/machine/ledStrip/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(colours),
    });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`Failed to preview LED strip (status ${response.status})`);
    return true;
}

// End the preview and put the stored palette back. Without this a preview
// stands until the next sleep/wake transition, so every exit seam owes one.
// 503 is Decaid saying it could not read the stored palette back; there is
// nothing to retry from here and the next transition settles it, so it is
// reported as false rather than thrown.
export async function clearLedStripPreview() {
    const response = await fetch(`${API_BASE_URL}/machine/ledStrip/preview/clear`, { method: 'POST' });
    if (response.status === 404 || response.status === 503) return false;
    if (!response.ok) throw new Error(`Failed to clear LED strip preview (status ${response.status})`);
    return true;
}

export async function resetLedStrip() {
    const response = await fetch(`${API_BASE_URL}/machine/ledStrip/reset`, { method: 'POST' });
    if (!response.ok) throw new Error(`Failed to reset LED strip (status ${response.status})`);
    return response.json();
}

export async function getAppInfo() {
    const response = await fetch(`${API_BASE_URL}/info`);
    if (!response.ok) {
        throw new Error(`Failed to get app info: ${response.statusText}`);
    }
    return response.json();
}


export async function getDe1Settings() {
    // Mid-flash: nine MMR reads down a radio the firmware owns. Serve what we have.
    if (firmwareFlashInFlight && de1SettingsCache.data) return de1SettingsCache.data;

    // Check if we have cached data that is still fresh
    if (de1SettingsCache.data && de1SettingsCache.timestamp) {
        const now = Date.now();
        if (now - de1SettingsCache.timestamp < de1SettingsCache.TTL) {
            // Return cached data if it's still fresh
            return de1SettingsCache.data;
        }
    }

    if (de1SettingsCache.inFlight?.generation === de1SettingsCache.generation) return de1SettingsCache.inFlight.promise;
    const generation = de1SettingsCache.generation;
    const promise = (async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/machine/settings`);
            if (!response.ok) {
                const errorText = await response.text();
                const error = new Error(`Failed to get machine settings: ${response.statusText}`);
                error.status = response.status;
                error.statusText = response.statusText;
                error.responseBody = errorText;
                throw error;
            }
            const data = await response.json();
            if (generation === de1SettingsCache.generation) {
                de1SettingsCache.data = data;
                de1SettingsCache.timestamp = Date.now();
            }
            return data;
        } catch (error) {
            logger.error("Error in getDe1Settings:", error);
            if (error.status === 500) throw error;
            if (de1SettingsCache.data) return de1SettingsCache.data;
            return null;
        }
    })();
    de1SettingsCache.inFlight = { generation, promise };
    try {
        return await promise;
    } finally {
        if (de1SettingsCache.inFlight?.promise === promise) de1SettingsCache.inFlight = null;
    }
}

export async function setDe1Settings(settings) {
    try {
        const response = await fetch(`${API_BASE_URL}/machine/settings`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(settings),
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`Failed to set DE1 settings. Status: ${response.status}, Body: ${errorBody}`);
        }
        de1SettingsCache.generation += 1;
        if (de1SettingsCache.data) de1SettingsCache.data = { ...de1SettingsCache.data, ...settings };
        de1SettingsCache.timestamp = null; // expire, but keep data for the mid-flash and error fallbacks
        logger.info('DE1 settings updated successfully:', settings);
    } catch (error) {
        logger.error('Error setting DE1 settings:', error);
        throw error; // Re-throw to allow calling code to handle
    }
}

// Sync read of the refill-kit mode out of the advanced-settings cache below
// (fetched at boot by initMainPageOnce, refreshed by the settings page after a
// change). null until the first fetch lands -- callers treat that as "unknown"
// and behave as if there were no kit.
export function getCachedRefillKitSetting() {
    return de1AdvancedSettingsCache.data?.refillKitSetting ?? null;
}

export async function getDe1AdvancedSettings() {
    // Same reasoning as getDe1Settings: no MMR traffic while the flash runs.
    if (firmwareFlashInFlight && de1AdvancedSettingsCache.data) return de1AdvancedSettingsCache.data;

    // Check if we have cached data that is still fresh
    if (de1AdvancedSettingsCache.data && de1AdvancedSettingsCache.timestamp) {
        const now = Date.now();
        if (now - de1AdvancedSettingsCache.timestamp < de1AdvancedSettingsCache.TTL) {
            // Return cached data if it's still fresh
            return de1AdvancedSettingsCache.data;
        }
    }

    if (de1AdvancedSettingsCache.inFlight?.generation === de1AdvancedSettingsCache.generation) return de1AdvancedSettingsCache.inFlight.promise;
    const generation = de1AdvancedSettingsCache.generation;
    const promise = (async () => {
        const controller = new AbortController();
        const timeoutMs = 20000;
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const url = `${API_BASE_URL}/machine/settings/advanced`;
        logger.info(`Fetching advanced settings from: ${url}`);

        try {
            const response = await fetch(url, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (!response.ok) {
                const errorText = await response.text();
                const error = new Error(`Failed to get machine advanced settings: ${response.statusText}`);
                error.status = response.status;
                error.statusText = response.statusText;
                error.responseBody = errorText;
                throw error;
            }
            const data = await response.json();
            if (generation === de1AdvancedSettingsCache.generation) {
                de1AdvancedSettingsCache.data = data;
                de1AdvancedSettingsCache.timestamp = Date.now();
            }
            return data;
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                logger.error(`Error in getDe1AdvancedSettings: Request timed out after ${timeoutMs} ms.`);
            } else {
                logger.error("Error in getDe1AdvancedSettings:", error);
                if (error.status === 500) throw error;
            }
            if (de1AdvancedSettingsCache.data) return de1AdvancedSettingsCache.data;
            return null;
        }
    })();
    de1AdvancedSettingsCache.inFlight = { generation, promise };
    try {
        return await promise;
    } finally {
        if (de1AdvancedSettingsCache.inFlight?.promise === promise) de1AdvancedSettingsCache.inFlight = null;
    }
}

export async function setDe1AdvancedSettings(settings) {
    try {
        const response = await fetch(`${API_BASE_URL}/machine/settings/advanced`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(settings),
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`Failed to set DE1 advanced settings. Status: ${response.status}, Body: ${errorBody}`);
        }
        de1AdvancedSettingsCache.generation += 1;
        if (de1AdvancedSettingsCache.data) de1AdvancedSettingsCache.data = { ...de1AdvancedSettingsCache.data, ...settings };
        de1AdvancedSettingsCache.timestamp = null; // expire, but keep data for the mid-flash and error fallbacks
        logger.info('DE1 advanced settings updated successfully:', settings);
    } catch (error) {
        logger.error('Error setting DE1 advanced settings:', error);
        throw error; // Re-throw to allow calling code to handle
    }
}

export async function resetDe1Settings() {
    try {
        const response = await fetch(`${API_BASE_URL}/machine/settings/reset`, {
            method: 'DELETE',
        });
        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`Failed to reset DE1 settings. Status: ${response.status}, Body: ${errorBody}`);
        }
        de1SettingsCache.generation += 1;
        de1AdvancedSettingsCache.generation += 1;
        de1SettingsCache.timestamp = null; // expire, but keep data for the mid-flash and error fallbacks
        de1AdvancedSettingsCache.timestamp = null; // expire, but keep data for the mid-flash and error fallbacks
        logger.info('DE1 settings reset to defaults');
    } catch (error) {
        logger.error('Error resetting DE1 settings:', error);
        throw error;
    }
}

export async function setReaSettings(settings) {
    try {
        const response = await fetch(`${API_BASE_URL}/settings`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(settings),
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`Failed to set REA settings. Status: ${response.status}, Body: ${errorBody}`);
        }
        reatsettingscache.generation += 1;
        reatsettingscache.timestamp = null;
        globalThis.dispatchEvent?.(new Event('streamline:reasettingschange'));
        logger.info('REA settings updated successfully:', settings);
    } catch (error) {
        logger.error('Error setting REA settings:', error);
        throw error; // Re-throw to allow calling code to handle
    }
}

export async function ensureGatewayModeTracking() {
    const settings = await getReaSettings();
    if (settings && settings.gatewayMode !== 'tracking') {
        logger.info("Gateway mode is not 'tracking', attempting to set it.");
        try {
            const response = await fetch(`${API_BASE_URL}/settings`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ gatewayMode: 'tracking' }),
            });
            if (!response.ok) {
                throw new Error(`Failed to set gateway mode: ${response.statusText}`);
            }
            logger.info("Successfully set gateway mode to 'tracking'.");
        } catch (error) {
            logger.error("Error in ensureGatewayModeTracking POST:", error);
        }
    }
}

export async function getValueFromStore(namespace, key) {
    try {
        const response = await fetch(`${API_BASE_URL}/store/${namespace}/${key}`);
        if (response.status === 404) {
            return null; // Key not found, which is a valid case
        }
        if (!response.ok) {
            throw new Error(`API Error: ${response.status}`);
        }
        logger.info('getValueFromStore ok');
        return response.json();
    } catch (error) {
        logger.error(`Failed to get value for key '${key}':`, error);
        throw error;
    }
}

export async function setValueInStore(namespace, key, value) {
    try {
        const response = await fetch(`${API_BASE_URL}/store/${namespace}/${key}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(value),
        });
        if (!response.ok) {
            throw new Error(`API Error: ${response.status}`);
        }
        logger.info('setValueInStore ok');
        return true;
    } catch (error) {
        logger.error(`Failed to set value for key '${key}':`, error);
        throw error;
    }
}

export async function getShotIds() {
    const response = await fetch(`${API_BASE_URL}/shots/ids`);
    if (!response.ok) {
        throw new Error('Failed to get shot ids');
    }
    return response.json();
}

// Newest shot's metadata (no measurements) -- cheap probe for "did a shot land
// while we were away". Returns null when there is none or the server answers
// non-OK; a network failure throws, so callers must catch.
export async function getLatestShotSummary() {
    const response = await fetch(`${API_BASE_URL}/shots/latest`);
    if (!response.ok) return null;
    return response.json();
}

export async function getShots(options = {}) {
    const { limit = 20, offset = 0, grinderId, grinderModel, beanBatchId, coffeeName, coffeeRoaster, profileTitle, ids, orderBy = 'timestamp', order = 'desc' } = options;
    
    const params = new URLSearchParams();
    if (limit) params.append('limit', limit);
    if (offset) params.append('offset', offset);
    if (grinderId) params.append('grinderId', grinderId);
    if (grinderModel) params.append('grinderModel', grinderModel);
    if (beanBatchId) params.append('beanBatchId', beanBatchId);
    if (coffeeName) params.append('coffeeName', coffeeName);
    if (coffeeRoaster) params.append('coffeeRoaster', coffeeRoaster);
    if (profileTitle) params.append('profileTitle', profileTitle);
    if (ids) params.append('ids', Array.isArray(ids) ? ids.join(',') : ids);
    if (orderBy) params.append('orderBy', orderBy);
    if (order) params.append('order', order);
    
    const response = await fetch(`${API_BASE_URL}/shots?${params.toString()}`);
    if (!response.ok) {
        throw new Error('Failed to get shots');
    }
    return response.json();
}

export async function updateShot(id, shotData) {
    const response = await fetch(`${API_BASE_URL}/shots/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shotData),
    });
    if (!response.ok) {
        throw new Error(`Failed to update shot ${id}`);
    }
    return response.json();
}

export async function deleteShot(id) {
    const response = await fetch(`${API_BASE_URL}/shots/${id}`, {
        method: 'DELETE',
    });
    if (!response.ok) {
        throw new Error(`Failed to delete shot ${id}`);
    }
    return response.json();
}

export async function getBeans(includeArchived = false) {
    const response = await fetch(`${API_BASE_URL}/beans?includeArchived=${includeArchived}`);
    if (!response.ok) throw new Error('Failed to get beans');
    return response.json();
}

export async function createBean(beanData) {
    const response = await fetch(`${API_BASE_URL}/beans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(beanData),
    });
    if (!response.ok) throw new Error('Failed to create bean');
    return response.json();
}

export async function getBean(id) {
    const response = await fetch(`${API_BASE_URL}/beans/${id}`);
    if (!response.ok) throw new Error(`Failed to get bean ${id}`);
    return response.json();
}

export async function updateBean(id, beanData) {
    const response = await fetch(`${API_BASE_URL}/beans/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(beanData),
    });
    if (!response.ok) throw new Error(`Failed to update bean ${id}`);
    return response.json();
}

export async function deleteBean(id) {
    const response = await fetch(`${API_BASE_URL}/beans/${id}`, { method: 'DELETE' });
    if (!response.ok) throw new Error(`Failed to delete bean ${id}`);
    return response.json();
}

export async function getBeanBatches(beanId, includeArchived = false) {
    const response = await fetch(`${API_BASE_URL}/beans/${beanId}/batches?includeArchived=${includeArchived}`);
    if (!response.ok) throw new Error(`Failed to get batches for bean ${beanId}`);
    return response.json();
}

export async function createBeanBatch(beanId, batchData) {
    const response = await fetch(`${API_BASE_URL}/beans/${beanId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchData),
    });
    if (!response.ok) throw new Error(`Failed to create batch for bean ${beanId}`);
    return response.json();
}

export async function getBeanBatch(id) {
    const response = await fetch(`${API_BASE_URL}/bean-batches/${id}`);
    if (!response.ok) throw new Error(`Failed to get bean batch ${id}`);
    return response.json();
}

export async function updateBeanBatch(id, batchData) {
    const response = await fetch(`${API_BASE_URL}/bean-batches/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchData),
    });
    if (!response.ok) throw new Error(`Failed to update bean batch ${id}`);
    return response.json();
}

export async function deleteBeanBatch(id) {
    const response = await fetch(`${API_BASE_URL}/bean-batches/${id}`, { method: 'DELETE' });
    if (!response.ok) throw new Error(`Failed to delete bean batch ${id}`);
    return response.json();
}

export async function getGrinders(includeArchived = false) {
    const response = await fetch(`${API_BASE_URL}/grinders?includeArchived=${includeArchived}`);
    if (!response.ok) throw new Error('Failed to get grinders');
    return response.json();
}

export async function createGrinder(grinderData) {
    const response = await fetch(`${API_BASE_URL}/grinders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(grinderData),
    });
    if (!response.ok) throw new Error('Failed to create grinder');
    return response.json();
}

export async function getGrinder(id) {
    const response = await fetch(`${API_BASE_URL}/grinders/${id}`);
    if (!response.ok) throw new Error(`Failed to get grinder ${id}`);
    return response.json();
}

export async function updateGrinder(id, grinderData) {
    const response = await fetch(`${API_BASE_URL}/grinders/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(grinderData),
    });
    if (!response.ok) throw new Error(`Failed to update grinder ${id}`);
    return response.json();
}

export async function deleteGrinder(id) {
    const response = await fetch(`${API_BASE_URL}/grinders/${id}`, { method: 'DELETE' });
    if (!response.ok) throw new Error(`Failed to delete grinder ${id}`);
    return response.json();
}

export async function uploadMachineProfile(profileData) {
    const response = await fetch(`${API_BASE_URL}/machine/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
    });
    if (!response.ok) throw new Error('Failed to upload machine profile');
    return response.json();
}

export async function setWaterLevels(refillLevel) {
    const response = await fetch(`${API_BASE_URL}/machine/waterLevels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refillLevel: Math.trunc(refillLevel) }),
    });
    if (!response.ok) throw new Error(`Failed to set water levels (status ${response.status})`);
    return true;
}

// Bundled firmware catalog + the middleware's own update verdict. Needs no
// machine connection: offline, `machine` is null and eligibility is `unknown`,
// which summarizeFirmwareCatalog keeps distinct from "up to date".
// Returns null on any failure — the check is informational, never a blocker.
export async function getFirmwareCatalog() {
    try {
        const response = await fetch(`${API_BASE_URL}/machine/firmware`);
        if (!response.ok) throw new Error(`Failed to get firmware catalog (${response.status})`);
        return await response.json();
    } catch (error) {
        logger.error('Error getting firmware catalog:', error);
        return null;
    }
}

// Drives onProgress from the NDJSON stream both firmware endpoints answer with
// (erasing -> uploading* -> done | error). Resolves on `done`, rejects on
// `error` or a truncated stream — a stream that ends without `done` means CRC
// verification never confirmed, so it is NOT a success.
async function consumeFirmwareStream(response, onProgress) {
    if (!response.body?.getReader) throw new Error('Firmware response did not provide a progress stream');
    // ponytail: loaded on demand -- a firmware flash is a once-a-month
    // Settings action, not something boot should carry.
    const { splitNdjson, advanceFirmwareState, initialFirmwareState } = await import('./firmware-progress.js');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let state = initialFirmwareState;

    for (;;) {
        const { value, done: streamDone } = await reader.read();
        const chunk = streamDone ? '' : decoder.decode(value, { stream: true });
        const { events, rest } = splitNdjson(buffer, chunk, streamDone);
        buffer = rest;

        for (const event of events) {
            state = advanceFirmwareState(state, event);
            if (state.phase) onProgress?.(state);
        }
        if (state.phase === 'error') throw new Error(state.error);
        if (state.phase === 'done') return;
        if (streamDone) break;
    }

    throw new Error('Firmware stream ended before the update was confirmed');
}

// Pushes the raw file to the machine (developer/recovery path).
export async function uploadFirmware(firmwareFile, onProgress) {
    const response = await fetch(`${API_BASE_URL}/machine/firmware`, {
        method: 'POST',
        body: firmwareFile,
    });
    if (!response.ok) {
        const byStatus = {
            400: 'Firmware file is empty',
            409: 'A firmware update is already in progress',
            // Real DE1 images are well under 1 MB; a 413 here almost always means
            // the wrong file was picked (the picker has no accept filter).
            413: 'Firmware file is too large (max 16 MB) — check you selected the correct file',
            503: 'No machine connected',
        };
        throw new Error(byStatus[response.status] || `Failed to upload firmware (${response.status})`);
    }
    return consumeFirmwareStream(response, onProgress);
}

// Flashes a bundled catalog artifact by ID (the "Update" button path) — the
// middleware already has the file, so this needs no download step. `force`
// bypasses only the version-newer policy, never integrity/compatibility checks.
export async function applyFirmware(artifactId, onProgress, force = false) {
    const response = await fetch(`${API_BASE_URL}/machine/firmware/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ artifactId, force }),
    });
    if (!response.ok) {
        const byStatus = {
            400: 'Missing or malformed artifact ID',
            404: 'Unknown firmware artifact',
            409: 'A firmware update is already in progress',
            422: 'Firmware artifact failed validation',
            503: 'No machine connected',
        };
        throw new Error(byStatus[response.status] || `Failed to apply firmware (${response.status})`);
    }
    return consumeFirmwareStream(response, onProgress);
}

// Cancels an in-progress update; idempotent, safe to call with nothing
// running. The 202 body reports the operation's state at that instant (often
// still 'cancelling') -- the firmware stream's own 'error' event is what
// actually resolves the in-flight uploadFirmware/applyFirmware promise.
export async function cancelFirmwareUpdate() {
    const response = await fetch(`${API_BASE_URL}/machine/firmware`, { method: 'DELETE' });
    if (!response.ok) throw new Error(`Failed to cancel firmware update (${response.status})`);
    return response.json();
}

export async function getPlugins() {
    return dedupedGet('plugins', async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/plugins`);
            if (!response.ok) {
                throw new Error(`Failed to get plugins: ${response.statusText}`);
            }
            return await response.json();
        } catch (error) {
            logger.error("Error in getPlugins:", error);
            return null;
        }
    });
}

// `strict` reports failures instead of flattening them into {}. The lenient
// default keeps callers that only paint a form working, but a page that gates
// behaviour on a setting needs to know the read failed -- otherwise a dropped
// request renders every toggle "off" while the plugin is happily running.
export async function getPluginSettings(pluginId, { strict = false } = {}) {
    try {
        const response = await fetch(`${API_BASE_URL}/plugins/${pluginId}/settings`);
        if (!response.ok) {
            // If settings are not found (e.g., first time), return empty object rather than error
            if (response.status === 404) {
                return {};
            }
            throw new Error(`Failed to get plugin settings for ${pluginId}: ${response.statusText}`);
        }
        const settings = await response.json();
        logger.info(`Plugin settings for ${pluginId} retrieved successfully.`);
        return settings;
    } catch (error) {
        logger.error(`Error getting plugin settings for ${pluginId}:`, error);
        if (strict) throw error;
        return {}; // Return empty object on error to prevent UI from breaking
    }
}

export async function setPluginSettings(pluginId, settings) {
    try {
        const response = await fetch(`${API_BASE_URL}/plugins/${pluginId}/settings`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(settings),
        });

        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                pluginManagementProbe = null;
                pluginManagementProbeAt = 0;
                pluginManagementProbeInFlight = null;
                pluginManagementProbeGeneration += 1;
            }
            throw pluginEndpointError(pluginId, 'settings', response.status, await response.text());
        }
        logger.info(`Plugin settings for ${pluginId} updated successfully.`);
        document.dispatchEvent(new CustomEvent('streamline:plugins-changed', { detail: { pluginId } }));
        return true;
    } catch (error) {
        throw error; // Re-throw to allow calling code to handle
    }
}

const PLUGIN_MANAGEMENT_PROBE_TTL_MS = 5 * 60 * 1000;
let pluginManagementProbe = null;
let pluginManagementProbeAt = 0;
let pluginManagementProbeInFlight = null;
let pluginManagementProbeGeneration = 0;

export function probePluginManagement() {
    if (pluginManagementProbe && Date.now() - pluginManagementProbeAt < PLUGIN_MANAGEMENT_PROBE_TTL_MS) {
        return pluginManagementProbe;
    }
    if (pluginManagementProbeInFlight) return pluginManagementProbeInFlight;
    const generation = pluginManagementProbeGeneration;
    const probe = getPlugins()
        .then(plugins => {
            const target = pluginManagementProbeTarget(plugins);
            if (!target) return null;
            return fetch(`${API_BASE_URL}/plugins/${encodeURIComponent(target)}/settings`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ [PLUGIN_MANAGEMENT_PROBE_KEY]: null }),
            }).then(response => response.status);
        })
        .catch(() => null)
        .then(status => {
            if (generation === pluginManagementProbeGeneration) {
                if (pluginManagementProbeInFlight === probe) pluginManagementProbeInFlight = null;
                if (Number.isInteger(status)) {
                    pluginManagementProbe = probe;
                    pluginManagementProbeAt = Date.now();
                } else {
                    pluginManagementProbe = null;
                    pluginManagementProbeAt = 0;
                }
            }
            return status;
        });
    pluginManagementProbeInFlight = probe;
    return probe;
}

function pluginEndpointError(pluginId, endpoint, status, errorBody) {
    let details = null;
    try { details = JSON.parse(errorBody); } catch {}
    const pluginMessage = details?.message?.trim() || details?.error?.trim() || null;
    const error = new Error(pluginMessage
        || `Failed to call plugin endpoint ${pluginId}/${endpoint}. Status: ${status}${errorBody ? `, Body: ${errorBody}` : ''}`);
    error.status = status;
    error.endpoint = endpoint;
    error.pluginMessage = pluginMessage;
    if (typeof details?.code === 'string') error.code = details.code;
    return error;
}

export async function callPluginEndpoint(pluginId, endpoint, body, method = 'POST') {
    try {
        const response = await fetch(`${API_BASE_URL}/plugins/${pluginId}/${endpoint}`, {
            method: method,
            headers: {
                'Content-Type': 'application/json',
            },
            body: body ? JSON.stringify(body) : null,
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw pluginEndpointError(pluginId, endpoint, response.status, errorBody);
        }
        
        const contentType = response.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
            return await response.json();
        }
        return await response.text();
    } catch (error) {
        logger.error(`Error calling plugin endpoint ${pluginId}/${endpoint}:`, error);
        throw error;
    }
}

export async function getDisplayState() {
    try {
        const response = await fetch(`${API_BASE_URL}/display`);
        if (!response.ok) {
            throw new Error(`Failed to get display state: ${response.status}`);
        }
        return response.json();
    } catch (error) {
        logger.error('Error getting display state:', error);
        throw error;
    }
}

/** Black screen saver: a full black cover at brightness 0 instead of the image
 *  screensaver. Mutually exclusive with it -- the settings toggles enforce that --
 *  and OFF by default, so the image saver stays the out-of-box behaviour.
 *
 *  Named after the TCL setting of the same name, which is also a black page at
 *  brightness 0 (de1plus/utils.tcl:483-485). Neither app can truly power the
 *  panel off -- REA exposes no such command and TCL only calls `borg brightness`
 *  -- so a black cover at 0 is as dark as a sleeping tablet gets. */
export function isBlackScreenSaver() {
    return localStorage.getItem('blackScreenSaver') === 'true';
}

export function setBlackScreenSaver(enabled) {
    localStorage.setItem('blackScreenSaver', enabled ? 'true' : 'false');
    return !!enabled;
}

export function isCustomSaverBrightness() {
    return localStorage.getItem(SAVER_BRIGHTNESS_CUSTOM_KEY) === 'true';
}

export function setCustomSaverBrightnessEnabled(enabled) {
    localStorage.setItem(SAVER_BRIGHTNESS_CUSTOM_KEY, enabled ? 'true' : 'false');
    return !!enabled;
}

export function setSaverBrightness(value) {
    const level = resolveSaverBrightness({ custom: true, stored: value });
    localStorage.setItem(SAVER_BRIGHTNESS_KEY, String(level));
    return level;
}

export function getSaverBrightness() {
    if (isBlackScreenSaver()) return 0;
    return resolveSaverBrightness(parseSaverBrightnessSetting(
        localStorage.getItem(SAVER_BRIGHTNESS_CUSTOM_KEY),
        localStorage.getItem(SAVER_BRIGHTNESS_KEY),
    ));
}

export function dimDisplay() {
    try {
        // Remember where to come back to. requestedBrightness (not brightness) is
        // the user's intent -- they differ when REA's low-battery cap is active.
        // Skip capture if we are already dimmed, so a second dim cannot record
        // the saver level as the thing to restore.
        const current = lastDisplayState?.requestedBrightness;
        if (typeof current === 'number' && current !== getSaverBrightness()) {
            brightnessBeforeDim = current;
        } else if (brightnessBeforeDim === null && lastRestoredBrightness !== null
            && lastRestoredBrightness !== getSaverBrightness()) {
            // restore -> quick re-dim: the socket has not echoed the restored level yet.
            brightnessBeforeDim = lastRestoredBrightness;
        }
        sendDisplayCommand({
            command: 'setBrightness',
            brightness: getSaverBrightness()
        });
    } catch (error) {
        logger.error('Error dimming display:', error);
        throw error;
    }
}

export function restoreDisplay() {
    try {
        // Restore what the user had, not a hardcoded 100 -- per the API, 100 means
        // "hand back to OS-managed brightness", so restoring to it discarded any
        // level set on the settings slider on every sleep/wake cycle. TCL restores
        // to its app_brightness setting for the same reason (de1plus/utils.tcl:496).
        // The remembered level is the fallback: it survives an app restart, where
        // the in-memory capture does not.
        const level = brightnessBeforeDim ?? rememberedBrightness ?? 100;
        sendDisplayCommand({
            command: 'setBrightness',
            brightness: level
        });
        lastRestoredBrightness = level;
        brightnessBeforeDim = null;
    } catch (error) {
        logger.error('Error restoring display:', error);
        throw error;
    }
}

/** The user's brightness, remembered across restarts. Read once at boot by
 *  restoreBrightnessFromStorage() so restoreDisplay() can fall back to it
 *  synchronously. */
let rememberedBrightness = null;

/** Persist a brightness the user actually chose. Not called for the saver dim,
 *  which is a transient state, nor for the wake restore, which replays it. */
export function rememberBrightness(value) {
    const v = Math.min(100, Math.max(0, parseInt(value, 10)));
    if (!Number.isFinite(v)) return;
    rememberedBrightness = v;
    persistLastValue(BRIGHTNESS_LAST_VALUE_KEY, v);
}

/**
 * Boot: re-apply the remembered brightness.
 *
 * REA does not persist it -- ReaSettings has no brightness field, only the
 * lowBatteryBrightnessLimit toggle -- so after a restart the panel comes back at
 * whatever the OS decides and the user's choice is gone. This also rescues the
 * case where the app died while the saver had it dimmed to 0, which otherwise
 * leaves the tablet dark with no way back except the settings slider you cannot
 * see. Pushes only when the live level actually differs, via resyncIfDrifted.
 */
export async function restoreBrightnessFromStorage() {
    try {
        await openDB();
        const remembered = await getSetting(BRIGHTNESS_LAST_VALUE_KEY);
        if (remembered == null) return;
        rememberedBrightness = remembered;
        const live = lastDisplayState?.brightness;
        if (live != null && live !== remembered) {
            sendDisplayCommand({ command: 'setBrightness', brightness: remembered });
        }
    } catch (e) {
        logger.warn('restoreBrightnessFromStorage failed:', e);
    }
}

/** Wake-lock defaults ON: absent key means never-touched, not opted-out. */
export function isWakeLockEnabled() {
    const stored = localStorage.getItem('wakeLockEnabled');
    return stored === null ? true : stored === 'true';
}

/** Load a chosen profile onto the machine when it wakes from sleep. Default OFF. */
export function isWakeProfileEnabled() {
    return localStorage.getItem('wakeProfileEnabled') === 'true';
}

export function getWakeProfileId() {
    return localStorage.getItem('wakeProfileId') || '';
}

export async function enableWakeLock() {
    try {
        const response = await fetch(`${API_BASE_URL}/display/wakelock`, {
            method: 'POST',
        });
        if (!response.ok) {
            throw new Error(`Failed to enable wake-lock: ${response.status}`);
        }
        return response.json();
    } catch (error) {
        logger.error('Error enabling wake-lock:', error);
        throw error;
    }
}

export async function disableWakeLock() {
    try {
        const response = await fetch(`${API_BASE_URL}/display/wakelock`, {
            method: 'DELETE',
        });
        if (!response.ok) {
            throw new Error(`Failed to disable wake-lock: ${response.status}`);
        }
        return response.json();
    } catch (error) {
        logger.error('Error disabling wake-lock:', error);
        throw error;
    }
}

export async function signalHeartbeat() {
    try {
        const response = await fetch(`${API_BASE_URL}/machine/heartbeat`, {
            method: 'POST',
        });
        if (!response.ok) {
            throw new Error(`Failed to signal heartbeat: ${response.status}`);
        }
        return response.json();
    } catch (error) {
        logger.error('Error signaling heartbeat:', error);
        throw error;
    }
}

// --- Manual WiFi scale endpoints ---------------------------------------------
// Auto-discovered (DNS-SD) WiFi scales show up in the device list with no extra
// calls; these drive MANUAL IP/hostname entry for networks where mDNS is blocked.

/** List manually-added WiFi scale endpoints → ["192.168.1.42", ...]. */
export async function listWifiScales() {
    try {
        const response = await fetch(`${API_BASE_URL}/devices/wifi`);
        if (!response.ok) throw new Error(`Failed to list WiFi scales: ${response.status}`);
        const data = await response.json();
        return data.endpoints || [];
    } catch (error) {
        logger.error('Error listing WiFi scales:', error);
        throw error;
    }
}

/** Add a WiFi scale by IP/hostname. Returns the updated endpoint list. */
export async function addWifiScale(host) {
    try {
        const response = await fetch(`${API_BASE_URL}/devices/wifi`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host }),
        });
        if (!response.ok) throw new Error(`Failed to add WiFi scale: ${response.status}`);
        const data = await response.json();
        return data.endpoints || [];
    } catch (error) {
        logger.error('Error adding WiFi scale:', error);
        throw error;
    }
}

/** Remove a manual WiFi scale endpoint. Returns the updated endpoint list. */
export async function removeWifiScale(host) {
    try {
        const response = await fetch(`${API_BASE_URL}/devices/wifi`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host }),
        });
        if (!response.ok) throw new Error(`Failed to remove WiFi scale: ${response.status}`);
        const data = await response.json();
        return data.endpoints || [];
    } catch (error) {
        logger.error('Error removing WiFi scale:', error);
        throw error;
    }
}

// Forget a remembered device: drops it from the persistent registry so a
// currently-absent (`available: false`) device stops appearing in the list.
// deviceId goes in the body (serial/WiFi ids aren't URL-path-safe).
export async function forgetDevice(deviceId) {
    try {
        const response = await fetch(`${API_BASE_URL}/devices/forget`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId }),
        });
        if (!response.ok) throw new Error(`Failed to forget device: ${response.status}`);
        return true;
    } catch (error) {
        logger.error('Error forgetting device:', error);
        throw error;
    }
}

// Presence API functions
export async function getPresenceSettings() {
    try {
        const response = await fetch(`${API_BASE_URL}/presence/settings`);
        if (!response.ok) {
            const error = new Error(`Failed to get presence settings: ${response.status} ${response.statusText}`);
            logger.error('Error getting presence settings:', error);
            throw error;
        }
        return response.json();
    } catch (error) {
        if (!error.message.includes('Failed to get')) {
            logger.error('Error getting presence settings:', error);
        }
        throw error;
    }
}

export async function setPresenceSettings(settings) {
    try {
        const response = await fetch(`${API_BASE_URL}/presence/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings)
        });
        if (!response.ok) {
            const error = new Error(`Failed to update presence settings: ${response.status} ${response.statusText}`);
            logger.error('Error updating presence settings:', error);
            throw error;
        }
        return response.json();
    } catch (error) {
        if (!error.message.includes('Failed to update')) {
            logger.error('Error updating presence settings:', error);
        }
        throw error;
    }
}

export async function getPresenceSchedules() {
    try {
        const response = await fetch(`${API_BASE_URL}/presence/schedules`);
        if (!response.ok) {
            const error = new Error(`Failed to get schedules: ${response.status} ${response.statusText}`);
            logger.error('Error getting presence schedules:', error);
            throw error;
        }
        return response.json();
    } catch (error) {
        if (!error.message.includes('Failed to get')) {
            logger.error('Error getting presence schedules:', error);
        }
        throw error;
    }
}

export async function createPresenceSchedule(schedule) {
    try {
        const response = await fetch(`${API_BASE_URL}/presence/schedules`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(schedule)
        });
        if (!response.ok) {
            const error = new Error(`Failed to create schedule: ${response.status} ${response.statusText}`);
            logger.error('Error creating presence schedule:', error);
            throw error;
        }
        return response.json();
    } catch (error) {
        if (!error.message.includes('Failed to create')) {
            logger.error('Error creating presence schedule:', error);
        }
        throw error;
    }
}

export async function updatePresenceSchedule(id, schedule) {
    try {
        const response = await fetch(`${API_BASE_URL}/presence/schedules/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(schedule)
        });
        if (!response.ok) {
            const error = new Error(`Failed to update schedule ${id}: ${response.status} ${response.statusText}`);
            logger.error('Error updating presence schedule:', error);
            throw error;
        }
        return response.json();
    } catch (error) {
        if (!error.message.includes('Failed to update')) {
            logger.error('Error updating presence schedule:', error);
        }
        throw error;
    }
}

export async function deletePresenceSchedule(id) {
    try {
        const response = await fetch(`${API_BASE_URL}/presence/schedules/${id}`, {
            method: 'DELETE'
        });
        if (!response.ok) {
            const error = new Error(`Failed to delete schedule ${id}: ${response.status} ${response.statusText}`);
            logger.error('Error deleting presence schedule:', error);
            throw error;
        }
        return response.json();
    } catch (error) {
        if (!error.message.includes('Failed to delete')) {
            logger.error('Error deleting presence schedule:', error);
        }
        throw error;
    }
}

export async function getAllSkins() {
    const response = await fetch(`${API_BASE_URL}/webui/skins`);
    if (!response.ok) throw new Error(`Failed to get skins: ${response.status} ${response.statusText}`);
    return response.json();
}

export async function getServedSkinVersion() {
    const response = await fetch(new URL('../../skin-manifest.json', import.meta.url), { cache: 'no-store' });
    if (!response.ok) throw new Error(`Failed to read the served skin manifest: ${response.status}`);
    return (await response.json()).version;
}

export async function getDefaultSkin() {
    const response = await fetch(`${API_BASE_URL}/webui/skins/default`);
    if (!response.ok) throw new Error(`Failed to get default skin: ${response.status} ${response.statusText}`);
    return response.json();
}

export async function enablePlugin(pluginId) {
    const response = await fetch(`${API_BASE_URL}/plugins/${encodeURIComponent(pluginId)}/enable`, { method: 'POST' });
    if (!response.ok) throw new Error(`Failed to enable plugin ${pluginId}: ${response.status} ${response.statusText}`);
    const result = await response.json();
    document.dispatchEvent(new CustomEvent('streamline:plugins-changed', { detail: { pluginId } }));
    return result;
}

export async function disablePlugin(pluginId) {
    const response = await fetch(`${API_BASE_URL}/plugins/${encodeURIComponent(pluginId)}/disable`, { method: 'POST' });
    if (!response.ok) throw new Error(`Failed to disable plugin ${pluginId}: ${response.status} ${response.statusText}`);
    const result = await response.json();
    document.dispatchEvent(new CustomEvent('streamline:plugins-changed', { detail: { pluginId } }));
    return result;
}

// Plugin distribution is Decaid's job: it records where each plugin came from
// (.rea_source.json) and installs updates itself on its normal update cadence.
// These three cover everything Streamline needs — no direct GitHub calls, so no
// rate limits, and no second opinion about what "latest" means.
// Whether a Decent account is linked. Linking itself happens in Decaid's own
// settings -- the bridge exposes only this status read (GET /account/decent), no
// login endpoint -- so pages that need an account can gate on it but must send
// the user to the Decent app to link one.
export async function getDecentAccountStatus() {
    const response = await fetch(`${API_BASE_URL}/account/decent`);
    if (!response.ok) throw new Error(`Failed to read Decent account status: ${response.status} ${response.statusText}`);
    const body = await response.json();
    return { loggedIn: !!body?.loggedIn };
}

export async function installPluginFromRelease(repo, { assetName, includePrerelease } = {}) {
    const response = await fetch(`${API_BASE_URL}/plugins/install/github-release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, ...(assetName ? { assetName } : {}), ...(includePrerelease ? { includePrerelease } : {}) })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Failed to install ${repo}: ${response.status} ${response.statusText}`);
    return body;
}

// Checks every GitHub-backed plugin. Updates that need no new permission are
// installed by Decaid during this call; ones that do land as pendingUpdate on
// GET /plugins, so re-read the list afterwards to see what happened.
export async function checkPluginUpdates() {
    const response = await fetch(`${API_BASE_URL}/plugins/update`, { method: 'POST' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Plugin update check failed: ${response.status} ${response.statusText}`);
    return body;
}

// Installs the exact candidate recorded in pendingUpdate. A 409 means the source
// moved since the permission delta was shown — Decaid records the new candidate
// as the pending update, so the caller must re-read /plugins and have the fresh
// delta approved rather than retrying this call.
export async function approvePluginUpdate(pluginId) {
    const response = await fetch(`${API_BASE_URL}/plugins/${encodeURIComponent(pluginId)}/update/approve`, { method: 'POST' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(body.error || `Failed to approve update for ${pluginId}: ${response.status} ${response.statusText}`);
        error.status = response.status;
        throw error;
    }
    return body;
}

// Decaid attempts every skin and answers any failure -- including a partial one,
// where some skins did update -- with HTTP 500 and a JSON `{ error }` that says
// why in plain language (rest_v1.yml documents this). When GitHub's quota is
// gone that message carries the cooldown and reset time, so throwing the status
// alone turned the one useful sentence into "500 Internal Server Error" on
// screen (decaid #1118).
export async function updateSkins() {
    const response = await fetch(`${API_BASE_URL}/webui/skins/update`, { method: 'POST' });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
        const reason = typeof body?.error === 'string' && body.error.trim()
            ? body.error.trim()
            : `${response.status} ${response.statusText}`;
        const error = new Error(reason);
        // The caller phrases 401 and 429 itself: Decaid's own words for those
        // two are "Missing or malformed bearer token" and a bare retry count,
        // neither of which tells the user what to do. See updateSkin().
        error.status = response.status;
        throw error;
    }
    return body;
}

export async function getLogFiles() {
    const read = async path => {
        const res = await fetch(`${API_BASE_URL}/${path}`);
        if (res.status === 404) return '';
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
    };
    return Promise.all([
        read('logs?kb=4096&order=asc'),
        read('webview/logs?order=asc'),
    ]);
}

// Decaid answers a refused or failed submission with a JSON body that says why
// -- "Failed to create GitHub issue" when GitHub refused it, a connection
// message when the tablet has no route to github.com, "You must be logged in to
// your Decent account", "Feedback service is not configured". Throwing the
// status alone turned every one of those into "Error: HTTP 500" on screen, which
// told the user nothing and told us nothing either.
export async function submitFeedback(payload) {
    const res = await fetch(`${API_BASE_URL}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.success === false) {
        const reason = body?.errorMessage || body?.message || body?.error;
        const error = new Error(reason ? `${reason} (HTTP ${res.status})` : `HTTP ${res.status}`);
        error.status = res.status;
        throw error;
    }
    return body || {};
}

// Stream a Derek answer through Decaid's relay. Calls onEvent({event, data})
// per SSE frame; resolves when the stream ends. Abort via `signal`.
export async function streamDerekAnswer(request, onEvent, signal) {
    const body = typeof request === 'string' ? { query: request } : request;
    const res = await fetch(`${API_BASE_URL}/derek/answers/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, include_documents: true, include_videos: true }),
        signal,
    });
    if (!res.ok) throw new Error(`Derek HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSse(buffer);
        buffer = parsed.rest;
        parsed.events.forEach(onEvent);
    }
}
