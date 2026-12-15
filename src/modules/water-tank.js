export const WATER_ALERT_LEVELS = [1, 5, 10, 15, 20, 25, 30];
const DEFAULT_WATER_ALERT_LEVEL = 15;

export function snapWaterAlertLevel(value) {
    if (isNaN(value)) return DEFAULT_WATER_ALERT_LEVEL;
    return WATER_ALERT_LEVELS.reduce((best, v) =>
        Math.abs(v - value) < Math.abs(best - value) ? v : best);
}

export function displayWaterAlertLevel(stored) {
    const level = parseInt(stored, 10);
    return Number.isFinite(level) ? level : DEFAULT_WATER_ALERT_LEVEL;
}

export function stepTankTemp(current, change, min, max) {
    const value = parseFloat(current);
    const next = (value || 0) + change;
    if (change < 0 && next < min) return 0;
    return Math.max(min, Math.min(max, next));
}
