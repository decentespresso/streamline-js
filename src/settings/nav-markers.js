import { isSteamOff } from '../modules/steam-mode.js';
import { isTouchSoundEnabled } from '../modules/touch-sound.js';
import { SETTINGS_TREE } from './settings-tree.js';

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

const capitalize = (text) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

export function subcategorySummary(category, { rea, de1, workflow, toggles = {} } = {}, { formatTemp, translate = (text) => text, tempUnit = 'C' } = {}) {
    const temperature = (value) => (finite(value) ? formatTemp(value, 0) : null);
    const toggle = toggles[category];
    if (typeof toggle === 'boolean') return toggle ? capitalize(translate('on')) : translate('Off');
    switch (category) {
        case 'flowmultiplier': {
            const lookAhead = [rea?.weightFlowMultiplier, rea?.volumeFlowMultiplier];
            return lookAhead.every(finite) ? lookAhead.join(', ') : null;
        }
        case 'steam': {
            const target = workflow?.steamSettings?.targetTemperature;
            if (target === undefined) return null;
            return isSteamOff(target) ? translate('Off') : temperature(target);
        }
        case 'hotwater':
            return temperature(workflow?.hotWaterData?.targetTemperature);
        case 'flush':
            return temperature(de1?.flushTemp);
        case 'watertank':
            return temperature(de1?.tankTemp);
        case 'tempunit':
            return tempUnit === 'F' ? '°F' : '°c';
        default:
            return null;
    }
}

export const STAGED_INPUTS = Object.freeze({
    weightFlowMultiplierInput: { scope: 'rea', key: 'weightFlowMultiplier' },
    volumeFlowMultiplierInput: { scope: 'rea', key: 'volumeFlowMultiplier' },
    hotWaterFlowMultiplierInput: { scope: 'rea', key: 'hotWaterFlowMultiplier' },
    waterAlertInput: { scope: 'water', key: 'refillLevel', unit: 'mm' },
    flushTempInput: { scope: 'de1', key: 'flushTemp', temperature: true },
    flushFlowInput: { scope: 'de1', key: 'flushFlow', unit: 'ml/s' },
    tankTempInput: { scope: 'de1', key: 'tankTemp', temperature: true },
    calibFanInput: { scope: 'de1', key: 'fan', unit: '°c' },
    heaterIdleTempInput: { scope: 'de1Advanced', key: 'heaterIdleTemp', temperature: true },
    heaterPh1FlowInput: { scope: 'de1Advanced', key: 'heaterPh1Flow', unit: 'ml/s' },
    heaterPh2FlowInput: { scope: 'de1Advanced', key: 'heaterPh2Flow', unit: 'ml/s' },
    heaterPh2TimeoutInput: { scope: 'de1Advanced', key: 'heaterPh2Timeout', unit: 's' },
    steamTempInput: { scope: 'steamSettings', key: 'targetTemperature', temperature: true, zeroIsOff: true },
    steamFlowInput: { scope: 'steamSettings', key: 'flow', unit: 'ml/s' },
    steamMilkStopInput: { scope: 'steamSettings', key: 'stopAtTemperature', temperature: true, zeroIsOff: true },
    steamDurationInput: { scope: 'steamSettings', key: 'duration', unit: 's', zeroIsOff: true },
    hotWaterDurationInput: { scope: 'hotWaterData', key: 'duration', unit: 's' },
    hotWaterFlowInput: { scope: 'hotWaterData', key: 'flow', unit: 'ml/s' },
});

export function wasValueText(original, shownNow, { temperature = false, unit = '', zeroIsOff = false, formatTemp, toDisplay = (value) => value, translate = (text) => text } = {}) {
    if (!finite(original) || !finite(shownNow)) return null;
    const off = zeroIsOff && original === 0;
    const shownOriginal = temperature && !off ? toDisplay(original) : original;
    if (Math.abs(shownOriginal - shownNow) < 1e-9) return null;
    if (off) return `${translate('was')} ${translate('Off')}`;
    const shown = temperature ? formatTemp(original, 0) : `${original}${unit ? ` ${unit}` : ''}`;
    return `${translate('was')} ${shown}`;
}

export function paintWasValue(label, text) {
    let was = label?.querySelector('[data-was-value]');
    if (!label || !text) {
        was?.remove();
        return;
    }
    if (!was) {
        was = document.createElement('span');
        was.dataset.wasValue = '';
        was.className = 'text-[20px] font-normal leading-[1.2] opacity-60 text-[var(--text-primary)] whitespace-nowrap';
        label.appendChild(was);
    }
    if (was.textContent !== text) was.textContent = text;
}

export function localToggles(wakeLockEnabled) {
    let screensaverEnabled = true;
    try { screensaverEnabled = localStorage.getItem('screensaverEnabled') !== 'false'; } catch { screensaverEnabled = true; }
    return {
        sounds: isTouchSoundEnabled(),
        wakelock: wakeLockEnabled,
        screensaver: screensaverEnabled
    };
}

export const SUBNAV_MARKERS_HTML = '<span data-nav-summary class="pl-[12px] text-[20px] font-normal opacity-70 whitespace-nowrap tabular-nums"></span><span data-nav-staged hidden class="ml-[10px] w-[10px] h-[10px] shrink-0 rounded-full bg-current"></span>';

export function stagedMainCategories(isStaged, tree = SETTINGS_TREE) {
    return Object.keys(tree).filter(main => tree[main].subcategories.some(sub => isStaged(sub.settingsCategory)));
}

function applyMainNavMarkers(isStaged) {
    const staged = stagedMainCategories(isStaged);
    document.querySelectorAll('.settings-nav-btn').forEach(button => {
        button.toggleAttribute('data-staged', staged.includes(button.id.replace(/-btn$/, '')));
    });
}

export function applyNavMarkers(panel, { summaryFor = () => null, isStaged = () => false } = {}) {
    applyMainNavMarkers(isStaged);
    panel?.querySelectorAll('.settings-subnav-btn[data-category]').forEach(button => {
        const category = button.dataset.category;
        const summary = button.querySelector('[data-nav-summary]');
        if (summary) summary.textContent = summaryFor(category) ?? '';
        const staged = button.querySelector('[data-nav-staged]');
        if (staged) staged.hidden = !isStaged(category);
    });
}

export function paintHeaderButtons(dirty, { translate = (text) => text, fit = () => {} } = {}) {
    const save = document.getElementById('save-settings-btn');
    const cancel = document.getElementById('cancel-settings-btn');
    if (cancel) cancel.style.visibility = dirty ? '' : 'hidden';
    if (!save) return;
    const key = dirty ? 'Save changes' : 'Exit';
    const text = translate(key);
    if (save.dataset.i18nKey === key && save.textContent === text) return;
    save.dataset.i18nKey = key;
    save.textContent = text;
    save.style.fontSize = '';
    fit(save);
}
