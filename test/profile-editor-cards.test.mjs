// Pure logic behind the profile editor's CARDS view: the pump-mode and
// "move on if" cycling chips, the card-paging scroll math, which reorder
// chevron is disabled at the ends of the step list, and the SAVE / SAVE AS
// NEW put-vs-post-vs-blocked routing decision.
//
// profile_editor.js touches the DOM at import time, so — same pattern as
// profile-editor.test.mjs and grid_stepper_hint.test.mjs before it — each
// relevant block is lifted out of the real source with a slice/regex, not
// hand-copied, so this can't silently drift from what actually ships.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIELD_LIMITS, valueGrid } from '../src/modules/profile-field-limits.js';

const source = readFileSync(new URL('../src/modules/profile_editor.js', import.meta.url), 'utf8');

const start = source.indexOf('// ─── Pure state-cycle + paging math');
const end = source.indexOf('// ─── Card collapse/expand state');
assert.ok(start !== -1 && end !== -1 && end > start, 'pure state-cycle block not found in profile_editor.js');
const body = source.slice(start, end);

// Minimal translation stub: identity for the terms these labels compose from,
// so a label reads as (say) "Flow Quickly" without pulling in the real CSV.
const TRANSLATIONS = {
    Pressure: 'Pressure', Flow: 'Flow',
    Quickly: 'Quickly', Slowly: 'Slowly',
    'is over': 'is over', 'is under': 'is under',
    Off: 'Off',
};
const getTranslation = (key) => TRANSLATIONS[key] ?? key;

// applyPumpCycleState seeds the new axis from the module-level PUMP_SEED_*
// constants, which sit above the sliced block — read them out of the same
// source rather than restating them here.
const seedValue = (name) => {
    const found = source.match(new RegExp(`const ${name} = ([0-9.]+);`));
    assert.ok(found, `${name} not found in profile_editor.js`);
    return parseFloat(found[1]);
};
const PUMP_SEED_FLOW = seedValue('PUMP_SEED_FLOW');
const PUMP_SEED_PRESSURE = seedValue('PUMP_SEED_PRESSURE');

const M = new Function('getTranslation', 'PUMP_SEED_FLOW', 'PUMP_SEED_PRESSURE', `${body}
    return { PUMP_CYCLE_STATES, pumpCycleIndex, pumpChipLabel, pumpChipParts, EXIT_CYCLE_STATES, exitCycleIndex, exitChipLabel, exitChipParts, CARD_WIDTH, CARD_GAP, CARD_PITCH, isChevronDisabled, applyPumpCycleState, editingStepAfterRemoval, cardPagingEdges };`)(getTranslation, PUMP_SEED_FLOW, PUMP_SEED_PRESSURE);

// ── Pump-mode cycle ─────────────────────────────────────────────────────────

test('pump cycle order is Flow Quickly, Flow Slowly, Pressure Quickly, Pressure Slowly', () => {
    assert.deepEqual(M.PUMP_CYCLE_STATES, [
        { pump: 'flow', transition: 'fast' },
        { pump: 'flow', transition: 'smooth' },
        { pump: 'pressure', transition: 'fast' },
        { pump: 'pressure', transition: 'smooth' },
    ]);
});

test('pumpCycleIndex maps every (pump, transition) pair to its slot', () => {
    assert.equal(M.pumpCycleIndex('flow', 'fast'), 0);
    assert.equal(M.pumpCycleIndex('flow', 'smooth'), 1);
    assert.equal(M.pumpCycleIndex('pressure', 'fast'), 2);
    assert.equal(M.pumpCycleIndex('pressure', 'smooth'), 3);
});

test('the index round-trips through PUMP_CYCLE_STATES back to the same state', () => {
    for (const state of M.PUMP_CYCLE_STATES) {
        const i = M.pumpCycleIndex(state.pump, state.transition);
        assert.deepEqual(M.PUMP_CYCLE_STATES[i], state);
    }
});

test('tapping the chip N times from any state cycles forward and wraps after 4', () => {
    let i = M.pumpCycleIndex('pressure', 'smooth'); // last state
    i = (i + 1) % M.PUMP_CYCLE_STATES.length;
    assert.deepEqual(M.PUMP_CYCLE_STATES[i], { pump: 'flow', transition: 'fast' });
});

test('pumpChipLabel composes from existing translation keys, not a combined CSV row', () => {
    assert.equal(M.pumpChipLabel({ pump: 'flow', transition: 'fast' }), 'Flow Quickly');
    assert.equal(M.pumpChipLabel({ pump: 'flow', transition: 'smooth' }), 'Flow Slowly');
    assert.equal(M.pumpChipLabel({ pump: 'pressure', transition: 'fast' }), 'Pressure Quickly');
    assert.equal(M.pumpChipLabel({ pump: 'pressure', transition: 'smooth' }), 'Pressure Slowly');
});

