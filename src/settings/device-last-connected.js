const STORAGE_KEY = 'deviceLastConnected';
const REWRITE_AFTER_MS = 60000;

function readLastConnected(storage) {
    try {
        const seen = JSON.parse(storage.getItem(STORAGE_KEY) || '{}');
        return seen && typeof seen === 'object' ? seen : {};
    } catch {
        return {};
    }
}

export function recordConnectedDevices(devices, { storage = globalThis.localStorage, now = Date.now() } = {}) {
    const seen = readLastConnected(storage);
    let changed = false;
    for (const device of devices || []) {
        if (!device?.id || device.state !== 'connected' || device.available === false) continue;
        if (now - (seen[device.id] || 0) < REWRITE_AFTER_MS) continue;
        seen[device.id] = now;
        changed = true;
    }
    if (!changed) return;
    try { storage.setItem(STORAGE_KEY, JSON.stringify(seen)); } catch { return; }
}

function calendarDaysBetween(earlier, later) {
    const midnight = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    return Math.round((midnight(later) - midnight(earlier)) / 86400000);
}

function inLocale(format, locale) {
    try { return format(locale); } catch { return format(undefined); }
}

export function lastConnectedText(deviceId, { storage = globalThis.localStorage, now = Date.now(), translate = (text) => text, locale } = {}) {
    const at = readLastConnected(storage)[deviceId];
    if (!Number.isFinite(at)) return '';
    const when = new Date(at);
    const days = calendarDaysBetween(when, new Date(now));
    const time = inLocale(language => when.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' }), locale);
    if (days === 0) return `${translate('Last connected')} ${translate('today')} ${time}`;
    if (days === 1) return `${translate('Last connected')} ${translate('yesterday')} ${time}`;
    return `${translate('Last connected')} ${inLocale(language => when.toLocaleDateString(language), locale)}`;
}
