import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    isCupWarmerOn,
    cupWarmerIsOn,
    readCupWarmerTarget,
    resolveCupWarmerTarget,
    refreshCupWarmerState,
    writeCupWarmerState,
    clampCupWarmerTarget,
    clampPrewarmMinutes,
    resolvePrewarm,
    hasEnabledWakeSchedule,
    prewarmWarnings,
    prewarmShapeSignature,
    cupWarmerViewMode,
    formatCurrentMatTemp,
    getCupWarmerState,
    setCupWarmerState,
    patchCupWarmerState,
    invalidateCupWarmerState,
    onCupWarmerStateChange,
    CUP_WARMER_TARGET_KEY,
    PREWARM_DEFAULT_MINUTES,
    PREWARM_MIN_MINUTES,
    PREWARM_MAX_MINUTES,
} from '../src/modules/cup-warmer.js';

test('localStorage key is stable (renaming orphans persisted targets)', () => {
    assert.equal(CUP_WARMER_TARGET_KEY, 'streamline.cupWarmerTarget');
});

test('isCupWarmerOn: temperature > 0 is the only "on" signal', () => {
    assert.equal(isCupWarmerOn(70), true);
    assert.equal(isCupWarmerOn(0.5), true);
    assert.equal(isCupWarmerOn(0), false);
    assert.equal(isCupWarmerOn(-1), false);
    assert.equal(isCupWarmerOn(null), false);      // GET failed / no data
    assert.equal(isCupWarmerOn(undefined), false); // field absent
});

test('cupWarmerIsOn: a setpoint without CupWarmerMode is OFF', () => {
    assert.equal(cupWarmerIsOn({ temperature: 60, enabled: true }), true);
    assert.equal(cupWarmerIsOn({ temperature: 60, enabled: false }), false); // setpoint kept for pre-warm
    assert.equal(cupWarmerIsOn({ temperature: 0, enabled: true }), false);   // nothing to heat towards
    // Older reaprime omits `enabled` — there the setpoint is the only signal.
    assert.equal(cupWarmerIsOn({ temperature: 60 }), true);
    assert.equal(cupWarmerIsOn({ temperature: 0 }), false);
    assert.equal(cupWarmerIsOn(null), false);
    assert.equal(cupWarmerIsOn(undefined), false);
});

test('readCupWarmerTarget: in-range stored values pass through', () => {
    assert.equal(readCupWarmerTarget('30'), 30);
    assert.equal(readCupWarmerTarget('55'), 55);
    assert.equal(readCupWarmerTarget('80'), 80);
});

test('readCupWarmerTarget: unset/invalid/out-of-range snap to the 70 °C default', () => {
    assert.equal(readCupWarmerTarget(null), 70);      // key never set
    assert.equal(readCupWarmerTarget(''), 70);
    assert.equal(readCupWarmerTarget('abc'), 70);
    assert.equal(readCupWarmerTarget('0'), 70);       // 0 is "off" on the wire, not a target
    assert.equal(readCupWarmerTarget('29'), 70);      // read path snaps, it does not clamp
    assert.equal(readCupWarmerTarget('81'), 70);
});

test('clampCupWarmerTarget: typed values clamp into 30–80, NaN/0 fall to 70', () => {
    assert.equal(clampCupWarmerTarget(55), 55);
    assert.equal(clampCupWarmerTarget(55.4), 55);   // whole °C
    assert.equal(clampCupWarmerTarget(10), 30);
    assert.equal(clampCupWarmerTarget(100), 80);
    assert.equal(clampCupWarmerTarget(NaN), 70);
    assert.equal(clampCupWarmerTarget(0), 70);      // 0 means "off", never a target
});

// ── Scheduled pre-warm (firmware-owned) ─────────────────────────────────────

test('pre-warm bounds match the firmware register (MatPreheatLeadMin 0–120, default 30)', () => {
    assert.equal(PREWARM_DEFAULT_MINUTES, 30);
    assert.equal(PREWARM_MIN_MINUTES, 5);    // UI floor; the wire itself accepts 0
    assert.equal(PREWARM_MAX_MINUTES, 120);
});