// ── "Move on if" cycle ──────────────────────────────────────────────────────

test('exit cycle order is Pressure over, Pressure under, Flow over, Flow under, Off', () => {
    assert.deepEqual(M.EXIT_CYCLE_STATES, [
        { type: 'pressure', condition: 'over' },
        { type: 'pressure', condition: 'under' },
        { type: 'flow', condition: 'over' },
        { type: 'flow', condition: 'under' },
        { type: 'off', condition: null },
    ]);
});

test('exitCycleIndex maps every (type, condition) pair to its slot, and off to the last one', () => {
    assert.equal(M.exitCycleIndex('pressure', 'over'), 0);
    assert.equal(M.exitCycleIndex('pressure', 'under'), 1);
    assert.equal(M.exitCycleIndex('flow', 'over'), 2);
    assert.equal(M.exitCycleIndex('flow', 'under'), 3);
    assert.equal(M.exitCycleIndex('off', 'over'), 4);
    // Anything readExitDef wouldn't recognize as pressure/flow reads as off too.
    assert.equal(M.exitCycleIndex(undefined, undefined), 4);
});

test('the index round-trips through EXIT_CYCLE_STATES for every non-off state', () => {
    for (const state of M.EXIT_CYCLE_STATES) {
        if (state.type === 'off') continue;
        const i = M.exitCycleIndex(state.type, state.condition);
        assert.deepEqual(M.EXIT_CYCLE_STATES[i], state);
    }
});

test('off is reachable and leavable in the 5-state cycle', () => {
    let i = M.exitCycleIndex('flow', 'under'); // just before off
    i = (i + 1) % M.EXIT_CYCLE_STATES.length;
    assert.deepEqual(M.EXIT_CYCLE_STATES[i], { type: 'off', condition: null });
    i = (i + 1) % M.EXIT_CYCLE_STATES.length; // off wraps back to the start
    assert.deepEqual(M.EXIT_CYCLE_STATES[i], { type: 'pressure', condition: 'over' });
});

test('the CARDS chips break where the design breaks them, and the sentence still joins', () => {
    // createCycleChip renders one part per line (Figma 2662-989 / 2662-1037);
    // the collapsed rows and the SCRIPT tab take the joined string, so the two
    // must stay in step -- hence parts being the single source for both.
    assert.deepEqual(M.pumpChipParts({ pump: 'pressure', transition: 'fast' }), ['Pressure', 'Quickly']);
    assert.deepEqual(M.exitChipParts({ type: 'pressure', condition: 'over' }), ['Pressure', 'is over']);
    // Off is one word, so it is one line, not an empty second one.
    assert.deepEqual(M.exitChipParts({ type: 'off' }), ['Off']);
    for (const state of M.PUMP_CYCLE_STATES) {
        assert.equal(M.pumpChipParts(state).join(' '), M.pumpChipLabel(state));
    }
    for (const state of M.EXIT_CYCLE_STATES) {
        assert.equal(M.exitChipParts(state).join(' '), M.exitChipLabel(state));
    }
});

test('exitChipLabel composes from existing translation keys, and Off is its own key', () => {
    assert.equal(M.exitChipLabel({ type: 'pressure', condition: 'over' }), 'Pressure is over');
    assert.equal(M.exitChipLabel({ type: 'pressure', condition: 'under' }), 'Pressure is under');
    assert.equal(M.exitChipLabel({ type: 'flow', condition: 'over' }), 'Flow is over');
    assert.equal(M.exitChipLabel({ type: 'flow', condition: 'under' }), 'Flow is under');
    assert.equal(M.exitChipLabel({ type: 'off' }), 'Off');
});

// ── Card paging ──────────────────────────────────────────────────────────────

test('the scroll pitch is exactly one card plus the gap between cards', () => {
    assert.equal(M.CARD_WIDTH, 450);
    assert.equal(M.CARD_GAP, 15);
    assert.equal(M.CARD_PITCH, 465);
});

// ── Header reorder chevrons ─────────────────────────────────────────────────

test('both chevrons are enabled in the middle of the run', () => {
    assert.equal(M.isChevronDisabled(2, -1, 5), false);
    assert.equal(M.isChevronDisabled(2, 1, 5), false);
});

test('the left chevron is disabled on the first card', () => {
    assert.equal(M.isChevronDisabled(0, -1, 5), true);
    assert.equal(M.isChevronDisabled(0, 1, 5), false);
});

