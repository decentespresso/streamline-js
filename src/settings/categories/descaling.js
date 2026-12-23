import {
    currentMachineState,
    dimDisplay,
    ensureMachineSnapshotSocket,
    getLastMachineSnapshot,
    getWorkflow,
    MachineState,
    setMachineState,
    setSteamHeaterEnabled,
} from '../../modules/api.js';
import { getTranslation, translatePage } from '../../modules/i18n.js';
import { logger } from '../../modules/logger.js';
import {
    addCooldownSample,
    advanceProcedureState,
    COOLDOWN_MAX_MINUTES,
    cooldownMinutesLeft,
    DESCALE_STEAM_MAX_C,
    DESCALING_PROCEDURE,
    formatElapsed,
    initialProcedureState,
    startedProcedureState,
    steamCoolEnoughToDescale,
} from '../../modules/maintenance-progress.js';
import { isMachineAsleep, setScreensaverSuppressed } from '../../modules/screensaver-policy.js';
import { isSteamOff } from '../../modules/steam-mode.js';
import { formatTemp } from '../../modules/units.js';
import * as ui from '../../modules/ui.js';
import { PRIMARY_BTN, SECONDARY_BTN, stepDots, wakeMachine } from './procedure-ui.js';

const STEPS = ['Cool down', 'Prepare to descale', 'Descale', 'Flush to rinse'];
const STEP_OF_PHASE = { cooling: 0, prepare: 1, starting: 2, running: 2, between: 2, rinse: 3 };
const MAX_CYCLES = 3;
const TICK_MS = 1000;
const GUIDE_URL = 'https://decentespresso.com/docs/de1_descaling_instructions';

const CYCLE_MINUTES = 6;

const KEEP_OPEN = 'Do not power off the machine and leave this page until it finishes.';
const PREPARE_LIST = [
    'Use citric acid only. Add 80 g to 1,540 mL of room-temperature to warm water (20–40°C), mix thoroughly, then pour it into the water tank.',
    'Remove the steam tip and empty the drip tray.',
];
const REPEAT_CYCLE = 'You can repeat the descale cycle up to 3 times, until the solution in the water tank is used up. Empty the drip tray after each cycle.';
const RINSE_LIST = [
    'Do not skip rinsing: descaling solution remains in the water lines. Have 7–8 L of filtered water ready.',
    'Empty and clean the water tank, then fill it with fresh filtered water.',
    'Flush the group head until the app asks for a refill. Refill and repeat until the water no longer tastes or smells acidic.',
    'With the steam tip still off, set the steam time to 100 seconds and run steam 5 times. Repeat until there is no acidic taste, then reinstall the steam tip.',
];

const text = (key, tone = 'text-[var(--text-primary)]') =>
    `<p class="leading-[1.4] text-[24px] w-full ${tone}" data-i18n-key="${key}">${key}</p>`;
const list = keys =>
    `<ol class="list-decimal flex flex-col gap-[16px] pl-[36px] text-[24px] leading-[1.4] text-[var(--text-primary)]">${keys.map(key => `<li data-i18n-key="${key}">${key}</li>`).join('')}</ol>`;
const button = (action, label, { style = PRIMARY_BTN, disabled = false } = {}) =>
    `<button type="button" data-action="${action}" class="${style}${disabled ? ' opacity-50' : ''}" ${disabled ? 'disabled' : ''} data-i18n-key="${label}">${label}</button>`;
const buttons = (...items) => `<div class="flex justify-end gap-[20px] w-full">${items.join('')}</div>`;
const reading = (name, label) =>
    `<div class="flex flex-col items-center gap-[8px]"><span class="text-[36px] font-semibold text-[var(--text-primary)] whitespace-nowrap" style="font-variant-numeric:tabular-nums" data-live="${name}"></span><span class="text-[20px] text-[#959595]" data-i18n-key="${label}">${label}</span></div>`;
const readings = (...items) => `<div class="flex justify-around w-full">${items.join('')}</div>`;

