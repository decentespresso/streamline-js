import { DEFAULT_LIMITER_RANGE, EXIT_MAX_MAP } from './profile-field-limits.js';

export function deepCopy(obj) {
    return JSON.parse(JSON.stringify(obj));
}

export function clamp(value, min, max) {
    if (min !== undefined && value < min) return min;
    if (max !== undefined && value > max) return max;
    return value;
}

export function roundTo(value, step) {
    value = typeof value === 'number' ? value : parseFloat(value) || 0;
    const decimals = step < 1 ? String(step).split('.')[1].length : 0;
    return parseFloat(value.toFixed(decimals));
}

export function snapToStep(value, step) {
    const grid = step > 0 ? step : 1;
    const num = typeof value === 'number' ? value : parseFloat(value) || 0;
    return roundTo(Math.round(num / grid) * grid, grid);
}

// A step with no `exit` has no exit condition, so it reads as 'off'. Both tabs
// go through this so they agree: the grid used to default a missing exit to
// { pressure, over, 0 } and render "Pressure is over 0.0 bar", announcing an
// exit the step does not have and the save path would not write.
export function readExitDef(step) {
    const e = step.exit;
    if (!e || (e.type !== 'pressure' && e.type !== 'flow')) {
        return { type: 'off', condition: 'over', value: 0 };
    }
    return { type: e.type, condition: e.condition || 'over', value: e.value ?? 0 };
}

// Seed values used when the pump-toggle switches between flow and pressure
// modes. Not part of the persisted step shape — see makeNewStep().
export const PUMP_SEED_FLOW = 6.0;
export const PUMP_SEED_PRESSURE = 6.0;

const DEFAULT_STEP = {
    name: 'New Step',
    pump: 'flow',
    transition: 'fast',
    flow: PUMP_SEED_FLOW,
    temperature: 93,
    sensor: 'coffee',
    seconds: 30,
    weight: 0,
    volume: 0,
    exit: { type: 'pressure', condition: 'over', value: 9.0 },
    limiter: null,
};

// Factory for new steps inserted from the "+" button. Seeds from `neighbor`
// (the step it's being inserted next to) when given, so continuing a profile
// -- e.g. a "hold" step right after "preinfusion" -- starts from those same
// pump/temperature/exit settings instead of the generic default; falls back
// to DEFAULT_STEP when there is no neighbor (first step in an empty
// profile). The name always resets to DEFAULT_STEP's: two steps sharing a
// label in the list is more confusing than starting blank on just that one
// field.
function makeNewStep(neighbor) {
    const seed = JSON.parse(JSON.stringify(neighbor || DEFAULT_STEP));
    seed.name = DEFAULT_STEP.name;
    return seed;
}

// profile.target_volume_count_start is a 1-based step index (0 = None), so it
// has to move with the steps around it. Splicing the array directly — as both
// the grid and text tabs used to do — silently repointed it at a different
// step, or left it dangling past the end of the array.
export function removeStepAt(p, index) {
    p.steps.splice(index, 1);
    const start = p.target_volume_count_start || 0;
    if (start === index + 1) p.target_volume_count_start = index; // the marked step is gone → fall back to the one before it (0 = None)
    else if (start > index + 1) p.target_volume_count_start = start - 1;
}

export function insertStepAfter(p, index) {
    p.steps.splice(index + 1, 0, makeNewStep(p.steps[index]));
    const start = p.target_volume_count_start || 0;
    if (start > index + 1) p.target_volume_count_start = start + 1;
}

