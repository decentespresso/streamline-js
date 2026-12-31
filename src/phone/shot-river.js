import { valueGrid } from '../modules/profile-field-limits.js';
import { roundTo } from '../modules/profile-edit-rules.js';

const FULL_SCALE = 12;
const QUICK_RAMP = 10;
const GRIP_AT = { fast: 50, smooth: 88 };

const number = (value) => parseFloat(value) || 0;

export const pumpOf = (step) => (step.pump === 'pressure' ? 'pressure' : 'flow');
export const otherPump = (pump) => (pump === 'pressure' ? 'flow' : 'pressure');
export const targetOf = (step) => number(step[pumpOf(step)]);

export function riverScale(steps) {
    return Math.max(FULL_SCALE, ...steps.map(targetOf), ...steps.map(step => number(step.limiter?.value)));
}

function streamPath(from, to, transition, scale) {
    const x0 = (from / scale) * 100;
    const x1 = (to / scale) * 100;
    const line = transition === 'smooth'
        ? `M${x0} 0L${x1} 100`
        : `M${x0} 0C${x0} ${QUICK_RAMP * 0.6} ${x1} ${QUICK_RAMP * 0.4} ${x1} ${QUICK_RAMP}L${x1} 100`;
    return { line, area: `${line}L0 100L0 0Z` };
}

function gripPosition(from, to, transition, scale) {
    const smooth = transition === 'smooth';
    const y = smooth ? GRIP_AT.smooth : GRIP_AT.fast;
    const value = smooth ? from + (to - from) * (y / 100) : to;
    return { x: (value / scale) * 100, y };
}

export function riverSegments(steps) {
    const scale = riverScale(steps);
    let from = 0;
    return steps.map(step => {
        const to = targetOf(step);
        const segment = {
            pump: pumpOf(step),
            seconds: Math.max(1, number(step.seconds)),
            limit: number(step.limiter?.value),
            ...streamPath(from, to, step.transition, scale),
            grip: gripPosition(from, to, step.transition, scale),
        };
        from = to;
        return segment;
    });
}

export function formatValue(lim, value) {
    const grid = valueGrid(lim, value);
    return lim.step === 0.1 ? roundTo(value, grid).toFixed(1) : String(roundTo(value, grid));
}

export function parseTypedNumber(text) {
    const value = parseFloat(String(text).trim().replace(',', '.'));
    return Number.isFinite(value) ? value : null;
}
