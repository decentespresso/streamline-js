// Flow calibration belongs to the Auto Flow Calibration plugin. What is left
// here is the restore: a machine an older build left on some profile's
// multiplier goes back to the user's own value, and no per-profile number is
// ever pushed again.
// Run: node --test test/flow-calibration.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    FLOW_CAL_DEFAULTS,
    FLOW_CAL_KEYS,
    FLOW_CAL_NAMESPACE,
    FLOW_CAL_STATE_KEY,
    pickFlowCalibration,
    resolveFlowCalibration,
    restoreFlowCalibrationBaseline,
    setFlowCalibrationClient,
    resetFlowCalibrationState,
} from '../src/modules/flow-calibration.js';
import { OVERRIDE_KEYS } from '../src/modules/profile-overrides.js';

const GLOBAL = { weightFlowMultiplier: 1, volumeFlowMultiplier: 0.3 };

// ─── The decision itself ────────────────────────────────────────────────────

test('a profile with no calibration leaves the machine alone', () => {
    const r = resolveFlowCalibration({ current: GLOBAL, state: null, override: null });
    assert.equal(r.write, false);
    assert.deepEqual(r.desired, GLOBAL);
    assert.deepEqual(r.baseline, GLOBAL, 'the live value becomes the baseline on the first run');
});

test("a profile's own numbers are pushed, and the live value is kept as the baseline", () => {
    const r = resolveFlowCalibration({
        current: GLOBAL, state: null,
        override: { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 },
    });
    assert.equal(r.write, true);
    assert.deepEqual(r.desired, { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 });
    assert.deepEqual(r.state.baseline, GLOBAL);
    assert.deepEqual(r.state.applied, r.desired);
});

test('switching to a profile without a calibration restores the baseline', () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    const r = resolveFlowCalibration({
        current: applied,
        state: { baseline: GLOBAL, applied },
        override: null,
    });
    assert.equal(r.write, true);
    assert.deepEqual(r.desired, GLOBAL, 'back to the number that held before any profile override');
    assert.deepEqual(r.state.applied, GLOBAL);
});

test('one overridden key still restores the other from the baseline', () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    const r = resolveFlowCalibration({
        current: applied,
        state: { baseline: { weightFlowMultiplier: 1.1, volumeFlowMultiplier: 0.25 }, applied },
        override: { weightFlowMultiplier: 0.9 },
    });
    assert.deepEqual(r.desired, { weightFlowMultiplier: 0.9, volumeFlowMultiplier: 0.25 });
});

test('switching between two calibrated profiles keeps the original baseline', () => {
    const first = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    const r = resolveFlowCalibration({
        current: first,
        state: { baseline: GLOBAL, applied: first },
        override: { weightFlowMultiplier: 0.8, volumeFlowMultiplier: 0.2 },
    });
    assert.deepEqual(r.desired, { weightFlowMultiplier: 0.8, volumeFlowMultiplier: 0.2 });
    assert.deepEqual(r.state.baseline, GLOBAL, 'the baseline is the user value, not the last profile value');
});

test('an edit on the global Flow calibration page becomes the new baseline', () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    // The user moved the global page while a profile override was applied:
    // the live value is no longer what we wrote, so it is theirs, not ours.
    const edited = { weightFlowMultiplier: 1.2, volumeFlowMultiplier: 0.5 };
    const r = resolveFlowCalibration({
        current: edited,
        state: { baseline: GLOBAL, applied },
        override: null,
    });
    assert.deepEqual(r.baseline, edited);
    assert.equal(r.write, false, 'nothing to push — the user value is already live');
});

test('re-applying the same profile is a no-op, not a repeated write', () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    const r = resolveFlowCalibration({
        current: applied,
        state: { baseline: GLOBAL, applied },
        override: applied,
    });
    assert.equal(r.write, false);
});

test('float noise from the settings round-trip is not read as a user edit', () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.30000000000000004 };
    const r = resolveFlowCalibration({
        current: applied,
        state: { baseline: GLOBAL, applied: { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.3 } },
        override: null,
    });
    assert.deepEqual(r.baseline, GLOBAL, 'baseline survives; 0.3 and 0.30000000000000004 are the same number');
});