test('the right chevron is disabled on the last card', () => {
    assert.equal(M.isChevronDisabled(4, 1, 5), true);
    assert.equal(M.isChevronDisabled(4, -1, 5), false);
});

test('a single-card profile disables both chevrons', () => {
    assert.equal(M.isChevronDisabled(0, -1, 1), true);
    assert.equal(M.isChevronDisabled(0, 1, 1), true);
});

// ── Paging edge detection (cardPagingEdges) ─────────────────────────────────
// The leftmost snap position is one column gap in, not 0: scroll-padding-left
// insets the snapport by the label gutter alone, so the gap between the gutter
// track and the first card is still scrolled past at rest. A `<= 1` test for
// "at the start" therefore never fired and the left chevron never greyed out.

test('the row resting at its leftmost snap position reads as at-start', () => {
    assert.equal(M.cardPagingEdges(M.CARD_GAP, 5).atStart, true);
    assert.equal(M.cardPagingEdges(0, 5).atStart, true);
});

test('one card in, neither end is reached', () => {
    const edges = M.cardPagingEdges(M.CARD_GAP + M.CARD_PITCH, 5);
    assert.equal(edges.atStart, false);
    assert.equal(edges.atEnd, false);
});

test('the last reachable snap position reads as at-end', () => {
    // The final card has no snap alignment, so the row comes to rest one card
    // short of scrollWidth - clientWidth.
    assert.equal(M.cardPagingEdges(M.CARD_GAP + 3 * M.CARD_PITCH, 5).atEnd, true);
    assert.equal(M.cardPagingEdges(M.CARD_GAP + 2 * M.CARD_PITCH, 5).atEnd, false);
});

// ── Pump-mode transition (applyPumpCycleState) ──────────────────────────────
// A limiter always sits on the axis the pump is NOT driving, so it cannot
// survive a flow→pressure switch: "limit to 9 bar" on a flow step came back as
// "limit to 9 mL/s" on a pressure step, above the 8 mL/s ceiling, where + read
// as a decrease.

test('switching pump mode retires the limiter, on both chips', () => {
    const flowStep = { pump: 'flow', flow: 2, transition: 'fast', limiter: { value: 9, range: 0.6 } };
    M.applyPumpCycleState(flowStep, { pump: 'pressure', transition: 'fast' });
    assert.equal(flowStep.limiter, null);
    assert.equal(flowStep.pump, 'pressure');
    assert.equal(flowStep.pressure, PUMP_SEED_PRESSURE);
    assert.equal('flow' in flowStep, false);

    const pressureStep = { pump: 'pressure', pressure: 9, transition: 'fast', limiter: { value: 7, range: 0.6 } };
    M.applyPumpCycleState(pressureStep, { pump: 'flow', transition: 'smooth' });
    assert.equal(pressureStep.limiter, null);
    assert.equal(pressureStep.pump, 'flow');
    assert.equal(pressureStep.flow, PUMP_SEED_FLOW);
    assert.equal('pressure' in pressureStep, false);
});

test('no limiter can ever read above the ceiling of the axis it lands on', () => {
    for (const from of ['flow', 'pressure']) {
        for (const state of M.PUMP_CYCLE_STATES) {
            const step = {
                pump: from, transition: 'fast',
                [from]: 6,
                // Legal on the axis it was set on, over the ceiling of the other.
                limiter: { value: from === 'flow' ? FIELD_LIMITS.pressureLimit.max : FIELD_LIMITS.flowLimit.max, range: 0.6 },
            };
            M.applyPumpCycleState(step, state);
            if (!step.limiter) continue;
            const ceiling = step.pump === 'flow' ? FIELD_LIMITS.pressureLimit.max : FIELD_LIMITS.flowLimit.max;
            assert.ok(step.limiter.value <= ceiling,
                `${from} → ${state.pump} left ${step.limiter.value} above ${ceiling}`);
        }
    }
});

test('cycling transition within the same pump mode keeps the limiter', () => {
    const step = { pump: 'flow', flow: 2, transition: 'fast', limiter: { value: 9, range: 0.6 } };
    M.applyPumpCycleState(step, { pump: 'flow', transition: 'smooth' });
    assert.deepEqual(step.limiter, { value: 9, range: 0.6 });
    assert.equal(step.transition, 'smooth');
    assert.equal(step.flow, 2);
});

test('a step with no pump field reads as flow, and keeps its target when confirmed as flow', () => {
    const step = { flow: 3, transition: 'fast', limiter: { value: 9, range: 0.6 } };
    M.applyPumpCycleState(step, { pump: 'flow', transition: 'fast' });
    assert.equal(step.flow, 3);
    assert.deepEqual(step.limiter, { value: 9, range: 0.6 });
    M.applyPumpCycleState(step, { pump: 'pressure', transition: 'fast' });
    assert.equal(step.limiter, null);
});

