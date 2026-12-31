import { getGrinderInfo, subscribeGrinderConnectionChanges } from './api.js';
import { setGrinderGrindStep } from './ui.js';
import { grindStepFromInfo } from './grinder-step.js';

let started = false;

async function refreshGrindStep() {
    setGrinderGrindStep(grindStepFromInfo(await getGrinderInfo()));
}

export function initGrinderStep() {
    if (started) return;
    started = true;
    refreshGrindStep();
    subscribeGrinderConnectionChanges(refreshGrindStep);
}
