import test from 'node:test';
import assert from 'node:assert/strict';
import { stepTankTemp } from '../src/modules/tank-temp.js';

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
