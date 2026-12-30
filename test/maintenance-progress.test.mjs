import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
    AIR_PURGE_PROCEDURE,
    CLEANING_PROCEDURE,
    DESCALING_PROCEDURE,
    MAINTENANCE_START_TIMEOUT_MS,
    PISTON_PURGE_PROCEDURE,
    PISTON_PURGE_UNAVAILABLE,
    WAKE_TIMEOUT_MS,
    advanceProcedureState,
    formatElapsed,
    initialProcedureState,
    isAwake,
    isContactLost,
    resumeDescale,
    hasNoResultAfterLostContact,
    isProcedureActive,
    observedFrame,
    pistonPurgeSupport,
    pistonPurgeVerdict,
    procedureIndicatorView,
    shouldWakeBeforeStart,
    startedProcedureState,
    steamCoolEnoughToDescale,
    DESCALE_START_STEAM_MAX_C,
    addCooldownSample,
    cooldownMinutesAtMost,
    cooldownMinutesLeft,
    advanceCooldownPercent,
    COOLDOWN_MAX_MINUTES,
} from '../src/modules/maintenance-progress.js';

const TICK = 1000;

/** Feed n frames of the same shape. */
function run(state, frame, procedure, count = 1) {
    for (let i = 0; i < count; i += 1) {
        state = advanceProcedureState(state, { tickMs: TICK, ...frame }, procedure);
    }
    return state;
}

const caption = (state, procedure) => procedureIndicatorView(state, procedure)?.caption;

test('nothing is shown until a cycle is under way', () => {
    for (const procedure of [CLEANING_PROCEDURE, DESCALING_PROCEDURE]) {
        assert.equal(procedureIndicatorView(initialProcedureState(), procedure), null);
        assert.notEqual(procedureIndicatorView(startedProcedureState(), procedure), null);
    }
});

test('the lag between the PUT and the machine confirming does not read as finished', () => {
    for (const procedure of [CLEANING_PROCEDURE, DESCALING_PROCEDURE]) {
        const state = run(startedProcedureState(), { state: 'idle', substate: 'idle' }, procedure, 3);
        assert.equal(state.phase, 'waiting');
        assert.equal(caption(state, procedure), 'Starting');
    }
});

test('waiting expires when the machine never enters the state', () => {
    for (const procedure of [CLEANING_PROCEDURE, DESCALING_PROCEDURE]) {
        const state = run(startedProcedureState(), { state: 'sleeping' }, procedure, MAINTENANCE_START_TIMEOUT_MS / TICK);
        assert.equal(state.phase, 'timeout');
        assert.equal(procedureIndicatorView(state, procedure).tone, 'error');
    }
});

// Decaid maps cleanFillGroup and cleanGroup onto the same `cleaningGroup`
// substate, so fill vs flush is only recoverable from the order they arrive in.
test('cleaning: four milestones advance in firmware order across the collapsed substate', () => {
    let state = startedProcedureState();
    const seen = [];
    const step = substate => {
        state = run(state, { state: 'cleaning', substate }, CLEANING_PROCEDURE);
        seen.push(caption(state, CLEANING_PROCEDURE));
    };

    step('cleaningStart');
    step('cleaningGroup');   // fill: before the soak
    step('cleanSoaking');
    step('cleaningGroup');   // flush: after the soak

    assert.deepEqual(seen, ['Starting', 'Filling', 'Soak', 'Flush']);

    state = run(state, { state: 'idle', substate: 'idle' }, CLEANING_PROCEDURE);
    assert.equal(state.phase, 'done');
    assert.equal(state.milestone, CLEANING_PROCEDURE.milestones.length, 'every dot ticked when finished');
    assert.equal(caption(state, CLEANING_PROCEDURE), 'Ready');
});

