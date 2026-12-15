export const WATER_ALERT_LEVELS = [1, 5, 10, 15, 20, 25, 30];
const DEFAULT_WATER_ALERT_LEVEL = 15;

export function snapWaterAlertLevel(value) {
    if (isNaN(value)) return DEFAULT_WATER_ALERT_LEVEL;
    const clamped = Math.max(1, Math.min(30, value));
    return WATER_ALERT_LEVELS.reduce((best, v) =>
        Math.abs(v - clamped) < Math.abs(best - clamped) ? v : best);
}

export function displayWaterAlertLevel(stored) {
    const level = parseInt(stored, 10);
    return Number.isFinite(level) ? level : DEFAULT_WATER_ALERT_LEVEL;
}
