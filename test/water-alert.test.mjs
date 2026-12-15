import test from 'node:test';
import assert from 'node:assert/strict';
import { displayWaterAlertLevel, snapWaterAlertLevel } from '../src/modules/water-alert.js';

test('shows the level the machine reports, even outside the preset steps', () => {
    assert.equal(displayWaterAlertLevel('1'), 1);
    assert.equal(displayWaterAlertLevel('3'), 3);
    assert.equal(displayWaterAlertLevel(null), 15);
    assert.equal(displayWaterAlertLevel(''), 15);
});

test('typed values still snap to the preset steps', () => {
    assert.equal(snapWaterAlertLevel(0), 1);
    assert.equal(snapWaterAlertLevel(4), 5);
    assert.equal(snapWaterAlertLevel(99), 30);
    assert.equal(snapWaterAlertLevel(NaN), 15);
});