// descaleFillGroup, descaleReturn AND descaleGroup all map to `cleaningGroup`,
// with nothing arriving in between to separate them — so three milestones is
// the honest maximum this API supports for a descale.
test('descaling: three milestones, with the indistinguishable middle as one phase', () => {
    let state = startedProcedureState();
    const seen = [];
    const step = substate => {
        state = run(state, { state: 'descaling', substate }, DESCALING_PROCEDURE);
        seen.push(caption(state, DESCALING_PROCEDURE));
    };

    step('cleaningStart');
    step('cleaningGroup');   // fill group
    step('cleaningGroup');   // internals
    step('cleaningGroup');   // group
    step('cleaningSteam');

    assert.deepEqual(seen, ['Starting', 'Descaling', 'Descaling', 'Descaling', 'Steam']);

    state = run(state, { state: 'idle' }, DESCALING_PROCEDURE);
    assert.equal(state.phase, 'done');
    assert.equal(state.milestone, DESCALING_PROCEDURE.milestones.length);
    assert.equal(caption(state, DESCALING_PROCEDURE), 'Ready');
});

test('the two procedures do not answer to each other\'s machine state', () => {
    const cleaningFrame = { state: 'cleaning', substate: 'cleanSoaking' };
    assert.equal(run(startedProcedureState(), cleaningFrame, DESCALING_PROCEDURE).phase, 'waiting');
    assert.equal(run(startedProcedureState(), cleaningFrame, CLEANING_PROCEDURE).phase, 'running');
});

test('milestones never move backwards', () => {
    let state = run(startedProcedureState(), { state: 'cleaning', substate: 'cleanSoaking' }, CLEANING_PROCEDURE);
    assert.equal(state.milestone, 2);
    state = run(state, { state: 'cleaning', substate: 'cleaningStart' }, CLEANING_PROCEDURE);
    assert.equal(state.milestone, 2);
});

test('cleaningSteam is a descale-path substate and holds position in a clean', () => {
    let state = run(startedProcedureState(), { state: 'cleaning', substate: 'cleanSoaking' }, CLEANING_PROCEDURE);
    state = run(state, { state: 'cleaning', substate: 'cleaningSteam' }, CLEANING_PROCEDURE);
    assert.equal(state.milestone, 2);
});

// The bug this module was rewritten for: no snapshot socket means state is null
// forever, and folding that in as a normal frame timed out a running machine.
test('a silent socket is reported as lost contact, never as a timeout', () => {
    const state = run(startedProcedureState(), { state: null }, CLEANING_PROCEDURE, (MAINTENANCE_START_TIMEOUT_MS / TICK) * 3);
    assert.equal(state.phase, 'waiting');
    assert.equal(state.stale, true);
    assert.equal(caption(state, CLEANING_PROCEDURE), 'Lost contact with the machine. Reconnecting...');
});

test('time spent blind does not burn the machine window to enter the state', () => {
    let state = run(startedProcedureState(), { state: null }, DESCALING_PROCEDURE, 60);
    state = run(state, { state: 'descaling', substate: 'cleaningStart' }, DESCALING_PROCEDURE);
    assert.equal(state.phase, 'running');
    assert.equal(state.stale, false);
});

test('losing the socket mid-cycle does not report a finish that never happened', () => {
    let state = run(startedProcedureState(), { state: 'cleaning', substate: 'cleanSoaking' }, CLEANING_PROCEDURE);
    state = run(state, { state: null }, CLEANING_PROCEDURE, 5);
    assert.equal(state.phase, 'running');
    assert.equal(state.stale, true);
    assert.equal(state.milestone, 2, 'the strip holds its place while blind');

    // ...and the real finish still lands once frames come back.
    state = run(state, { state: 'idle' }, CLEANING_PROCEDURE);
    assert.equal(state.phase, 'done');
});

test('a cycle started on the machine itself is picked up from idle', () => {
    const state = run(initialProcedureState(), { state: 'descaling', substate: 'cleaningGroup' }, DESCALING_PROCEDURE);
    assert.equal(state.phase, 'running');
    assert.equal(state.entered, true);
    assert.equal(caption(state, DESCALING_PROCEDURE), 'Descaling');
});

test('joining a clean on the ambiguous cleaningGroup frame shows the fill, not the flush', () => {
    const state = run(initialProcedureState(), { state: 'cleaning', substate: 'cleaningGroup' }, CLEANING_PROCEDURE);
    assert.equal(caption(state, CLEANING_PROCEDURE), 'Filling');
});

test('idle ignores a silent socket — nothing is being tracked yet', () => {
    const state = run(initialProcedureState(), { state: null }, CLEANING_PROCEDURE, 10);
    assert.equal(state.phase, 'idle');
    assert.equal(state.stale, false);
    assert.equal(procedureIndicatorView(state, CLEANING_PROCEDURE), null);
});

