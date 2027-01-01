import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shotDetailRows, pickDialInRecommendation, dialInRecommendationRows, E64_PLUGIN_ID } from '../src/modules/shot-details.js';
import { findAssistedDialInPlugin } from '../src/modules/assisted-dialin.js';

const historySrc = readFileSync(new URL('../src/modules/history.js', import.meta.url), 'utf8');
const apiSrc = readFileSync(new URL('../src/modules/api.js', import.meta.url), 'utf8');

const shot = context => ({ id: 's1', workflow: { context } });

test('shot details: coffee, grinder, setting and the E64 last grind from the workflow snapshot', () => {
    assert.deepEqual(shotDetailRows(shot({
        coffeeRoaster: 'Square Mile', coffeeName: 'Red Brick',
        grinderModel: 'Mahlkönig E64 WS', grinderBurrs: '64 mm steel', grinderSetting: '83',
        extras: { [E64_PLUGIN_ID]: { displayedSetting: '83', unit: 'µm', lastGrind: { completedAt: 'x', targetWeightGr: 18, resultWeightGr: 18.14, motorRunTimeMs: 6240, mode: 'GbW' } } },
    })), [
        { label: 'Coffee', value: 'Square Mile · Red Brick' },
        { label: 'Grinder', value: 'Mahlkönig E64 WS · 64 mm steel' },
        { label: 'Grind setting', value: '83' },
        { label: 'Last grind', value: '18.1 g / 18 g · 6.2 s · GbW' },
    ]);
});

test('shot details: the grinder display shows only where it differs from the recorded setting', () => {
    const rows = shotDetailRows(shot({ grinderSetting: '12', extras: { [E64_PLUGIN_ID]: { displayedSetting: '83', unit: 'µm', lastGrind: { resultWeightGr: 17.5 } } } }));
    assert.deepEqual(rows, [
        { label: 'Grind setting', value: '12' },
        { label: 'Grinder display', value: '83 µm' },
        { label: 'Last grind', value: '17.5 g' },
    ]);
});

test('shot details: nothing recorded is no rows, never "undefined"', () => {
    for (const s of [shot({}), {}, null, shot({ coffeeName: '  ', extras: { [E64_PLUGIN_ID]: { lastGrind: {} } } })]) {
        assert.deepEqual(shotDetailRows(s), [], JSON.stringify(s));
    }
    assert.deepEqual(shotDetailRows({ workflow: { grinderData: { setting: 4.5 } } }), [{ label: 'Grind setting', value: '4.5' }]);
});

// The stored record dial-in 0.8.0 keeps per shot (cleanRecommendation in its plugin.js).
const stored = {
    computedAt: '2026-11-23T08:01:00.000Z', trigger: 'shotStored', status: 'suggestion', direction: 'finer',
    currentSetting: '500', proposedSetting: 495, proposedPreset: null, settingUnit: 'µm',
    lastShotTimeSec: 23, targetTimeSec: 28, grinderId: 'g1',
    message: 'Next shot: grind 5 µm finer (500 → 495); last shot 23 s vs target 28 s.',
};

test('dial-in 0.8.0: shotId, shotIds and latest answers are all read for the shot', () => {
    assert.equal(pickDialInRecommendation({ shotId: 's1', recommendation: stored }, 's1'), stored);
    assert.equal(pickDialInRecommendation({ shotId: 's1', recommendation: null }, 's1'), null, 'no recommendation kept for this shot');
    assert.equal(pickDialInRecommendation({ shotId: 's2', recommendation: stored }, 's1'), null, 'an answer for another shot');
    assert.equal(pickDialInRecommendation({ recommendations: { s0: null, s1: stored } }, 's1'), stored);
    assert.equal(pickDialInRecommendation({ recommendations: { s1: null } }, 's1'), null);
    assert.equal(pickDialInRecommendation({ latest: [{ shotId: 's0', recommendation: { ...stored, status: 'abstain' } }, { shotId: 's1', recommendation: stored }] }, 's1'), stored);
    assert.equal(pickDialInRecommendation([{ shotId: 's1', ...stored }], 's1').status, 'suggestion');
    assert.equal(pickDialInRecommendation(stored, 's1'), stored, 'a bare entry');
    for (const body of [null, {}, { latest: [] }, { error: 'shotId is invalid' }, 'html']) assert.equal(pickDialInRecommendation(body, 's1'), null);
});

