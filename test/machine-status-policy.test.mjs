import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { resolveStatusStateKey, machineErrorLabel, isActionTailSubstate, offerPumpPurge, offerRefillRetry, hotWaterStopsAtWeight, isHeatingState, isMachineRunning, isFrontSwitchOff } from '../src/modules/machine-status-policy.js';

// Recorded [status, substate] frames. app.js builds the status from the MachineState
// and never appends the filler `idle` substate, so the substate arrives separately.
const espresso = [
    ['Espresso', 'idle'], ['Espresso', 'preparingForShot'], ['Espresso', 'preinfusion'],
    ['Espresso', 'pouring'], ['Espresso', 'pouringDone'], ['Espresso', 'idle'],
];
const steam = [['Steam', 'idle'], ['Steam', 'pouring'], ['Steam', 'puffing'], ['Steam', 'idle']];

test('no frame of an action state resolves to idle', () => {
    for (const [status, substate] of [...espresso, ...steam]) {
        assert.notEqual(resolveStatusStateKey(status, substate), 'idle', `${status}/${substate}`);
    }
});

test('action substates still resolve from the substate', () => {
    assert.equal(resolveStatusStateKey('Espresso', 'preinfusion'), 'preinfusion');
    assert.equal(resolveStatusStateKey('Espresso', 'pouring'), 'pouring');
    assert.equal(resolveStatusStateKey('Steam', 'pouring'), 'pouring');
});

test('state-level keys never resolve from the substate', () => {
    for (const substate of ['idle', 'sleeping', 'disconnected', 'error', 'heating']) {
        assert.equal(resolveStatusStateKey('Espresso', substate), '', substate);
    }
});

test('state-level keys still resolve from the status', () => {
    assert.equal(resolveStatusStateKey('Idle', 'idle'), 'idle');
    assert.equal(resolveStatusStateKey('Sleeping', ''), 'sleeping');
    assert.equal(resolveStatusStateKey('Disconnected', undefined), 'disconnected');
    assert.equal(resolveStatusStateKey('Heating 12s', 'idle'), 'heating');
    assert.equal(resolveStatusStateKey('Error', 'idle'), 'error');
    assert.equal(resolveStatusStateKey('Busy', 'idle'), 'busy');
});

test('the tail predicate is true for pouringDone and puffing only', () => {
    assert.equal(isActionTailSubstate('pouringDone'), true);
    assert.equal(isActionTailSubstate('puffing'), true);
    for (const substate of ['pouring', 'idle', 'pausedSteam', 'preinfusion', undefined]) {
        assert.equal(isActionTailSubstate(substate), false, String(substate));
    }
});

// ── Retry for a refill kit that has stopped (issue #178) ────────────────────
//
// needsWater on a machine with a kit is not only "the tank is empty": the kit
// covers a normal fill, and the same state is where the machine waits after the
// kit has stopped. de1app's page sends start_refill_kit on any tap and gates
// only the hint on the DE1 substate; decaid collapses that substate into `idle`
// (decaid#1062), so the retry follows the state, gated on the kit.

test('the refill retry is offered through needsWater on a machine with a kit', () => {
    assert.equal(offerRefillRetry('needsWater', true), true);
});

test('no refill retry without a kit, or before machine info is read', () => {
    // Without a kit nothing is waiting to be told to try again; null is the
    // "not read yet" value isRefillKitPresent() returns before the first fetch.
    assert.equal(offerRefillRetry('needsWater', false), false);
    assert.equal(offerRefillRetry('needsWater', null), false);
    assert.equal(offerRefillRetry('needsWater', undefined), false);
});

test('no refill retry outside needsWater', () => {
    for (const state of ['idle', 'espresso', 'steam', 'sleeping', 'heating', '', undefined]) {
        assert.equal(offerRefillRetry(state, true), false, String(state));
    }
});

// The markup and the lookup are written apart in ui.js, and a mismatch between
// them would render a Retry that silently does nothing.
const uiSource = readFileSync(new URL('../src/modules/ui.js', import.meta.url), 'utf8');

