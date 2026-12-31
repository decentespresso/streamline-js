// Cleaning and descaling progress — machine state/substate → milestone indicator.
//
// PUT /api/v1/machine/state/{cleaning,descaling} hands the entire cycle to the
// firmware; the app only watches it happen. The snapshot socket reports the
// machine state plus a substate naming the current step. Three things make a
// bare `state === procedure.state` check wrong for a status line:
//
//  - Entry is not instant. The PUT returns before the machine reports the new
//    state, so the first frames still say idle/sleeping. Reading that as
//    "not running" flashes a false "finished" the moment you press Start.
//  - Exit is silent. The firmware drops back to idle when the cycle completes;
//    there is no completion event. "Done" is only knowable as: we saw the
//    state, and now we don't.
//  - No snapshot is NOT "not running". A null state means the socket has yet
//    to deliver or has dropped, and the machine may well be mid-cycle. Folding
//    that in as a normal frame times out a running cycle, or reports a finish
//    that never happened. It is tracked as `stale` instead, and neither the
//    timeout nor the done transition advances while blind.
//
// Substate spellings come from the Decaid Dart enum (MachineSubstate in
// lib/src/models/device/machine.dart), NOT from rest_v1.yml — the spec lists
// `cleaingGroup`, a typo that never appears on the wire.
//
// Every milestone label and caption is an existing key in
// `src/ui/de1 gui translation - Sheet1.csv`, so this adds no translation rows.
// Two choices there are not obvious:
//
//  - The completion caption is `Ready`, not `Done`. The sheet's `Done` and
//    `done` are translated for a shot-history "since stop" label ("Terminé
//    depuis", "Angehalten seit"), and the correctly-translated `2) Done` /
//    `3) Done` rows carry a step-number prefix that cannot be stripped
//    uniformly (zh uses a fullwidth `3）`, ar/he put the numeral last).
//    `Ready` is unprefixed and correct in all 18 languages it is filled for.
//  - `Starting` is right in 20 of its 24 filled columns, but the three German
//    variants read "App wird gestartet" (the APP is starting). That is a cell
//    to correct in the sheet, not a reason for a new row.
//
// Only the two failure sentences are new keys, and they are deliberately
// procedure-neutral so one translation covers both cycles.
//
// DOM-free on purpose so `node --test test/` can import it (see test/README.md).

import { isFrontSwitchOff } from './machine-status-policy.js';

/** How long to wait for the machine to actually enter the state before giving up. */
export const MAINTENANCE_START_TIMEOUT_MS = 20000;

/**
 * Cleaning: cleanInit → cleanFillGroup → cleanSoak → cleanGroup.
 *
 * Decaid collapses BOTH cleanFillGroup and cleanGroup onto the single substate
 * `cleaningGroup` (de1.utils.dart:97-101), so the wire cannot tell fill from
 * flush on its own. Order does: a `cleaningGroup` before the soak is the fill,
 * after it is the flush. Joining a cycle already in progress on a
 * `cleaningGroup` frame is genuinely ambiguous and is shown as the fill.
 */
export const CLEANING_PROCEDURE = Object.freeze({
    state: 'cleaning',
    milestones: Object.freeze(['Starting', 'Filling', 'Soak', 'Flush']),
    milestoneFor(substate, previous) {
        if (substate === 'cleaningStart') return 0;
        if (substate === 'cleanSoaking') return 2;
        if (substate === 'cleaningGroup') return previous >= 2 ? 3 : 1;
        return previous;
    },
    interruptedBy: 'needsWater',
});

/**
 * Descaling: descaleInt → descaleFillGroup → descaleReturn (internals) →
 * descaleGroup → descaleSteam.
 *
 * Three milestones, not five: Decaid maps descaleFillGroup, descaleReturn AND
 * descaleGroup all onto `cleaningGroup` (de1.utils.dart:96-101), and unlike the
 * cleaning cycle nothing else arrives in between to separate them by order. The
 * middle of a descale is genuinely one indistinguishable phase over this API.
 */
export const DESCALING_PROCEDURE = Object.freeze({
    state: 'descaling',
    milestones: Object.freeze(['Starting', 'Descaling', 'Steam']),
    milestoneFor(substate, previous) {
        if (substate === 'cleaningStart') return 0;
        if (substate === 'cleaningGroup') return 1;
        if (substate === 'cleaningSteam') return 2;
        return previous;
    },
    interruptedBy: 'needsWater',
});

/**
 * Transport mode (air purge): one firmware state, `airPurge`, with no substates
 * to read, so two milestones is all the wire supports -- the request is out, and
 * the machine is pumping water out. What to do afterwards is said up front, in
 * the confirmation, so the end of the run needs no words of its own.
 */