test('dial-in rows: the next grind, then the plugin\'s own message', () => {
    assert.deepEqual(dialInRecommendationRows(stored), [
        { label: 'Suggested grind', value: '495 µm (finer)', translate: false },
        { label: '', value: stored.message },
    ]);
    assert.deepEqual(dialInRecommendationRows({ ...stored, proposedSetting: null, proposedPreset: 'B', message: 'Next shot: grind finer, preset B.' }), [
        { label: 'Suggested grind', value: 'B (finer)', translate: false },
        { label: '', value: 'Next shot: grind finer, preset B.' },
    ]);
    assert.deepEqual(dialInRecommendationRows({ status: 'abstain', message: 'No grind change suggested yet: more feedback is needed.' }), [
        { label: 'Suggested grind', value: 'No recommendation', translate: true },
        { label: '', value: 'No grind change suggested yet: more feedback is needed.' },
    ]);
    assert.deepEqual(dialInRecommendationRows({ status: 'suggestion', message: 'Balanced: keep the setting.' }), [
        { label: 'Suggested grind', value: 'Balanced: keep the setting.', translate: false },
    ]);
    assert.deepEqual(dialInRecommendationRows({ status: 'recommendation', grinderSetting: '12', settingUnit: 'clicks', warnings: ['History scan is bounded'] }), [
        { label: 'Recommended grind', value: '12 clicks', translate: false },
        { label: '', value: 'History scan is bounded' },
    ]);
    assert.deepEqual(dialInRecommendationRows({ status: 'suggestion' }), []);
    assert.deepEqual(dialInRecommendationRows(null), []);
});

test('shot details: the advice the shot was brewed with, from the workflow snapshot', () => {
    assert.deepEqual(shotDetailRows(shot({ extras: { 'assisted-dialin.reaplugin': { recommendation: { afterShotId: 's0', ...stored } } } })), [
        { label: 'Advice before this shot', value: stored.message },
    ]);
});

function liftOpenCurrentShotDetails() {
    const start = historySrc.indexOf('let detailsOpenRequest = 0;');
    const end = historySrc.indexOf('\nfunction setupHistoryLongPress()', start);
    assert.ok(start > 0 && end > start, 'openCurrentShotDetails found');
    return historySrc.slice(start, end)
        .replace(/const \{ openShotDetails \} = await import\('\.\/shot-details-dialog\.js'\);/, 'const { openShotDetails } = await loadShotDetailsDialog();');
}

const DIALIN_PLUGIN = {
    id: 'assisted-dialin.reaplugin',
    loaded: true,
    api: [{ type: 'http', id: 'ui' }],
};

function createOpenCurrentShotDetails({
    shots, currentShotIndex, dialInAvailable = false,
    getPlugins: getPluginsImpl = () => null,
    getDialInRecommendation: getDialInImpl,
    recommendationBody,
    loadShotDetailsDialog: loader,
}) {
    const calls = { dialIn: [], opened: [], pluginChecks: [], toasts: [] };
    const openShotDetails = async (title, rows, laterRows) => {
        calls.opened.push({ title, rows, laterRows });
    };
    const getPlugins = async () => {
        calls.pluginChecks.push(true);
        return getPluginsImpl();
    };
    const loadShotDetailsDialog = loader || (async () => ({ openShotDetails }));
    const fn = new Function(
        'shots', 'currentShotIndex', 'dialInAvailable', 'getPlugins', 'findAssistedDialInPlugin',
        'getDialInRecommendation', 'shotDetailRows', 'pickDialInRecommendation', 'dialInRecommendationRows',
        'loadShotDetailsDialog', 'showToast', 'getTranslation',
        `${liftOpenCurrentShotDetails()}\nreturn { openCurrentShotDetails, setCurrentShotIndex: value => { currentShotIndex = value; } };`,
    );
    const { openCurrentShotDetails: open, setCurrentShotIndex } = fn(
        shots, currentShotIndex, dialInAvailable, getPlugins, findAssistedDialInPlugin,
        getDialInImpl || (async id => { calls.dialIn.push(id); return recommendationBody; }),
        shotDetailRows, pickDialInRecommendation, dialInRecommendationRows,
        loadShotDetailsDialog,
        (...args) => calls.toasts.push(args),
        key => key,
    );
    return { open, calls, setCurrentShotIndex };
}

