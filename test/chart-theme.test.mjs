import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carryShotLayout } from '../src/modules/chart-theme.js';

const marker = (x, color) => ({ type: 'line', x0: x, x1: x, line: { color, width: 2, dash: 'longdash' } });

test('a theme switch carries the shot x-axis and step markers in the new marker colour', () => {
    const dark = {
        xaxis: { gridcolor: '#1E202B', range: [0, 27], autorange: false, dtick: 5 },
        shapes: [marker(3, '#7f8bbb'), marker(9, '#7f8bbb')]
    };
    const light = {
        xaxis: { gridcolor: '#E8E8E8', range: [0, 40], autorange: false, dtick: 1 },
        shapes: []
    };

    carryShotLayout(dark, light, '#7c7c7c');

    assert.deepEqual(light.xaxis, { gridcolor: '#E8E8E8', range: [0, 27], autorange: false, dtick: 5 });
    assert.deepEqual(light.shapes.map(s => [s.x0, s.line.color, s.line.dash]), [[3, '#7c7c7c', 'longdash'], [9, '#7c7c7c', 'longdash']]);
    assert.equal(dark.shapes[0].line.color, '#7f8bbb');
});

test('an autoranged x-axis drops the stale range on the new layout', () => {
    const from = { xaxis: { autorange: true, dtick: 1 }, shapes: [] };
    const to = { xaxis: { range: [0, 40], autorange: false, dtick: 5 }, shapes: [marker(2, '#7f8bbb')] };

    carryShotLayout(from, to, '#7c7c7c');

    assert.deepEqual(to.xaxis, { autorange: true, dtick: 1 });
    assert.deepEqual(to.shapes, []);
});
