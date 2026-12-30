import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildShotReview, chartFocus, coachRequest, createCoachSession, isCoachAnswer, parseStepNotes, stepNotesFormat,
} from '../src/modules/shot-coach.js';

function sample(ms, frame, flow, pressure, targetFlow, targetPressure, state = 'pouring') {
    return {
        machine: {
            timestamp: new Date(ms).toISOString(), profileFrame: frame,
            state: { substate: state }, pressure, flow, targetPressure, targetFlow,
        },
    };
}

function record() {
    return {
        id: 'private-id',
        annotations: { actualDoseWeight: 18, notes: 'private-note' },
        workflow: {
            profile: {
                title: 'private-title',
                steps: [
                    { name: 'Preinfusion', pump: 'flow', limiter: { value: 0 },
                        exit: { type: 'pressure', condition: 'over', value: 3.8 } },
                    { name: 'Rise and Hold', pump: 'pressure', transition: 'smooth' },
                ],
            },
            context: { targetYield: 36 },
        },
        measurements: [
            sample(0, 0, 100, 8, 6, 9, 'preparingForShot'),
            sample(1000, 0, 6, 0, 6, 0, 'preinfusion'),
            sample(3000, 0, 6.3, 2, 6, 0, 'preinfusion'),
            sample(8000, 0, 5.5, 4.2, 6, 0),
            sample(8250, 1, 4, 3, 0, 3),
            sample(10325, 1, 3.1, 4.5, 0, 5.5),
            sample(27000, 1, 3, 5.6, 0, 6),
            { scale: { weight: 36.1 } },
            sample(28000, 1, 70, 19, 0, 0, 'idle'),
        ],
    };
}

test('peaks and comparisons follow the plotted timeline and the active channel', () => {
    const { shot, points } = buildShotReview(record());
    const [pre, hold] = shot.steps;
    assert.equal(shot.duration_s, 26);
    assert.equal(shot.yield_g, 36.1);
    assert.equal(shot.dose_g, 18);
    assert.equal(pre.limiter, null);
    assert.equal(pre.exit.value, 3.8);
    assert.equal(pre.tracking.target_end, 6);
    assert.equal(pre.tracking.above_s, 5);
    assert.equal(pre.pressure_peak.value, 4.2);
    assert.equal(hold.tracking.target_end, 6);
    assert.equal(hold.tracking.target_start, 3);
    assert.equal(hold.tracking.end_actual, 5.6);
    assert.equal(hold.tracking.below_s, 16.675);
    assert.deepEqual(chartFocus(pre, 'flow_peak'), { series: 'flow', t: 2, value: 6.3 });
    assert.deepEqual(chartFocus(hold, 'tracking'), { series: 'pressure', t: 9.325, value: 4.5 });
    assert.deepEqual(chartFocus(hold, 'step'), { start: 7.25, end: 26 });
    assert.equal(points.find(p => p.t === 9.325).target, 5.5);
    assert.equal(points.length, 6);
});

test('missing data, stale first frame and repeated frame numbers do not invent targets', () => {
    const shot = record();
    shot.annotations = null;
    shot.measurements = [
        sample(0, 1, 0, 0, 4, 0, 'preinfusion'),
        sample(250, 0, 6, 0, 6, 0),
        sample(500, 7, 3, 4, 0, 0),
        sample(750, 0, 5, 3, undefined, 0),
    ];
    const result = buildShotReview(shot).shot;
    assert.equal(result.dose_g, null);
    assert.equal(result.yield_g, null);
    assert.deepEqual(result.steps.map(s => s.id), [1, 2, 3]);
    assert.equal(result.steps[0].start_s, 0.25);
    assert.equal(result.steps[1].control, 'unknown');
    assert.equal(result.steps[1].tracking, null);
    assert.equal(result.steps[2].tracking, null);
    assert.equal(buildShotReview({ measurements: [{ scale: { weight: 8 } }] }), null);
    assert.equal(buildShotReview({ measurements: [sample(5, 1, 1, 1), sample(0, 1, 1, 1)] }), null);
});