test('an unmapped substate holds the last milestone rather than resetting', () => {
    let state = run(startedProcedureState(), { state: 'cleaning', substate: 'cleanSoaking' }, CLEANING_PROCEDURE);
    // rest_v1.yml spells this one `cleaingGroup`; that typo is not on the wire.
    state = run(state, { state: 'cleaning', substate: 'cleaingGroup' }, CLEANING_PROCEDURE);
    assert.equal(state.milestone, 2);
});

test('an unchanged running frame returns the same object so the UI can skip a repaint', () => {
    const frame = { state: 'cleaning', substate: 'cleanSoaking' };
    const running = run(startedProcedureState(), frame, CLEANING_PROCEDURE);
    assert.equal(advanceProcedureState(running, frame, CLEANING_PROCEDURE), running);
});

test('isProcedureActive gates the Stop label to the phases that still change', () => {
    assert.equal(isProcedureActive(startedProcedureState()), true);
    assert.equal(isProcedureActive(initialProcedureState()), false);
    assert.equal(isProcedureActive({ phase: 'running' }), true);
    assert.equal(isProcedureActive({ phase: 'done' }), false);
    assert.equal(isProcedureActive({ phase: 'timeout' }), false);
});

// A sleeping DE1 drops the cleaning request, so the page wakes it first. Only a
// confirmed sleep earns a wake: guessing on an unknown state would just delay
// the real request.
test('a wake is sent only for a confirmed sleeping machine', () => {
    assert.equal(shouldWakeBeforeStart('sleeping'), true);
    assert.equal(shouldWakeBeforeStart('idle'), false);
    assert.equal(shouldWakeBeforeStart('heating'), false);
    assert.equal(shouldWakeBeforeStart('cleaning'), false);
    assert.equal(shouldWakeBeforeStart(null), false, 'no snapshot yet is not a known sleep');
    assert.equal(shouldWakeBeforeStart(undefined), false);
});

test('the wake is only complete once the machine reports a state that is not sleep', () => {
    assert.equal(isAwake('idle'), true);
    assert.equal(isAwake('heating'), true);
    assert.equal(isAwake('sleeping'), false);
    assert.equal(isAwake('busy'), false, 'a Bengle reports busy for 23 s while it wakes');
    // Null is a silent socket, not proof of waking — keep waiting instead.
    assert.equal(isAwake(null), false);
    assert.equal(isAwake(undefined), false);
});

test('a machine still waking does not use up its time to start', () => {
    const waking = run(startedProcedureState(), { state: 'busy' }, CLEANING_PROCEDURE, (MAINTENANCE_START_TIMEOUT_MS / TICK) * 2);
    assert.equal(waking.phase, 'waiting');
    assert.equal(run(waking, { state: 'idle' }, CLEANING_PROCEDURE, MAINTENANCE_START_TIMEOUT_MS / TICK).phase, 'timeout');
});

test('the wake wait is bounded, so a machine that never reports awake still starts', () => {
    assert.ok(WAKE_TIMEOUT_MS > 23000);
    assert.ok(WAKE_TIMEOUT_MS <= 60000);
});

// Every user-visible string should be a key the translation sheet already
// carries, so the two cycles read the same way in every language. Anything that
// is not must be declared here — which is what stops a new untranslated string
// slipping in unnoticed.
//
// Only the two failure sentences are new; every label and every other caption
// reuses a row the sheet already has.
const INTENTIONAL_NEW_KEYS = new Set([
    'Lost contact with the machine. Reconnecting...',
    'The machine did not start. Check that it is awake and its front switch is on.',
]);

test('milestone labels and captions are translation-sheet keys, or declared new', () => {
    const csv = readFileSync(new URL('../src/ui/de1 gui translation - Sheet1.csv', import.meta.url), 'utf8');
    const keys = new Set(csv.split('\n').map(line => line.split(',')[0].trim().toLowerCase()));

    const strings = new Set([
        ...CLEANING_PROCEDURE.milestones,
        ...DESCALING_PROCEDURE.milestones,
        ...AIR_PURGE_PROCEDURE.milestones,
        ...PISTON_PURGE_PROCEDURE.milestones,
        ...['waiting', 'running', 'done', 'timeout'].map(phase =>
            procedureIndicatorView({ phase, milestone: 0, stale: false }, CLEANING_PROCEDURE).caption),
    ]);

    for (const string of strings) {
        if (INTENTIONAL_NEW_KEYS.has(string)) continue;
        assert.ok(keys.has(string.toLowerCase()), `"${string}" is neither in the translation sheet nor declared as a new key`);
    }
});

