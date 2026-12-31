// Restores the user's own flow multipliers.
//
// Flow calibration now belongs to the Auto Flow Calibration plugin, which
// keeps a manual multiplier per profile on the machine. Older builds of this
// skin pushed per-profile weightFlowMultiplier / volumeFlowMultiplier into
// POST /api/v1/settings when a profile became active, so a machine can still
// be sitting on some profile's number with the user's own value only in KV.
// Every profile switch resolves that: the baseline goes back, and nothing
// per-profile is ever pushed again.

import { logger } from './logger.js';

export const FLOW_CAL_NAMESPACE = 'streamlineFlowCalibration';
export const FLOW_CAL_STATE_KEY = 'state';
export const FLOW_CAL_KEYS = Object.freeze(['weightFlowMultiplier', 'volumeFlowMultiplier']);

// Decaid's own defaults (settings_service.dart): what a fresh install reports,
// and the only sane fallback when /settings answers without these keys.
export const FLOW_CAL_DEFAULTS = Object.freeze({ weightFlowMultiplier: 1, volumeFlowMultiplier: 0.3 });

// The settings round-trip is a JSON double, and the spinners step by 0.05, so
// exact equality would call 0.30000000000000004 a user edit and adopt it as a
// new baseline. One part in a million is far below anything a user can type.
const EPSILON = 1e-6;

let client = null;  // injected in tests; otherwise api.js, imported lazily
let cachedState = null;
let stateLoaded = false;
let applyChain = Promise.resolve();

// api.js pulls in DOM-touching modules — keep this file importable on its own.
async function apiClient() {
    return client ||= await import('./api.js');
}

/** Test seam: swap the api.js surface this module uses. Returns a restore fn. */
export function setFlowCalibrationClient(stub) {
    client = stub;
    return () => { client = null; };
}

/** Test seam: forget the cached KV state between cases. */
export function resetFlowCalibrationState() {
    cachedState = null;
    stateLoaded = false;
    applyChain = Promise.resolve();
}

/** The finite flow-calibration numbers in `source`, and nothing else. */
export function pickFlowCalibration(source) {
    const out = {};
    for (const key of FLOW_CAL_KEYS) {
        const value = Number(source?.[key]);
        if (Number.isFinite(value)) out[key] = value;
    }
    return out;
}

export function sameFlowCalibration(a, b) {
    return FLOW_CAL_KEYS.every(key => Math.abs(Number(a?.[key]) - Number(b?.[key])) < EPSILON);
}

/**
 * Decide what the machine's global multipliers should be now that `override`
 * (the active profile's saved numbers, or null) is in charge.
 *
 * `current` is what /settings reports, `state` is {baseline, applied} as this
 * module last persisted it. Pure — every caller-visible effect is in the result.
 */
export function resolveFlowCalibration({ current, state, override } = {}) {
    const live = { ...FLOW_CAL_DEFAULTS, ...pickFlowCalibration(current) };

    // The live value still being the one we wrote means nobody touched the
    // global page since, so the stored baseline is still the user's own number.
    // Anything else — including the very first run, where nothing was written —
    // means the live value IS the user's number.
    const ours = state?.applied && sameFlowCalibration(state.applied, live);
    const baseline = ours
        ? { ...live, ...pickFlowCalibration(state.baseline) }
        : live;

    const desired = { ...baseline, ...pickFlowCalibration(override) };
    return {
        baseline,
        desired,
        write: !sameFlowCalibration(desired, live),
        state: { baseline, applied: desired }
    };
}

async function loadState() {
    if (stateLoaded) return cachedState;
    try {
        const { getValueFromStore } = await apiClient();
        const raw = await getValueFromStore(FLOW_CAL_NAMESPACE, FLOW_CAL_STATE_KEY);
        cachedState = raw && typeof raw === 'object' ? raw : null;
    } catch (e) {
        // No Decaid, or nothing stored yet: treat the live value as the baseline.
        logger.info(`Flow calibration state unavailable: ${e.message}`);
        cachedState = null;
    }
    stateLoaded = true;
    return cachedState;
}

async function saveState(state) {
    cachedState = state;
    stateLoaded = true;
    try {
        const { setValueInStore } = await apiClient();
        await setValueInStore(FLOW_CAL_NAMESPACE, FLOW_CAL_STATE_KEY, state);
    } catch (e) {
        // In-memory state still carries this session; only a reload loses it.
        logger.warn('Failed to persist flow calibration baseline:', e);
    }
}

/**
 * Put the user's own multipliers back, writing only when the live value is
 * wrong. Safe to call on every profile switch, and never throws. Calls are
 * serialized: two overlapping ones would both read the live value before
 * either POST landed.
 */
export function restoreFlowCalibrationBaseline() {
    const run = applyChain.then(() => applyNow());
    applyChain = run.catch(() => {});
    return run;
}

async function applyNow() {
    try {
        const { getReaSettings, setReaSettings } = await apiClient();
        const [current, state] = await Promise.all([getReaSettings(), loadState()]);
        const result = resolveFlowCalibration({ current, state, override: null });

        if (result.write) {
            await setReaSettings(result.desired);
            logger.info('Flow calibration restored:', result.desired);
        }
        if (!state || !sameFlowCalibration(state.baseline, result.state.baseline)
            || !sameFlowCalibration(state.applied, result.state.applied)) {
            await saveState(result.state);
        }
        return result;
    } catch (e) {
        logger.warn('Failed to restore flow calibration:', e);
        return null;
    }
}
