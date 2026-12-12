/**
 * The value a settings number box should commit, or null when it holds
 * nothing usable. The bounds are the control's own `min`/`max` attributes,
 * which a `type="text"` box (what the touch numpad needs) does not enforce.
 */
export function clampSettingValue(raw, { min, max, integer = false } = {}) {
    const value = parseFloat(raw);
    if (!Number.isFinite(value)) return null;
    const lower = parseFloat(min);
    const upper = parseFloat(max);
    let next = value;
    if (Number.isFinite(lower)) next = Math.max(lower, next);
    if (Number.isFinite(upper)) next = Math.min(upper, next);
    return integer ? Math.round(next) : next;
}
