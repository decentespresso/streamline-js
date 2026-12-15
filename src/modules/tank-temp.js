export function stepTankTemp(current, change, min, max) {
    const value = parseFloat(current);
    const next = (value || 0) + change;
    if (change < 0 && next < min) return 0;
    return Math.max(min, Math.min(max, next));
}