export const AIR_PURGE_PROCEDURE = Object.freeze({
    state: 'airPurge',
    milestones: Object.freeze(['Starting', 'Now removing water from your espresso machine.']),
    milestoneFor() { return 1; },
    doneCaption: 'Finished',
});

const PURGE_MILESTONE_BY_SUBSTATE = Object.freeze({
    purgeCheck: 0,
    purgeOpen: 0,
    purgeFill: 1,
    purgeFast: 1,
    purgeBottom: 1,
    purgeRetractM1: 2,
    purgeWalkM1: 2,
    purgeSeatM1: 2,
    purgeRetractM2: 2,
    purgeWalkM2: 2,
    purgeSeatM2: 2,
    purgeRetractSlow: 2,
    purgeFlush: 3,
    purgeDone: 3,
});

export const PISTON_PURGE_PROCEDURE = Object.freeze({
    state: 'pistonPurge',
    milestones: Object.freeze(['Starting', 'Filling', 'Purging', 'Flush']),
    milestoneFor(substate, previous) {
        return PURGE_MILESTONE_BY_SUBSTATE[substate] ?? previous;
    },
    doneCaption: 'Finished',
    showLabels: true,
    showElapsed: true,
    needsFrontSwitch: true,
});

export function isStoppedByFrontSwitch({ state, substate }, procedure) {
    return procedure.needsFrontSwitch === true && state !== 'busy' && isFrontSwitchOff(substate);
}

export const PISTON_PURGE_UNAVAILABLE = Object.freeze({
    firmware: "This machine's firmware does not support pump purge.",
    decaid: 'This version of Decaid does not support pump purge. Update Decaid, then try again.',
    unknown: 'Could not check',
});

export async function pistonPurgeSupport({ readCapabilities, readStatus }) {
    try {
        if ((await readCapabilities()).includes('pistonPurge')) return 'supported';
        await readStatus();
        return 'supported';
    } catch (error) {
        if (error.status !== 404) return 'unknown';
        if (error.detail?.includes('pistonPurge not supported')) return 'firmware';
        if (error.detail?.includes('Route not found')) return 'decaid';
        return 'unknown';
    }
}

export const PISTON_PURGE_DONE = 1;
const PISTON_PURGE_FAILURES = new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

export const PISTON_PURGE_SETTLE_MS = 30000;

export function pistonPurgeVerdict(status, gaveUp = false) {
    if (status?.lastResult === PISTON_PURGE_DONE) return status.required === false || gaveUp ? 'finished' : 'parking';
    if (gaveUp || PISTON_PURGE_FAILURES.has(status?.lastResult)) return 'failed';
    return 'checking';
}

export function hasNoResultAfterLostContact(procedureState, status, successfulReads) {
    return procedureState.lostContact === true && successfulReads > 1 && status.lastResult !== PISTON_PURGE_DONE;
}

