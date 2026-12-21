import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { grindStepFromInfo, workflowGrindStep, workflowGrindRange, grindDecimals } from '../src/modules/grinder-step.js';

const numeric = { kind: 'numeric', min: 0, max: 40, step: 0.5 };
const info = { capabilities: ['grindSetting'], controls: { grindSetting: numeric } };

test('grindStepFromInfo: the declared numeric step of a settable grinder, else null', () => {
    assert.equal(grindStepFromInfo(info), 0.5);
    assert.equal(grindStepFromInfo({ capabilities: ['grindSetting'], controls: { grindSetting: { kind: 'numeric', min: 1, max: 80, step: 1 } } }), 1);
    assert.equal(grindStepFromInfo({ capabilities: ['grindSetting'], controls: { grindSetting: { kind: 'numeric', min: 1, max: 80 } } }), null);
    assert.equal(grindStepFromInfo({ capabilities: ['rpmControl'], controls: { grindSetting: numeric } }), null);
    assert.equal(grindStepFromInfo({ capabilities: ['grindSetting'], controls: { grindSetting: { kind: 'opaque' } } }), null);
    assert.equal(grindStepFromInfo({ capabilities: ['grindSetting'], controls: { grindSetting: { kind: 'numeric', min: 0, max: 9, step: 0 } } }), null);
    assert.equal(grindStepFromInfo(null), null);
});

test('workflowGrindStep: numeric grinders with a sane small step only', () => {
    assert.equal(workflowGrindStep({ settingType: 'numeric', settingSmallStep: 0.2 }), 0.2);
    assert.equal(workflowGrindStep({ settingSmallStep: 0.25 }), 0.25);
    assert.equal(workflowGrindStep({ settingType: 'preset', settingSmallStep: 0.2 }), null);
    for (const bad of [null, 0, -0.1, 101, NaN, '0.2', undefined]) {
        assert.equal(workflowGrindStep({ settingType: 'numeric', settingSmallStep: bad }), null);
    }
    assert.equal(workflowGrindStep(null), null);
});

test('grindDecimals: the step\'s own places, one to two', () => {
    assert.equal(grindDecimals(0.1), 1);
    assert.equal(grindDecimals(0.25), 2);
    assert.equal(grindDecimals(0.125), 2);
});

// --- the -/+ bounds the workflow's grinder declares (DYE2 writes them to extras) ---------

test('a numeric grinder declaring a range hands the tile both bounds', () => {
    assert.deepEqual(workflowGrindRange({ settingType: 'numeric', extras: { settingMin: 0, settingMax: 50 } }),
        { min: 0, max: 50 });
    assert.deepEqual(workflowGrindRange({ extras: { settingMin: 0, settingMax: 50 } }),
        { min: 0, max: 50 }, 'settingType defaults to numeric, as it does for the step');
    assert.deepEqual(workflowGrindRange({ extras: { settingMax: 50 } }),
        { min: null, max: 50 }, 'one bound alone is a bound: the other stays the tile default');
});

test('no declared range leaves the tile on its own bounds', () => {
    for (const g of [null, undefined, {}, { extras: {} }, { extras: { settingMin: null } }]) {
        assert.deepEqual(workflowGrindRange(g), { min: null, max: null });
    }
    assert.deepEqual(workflowGrindRange({ extras: { settingMin: '0', settingMax: '50' } }),
        { min: null, max: null }, 'a string is not a declared bound');
});

test('a preset grinder declares no numeric range', () => {
    // Its positions are named (settingValues), so a min and max over them mean nothing.
    assert.deepEqual(workflowGrindRange({ settingType: 'preset', extras: { settingMin: 1, settingMax: 9 } }),
        { min: null, max: null });
});

test('a reversed range is ignored rather than trusted', () => {
    // DYE2's grinders page refuses to save one; a row written by another client must not be
    // able to make the tile unusable by pinning its floor above its ceiling.
    assert.deepEqual(workflowGrindRange({ extras: { settingMin: 50, settingMax: 0 } }),
        { min: null, max: null });
});

// --- the plugin-author helper printed in docs/grinders.md --------------------------------

const guide = readFileSync(new URL('../docs/grinders.md', import.meta.url), 'utf8');
const helperSource = guide.match(/```js\n(function createGrindSync[\s\S]*?)```/)[1];
const createGrindSync = new Function(`${helperSource}\nreturn createGrindSync;`)();

function grindSync(t, options = {}) {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const sent = [];
    const sync = createGrindSync({
        follow: true, send: true, min: 0, max: 40, step: 0.5,
        setGrind: setting => { sent.push(setting); }, changed() {}, ...options,
    });
    return {
        sync, sent,
        flush: () => new Promise(resolve => setImmediate(resolve)),
        tile: value => sync.onWorkflow({ context: { grinderSetting: value } }),
        shown: () => sync.surfaces()[0]?.value ?? null,
    };
}

test('guide helper: the first workflow never moves the grinder, a later edit does', async t => {
    const g = grindSync(t);
    g.sync.onReading(18);
    t.mock.timers.tick(6000);
    g.tile('18.00');
    g.tile('20.00');
    await g.flush();
    assert.deepEqual(g.sent, ['20']);
});

test('guide helper: a followed dial is not pushed back', async t => {
    const g = grindSync(t);
    g.tile('18.00');
    g.sync.onReading(19);
    g.sync.onReading(21);
    g.tile('19.00');
    g.tile('21.00');
    await g.flush();
    assert.equal(g.shown(), 21);
    assert.deepEqual(g.sent, []);
    g.tile('22.00');
    await g.flush();
    assert.deepEqual(g.sent, ['22'], 'an edit right after the echo still counts');
});

test('guide helper: readings on the way to a sent value stay off the tile', async t => {
    const g = grindSync(t);
    g.tile('18.00');
    g.sync.onReading(18);
    g.tile('20.00');
    g.sync.onReading(19);
    assert.equal(g.shown(), 18);
    g.tile('18.00');
    await g.flush();
    assert.deepEqual(g.sent, ['20', '18'], 'going back mid-travel is sent');
    g.sync.onReading(18);
    t.mock.timers.tick(1);
    g.sync.onReading(25);
    assert.equal(g.shown(), 25);
});

test('guide helper: range, step, text settings, switches off and a refused command', async t => {
    const g = grindSync(t, { setGrind: async setting => { g.sent.push(setting); throw new Error('refused'); } });
    g.tile('18.00');
    g.tile('99');
    await g.flush();
    g.sync.onReading(18);
    assert.equal(g.shown(), 18, 'a refused command frees the readings');
    g.tile('18.00');
    g.tile('espresso/A');
    g.tile(undefined);
    g.tile('12.3');
    await g.flush();
    assert.deepEqual(g.sent, ['40', '12.5']);
    t.mock.timers.reset();

    const off = grindSync(t, { follow: false, send: false });
    off.sync.onReading(18);
    off.tile('18');
    off.tile('20');
    await off.flush();
    assert.deepEqual(off.sent, []);
    assert.deepEqual(off.sync.surfaces(), []);
});