// `Done` and `done` are in the sheet, but translated for a shot-history
// "since stop" label — "Terminé depuis", "Angehalten seit". The completion
// caption uses `Ready` instead; reaching back for `Done` because it reads
// better in English is the mistake this test exists to catch.
test('completion does not reuse the shot-history Done rows', () => {
    const captions = ['waiting', 'running', 'done', 'timeout'].map(phase =>
        procedureIndicatorView({ phase, milestone: 0, stale: false }, CLEANING_PROCEDURE).caption);

    assert.ok(!captions.includes('Done'), '`Done` is translated for another screen');
    assert.ok(!captions.includes('done'), '`done` is translated for another screen');
    assert.ok(captions.includes('Ready'), 'completion should read Ready');
});

// A descale must not start against a hot steam boiler. The unknown case is the
// one worth pinning: machines that report no steam temperature would otherwise
// never be able to descale.
test('the steam cooldown gate blocks only a reading that is actually hot', () => {
    assert.equal(steamCoolEnoughToDescale(90), false);
    assert.equal(steamCoolEnoughToDescale(60.5), false);
    assert.equal(steamCoolEnoughToDescale(60), true);
    assert.equal(steamCoolEnoughToDescale(21), true);
    assert.equal(steamCoolEnoughToDescale(null), true);
    assert.equal(steamCoolEnoughToDescale(undefined), true);
    assert.equal(steamCoolEnoughToDescale(NaN), true);
});

test('a cooled machine may start a descale despite a flickering reading, but not after reheating', () => {
    assert.equal(steamCoolEnoughToDescale(61, DESCALE_START_STEAM_MAX_C), true);
    assert.equal(steamCoolEnoughToDescale(62, DESCALE_START_STEAM_MAX_C), true);
    assert.equal(steamCoolEnoughToDescale(63, DESCALE_START_STEAM_MAX_C), false);
});

test('the cooldown estimate only counts down, though the machine reports whole degrees', () => {
    for (const tau of [15, 32, 45, 57, 70]) {
        const end = tau * Math.log(128 / 25);
        let samples = [];
        let left = null;
        for (let second = 0; second < end * 60; second += 1) {
            const now = second * 1000;
            const minute = second / 60;
            samples = addCooldownSample(samples, Math.round(35 + 128 * Math.exp(-minute / tau)), now);
            const next = cooldownMinutesLeft(samples, now, left);
            assert.ok(left === null || next <= left, `rose from ${left} to ${next}`);
            left = next;
            if (minute > 6 && end - minute < COOLDOWN_MAX_MINUTES - 8) {
                assert.ok(Math.abs(left - (end - minute)) <= Math.max(6, (end - minute) * 0.1), `tau ${tau}, minute ${minute}: said ${left}, was ${end - minute}`);
            }
        }
        assert.ok(left <= 3);
    }
});

test('the first cooldown figure follows the current steam temperature', () => {
    assert.equal(cooldownMinutesAtMost(163), COOLDOWN_MAX_MINUTES);
    assert.equal(cooldownMinutesAtMost(200), COOLDOWN_MAX_MINUTES);
    assert.equal(cooldownMinutesAtMost(null), COOLDOWN_MAX_MINUTES);
    assert.equal(cooldownMinutesAtMost(78), 45);
    assert.equal(cooldownMinutesAtMost(60), 1);
    for (let temperature = 61; temperature < 200; temperature += 1) {
        assert.ok(cooldownMinutesAtMost(temperature) >= cooldownMinutesAtMost(temperature - 1));
    }
});

test('the cooldown bar only moves forward, in small steps, and fills as the time runs out', () => {
    let percent = 0;
    for (let second = 0; second < 3600; second += 1) {
        const estimate = second < 360 ? 90 : Math.max(1, Math.ceil(60 - second / 60));
        const next = advanceCooldownPercent(percent, 1000, estimate);
        assert.ok(next >= percent && next - percent < 0.5, `second ${second}: ${percent} to ${next}`);
        percent = next;
        if (second === 1800) assert.ok(Math.abs(percent - 50) < 6, `halfway read ${percent}`);
    }
    assert.ok(percent > 95 && percent < 100);
});

