import { isPourPhase } from './historical-gflow.js';

const positive = (v, max) => Number.isFinite(v) && v > 0 && v <= max ? v : null;
const reading = v => Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
const milliseconds = value => Math.round(value * 1000) / 1000;
const channel = value => ['flow', 'pressure'].includes(value) ? value : 'unknown';

function peak(points, key) {
    let best = null;
    for (const point of points) {
        const value = point[key];
        if (value !== null && (!best || value > best.value)) best = { value, at_s: point.t };
    }
    return best;
}

function tracking(points, control) {
    const valid = p => p[control] !== null && p.target !== null;
    const samples = points.filter(valid);
    if (!samples.length) return null;
    let above = 0;
    let below = 0;
    let largest = samples[0];
    const error = p => p[control] - p.target;
    for (const [index, point] of points.entries()) {
        if (!valid(point)) continue;
        if (Math.abs(error(point)) > Math.abs(error(largest))) largest = point;
        const next = points[index + 1];
        if (!next || !valid(next)) continue;
        if (error(point) > 0) above += next.t - point.t;
        if (error(point) < 0) below += next.t - point.t;
    }
    const last = samples[samples.length - 1];
    return {
        target_start: samples[0].target, target_end: last.target, end_actual: last[control],
        below_s: milliseconds(below), above_s: milliseconds(above),
        max_gap_at_s: largest.t, actual_at_gap: largest[control], target_at_gap: largest.target,
    };
}

function stepFacts({ profile, points, frame }, id) {
    const pressure_peak = peak(points, 'pressure');
    const flow_peak = peak(points, 'flow');
    if (!pressure_peak && !flow_peak) return null;
    const name = String(profile.name ?? '').replace(/[\x00-\x1f\x7f<>\[\]]/g, ' ').trim().slice(0, 80);
    const control = channel(profile.pump);
    const programmed_target = control === 'unknown' ? null : reading(profile[control]);
    const exit = profile.exit;
    const hasExit = exit && channel(exit.type) !== 'unknown' &&
        ['over', 'under'].includes(exit.condition) && reading(exit.value) !== null;
    const timed = control === 'unknown' ? null : tracking(points, control);
    return {
        id, name: name || (frame === null ? 'Step ' + id : 'Frame ' + frame),
        start_s: points[0].t, end_s: points[points.length - 1].t, control, programmed_target,
        transition: ['smooth', 'fast'].includes(profile.transition) ? profile.transition : 'unknown',
        pressure_peak, flow_peak, tracking: timed,
        limiter: positive(profile.limiter?.value, 100),
        exit: hasExit ? { type: exit.type, condition: exit.condition, value: exit.value } : null,
        time_limit_s: positive(profile.seconds, 3600),
        weight_limit_g: positive(profile.weight, 2000),
    };
}

export function buildShotReview(record) {
    const profiles = record?.workflow?.profile?.steps || [];
    const groups = [];
    let start;
    let previousTime = 0;
    let lastWeight = null;
    let pouring = false;
    for (const measurement of record?.measurements || []) {
        const m = measurement?.machine;
        if (m?.state?.substate) pouring = isPourPhase(m.state.substate);
        if (!pouring) continue;
        lastWeight = positive(measurement.scale?.weight, 2000) ?? lastWeight;
        if (!m || !isPourPhase(m.state?.substate)) continue;
        const stamp = Date.parse(m.timestamp);
        if (!Number.isFinite(stamp)) continue;
        start ??= stamp;
        const t = (stamp - start) / 1000;
        if (t < previousTime || t > 3600) return null;
        previousTime = t;
        const frame = Number.isInteger(m.profileFrame) && m.profileFrame >= 0 ? m.profileFrame : null;
        const profile = frame === null ? {} : profiles[frame] || {};
        const control = channel(profile.pump);
        const target = control === 'pressure' ? reading(m.targetPressure)
            : control === 'flow' ? reading(m.targetFlow) : null;
        let group = groups[groups.length - 1];
        if (!group || group.frame !== frame) {
            group = { profile, frame, points: [] };
            groups.push(group);
        }
        group.points.push({ t, pressure: reading(m.pressure), flow: reading(m.flow), control, target });
    }

    const [first, next] = groups;
    if (first?.frame > 0 && first.points.length === 1 && next?.frame === 0 && next.points[0].t <= 0.5) {
        groups.shift();
    }
    const steps = [];
    for (const group of groups) {
        const key = channel(group.profile.pump);
        if (group.profile[key] > 0 && !group.points.some(p => p.target > 0)) {
            group.points = group.points.map(point => ({ ...point, target: null }));
        }
        const step = stepFacts(group, steps.length + 1);
        if (step) steps.push(step);
    }
    if (!steps.length || steps.length > 64) return null;
    const context = record.workflow?.context;
    const shot = {
        dose_g: positive(record.annotations?.actualDoseWeight, 2000),
        target_dose_g: positive(context?.targetDoseWeight, 2000),
        yield_g: positive(record.annotations?.actualYield, 2000) ?? lastWeight,
        target_yield_g: positive(context?.targetYield, 2000),
        duration_s: previousTime, steps,
    };
    return { shot, points: groups.flatMap(group => group.points) };
}