// Move a step to a new position. Like removeStepAt/insertStepAfter this has to
// carry profile.target_volume_count_start with it — a 1-based step index where
// 0 means None. Reordering steps under it would otherwise silently re-point
// preinfusion at whichever step happened to land in that slot.
export function moveStep(p, from, to) {
    if (to < 0 || to >= p.steps.length || from === to) return false;

    const [moved] = p.steps.splice(from, 1);
    p.steps.splice(to, 0, moved);

    const start = p.target_volume_count_start || 0;
    if (start === 0) return true;            // None — nothing to track
    let marked = start - 1;                  // to 0-based
    if (marked === from) {
        marked = to;                         // the marked step is the one that moved
    } else if (from < to && marked > from && marked <= to) {
        marked -= 1;                         // steps it passed shift left
    } else if (from > to && marked >= to && marked < from) {
        marked += 1;                         // steps it passed shift right
    }
    p.target_volume_count_start = marked + 1;
    return true;
}

// ─── Limiter tolerance ──────────────────────────────────────────────────────
// `range` is the softness of a limiter: 0 clamps hard at the limit, larger
// values taper into it (decaid's _applyLimiter). It is a per-step field the
// editor presents profile-wide, one control per pump type, so the read has to
// pick a step that actually carries a limiter -- profiles routinely limit only
// their last step, and the earlier steps' dead `value: 0` limiters keep a stale
// range. Live limiters agree within a profile, so the first live one wins.
// DEFAULT_LIMITER_RANGE itself lives in profile-field-limits.js (imported above).

export function limitedSteps(profile, pump) {
    return (profile?.steps || []).filter(s => s.pump === pump && s.limiter);
}

export function limiterRangeOf(profile, pump, fallback) {
    const limited = limitedSteps(profile, pump);
    const step = limited.find(s => parseFloat(s.limiter.value) > 0) || limited[0];
    const range = parseFloat(step?.limiter?.range);
    return Number.isFinite(range) ? range : fallback;
}

// What a limiter created from a step card gets. It inherits the profile's
// existing tolerance so adding one doesn't quietly introduce a second range;
// with no limiter anywhere it takes the DE1's conventional band, NOT the 0 the
// tolerance spinner shows for "none" -- that would hard-clamp the new limiter.
export function newLimiterRange(profile, pump) {
    return limiterRangeOf(profile, pump, DEFAULT_LIMITER_RANGE);
}

export function applyPumpCycleState(step, state) {
    const nextPump = state.pump === 'pressure' ? 'pressure' : 'flow';
    const prevPump = step.pump === 'pressure' ? 'pressure' : 'flow';
    if (nextPump !== prevPump) {
        step.pump = nextPump;
        if (nextPump === 'pressure') {
            if (!step.pressure) step.pressure = PUMP_SEED_PRESSURE;
            delete step.flow;
        } else {
            if (!step.flow) step.flow = PUMP_SEED_FLOW;
            delete step.pressure;
        }
        step.limiter = null;
    }
    step.transition = state.transition;
    return step;
}

// What POST /profiles actually handed back. A record's id IS its content hash
// (ProfileController.create), and the lookup ignores visibility, so a save that
// lands on a hash the store already holds gets that record back — which is
// three different situations, not one failure:
//
//  'new'       — a record nothing else holds: the save minted it.
//  'revive'    — a hidden or soft-deleted record: almost always a snapshot THIS
//                editor retired on an earlier save (or a retired bundled
//                default). Re-saving those values is exactly the versioning
//                Decaid's lineage exists for, so bring it back rather than
//                refusing the save.
//  'source'    — the very record being edited: our execution diff spans a wider
//                field set than the server's hash, so the content is unchanged
//                as far as the store is concerned. A metadata PUT is the save.
//  'duplicate' — another visible profile, or a visible default, already holds
//                these values. Minting a second one is impossible; say so.
//  'failed'    — no usable record came back; nothing to rebind to.
export function classifySavedRecord(record, sourceId, knownIds) {
    if (!record?.id) return 'failed';
    if (sourceId && record.id === sourceId) return 'source';
    if (record.visibility !== undefined && record.visibility !== 'visible') return 'revive';
    if (knownIds.has(record.id) || record.isDefault === true) return 'duplicate';
    return 'new';
}

