import {
    currentMachineState,
    dimDisplay,
    ensureMachineSnapshotSocket,
    getLastMachineSnapshot,
    getMachineSnapshotAge,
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
    cooldownMinutesAtMost,
    cooldownMinutesLeft,
    advanceCooldownPercent,
    DESCALE_CYCLE_MINUTES,
    DESCALE_MAX_CYCLES,
    DESCALE_START_STEAM_MAX_C,
    DESCALE_STEAM_MAX_C,
    DESCALING_PROCEDURE,
    formatElapsed,
    initialProcedureState,
    isContactLost,
    resumeDescale,
    startedProcedureState,
    steamCoolEnoughToDescale,
} from '../../modules/maintenance-progress.js';
import { isMachineAsleep, setScreensaverSuppressed } from '../../modules/screensaver-policy.js';
import { isSteamOff } from '../../modules/steam-mode.js';
import { formatTemp } from '../../modules/units.js';
import * as ui from '../../modules/ui.js';
import { CANCEL_BTN, PRIMARY_BTN, SECONDARY_BTN, stepDots, wakeMachine } from './procedure-ui.js';

const ADD_SOLUTION = 'Add descaling solution';
const STEPS = ['Cool down', ADD_SOLUTION, 'Descale', 'Flush to rinse'];
const STEP_OF_PHASE = { cooling: 0, prepare: 1, starting: 2, running: 2, between: 2, rinse: 3 };
const TICK_MS = 1000;
const STOP_FEEDBACK_MS = 10000;
const PROGRESS_KEY = 'streamline.descale';
const GUIDE_URL = 'https://decentespresso.com/docs/de1_descaling_instructions';
const PHASES_WITH_GUIDE = new Set(['start', 'between', 'rinse']);
const PHASES_NEEDING_CONTACT = new Set(['cooling', 'starting', 'running']);

const KEEP_OPEN = 'Do not power off the machine. Keep this page open until it finishes.';
const LOST_CONTACT = 'Lost contact with the machine. Reconnecting...';
const CONFIRM_CANCEL = 'Stop cooling down? The steam heater will turn back on.';
const HAVE_READY = 'Have ready: 80 g of citric acid and 7–8 L of filtered water for the whole process.';
const NOT_YET = 'Do not add the solution yet. Wait until the machine has cooled down.';
const PREPARE_LIST = [
    'Remove the steam tip and empty the drip tray.',
    'Use distilled or soft water (TDS below 120 ppm). Hard water makes the acid less effective.',
    'Use citric acid only. Add 80 g to 1,540 mL of room-temperature to warm water (20–40°C), mix thoroughly, then pour it into the water tank.',
];
const REPEAT_CYCLE = 'You can repeat the descale cycle up to 3 times, until the solution in the water tank is used up. Empty the drip tray after each cycle.';
const RINSE_REMINDER = 'Do not skip rinsing: descaling solution remains in the water lines. Have 7–8 L of filtered water ready.';
const RINSE_LIST = [
    'Empty and clean the water tank, then fill it with fresh filtered water.',
    'Flush the group head until the app asks for a refill. Refill and repeat until the water no longer tastes or smells acidic.',
    'With the steam tip still off, set the steam time to 100 seconds and run steam 5 times. Repeat until there is no acidic taste, then reinstall the steam tip.',
];

const STATUS_DOT = {
    working: 'bg-[var(--mimoja-blue-v2)]',
    done: 'bg-[var(--status-green-color)]',
    attention: 'bg-amber-500',
    problem: 'bg-[var(--status-red-color)]',
};

const translated = key => `data-i18n-key="${key}">${key}`;
const live = name => `data-live="${name}">`;
const status = (tone, content) =>
    `<div role="${tone === 'problem' ? 'alert' : 'status'}" class="flex items-center gap-[16px] w-full"><span class="shrink-0 rounded-full ${STATUS_DOT[tone]}" style="width:18px;height:18px"></span><p class="text-[30px] leading-[1.3] font-semibold text-[var(--text-primary)]" ${content}</p></div>`;
const text = key =>
    `<p class="leading-[1.4] text-[24px] w-full text-[var(--text-primary)]" ${translated(key)}</p>`;
const list = keys =>
    `<ol class="list-decimal flex flex-col gap-[16px] pl-[36px] text-[24px] leading-[1.4] text-[var(--text-primary)]">${keys.map(key => `<li ${translated(key)}</li>`).join('')}</ol>`;
