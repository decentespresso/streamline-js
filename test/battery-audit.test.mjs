import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createBatteryAudit } from '../src/modules/battery-audit.js';
import { parseTranslationColumn } from '../src/modules/i18n-parser.js';

const frame = (overrides = {}) => ({
    devices: [],
    charging: {
        mode: 'balanced',
        nightModeEnabled: false,
        currentPhase: 'inactive',
        batteryPercent: 41,
        usbChargerOn: false,
        isEmergency: false,
        ...overrides,
    },
});

test('logs once per change, not once per frame', () => {
    const lines = [];
    const audit = createBatteryAudit((line) => lines.push(line));
    audit(frame());
    audit(frame());
    audit(frame({ batteryPercent: 40, usbChargerOn: true }));
    assert.deepEqual(lines, [
        'battery: 41% usb=off mode=balanced phase=inactive',
        'battery: 40% usb=on mode=balanced phase=inactive',
    ]);
});

test('ignores frames without charging data', () => {
    const lines = [];
    const audit = createBatteryAudit((line) => lines.push(line));
    audit(null);
    audit({ devices: [] });
    assert.deepEqual(lines, []);
});

const readSource = path => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const settingsSource = readSource('settings/settings.js');

function sliceSettings(from, to) {
    const start = settingsSource.indexOf(from);
    const end = settingsSource.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return settingsSource.slice(start, end);
}

function renderSmartCharging(reaSettings) {
    return new Function('reaSettings', `
        const getTranslation = key => key;
        const document = { documentElement: { getAttribute: () => 'light' } };
        ${sliceSettings('function minutesToTimeString', '// Helper: convert HH:MM')}
        ${sliceSettings('export function renderUsbChargerModeSettings', 'function renderEspressoStartRows').replace('export ', '')}
        return renderUsbChargerModeSettings(reaSettings);
    `)(reaSettings);
}

test('every Smart Charging label is translated', () => {
    const html = ['disabled', 'highAvailability', 'balanced', 'longevity']
        .map(chargingMode => renderSmartCharging({ chargingMode, nightModeEnabled: true })).join('');
    const keys = [...html.matchAll(/data-i18n-key="([^"]+)"/g)].map(match => match[1]);
    const visible = html.replace(/<[^>]*>/g, '\n').split('\n').map(text => text.trim()).filter(Boolean);
    assert.deepEqual(visible.filter(text => !keys.includes(text)), []);

    const csv = readSource('ui/de1 gui translation - Sheet1.csv');
    for (const language of ['fr', 'de', 'zh-hans', 'ar', 'nl']) {
        const { table } = parseTranslationColumn(csv, language);
        assert.deepEqual(keys.filter(key => !table[key]), [], language);
    }
});

test('only the selected charging mode says when charging starts', () => {
    const startsFor = chargingMode => renderSmartCharging({ chargingMode }).match(/(?<=>)starts charging at \d+%/g);
    assert.equal(startsFor('disabled'), null);
    assert.deepEqual(startsFor('highAvailability'), ['starts charging at 80%']);
    assert.deepEqual(startsFor('balanced'), ['starts charging at 40%']);
    assert.deepEqual(startsFor('longevity'), ['starts charging at 45%']);
});

test('Smart Charging does not depend on a connected machine', () => {
    const loading = sliceSettings("case 'usbchargermode':", "case 'machineinfo':");
    assert.doesNotMatch(loading, /de1/);
    assert.match(settingsSource, /renderUsbChargerModeSettings\(settingsCache\.rea\)/);
});

test('a night mode time is saved without repainting, and a cleared one is ignored', () => {
    const window = {};
    const calls = [];
    new Function('window', 'updateReaSetting', `
        ${sliceSettings('function timeStringToMinutes', '// Render Steam settings')}
        ${sliceSettings('window.handleNightModeTimeChange', '// The Bluetooth pages paint')}
    `)(window, (...args) => calls.push(args));

    window.handleNightModeTimeChange('sleep', '');
    window.handleNightModeTimeChange('sleep', '22:30');
    window.handleNightModeTimeChange('morning', '09:45');
    assert.deepEqual(calls, [
        ['nightModeSleepTime', 1350, false],
        ['nightModeMorningTime', 585, false],
    ]);
});