function panel({ phase, waterLow, cycles }) {
    const waterNotice = waterLow ? `<div role="alert">${text('Out of water', 'text-red-500 font-semibold')}</div>` : '';
    const cancel = button('cancel', 'Cancel', { style: SECONDARY_BTN });
    switch (phase) {
        case 'cooling':
            return readings(reading('temperature', 'Steam'), reading('elapsed', 'Elapsed:'), reading('left', 'remaining'))
                + text(KEEP_OPEN)
                + buttons(cancel);
        case 'prepare':
            return list(PREPARE_LIST) + waterNotice
                + buttons(cancel, button('descale', 'Descale now', { disabled: waterLow }));
        case 'starting':
        case 'running':
            return readings(reading('stage', 'Descale'), reading('cycleElapsed', 'Elapsed:'))
                + text(KEEP_OPEN)
                + buttons(button('stop', 'Stop'));
        case 'between':
            return readings(reading('cycles', 'Descale'))
                + text(REPEAT_CYCLE)
                + waterNotice
                + buttons(
                    cycles < MAX_CYCLES ? button('descale', 'Descale now', { style: SECONDARY_BTN, disabled: waterLow }) : '',
                    button('rinse', 'Flush to rinse'),
                );
        case 'rinse':
            return list(RINSE_LIST)
                + buttons(button('finish', 'Finished'));
        default:
            return text('Run a descaling cycle to remove mineral buildup')
                + readings(reading('cooldownMax', 'Cool down'), reading('cycleLength', 'Descale'))
                + buttons(button('begin', 'Start'));
    }
}

function view(state) {
    const step = STEP_OF_PHASE[state.phase];
    const dots = step === undefined ? '' : `<div class="flex items-center justify-center w-full" style="gap:10px">${stepDots(step, STEPS, true)}</div>`;
    return `
        <div data-descaling class="flex flex-col gap-[60px] items-start w-full">
            <h2 class="settings-page-title flex flex-col justify-center font-semibold text-[var(--text-primary)] text-[36px] text-center w-full" data-i18n-key="Machine Descaling">Machine Descaling</h2>
            <div class="flex flex-col gap-[36px] w-full">
                ${dots}
                ${panel(state)}
                <a href="${GUIDE_URL}" class="font-semibold text-[var(--mimoja-blue-v2)] underline text-[24px]" data-i18n-key="Descaling Instruction">Descaling Instruction</a>
            </div>
        </div>`;
}

let heaterQueue = Promise.resolve();

function queueHeater(operation) {
    const result = heaterQueue.then(operation);
    heaterQueue = result.catch(() => {});
    return result;
}

async function switchSteamOff() {
    const workflow = await getWorkflow().catch(() => null);
    if (workflow && isSteamOff(workflow.steamSettings?.targetTemperature)) return false;
    await setSteamHeaterEnabled(false);
    return true;
}

function switchSteamBackOn(switchedOff) {
    queueHeater(async () => {
        if (await switchedOff.catch(() => true)) await setSteamHeaterEnabled(true);
    }).catch(error => logger.error('Restoring the steam heater failed:', error));
}

function afterCycle(callback) {
    const timer = setInterval(() => {
        if (currentMachineState === MachineState.DESCALING) return;
        clearInterval(timer);
        callback();
    }, TICK_MS);
}

