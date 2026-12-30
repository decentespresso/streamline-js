import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createBatteryAudit } from '../src/modules/battery-audit.js';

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
