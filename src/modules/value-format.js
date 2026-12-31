// Pure number helpers for the dose/drink tiles. DOM-free so node:test can import it.

// One -/+ step, rounded to hundredths so 16.4 - 1 is 15.4, not 15.399999999999999.
// An optional `min` keeps a large step from going below the tile's floor.
export function stepValue(value, step, direction, min = -Infinity) {
    return Math.max(min, Math.round((value + direction * step) * 100) / 100);
}

/** A grind setting as saved: numbers without trailing zeros, named positions such as "A-3" untouched. */
export function formatGrind(setting) {
    const text = String(setting ?? '').trim();
    const number = Number(text);
    return text && Number.isFinite(number) ? String(number) : text;
}

export const ARROW = '\u2192';

export function formatStartPeakEnd(values, precision) {
    if (!values || values.length === 0) return '-';
    const start = values[0].toFixed(precision);
    const end = values[values.length - 1].toFixed(precision);
    const peak = Math.max(...values).toFixed(precision);
    if (peak !== start && peak !== end) return `${start}${ARROW}${peak}${ARROW}${end}`;
    return start === end ? start : `${start}${ARROW}${end}`;
}

/** Sample ranges of the two phases. Preinfusion is empty (`piEnd` -1) when the shot starts pouring; `exStart` is -1 until it pours. */
export function phaseBounds(substates) {
    const exStart = substates.indexOf('pouring');
    return { piEnd: exStart === -1 ? substates.length - 1 : exStart - 1, exStart };
}

// Two decimals when they carry information (1:2.52), one otherwise (1:2.0, 1:2.5).
export function formatRatio(ratio) {
    const two = ratio.toFixed(2);
    return two.endsWith('0') ? ratio.toFixed(1) : two;
}