test('settings without the keys fall back to Decaid defaults, and junk is ignored', () => {
    assert.deepEqual(resolveFlowCalibration({ current: {}, state: null, override: null }).baseline,
        { ...FLOW_CAL_DEFAULTS });
    assert.deepEqual(pickFlowCalibration({ weightFlowMultiplier: 'x', volumeFlowMultiplier: 0.4, gatewayMode: 'full' }),
        { volumeFlowMultiplier: 0.4 });
});

// ─── Wiring: what actually reaches Decaid ───────────────────────────────────

function stubApi({ settings = { ...GLOBAL }, store = {} } = {}) {
    const posted = [];
    const written = [];
    setFlowCalibrationClient({
        getReaSettings: async () => ({ ...settings }),
        setReaSettings: async (next) => { posted.push(next); Object.assign(settings, next); },
        getValueFromStore: async (ns, key) => store[`${ns}/${key}`] ?? null,
        setValueInStore: async (ns, key, value) => { written.push([ns, key, value]); store[`${ns}/${key}`] = value; },
    });
    resetFlowCalibrationState();
    return { settings, posted, written, store };
}

test('a profile override can no longer carry a flow multiplier', () => {
    assert.deepEqual(OVERRIDE_KEYS.filter(key => FLOW_CAL_KEYS.includes(key)), []);
});

test('a machine an older build left on a profile multiplier is put back', async () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    const api = stubApi({
        settings: { ...applied },
        store: { [`${FLOW_CAL_NAMESPACE}/${FLOW_CAL_STATE_KEY}`]: { baseline: GLOBAL, applied } },
    });

    await restoreFlowCalibrationBaseline();

    assert.deepEqual(api.posted, [GLOBAL]);
    assert.deepEqual(api.settings, GLOBAL);
    assert.deepEqual(api.store[`${FLOW_CAL_NAMESPACE}/${FLOW_CAL_STATE_KEY}`],
        { baseline: GLOBAL, applied: GLOBAL });
});

test('a machine already on the baseline is not written to again', async () => {
    const api = stubApi();
    await restoreFlowCalibrationBaseline();
    await restoreFlowCalibrationBaseline();
    assert.deepEqual(api.posted, []);
});

test('an edit on the global page is adopted as the new baseline', async () => {
    const edited = { weightFlowMultiplier: 1.2, volumeFlowMultiplier: 0.4 };
    const api = stubApi({
        settings: { ...edited },
        store: { [`${FLOW_CAL_NAMESPACE}/${FLOW_CAL_STATE_KEY}`]: { baseline: GLOBAL, applied: GLOBAL } },
    });

    await restoreFlowCalibrationBaseline();

    assert.deepEqual(api.posted, [], 'the live value IS the user\'s number');
    assert.deepEqual(api.store[`${FLOW_CAL_NAMESPACE}/${FLOW_CAL_STATE_KEY}`],
        { baseline: edited, applied: edited });
});

test('a profile switch survives Decaid being unreachable', async () => {
    setFlowCalibrationClient({
        getReaSettings: async () => { throw new Error('no decaid'); },
        setReaSettings: async () => { throw new Error('no decaid'); },
        getValueFromStore: async () => { throw new Error('no decaid'); },
        setValueInStore: async () => { throw new Error('no decaid'); },
    });
    resetFlowCalibrationState();
    assert.equal(await restoreFlowCalibrationBaseline(), null);
});

// Regression: two calls used to read /settings before either POST landed, so
// the second decided against a stale reading.
test('overlapping restores are serialized into one write', async () => {
    const applied = { weightFlowMultiplier: 1.4, volumeFlowMultiplier: 0.5 };
    const api = stubApi({
        settings: { ...applied },
        store: { [`${FLOW_CAL_NAMESPACE}/${FLOW_CAL_STATE_KEY}`]: { baseline: GLOBAL, applied } },
    });

    await Promise.all([restoreFlowCalibrationBaseline(), restoreFlowCalibrationBaseline()]);

    assert.deepEqual(api.posted, [GLOBAL]);
    assert.deepEqual(api.settings, GLOBAL);
});