const checklist = keys =>
    `<div class="flex flex-col gap-[24px] w-full">${keys.map((key, index) => `<label class="flex items-start gap-[20px] cursor-pointer text-[24px] leading-[1.4] text-[var(--text-primary)]"><input type="checkbox" data-rinsed="${index}" class="shrink-0" style="width:32px;height:32px;accent-color:var(--status-green-color)"><span ${translated(key)}</span></label>`).join('')}</div>`;
const button = (action, label, { style = PRIMARY_BTN, disabled = false } = {}) =>
    `<button type="button" data-action="${action}" class="${style}${disabled ? ' opacity-50' : ''}" ${disabled ? 'disabled' : ''} ${translated(label)}</button>`;
const buttons = (...items) => `<div class="flex justify-end gap-[20px] w-full">${items.join('')}</div>`;
const reading = (name, label) =>
    `<div class="flex flex-col items-center gap-[8px]"><span class="text-[36px] font-semibold text-[var(--text-primary)] whitespace-nowrap" style="font-variant-numeric:tabular-nums" ${live(name)}</span><span class="text-[20px] text-[var(--text-primary)] opacity-70" ${translated(label)}</span></div>`;
const readings = (...items) => `<div class="flex justify-around w-full">${items.join('')}</div>`;
const progress = (...names) => `
    <div class="flex flex-col gap-[12px] w-full">
        <div role="progressbar" aria-valuemin="0" aria-valuemax="100" class="w-full rounded-full overflow-hidden bg-[var(--button-grey)]" style="height:12px"><div data-bar class="h-full rounded-full bg-[var(--button-primary-bg)]" style="width:0"></div></div>
        <div class="flex justify-between text-[24px] text-[var(--text-primary)]" style="font-variant-numeric:tabular-nums">${names.map(name => `<span ${live(name)}</span>`).join('')}</div>
    </div>`;
const cancelDialog = () => `
    <dialog data-confirm-cancel class="modal">
        <div class="modal-box bg-[var(--box-color)] max-w-2xl">
            <p class="text-[24px] leading-[1.4] text-[var(--text-primary)] mb-4" ${translated(CONFIRM_CANCEL)}</p>
            <div class="modal-action">
                ${button('keep', 'No', { style: SECONDARY_BTN })}
                ${button('cancel', 'Yes')}
            </div>
        </div>
    </dialog>`;

function outcomeStatus(outcome) {
    switch (outcome) {
        case 'finished': return status('done', live('cycleFinished'));
        case 'stopped': return status('attention', translated('Cycle stopped. Rinse before making coffee.'));
        case 'interrupted': return status('problem', translated('Out of water. Cycle did not finish.'));
        default: return '';
    }
}

function panel({ phase, waterLow, cycles, outcome, lost, stopping, cool, solutionInside, allRinsed }) {
    const askCancel = button('askCancel', 'Cancel', { style: CANCEL_BTN });
    if (lost) return status('problem', translated(LOST_CONTACT)) + text(KEEP_OPEN);
    switch (phase) {
        case 'cooling':
            return status('working', live('left'))
                + progress('temperature', 'elapsed')
                + text(KEEP_OPEN)
                + (solutionInside ? '' : text(NOT_YET) + text(HAVE_READY))
                + buttons(askCancel)
                + cancelDialog();
        case 'prepare':
            return (waterLow ? status('problem', translated('Out of water')) : status('attention', translated(ADD_SOLUTION)))
                + list(PREPARE_LIST)
                + buttons(askCancel, button('descale', 'Descale now', { disabled: waterLow }))
                + cancelDialog();
        case 'starting':
        case 'running':
            return status('working', stopping ? translated('Stopping…') : live('stage'))
                + progress('cycleElapsed', 'cycleLength')
                + text(KEEP_OPEN)
                + buttons(button('stop', stopping ? 'Stopping…' : 'Stop', { style: SECONDARY_BTN, disabled: stopping }));
        case 'between': {
            const canRepeat = cycles < DESCALE_MAX_CYCLES;
            return outcomeStatus(outcome)
                + (canRepeat ? text(REPEAT_CYCLE) : '')
                + (waterLow && outcome !== 'interrupted' ? text('Out of water') : '')
                + buttons(
                    canRepeat ? button('descale', 'Descale now', { style: SECONDARY_BTN, disabled: waterLow }) : '',
                    button('rinse', 'Flush to rinse'),
                );
        }
        case 'rinse':
            return status('attention', translated(RINSE_REMINDER))
                + checklist(RINSE_LIST)
                + buttons(button('finish', 'Finished', { disabled: !allRinsed }));
        default:
            return text('Run a descaling cycle to remove mineral buildup')
                + readings(reading('temperature', 'Steam'), cool ? '' : reading('cooldownMax', 'Cool down'), reading('cycleLength', 'Descale'))
                + text(HAVE_READY)
                + (cool ? '' : text(NOT_YET))
                + buttons(button('begin', 'Start'));
    }
}

