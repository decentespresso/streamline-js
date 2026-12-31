import {
    currentMachineState,
    ensureMachineSnapshotSocket,
    getLastMachineSnapshot,
    getMachineCapabilities,
    getMachineSnapshotAge,
    getPistonPurgeStatus,
    MachineState,
    setMachineState,
} from '../../modules/api.js';
import {
    AIR_PURGE_PROCEDURE,
    CLEANING_PROCEDURE,
    PISTON_PURGE_PROCEDURE,
    PISTON_PURGE_SETTLE_MS,
    PISTON_PURGE_UNAVAILABLE,
    advanceProcedureState,
    formatElapsed,
    hasNoResultAfterLostContact,
    initialProcedureState,
    isProcedureActive,
    isStoppedByFrontSwitch,
    observedFrame,
    pistonPurgeSupport,
    pistonPurgeVerdict,
    procedureIndicatorView,
    startedProcedureState,
} from '../../modules/maintenance-progress.js';
import { getTranslation, translatePage } from '../../modules/i18n.js';
import { logger } from '../../modules/logger.js';
import * as ui from '../../modules/ui.js';
import { mountDescaling } from './descaling.js';
import { FRONT_SWITCH_OFF, isFrontSwitchOff } from '../../modules/machine-status-policy.js';
import { PRIMARY_BTN, SECONDARY_BTN, stepDots, wakeMachine } from './procedure-ui.js';

const CAPTION_TONES = {
    info: 'text-[#959595]',
    progress: 'text-[#959595]',
    success: 'text-[#0ca581] font-bold',
    error: 'text-red-500 font-bold',
};

/**
 * Cleaning, transport mode and pump purge are the same page with different words: title, one
 * sentence, a Start button that becomes Stop, a confirmation, and the milestone
 * strip. Keeping them in one template is what stops the two drifting apart.
 */
function procedureView({ title, action, description, confirmation, extra = '', confirmExtra = '', confirmLabel = 'Start' }) {
    return `
        <div class="flex flex-col gap-[60px] items-start w-full">
            <h2 class="settings-page-title flex flex-col justify-center font-semibold text-[var(--text-primary)] text-[36px] text-center w-full" data-i18n-key="${title}">${title}</h2>
            <div class="flex flex-col gap-[30px] w-full">
                <div class="flex items-center justify-between w-full">
                    <p class="font-semibold text-[var(--mimoja-blue-v2)] text-[30px]" data-i18n-key="${title}">${title}</p>
                    <button type="button" data-action="${action}" data-procedure-start class="${PRIMARY_BTN}" data-i18n-key="Start">Start</button>
                </div>
                <p data-procedure-description class="font-normal leading-[1.4] text-[var(--text-primary)] text-[24px] w-full" data-i18n-key="${description}">${description}</p>
                ${extra}
                <div class="flex flex-col gap-[16px] w-full" role="status" aria-live="polite" data-procedure-progress hidden>
                    <div class="flex items-center justify-center w-full" style="gap:10px" data-procedure-dots></div>
                    <p class="text-center text-[24px] w-full" data-procedure-caption></p>
                </div>
            </div>
            <dialog data-procedure-confirm class="modal">
                <div class="modal-box bg-[var(--box-color)] max-w-2xl">
                    <h3 class="font-semibold text-[30px] text-[var(--action-label)] mb-2" data-i18n-key="${title}">${title}</h3>
                    ${confirmExtra}
                    <p class="text-[20px] text-[var(--text-primary)] opacity-80 mb-4" data-i18n-key="${confirmation}">${confirmation}</p>
                    <div class="modal-action">
                        <button type="button" data-action="cancel" class="${SECONDARY_BTN}" data-i18n-key="Cancel">Cancel</button>
                        <button type="button" data-action="confirm-procedure" class="${PRIMARY_BTN}" data-i18n-key="${confirmLabel}">${confirmLabel}</button>
                    </div>
                </div>
            </dialog>
        </div>`;
}

function cleaning() {
    return procedureView({
        title: 'Clean',
        action: 'clean',
        description: 'Run a cleaning cycle to backflush the group head',
        confirmation: '3) Put a blind basket in the portafilter.',
    });
}

