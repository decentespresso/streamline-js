import test from 'node:test';
import assert from 'node:assert/strict';
import { displayWaterAlertLevel, snapWaterAlertLevel, stepTankTemp } from '../src/modules/water-tank.js';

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


test('plus turns heating on at the minimum, minus below it turns it off', () => {
    assert.equal(stepTankTemp('Off', 1, 10, 40), 10);
    assert.equal(stepTankTemp('Off', -1, 10, 40), 0);
    assert.equal(stepTankTemp('10', -1, 10, 40), 0);
    assert.equal(stepTankTemp('5', -1, 10, 40), 0);
});

test('steps stay inside the range', () => {
    assert.equal(stepTankTemp('10', 1, 10, 40), 11);
    assert.equal(stepTankTemp('11', -1, 10, 40), 10);
    assert.equal(stepTankTemp('40', 1, 10, 40), 40);
});