async function runOpenCurrentShotDetails(options) {
    const { open, calls } = createOpenCurrentShotDetails(options);
    await open();
    return calls;
}

test('shot details: the menu entry and the DYE2-off tap both open it', () => {
    const menuAt = historySrc.indexOf("label: getTranslation('Shot details')");
    assert.ok(menuAt > 0, 'Shot details is in the history long-press menu');
    assert.match(historySrc.slice(menuAt, menuAt + 220), /openCurrentShotDetails\(\)/);
    assert.match(historySrc, /isDye2Enabled\(\) \? openShotInDye2\(\) : openCurrentShotDetails\(\)/);
});

test('shot details: opens with the recorded rows and adds the dial-in answer when the plugin is loaded', async () => {
    const s = { id: 's1', workflow: { context: { coffeeName: 'Red Brick', grinderSetting: '12' } } };
    const calls = await runOpenCurrentShotDetails({
        shots: [s], currentShotIndex: 0, dialInAvailable: true,
        getPlugins: () => [DIALIN_PLUGIN],
        recommendationBody: { shotId: 's1', recommendation: stored },
    });
    assert.deepEqual(calls.dialIn, ['s1']);
    assert.equal(calls.opened.length, 1);
    assert.equal(calls.opened[0].title, 'Shot details');
    assert.deepEqual(calls.opened[0].rows, [
        { label: 'Coffee', value: 'Red Brick' },
        { label: 'Grind setting', value: '12' },
    ]);
    assert.deepEqual(await calls.opened[0].laterRows, dialInRecommendationRows(stored));

    const withoutPlugin = await runOpenCurrentShotDetails({
        shots: [s], currentShotIndex: 0, dialInAvailable: false,
        getPlugins: () => [], recommendationBody: null,
    });
    assert.deepEqual(withoutPlugin.dialIn, [], 'no request when the plugin is no longer loaded');
    assert.deepEqual(await withoutPlugin.opened[0].laterRows, []);
});

test('shot details: recorded rows open immediately and plugin availability is rechecked before requesting advice', async () => {
    let resolvePlugins;
    const pluginsPending = new Promise(resolve => { resolvePlugins = resolve; });
    const s = { id: 's1', workflow: { context: { coffeeName: 'Red Brick' } } };
    const h = createOpenCurrentShotDetails({
        shots: [s], currentShotIndex: 0, dialInAvailable: false,
        getPlugins: () => pluginsPending,
        recommendationBody: { shotId: 's1', recommendation: stored },
    });
    await h.open();
    assert.equal(h.calls.opened.length, 1, 'the recorded details dialog opens while plugin discovery is pending');
    assert.deepEqual(h.calls.opened[0].rows, [{ label: 'Coffee', value: 'Red Brick' }]);
    assert.deepEqual(h.calls.dialIn, [], 'the recommendation is not requested before the plugin check resolves');

    resolvePlugins([DIALIN_PLUGIN]);
    assert.deepEqual(await h.calls.opened[0].laterRows, dialInRecommendationRows(stored));
    assert.deepEqual(h.calls.dialIn, ['s1'], 'an initially missed plugin is picked up when enabled later');

    const disabled = await runOpenCurrentShotDetails({
        shots: [s], currentShotIndex: 0, dialInAvailable: true,
        getPlugins: () => [],
        recommendationBody: { shotId: 's1', recommendation: stored },
    });
    assert.equal(disabled.pluginChecks.length, 1, 'cached availability does not skip the recheck');
    assert.deepEqual(disabled.dialIn, [], 'advice is skipped when the plugin was disabled after startup');
    assert.deepEqual(await disabled.opened[0].laterRows, []);

    const offline = await runOpenCurrentShotDetails({
        shots: [s], currentShotIndex: 0, dialInAvailable: false,
        getPlugins: () => Promise.reject(new Error('offline')),
        recommendationBody: null,
    });
    assert.equal(offline.opened.length, 1, 'details still open when plugin discovery fails');
    assert.deepEqual(await offline.opened[0].laterRows, []);
});