const TRANSPORT_PHOTOS = { idle: 'src/ui/transport-prepare.webp', running: 'src/ui/transport-do.webp' };
const PULL_TANK = 'After you press Ok, pull the water tank forward as shown in this photograph.';
const transportPhoto = (src, attrs = '') =>
    `<img src="${src}" alt="" ${attrs} class="block w-[280px] h-auto rounded-[16px] bg-[#f6f1f0] shrink-0">`;

function airPurge() {
    return procedureView({
        title: 'Transport Mode',
        action: 'air-purge',
        description: 'Purges remaining water from inside the machine. Run before packing the machine to prevent leaks during transport.',
        confirmation: 'You can turn your machine off once it is out of water. It will then be ready for transport.',
        confirmLabel: 'Ok',
        extra: `<div class="flex justify-center w-full">${transportPhoto(TRANSPORT_PHOTOS.idle, 'data-procedure-photo')}</div>`,
        confirmExtra: `<div class="flex items-center gap-[24px] mb-4">
                ${transportPhoto(TRANSPORT_PHOTOS.idle)}
                <p class="text-[22px] font-semibold text-[var(--text-primary)]" data-i18n-key="${PULL_TANK}">${PULL_TANK}</p>
            </div>`,
    });
}

const PURGE_INSTRUCTIONS = 'Fill the water tank halfway. The purge takes 3–5 minutes. Water returns to the tank.';
const PURGE_REQUIRED = 'Your machine needs a pump purge before it can make drinks or clean.';
const PURGE_FAILED = 'The pump purge did not finish. Try again.';
const PURGE_READY = 'Bengle is ready to use now.';

function pistonPurge() {
    const notice = (attr, text) =>
        `<p ${attr} hidden class="font-semibold leading-[1.4] text-red-500 text-[24px] w-full" data-i18n-key="${text}">${text}</p>`;
    return procedureView({
        title: 'Pump Purge',
        action: 'piston-purge',
        description: PURGE_INSTRUCTIONS,
        confirmation: PURGE_INSTRUCTIONS,
        extra: notice('data-front-switch-off', FRONT_SWITCH_OFF)
            + notice('data-purge-required', PURGE_REQUIRED)
            + Object.entries(PISTON_PURGE_UNAVAILABLE).map(([reason, text]) => notice(`data-purge-unavailable="${reason}"`, text)).join('')
            + `<div data-purge-retry hidden><button type="button" data-action="retry-purge-check" class="${SECONDARY_BTN}" data-i18n-key="Retry">Retry</button></div>`,
    });
}

const VIEWS = { maint_airpurge: airPurge, maint_cleaning: cleaning, maint_pistonpurge: pistonPurge };
const PROCEDURES = {
    maint_cleaning: CLEANING_PROCEDURE,
    maint_airpurge: AIR_PURGE_PROCEDURE,
    maint_pistonpurge: PISTON_PURGE_PROCEDURE,
};
const PURGE_RECHECK_MS = 2000;
const PROCEDURE_TICK_MS = 1000;