function view(state) {
    const step = STEP_OF_PHASE[state.phase];
    const dots = step === undefined ? '' : `<div class="flex items-center justify-center w-full" style="gap:10px">${stepDots(step, STEPS, true)}</div>`;
    const guide = PHASES_WITH_GUIDE.has(state.phase)
        ? `<a href="${GUIDE_URL}" class="font-semibold text-[var(--mimoja-blue-v2)] underline text-[24px]" ${translated('Descaling Instruction')}</a>`
        : '';
    return `
        <div data-descaling class="flex flex-col gap-[60px] items-start w-full">
            <h2 class="settings-page-title flex flex-col justify-center font-semibold text-[var(--text-primary)] text-[36px] text-center w-full" ${translated('Machine Descaling')}</h2>
            <div class="flex flex-col gap-[36px] w-full">
                ${dots}
                ${panel(state)}
                ${guide}
            </div>
        </div>`;
}

function readSavedProgress() {
    try {
        return JSON.parse(localStorage.getItem(PROGRESS_KEY));
    } catch {
        return null;
    }
}

function writeProgress(progressToKeep) {
    try {
        if (progressToKeep) localStorage.setItem(PROGRESS_KEY, JSON.stringify(progressToKeep));
        else localStorage.removeItem(PROGRESS_KEY);
    } catch {}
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

let restoreTimer = null;

function restoreSteamAfterCycle(switchedOff, onRestored) {
    clearInterval(restoreTimer);
    restoreTimer = setInterval(() => {
        if (currentMachineState === MachineState.DESCALING) return;
        clearInterval(restoreTimer);
        switchSteamBackOn(switchedOff);
        onRestored();
        const saved = readSavedProgress();
        if (saved) writeProgress({ ...saved, steamOff: false });
    }, TICK_MS);
}

export function mountDescaling(container) {
    let active = true;
    const mountedAt = Date.now();
    const resumed = resumeDescale(readSavedProgress(), mountedAt);
    if (resumed?.steamOff) clearInterval(restoreTimer);
    let phase = resumed?.phase ?? 'start';
    let cycles = resumed?.cycles ?? 0;
    let outcome = resumed?.outcome ?? null;
    let rinsed = new Set(resumed?.rinsed);
    let resumedSince = phase === 'cooling' ? null : resumed?.since ?? null;
    let solutionInside = resumed?.solutionInside ?? false;
    let steamOff = resumed?.steamOff ?? false;
    let procedureState = initialProcedureState();
    let samples = [];
    let minutesLeft = null;
    let since = phase === 'cooling' ? resumed.since : null;
    let cooled = resumed?.cooled ?? 0;
    let cooledAt = resumed?.cooledAt ?? null;
    let stoppingAt = null;
    let steamSwitchedOff = null;
    let screenKeptOn = false;
    let token = 0;
    let painted = '';

    const steamTemperature = () => getLastMachineSnapshot()?.steamTemperature ?? null;
    const longestCooldown = () => cooldownMinutesAtMost(samples[samples.length - 1]?.temperature ?? steamTemperature());
    const isWaterLow = () => currentMachineState === MachineState.NEEDS_WATER;
    const toastError = (key, detail = '') => ui.showToast(getTranslation(key) + detail, 5000, 'error');

    const contactLost = () => isContactLost(currentMachineState, getMachineSnapshotAge());
    const showsContactLost = () => isContactLost(currentMachineState, getMachineSnapshotAge() ?? Date.now() - mountedAt);

    const save = () => writeProgress(phase === 'start' ? null : { phase, solutionInside, steamOff, cycles, outcome, rinsed: [...rinsed], since, cooled, cooledAt });

    const progressPercent = () => {
        if (phase === 'running') return Math.min(95, (Date.now() - since) / (DESCALE_CYCLE_MINUTES * 600));
        return phase === 'cooling' ? cooled : 0;
    };

    const liveValues = () => {
        const temperature = steamTemperature();
        const unit = getTranslation('min');
        const elapsed = since === null ? '--' : formatElapsed(Date.now() - since);
        const cooldownMax = temperature === null ? `-- ${unit}` : `\u2264 ${longestCooldown()} ${unit}`;
        const cycleLength = `~${DESCALE_CYCLE_MINUTES} ${unit}`;
        return {
            cooldownMax,
            cycleLength,
            cycleElapsed: elapsed,
            cycleFinished: `${getTranslation('Finished')} (${cycles} / ${DESCALE_MAX_CYCLES})`,
            temperature: `${temperature === null ? '--' : formatTemp(temperature, 0)} \u2192 ${formatTemp(DESCALE_STEAM_MAX_C, 0)}`,
            elapsed,
            left: `${minutesLeft === null ? cooldownMax : `~${minutesLeft} ${unit}`} ${getTranslation('remaining')}`,
            stage: getTranslation(DESCALING_PROCEDURE.milestones[Math.max(procedureState.milestone, 0)]),
        };
    };

    const render = () => {
        if (!active) return;
        const html = view({
            phase,
            cycles,
            outcome,
            waterLow: isWaterLow(),
            lost: PHASES_NEEDING_CONTACT.has(phase) && showsContactLost(),
            stopping: stoppingAt !== null,
            solutionInside,
            allRinsed: RINSE_LIST.every((_, index) => rinsed.has(index)),
            cool: steamTemperature() !== null && steamCoolEnoughToDescale(steamTemperature()),
        });
        if (html !== painted || !container.querySelector('[data-descaling]')) {
            painted = html;
            container.innerHTML = html;
            translatePage();
        }
        const values = liveValues();
        container.querySelectorAll('[data-live]').forEach(element => {
            const value = values[element.dataset.live];
            if (element.textContent !== value) element.textContent = value;
        });
        container.querySelectorAll('[data-rinsed]').forEach(input => {
            input.checked = rinsed.has(Number(input.dataset.rinsed));
        });
        const bar = container.querySelector('[data-bar]');
        if (bar) {
            const percent = progressPercent();
            bar.style.width = `${percent.toFixed(1)}%`;
            bar.parentElement.setAttribute('aria-valuenow', Math.round(percent));
        }
    };

    const enter = next => {
        phase = next;
        if (next === 'cooling') {
            samples = [];
            minutesLeft = null;
            cooled = 0;
            cooledAt = Date.now();
        }
        if (next === 'cooling') since = Date.now();
        if (next === 'running') since = resumedSince ?? Date.now();
        if (next === 'starting') since = null;
        resumedSince = null;
        save();
        render();
    };

    const readyToDescale = () => enter(solutionInside ? 'between' : 'prepare');

    const abandonStart = () => {
        procedureState = initialProcedureState();
        stoppingAt = null;
        readyToDescale();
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
        if (currentMachineState === MachineState.DESCALING) {
            restoreSteamAfterCycle(switchedOff, () => { steamOff = false; });
            return;
        }
        steamOff = false;
        switchSteamBackOn(switchedOff);
    };

    const coolDown = async () => {
        const current = ++token;
        keepScreenOn();
        enter('cooling');
        try {
            const earlier = steamSwitchedOff;
            steamSwitchedOff = queueHeater(async () => await switchSteamOff() || (earlier ? await earlier : false));
            const switchedOff = await steamSwitchedOff;
            if (current !== token) return;
            steamOff = switchedOff;
            save();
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

    const resumeSteam = () => {
        const current = token;
        const stillOff = queueHeater(async () => {
            const workflow = await getWorkflow().catch(() => null);
            return !workflow || isSteamOff(workflow.steamSettings?.targetTemperature);
        });
        if (steamOff) steamSwitchedOff = stillOff;
        if (phase !== 'cooling') return;
        keepScreenOn();
        stillOff.then(off => {
            if (!off && current === token && phase === 'cooling') cancel();
        });
    };

    const descale = async () => {
        if (!steamCoolEnoughToDescale(steamTemperature(), DESCALE_START_STEAM_MAX_C)) {
            coolDown();
            return;
        }
        const current = ++token;
        procedureState = initialProcedureState();
        stoppingAt = null;
        enter('starting');
        try {
            await wakeMachine(() => active);
            if (current !== token) return;
            procedureState = startedProcedureState();
            await setMachineState(DESCALING_PROCEDURE.state);
        } catch (error) {
            if (current !== token) return;
            logger.error('Starting the descale failed:', error);
            abandonStart();
            toastError('Failed', `: ${error.message}`);
        }
    };

    const stop = async () => {
        token += 1;
        stoppingAt = Date.now();
        render();
        try {
            await setMachineState('idle');
            if (phase === 'starting') {
                abandonStart();
            }
        } catch (error) {
            stoppingAt = null;
            render();
            logger.error('Stopping the descale failed:', error);
            toastError('Failed', `: ${error.message}`);
        }
    };

    const fillBar = () => {
        const now = Date.now();
        const before = Math.floor(cooled);
        cooled = advanceCooldownPercent(cooled, now - (cooledAt ?? now), minutesLeft ?? longestCooldown());
        cooledAt = now;
        if (Math.floor(cooled) !== before) save();
    };

    const tick = () => {
        const snapshot = getLastMachineSnapshot();
        const previous = procedureState.phase;
        procedureState = advanceProcedureState(procedureState, {
            state: contactLost() ? null : currentMachineState,
            substate: snapshot?.state?.substate ?? null,
            tickMs: TICK_MS,
        }, DESCALING_PROCEDURE);

        if (procedureState.phase === 'running' && phase !== 'running') {
            token += 1;
            solutionInside = true;
            outcome = null;
            rinsed = new Set();
            releaseScreen();
            enter('running');
        } else if (previous === 'running' && procedureState.phase === 'done') {
            outcome = stoppingAt === null ? 'finished' : 'stopped';
            if (outcome === 'finished') cycles += 1;
            stoppingAt = null;
            enter('between');
        } else if (previous === 'running' && procedureState.phase === 'interrupted') {
            outcome = 'interrupted';
            stoppingAt = null;
            enter('between');
        } else if (previous === 'waiting' && procedureState.phase === 'timeout') {
            abandonStart();
            toastError('The machine did not start. Check that it is awake and its front switch is on.');
        } else if (phase === 'starting' && isWaterLow()) {
            token += 1;
            abandonStart();
        } else if (phase === 'cooling' && snapshot && !contactLost()) {
            samples = addCooldownSample(samples, steamTemperature(), Date.now());
            minutesLeft = cooldownMinutesLeft(samples, Date.now(), minutesLeft);
            fillBar();
            if (steamCoolEnoughToDescale(steamTemperature())) {
                readyToDescale();
            }
        }
        if (stoppingAt !== null && Date.now() - stoppingAt > STOP_FEEDBACK_MS) stoppingAt = null;
        render();
    };

    const actions = {
        begin: coolDown,
        askCancel: () => (steamOff ? container.querySelector('[data-confirm-cancel]')?.showModal() : cancel()),
        keep: () => container.querySelector('[data-confirm-cancel]')?.close(),
        cancel,
        descale,
        stop,
        rinse: () => { restoreSteam(); releaseScreen(); enter('rinse'); },
        finish: () => { cycles = 0; outcome = null; rinsed = new Set(); solutionInside = false; enter('start'); },
    };
    const onClick = event => actions[event.target.closest('[data-action]')?.dataset.action]?.();
    const onChange = event => {
        const index = event.target.dataset.rinsed;
        if (index === undefined) return;
        if (event.target.checked) rinsed.add(Number(index));
        else rinsed.delete(Number(index));
        save();
        render();
    };

    ensureMachineSnapshotSocket();
    container.addEventListener('click', onClick);
    container.addEventListener('change', onChange);
    const timer = setInterval(tick, TICK_MS);
    if (resumed) resumeSteam();
    render();

    return () => {
        active = false;
        token += 1;
        clearInterval(timer);
        container.removeEventListener('click', onClick);
        container.removeEventListener('change', onChange);
        restoreSteam();
        if (!solutionInside) phase = 'start';
        save();
        releaseScreen();
    };
}