test('the retry element id is written once and used by both halves', () => {
    const id = uiSource.match(/const REFILL_RETRY_ID = '([^']+)'/)?.[1];
    assert.equal(id, 'refill-retry-indicator');
    assert.match(uiSource, /id="\$\{REFILL_RETRY_ID\}"/, 'the markup uses the constant');
    assert.match(uiSource, /getElementById\(REFILL_RETRY_ID\)/, 'the handler looks up the constant');
    // The retry must send the state decaid turns into the firmware's Refill
    // request; any other state would do something else entirely.
    assert.match(uiSource, /setMachineState\(MachineState\.NEEDS_WATER\)/);
});

test('hot water stops at weight only with the setting on, a scale and no full gateway', () => {
    assert.equal(hotWaterStopsAtWeight({}, true), true);
    assert.equal(hotWaterStopsAtWeight({ stopHotWaterAtWeight: false }, true), false);
    assert.equal(hotWaterStopsAtWeight({ gatewayMode: 'full' }, true), false);
    assert.equal(hotWaterStopsAtWeight({}, false), false);
});

test('a machine error names its fix, or its code when there is no known fix', () => {
    assert.equal(resolveStatusStateKey('Idle (Error No A C)', 'errorNoAC'), 'error');
    assert.deepEqual(machineErrorLabel('errorNoAC'), { key: 'Turn on the front switch', code: '' });
    assert.equal(resolveStatusStateKey('Idle (Error Front Switch Off)', 'errorFrontSwitchOff'), 'error');
    assert.deepEqual(machineErrorLabel('errorFrontSwitchOff'), { key: 'Turn on the front switch', code: '' });
    assert.deepEqual(machineErrorLabel('errorBootFill'), { key: 'Please add water', code: '' });
    assert.deepEqual(machineErrorLabel('errorTSensor'), { key: 'Machine error', code: 'TSensor' });
    for (const substate of ['idle', '', undefined]) {
        assert.deepEqual(machineErrorLabel(substate), { key: 'Machine error', code: '' }, String(substate));
    }
});

test('only the two front switch codes count as the front switch being off', () => {
    for (const substate of ['errorFrontSwitchOff', 'errorNoAC']) assert.equal(isFrontSwitchOff(substate), true, substate);
    for (const substate of ['errorBootFill', 'errorTSensor', 'purgeFill', 'idle', '', null, undefined]) {
        assert.equal(isFrontSwitchOff(substate), false, String(substate));
    }
});

test('a scheduled wake heats and rests like idle', () => {
    for (const state of ['idle', 'schedIdle']) {
        assert.equal(isHeatingState(state, 'preparingForShot'), true, state);
        assert.equal(isHeatingState(state, 'idle'), false, state);
        assert.equal(isMachineRunning(state), false, state);
    }
    assert.equal(isHeatingState('espresso', 'preparingForShot'), false);
    for (const state of ['espresso', 'steam', 'flush', 'descaling']) assert.equal(isMachineRunning(state), true, state);
    for (const state of ['sleeping', 'error']) assert.equal(isMachineRunning(state), false, state);
});

test('a required pump purge replaces Ready, but not a front switch warning or a running purge', () => {
    for (const substate of ['pumpPurgeNeeded', 'preparingForShot', 'idle', undefined]) {
        assert.equal(offerPumpPurge('idle', substate, true), true, String(substate));
    }
    assert.equal(offerPumpPurge('schedIdle', 'idle', true), true);
    assert.equal(offerPumpPurge('idle', 'errorNoAC', true), false);
    assert.equal(offerPumpPurge('idle', 'errorFrontSwitchOff', true), false);
    for (const state of ['pistonPurge', 'busy', 'sleeping', 'needsWater', 'error']) {
        assert.equal(offerPumpPurge(state, 'idle', true), false, state);
    }
    for (const required of [false, null, undefined]) assert.equal(offerPumpPurge('idle', 'idle', required), false, String(required));
});

test('the pump purge status label is a translation-sheet key', () => {
    const csv = readFileSync(new URL('../src/ui/de1 gui translation - Sheet1.csv', import.meta.url), 'utf8');
    const label = uiSource.match(/PUMP_PURGE_ID\}.*getTranslation\('([^']+)'\)/)?.[1];
    assert.equal(label, 'Run Pump Purge Now');
    assert.ok(csv.includes(`\n${label},`));
});
