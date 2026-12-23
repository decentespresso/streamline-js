import assert from 'node:assert/strict';
import { chosenSteamDuration, steamOffPatch, steamOnPatch } from '../src/modules/steam-mode.js';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../src/settings/settings-data.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replaceAll('export ', '');

function createSettingsData({ getReaSettings = async () => ({}), setReaSettings, getSetting = async () => undefined, setSetting = async () => undefined }) {
    return new Function(
        'getReaSettings', 'setReaSettings', 'openDB', 'getSetting', 'setSetting',
        `${source}\nreturn { getSnapshot, getPendingReaChanges, updateReaSetting, saveSettingsData, startSettingsData };`
    )(
        getReaSettings,
        setReaSettings,
        async () => {},
        getSetting,
        setSetting
    );
}

test('an edit made during save remains pending', async () => {
    const finishes = [];
    const sent = [];
    const settings = createSettingsData({ setReaSettings: changes => {
        sent.push(changes);
        return new Promise(resolve => { finishes.push(resolve); });
    } });

    settings.updateReaSetting('weightFlowMultiplier', 1.1);
    const save = settings.saveSettingsData();
    settings.updateReaSetting('weightFlowMultiplier', 1.2);
    assert.deepEqual(settings.getPendingReaChanges(), { weightFlowMultiplier: 1.2 });
    assert.equal(settings.getSnapshot().rea.weightFlowMultiplier, 1.2);
    finishes[0]();
    await new Promise(resolve => setImmediate(resolve));
    finishes[1]();
    await save;

    assert.deepEqual(sent, [{ weightFlowMultiplier: 1.1 }, { weightFlowMultiplier: 1.2 }]);
    assert.deepEqual(settings.getPendingReaChanges(), {});
    assert.equal(settings.getSnapshot().rea.weightFlowMultiplier, 1.2);
    assert.equal(settings.getSnapshot().dirty, false);
});

test('overlapping saves are serialized and persist the newest edit last', async () => {
    const sent = [];
    const finishes = [];
    const settings = createSettingsData({
        setReaSettings: changes => new Promise(resolve => {
            sent.push(changes);
            finishes.push(resolve);
        })
    });

    settings.updateReaSetting('weightFlowMultiplier', 1.1);
    const first = settings.saveSettingsData();
    settings.updateReaSetting('weightFlowMultiplier', 1.2);
    const second = settings.saveSettingsData();

    assert.strictEqual(second, first);
    assert.deepEqual(sent, [{ weightFlowMultiplier: 1.1 }]);
    finishes[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, [{ weightFlowMultiplier: 1.1 }, { weightFlowMultiplier: 1.2 }]);
    finishes[1]();
    await Promise.all([first, second]);
    assert.equal(settings.getSnapshot().rea.weightFlowMultiplier, 1.2);
    assert.equal(settings.getSnapshot().dirty, false);
});

test('startup refresh cannot overwrite a successful save', async () => {
    let finishRefresh;
    const writes = [];
    const settings = createSettingsData({
        getReaSettings: () => new Promise(resolve => { finishRefresh = resolve; }),
        setReaSettings: async () => {},
        setSetting: async (key, value) => { writes.push([key, value]); }
    });

    const { refresh } = settings.startSettingsData();
    settings.updateReaSetting('weightFlowMultiplier', 1.2);
    await settings.saveSettingsData();
    finishRefresh({ weightFlowMultiplier: 1 });
    await refresh;

    assert.equal(settings.getSnapshot().rea.weightFlowMultiplier, 1.2);
    assert.equal(writes.filter(([key]) => key === 'settings-rea').at(-1)[1].weightFlowMultiplier, 1.2);
});

test('startup hydration cannot overwrite a successful save', async () => {
    let finishHydration;
    let settingsBackupReads = 0;
    const settings = createSettingsData({
        getReaSettings: () => new Promise(() => {}),
        setReaSettings: async () => {},
        getSetting: async key => {
            if (key !== 'settingsBackup' || settingsBackupReads++ > 0) return undefined;
            return new Promise(resolve => { finishHydration = resolve; });
        }
    });

    const { hydration } = settings.startSettingsData();
    settings.updateReaSetting('weightFlowMultiplier', 1.2);
    await settings.saveSettingsData();
    finishHydration({ ts: Date.now(), rea: { weightFlowMultiplier: 1 } });
    await hydration;

    assert.equal(settings.getSnapshot().rea.weightFlowMultiplier, 1.2);
});