test('clampPrewarmMinutes: clamps into 5–120, NaN/0 fall to 30', () => {
    assert.equal(clampPrewarmMinutes(45), 45);
    assert.equal(clampPrewarmMinutes(3), 5);
    assert.equal(clampPrewarmMinutes(500), 120);
    assert.equal(clampPrewarmMinutes(NaN), 30);
    assert.equal(clampPrewarmMinutes(0), 30);
});

test('resolvePrewarm: a supported machine reports its own settings', () => {
    assert.deepEqual(
        resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: 45, prewarmActive: false }),
        { supported: true, enabled: true, leadMinutes: 45, active: false },
    );
    assert.deepEqual(
        resolvePrewarm({ prewarmEnabled: false, prewarmLeadMinutes: 30, prewarmActive: false }),
        { supported: true, enabled: false, leadMinutes: 30, active: false },
    );
});

test('resolvePrewarm: null/absent fields mean UNAVAILABLE, never "off"', () => {
    // Firmware without the registers (the bench build 95): the app reports null.
    const old = resolvePrewarm({ temperature: 70, prewarmEnabled: null, prewarmLeadMinutes: null, prewarmActive: null });
    assert.equal(old.supported, false);
    assert.equal(old.enabled, false); // forced false — but the UI disables the control, so it is never read as truth
    assert.equal(old.active, false);

    // Older reaprime: the fields are ABSENT entirely. Same verdict.
    const absent = resolvePrewarm({ temperature: 70 });
    assert.equal(absent.supported, false);

    // No snapshot at all must not throw.
    assert.equal(resolvePrewarm(null).supported, false);
    assert.equal(resolvePrewarm(undefined).supported, false);
});

test('resolvePrewarm: a machine-side lead of 0 is shown, not snapped up to the 5 min UI floor', () => {
    // 0 is a legal MatPreheatLeadMin ("no lead"). Displaying 5 — or the 30 min
    // default — would be inventing a setting the machine does not hold.
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: 0 }).leadMinutes, 0);
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: 120 }).leadMinutes, 120);
    // Only a genuinely unknown/invalid lead falls back to the firmware default.
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: null }).leadMinutes, 30);
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: 999 }).leadMinutes, 30);
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: -1 }).leadMinutes, 30);
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmLeadMinutes: NaN }).leadMinutes, 30);
});

test('resolvePrewarm: active is only ever TRUE when the firmware says so', () => {
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmActive: true }).active, true);
    assert.equal(resolvePrewarm({ prewarmEnabled: true, prewarmActive: false }).active, false);
    // null (no register) must never be fabricated into a "pre-warming" label.
    assert.equal(resolvePrewarm({ prewarmEnabled: null, prewarmActive: null }).active, false);
});

test('cupWarmerViewMode: a failed fetch is an ERROR, never a machine that says "no such firmware"', () => {
    // Loaded — even a warmer that is off is machine truth, so render it.
    assert.equal(cupWarmerViewMode({ temperature: 0 }), 'ready');
    assert.equal(cupWarmerViewMode({ temperature: 70 }, true), 'ready'); // a stale snapshot beats an error
    // Nothing fetched yet: the loading placeholder, not a verdict.
    assert.equal(cupWarmerViewMode(null), 'loading');
    assert.equal(cupWarmerViewMode(undefined, false), 'loading');
    // Fetch failed with nothing in the store: say the fetch failed.
    assert.equal(cupWarmerViewMode(null, true), 'error');

    // WHY this is not cosmetic. The failure path used to synthesise a
    // { temperature: 0 } snapshot, which is indistinguishable from a real,
    // switched-off machine — so the page rendered as fully loaded and asked
    // resolvePrewarm() a question it cannot answer:
    assert.equal(resolvePrewarm({ temperature: 0 }).supported, false);
    // …i.e. "this machine's firmware doesn't support pre-warm — update the
    // firmware to use it", printed at a user whose machine we never reached.
    // A capability verdict must come from an answer, not from silence.
});