export function formatElapsed(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Nothing has been started, and nothing observed. */
export function initialProcedureState() {
    return { phase: 'idle', milestone: -1, entered: false, stale: false, waitedMs: 0 };
}

/** The user pressed Start and the PUT went out; the machine has yet to confirm. */
export function startedProcedureState() {
    return { phase: 'waiting', milestone: -1, entered: false, stale: false, waitedMs: 0 };
}

/**
 * Fold one snapshot frame into the cycle state.
 *
 * Observing the procedure's state always means running, whoever started it —
 * pressing Clean or Descale on the machine itself shows up here too, which is
 * why this needs no separate "adopt a run in progress" path at mount.
 *
 * @param {object} previous
 * @param {{state?: string|null, substate?: string|null, tickMs?: number}} frame
 *        state null/undefined = no snapshot available (socket silent)
 * @param {object} procedure CLEANING_PROCEDURE or DESCALING_PROCEDURE
 * @returns {object} previous itself when nothing changed
 */
export function advanceProcedureState(previous, frame, procedure) {
    const prev = previous ?? initialProcedureState();
    const { state = null, substate = null, tickMs = 0 } = frame ?? {};

    // Blind. Only worth flagging while we are actually tracking a cycle.
    if (state == null) {
        if (prev.phase !== 'waiting' && prev.phase !== 'running') return prev;
        return prev.stale ? prev : { ...prev, stale: true };
    }

    const stoppedByFrontSwitch = isStoppedByFrontSwitch({ state, substate }, procedure);
    if (state === procedure.state && !stoppedByFrontSwitch) {
        // Never move backwards: a repeated or out-of-order frame must not rewind
        // the strip the user is watching. A run that starts after one finished is
        // the exception -- carrying the completed milestone forward would index
        // past the last label and caption the strip `undefined`.
        const from = prev.phase === 'done' || prev.phase === 'interrupted' ? 0 : Math.max(prev.milestone, 0);
        const last = procedure.milestones.length - 1;
        const milestone = Math.min(last, Math.max(from, procedure.milestoneFor(substate, from)));
        if (prev.phase === 'running' && milestone === prev.milestone && !prev.stale) return prev;
        return { phase: 'running', milestone, entered: true, stale: false, waitedMs: 0 };
    }

    // Was running on the previous frame, is not now: the firmware finished.
    if (prev.phase === 'running') {
        const last = procedure.milestones.length - 1;
        if (state === procedure.interruptedBy && prev.milestone < last) {
            return { ...prev, phase: 'interrupted', stale: false };
        }
        return {
            phase: 'done',
            milestone: procedure.milestones.length,
            stoppedAt: prev.milestone,
            lostContact: prev.stale,
            entered: true,
            stale: false,
            waitedMs: 0,
        };
    }

    if (prev.phase !== 'waiting') return prev.stale ? { ...prev, stale: false } : prev;

    // Count only frames we could actually see, so time spent waiting on the
    // socket or on a waking machine does not burn its window to enter the state.
    const waitedMs = prev.waitedMs + (state === 'busy' ? 0 : tickMs);
    if (stoppedByFrontSwitch || waitedMs >= MAINTENANCE_START_TIMEOUT_MS) {
        return { phase: 'timeout', milestone: -1, entered: false, stale: false, waitedMs };
    }
    return { ...prev, stale: false, waitedMs };
}

/** True while the cycle is being tracked — the Start button reads Stop. */
export function isProcedureActive(procedureState) {
    return procedureState?.phase === 'waiting' || procedureState?.phase === 'running';
}

/**
 * Descaling pushes descaler through the steam path, so it must not start
 * against a hot steam boiler: the heater goes off and the boiler has to drop to
 * this temperature first (Decent's descaling instructions).
 */
export const DESCALE_STEAM_MAX_C = 60;
export const DESCALE_START_STEAM_MAX_C = 62;

/**
 * Whether the steam boiler is cool enough to descale.
 *
 * A missing reading is NOT "still hot": the snapshot carries no steam
 * temperature at all on some machines, and blocking on a number that will never
 * arrive would make descaling impossible. Unknown proceeds, like the wake path.
 */
export function steamCoolEnoughToDescale(steamTemperature, limit = DESCALE_STEAM_MAX_C) {
    return typeof steamTemperature !== 'number' || !Number.isFinite(steamTemperature)
        || steamTemperature <= limit;
}

export const COOLDOWN_MAX_MINUTES = 135;
const COOLDOWN_AMBIENT_C = 35;
const SLOWEST_COOLDOWN_TIME_CONSTANT_MINUTES = 82.7;
const COOLDOWN_WINDOW_MS = 10 * 60 * 1000;
const COOLDOWN_MIN_SPAN_MS = 2 * 60 * 1000;
const COOLDOWN_MIN_DROP_C = 3;

/**
 * The machine reports whole degrees, so only the moment a new low appears says
 * how fast it is cooling. Repeats in between are dropped.
 */
export function addCooldownSample(samples, temperature, now) {
    if (samples.length && temperature >= samples[samples.length - 1].temperature) return samples;
    return [...samples.filter(sample => now - sample.at <= COOLDOWN_WINDOW_MS), { temperature, at: now }];
}

const aboveAmbient = temperature => temperature - COOLDOWN_AMBIENT_C;

export function cooldownMinutesAtMost(temperature) {
    if (!Number.isFinite(temperature)) return COOLDOWN_MAX_MINUTES;
    if (temperature <= DESCALE_STEAM_MAX_C) return 1;
    const minutes = SLOWEST_COOLDOWN_TIME_CONSTANT_MINUTES * Math.log(aboveAmbient(temperature) / aboveAmbient(DESCALE_STEAM_MAX_C));
    return Math.min(COOLDOWN_MAX_MINUTES, Math.ceil(minutes));
}

export function advanceCooldownPercent(percent, elapsedMs, minutesLeft) {
    const elapsed = Math.max(0, elapsedMs);
    return percent + (100 - percent) * elapsed / (elapsed + minutesLeft * 60000);
}

/** Minutes until the boiler is cool enough, fitted to its recent fall, or `previous` until that is measurable. Never more than `previous`. */
export function cooldownMinutesLeft(samples, now, previous = null) {
    if (samples.length < 2) return previous;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const span = last.at - first.at;
    if (span < COOLDOWN_MIN_SPAN_MS || first.temperature - last.temperature < COOLDOWN_MIN_DROP_C) return previous;
    const rate = Math.log(aboveAmbient(first.temperature) / aboveAmbient(last.temperature)) / span;
    const left = Math.log(aboveAmbient(last.temperature) / aboveAmbient(DESCALE_STEAM_MAX_C)) / rate - (now - last.at);
    return Math.min(previous ?? cooldownMinutesAtMost(last.temperature), Math.max(1, Math.ceil(left / 60000)));
}

export const CONTACT_LOST_MS = 10000;

/**
 * Decaid keeps the snapshot socket open when the machine drops and only stops
 * sending frames, so silence is the sign. A sleeping machine may be silent anyway.
 */
export function isContactLost(state, snapshotAge) {
    return snapshotAge === null || (snapshotAge > CONTACT_LOST_MS && state !== 'sleeping');
}

export function observedFrame(state, substate, snapshotAge) {
    return isContactLost(state, snapshotAge) ? { state: null, substate: null } : { state, substate: substate ?? null };
}

export const DESCALE_CYCLE_MINUTES = 12;
export const DESCALE_MAX_CYCLES = 3;
const DESCALE_OUTCOMES = new Set(['finished', 'stopped', 'interrupted']);

export function resumeDescale(saved, now) {
    if (!saved || typeof saved !== 'object' || typeof saved.phase !== 'string') return null;
    const wasRunning = saved.phase === 'running';
    const recent = now - saved.since >= 0 && now - saved.since < 2 * DESCALE_CYCLE_MINUTES * 60000;
    const solutionInside = saved.solutionInside !== false;
    const wasCooling = !solutionInside && saved.phase === 'cooling';
    const phaseWithSolution = saved.phase === 'rinse' ? 'rinse' : 'between';
    const phaseWithoutSolution = wasCooling ? 'cooling' : 'prepare';
    return {
        phase: solutionInside ? phaseWithSolution : phaseWithoutSolution,
        solutionInside,
        steamOff: saved.steamOff === true,
        cooled: wasCooling && Number.isFinite(saved.cooled) ? Math.min(100, Math.max(0, saved.cooled)) : 0,
        cooledAt: wasCooling && Number.isFinite(saved.cooledAt) ? saved.cooledAt : null,
        cycles: Number.isInteger(saved.cycles) ? Math.min(DESCALE_MAX_CYCLES, Math.max(0, saved.cycles)) : 0,
        outcome: !wasRunning && DESCALE_OUTCOMES.has(saved.outcome) ? saved.outcome : null,
        rinsed: Array.isArray(saved.rinsed) ? saved.rinsed.filter(Number.isInteger) : [],
        since: (wasRunning && recent) || (wasCooling && Number.isFinite(saved.since)) ? saved.since : null,
    };
}

/** How long to give the machine to wake before starting anyway. A Bengle takes about 23 s. */
export const WAKE_TIMEOUT_MS = 35000;

/**
 * Whether to send a wake before the start request.
 *
 * Only a confirmed `sleeping` earns one. An unknown state (no snapshot yet) does
 * not: a wake there would be guesswork that delays the actual request, and the
 * cycle's own entry timeout already reports a machine that never started.
 */
export function shouldWakeBeforeStart(state) {
    return state === 'sleeping';
}

/** True once the wake has finished. A waking machine reports `busy` until it can take a request. */
export function isAwake(state) {
    return state != null && state !== 'sleeping' && state !== 'busy';
}

/**
 * What the milestone strip should look like, or null when there is nothing to
 * show yet — the indicator stays hidden until a cycle is actually under way.
 *
 * The caption names the current milestone and nothing else: the dots already
 * carry the position, which keeps every caption a single existing translation
 * key instead of a composed "Step 2 of 4" that no CSV column can hold.
 *
 * @returns {{milestone: number, labels: readonly string[], caption: string, tone: string}|null}
 *          tone: info | progress | success | error
 */
export function procedureIndicatorView(procedureState, procedure) {
    const phase = procedureState?.phase ?? 'idle';
    if (phase === 'idle') return null;

    const milestone = procedureState.milestone ?? -1;
    const base = { milestone, labels: procedure.milestones };

    if (procedureState.stale && (phase === 'waiting' || phase === 'running')) {
        return { ...base, caption: 'Lost contact with the machine. Reconnecting...', tone: 'error' };
    }

    switch (phase) {
        case 'waiting':
            return { ...base, caption: 'Starting', tone: 'info' };
        case 'running':
            return { ...base, caption: procedure.milestones[milestone], tone: 'progress' };
        case 'done':
            return { ...base, caption: procedure.doneCaption ?? 'Ready', tone: 'success' };
        case 'interrupted':
            return { ...base, caption: 'Out of water', tone: 'error' };
        default:
            return { ...base, caption: 'The machine did not start. Check that it is awake and its front switch is on.', tone: 'error' };
    }
}