test('failed startup refresh preserves a valid cached setting', async () => {
    let finishHydration;
    const writes = [];
    const settings = createSettingsData({
        getReaSettings: async () => null,
        setReaSettings: async () => {},
        getSetting: async key => key === 'settingsBackup'
            ? undefined
            : new Promise(resolve => { finishHydration = resolve; }),
        setSetting: async (key, value) => { writes.push([key, value]); }
    });

    const { hydration, refresh } = settings.startSettingsData();
    await refresh;
    finishHydration({ weightFlowMultiplier: 1.2, volumeFlowMultiplier: 0.4 });
    await hydration;

    assert.deepEqual(settings.getSnapshot().rea, { weightFlowMultiplier: 1.2, volumeFlowMultiplier: 0.4 });
    assert.equal(writes.some(([key, value]) => key === 'settings-rea' && value === null), false);
    assert.match(settings.getSnapshot().error, /returned no data/);
});

// ── A background refresh must not discard unsaved edits ─────────────────────
//
// The settings page renders from an IDB-backed cache immediately and fetches
// from the network in the background, so the page is editable before the fetch
// lands. `rea` merged its staged edits over the fetched values; `de1`,
// `de1Advanced` and the workflow blocks did not, so a preload arriving mid-edit
// reset the displayed value to the machine's. The Fan Threshold stepper reads
// the displayed number, so the next tap stepped from the wrong base and saved a
// value the user never chose. While the DE1 is unreachable the page re-preloads
// every 3 seconds, which made this near-certain rather than a narrow race.

const settingsSource = readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8');
const mergeStagedOverFetched = (() => {
    const match = settingsSource.match(/export function mergeStagedOverFetched\(fetched, staged\) \{[\s\S]*?\r?\n\}/);
    assert.ok(match, 'mergeStagedOverFetched not found in settings.js');
    return new Function(`${match[0].replace('export ', '')}\nreturn mergeStagedOverFetched;`)();
})();

test('a staged edit survives a slower fetch that started before it', () => {
    const merged = mergeStagedOverFetched({ fan: 40, flushTemp: 90 }, { fan: 45 });
    assert.equal(merged.fan, 45);
    assert.equal(merged.flushTemp, 90, 'untouched fields still come from the machine');
});

test('with nothing staged the fetched settings are used as they are', () => {
    const fetched = { fan: 40 };
    assert.equal(mergeStagedOverFetched(fetched, {}), fetched);
});

test('a failed fetch is passed through rather than turned into an object', () => {
    // The caller distinguishes null (unreachable, show the retry page) from an
    // empty object, so merging must not manufacture one.
    assert.equal(mergeStagedOverFetched(null, { fan: 45 }), null);
    assert.equal(mergeStagedOverFetched(undefined, { fan: 45 }), undefined);
});

test('a staged zero is kept, not treated as absent', () => {
    // 0 is a real value here: fan threshold 0 and steam target 0 both mean
    // something, so a falsy check instead of a key check would drop them.
    assert.equal(mergeStagedOverFetched({ fan: 40 }, { fan: 0 }).fan, 0);
});

const stageWorkflowField = (() => {
    const match = settingsSource.match(/export function stageWorkflowField\(pending, block, key, value\) \{[\s\S]*?\r?\n\}/);
    assert.ok(match, 'stageWorkflowField not found in settings.js');
    return new Function(`${match[0].replace('export ', '')}\nreturn stageWorkflowField;`)();
})();

test('staging one workflow field stages only that key, then adds others', () => {
    const pending = {};
    stageWorkflowField(pending, 'steamSettings', 'flow', 1.5);
    assert.deepEqual(pending, { steamSettings: { flow: 1.5 } });
    stageWorkflowField(pending, 'steamSettings', 'duration', 0);
    assert.deepEqual(pending, { steamSettings: { flow: 1.5, duration: 0 } });
});

test('workflow blocks are staged separately', () => {
    const pending = {};
    stageWorkflowField(pending, 'steamSettings', 'flow', 1.5);
    stageWorkflowField(pending, 'hotWaterData', 'volume', 100);
    assert.deepEqual(pending, { steamSettings: { flow: 1.5 }, hotWaterData: { volume: 100 } });
});

test('a partially staged block keeps the fetched duration', () => {
    const pending = {};
    stageWorkflowField(pending, 'steamSettings', 'flow', 1.5);
    const merged = mergeStagedOverFetched({ duration: 35, flow: 1 }, pending.steamSettings);
    assert.deepEqual(merged, { duration: 35, flow: 1.5 });
});