// readExitDef reports a step with no exit as { type: 'off', value: 0 } — that
// 0 is a display fallback, not a real value (see the comment on readExitDef).
// Cycling the exit chip away from Off must not write it as one: a live
// { type: 'pressure', condition: 'over', value: 0 } exit fires on essentially
// any pressure at all, silently changing how the step runs. This remembers
// the last real value per pump type per step (keyed by the step object, so it
// survives a reorder — splice moves references, it never clones them — but
// naturally drops off if the step itself is deleted) so cycling Off and back
// through the same type restores what was there, and falls back to a sane
// default otherwise.
const _lastExitValue = new WeakMap(); // step -> { pressure?: number, flow?: number }

// DEFAULT_STEP.exit.value (9.0 bar) is the single source of truth for a fresh
// step's pressure exit; flow has no such default elsewhere, so 6.0 mL/s is
// chosen to match PUMP_SEED_FLOW's already-established "reasonable default
// flow" figure.
const EXIT_FALLBACK_VALUE = { pressure: DEFAULT_STEP.exit.value, flow: 6.0 };

export function rememberExitValue(step, type, value) {
    if ((type !== 'pressure' && type !== 'flow') || !(value > 0)) return;
    const rec = _lastExitValue.get(step) || {};
    rec[type] = value;
    _lastExitValue.set(step, rec);
}

export function recallExitValue(step, type) {
    const remembered = _lastExitValue.get(step)?.[type];
    const value = remembered > 0 ? remembered : EXIT_FALLBACK_VALUE[type];
    return clamp(value, 0, EXIT_MAX_MAP[type]);
}

export function newProfileTemplate() {
    return {
        title: 'New Profile',
        version: '2',
        beverage_type: 'espresso',
        target_weight: 0,
        tank_temperature: 0,
        target_volume: 0,
        target_volume_count_start: 0,
        author: '',
        notes: '',
        steps: [
            {
                name: 'Preinfusion',
                pump: 'flow',
                transition: 'fast',
                flow: 2.0,
                temperature: 93,
                sensor: 'coffee',
                seconds: 10,
                weight: 0,
                volume: 0,
                exit: { type: 'pressure', condition: 'over', value: 4.0 },
                limiter: { value: 4.0, range: 0.6 },
            },
            {
                name: 'Ramp',
                pump: 'flow',
                transition: 'fast',
                flow: 6.0,
                temperature: 93,
                sensor: 'coffee',
                seconds: 20,
                weight: 0,
                volume: 0,
                exit: { type: 'pressure', condition: 'over', value: 9.0 },
                limiter: { value: 9.0, range: 0.6 },
            },
            {
                name: 'Extraction',
                pump: 'pressure',
                transition: 'fast',
                pressure: 9.0,
                temperature: 93,
                sensor: 'coffee',
                seconds: 40,
                weight: 37,
                volume: 0,
                exit: null,
                limiter: null,
            },
        ],
    };
}

export const BEVERAGE_TYPE_TILES = [
    { value: 'espresso', label: 'Espresso' },
    { value: 'filter', label: 'Filter' },
    { value: 'pourover', label: 'Pour Over' },
    { value: 'tea', label: 'Tea' },
    { value: 'tea_portafilter', label: 'Tea Portafilter' },
    { value: 'calibrate', label: 'Calibration' },
    { value: 'cleaning', label: 'Cleaning' },
    { value: 'manual', label: 'Manual' },
];

// Coerce legacy step shape onto the current Rea spec: prior versions persisted
// exit.type of 'weight'/'time'/'off' (not in spec) and stored both flow and
// pressure on every step. Applied when loading any saved profile (fresh edit or
// a restored older version) so the UI never reads undefined EXIT_UNIT_MAP entries.
export function normalizeLegacySteps(profile) {
    if (Array.isArray(profile?.steps)) {
        for (const step of profile.steps) {
            if (step.pump === 'flow') delete step.pressure;
            else if (step.pump === 'pressure') delete step.flow;
            if (step.limiter && step.limiter.value === 0) step.limiter = null;
            if (step.exit && step.exit.type !== 'pressure' && step.exit.type !== 'flow') {
                step.exit = null;
            }
        }
    }
    return profile;
}