test('the cooldown bar catches up on time spent away and ignores a clock that went back', () => {
    assert.equal(advanceCooldownPercent(20, 0, 30), 20);
    assert.equal(advanceCooldownPercent(20, -5000, 30), 20);
    assert.equal(advanceCooldownPercent(0, 30 * 60000, 30), 50);
});

test('no cooldown estimate is claimed until the fall is measurable', () => {
    assert.equal(cooldownMinutesLeft([], 0), null);
    const flat = addCooldownSample(addCooldownSample([], 150, 0), 150, 600000);
    assert.equal(cooldownMinutesLeft(flat, 600000), null);
    const slow = [{ temperature: 160, at: 0 }, { temperature: 157, at: 300000 }];
    assert.equal(cooldownMinutesLeft(slow, 300000), cooldownMinutesAtMost(157), 'never more than the first figure');
});

test('a descale that runs out of water is interrupted, not finished', () => {
    const midway = run(startedProcedureState(), { state: 'descaling', substate: 'cleaningGroup' }, DESCALING_PROCEDURE);
    const interrupted = run(midway, { state: 'needsWater' }, DESCALING_PROCEDURE);
    assert.equal(interrupted.phase, 'interrupted');
    assert.equal(run(interrupted, { state: 'descaling', substate: 'cleaningStart' }, DESCALING_PROCEDURE).milestone, 0);

    const steaming = run(midway, { state: 'descaling', substate: 'cleaningSteam' }, DESCALING_PROCEDURE);
    assert.equal(run(steaming, { state: 'needsWater' }, DESCALING_PROCEDURE).phase, 'done');
    assert.equal(run(midway, { state: 'idle' }, DESCALING_PROCEDURE).phase, 'done');
});

test('a clean that runs out of water before the flush says so instead of Ready', () => {
    const soaking = run(startedProcedureState(), { state: 'cleaning', substate: 'cleanSoaking' }, CLEANING_PROCEDURE);
    const interrupted = run(soaking, { state: 'needsWater' }, CLEANING_PROCEDURE);
    assert.equal(caption(interrupted, CLEANING_PROCEDURE), 'Out of water');
    assert.equal(procedureIndicatorView(interrupted, CLEANING_PROCEDURE).tone, 'error');
    assert.ok(!isProcedureActive(interrupted), 'the button reads Start again');

    const flushing = run(soaking, { state: 'cleaning', substate: 'cleaningGroup' }, CLEANING_PROCEDURE);
    assert.equal(caption(run(flushing, { state: 'needsWater' }, CLEANING_PROCEDURE), CLEANING_PROCEDURE), 'Ready');

    const purging = run(startedProcedureState(), { state: 'airPurge' }, AIR_PURGE_PROCEDURE);
    assert.equal(caption(run(purging, { state: 'needsWater' }, AIR_PURGE_PROCEDURE), AIR_PURGE_PROCEDURE), 'Finished');
});

// Transport mode reports through the same strip as cleaning and descaling, so
// the captions a user actually sees are pinned here: no toast is left to carry
// them. What to do once the water is out is said in the confirmation before the
// run, which is why the end of the strip is the shared completion word.
test('transport mode runs started -> ongoing -> done on screen', () => {
    let state = startedProcedureState();
    assert.equal(caption(state, AIR_PURGE_PROCEDURE), 'Starting');

    state = run(state, { state: 'airPurge' }, AIR_PURGE_PROCEDURE, 3);
    assert.equal(caption(state, AIR_PURGE_PROCEDURE), 'Now removing water from your espresso machine.');
    assert.ok(isProcedureActive(state), 'the button reads Stop while the purge runs');

    state = run(state, { state: 'idle' }, AIR_PURGE_PROCEDURE);
    assert.equal(state.phase, 'done');
    assert.equal(caption(state, AIR_PURGE_PROCEDURE), 'Finished');
    assert.equal(procedureIndicatorView(state, AIR_PURGE_PROCEDURE).tone, 'success');
    assert.ok(!isProcedureActive(state), 'the button reads Start again once it is done');


});