const pickSettings = (pattern) => {
    const match = settingsSource.match(pattern);
    assert.ok(match, `${pattern} not found in settings.js`);
    return match[0].replace('export ', '');
};
const pickFunction = name => pickSettings(new RegExp(`(?:export )?(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\r?\\n\\}`));

function createStagedSettings({ setDe1Settings, setReaSettings = async () => {}, getDe1Settings = async () => null }) {
    return new Function(
        'setDe1Settings', 'setReaSettings', 'getDe1Settings',
        `const settingsCache = { rea: null, de1: null, de1Advanced: null, workflow: null };
         const activeSettingsCategory = null;
         const saveSettingsBackup = async () => {};
         const setDe1AdvancedSettings = async () => {};
         const getDe1AdvancedSettings = async () => null;
         const readUserMachineSettings = async () => null;
         const writeUserMachineSettings = async () => {};
         const adoptFromMachine = () => null;
         const rejectedWrites = () => [];
         const shouldInvalidateScaleInfoAfterWrite = () => false;
         const logger = { warn() {} };
         ${pickSettings(/const noChanges = [^\n]+\nlet pendingChanges = [^\n]+\nlet savedSincePreload = [^\n]+/)}
         ${['mergeStagedOverFetched', 'withoutSentChanges', 'addSavedChanges', 'withSavedChanges', 'withLocalChanges',
        'flushPendingChanges', 'updateReaSetting', 'updateDe1Setting', 'syncMachineSettingsRecord'].map(pickFunction).join('\n')}
         return { settingsCache, flushPendingChanges, updateReaSetting, updateDe1Setting, withLocalChanges, pending: () => pendingChanges };`,
    )(setDe1Settings, setReaSettings, getDe1Settings);
}

test('a preload that began before a save cannot put the old value back', async () => {
    const settings = createStagedSettings({ setDe1Settings: async () => {} });
    settings.updateDe1Setting('fan', 45);
    await settings.flushPendingChanges();
    assert.deepEqual(settings.pending().de1, {});
    assert.deepEqual(settings.withLocalChanges('de1', { fan: 40, usb: true }), { fan: 45, usb: true });
});

test('the read-back after a save wins over what was asked for', async () => {
    const settings = createStagedSettings({ setDe1Settings: async () => {}, getDe1Settings: async () => ({ fan: 40 }) });
    settings.updateDe1Setting('fan', 45);
    await settings.flushPendingChanges();
    assert.equal(settings.settingsCache.de1.fan, 40);
    assert.equal(settings.withLocalChanges('de1', { fan: 38 }).fan, 40);
});

test('an edit made while a save is on the wire stays staged and shown', async () => {
    let finish;
    const settings = createStagedSettings({
        setDe1Settings: () => new Promise(resolve => { finish = resolve; }),
        getDe1Settings: async () => ({ fan: 45 }),
    });
    settings.updateDe1Setting('fan', 45);
    const save = settings.flushPendingChanges();
    settings.updateDe1Setting('fan', 50);
    finish();
    await save;
    assert.deepEqual(settings.pending().de1, { fan: 50 });
    assert.equal(settings.settingsCache.de1.fan, 50);
});

test('a failed save keeps the edit staged', async () => {
    const settings = createStagedSettings({ setDe1Settings: async () => { throw new Error('offline'); } });
    settings.updateDe1Setting('fan', 45);
    await assert.rejects(settings.flushPendingChanges(), /offline/);
    assert.deepEqual(settings.pending().de1, { fan: 45 });
});

test('staging an edit leaves the shared fetched object alone, so Cancel really discards it', () => {
    const settings = createStagedSettings({ setDe1Settings: async () => {} });
    const fetched = { nightModeEnabled: false };
    settings.settingsCache.rea = fetched;
    settings.updateReaSetting('nightModeEnabled', true);
    assert.equal(settings.settingsCache.rea.nightModeEnabled, true);
    assert.equal(fetched.nightModeEnabled, false);
});

test('a lighting write that fails is reported to the caller, never as saved', async () => {
    const put = setLedStrip => new Function('setLedStrip',
        `let ledPutTimer = null; let ledCommitted = 'old';
         let ledState = { frontStrip: { awake: '1', sleeping: '2' }, backStrip: { awake: '3', sleeping: '4' } };
         const ledEnqueue = op => Promise.resolve().then(op);
         ${pickFunction('ledPutPalette')}
         return ledPutPalette;`)(setLedStrip)();
    await assert.rejects(put(async () => { throw new Error('offline'); }), /offline/);
    assert.equal(JSON.parse(await put(async () => {})).frontSwitch.awake, '1');
});