test('review sends only step facts; follow-ups send a question and the private session pair', () => {
    const { shot } = buildShotReview(record());
    const session = createCoachSession();
    assert.match(session, /^[a-f0-9]{64}$/);
    assert.notEqual(createCoachSession(), session);
    const first = coachRequest(shot, session, 'new');
    assert.equal(first.conversation_id, 'new');
    assert.equal(first.shot.steps.length, 2);
    assert.doesNotMatch(JSON.stringify(first), /private-|measurements|points|timestamp/);
    const key = 'x'.repeat(43);
    assert.deepEqual(coachRequest(shot, session, key, 'Bitter?'), {
        query: 'Bitter?', mode: 'shot_coach', conversation_id: key, coach_session: session,
    });
    assert.throws(() => coachRequest(shot, session, 'new', 'Bitter?'));
});

test('a configured goal does not turn a missing telemetry channel into a zero target', () => {
    const input = record();
    input.workflow.profile.steps[1].pressure = 6;
    for (const { machine } of input.measurements) {
        if (machine?.profileFrame === 1) machine.targetPressure = 0;
    }
    const result = buildShotReview(input);
    const step = result.shot.steps[1];
    assert.equal(step.programmed_target, 6);
    assert.equal(step.tracking, null);
    assert(result.points.filter(p => p.control === 'pressure').every(p => p.target === null));
});

test('a result without a usable review is not a coach answer, so the chat falls back', () => {
    const rejected = { mode: 'snippets', fallback_reason: 'invalid_shot_review', conversation_id: 'new' };
    assert.equal(isCoachAnswer(rejected, true), false);
    assert.equal(isCoachAnswer(null, true), false);
    assert.equal(isCoachAnswer({ answer_text: 'x', shot_review: { findings: [] } }, true), false);
    assert.equal(isCoachAnswer({ answer_text: 'x', shot_review: { findings: [{}] } }, true), true);
    assert.equal(isCoachAnswer({ answer_text: 'x' }, false), true);
    assert.equal(isCoachAnswer(rejected, false), false);
});

const namedSteps = [{ id: 1, name: 'Fill' }, { id: 2, name: '6 bar' }];

test('step bullets become step notes, with the next-shot advice on the last one', () => {
    const { review, rest } = parseStepNotes(
        '- **Step 1:** (Fill) Fast **fill** [1].\n\n**Step 2**: Never reached 6 bar: too coarse.\n* Next shot: Grind finer.', namedSteps);
    assert.deepEqual(review.findings, [
        { step_id: 1, focus: 'step', explanation: 'Fast fill [1].' },
        { step_id: 2, focus: 'step', explanation: 'Never reached 6 bar: too coarse.', suggestion: 'Grind finer.' },
    ]);
    assert.equal(review.priority_step_id, 2);
    assert.equal(rest, '');
});

test('anything outside the step format is kept as text, never dropped', () => {
    const essay = '## What the data shows\n\nStep 1 was fast.\n- **Next shot:** Grind finer.';
    assert.deepEqual(parseStepNotes(essay, namedSteps), { review: null, rest: essay });
    const mixed = parseStepNotes('- **Step 1:** Fast.\n- **Step 9:** Unknown.\nTaste decides.', namedSteps);
    assert.equal(mixed.review.priority_step_id, null);
    assert.equal(mixed.rest, '- **Step 9:** Unknown.\nTaste decides.');
});

test('the requested format can be read back by the parser', () => {
    const { review } = parseStepNotes(stepNotesFormat(namedSteps).replaceAll(':** \n', ':** x\n'), namedSteps);
    assert.deepEqual(review.findings.map(f => f.step_id), [1, 2]);
    assert.equal(review.findings[1].suggestion, 'the one change to make');
});