// A cycle started again after one finished -- on the machine itself, or by
// pressing Start twice -- used to carry the completed milestone forward, which
// is one past the last label: the strip captioned itself `undefined`.
test('a run that follows a finished one starts the strip over', () => {
    let state = run(run(startedProcedureState(), { state: 'airPurge' }, AIR_PURGE_PROCEDURE),
        { state: 'idle' }, AIR_PURGE_PROCEDURE);
    assert.equal(state.phase, 'done');

    state = run(state, { state: 'airPurge' }, AIR_PURGE_PROCEDURE, 2);
    assert.equal(state.phase, 'running');
    assert.equal(caption(state, AIR_PURGE_PROCEDURE), 'Now removing water from your espresso machine.');

    let clean = run(run(startedProcedureState(), { state: 'cleaning', substate: 'cleanSoaking' }, CLEANING_PROCEDURE),
        { state: 'idle' }, CLEANING_PROCEDURE);
    assert.equal(clean.phase, 'done');
    clean = run(clean, { state: 'cleaning', substate: 'cleaningStart' }, CLEANING_PROCEDURE);
    assert.equal(caption(clean, CLEANING_PROCEDURE), 'Starting');
});

test('pump purge walks Starting -> Filling -> Purging -> Flush and never rewinds on a repeated stage', () => {
    const p = PISTON_PURGE_PROCEDURE;
    let state = startedProcedureState();
    assert.equal(caption(state, p), 'Starting');

    const seen = [];
    for (const substate of ['purgeCheck', 'purgeOpen', 'purgeFill', 'purgeFast', 'purgeBottom',
        'purgeRetractM1', 'purgeWalkM1', 'purgeSeatM1', 'purgeFill', 'purgeRetractM2', 'purgeSeatM2',
        'purgeRetractSlow', 'purgeFlush', 'purgeDone', 'purgeUnknown']) {
        state = run(state, { state: 'pistonPurge', substate }, p);
        seen.push(caption(state, p));
    }
    assert.deepEqual([...new Set(seen)], ['Starting', 'Filling', 'Purging', 'Flush']);
    assert.equal(seen[8], 'Purging', 'a repeated fill stage keeps the strip on Purging');

    state = run(state, { state: 'idle' }, p);
    assert.equal(state.phase, 'done');
    assert.equal(caption(state, p), 'Finished');
});

test('a purge that stops early remembers the step it stopped on', () => {
    let state = run(startedProcedureState(), { state: 'pistonPurge', substate: 'purgeFill' }, PISTON_PURGE_PROCEDURE);
    state = run(state, { state: 'idle', substate: 'idle' }, PISTON_PURGE_PROCEDURE, 2);
    assert.equal(state.phase, 'done');
    assert.equal(PISTON_PURGE_PROCEDURE.milestones[state.stoppedAt], 'Filling');
});

test('a pump purge start ends at once with the front switch off, and a new start begins again', () => {
    const p = PISTON_PURGE_PROCEDURE;
    for (const substate of ['errorFrontSwitchOff', 'errorNoAC']) {
        const refused = run(startedProcedureState(), { state: 'idle', substate }, p);
        assert.equal(refused.phase, 'timeout', substate);
        assert.equal(isProcedureActive(refused), false, 'the timer runs only while active');
    }
    let state = run(startedProcedureState(), { state: 'busy', substate: 'errorNoAC' }, p, 5);
    assert.equal(state.phase, 'waiting', 'a machine powering up after the switch is turned on is not refused');
    state = run(state, { state: 'busy', substate: 'pumpZeroing' }, p, 20);
    state = run(state, { state: 'pistonPurge', substate: 'purgeCheck' }, p);
    assert.equal(state.phase, 'running');
});

test('the front switch turned off during a pump purge stops it on its step', () => {
    const p = PISTON_PURGE_PROCEDURE;
    const purging = run(startedProcedureState(), { state: 'pistonPurge', substate: 'purgeFill' }, p);
    for (const frame of [
        { state: 'sleeping', substate: 'idle' },
        { state: 'idle', substate: 'errorFrontSwitchOff' },
        { state: 'pistonPurge', substate: 'errorFrontSwitchOff' },
    ]) {
        const stopped = run(purging, frame, p, 3);
        assert.equal(stopped.phase, 'done', `${frame.state}/${frame.substate}`);
        assert.equal(p.milestones[stopped.stoppedAt], 'Filling');
        assert.equal(isProcedureActive(stopped), false);
    }
});