export const COACH_STALL_MS = 120000;

export function isCoachAnswer(result, initial) {
    return Boolean(result?.answer_text && (!initial || result.shot_review?.findings?.length));
}

export function createCoachSession() {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function coachRequest(shot, session, conversationId, question) {
    const common = { mode: 'shot_coach', coach_session: session };
    if (question === undefined) {
        return { ...common, conversation_id: 'new', query: 'Review my espresso shot and suggest one next step.', shot };
    }
    if (!/^[\w-]{43}$/.test(conversationId)) throw new Error('Review required');
    return { ...common, conversation_id: conversationId, query: question };
}

export function stepNotesFormat(steps) {
    return `\n\nThe steps are: ${steps.map(s => `Step ${s.id} = "${s.name}"`).join(', ')}.\n` +
        `Reply with exactly ${steps.length + 1} bullet points and nothing else: no headings, introduction or closing text. ` +
        'Write one bullet per step, at most two short sentences each. ' +
        'Start each bullet with its label exactly as written here, in English, without the step name:\n' +
        steps.map(s => `- **Step ${s.id}:** `).join('\n') + '\n- **Next shot:** the one change to make';
}

const NOTE_LINE = /^\s*(?:[-*•]\s+)?\**(?:Step\s+(\d+)|Next shot)(?:\s*\([^)]*\))?\**\s*[:：]\**\s*(.+)$/i;

export function parseStepNotes(text, steps) {
    const notes = new Map();
    const rest = [];
    let suggestion = '';
    for (const line of text.split('\n')) {
        const [, id, body] = line.match(NOTE_LINE) || [];
        const step = id && steps.find(s => s.id === Number(id));
        if (!body || (id && !step)) {
            rest.push(line);
            continue;
        }
        const note = body.replaceAll('**', '').trim();
        if (!step) suggestion = [suggestion, note].filter(Boolean).join(' ');
        else notes.set(step.id, [notes.get(step.id), note.replace(`(${step.name})`, '').trim()].filter(Boolean).join(' '));
    }
    if (!notes.size) return { review: null, rest: text };
    const findings = steps.filter(s => notes.has(s.id))
        .map(s => ({ step_id: s.id, focus: 'step', explanation: notes.get(s.id) }));
    const last = findings[findings.length - 1];
    if (suggestion) last.suggestion = suggestion;
    return { review: { findings, priority_step_id: suggestion ? last.step_id : null }, rest: rest.join('\n').trim() };
}

export function chartFocus(step, key) {
    if (key === 'tracking' && step.tracking) {
        return { series: step.control, t: step.tracking.max_gap_at_s, value: step.tracking.actual_at_gap };
    }
    if (['flow_peak', 'pressure_peak'].includes(key) && step[key]) {
        return { series: key.split('_')[0], t: step[key].at_s, value: step[key].value };
    }
    return { start: step.start_s, end: step.end_s };
}