test('an existing target on the new axis is kept, not reseeded', () => {
    const step = { pump: 'flow', flow: 2, pressure: 8, transition: 'fast' };
    M.applyPumpCycleState(step, { pump: 'pressure', transition: 'fast' });
    assert.equal(step.pressure, 8);
});

// ── Expanded card after a delete (editingStepAfterRemoval) ──────────────────
// The open card has to follow its step, not its index: deleting step 1 with
// step 3 open used to leave the expansion on whichever step slid into index 2.

test('deleting an earlier step keeps the same step expanded', () => {
    assert.equal(M.editingStepAfterRemoval(2, 0), 1);
    assert.equal(M.editingStepAfterRemoval(4, 1), 3);
});

test('deleting a later step leaves the open card where it is', () => {
    assert.equal(M.editingStepAfterRemoval(1, 3), 1);
    assert.equal(M.editingStepAfterRemoval(0, 1), 0);
});

test('deleting the open card collapses the row', () => {
    assert.equal(M.editingStepAfterRemoval(2, 2), null);
});

test('deleting with everything collapsed stays collapsed', () => {
    assert.equal(M.editingStepAfterRemoval(null, 0), null);
});

// ── SAVE / SAVE AS NEW routing (resolveSaveTarget) ──────────────────────────
// Extracted separately (it lives well past the pure state-cycle block, next
// to saveProfile itself) and run for real rather than mirrored, so the full
// put/post/blocked matrix can't silently drift from what saveProfile() calls.
const resolveMatch = source.match(/function resolveSaveTarget\(\{[\s\S]*?\r?\n\}/);
assert.ok(resolveMatch, 'resolveSaveTarget not found in profile_editor.js');
const resolveSaveTarget = new Function(`${resolveMatch[0]}\nreturn resolveSaveTarget;`)();

test('no source record always posts, regardless of asNew', () => {
    for (const asNew of [false, true]) {
        assert.equal(resolveSaveTarget({ hasSource: false, isDefault: false, execChanged: true, titleChanged: true, asNew }), 'post');
        assert.equal(resolveSaveTarget({ hasSource: false, isDefault: false, execChanged: false, titleChanged: false, asNew }), 'post');
    }
});

test('a default with an execution change always forks, regardless of asNew', () => {
    for (const asNew of [false, true]) {
        assert.equal(resolveSaveTarget({ hasSource: true, isDefault: true, execChanged: true, titleChanged: false, asNew }), 'post');
        assert.equal(resolveSaveTarget({ hasSource: true, isDefault: true, execChanged: true, titleChanged: true, asNew }), 'post');
    }
});

test('a default with no execution change is always blocked, regardless of asNew', () => {
    // PUT is rejected server-side for a default, and POST would dedup by
    // content hash back to the same default — title isn't part of that hash.
    for (const asNew of [false, true]) {
        assert.equal(resolveSaveTarget({ hasSource: true, isDefault: true, execChanged: false, titleChanged: true, asNew }), 'blocked');
    }
});

test('SAVE (asNew=false) always PUTs a presentation-only change to a user profile, title changed or not', () => {
    assert.equal(resolveSaveTarget({ hasSource: true, isDefault: false, execChanged: false, titleChanged: false, asNew: false }), 'put');
    assert.equal(resolveSaveTarget({ hasSource: true, isDefault: false, execChanged: false, titleChanged: true, asNew: false }), 'put');
});

test('SAVE (asNew=false) with an execution change still posts — the hide+replace overwrite path, not a raw PUT', () => {
    assert.equal(resolveSaveTarget({ hasSource: true, isDefault: false, execChanged: true, titleChanged: false, asNew: false }), 'post');
    assert.equal(resolveSaveTarget({ hasSource: true, isDefault: false, execChanged: true, titleChanged: true, asNew: false }), 'post');
});

test('SAVE AS NEW (asNew=true) with an execution change always posts a genuinely new record', () => {
    assert.equal(resolveSaveTarget({ hasSource: true, isDefault: false, execChanged: true, titleChanged: true, asNew: true }), 'post');
});

test('SAVE AS NEW (asNew=true) with no execution change is blocked, not silently deduped', () => {
    // POST would hit the server's content-hash dedup and return the *source*
    // record untouched, dropping the new title with no error — block instead.
    assert.equal(resolveSaveTarget({ hasSource: true, isDefault: false, execChanged: false, titleChanged: true, asNew: true }), 'blocked');
});

// resolveSaveTarget only answers "PUT, POST, or blocked" — for a real
// execution change both SAVE and SAVE AS NEW land on 'post' at this level,
// since HTTP-verb-wise both go through uploadProfileWithParent. Which of the
// three POST call sites saveProfile then picks (hide+replace overwrite vs.
// plain save-as vs. forced default fork) is where SAVE and SAVE AS NEW
// actually diverge; that decision, and the "must differ once the title has
// changed" contrast, is covered end to end in test/profile-save-routing.test.mjs
// (route(), asNew=false vs asNew=true on the identical edit).

// ── Title collision on save (resolveFinalTitle) ─────────────────────────────
// A real fork (Save As New, or a default forced to fork on an execution
// change) mints a second record, so it must collide with its own still-
// visible source if the title was left unchanged — not just with every OTHER
// profile. A PUT, or SAVE's hide+replace overwrite, is the same profile kept
// under whatever title it now has, so neither ever gets suffixed.
const finalTitleMatch = source.match(/function resolveFinalTitle\(\{[\s\S]*?\r?\n\}/);
assert.ok(finalTitleMatch, 'resolveFinalTitle not found in profile_editor.js');
const resolveFinalTitle = new Function(`${finalTitleMatch[0]}\nreturn resolveFinalTitle;`)();

test('fork without a rename suffixes against its own parent', () => {
    // Save As New, title left unchanged: nothing else is named "Espresso",
    // but the source itself is — must still produce "Espresso (2)".
    assert.equal(resolveFinalTitle({
        title: 'Espresso', existingTitles: new Set(['Latte']),
        sourceId: 'p1', sourceTitle: 'Espresso', asNew: true, target: 'post', isDefault: false,
    }), 'Espresso (2)');
});

test('fork without a rename still suffixes past an existing (n)', () => {
    assert.equal(resolveFinalTitle({
        title: 'Espresso', existingTitles: new Set(['Espresso (2)']),
        sourceId: 'p1', sourceTitle: 'Espresso', asNew: true, target: 'post', isDefault: false,
    }), 'Espresso (3)');
});

test('a repeat fork counts the suffix up instead of stacking a second one', () => {
    // Pressing SAVE AS NEW again on "Default (2)" used to produce
    // "Default (2) (2)", and once more "Default (2) (2) (2)".
    assert.equal(resolveFinalTitle({
        title: 'Default (2)', existingTitles: new Set(),
        sourceId: 'p1', sourceTitle: 'Default (2)', asNew: true, target: 'post', isDefault: false,
    }), 'Default (3)');
    assert.equal(resolveFinalTitle({
        title: 'Default (2)', existingTitles: new Set(['Default', 'Default (3)', 'Default (4)']),
        sourceId: 'p1', sourceTitle: 'Default (2)', asNew: true, target: 'post', isDefault: false,
    }), 'Default (5)');
});

test('a title that is nothing but a suffix is left alone as a base', () => {
    assert.equal(resolveFinalTitle({
        title: '(2)', existingTitles: new Set(['(2)']),
        sourceId: null, sourceTitle: null, asNew: false, target: 'post', isDefault: false,
    }), '(2) (2)');
});

test('fork WITH a rename to a genuinely free title needs no suffix', () => {
    assert.equal(resolveFinalTitle({
        title: 'Morning blend', existingTitles: new Set(['Latte']),
        sourceId: 'p1', sourceTitle: 'Espresso', asNew: true, target: 'post', isDefault: false,
    }), 'Morning blend');
});

test('SAVE AS NEW on a bundled default still suffixes — the original stays', () => {
    assert.equal(resolveFinalTitle({
        title: 'Espresso', existingTitles: new Set(),
        sourceId: 'default:1', sourceTitle: 'Espresso', asNew: true, target: 'post',
    }), 'Espresso (2)');
});

test('a brand-new profile with no source collides only with other profiles', () => {
    assert.equal(resolveFinalTitle({
        title: 'Espresso', existingTitles: new Set(['Espresso']),
        sourceId: null, sourceTitle: null, asNew: false, target: 'post', isDefault: false,
    }), 'Espresso (2)');
});

test('SAVE overwriting in place (hide+replace) keeps its title, renamed or not', () => {
    // asNew=false, execChanged, non-default → the 'overwrite' path. Title
    // changed here on purpose to prove titleChanged plays no part.
    assert.equal(resolveFinalTitle({
        title: 'Londinium v2', existingTitles: new Set(['Londinium v2']), // even a real collision is ignored
        sourceId: 'p1', sourceTitle: 'Londinium', asNew: false, target: 'post', isDefault: false,
    }), 'Londinium v2');
});

test('a plain PUT keeps its title unconditionally', () => {
    assert.equal(resolveFinalTitle({
        title: 'Londinium v2', existingTitles: new Set(['Londinium v2']),
        sourceId: 'p1', sourceTitle: 'Londinium', asNew: false, target: 'put', isDefault: false,
    }), 'Londinium v2');
});

// ── Profile-wide spinners honour FIELD_LIMITS ───────────────────────────────
// Stop At Weight used to count to 1000 against a 500 ceiling and the tank to
// 110 against 105, so the + button walked straight past what the machine and
// the numpad accept — the same grid/text drift profile-field-limits.js exists
// to end.

test('the Settings tab spinners take their bounds from FIELD_LIMITS, not their own numbers', () => {
    assert.doesNotMatch(source, /max: 1000/);
    assert.doesNotMatch(source, /max: 110\b/);
    assert.ok(FIELD_LIMITS.weight.max === 500 && FIELD_LIMITS.temperature.max === 105);
});

// ── Values land on the field's step grid ────────────────────────────────────
// A typed 82.37 into a 0.5-step field used to be stored verbatim: the expanded
// card read 82.37, the SCRIPT tab's toFixed(1) read 82.4, and the next + tap
// walked off the half-degree grid for good. Every commit path now snaps.

const snapSrc = source.match(/function roundTo\(value, step\) \{[\s\S]*?\n\}\n[\s\S]*?function snapToStep\(value, step\) \{[\s\S]*?\n\}/)?.[0];
const snapToStep = new Function(`${snapSrc}\nreturn snapToStep;`)();

test('valueGrid keeps the tap increment and the value grid apart', () => {
    assert.equal(valueGrid(FIELD_LIMITS.weight), 0.1, 'a step named "Wet to 3.5g" really carries 3.5');
    assert.equal(FIELD_LIMITS.weight.step, 1, 'one tap still moves a whole gram');
    assert.equal(valueGrid(FIELD_LIMITS.temperature), 0.5, 'a field with no snap falls back to its step');
    assert.equal(valueGrid(FIELD_LIMITS.volume), 1, 'the DE1 truncates volume to whole ml');
});

test('seconds follow F8_1_7: tenths below 12.75s, whole seconds above', () => {
    assert.equal(valueGrid(FIELD_LIMITS.seconds, 0.5), 0.1);
    assert.equal(valueGrid(FIELD_LIMITS.seconds, 12.7), 0.1);
    assert.equal(valueGrid(FIELD_LIMITS.seconds, 12.75), 1, 'the encoder switches to whole seconds here');
    assert.equal(valueGrid(FIELD_LIMITS.seconds, 30), 1);
});

test('fractional values in shipped profiles survive a round trip', () => {
    // These three are real: HyperEx 2.1 "Wet to 3.5g" (3.5 g), A-Flow /
    // default-medium "Infuse" (3.6 g), Baseline Ultra Low Contact "Soak"
    // (0.5 s). A 1-unit grid showed each as 4 / 4 / 1 and wrote that back.
    for (const [lim, value] of [[FIELD_LIMITS.weight, 3.5], [FIELD_LIMITS.weight, 3.6], [FIELD_LIMITS.seconds, 0.5]]) {
        assert.equal(snapToStep(value, valueGrid(lim, value)), value);
    }
    assert.equal(snapToStep(3.5 + FIELD_LIMITS.weight.step, valueGrid(FIELD_LIMITS.weight, 4.5)), 4.5,
        'a + tap from 3.5 g lands on 4.5, it does not swallow the half gram');
    assert.equal(snapToStep(20.4, valueGrid(FIELD_LIMITS.seconds, 20.4)), 20,
        'above 12.75s the machine only runs whole seconds, so the editor may not offer tenths');
});

test('nothing reads a field step where it means the value grid', () => {
    for (const re of [/roundTo\(v, valueGrid\(lim, v\)\)/, /roundTo\(step\[key\], valueGrid\(lim, step\[key\]\)\)/]) {
        assert.match(source, re);
    }
    assert.doesNotMatch(source, /roundTo\(v, lim\.step\)/);
    assert.doesNotMatch(source, /target_weight \|\| 0, 0\.1,/, 'the Stop At weight grid comes from FIELD_LIMITS, not a literal');
});

test('snapToStep puts a typed value on the field grid', () => {
    assert.strictEqual(snapToStep(82.37, 0.5), 82.5);
    assert.strictEqual(snapToStep(82.24, 0.5), 82);
    assert.strictEqual(snapToStep(9.96, 0.1), 10);
    assert.strictEqual(snapToStep(36.4, 1), 36);
    assert.strictEqual(snapToStep('7.3', 0.5), 7.5, 'a numpad hands back a string');
    assert.strictEqual(snapToStep(2.3, 0.1), 2.3, 'float dust must not leak into the stored value');
    assert.strictEqual(snapToStep(5, 0), 5, 'a zero step must not divide by zero');
});

test('every commit path snaps, not just the \u00b1 arithmetic', () => {
    for (const call of [
        /value = clamp\(snapToStep\(value - step, step\), min, max\)/,
        /value = clamp\(snapToStep\(value \+ step, step\), min, max\)/,
        /const commit = \(val\) => \{ value = clamp\(snapToStep\(val, step\), min, max\)/,
        /commit\(clamp\(snapToStep\(current \+ delta, valueGrid\(lim, current \+ delta\)\), lim\.min, lim\.max\)\)/,
        /openNumpadForField\(current, numpad, \(val\) => commit\(clamp\(snapToStep\(val, valueGrid\(lim, val\)\), lim\.min, lim\.max\)\)\)/,
        /value = snapToStep\(val, step \|\| 1\)/,
    ]) {
        assert.match(source, call);
    }
});

test('the temperature cell renders through the field step in both card states', () => {
    assert.match(source, /format: \(v\) => `\$\{roundTo\(v, TEMP_LIM\.step\)\}°c`/);
    assert.match(source, /`\$\{roundTo\(step\.temperature \?\? 93, FIELD_LIMITS\.temperature\.step\)\}°c`/);
});

// ── Numpad headings name the field, not its unit ────────────────────────────
// Tapping Stop At > Weight opened a numpad headed "G"; the CARDS steppers have
// always passed a field name (TEMPERATURE, MAX TIME).

test('every Settings spinner passes a numpad title', () => {
    const settings = source.match(/function renderSettingsTab\(\)[\s\S]*?\n\}/)?.[0];
    assert.ok(settings, 'renderSettingsTab not found');
    const spinnerCalls = [...settings.matchAll(/createSpinner\(/g)];
    assert.ok(spinnerCalls.length >= 3, 'expected the Settings tab to build spinners');
    assert.match(source, /title: title \|\| \(unit \|\| 'VALUE'\)\.toUpperCase\(\)/);
    for (const title of ['PREHEAT WATER TANK', 'WEIGHT', 'VOLUME', 'FLOW RANGE', 'PRESSURE RANGE']) {
        assert.ok(settings.includes(`'${title}'`), `Settings tab must title its numpad ${title}`);
    }
});

// ── Keyboard and screen-reader reachability ─────────────────────────────────
// The value between the two steppers opens the numpad, so it is a control: it
// used to be a bare span/div with a click handler, unreachable by keyboard and
// invisible to the accessibility tree.

test('tap-to-type targets are real buttons with labels', () => {
    assert.match(source, /const display = document\.createElement\('button'\);[\s\S]*?display\.setAttribute\('aria-label'/);
    assert.match(source, /const valueCol = document\.createElement\('button'\);[\s\S]*?valueCol\.setAttribute\('aria-label', numpad\.title\)/);
    assert.match(source, /const pill = document\.createElement\('button'\);[\s\S]*?pill\.setAttribute\('aria-label'/);
    assert.doesNotMatch(source, /display\.style\.cursor = 'pointer'/);
});

test('a collapsed card header announces itself and opens from the keyboard', () => {
    assert.match(source, /hCell\.setAttribute\('role', 'button'\)/);
    assert.match(source, /hCell\.setAttribute\('aria-expanded', String\(expanded\)\)/);
    assert.match(source, /hCell\.tabIndex = 0/);
    assert.match(source, /e\.key !== 'Enter' && e\.key !== ' '/);
});

test('the tab strip reports which tab is selected', () => {
    assert.match(source, /btn\.setAttribute\('aria-selected', 'true'\)/);
    assert.match(source, /btn\.setAttribute\('aria-selected', 'false'\)/);
    const html = readFileSync(new URL('../src/profiles/profile_editor.html', import.meta.url), 'utf8');
    assert.match(html, /role="tablist"/);
    assert.strictEqual((html.match(/role="tab"/g) || []).length, 3);
    assert.strictEqual((html.match(/role="tabpanel"/g) || []).length, 3);
});

// ── Degree symbol per view ──────────────────────────────────────────────────
// CARDS and SETTINGS follow the rest of the app (celsius-label.js lowercases
// °C across the settings pages, and the main page, numpad defaults, units.js
// and steam-mode.js all hardcode it); the SCRIPT tab's prose keeps the capital.

test('CARDS and SETTINGS read °c, SCRIPT keeps °C', () => {
    assert.match(source, /profile\.tank_temperature \|\| 0, 1, '°c'/);
    assert.match(source, /numpadConfig\('pe-temp', 'TEMPERATURE', '°c', TEMP_LIM\)/);
    const script = source.slice(source.indexOf('function renderScriptLine'));
    assert.match(script, /unit: '°C', fieldType: 'pe-temp'/);
    assert.match(script, /format: scriptValueFormat\('°C'\)/);
    const cards = source.slice(source.indexOf('function renderStepCards'), source.indexOf('function renderSettingsTab'));
    assert.doesNotMatch(cards, /°C/);
});

// ── Editor lifecycle ────────────────────────────────────────────────────────
// Every listener, timer and chart instance the editor creates has to be
// released by cleanupProfileEditor: the router drops the markup but nothing
// else, so a surviving ECharts instance or a pending 300ms spinner debounce
// outlives the profile it was editing.

test('cleanup releases the handlers, the spinner debounces and the SCRIPT chart', () => {
    const cleanup = source.match(/export function cleanupProfileEditor\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(cleanup, 'cleanupProfileEditor not found');
    for (const call of ['removeOutsideClickHandler()', 'removeCardPagingScrollHandler()',
        'clearSpinnerDebounces()', 'destroyScriptGraph()']) {
        assert.ok(cleanup.includes(call), `cleanupProfileEditor must call ${call}`);
    }
    assert.match(source, /function destroyScriptGraph\(\) \{[\s\S]*?destroyChart\(_scriptGraphEl\);/);
});

test('SAVE cannot be re-entered while a write is on the wire', () => {
    const save = source.match(/async function saveProfile\(\{ asNew = false \} = \{\}\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(save, 'saveProfile not found');
    assert.match(save, /if \(_savePending\) return;\s*\n\s*_savePending = true;/);
    assert.match(save, /\} finally \{\s*\n\s*_savePending = false;\s*\n\s*\}/);
    // The draft branch returns a promise out of the try, so it has to be
    // awaited or the guard drops while that write is still in flight.
    assert.match(save, /return await saveDraftEdit\(src\);/);
});

test('every step card reserves all three Maximum lines, so card height never depends on its limits', () => {
    assert.match(source, /const MAX_FIELD_COUNT = 3;/);
    assert.match(source, /mCell\.style\.height = `\$\{MAX_BLOCK_H\}px`;/);
    assert.doesNotMatch(source, /maxLinesFor|isTight|rowMinH/);
});

test('flow calibration is handed to the plugin, with no per-profile multipliers of its own', () => {
    assert.doesNotMatch(source, /weightFlowMultiplier|volumeFlowMultiplier/);
    assert.match(source, /findPlugin\(plugins, AUTO_FLOW_CAL_PLUGIN_ID\)/);
    assert.match(source, /if \(!profileId \|\| !isActiveProfile\(profileId\)\) return;/);
    assert.match(source, /const AUTO_FLOW_CAL_REPO = 'tadelv\/decaid-de1-autocal-plugin';/);
    assert.match(source, /if \(installing\) await installPluginFromRelease\(AUTO_FLOW_CAL_REPO\);/);
    assert.match(source, /pluginChangeBlockedByMachine\(\(await getMachineState\(\)\)\?\.state\?\.state\)/);
    const csv = readFileSync(new URL('../src/ui/de1 gui translation - Sheet1.csv', import.meta.url), 'utf8');
    const rows = csv.split('\r\n');
    for (const key of ['Flow Multiplier', 'Open plugin settings', 'Install', 'Enable',
        'The plugin could not do that',
        'Auto Flow Calibration keeps a flow multiplier for each profile.',
        'Flow calibration is managed automatically by the Auto Flow Calibration plugin.']) {
        assert.ok(rows.some(line => line.startsWith(`${key},`) || line.startsWith(`"${key}",`)),
            `missing translation row: ${key}`);
    }
});

test('a failed Enable says something a user can read, and logs the action it actually tried', () => {
    // Decaid refuses /plugins/{id}/enable from a browser origin with a 403 that
    // carries no CORS header, so fetch surfaces a bare TypeError: the toast read
    // "Failed: Failed to fetch" and the log blamed an install that never ran.
    const handler = source.match(/async function installOrEnable\(\) \{[\s\S]*?\n {4}\}/)?.[0];
    assert.ok(handler, 'installOrEnable not found');
    assert.match(handler, /could not be \$\{installing \? 'installed' : 'enabled'\}/);
    assert.match(handler, /showToast\(getTranslation\('The plugin could not do that'\), 4000, 'error'\)/);
    // No raw transport text in the toast — it goes to the log instead.
    assert.doesNotMatch(handler, /showToast\([^)]*error\.message/);
    assert.match(handler, /logger\.error\(/);
});
