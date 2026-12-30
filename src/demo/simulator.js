export const TICK_MS = 100;
const TICK_S = TICK_MS / 1000;
const PUMP_MAX_FLOW = 8;
const MAX_PRESSURE = 11;
const PUCK_ABSORBS_ML = 22;
const DRIP_RAMP_ML = 8;
const PREPARE_TICKS = 5;

const approach = (current, target, rate) =>
    Math.abs(current - target) < rate ? target : current + Math.sign(target - current) * rate;

function limited(value, limiter) {
    if (!(limiter?.value > 0) || value <= limiter.value) return value;
    if (!(limiter.range > 0)) return limiter.value;
    const excess = value - limiter.value;
    return limiter.value + limiter.range * excess / (limiter.range + excess);
}

function puckResistance(seconds) {
    if (seconds <= 7) return 0.1 + 4.6 * (seconds / 7) ** 3;
    return 4.7 - 1.9 * Math.min((seconds - 7) / 25, 1);
}

export function createSimulator() {
    const machine = {
        state: { state: 'idle', substate: 'idle' },
        flow: 0,
        pressure: 0,
        targetFlow: 0,
        targetPressure: 0,
        mixTemperature: 90,
        groupTemperature: 90,
        targetMixTemperature: 90,
        targetGroupTemperature: 90,
        profileFrame: 0,
        steamTemperature: 150,
    };
    let workflow = null;
    let ticks = 0;
    let stepTicks = 0;
    let previousTarget = 0;
    let shotVolume = 0;
    let gross = 0;
    let tareOffset = 0;
    let weightFlow = 0;

    const setState = (state, substate) => { machine.state = { state, substate }; };
    const steps = () => workflow.profile.steps;

    function request(state, currentWorkflow) {
        if (state === 'skipStep') {
            if (machine.state.state === 'espresso') nextStep();
            return;
        }
        workflow = currentWorkflow;
        ticks = 0;
        stepTicks = 0;
        previousTarget = 0;
        shotVolume = 0;
        machine.profileFrame = 0;
        const running = !['idle', 'sleeping'].includes(state);
        setState(state, running ? 'preparingForShot' : 'idle');
        if (!running) rest();
    }

    function rest() {
        Object.assign(machine, { flow: 0, pressure: 0, targetFlow: 0, targetPressure: 0, profileFrame: 0 });
        weightFlow = 0;
    }

    function finish() {
        setState('idle', 'idle');
        rest();
    }

    function nextStep() {
        const step = steps()[machine.profileFrame];
        if (machine.profileFrame >= steps().length - 1) return finish();
        previousTarget = step[step.pump];
        machine.profileFrame += 1;
        stepTicks = 0;
    }

    function stepIsOver(step) {
        const { exit } = step;
        const exitMet = exit?.value > 0 && (exit.condition === 'over'
            ? machine[exit.type] >= exit.value
            : machine[exit.type] <= exit.value);
        return exitMet
            || stepTicks * TICK_S >= step.seconds
            || (step.weight > 0 && weight() >= step.weight);
    }

    function tickEspresso() {
        if (ticks <= PREPARE_TICKS) return;
        stepTicks += 1;
        if (stepIsOver(steps()[machine.profileFrame])) nextStep();
        if (machine.state.state !== 'espresso') return;

        const step = steps()[machine.profileFrame];
        const seconds = (ticks - PREPARE_TICKS) * TICK_S;
        const resistance = puckResistance(seconds);
        const progress = step.seconds > 0 ? Math.min(stepTicks * TICK_S / step.seconds, 1) : 1;
        const goal = step.transition === 'smooth'
            ? previousTarget + (step[step.pump] - previousTarget) * progress
            : step[step.pump];
        const byPressure = step.pump === 'pressure';

        let flow = machine.flow + ((byPressure ? PUMP_MAX_FLOW : goal) - machine.flow) * 0.35;
        if (byPressure) flow = limited(flow, step.limiter);
        let pressure = machine.pressure + (flow * resistance - machine.pressure) * 0.35;
        let ceiling = byPressure ? goal : limited(pressure, step.limiter);
        ceiling = Math.min(ceiling, MAX_PRESSURE);
        if (pressure > ceiling || (byPressure && pressure >= goal)) {
            pressure = ceiling;
            flow = Math.min(flow, ceiling / resistance);
        }

        const coolDown = 16 * Math.exp(-seconds / 3);
        Object.assign(machine, {
            flow,
            pressure,
            targetFlow: byPressure ? 0 : goal,
            targetPressure: byPressure ? goal : 0,
            groupTemperature: step.temperature - coolDown,
            mixTemperature: step.temperature - coolDown - 1,
            targetMixTemperature: step.temperature,
            targetGroupTemperature: step.temperature,
        });
        setState('espresso', machine.profileFrame < workflow.profile.target_volume_count_start ? 'preinfusion' : 'pouring');

        shotVolume += flow * TICK_S;
        weightFlow = flow * Math.min(Math.max(shotVolume - PUCK_ABSORBS_ML, 0) / DRIP_RAMP_ML, 1);
        gross += weightFlow * TICK_S;
    }

    function tickTimed({ flow, seconds, volume = Infinity, pressurePerFlow }) {
        if (ticks <= PREPARE_TICKS) return;
        shotVolume += machine.flow * TICK_S;
        if ((ticks - PREPARE_TICKS) * TICK_S >= seconds || shotVolume >= volume) return finish();
        machine.targetFlow = flow;
        machine.flow += (flow - machine.flow) * 0.35;
        machine.pressure = machine.flow * pressurePerFlow;
        setState(machine.state.state, 'pouring');
        if (machine.state.state === 'hotWater') {
            weightFlow = machine.flow;
            gross += weightFlow * TICK_S;
        }
    }

    function tickIdle(currentWorkflow) {
        const target = currentWorkflow.profile.steps[0].temperature;
        machine.targetMixTemperature = target;
        machine.targetGroupTemperature = target;
        machine.mixTemperature = approach(machine.mixTemperature, target, 0.05);
        machine.groupTemperature = approach(machine.groupTemperature, target, 0.05);
    }

    function tick(currentWorkflow) {
        ticks += 1;
        machine.steamTemperature = approach(machine.steamTemperature, currentWorkflow.steamSettings.targetTemperature || 90, 0.5);
        const { state } = machine.state;
        if (state === 'espresso') tickEspresso();
        else if (state === 'hotWater') {
            const { flow, duration, volume } = workflow.hotWaterData;
            tickTimed({ flow, seconds: duration, volume, pressurePerFlow: 0.25 });
        } else if (state === 'steam') {
            const { flow, duration } = workflow.steamSettings;
            tickTimed({ flow, seconds: duration, pressurePerFlow: 1.5 });
        } else if (state === 'flush') {
            const { flow, duration } = workflow.rinseData;
            tickTimed({ flow, seconds: duration, pressurePerFlow: 0.25 });
        } else tickIdle(currentWorkflow);
    }

    const weight = () => Math.round((gross - tareOffset) * 10) / 10;

    return {
        request,
        tick,
        finish,
        tare: () => { tareOffset = gross; },
        state: () => machine.state.state,
        substate: () => machine.state.substate,
        weight,
        volume: () => shotVolume,
        machineFrame: time => ({ timestamp: time, ...machine, pumpPurgeRequired: null }),
        scaleFrame: time => ({ timestamp: time, weight: weight(), weightFlow, battery: 100, timerValue: null }),
    };
}
