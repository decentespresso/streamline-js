import { currentMachineState, setMachineState } from '../../modules/api.js';
import { getTranslation } from '../../modules/i18n.js';
import { isAwake, shouldWakeBeforeStart, WAKE_TIMEOUT_MS } from '../../modules/maintenance-progress.js';

const STEP_DONE = '#0ca581';
const STEP_ACTIVE = 'var(--button-primary-bg)';
const STEP_PENDING = 'var(--button-grey)';

export const PRIMARY_BTN = 'bg-[var(--button-primary-bg)] h-[62px] px-[32px] rounded-[67.5px] text-white text-[24px] font-bold';
export const SECONDARY_BTN = 'border-[var(--mimoja-blue-v2)] text-[var(--mimoja-blue-v2)] h-[62px] rounded-[67.5px] border px-[32px] text-[24px] font-bold';
export const CANCEL_BTN = 'settings-button text-[var(--text-primary)] h-[62px] px-[32px] rounded-[67.5px] text-[24px] font-bold uppercase';

/** Dots + connectors, mirroring calStepIndicator() in the legacy settings module. */
export function stepDots(milestone, labels, showLabels = false) {
    return labels.map((label, i) => {
        const isDone = i < milestone;
        const isActive = i === milestone;
        const background = isDone ? STEP_DONE : (isActive ? STEP_ACTIVE : STEP_PENDING);
        const color = (isDone || isActive) ? '#ffffff' : '#959595';
        const dot = `<div class="rounded-full flex items-center justify-center text-[24px] font-bold shrink-0" style="width:44px;height:44px;background:${background};color:${color}" title="${getTranslation(label)}">${isDone ? '&#10003;' : i + 1}</div>`;
        const barStyle = `width:40px;height:3px;background:${i < milestone ? STEP_DONE : STEP_PENDING}${showLabels ? ';align-self:flex-start;margin-top:20px' : ''}`;
        const bar = i < labels.length - 1 ? `<div class="shrink-0" style="${barStyle}"></div>` : '';
        if (!showLabels) return dot + bar;
        const labelTone = isActive ? 'text-[var(--text-primary)] font-semibold' : 'text-[var(--text-primary)] opacity-70';
        return `<div class="flex flex-col items-center gap-[8px]">${dot}<span class="text-[18px] whitespace-nowrap ${labelTone}">${getTranslation(label)}</span></div>${bar}`;
    }).join('');
}

/** A sleeping DE1 ignores a start request, so wake it and wait, up to a limit, for it to say it is awake. */
export async function wakeMachine(isStillMounted) {
    if (!shouldWakeBeforeStart(currentMachineState)) return;
    await setMachineState('idle');
    const deadline = Date.now() + WAKE_TIMEOUT_MS;
    while (isStillMounted() && Date.now() < deadline && !isAwake(currentMachineState)) {
        await new Promise(resolve => setTimeout(resolve, 250));
    }
}
