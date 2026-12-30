import { createSimulator, TICK_MS } from './simulator.js';

export const DEMO_PROFILE_FILES = [
    'D-Flow____default.json',
    '80s_Espresso.json',
    'easy_blooming_active_pressure_decline.json',
    'Rao_Allonge_DA_Earthworld_obourbon.json',
    'mild_und.json',
];

const DEVICES = [
    { id: 'demo-de1', name: 'Demo DE1 (no GHC)', type: 'machine', state: 'connected', available: true },
    { id: 'demo-de1-ghc', name: 'Demo DE1 (with GHC)', type: 'machine', state: 'disconnected', available: true },
    { id: 'demo-scale', name: 'Demo Scale', type: 'scale', state: 'connected', available: true, connectionRole: 'primary' },
];

const MACHINE_STATES = ['idle', 'sleeping', 'espresso', 'hotWater', 'steam', 'flush', 'skipStep'];
const MAX_CATCH_UP_MS = 5000;
const SEEDED_SHOT_HOURS_AGO = [3, 26, 50, 75, 99];
const PROFILE_TEXT_FIELDS = ['title', 'author', 'notes', 'beverage_type', 'version'];
const PROFILE_FIELDS = [...PROFILE_TEXT_FIELDS, 'steps', 'target_volume', 'target_weight', 'target_volume_count_start', 'tank_temperature'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const iso = time => new Date(time).toISOString();
const ok = body => ({ status: 200, body });
const created = body => ({ status: 201, body });
const noContent = { status: 204 };
const failure = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

export function deepMerge(base, patch) {
    if (!isObject(base) || !isObject(patch)) return patch;
    const merged = { ...base };
    for (const [key, value] of Object.entries(patch)) merged[key] = deepMerge(base[key], value);
    return merged;
}

function withNumbers(value) {
    if (Array.isArray(value)) return value.map(withNumbers);
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === 'name' ? item : withNumbers(item)]));
    return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
}

export function normalizeProfile(raw) {
    const profile = {};
    for (const field of PROFILE_FIELDS) {
        profile[field] = PROFILE_TEXT_FIELDS.includes(field) ? raw[field] : withNumbers(raw[field]);
    }
    profile.steps = profile.steps.map(({ flow, pressure, ...step }) => ({
        ...step,
        [step.pump]: step.pump === 'flow' ? flow : pressure,
        exit: step.exit ?? null,
        limiter: step.limiter?.value > 0 ? step.limiter : null,
    }));
    return profile;
}