test('hasEnabledWakeSchedule: an UNKNOWN list is not an empty one', () => {
    // null = not fetched yet / fetch failed. Warning callers must stay quiet.
    assert.equal(hasEnabledWakeSchedule(null), null);
    assert.equal(hasEnabledWakeSchedule(undefined), null);
    // [] = genuinely no wake windows.
    assert.equal(hasEnabledWakeSchedule([]), false);
    assert.equal(hasEnabledWakeSchedule([{ enabled: true }]), true);
    // `enabled` defaults to true when omitted (REST spec).
    assert.equal(hasEnabledWakeSchedule([{ time: '07:00' }]), true);
    // A list of only DISABLED windows is as dead as an empty one.
    assert.equal(hasEnabledWakeSchedule([{ enabled: false }, { enabled: false }]), false);
    assert.equal(hasEnabledWakeSchedule([{ enabled: false }, { enabled: true }]), true);
});

test('prewarmWarnings: an enabled pre-warm with no wake window is a silent no-op — say so', () => {
    const prewarm = { supported: true, enabled: true, leadMinutes: 30, active: false };
    assert.deepEqual(prewarmWarnings({ prewarm, temperature: 70, schedules: [] }), ['noSchedule']);
    assert.deepEqual(
        prewarmWarnings({ prewarm, temperature: 70, schedules: [{ enabled: false }] }),
        ['noSchedule'],
    );
    // A configured window: nothing to warn about.
    assert.deepEqual(prewarmWarnings({ prewarm, temperature: 70, schedules: [{ enabled: true }] }), []);
});

test('prewarmWarnings: the firmware gate also needs MatSetPoint > 0', () => {
    const prewarm = { supported: true, enabled: true, leadMinutes: 30, active: false };
    // Warmer off (setpoint 0): the mat never runs, pre-warm or not.
    assert.deepEqual(
        prewarmWarnings({ prewarm, temperature: 0, schedules: [{ enabled: true }] }),
        ['noSetpoint'],
    );
    // Both broken at once — both named.
    assert.deepEqual(
        prewarmWarnings({ prewarm, temperature: 0, schedules: [] }),
        ['noSetpoint', 'noSchedule'],
    );
});

test('prewarmWarnings: never cry wolf — no warning when there is nothing to warn about', () => {
    const on = { supported: true, enabled: true, leadMinutes: 30, active: false };
    // Schedule list unknown (not fetched / fetch failed): stay quiet.
    assert.deepEqual(prewarmWarnings({ prewarm: on, temperature: 70, schedules: null }), []);
    // Pre-warm switched OFF: an empty schedule is not the user's problem.
    const off = { supported: true, enabled: false, leadMinutes: 30, active: false };
    assert.deepEqual(prewarmWarnings({ prewarm: off, temperature: 0, schedules: [] }), []);
    // Firmware without pre-warm: the block already says "unsupported"; do not pile on.
    const unsupported = { supported: false, enabled: false, leadMinutes: 30, active: false };
    assert.deepEqual(prewarmWarnings({ prewarm: unsupported, temperature: 0, schedules: [] }), []);
});

test('prewarmShapeSignature: tracks the blocks, ignores the lead value', () => {
    const base = { supported: true, enabled: true, leadMinutes: 30, active: false };
    // A lead edit must NOT trigger a repaint — that would clobber the stepper
    // the user is typing in.
    assert.equal(
        prewarmShapeSignature({ ...base, leadMinutes: 45 }),
        prewarmShapeSignature(base),
    );
    // The firmware starting a scheduled pre-warm adds a block — repaint.
    assert.notEqual(prewarmShapeSignature({ ...base, active: true }), prewarmShapeSignature(base));
    // Toggling, and support appearing after a firmware update — repaint.
    assert.notEqual(prewarmShapeSignature({ ...base, enabled: false }), prewarmShapeSignature(base));
    assert.notEqual(
        prewarmShapeSignature({ ...base, supported: false }),
        prewarmShapeSignature(base),
    );
});

test('formatCurrentMatTemp: numbers render with one decimal', () => {
    assert.equal(formatCurrentMatTemp(36.54), '36.5');
    assert.equal(formatCurrentMatTemp(21), '21.0');
    assert.equal(formatCurrentMatTemp(79.96), '80.0');
});