// Presentation fields don't feed the execution hash — REA treats a change to
// only these as a metadata update (same id). Everything else is execution.
export const PRESENTATION_FIELDS = ['title', 'author', 'notes'];
export function executionChanged(orig, edited) {
    const strip = p => {
        const c = { ...p };
        PRESENTATION_FIELDS.forEach(k => delete c[k]);
        return JSON.stringify(c);
    };
    return strip(orig) !== strip(edited);
}

// ─── Save routing (pure) ────────────────────────────────────────────────────
// SAVE (asNew=false) and SAVE AS NEW (asNew=true) are the explicit choice —
// routing no longer infers "fork vs overwrite" from titleChanged, since that
// left the one case the buttons exist for (title changed) with no way to
// choose between them.
//
// 'put'     — updateProfile(src.id, …): same id, in place. Only reachable
//             with a source, no execution change, not a default, not asNew —
//             a presentation-only change (rename included) is always safe to
//             PUT because PUT never hashes/dedups by content.
// 'post'    — uploadProfileWithParent(…): mints a record via POST. Covers
//             three different call sites in saveEditedProfile (forced default fork,
//             an explicit Save As New, and a plain overwrite's hide+replace
//             dance) — which one is decided there from the same inputs.
// 'blocked' — neither is possible: a default with no execution change (PUT is
//             rejected server-side, and POST would dedup by content hash back
//             to the same default, silently dropping the rename), or an
//             explicit Save As New with no execution change (POST would
//             dedup back to the *source* record for the same reason — title
//             isn't part of a record's content hash).
export function resolveSaveTarget({ hasSource, isDefault, execChanged, titleChanged, asNew }) {
    if (!hasSource) return 'post';
    if (!execChanged) return (isDefault || asNew) ? 'blocked' : 'put';
    // execChanged is true from here: every branch mints a record via POST —
    // a forced default fork, an explicit Save As New, or a plain SAVE's
    // hide+replace overwrite. Which of the three is decided in saveEditedProfile
    // from the same isDefault/asNew inputs; titleChanged plays no part here.
    return 'post';
}

// Which title actually gets saved, and whether it needs an auto-suffix to
// avoid colliding with another profile.
//
// `existingTitles` is every OTHER profile's title — the caller has already
// excluded the source by id, because for a PUT/overwrite that's exactly
// right (the source is the record being kept, not a collision candidate).
// A real fork is different: it mints a second record, so if the title was
// left unchanged that second record collides with its own still-visible
// parent — this adds sourceTitle back in for exactly that case.
//
//  - PUT (in place), or SAVE's hide+replace overwrite: the same profile kept
//    under whatever title it now has — no collision check at all, even if
//    that title happens to match something else.
//  - Everything else that mints a record (Save As New, or a brand-new/
//    uploaded profile) must not silently share a title with its own source,
//    which stays visible alongside it.
export function resolveFinalTitle({ title, existingTitles, sourceId, sourceTitle, asNew, target }) {
    const trimmed = title.trim();
    // The no-source case (a brand-new profile, or an uploaded file) is never
    // "in place" — sourceId gates it explicitly so it still collision-checks
    // against existingTitles, same as before this function existed.
    const isInPlace = !!sourceId && (target === 'put' || (target === 'post' && !asNew));
    if (isInPlace) return trimmed;

    const collisionTitles = (sourceId && sourceTitle) ? new Set([...existingTitles, sourceTitle]) : existingTitles;
    if (!collisionTitles.has(trimmed)) return trimmed;
    const suffixed = /^(.*\S)\s\((\d+)\)$/.exec(trimmed);
    const base = suffixed ? suffixed[1] : trimmed;
    let n = suffixed ? parseInt(suffixed[2], 10) + 1 : 2;
    while (collisionTitles.has(`${base} (${n})`)) n++;
    return `${base} (${n})`;
}