test('no AC power does not refuse a clean, because a DE1 can report it with the switch on', () => {
    const state = run(startedProcedureState(), { state: 'idle', substate: 'errorNoAC' }, CLEANING_PROCEDURE);
    assert.equal(state.phase, 'waiting');
});

test('pump purge verdict separates finished, parking, checking and failed', () => {
    assert.equal(pistonPurgeVerdict({ required: false, lastResult: 1 }), 'finished');
    assert.equal(pistonPurgeVerdict({ required: true, lastResult: 1 }), 'parking', 'done, requirement not cleared yet');
    assert.equal(pistonPurgeVerdict({ required: false, lastResult: 0 }), 'checking');
    assert.equal(pistonPurgeVerdict({ required: true, lastResult: 12 }), 'failed');
    assert.equal(pistonPurgeVerdict({ required: false, lastResult: 3 }), 'failed', 'stopped is not a finish');
    assert.equal(pistonPurgeVerdict({ required: false, lastResult: 99 }), 'checking', 'unknown code is not success');
    assert.equal(pistonPurgeVerdict(null), 'checking');
    assert.equal(pistonPurgeVerdict({ required: true, lastResult: 1 }, true), 'finished', 'slow parking is not a failure');
    assert.equal(pistonPurgeVerdict({ required: false, lastResult: 0 }, true), 'failed');
    assert.equal(pistonPurgeVerdict(null, true), 'failed');
});

test('pump purge support names the real reason it is unavailable', async () => {
    const support = (capabilities, readStatus) => pistonPurgeSupport({
        readCapabilities: async () => capabilities,
        readStatus,
    });
    const failWith = (status, detail) => async () => {
        throw Object.assign(new Error('failed'), { status, detail });
    };
    const neverRead = async () => assert.fail('status must not be read when the capability is listed');

    assert.equal(await support(['cupWarmer', 'pistonPurge'], neverRead), 'supported');
    assert.equal(await support(['cupWarmer'], async () => ({ required: false })), 'supported', 'support arrived between the two reads');
    assert.equal(await support(['cupWarmer'], failWith(404, '{"error":"pistonPurge not supported"}')), 'firmware');
    assert.equal(await support(['cupWarmer'], failWith(404, '{"error":"Route not found","hint":"docs"}')), 'decaid');
    assert.equal(await support(['cupWarmer'], failWith(404, 'Route not found')), 'decaid', 'older Decaid answers in plain text');
    assert.equal(await support(['cupWarmer'], failWith(404, '<html>Not Found</html>')), 'unknown');
    assert.equal(await support(['cupWarmer'], failWith(503, '{"error":"Machine write queue is full"}')), 'unknown');
    assert.equal(await support(['cupWarmer'], async () => { throw new TypeError('Failed to fetch'); }), 'unknown');
    assert.equal(await pistonPurgeSupport({
        readCapabilities: async () => { throw new Error('no machine'); },
        readStatus: neverRead,
    }), 'unknown');
});

test('every pump purge unavailable message is a translation-sheet key', () => {
    const csv = readFileSync(new URL('../src/ui/de1 gui translation - Sheet1.csv', import.meta.url), 'utf8');
    for (const message of Object.values(PISTON_PURGE_UNAVAILABLE)) {
        assert.ok(csv.includes(`\n${message},`) || csv.includes(`\n"${message}",`), `"${message}" is missing from the sheet`);
    }
});

test('the purge timer reads m:ss', () => {
    assert.equal(formatElapsed(0), '0:00');
    assert.equal(formatElapsed(65_400), '1:05');
    assert.equal(formatElapsed(-5), '0:00');
});

test('silence from an awake machine is lost contact, silence from a sleeping one is not', () => {
    assert.equal(isContactLost('descaling', 500), false);
    assert.equal(isContactLost('descaling', 60000), true);
    assert.equal(isContactLost('sleeping', 60000), false);
    assert.equal(isContactLost(null, null), true);
});

