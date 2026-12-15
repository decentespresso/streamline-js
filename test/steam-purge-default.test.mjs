import test from 'node:test';
import assert from 'node:assert/strict';
import { purgeDefaultMarker, shouldWriteTwoTapStop } from '../src/modules/steam-purge-default.js';

test('only a first launch is marked for the Two Tap Stop default', () => {
    assert.equal(purgeDefaultMarker(null, null), 'pending');
    assert.equal(purgeDefaultMarker(null, '4'), 'done');
    assert.equal(purgeDefaultMarker('done', null), 'done');
    assert.equal(purgeDefaultMarker('pending', '2'), 'pending');
});

test('writes only for a pending marker on a machine reporting Normal', () => {
    assert.equal(shouldWriteTwoTapStop('pending', 0), true);
    assert.equal(shouldWriteTwoTapStop('pending', 1), false);
    assert.equal(shouldWriteTwoTapStop('pending', undefined), false);
    assert.equal(shouldWriteTwoTapStop('done', 0), false);
});