test('formatCurrentMatTemp: null, absent, and junk all mean "no reading"', () => {
    assert.equal(formatCurrentMatTemp(null), null);      // app says: no valid reading
    assert.equal(formatCurrentMatTemp(undefined), null); // field absent (older reaprime)
    assert.equal(formatCurrentMatTemp('36.5'), null);    // defensive: wrong type
    assert.equal(formatCurrentMatTemp(NaN), null);
    assert.equal(formatCurrentMatTemp(Infinity), null);
});

// ── Shared state store (the single app-side copy — audit I1 / checklist 2b) ──
// Module state is shared across these tests; they run in file order and each
// re-establishes the store state it needs.

test('shared state: starts unloaded (null) — readers must fetch before trusting', () => {
    assert.equal(getCupWarmerState(), null);
});

test('setCupWarmerState replaces the snapshot and notifies subscribers', () => {
    const seen = [];
    const unsubscribe = onCupWarmerStateChange((s) => seen.push(s));
    setCupWarmerState({ temperature: 45, currentTemperature: 41.0 });
    assert.deepEqual(getCupWarmerState(), { temperature: 45, currentTemperature: 41.0 });
    assert.deepEqual(seen, [{ temperature: 45, currentTemperature: 41.0 }]);
    unsubscribe();
});

test('patchCupWarmerState merges — a setpoint PUT keeps the live reading visible', () => {
    setCupWarmerState({ temperature: 45, currentTemperature: 63.0 });
    patchCupWarmerState({ temperature: 50 });
    assert.deepEqual(getCupWarmerState(), { temperature: 50, currentTemperature: 63.0 });
});

test('patchCupWarmerState onto null builds a fresh snapshot instead of throwing', () => {
    invalidateCupWarmerState();
    patchCupWarmerState({ temperature: 70 });
    assert.deepEqual(getCupWarmerState(), { temperature: 70 });
});

test('invalidateCupWarmerState drops to null and notifies (machine reconnect path)', () => {
    setCupWarmerState({ temperature: 45 });
    const seen = [];
    const unsubscribe = onCupWarmerStateChange((s) => seen.push(s));
    invalidateCupWarmerState();
    assert.equal(getCupWarmerState(), null);
    assert.deepEqual(seen, [null]);
    assert.equal(isCupWarmerOn(getCupWarmerState()?.temperature), false); // invalidated renders as "off"
    unsubscribe();
});

test('unsubscribing stops notifications', () => {
    const seen = [];
    const unsubscribe = onCupWarmerStateChange((s) => seen.push(s));
    setCupWarmerState({ temperature: 30 });
    unsubscribe();
    setCupWarmerState({ temperature: 80 });
    assert.equal(seen.length, 1);
});

test('a throwing subscriber does not starve later subscribers', () => {
    const seen = [];
    const unsubBad = onCupWarmerStateChange(() => { throw new Error('bad subscriber'); });
    const unsubGood = onCupWarmerStateChange((s) => seen.push(s));
    setCupWarmerState({ temperature: 55 });
    assert.deepEqual(seen, [{ temperature: 55 }]);
    unsubBad();
    unsubGood();
});

const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the target is the machine setpoint when it is usable, else the stored one', () => {
    assert.equal(resolveCupWarmerTarget({ temperature: 33, enabled: false }, '70'), 33);
    assert.equal(resolveCupWarmerTarget({ temperature: 0 }, '55'), 55);
    assert.equal(resolveCupWarmerTarget({ temperature: 20 }, '55'), 55);
    assert.equal(resolveCupWarmerTarget(null, null), 70);
});

test('a read that began before a write cannot undo it, even when it lands last', async () => {
    invalidateCupWarmerState();
    setCupWarmerState({ temperature: 33, enabled: false });
    const slowRead = deferred();
    const reading = refreshCupWarmerState(() => slowRead.promise);
    await tick();
    await writeCupWarmerState({ temperature: 33, enabled: true }, async () => {});
    slowRead.resolve({ temperature: 33, enabled: false });
    await reading;
    assert.equal(cupWarmerIsOn(getCupWarmerState()), true);
    await refreshCupWarmerState(async () => ({ temperature: 34, enabled: true }));
    assert.equal(getCupWarmerState().temperature, 34);
});