function createSteamSettings(sharedValues, workflowSteam) {
    const source = pickSettings(/window\.setSteamHeaterOn = function\(on\) \{[\s\S]*?\n    \};/);
    return new Function(
        'sharedValues', 'workflowSteam', 'steamOnPatch', 'steamOffPatch', 'chosenSteamDuration',
        `const STEAM_TEMP_LAST_VALUE_KEY = 'temp', STEAM_DURATION_LAST_VALUE_KEY = 'duration', STEAM_FLOW_LAST_VALUE_KEY = 'flow', MILK_STOP_LAST_VALUE_KEY = 'milk';
         const window = {}, activeSettingsCategory = null, isNum = Number.isFinite;
         const settingsCache = { workflow: { steamSettings: workflowSteam } };
         const profileSaves = [], recorded = {};
         const saveContextToActiveProfile = fields => profileSaves.push(fields);
         const recordSavedValue = (key, value) => { recorded[key] = value; };
         const readSharedValue = async key => sharedValues[key];
         const updateWorkflow = async () => {}, withMilkModeDuration = async patch => patch;
         const saveSettingsBackup = () => {};
         ${pickSettings(/const noChanges = [^\n]+\nlet pendingChanges = [^\n]+\nlet savedSincePreload = [^\n]+/)}
         ${pickSettings(/let lastEnabledSteamCalibTemp = [^\n]+\nlet lastEnabledSteamDuration = [^\n]+\nlet rememberedSteamSeeded = [^\n]+/)}
         ${['mergeStagedOverFetched', 'withoutSentChanges', 'addSavedChanges', 'stageWorkflowField', 'updateSteamSetting',
        'updateSteamFlowSetting', 'forgetRememberedSteamValues', 'seedRememberedSteamValues', 'flushPendingChanges'].map(pickFunction).join('\n')}
         ${source}
         return { settingsCache, profileSaves, recorded, setSteamHeaterOn: window.setSteamHeaterOn, updateSteamSetting, updateSteamFlowSetting,
             flushPendingChanges, pending: () => pendingChanges,
             openPage: () => { forgetRememberedSteamValues(); return seedRememberedSteamValues(); } };`,
    )(sharedValues, workflowSteam, steamOnPatch, steamOffPatch, chosenSteamDuration);
}

test('a steam flow set in Settings is saved to the active profile, the Milk mode time limit is not', async () => {
    const settings = createSteamSettings({ temp: 150, duration: 30 }, { targetTemperature: 150, duration: 30, flow: 0.8 });
    settings.updateSteamSetting('duration', 45);
    settings.updateSteamFlowSetting(1.2);
    await settings.flushPendingChanges();
    assert.deepEqual(settings.profileSaves, [{ targetSteamFlow: 1.2 }]);
    assert.deepEqual(settings.recorded, { duration: 45, flow: 1.2 });
    assert.deepEqual(settings.pending().profile, {});
});

test('switching the heater off and on does not change the active profile', async () => {
    const settings = createSteamSettings({ temp: 150, duration: 30 }, { targetTemperature: 150, duration: 30, flow: 0.8 });
    await settings.openPage();
    settings.setSteamHeaterOn(false);
    settings.setSteamHeaterOn(true);
    await settings.flushPendingChanges();
    assert.deepEqual(settings.profileSaves, []);
});

test('the heater switch returns to the values set since Settings was last open', async () => {
    const shared = { temp: 150, duration: 30 };
    const settings = createSteamSettings(shared, { targetTemperature: 150, duration: 30, flow: 0.8 });
    await settings.openPage();
    settings.setSteamHeaterOn(false);
    settings.setSteamHeaterOn(true);
    Object.assign(shared, { temp: 160, duration: 45 });
    settings.settingsCache.workflow.steamSettings = { targetTemperature: 0, duration: 0, flow: 0.8 };
    await settings.openPage();
    settings.setSteamHeaterOn(true);
    assert.deepEqual(settings.settingsCache.workflow.steamSettings, { targetTemperature: 160, duration: 45, flow: 0.8 });
});

test('the heater switch ignores the time Milk mode raised', async () => {
    const settings = createSteamSettings({ temp: 150, duration: 30 },
        { targetTemperature: 150, duration: 120, flow: 0.8, stopAtTemperature: 60 });
    await settings.openPage();
    settings.setSteamHeaterOn(false);
    settings.setSteamHeaterOn(true);
    assert.equal(settings.settingsCache.workflow.steamSettings.duration, 30);
});