test('a purge that goes silent reads as lost contact, then picks up where the machine is', () => {
    const p = PISTON_PURGE_PROCEDURE;
    const purging = run(startedProcedureState(), observedFrame('pistonPurge', 'purgeFill', 100), p);
    const silent = run(purging, observedFrame('pistonPurge', 'purgeFill', 60000), p, 30);
    assert.equal(silent.phase, 'running', 'the machine keeps purging without us');
    assert.equal(caption(silent, p), 'Lost contact with the machine. Reconnecting...');
    assert.equal(caption(run(silent, observedFrame('pistonPurge', 'purgeWalkM1', 100), p), p), 'Purging');
    assert.equal(run(silent, observedFrame('idle', 'idle', 100), p).phase, 'done');
    assert.deepEqual(observedFrame('idle', 'errorFrontSwitchOff', 60000), { state: null, substate: null }, 'an old frame says nothing about the switch now');
    assert.deepEqual(observedFrame('sleeping', undefined, 60000), { state: 'sleeping', substate: null });
});

test('after lost contact a purge without a done result has failed, once a second read agrees', () => {
    const p = PISTON_PURGE_PROCEDURE;
    const purging = run(startedProcedureState(), { state: 'pistonPurge', substate: 'purgeFill' }, p);
    const lost = run(run(purging, { state: null }, p, 5), { state: 'idle', substate: 'idle' }, p);
    assert.equal(lost.phase, 'done');
    assert.equal(lost.lostContact, true);
    assert.equal(hasNoResultAfterLostContact(lost, null, 0), false, 'an unread status is not a failure');
    assert.equal(hasNoResultAfterLostContact(lost, { lastResult: 0 }, 1), false, 'the result can arrive just after idle');
    assert.equal(hasNoResultAfterLostContact(lost, { lastResult: 0 }, 2), true);
    assert.equal(hasNoResultAfterLostContact(lost, { lastResult: 1 }, 5), false);

    const watched = run(purging, { state: 'idle', substate: 'idle' }, p);
    assert.equal(watched.lostContact, false);
    assert.equal(hasNoResultAfterLostContact(watched, { lastResult: 0 }, 5), false);
});

test('a descale with solution inside resumes where the user left it', () => {
    const now = 10_000_000;
    assert.equal(resumeDescale(null, now), null);
    assert.equal(resumeDescale('rinse', now), null);
    assert.deepEqual(resumeDescale({ phase: 'rinse', cycles: 2, outcome: 'finished', rinsed: [0, 2] }, now),
        { phase: 'rinse', solutionInside: true, steamOff: false, cooled: 0, cooledAt: null, cycles: 2, outcome: 'finished', rinsed: [0, 2], since: null });
    assert.equal(resumeDescale({ phase: 'cooling', cycles: 1, outcome: 'interrupted' }, now).phase, 'between');
    assert.equal(resumeDescale({ phase: 'between', cycles: 99 }, now).cycles, 3);
    assert.equal(resumeDescale({ phase: 'between', outcome: 'bogus' }, now).outcome, null);
});

test('a reload before the solution is in returns to the same step and keeps the steam heater debt', () => {
    const now = 10_000_000;
    const cooling = resumeDescale({ phase: 'cooling', solutionInside: false, steamOff: true, cooled: 42.5, cooledAt: now - 1000, since: now - 3_600_000 }, now);
    assert.equal(cooling.cooled, 42.5);
    assert.equal(cooling.cooledAt, now - 1000);
    assert.equal(cooling.phase, 'cooling');
    assert.equal(cooling.solutionInside, false);
    assert.equal(cooling.steamOff, true);
    assert.equal(cooling.since, now - 3_600_000);
    assert.equal(resumeDescale({ phase: 'prepare', solutionInside: false }, now).phase, 'prepare');
    assert.equal(resumeDescale({ phase: 'starting', solutionInside: false }, now).phase, 'prepare');
    assert.equal(resumeDescale({ phase: 'cooling', solutionInside: true, steamOff: true }, now).phase, 'between');
});

test('a cycle left running claims no outcome and keeps its clock only while it can still be running', () => {
    const now = 10_000_000;
    const recent = resumeDescale({ phase: 'running', cycles: 1, outcome: 'finished', since: now - 60000 }, now);
    assert.equal(recent.phase, 'between');
    assert.equal(recent.outcome, null);
    assert.equal(recent.since, now - 60000);
    assert.equal(resumeDescale({ phase: 'running', since: now - 3_600_000 }, now).since, null);
});
