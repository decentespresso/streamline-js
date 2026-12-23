import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
    celsiusToFahrenheit,
    fahrenheitToCelsius,
    formatTemp,
    fromDisplayTemp,
    displayStepToCelsius,
    boundToDisplay,
} from '../src/modules/units.js';

test('celsiusToFahrenheit: known reference points', () => {
    assert.equal(celsiusToFahrenheit(0), 32);
    assert.equal(celsiusToFahrenheit(100), 212);
    assert.equal(celsiusToFahrenheit(-40), -40);
});

test('fahrenheitToCelsius: inverts celsiusToFahrenheit', () => {
    for (const c of [0, 20, 93.5, 100, -40]) {
        assert.ok(Math.abs(fahrenheitToCelsius(celsiusToFahrenheit(c)) - c) < 1e-9);
    }
});

test('formatTemp: defaults to Celsius with the configured precision', () => {
    assert.equal(formatTemp(93.25, 1), '93.3°c');
    assert.equal(formatTemp(93.25, 0), '93°c');
});

test('formatTemp: non-finite input renders a placeholder, never a fake reading', () => {
    assert.equal(formatTemp(NaN), '-');
    assert.equal(formatTemp(undefined), '-');
    assert.equal(formatTemp(Infinity), '-');
});

// fromDisplayTemp / displayStepToCelsius / boundToDisplay all branch on the
// current unit preference, which lives behind setTempUnit() (touches
// localStorage/document — unavailable in this DOM-free harness). Only the
// default Celsius identity branch is exercisable here; the Fahrenheit branch
// is covered indirectly via celsiusToFahrenheit/fahrenheitToCelsius above,
// which every branch delegates to.

test('fromDisplayTemp: Celsius default is the identity function', () => {
    assert.equal(fromDisplayTemp(93), 93);
    assert.equal(fromDisplayTemp(0), 0);
});

test('displayStepToCelsius: Celsius default passes the step through unchanged', () => {
    assert.equal(displayStepToCelsius(1), 1);
    assert.equal(displayStepToCelsius(5), 5);
});

test('boundToDisplay: Celsius default rounds to the nearest whole degree', () => {
    assert.equal(boundToDisplay(93), 93);
    assert.equal(boundToDisplay(93.4), 93);
    assert.equal(boundToDisplay(93.5), 94);
});

async function bootUnits(shared, deviceCopy) {
    const source = readFileSync(new URL('../src/modules/units.js', import.meta.url), 'utf8')
        .replace(/import .*;\r?\n/, '').replaceAll('export ', '');
    const storage = shared === null ? {} : { tempUnit: shared };
    const sharedWrites = [];
    const device = { tempUnit: deviceCopy };
    const units = new Function(
        'localStorage', 'openDB', 'getSetting', 'setSetting', 'requestAnimationFrame', 'document', 'CustomEvent',
        `${source}\nreturn { initUnits, getTempUnit };`,
    )(
        {
            getItem: key => storage[key] ?? null,
            setItem: (key, value) => { sharedWrites.push(value); storage[key] = value; },
        },
        async () => {},
        async key => device[key],
        async (key, value) => { device[key] = value; },
        callback => callback(),
        { dispatchEvent() {} },
        class {},
    );
    await units.initUnits();
    return { unit: units.getTempUnit(), sharedWrites, deviceCopy: device.tempUnit };
}

test('initUnits: the unit shared between devices beats this device\'s older copy', async () => {
    assert.deepEqual(await bootUnits('F', 'C'), { unit: 'F', sharedWrites: [], deviceCopy: 'F' });
    assert.deepEqual(await bootUnits('C', 'F'), { unit: 'C', sharedWrites: [], deviceCopy: 'C' });
});

test('initUnits: the device copy is only a fallback and is never pushed to the other devices', async () => {
    assert.deepEqual(await bootUnits(null, 'F'), { unit: 'F', sharedWrites: [], deviceCopy: 'F' });
    assert.deepEqual(await bootUnits(null, undefined), { unit: 'C', sharedWrites: [], deviceCopy: undefined });
});