export async function mountSettingsCategory({ container, category }) {
    if (category === 'maint_descaling') return mountDescaling(container);
    let timer = 0;
    let active = true;
    const procedure = PROCEDURES[category];
    let procedureState = initialProcedureState();
    let startToken = 0;
    let runStartedAt = null;
    let purgeOutcome = null;
    let purgeSupport = procedure === PISTON_PURGE_PROCEDURE ? 'checking' : 'supported';
    container.innerHTML = VIEWS[category]();
    translatePage();

    const machineFrame = () => observedFrame(currentMachineState, getLastMachineSnapshot()?.state?.substate, getMachineSnapshotAge());

    const elapsedSuffix = () => (runStartedAt === null ? '' : ` (${formatElapsed(Date.now() - runStartedAt)})`);

    const purgeView = () => {
        if (!procedure?.showElapsed) return null;
        if (isProcedureActive(procedureState) && !procedureState.stale) {
            return { ...procedureIndicatorView(procedureState, procedure), suffix: elapsedSuffix() };
        }
        if (procedureState.phase !== 'done') return null;
        const stopped = { milestone: procedureState.stoppedAt, labels: procedure.milestones };
        if (purgeOutcome === 'failed') {
            const milestone = procedureState.lostContact ? -1 : stopped.milestone;
            return { ...stopped, milestone, caption: PURGE_FAILED, tone: 'error' };
        }
        if (purgeOutcome === 'checking') return { ...stopped, caption: procedure.milestones[procedureState.stoppedAt], tone: 'progress' };
        return null;
    };

    const checkPurgeOutcome = async () => {
        purgeOutcome = 'checking';
        const deadline = Date.now() + PISTON_PURGE_SETTLE_MS;
        let status = null;
        let successfulReads = 0;
        while (active && procedureState.phase === 'done') {
            try {
                status = await getPistonPurgeStatus();
                successfulReads += 1;
            } catch (error) {
                logger.warn('Reading pump purge status failed:', error);
            }
            if (!active) return;
            const gaveUp = Date.now() > deadline
                || isStoppedByFrontSwitch(machineFrame(), procedure)
                || hasNoResultAfterLostContact(procedureState, status, successfulReads);
            purgeOutcome = pistonPurgeVerdict(status, gaveUp);
            renderProcedure();
            if (purgeOutcome === 'finished' || purgeOutcome === 'failed') return;
            await new Promise(resolve => setTimeout(resolve, PURGE_RECHECK_MS));
        }
    };

    // The cycle runs on the machine, not here, so the only way to report it is
    // to keep reading the snapshot the socket already caches. See
    // maintenance-progress.js for why entry, exit and a silent socket each need
    // handling of their own.
    const renderProcedure = () => {
        const panel = container.querySelector('[data-procedure-progress]');
        if (!panel || !procedure) return;

        // No indicator at all until a cycle is under way.
        const view = purgeView() ?? procedureIndicatorView(procedureState, procedure);
        panel.hidden = !view;
        if (view) {
            container.querySelector('[data-procedure-dots]').innerHTML = stepDots(view.milestone, view.labels, procedure.showLabels);
            const caption = container.querySelector('[data-procedure-caption]');
            caption.className = `text-center text-[24px] w-full ${CAPTION_TONES[view.tone]}`;
            caption.dataset.i18nKey = view.caption;
            caption.textContent = getTranslation(view.caption) + (view.suffix ?? '');
        }

        const frontSwitchOff = container.querySelector('[data-front-switch-off]');
        if (frontSwitchOff) frontSwitchOff.hidden = !isFrontSwitchOff(machineFrame().substate);

        const required = container.querySelector('[data-purge-required]');
        const checkingPurge = procedureState.phase === 'done' && (purgeOutcome === 'checking' || purgeOutcome === 'parking');
        if (required) {
            const purgeRequired = getLastMachineSnapshot()?.pumpPurgeRequired === true;
            required.hidden = !purgeRequired || isProcedureActive(procedureState) || checkingPurge;
            const description = container.querySelector('[data-procedure-description]');
            const ready = procedureState.phase === 'done' && purgeOutcome === 'finished' && !purgeRequired;
            description.dataset.i18nKey = ready ? PURGE_READY : PURGE_INSTRUCTIONS;
            description.textContent = getTranslation(description.dataset.i18nKey);
        }
        container.querySelectorAll('[data-purge-unavailable]').forEach(notice => {
            notice.hidden = notice.dataset.purgeUnavailable !== purgeSupport;
        });
        const retry = container.querySelector('[data-purge-retry]');
        if (retry) retry.hidden = purgeSupport !== 'unknown';

        const photo = container.querySelector('[data-procedure-photo]');
        if (photo) photo.src = isProcedureActive(procedureState) ? TRANSPORT_PHOTOS.running : TRANSPORT_PHOTOS.idle;

        const button = container.querySelector('[data-procedure-start]');
        if (!button) return;
        const label = isProcedureActive(procedureState) ? 'Stop' : 'Start';
        button.dataset.i18nKey = label;
        button.textContent = getTranslation(label);
        button.disabled = checkingPurge || (purgeSupport !== 'supported' && !isProcedureActive(procedureState));
        button.classList.toggle('opacity-50', button.disabled);
    };

    // Runs for as long as the page is mounted rather than only after Start, so a
    // cycle begun on the machine itself shows up here too.
    const watchProcedure = () => {
        clearInterval(timer);
        timer = setInterval(() => {
            const previous = procedureState;
            procedureState = advanceProcedureState(procedureState, {
                ...machineFrame(),
                tickMs: PROCEDURE_TICK_MS,
            }, procedure);
            runStartedAt = isProcedureActive(procedureState) ? runStartedAt ?? Date.now() : null;
            if (procedure.showElapsed) {
                if (procedureState.phase === 'done' && previous.phase !== 'done') checkPurgeOutcome();
                renderProcedure();
                return;
            }
            if (procedureState === previous) return;
            renderProcedure();
        }, PROCEDURE_TICK_MS);
    };

    const checkPurgeSupport = async () => {
        purgeSupport = 'checking';
        renderProcedure();
        const support = await pistonPurgeSupport({ readCapabilities: getMachineCapabilities, readStatus: getPistonPurgeStatus });
        if (!active) return;
        purgeSupport = support;
        if (support !== 'supported') logger.warn(`Pump purge unavailable: ${support}`);
        renderProcedure();
    };

    const onClick = async event => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (!action) return;
        if (action === 'cancel') {
            container.querySelector('[data-procedure-confirm]')?.close();
            return;
        }
        if (action === 'retry-purge-check') {
            await checkPurgeSupport();
            return;
        }
        if (action === 'clean' || action === 'air-purge' || action === 'piston-purge') {
            // The same button stops a run in flight, matching the tap-anywhere
            // abort the DE1 tablet app puts over its cleaning screen.
            if (isProcedureActive(procedureState)) {
                // Invalidate a start still waiting on the machine to wake, so it
                // cannot fire the cycle after the user has cancelled it.
                startToken += 1;
                try {
                    await setMachineState('idle');
                    if (!active) return;
                    procedureState = initialProcedureState();
                    runStartedAt = null;
                    renderProcedure();
                } catch (error) {
                    logger.error(`Stopping ${procedure.state} failed:`, error);
                    ui.showToast(`${getTranslation('Failed to stop')}: ${error.message}`, 5000, 'error');
                }
                return;
            }
            if (currentMachineState === MachineState.NEEDS_WATER) {
                ui.showToast(`${getTranslation('Out of water')} - ${getTranslation('Press the stop button on the group head to override, then tap Start again.')}`, 6000, 'error');
                return;
            }
            container.querySelector('[data-procedure-confirm]')?.showModal();
            return;
        }
        if (action === 'confirm-procedure') {
            container.querySelector('[data-procedure-confirm]')?.close();
            // Show "Starting" up front: waking the machine takes a few seconds,
            // and a button that does nothing in the meantime reads as broken.
            const token = ++startToken;
            procedureState = startedProcedureState();
            purgeOutcome = null;
            runStartedAt = null;
            renderProcedure();
            try {
                await wakeMachine(() => active);
                // Stop (or leaving the page) during the wake must
                // not be undone by the start request that was already in flight.
                if (!active || token !== startToken) return;
                if (isStoppedByFrontSwitch(machineFrame(), procedure)) {
                    procedureState = advanceProcedureState(procedureState, machineFrame(), procedure);
                    runStartedAt = null;
                    renderProcedure();
                    return;
                }
                await setMachineState(procedure.state);
            } catch (error) {
                if (!active || token !== startToken) return;
                logger.error(`Starting ${procedure.state} failed:`, error);
                procedureState = initialProcedureState();
                runStartedAt = null;
                renderProcedure();
                ui.showToast(`${getTranslation('Failed to start')}: ${error.message}`, 5000, 'error');
            }
            return;
        }
    };

    if (procedure) {
        // The status is only as good as the snapshot stream behind it. Booting
        // straight onto Settings skips initMainPageOnce(), so nothing has opened
        // this socket and currentMachineState would sit at null -- which read as
        // "the machine never started" while it was mid-cycle.
        ensureMachineSnapshotSocket();
        watchProcedure();
    }

    if (procedure === PISTON_PURGE_PROCEDURE) {
        void checkPurgeSupport();
    }

    container.addEventListener('click', onClick);
    return () => {
        active = false;
        container.removeEventListener('click', onClick);
        if (timer) clearInterval(timer);
    };
}