export function mountDescaling(container) {
    let active = true;
    let phase = 'start';
    let cycles = 0;
    let solutionInside = false;
    let procedureState = initialProcedureState();
    let samples = [];
    let minutesLeft = COOLDOWN_MAX_MINUTES;
    let since = null;
    let stopping = false;
    let steamSwitchedOff = null;
    let screenKeptOn = false;
    let token = 0;
    let painted = '';

    const steamTemperature = () => getLastMachineSnapshot()?.steamTemperature ?? null;
    const isWaterLow = () => currentMachineState === MachineState.NEEDS_WATER;
    const toastError = (key, detail = '') => ui.showToast(getTranslation(key) + detail, 5000, 'error');

    const liveValues = () => {
        const temperature = steamTemperature();
        const unit = getTranslation('min');
        const elapsed = since === null ? '--' : formatElapsed(Date.now() - since);
        const cooldownMax = `\u2264 ${COOLDOWN_MAX_MINUTES} ${unit}`;
        const cycleLength = `~${CYCLE_MINUTES} ${unit}`;
        return {
            cooldownMax,
            cycleLength,
            cycleElapsed: `${elapsed} / ${cycleLength}`,
            cycles: `${cycles} / ${MAX_CYCLES}`,
            temperature: `${temperature === null ? '--' : formatTemp(temperature, 0)} \u2192 ${formatTemp(DESCALE_STEAM_MAX_C, 0)}`,
            elapsed,
            left: minutesLeft === COOLDOWN_MAX_MINUTES ? cooldownMax : `~${minutesLeft} ${unit}`,
            stage: getTranslation(procedureState.stale
                ? 'Lost contact with the machine. Reconnecting...'
                : DESCALING_PROCEDURE.milestones[Math.max(procedureState.milestone, 0)]),
        };
    };

    const render = () => {
        if (!active) return;
        const html = view({ phase, cycles, waterLow: isWaterLow() });
        if (html !== painted || !container.querySelector('[data-descaling]')) {
            painted = html;
            container.innerHTML = html;
            translatePage();
        }
        const values = liveValues();
        container.querySelectorAll('[data-live]').forEach(element => {
            element.textContent = values[element.dataset.live];
        });
    };

    const enter = next => {
        phase = next;
        if (next === 'cooling') {
            samples = [];
            minutesLeft = COOLDOWN_MAX_MINUTES;
        }
        if (next === 'cooling' || next === 'running') since = Date.now();
        if (next === 'starting') since = null;
        render();
    };

    const backToPrepare = () => {
        procedureState = initialProcedureState();
        stopping = false;
        enter('prepare');
    };

    const keepScreenOn = () => {
        screenKeptOn = true;
        setScreensaverSuppressed(true);
    };

    const releaseScreen = () => {
        if (!screenKeptOn) return;
        screenKeptOn = false;
        setScreensaverSuppressed(false);
        if (isMachineAsleep(currentMachineState)) dimDisplay();
    };

    const restoreSteam = () => {
        if (!steamSwitchedOff) return;
        const switchedOff = steamSwitchedOff;
        steamSwitchedOff = null;
        if (currentMachineState === MachineState.DESCALING) afterCycle(() => switchSteamBackOn(switchedOff));
        else switchSteamBackOn(switchedOff);
    };

    const coolDown = async () => {
        const current = ++token;
        keepScreenOn();
        enter('cooling');
        try {
            const earlier = steamSwitchedOff;
            steamSwitchedOff = queueHeater(async () => await switchSteamOff() || (earlier ? await earlier : false));
            await steamSwitchedOff;
        } catch (error) {
            if (current !== token) return;
            logger.error('Turning the steam heater off failed:', error);
            cancel();
            toastError('Failed', `: ${error.message}`);
        }
    };

    const cancel = () => {
        token += 1;
        restoreSteam();
        releaseScreen();
        enter(solutionInside ? 'between' : 'start');
    };

    const descale = async () => {
        if (!steamCoolEnoughToDescale(steamTemperature())) {
            coolDown();
            return;
        }
        const current = ++token;
        procedureState = initialProcedureState();
        stopping = false;
        enter('starting');
        try {
            await wakeMachine(() => active);
            if (current !== token) return;
            procedureState = startedProcedureState();
            await setMachineState(DESCALING_PROCEDURE.state);
        } catch (error) {
            if (current !== token) return;
            logger.error('Starting the descale failed:', error);
            backToPrepare();
            toastError('Failed', `: ${error.message}`);
        }
    };

    const stop = async () => {
        token += 1;
        stopping = true;
        try {
            await setMachineState('idle');
            if (phase === 'starting') {
                backToPrepare();
            }
        } catch (error) {
            stopping = false;
            logger.error('Stopping the descale failed:', error);
            toastError('Failed', `: ${error.message}`);
        }
    };

    const tick = () => {
        const snapshot = getLastMachineSnapshot();
        const previous = procedureState.phase;
        procedureState = advanceProcedureState(procedureState, {
            state: currentMachineState,
            substate: snapshot?.state?.substate ?? null,
            tickMs: TICK_MS,
        }, DESCALING_PROCEDURE);

        if (procedureState.phase === 'running' && phase !== 'running') {
            token += 1;
            solutionInside = true;
            releaseScreen();
            enter('running');
        } else if (previous === 'running' && procedureState.phase === 'done') {
            if (!stopping) cycles += 1;
            stopping = false;
            enter('between');
        } else if (previous === 'running' && procedureState.phase === 'interrupted') {
            stopping = false;
            enter('prepare');
        } else if (previous === 'waiting' && procedureState.phase === 'timeout') {
            enter('prepare');
            toastError('The machine did not start. Check that it is awake and connected.');
        } else if (phase === 'starting' && isWaterLow()) {
            token += 1;
            backToPrepare();
        } else if (phase === 'cooling' && snapshot) {
            samples = addCooldownSample(samples, steamTemperature(), Date.now());
            minutesLeft = cooldownMinutesLeft(samples, Date.now(), minutesLeft);
            if (steamCoolEnoughToDescale(steamTemperature())) {
                enter(solutionInside ? 'between' : 'prepare');
            }
        }
        render();
    };

    const actions = {
        begin: coolDown,
        cancel,
        descale,
        stop,
        rinse: () => { restoreSteam(); releaseScreen(); enter('rinse'); },
        finish: () => { cycles = 0; solutionInside = false; enter('start'); },
    };
    const onClick = event => actions[event.target.closest('[data-action]')?.dataset.action]?.();

    ensureMachineSnapshotSocket();
    container.addEventListener('click', onClick);
    const timer = setInterval(tick, TICK_MS);
    render();

    return () => {
        active = false;
        token += 1;
        clearInterval(timer);
        container.removeEventListener('click', onClick);
        restoreSteam();
        releaseScreen();
    };
}
