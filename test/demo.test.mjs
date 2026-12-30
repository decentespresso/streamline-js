import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDemoHost } from '../src/demo/boot.js';
import { createDemoDecaid, normalizeProfile, DEMO_PROFILE_FILES } from '../src/demo/demo-decaid.js';

const rawProfiles = DEMO_PROFILE_FILES.map(file =>
    JSON.parse(readFileSync(new URL(`../src/profiles/${file}`, import.meta.url), 'utf8')));

function startDemo() {
    const decaid = createDemoDecaid({ profiles: rawProfiles, now: () => Date.parse('2026-12-30T10:00:00Z') });
    const listen = path => {
        const frames = [];
        decaid.subscribe(path, frame => frames.push(frame));
        return frames;
    };
    const run = seconds => { for (let i = 0; i < seconds * 10; i += 1) decaid.tick(); };
    return { decaid, listen, run, get: path => decaid.request('GET', path).body };
}

test('the demo starts only on the public site and the local demo host', () => {
    for (const host of ['decentespresso.github.io', 'demo.localhost']) assert.equal(isDemoHost(host), true, host);
    for (const host of ['localhost', '127.0.0.1', '192.168.1.20', 'github.io.example.com', 'tablet.local', '', undefined]) {
        assert.equal(isDemoHost(host), false, String(host));
    }
});

test('every demo profile pulls a shot that reaches its target weight', () => {
    for (const raw of rawProfiles) {
        const { decaid, listen, run, get } = startDemo();
        const profile = normalizeProfile(raw);
        decaid.request('PUT', 'workflow', undefined, { profile, context: { targetYield: profile.target_weight } });
        const shotStates = listen('machine/shotState');
        assert.equal(decaid.request('PUT', 'machine/state/espresso').status, 200);
        run(120);
        const shot = get(`shots/${get('shots/latest').id}`);
        const seconds = shot.measurements.length / 10;
        assert.equal(shot.stopReason, 'targetWeight', `${raw.title}: ${shot.stopReason} after ${seconds}s at ${shot.annotations.actualYield}g`);
        assert.ok(Math.abs(shot.annotations.actualYield - profile.target_weight) < 1.5, `${raw.title}: ${shot.annotations.actualYield}g`);
        assert.ok(seconds > 10 && seconds < 90, `${raw.title}: ${seconds}s`);
        assert.ok(Math.max(...shot.measurements.map(m => m.machine.pressure)) <= 11);
        assert.deepEqual(shotStates.map(frame => frame.state), ['preheating', 'pouring', 'stopping', 'finished', 'idle']);
        assert.equal(get('machine/state').state.state, 'idle');
    }
});

test('connecting the other DE1 changes whether it has a GHC', () => {
    const { decaid, listen, run, get } = startDemo();
    const frames = listen('devices');
    assert.equal(get('machine/info').GHC, false);
    decaid.command('devices', { command: 'connect', deviceId: 'demo-de1-ghc' });
    assert.equal(decaid.request('GET', 'machine/info').status, 503);
    run(1);
    assert.equal(get('machine/info').GHC, true);
    assert.equal(frames.find(frame => frame.operation === 'connect').outcome, 'connected');
    assert.deepEqual(get('devices').filter(device => device.type === 'machine' && device.state === 'connected').map(device => device.id), ['demo-de1-ghc']);
});

test('the demo scale tares, disconnects and comes back with a scan', () => {
    const { decaid, listen, run, get } = startDemo();
    const frames = listen('scale/snapshot');
    decaid.request('PUT', 'machine/state/hotWater');
    run(5);
    assert.ok(frames.at(-1).weight > 10);
    decaid.request('PUT', 'machine/state/idle');
    decaid.request('PUT', 'scale/tare');
    run(1);
    assert.equal(frames.at(-1).weight, 0);
    decaid.command('devices', { command: 'disconnect', deviceId: 'demo-scale' });
    assert.deepEqual(frames.at(-1), { status: 'disconnected' });
    decaid.request('POST', 'settings', undefined, { blockOnNoScale: true });
    assert.equal(decaid.request('PUT', 'machine/state/espresso').body.type, 'block_no_scale');
    decaid.command('devices', { command: 'scan', connect: true });
    run(2);
    assert.equal(get('devices').find(device => device.id === 'demo-scale').state, 'connected');
});

test('stopping a shot early saves it, and changes are kept until reload', () => {
    const { decaid, run, get } = startDemo();
    const seeded = get('shots/ids').length;
    decaid.request('PUT', 'machine/state/espresso');
    run(8);
    decaid.request('PUT', 'machine/state/idle');
    assert.equal(get('shots/latest').stopReason, 'apiStop');
    assert.equal(get('shots/ids').length, seeded + 1);
    assert.equal(get('shots/latest').measurements, undefined);
    decaid.request('PUT', 'workflow', undefined, { context: { grinderSetting: '12' } });
    assert.equal(get('workflow').context.grinderSetting, '12');
    assert.equal(get('workflow').context.targetDoseWeight, 18);
    decaid.request('POST', 'store/ns/a/b', undefined, 5);
    assert.equal(get('store/ns/a/b'), 5);
    assert.equal(decaid.request('GET', 'store/ns/missing').status, 404);
    assert.equal(decaid.request('POST', 'feedback', undefined, {}).status, 404);
});
