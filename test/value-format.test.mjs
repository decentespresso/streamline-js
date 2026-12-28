import test from 'node:test';
import assert from 'node:assert/strict';
import { stepValue, formatGrind, formatRatio, formatStartPeakEnd, phaseBounds } from '../src/modules/value-format.js';

test('stepValue drops float noise', () => {
    assert.equal(stepValue(16.4, 1, -1), 15.4);
    assert.equal(stepValue(16.3, 1, 1), 17.3);
    assert.equal(stepValue(0.1, 0.2, 1), 0.3);
});

test('formatRatio keeps the second decimal only when it matters', () => {
    assert.equal(formatRatio(41 / 16.3), '2.52');
    assert.equal(formatRatio(2), '2.0');
    assert.equal(formatRatio(2.5), '2.5');
    assert.equal(formatRatio(36 / 18), '2.0');
});

test('formatGrind keeps the saved value and named positions, so a step starts from the truth', () => {
    assert.equal(formatGrind('4.25'), '4.25');
    assert.equal(formatGrind('21.00'), '21');
    assert.equal(formatGrind('A-3'), 'A-3');
    assert.equal(formatGrind('14B'), '14B');
    assert.equal(formatGrind(null), '');
    assert.equal(stepValue(Number(formatGrind('4.25')), 0.01, 1), 4.26);
    assert.ok(Number.isNaN(Number(formatGrind('14B'))));
});

test('formatStartPeakEnd shows a peak even when the phase ends where it started', () => {
    assert.equal(formatStartPeakEnd([2, 9, 2], 1), '2.0→9.0→2.0');
    assert.equal(formatStartPeakEnd([2, 9, 3], 1), '2.0→9.0→3.0');
    assert.equal(formatStartPeakEnd([2, 9], 1), '2.0→9.0');
    assert.equal(formatStartPeakEnd([2, 2], 1), '2.0');
    assert.equal(formatStartPeakEnd([], 1), '-');
});

test('phaseBounds gives a shot without preinfusion no preinfusion samples', () => {
    assert.deepEqual(phaseBounds(['pouring', 'pouring']), { piEnd: -1, exStart: 0 });
    assert.deepEqual(phaseBounds(['preinfusion', 'preinfusion', 'pouring']), { piEnd: 1, exStart: 2 });
    assert.deepEqual(phaseBounds(['preinfusion']), { piEnd: 0, exStart: -1 });
});