test('a write queued while a read waits for an earlier write still wins', async () => {
    invalidateCupWarmerState();
    const first = deferred();
    const second = deferred();
    const writes = [writeCupWarmerState({ temperature: 50, enabled: true }, () => first.promise)];
    let reads = 0;
    const reading = refreshCupWarmerState(async () => { reads += 1; return { temperature: 50, enabled: true }; });
    writes.push(writeCupWarmerState({ enabled: false }, () => second.promise));
    first.resolve();
    await reading;
    assert.equal(reads, 0);
    second.resolve();
    await Promise.all(writes);
    assert.equal(cupWarmerIsOn(getCupWarmerState()), false);
});

test('overlapping polls share one read, and a reconnect starts a fresh one', async () => {
    invalidateCupWarmerState();
    const slowRead = deferred();
    let reads = 0;
    const read = () => { reads += 1; return slowRead.promise; };
    const stale = refreshCupWarmerState(read);
    refreshCupWarmerState(read);
    await tick();
    assert.equal(reads, 1);
    invalidateCupWarmerState();
    await refreshCupWarmerState(async () => ({ temperature: 60, enabled: true }));
    slowRead.resolve({ temperature: 0, enabled: false });
    await stale;
    assert.equal(getCupWarmerState().temperature, 60);
});

test('writes show at once, go out in order, and roll back on failure', async () => {
    invalidateCupWarmerState();
    setCupWarmerState({ temperature: 60, enabled: false });
    const order = [];
    const first = deferred();
    const a = writeCupWarmerState({ enabled: true }, () => { order.push('a'); return first.promise; });
    const b = writeCupWarmerState({ temperature: 65 }, async () => { order.push('b'); });
    assert.deepEqual(getCupWarmerState(), { temperature: 65, enabled: true });
    await tick();
    assert.deepEqual(order, ['a']);
    first.resolve();
    await Promise.all([a, b]);
    assert.deepEqual(order, ['a', 'b']);

    await assert.rejects(writeCupWarmerState({ enabled: false }, async () => { throw new Error('504'); }), /504/);
    assert.deepEqual(getCupWarmerState(), { temperature: 65, enabled: true });
    invalidateCupWarmerState();
    await assert.rejects(writeCupWarmerState({ enabled: true }, async () => { throw new Error('504'); }));
    assert.equal(getCupWarmerState(), null);
});

test('a failed write takes back only its own change', async () => {
    const fail = async () => { throw new Error('504'); };
    invalidateCupWarmerState();
    setCupWarmerState({ temperature: 60, enabled: false });
    await Promise.allSettled([
        writeCupWarmerState({ enabled: true }, fail),
        writeCupWarmerState({ temperature: 75, enabled: true }, fail),
    ]);
    assert.deepEqual(getCupWarmerState(), { temperature: 60, enabled: false });
    await Promise.allSettled([
        writeCupWarmerState({ enabled: true }, fail),
        writeCupWarmerState({ prewarmEnabled: true }, async () => {}),
    ]);
    assert.deepEqual(getCupWarmerState(), { temperature: 60, enabled: false, prewarmEnabled: true });
});

test('a reconnect frees reads and writes from a request that never returned', async () => {
    invalidateCupWarmerState();
    const hung = deferred();
    const stuck = writeCupWarmerState({ enabled: true }, () => hung.promise);
    await tick();
    invalidateCupWarmerState();
    assert.equal(getCupWarmerState(), null);
    await refreshCupWarmerState(async () => ({ temperature: 50, enabled: false }));
    await writeCupWarmerState({ temperature: 55 }, async () => {});
    hung.resolve();
    await stuck;
    assert.deepEqual(getCupWarmerState(), { temperature: 55, enabled: false });
});

test('an echo from the machine replaces what the write assumed', async () => {
    invalidateCupWarmerState();
    await writeCupWarmerState({ prewarmEnabled: true }, async () => ({ prewarmEnabled: null }));
    assert.equal(resolvePrewarm(getCupWarmerState()).supported, false);
    invalidateCupWarmerState();
});
