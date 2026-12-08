import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildShotShareUrl,
    decentShareSupportedFromStatus,
    decentShotUrls,
    findDecentShotTs,
    shotMachineSerial,
    shotProfileDocument,
    shotPulledAtSeconds,
    shotShareFilenameStem,
    wasUploadedToDecent,
} from '../src/modules/shot-share-link.js';

const shot = {
    id: 'shot-123',
    createdAt: '2026-11-25T17:16:54.000Z',
    workflow: {
        name: 'Morning',
        machine: { serialNumber: '12760' },
        profile: { title: 'Adaptive v3', steps: [] },
    },
    annotations: { extras: { uploaded_to_decent: 1795627100 } },
    measurements: [{ machine: { timestamp: '2026-11-25T17:16:58.000Z' } }],
};

test('share url points the phone at the tablet, not localhost', () => {
    assert.equal(
        buildShotShareUrl({ host: '192.168.1.40', port: '3000', shotId: 'shot-123' }),
        'http://192.168.1.40:3000/share.html?shot=shot-123',
    );
});

test('share url carries the Decent serial and second only when both are known', () => {
    assert.equal(
        buildShotShareUrl({ host: '10.0.0.5', port: '3000', shotId: 'a b', decent: { serial: '12760', ts: 1795627014 } }),
        'http://10.0.0.5:3000/share.html?shot=a+b&sn=12760&dts=1795627014',
    );
    assert.equal(
        buildShotShareUrl({ host: '10.0.0.5', port: '3000', shotId: 'x', decent: { serial: '12760', ts: null } }),
        'http://10.0.0.5:3000/share.html?shot=x',
    );
});

test('share url needs a host and a shot', () => {
    assert.equal(buildShotShareUrl({ host: '', port: '3000', shotId: 'x' }), null);
    assert.equal(buildShotShareUrl({ host: '10.0.0.5', port: '3000', shotId: '' }), null);
});

test('a mock machine has no Decent account behind it', () => {
    assert.equal(shotMachineSerial(shot), '12760');
    assert.equal(shotMachineSerial({ workflow: { machine: { serialNumber: 'mock-1' } } }), null);
    assert.equal(shotMachineSerial({}), null);
});

test('shot second comes from the UTC stamp, falling back to the first frame', () => {
    assert.equal(shotPulledAtSeconds(shot), 1795627014);
    // `timestamp` is naive local time, so createdAt wins when both are present.
    assert.equal(shotPulledAtSeconds({ ...shot, timestamp: '2026-11-25T09:16:54.000' }), 1795627014);
    assert.equal(shotPulledAtSeconds({ measurements: shot.measurements }), 1795627018);
    assert.equal(shotPulledAtSeconds({}), null);
});

test('only an uploaded shot can have a public page', () => {
    assert.equal(wasUploadedToDecent(shot), true);
    assert.equal(wasUploadedToDecent({ annotations: { extras: {} } }), false);
    assert.equal(wasUploadedToDecent({}), false);
});

test('decent urls address the shot by serial and second, with the server-rendered png', () => {
    assert.deepEqual(decentShotUrls('12760', 1795627014), {
        page: 'https://decentespresso.com/shot/12760/1795627014',
        png: 'https://decentespresso.com/shot/12760/1795627014.png',
    });
    assert.equal(decentShotUrls('12760', null), null);
    assert.equal(decentShotUrls('12760', 1795627014.5), null);
    assert.equal(decentShotUrls(null, 1795627014), null);
});

test('the account listing settles the second, by shot id', () => {
    const rows = [{ id: 'other', ts: 1795627000 }, { id: 'shot-123', ts: 1795627014 }];
    assert.equal(findDecentShotTs(rows, 'shot-123'), 1795627014);
    assert.equal(findDecentShotTs(rows, 'missing'), null);
    assert.equal(findDecentShotTs(null, 'shot-123'), null);
});

test('the profile travels without the measurements', () => {
    assert.deepEqual(shotProfileDocument(shot), { title: 'Adaptive v3', steps: [] });
    assert.equal(shotProfileDocument({ workflow: {} }), null);
});

test('download filenames carry the shot time and profile', () => {
    assert.equal(shotShareFilenameStem(shot), '2026-11-25-17-16-54-adaptive-v3');
    assert.equal(shotShareFilenameStem({ timestamp: '2026-11-25T17:16:54.000Z' }), '2026-11-25-17-16-54-shot');
});

test('a 403 from the share probe means this decaid cannot share a shot', () => {
    assert.equal(decentShareSupportedFromStatus(403), false);
});

test('any other share-probe status counts as supported', () => {
    for (const status of [200, 400, 401, 404, 500]) {
        assert.equal(decentShareSupportedFromStatus(status), true);
    }
});