test('shot details: no shot on screen says so instead of opening an empty dialog', async () => {
    const calls = await runOpenCurrentShotDetails({ shots: [], currentShotIndex: -1, dialInAvailable: false });
    assert.equal(calls.opened.length, 0);
    assert.deepEqual(calls.toasts, [['No shot selected', 2400, 'warning']]);
});

const dialogSrc = readFileSync(new URL('../src/modules/shot-details-dialog.js', import.meta.url), 'utf8');

class FakeElement extends EventTarget {
    constructor(tag) {
        super();
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.className = '';
        this.textContent = '';
        this.isConnected = false;
        this.open = false;
    }
    setAttribute(name, value) { this.attrs[name] = value; }
    appendChild(child) {
        this.children.push(child);
        child.parentNode = this;
        child.isConnected = true;
        return child;
    }
    replaceChildren(...children) {
        this.children = children;
        for (const child of children) {
            child.parentNode = this;
            child.isConnected = true;
        }
    }
    remove() {
        this.isConnected = false;
        this.removed = true;
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    }
    showModal() {
        assert.equal(this.isConnected, true, 'must not open a detached dialog');
        this.open = true;
        this.showCalls = (this.showCalls || 0) + 1;
    }
    close() {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event('close'));
    }
    focus() { this.focused = true; }
    querySelector(selector) { return this.nodes?.[selector]; }
    set innerHTML(_) {
        this.nodes = {
            '.shot-details-title': new FakeElement('h2'),
            '[data-label]': new FakeElement('span'),
            '.shot-details-close': new FakeElement('button'),
            '.shot-details-list': new FakeElement('dl'),
        };
    }
}

function makeFakeDom() {
    const dialogs = [];
    const body = new FakeElement('body');
    body.isConnected = true;
    const opener = new FakeElement('button');
    opener.isConnected = true;
    const document = {
        body,
        activeElement: opener,
        createElement(tag) {
            const element = new FakeElement(tag);
            if (tag === 'dialog') dialogs.push(element);
            return element;
        },
    };
    return { document, body, dialogs };
}

function createShotDetailsDialogModule({ document, loadStyle = () => Promise.resolve(), getTranslation = key => key }) {
    const source = dialogSrc
        .replace(/^import .*;\n/gm, '')
        .replace("loadStyle(new URL('../css/shot-details.css', import.meta.url).href)", "loadStyle('shot-details.css')")
        .replace('export async function openShotDetails', 'async function openShotDetails');
    return new Function('document', 'loadStyle', 'getTranslation',
        `${source}\nreturn { openShotDetails };`)(document, loadStyle, getTranslation);
}