function profileId({ title, author, notes, ...content }) {
    let hash = 0;
    for (const char of JSON.stringify(content)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    return `profile:${hash.toString(16).padStart(8, '0')}`;
}

function createShotRun({ simulator, workflow, id, startedAt, hasScale }) {
    const measurements = [];
    simulator.tare();
    simulator.request('espresso', workflow);
    return {
        id,
        stopReasonAfterTick(time) {
            const { targetYield } = workflow.context;
            measurements.push({
                machine: simulator.machineFrame(iso(time)),
                scale: hasScale() ? simulator.scaleFrame(iso(time)) : null,
                volume: simulator.volume(),
            });
            if (simulator.state() !== 'espresso') return 'machineEnded';
            if (hasScale() && targetYield > 0 && simulator.weight() >= targetYield) return 'targetWeight';
            return null;
        },
        record(stopReason) {
            const timestamp = iso(startedAt);
            return {
                id,
                timestamp,
                createdAt: timestamp,
                updatedAt: timestamp,
                workflow,
                annotations: {
                    actualDoseWeight: workflow.context.targetDoseWeight,
                    actualYield: hasScale() ? simulator.weight() : null,
                    extras: {},
                },
                stopReason,
                metadata: {},
                measurements,
            };
        },
    };
}

function seedShot(workflow, id, startedAt) {
    const simulator = createSimulator();
    const run = createShotRun({ simulator, workflow, id, startedAt, hasScale: () => true });
    let reason = null;
    for (let time = startedAt; !reason; time += TICK_MS) {
        simulator.tick(workflow);
        reason = run.stopReasonAfterTick(time);
    }
    return run.record(reason);
}

export function createDemoDecaid({ profiles: rawProfiles, now = Date.now }) {
    const subscribers = new Map();
    const simulator = createSimulator();
    const devices = DEVICES.map(device => ({ ...device }));
    const store = new Map();
    const bootedAt = now();
    let time = bootedAt;
    let ticks = 0;
    let scheduled = [];
    let shotRun = null;
    let shotFrame = null;
    let shotCount = 0;

    const profileRecord = (profile, isDefault) => ({
        id: profileId(profile),
        profile,
        parentId: null,
        visibility: 'visible',
        isDefault,
        createdAt: iso(time),
        updatedAt: iso(time),
        metadata: {},
    });
    const profiles = rawProfiles.map(raw => profileRecord(normalizeProfile(raw), true));

    const workflowFor = profile => ({
        id: 'demo-workflow',
        name: 'Demo',
        description: '',
        profile,
        context: {
            targetDoseWeight: 18,
            targetYield: profile.target_weight || 36,
            grinderModel: null,
            grinderSetting: '10',
            coffeeName: null,
            coffeeRoaster: null,
            finalBeverageType: 'espresso',
            extras: {},
        },
        steamSettings: { targetTemperature: 150, duration: 30, flow: 1.5, stopAtTemperature: 0 },
        hotWaterData: { targetTemperature: 80, duration: 30, volume: 100, flow: 8 },
        rinseData: { targetTemperature: 90, duration: 5, flow: 6 },
    });
    let workflow = workflowFor(profiles[0].profile);
    let shots = SEEDED_SHOT_HOURS_AGO.map((hours, index) =>
        seedShot(workflowFor(profiles[index].profile), `demo-shot-${index + 1}`, bootedAt - hours * 3_600_000));

    const documents = {
        settings: {
            gatewayMode: 'tracking', webUiPath: '', logLevel: 'INFO', weightFlowMultiplier: 0.3, volumeFlowMultiplier: 0.1,
            hotWaterFlowMultiplier: 0.3, scalePowerMode: 'disabled', blockOnNoScale: false, blockTareDuringShot: false,
            stopHotWaterAtWeight: true, preferredMachineId: 'demo-de1', preferredScaleId: 'demo-scale', defaultSkinId: 'streamline',
            automaticUpdateCheck: false, allowedHostNames: [], chargingMode: 'disabled', nightModeEnabled: false,
            nightModeSleepTime: 1140, nightModeMorningTime: 420, lowBatteryBrightnessLimit: false, keepAwake: false,
            simulatedDevices: [], themeMode: 'light',
        },
        'machine/settings': {
            fan: 50, usb: true, flushTemp: 90, flushTimeout: 5, flushFlow: 6, hotWaterFlow: 8, steamFlow: 1.5, tankTemp: 0, steamPurgeMode: 0,
        },
        'machine/settings/advanced': {
            heaterPh1Flow: 2, heaterPh2Flow: 4, heaterIdleTemp: 99, heaterPh2Timeout: 1, heaterVoltage: 230, refillKitSetting: 0,
        },
        'machine/calibration': { flowMultiplier: 1 },
        'machine/waterLevels': { currentLevel: 35, refillLevel: 5 },
        'presence/settings': { userPresenceEnabled: false, sleepTimeoutMinutes: 0, keepAwakeUntil: null, schedules: [] },
        display: {
            wakeLockEnabled: false, wakeLockOverride: false, brightness: 100, requestedBrightness: 100,
            lowBatteryBrightnessActive: false, platformSupported: { brightness: false, wakeLock: false },
        },
    };
    const skin = { id: 'streamline', manifestId: 'streamline', name: 'Streamline', path: '', description: '', version: '', isBundled: true, reaMetadata: null };
    const readOnly = {
        info: { commit: '', commitShort: 'demo', branch: 'demo', buildTime: iso(bootedAt), version: '0.9.6', buildNumber: '0', appStore: false, fullVersion: '0.9.6 (demo)', localIp: null },
        'machine/capabilities': { capabilities: [] },
        'machine/firmware': { artifacts: [], machine: { model: 'DE1Pro', build: 1337 }, recommendedArtifactId: null, updateAvailable: false, operation: { state: 'idle' } },
        'devices/wifi': { endpoints: [] },
        'presence/schedules': [],
        'webui/skins': [skin],
        'webui/skins/default': skin,
        'account/decent': { loggedIn: false },
        sensors: [],
        plugins: [],
        beans: [],
        grinders: [],
    };

    const connectedDevice = type => devices.find(device => device.type === type && device.state === 'connected');
    const hasScale = () => Boolean(connectedDevice('scale'));
    const publish = (path, frame) => subscribers.get(path)?.forEach(receive => receive(frame));
    const after = (ms, run) => scheduled.push({ at: time + ms, run });

    const devicesFrame = () => ({
        timestamp: iso(time),
        devices: devices.map(device => ({ ...device })),
        scanning: false,
        connectionStatus: { phase: connectedDevice('machine') ? 'ready' : 'idle', foundMachines: [], foundScales: [], pendingAmbiguity: null, error: null },
    });
    const scaleStatus = () => ({ status: hasScale() ? 'connected' : 'disconnected' });
    const shotSettings = () => ({
        steamSetting: 0,
        targetSteamTemp: workflow.steamSettings.targetTemperature,
        targetSteamDuration: workflow.steamSettings.duration,
        targetHotWaterTemp: workflow.hotWaterData.targetTemperature,
        targetHotWaterVolume: workflow.hotWaterData.volume,
        targetHotWaterDuration: workflow.hotWaterData.duration,
        targetShotVolume: workflow.profile.target_volume,
        groupTemp: workflow.profile.steps[0].temperature,
    });

    function publishShot(event, state, decision = null) {
        shotFrame = {
            event,
            timestamp: iso(time),
            shotId: shotRun?.id ?? null,
            state,
            machineState: simulator.state(),
            machineSubstate: simulator.substate(),
            profileFrame: simulator.machineFrame(iso(time)).profileFrame,
            scaleConnected: hasScale(),
            scaleLost: false,
            machineHasAutonomousSAW: false,
            decision,
        };
        publish('machine/shotState', shotFrame);
    }

    function startShot() {
        shotCount += 1;
        shotRun = createShotRun({ simulator, workflow, id: `demo-shot-${bootedAt}-${shotCount}`, startedAt: time, hasScale });
        publishShot('state', 'preheating');
    }

    function endShot(reason) {
        simulator.finish();
        shots.unshift(shotRun.record(reason));
        const { targetYield } = workflow.context;
        const data = reason === 'targetWeight' ? { targetYield, projectedWeight: simulator.weight() } : null;
        publish('machine/snapshot', simulator.machineFrame(iso(time)));
        publishShot('decision', 'stopping', { kind: 'stop', reason, details: null, data });
        publishShot('decision', 'finished', { kind: 'finalize', reason, details: null, data: null });
        shotRun = null;
        publishShot('state', 'idle');
    }

    function requestState(state) {
        if (!connectedDevice('machine')) return failure(503, 'No machine connected');
        if (!MACHINE_STATES.includes(state)) return failure(400, 'Not available in the demo');
        if (state === 'espresso' && documents.settings.blockOnNoScale && !hasScale()) {
            return failure(400, 'No scale connected', { type: 'block_no_scale' });
        }
        if (shotRun && state === 'espresso') return ok();
        if (shotRun && state !== 'skipStep') endShot('apiStop');
        if (state === 'espresso') startShot();
        else simulator.request(state, workflow);
        publish('machine/snapshot', simulator.machineFrame(iso(time)));
        return ok();
    }

    function setDeviceState(device, state) {
        device.state = state;
        publish('devices', devicesFrame());
        if (device.type === 'scale') publish('scale/snapshot', scaleStatus());
    }

    function disconnect(device) {
        if (device.type === 'machine' && shotRun) endShot('disconnected');
        if (device.type === 'machine') simulator.finish();
        setDeviceState(device, 'disconnected');
    }

    function connect(deviceId) {
        const device = devices.find(({ id }) => id === deviceId);
        const result = outcome => publish('devices', {
            deviceId, operation: 'connect', outcome, state: device?.state ?? 'disconnected', connectionError: null,
            error: device ? null : 'Unknown device',
        });
        if (!device) return result('failed');
        if (device.state === 'connected') return result('alreadyConnected');
        if (device.state === 'connecting') return result('conflict');
        const current = connectedDevice(device.type);
        if (current) disconnect(current);
        devices.filter(other => other !== device && other.type === device.type && other.state === 'connecting')
            .forEach(other => setDeviceState(other, 'disconnected'));
        setDeviceState(device, 'connecting');
        after(600, () => {
            if (device.state !== 'connecting') return;
            setDeviceState(device, 'connected');
            result('connected');
        });
    }

    function connectMissing() {
        for (const [type, preferred] of [['machine', documents.settings.preferredMachineId], ['scale', documents.settings.preferredScaleId]]) {
            const candidates = devices.filter(device => device.type === type);
            if (candidates.some(({ state }) => state !== 'disconnected')) continue;
            connect((candidates.find(({ id }) => id === preferred) ?? candidates[0]).id);
        }
    }

    function command(path, { command: name, deviceId, connect: autoConnect = true }) {
        if (path !== 'devices') return;
        if (name === 'connect') connect(deviceId);
        else if (name === 'disconnect') {
            const device = devices.find(({ id }) => id === deviceId);
            if (device) disconnect(device);
        } else if (name === 'scan') {
            publish('devices', { ...devicesFrame(), scanning: true });
            after(1000, () => {
                publish('devices', devicesFrame());
                if (autoConnect) connectMissing();
            });
        }
    }

    function tick() {
        time += TICK_MS;
        ticks += 1;
        const due = scheduled.filter(({ at }) => at <= time);
        scheduled = scheduled.filter(({ at }) => at > time);
        due.forEach(({ run }) => run());
        if (!connectedDevice('machine')) {
            if (hasScale() && ticks % 2 === 0) publish('scale/snapshot', simulator.scaleFrame(iso(time)));
            return;
        }

        simulator.tick(workflow);
        if (shotRun) {
            const reason = shotRun.stopReasonAfterTick(time);
            if (reason) endShot(reason);
            else if (shotFrame.state === 'preheating' && simulator.substate() !== 'preparingForShot') publishShot('state', 'pouring');
        }
        if (!['idle', 'sleeping'].includes(simulator.state()) || ticks % 5 === 0) {
            publish('machine/snapshot', simulator.machineFrame(iso(time)));
        }
        if (hasScale() && ticks % 2 === 0) publish('scale/snapshot', simulator.scaleFrame(iso(time)));
    }

    function catchUp() {
        time = Math.max(time, now() - MAX_CATCH_UP_MS);
        while (time + TICK_MS <= now()) tick();
    }

    function subscribe(path, receive) {
        if (!subscribers.has(path)) subscribers.set(path, new Set());
        subscribers.get(path).add(receive);
        const greeting = {
            'machine/snapshot': () => connectedDevice('machine') && simulator.machineFrame(iso(time)),
            'machine/shotSettings': shotSettings,
            'machine/waterLevels': () => documents['machine/waterLevels'],
            'machine/shotState': () => shotFrame,
            'scale/snapshot': scaleStatus,
            devices: devicesFrame,
            display: () => documents.display,
        }[path]?.();
        if (greeting) receive(greeting);
        return () => subscribers.get(path).delete(receive);
    }

    function mergeWorkflow(patch) {
        const next = deepMerge(workflow, patch);
        if (patch.profile) next.profile = normalizeProfile(next.profile);
        workflow = next;
        publish('machine/shotSettings', shotSettings());
        return ok(workflow);
    }

    function handleShots(method, id, query, body) {
        const summary = ({ measurements, ...shot }) => shot;
        const shot = shots.find(item => item.id === id);
        if (id === 'ids') return ok(shots.map(item => item.id));
        if (id === 'latest') return shots.length ? ok(summary(shots[0])) : failure(404, 'No shots');
        if (!id) {
            const limit = Number(query.get('limit') ?? 20);
            const offset = Number(query.get('offset') ?? 0);
            const ids = query.getAll('ids').flatMap(value => value.split(','));
            const matching = ids.length ? shots.filter(item => ids.includes(item.id)) : shots;
            const ordered = query.get('order') === 'asc' ? [...matching].reverse() : matching;
            return ok({ items: ordered.slice(offset, offset + limit).map(summary), total: matching.length, limit, offset });
        }
        if (!shot) return failure(404, 'Shot not found');
        if (method === 'DELETE') {
            shots = shots.filter(item => item !== shot);
            return ok({ success: true, id });
        }
        if (method === 'PUT') {
            const updated = { ...deepMerge(shot, body), updatedAt: iso(time) };
            shots = shots.map(item => item === shot ? updated : item);
            return ok(updated);
        }
        return ok(shot);
    }

    function handleProfiles(method, id, action, body) {
        const record = profiles.find(item => item.id === id);
        if (!id && method === 'GET') return ok(profiles);
        if (!id) {
            const added = { ...profileRecord(normalizeProfile(body.profile), false), parentId: body.parentId ?? null, metadata: body.metadata ?? {} };
            const existing = profiles.find(item => item.id === added.id);
            if (!existing) profiles.push(added);
            return created(existing ?? added);
        }
        if (!record) return failure(404, 'Profile not found');
        if (action === 'lineage') return ok([record]);
        if (method === 'DELETE') {
            profiles.splice(profiles.indexOf(record), 1);
            return ok({ success: true });
        }
        if (method === 'PUT') {
            if (body.profile) record.profile = normalizeProfile(body.profile);
            if (body.metadata) record.metadata = body.metadata;
            if (body.visibility) record.visibility = body.visibility;
            record.updatedAt = iso(time);
        }
        return ok(record);
    }

    function handleStore(method, namespace, key, query, body) {
        const values = store.get(namespace) ?? new Map();
        store.set(namespace, values);
        if (!key) return ok(query.get('full') ? Object.fromEntries(values) : [...values.keys()]);
        if (method === 'POST') values.set(key, body);
        else if (method === 'DELETE') values.delete(key);
        else return values.has(key) ? ok(values.get(key)) : failure(404, 'Key not found');
        return noContent;
    }

    function handleMachine(method, path, body) {
        const machine = connectedDevice('machine');
        if (!machine) return failure(503, 'No machine connected');
        if (path === 'machine/info') {
            return ok({ version: '1337', model: 'DE1Pro', serialNumber: 'mock-de1', GHC: machine.id === 'demo-de1-ghc', extra: { refillKit: false, voltage: 230 } });
        }
        if (path === 'machine/state') return ok(simulator.machineFrame(iso(time)));
        if (path === 'machine/heartbeat') return ok({ timeout: 0 });
        if (path.startsWith('machine/state/') && method === 'PUT') return requestState(path.slice('machine/state/'.length));
        if (path === 'machine/shotSettings' && method === 'POST') {
            const { steamSettings, hotWaterData } = workflow;
            mergeWorkflow({
                steamSettings: {
                    targetTemperature: body.targetSteamTemp ?? steamSettings.targetTemperature,
                    duration: body.targetSteamDuration ?? steamSettings.duration,
                },
                hotWaterData: {
                    targetTemperature: body.targetHotWaterTemp ?? hotWaterData.targetTemperature,
                    volume: body.targetHotWaterVolume ?? hotWaterData.volume,
                    duration: body.targetHotWaterDuration ?? hotWaterData.duration,
                },
            });
            return ok();
        }
        return null;
    }

    function handleDevices(method, path, query) {
        const deviceId = query.get('deviceId');
        if (path === 'devices') return ok(devicesFrame().devices);
        if (path === 'devices/connect') connect(deviceId);
        else if (path === 'devices/disconnect') command('devices', { command: 'disconnect', deviceId });
        else if (path === 'devices/scan') {
            if (query.get('connect') === 'true') connectMissing();
            return ok(devicesFrame().devices);
        } else return null;
        return ok();
    }

    function handleScale(method, path) {
        if (!hasScale()) return failure(503, 'No scale connected');
        if (path === 'scale/tare') {
            simulator.tare();
            return ok();
        }
        return path === 'scale/info' ? ok({ id: 'demo-scale', name: 'Demo Scale', batteryLevel: 100 }) : null;
    }

    function handleDocument(method, path, body) {
        if (path === 'display/wakelock') return handleDocument('PUT', 'display', { wakeLockOverride: method === 'POST' });
        if (path in documents) {
            if (method !== 'GET') {
                documents[path] = deepMerge(documents[path], body ?? {});
                publish(path, documents[path]);
            }
            return ok(documents[path]);
        }
        return method === 'GET' && path in readOnly ? ok(readOnly[path]) : null;
    }

    function request(method, path, query = new URLSearchParams(), body = undefined) {
        const [root, first, ...rest] = path.split('/');
        const areas = {
            workflow: () => method === 'GET' ? ok(workflow) : mergeWorkflow(body),
            shots: () => handleShots(method, first, query, body),
            profiles: () => handleProfiles(method, first, rest[0], body),
            store: () => handleStore(method, first, rest.join('/'), query, body),
            machine: () => handleMachine(method, path, body),
            devices: () => handleDevices(method, path, query),
            scale: () => handleScale(method, path),
        };
        return areas[root]?.() ?? handleDocument(method, path, body) ?? failure(404, 'Not available in the demo');
    }

    return { request, subscribe, command, catchUp, tick };
}