test('shot details dialog: repeated taps while the stylesheet loads open one modal for the latest request', async () => {
    let resolveStyle;
    const stylePending = new Promise(resolve => { resolveStyle = resolve; });
    const { document, body, dialogs } = makeFakeDom();
    const { openShotDetails } = createShotDetailsDialogModule({ document, loadStyle: () => stylePending });

    const first = openShotDetails('Shot details', [{ label: 'Coffee', value: 'First' }]);
    const second = openShotDetails('Shot details', [{ label: 'Coffee', value: 'Second' }]);
    assert.equal(dialogs.length, 0, 'no dialog before the stylesheet arrives');

    resolveStyle();
    const [superseded, dialog] = await Promise.all([first, second]);
    assert.equal(superseded, null, 'the older pending request is discarded');
    assert.equal(dialogs.length, 1);
    assert.equal(dialog.showCalls, 1, 'showModal is called once');
    assert.equal(body.children.filter(child => child === dialog).length, 1);
    assert.equal(dialog.querySelector('.shot-details-title').textContent, 'Shot details');
    assert.equal(dialog.querySelector('.shot-details-list').children[1].textContent, 'Second');

    const reused = await openShotDetails('Shot details', [{ label: 'Coffee', value: 'Updated' }], null, () => true);
    assert.equal(reused, dialog, 'an already-open dialog is reused');
    assert.equal(dialogs.length, 1);
    assert.equal(dialog.querySelector('.shot-details-list').children[1].textContent, 'Updated');

    dialog.querySelector('.shot-details-close').dispatchEvent(new Event('click'));
    assert.equal(dialog.isConnected, false);
    assert.equal(dialog.open, false);
    assert.equal(body.children.length, 0, 'closing removes the only dialog');

    const reopened = await openShotDetails('Shot details', []);
    assert.notEqual(reopened, dialog, 'a later tap opens a fresh dialog');
    assert.equal(reopened.showCalls, 1);
    assert.equal(body.children.length, 1);
});

test('shot details dialog: selection change during the stylesheet wait discards the stale open', async () => {
    let resolveStyle;
    const stylePending = new Promise(resolve => { resolveStyle = resolve; });
    let selectedShot = 's1';
    const { document, dialogs } = makeFakeDom();
    const { openShotDetails } = createShotDetailsDialogModule({ document, loadStyle: () => stylePending });

    const stale = openShotDetails('Shot details', [{ label: 'Coffee', value: 'First' }], null, () => selectedShot === 's1');
    selectedShot = 's2';
    resolveStyle();
    assert.equal(await stale, null);
    assert.equal(dialogs.length, 0, 'the previous shot\'s dialog is not created');

    const current = await openShotDetails('Shot details', [{ label: 'Coffee', value: 'Second' }], null, () => selectedShot === 's2');
    assert.ok(current);
    assert.equal(dialogs.length, 1);
    assert.equal(current.querySelector('.shot-details-list').children[1].textContent, 'Second');
});

test('shot details dialog: two rapid taps for different shots while stylesheet pending open only the latest', async () => {
    let resolveStyle;
    const stylePending = new Promise(resolve => { resolveStyle = resolve; });
    let selectedShot = 's1';
    const { document, dialogs } = makeFakeDom();
    const { openShotDetails } = createShotDetailsDialogModule({ document, loadStyle: () => stylePending });

    const first = openShotDetails('Shot details', [{ label: 'Coffee', value: 'First' }], null, () => selectedShot === 's1');
    selectedShot = 's2';
    const second = openShotDetails('Shot details', [{ label: 'Coffee', value: 'Second' }], null, () => selectedShot === 's2');
    resolveStyle();
    const [superseded, dialog] = await Promise.all([first, second]);
    assert.equal(superseded, null);
    assert.equal(dialogs.length, 1);
    assert.equal(dialog.querySelector('.shot-details-list').children[1].textContent, 'Second');
});

test('shot details: rapid taps while the dynamic import is pending open one dialog', async () => {
    const { document, body, dialogs } = makeFakeDom();
    const dialogModule = createShotDetailsDialogModule({ document });
    let resolveImport;
    const importPending = new Promise(resolve => { resolveImport = resolve; });
    const s = { id: 's1', workflow: { context: { coffeeName: 'Red Brick' } } };
    const h = createOpenCurrentShotDetails({
        shots: [s], currentShotIndex: 0, dialInAvailable: false,
        getPlugins: () => [DIALIN_PLUGIN],
        recommendationBody: { shotId: 's1', recommendation: stored },
        loadShotDetailsDialog: () => importPending.then(() => dialogModule),
    });

    const first = h.open();
    const second = h.open();
    assert.equal(dialogs.length, 0, 'both taps wait on the import');
    resolveImport();
    await Promise.all([first, second]);
    assert.equal(dialogs.length, 1, 'only one modal is created');
    assert.equal(dialogs[0].showCalls, 1);
    assert.equal(body.children.length, 1);
});

test('shot details: rapid taps for different shots while import is pending open only the latest shot', async () => {
    const { document, body, dialogs } = makeFakeDom();
    const dialogModule = createShotDetailsDialogModule({ document });
    let resolveImport;
    const importPending = new Promise(resolve => { resolveImport = resolve; });
    const firstShot = { id: 's1', workflow: { context: { coffeeName: 'First' } } };
    const secondShot = { id: 's2', workflow: { context: { coffeeName: 'Second' } } };
    const h = createOpenCurrentShotDetails({
        shots: [firstShot, secondShot], currentShotIndex: 0, dialInAvailable: false,
        getPlugins: () => [],
        loadShotDetailsDialog: () => importPending.then(() => dialogModule),
    });

    const first = h.open();
    h.setCurrentShotIndex(1);
    const second = h.open();
    assert.equal(dialogs.length, 0, 'both taps wait on the import');
    resolveImport();
    await Promise.all([first, second]);
    assert.equal(dialogs.length, 1, 'only the latest shot modal is created');
    assert.equal(dialogs[0].showCalls, 1);
    assert.equal(body.children.length, 1);
    assert.equal(dialogs[0].querySelector('.shot-details-list').children[1].textContent, 'Second');
});

test('shot details: selection change while import is pending suppresses the stale dialog', async () => {
    const { document, dialogs } = makeFakeDom();
    const dialogModule = createShotDetailsDialogModule({ document });
    let resolveImport;
    const importPending = new Promise(resolve => { resolveImport = resolve; });
    const firstShot = { id: 's1', workflow: { context: { coffeeName: 'First' } } };
    const secondShot = { id: 's2', workflow: { context: { coffeeName: 'Second' } } };
    const h = createOpenCurrentShotDetails({
        shots: [firstShot, secondShot], currentShotIndex: 0, dialInAvailable: false,
        getPlugins: () => [],
        loadShotDetailsDialog: () => importPending.then(() => dialogModule),
    });

    const stale = h.open();
    h.setCurrentShotIndex(1);
    resolveImport();
    await stale;
    assert.equal(dialogs.length, 0, 'the previous shot is no longer selected');

    await h.open();
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].querySelector('.shot-details-list').children[1].textContent, 'Second');
});

test('dial-in recommendation request: shotId query, 404 or network failure adds nothing', async () => {
    const pick = apiSrc.match(/export async function getDialInRecommendation\(shotId\) \{[\s\S]*?\n\}/);
    assert.ok(pick, 'getDialInRecommendation found in api.js');
    const make = fetch => new Function('fetch', 'API_BASE_URL', 'logger', `${pick[0].replace('export ', '')}; return getDialInRecommendation;`)(
        fetch, 'http://decaid/api/v1', { debug() {} },
    );
    const seen = [];
    const ok = make(async url => { seen.push(url); return { ok: true, json: async () => ({ shotId: 's/1', recommendation: stored }) }; });
    assert.deepEqual(await ok('s/1'), { shotId: 's/1', recommendation: stored });
    assert.deepEqual(seen, ['http://decaid/api/v1/plugins/assisted-dialin.reaplugin/recommendations?shotId=s%2F1']);
    assert.equal(await make(async () => ({ ok: false, status: 404 }))('s/1'), null);
    assert.equal(await make(async () => { throw new Error('offline'); })('s/1'), null);
});
