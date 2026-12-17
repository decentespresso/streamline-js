import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
    pluginKeywords,
    pluginListKeywords,
    subcategoryMatches,
    categoryMatches,
    searchTokens,
    highlightTokens,
    textFromHtml,
    isPlaceholderRender,
} from '../src/modules/settings-search.js';

const MARK = (t) => `<mark class="bg-yellow-300 text-black">${t}</mark>`;

test('settings search highlights punctuation literally', () => {
    const cases = [
        ['Group (temperature)', '('],
        ['Value [raw]', '['],
        ['Path C:\\data', '\\'],
        ['Version 1.2', '.'],
    ];

    for (const [text, term] of cases) {
        assert.equal(highlightTokens(text, term), text.replace(term, MARK(term)));
    }
});

const source = readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8');

test('settings search keeps navigation stable and waits for explicit activation', () => {
    assert.doesNotMatch(source, /cloneNode\(/);
    assert.doesNotMatch(source, /restoreOriginalNavigation|updateNavigationWithResults/);
    assert.match(source, /dataset\.settingsSearchResults/);
    assert.match(source, /setTimeout\(\(\) => renderResults\(searchTerm\), 125\)/);
    assert.match(source, /event\.key !== 'Enter'/);
});

// The settings nav only knows page names, so searching for a setting used to
// require knowing which page holds it. Plugin name, description and manifest
// setting declarations (GET /plugins) are folded in as keywords -- the case that
// motivated this is typing "upload" and reaching the Visualizer plugin's
// AutoUpload setting.

const visualizer = {
    id: 'visualizer.reaplugin',
    name: 'Visualizer upload',
    description: 'Uploads the latest shot to Visualizer',
    settings: {
        Username: { type: 'string', description: 'Visualiser username' },
        Password: { type: 'string', secure: true, description: 'Visualiser password' },
        AutoUpload: { type: 'boolean', description: 'Upload shots automatically' },
        LengthThreshold: { type: 'number', description: 'Only upload shots longer than the threshold' },
    },
};

test('a plugin indexes its name, description and id', () => {
    const kw = pluginKeywords(visualizer);
    assert.ok(kw.includes('visualizer upload'));
    assert.ok(kw.includes('uploads the latest shot'));
    assert.ok(kw.includes('visualizer.reaplugin'));
});

test('setting names and their descriptions are indexed', () => {
    const kw = pluginKeywords(visualizer);
    assert.ok(kw.includes('autoupload'));
    assert.ok(kw.includes('threshold'));
    assert.ok(kw.includes('visualiser password'));
});

test('hidden fields do not send search users to controls that are not on the page', () => {
    const kw = pluginKeywords({
        id: 'custom.reaplugin', name: 'Custom settings', description: 'Open the configuration page',
        settings: {
            internalReadings: { hidden: true, description: 'Serialized measurement shadow' },
            AutoUpload: { hidden: false, description: 'Upload automatically' },
        },
    });
    assert.ok(kw.includes('custom settings'));
    assert.ok(kw.includes('open the configuration page'));
    assert.ok(kw.includes('auto upload'));
    assert.doesNotMatch(kw, /internal|readings|serialized|measurement|shadow/);
});

test('a PascalCase setting name is also indexed word by word', () => {
    // Without the split, searching "upload" would miss "AutoUpload".
    assert.ok(pluginKeywords(visualizer).includes('auto upload'));
    assert.ok(pluginKeywords({ settings: { Wake_lock: {} } }).includes('wake lock'));
});

test('everything indexed is lowercase, since the search term is lowercased', () => {
    const kw = pluginKeywords(visualizer);
    assert.equal(kw, kw.toLowerCase());
});

test('a plugin with no settings or no fields at all is harmless', () => {
    assert.equal(pluginKeywords(null), '');
    assert.equal(pluginKeywords({}), '');
    assert.equal(pluginKeywords({ name: 'Bare' }), 'bare');
});

test('the Plugins page answers for every installed plugin', () => {
    const kw = pluginListKeywords([visualizer, { id: 'dye2.reaplugin', name: 'DYE2' }]);
    assert.ok(kw.includes('autoupload'));
    assert.ok(kw.includes('dye2'));
    assert.deepEqual(pluginListKeywords(null), '');
});

test('a subcategory still matches on its own name and id', () => {
    const subcat = { id: 'extention2', name: 'Plugins', settingsCategory: 'plugins' };
    assert.equal(subcategoryMatches(subcat, 'plug'), true);
    assert.equal(subcategoryMatches(subcat, 'extention'), true);
    assert.equal(subcategoryMatches(subcat, 'upload'), false);
});

test('keywords make a plugin setting reachable from the page that hosts it', () => {
    const subcat = { id: 'plugin-visualizer', name: 'Visualizer', keywords: pluginKeywords(visualizer) };
    assert.equal(subcategoryMatches(subcat, 'upload'), true);
    assert.equal(subcategoryMatches(subcat, 'threshold'), true);
    assert.equal(subcategoryMatches(subcat, 'grinder'), false);
});

test('matching is case-insensitive and an empty term matches everything', () => {
    const subcat = { id: 'plugin-visualizer', name: 'Visualizer', keywords: pluginKeywords(visualizer) };
    assert.equal(subcategoryMatches(subcat, 'UPLOAD'), true);
    assert.equal(subcategoryMatches(subcat, ''), true);
});

// ── Every search word matches, and every one gets highlighted ───────────────

test('a query is a set of words, all of which must appear', () => {
    // "shot upload" used to find nothing: no label contains that exact string.
    const subcat = { name: 'Shot Uploader', pageText: 'upload existing shot history' };
    assert.equal(subcategoryMatches(subcat, 'shot upload'), true);
    assert.equal(subcategoryMatches(subcat, 'upload shot'), true);      // order is irrelevant
    assert.equal(subcategoryMatches(subcat, 'existing history'), true); // both from page text
    assert.equal(subcategoryMatches(subcat, 'shot steam'), false);      // one word missing
});

test('an empty query matches everything', () => {
    assert.equal(subcategoryMatches({ name: 'Steam' }, ''), true);
    assert.equal(subcategoryMatches({ name: 'Steam' }, '   '), true);
    assert.equal(categoryMatches('Machine', ''), true);
    assert.deepEqual(searchTokens('  '), []);
});

test('main categories match on words too', () => {
    assert.equal(categoryMatches('Quick Adjustments', 'quick adjust'), true);
    assert.equal(categoryMatches('Quick Adjustments', 'adjustments quick'), true);
    assert.equal(categoryMatches('Quick Adjustments', 'quick steam'), false);
});

test('every search word is highlighted, wherever it lands', () => {
    assert.equal(
        highlightTokens('Upload existing shot history', 'shot upload'),
        `${MARK('Upload')} existing ${MARK('shot')} history`,
    );
});

test('highlighting never marks up the markup it just inserted', () => {
    // "mark", "black" and "bg" all occur in the <mark> tag this emits. A pass
    // per word would highlight inside the previous pass's tag and produce
    // nested garbage; one alternation over the original text cannot.
    const out = highlightTokens('Mark the black background', 'mark black bg');
    assert.equal(out, `${MARK('Mark')} the ${MARK('black')} background`);
    assert.equal((out.match(/<mark/g) || []).length, 2);
});

test('the longest word wins where two overlap', () => {
    // "temp" also occurs inside "temperature"; the longer word claims it.
    assert.equal(highlightTokens('temperature', 'temp temperature'), MARK('temperature'));
});

test('page text is read out of the rendered HTML, minus tags and scripts', () => {
    const html = `<div class="flex"><p data-i18n-key="Upload existing shot history">Upload existing shot history</p>
        <script>const secret = 1;</script><style>.a{color:red}</style>
        <span>Sends&nbsp;shots &amp; more</span></div>`;
    const text = textFromHtml(html);
    assert.equal(text, 'upload existing shot history sends shots & more');
    assert.ok(!text.includes('secret'));   // script bodies are not searchable words
    assert.ok(!text.includes('color'));    // nor are stylesheets
    assert.ok(!text.includes('div'));      // nor tag names
});

test('page text makes on-screen copy findable', () => {
    // The motivating case: "history" appears only in the toggle's subtitle.
    const subcat = {
        name: 'Shot Uploader',
        settingsCategory: 'shotupload',
        pageText: textFromHtml('<p>Upload existing shot history, a few at a time while the machine is idle.</p>'),
    };
    assert.equal(subcategoryMatches(subcat, 'history'), true);
    assert.equal(subcategoryMatches(subcat, 'idle machine'), true);
    assert.equal(subcategoryMatches({ name: 'Shot Uploader' }, 'history'), false);
});

test('Bengle-only page text waits for the model and other machines never render it', () => {
    const settingsSource = readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8');
    const start = settingsSource.indexOf('function indexSettingsPageText()');
    const source = settingsSource.slice(start, settingsSource.indexOf('\n}\n', start) + 2);
    const settingsTree = { calibration: { subcategories: [
        { id: 'general', settingsCategory: 'general' },
        { id: 'loadcell', settingsCategory: 'calib_loadcell', bengleOnly: true },
    ] } };
    const rendered = [];
    let bengle = false;
    let placeholder = false;
    const indexSettingsPageText = new Function(
        'settingsTree', 'isBengleMachine', 'textFromHtml', 'settingLabelsFromHtml', 'isPlaceholderRender', 'renderSettingsContent', 'logger',
        `${source}\nreturn indexSettingsPageText;`,
    )(settingsTree, () => bengle, textFromHtml, () => [], isPlaceholderRender, (category) => {
        rendered.push(category);
        return placeholder ? `<div role="status">Loading settings...</div>` : `<p>${category} text</p>`;
    }, { debug() {} });

    indexSettingsPageText();
    indexSettingsPageText();
    assert.deepEqual(rendered, ['general']);

    // A page whose machine state has not arrived yet renders its loading
    // placeholder: indexed as nothing, and retried on the next pass.
    bengle = true;
    placeholder = true;
    indexSettingsPageText();
    assert.deepEqual(rendered, ['general', 'calib_loadcell']);
    assert.equal(settingsTree.calibration.subcategories[1].pageText, undefined);

    placeholder = false;
    indexSettingsPageText();
    assert.deepEqual(rendered, ['general', 'calib_loadcell', 'calib_loadcell']);
    assert.equal(settingsTree.calibration.subcategories[1].pageText, 'calib_loadcell text');

    assert.match(settingsSource, /preloadSettings\(\)\.then\(\(\) => \{\s*if \(document\.getElementById\('settings-search'\)\) indexSettingsPageText\(\);/);
});

test('a loading or error page is never indexed as its own vocabulary', () => {
    const loading = '<div role="status" aria-busy="true"><p>Cup Warmer</p><div>Loading settings...</div></div>';
    const error = '<div role="alert"><p>Cup Warmer</p><div>Failed to load settings: offline</div></div>';
    assert.equal(isPlaceholderRender(loading), true);
    assert.equal(isPlaceholderRender(error), true);
    // The real page carries no landmark role, so it indexes normally.
    assert.equal(isPlaceholderRender('<div class="flex"><p>Pre-warm before wake-up</p></div>'), false);
    assert.equal(isPlaceholderRender(''), false);
    assert.equal(isPlaceholderRender(null), false);
});

test('search ignores accents and finds pages by their aliases', async () => {
    const { foldText } = await import('../src/modules/settings-search.js');
    assert.equal(foldText('Café Crème'), 'cafe creme');
    assert.ok(subcategoryMatches({ name: 'Temperature', settingsCategory: 'tempunit' }, 'fahrenheit'));
    assert.ok(subcategoryMatches({ name: 'Shot control', settingsCategory: 'flowmultiplier' }, 'Look-ahead'));
    assert.ok(subcategoryMatches({ name: 'Température' }, 'temperature'));
    assert.ok(!subcategoryMatches({ name: 'Flush', settingsCategory: 'flush' }, 'fahrenheit'));
});

test('subnav summaries show the value each page holds, or nothing', async () => {
    const { subcategorySummary } = await import('../src/settings/nav-markers.js');
    const formatTemp = (celsius, digits) => `${celsius.toFixed(digits)}°c`;
    const options = { formatTemp, translate: (text) => `t:${text}` };
    const sources = {
        de1: { flushTemp: 92.4, tankTemp: 40 },
        workflow: { steamSettings: { targetTemperature: 160 }, hotWaterData: { targetTemperature: 75 } },
    };
    assert.equal(subcategorySummary('steam', sources, options), '160°c');
    assert.equal(subcategorySummary('steam', { workflow: { steamSettings: { targetTemperature: 0 } } }, options), 't:Off');
    assert.equal(subcategorySummary('hotwater', sources, options), '75°c');
    assert.equal(subcategorySummary('flush', sources, options), '92°c');
    assert.equal(subcategorySummary('watertank', sources, options), '40°c');
    assert.equal(subcategorySummary('tempunit', {}, { ...options, tempUnit: 'F' }), '°F');
    assert.equal(subcategorySummary('flowmultiplier', { rea: { weightFlowMultiplier: 0.3, volumeFlowMultiplier: 0.1 } }, options), '0.3, 0.1');
    assert.equal(subcategorySummary('flowmultiplier', { rea: { weightFlowMultiplier: 0.3 } }, options), null);
    assert.equal(subcategorySummary('steam', {}, options), null);
    assert.equal(subcategorySummary('flush', { de1: {} }, options), null);
    assert.equal(subcategorySummary('theme', sources, options), null);
});

test('on/off pages summarise as On or Off in the current language', async () => {
    const { subcategorySummary } = await import('../src/settings/nav-markers.js');
    const translate = (text) => ({ on: 'an', Off: 'Aus' })[text] ?? text;
    const toggles = { sounds: true, wakelock: false };
    assert.equal(subcategorySummary('sounds', { toggles }, { translate }), 'An');
    assert.equal(subcategorySummary('wakelock', { toggles }, { translate }), 'Aus');
    assert.equal(subcategorySummary('screensaver', { toggles }, { translate }), null);
});

test('a settings page yields the labels of its settings, not its captions', async () => {
    const { settingLabelsFromHtml, matchingSettingLabels } = await import('../src/modules/settings-search.js');
    const html = `
        <div class="text-[36px]"><p data-i18n-key="Steam Settings">Steam Settings</p></div>
        <div class="flex items-baseline gap-[14px] font-semibold text-[var(--action-label)] text-[30px]">
            <p class="leading-[1.2]" data-i18n-key="Steam temperature">Steam temperature</p>
            <span class="text-[20px]">135 – 170</span>
        </div>
        <svg><path d="M1 1"/></svg>
        <input type="checkbox" class="sr-only peer">
        <p class="font-semibold text-[var(--action-label)] text-[30px] leading-[1.2]" data-i18n-key="Steam heater">Steam heater</p>
        <p class="font-normal leading-[1.4] text-[24px]" data-i18n-key="After ten idle minutes">After ten idle minutes</p>
        <label for="x" class="text-[30px] font-semibold" data-i18n-key="Enable Wake Lock">Enable Wake Lock</label>
        <div class="font-semibold text-[30px]"><p class="text-[24px] font-normal" data-i18n-key="A caption">A caption</p></div>
        <div class="font-semibold text-[30px]"><p data-i18n-key="Fan">Fan</p><span data-i18n-key="Range note">Range note</span></div>`;
    const labels = settingLabelsFromHtml(html);
    assert.deepEqual(labels, ['Steam temperature', 'Steam heater', 'Enable Wake Lock', 'Fan']);
    const german = (key) => ({ 'Steam heater': 'Dampfheizung' })[key] ?? key;
    assert.deepEqual(matchingSettingLabels(labels, 'heizung', german), ['Steam heater']);
    assert.deepEqual(matchingSettingLabels(labels, 'steam temp', german), ['Steam temperature']);
    assert.deepEqual(matchingSettingLabels(labels, '', german), []);
});

test('search lists matching settings first, then pages, without repeating a page its settings already cover', async () => {
    const { settingsSearchResults } = await import('../src/modules/settings-search.js');
    const pages = [
        { mainCategory: 'quick', mainLabel: 'Quick Adjustments', pageLabel: 'Steam',
            subcategory: { settingsCategory: 'steam', name: 'Steam', pageText: 'steam temperature flow purge', settingLabels: ['Steam temperature', 'Flow'] } },
        { mainCategory: 'quick', mainLabel: 'Quick Adjustments', pageLabel: 'Flush',
            subcategory: { settingsCategory: 'flush', name: 'Flush', pageText: 'flush flow rate', settingLabels: ['Flush flow rate'] } },
        { mainCategory: 'misc', mainLabel: 'Miscellaneous', pageLabel: 'Temperature',
            subcategory: { settingsCategory: 'tempunit', name: 'Temperature', pageText: 'celsius', settingLabels: [] } },
    ];
    const flow = settingsSearchResults(pages, 'flow');
    assert.deepEqual(flow.map(r => [r.title, r.context, r.settingKey ?? null]), [
        ['Flow', 'Quick Adjustments › Steam', 'Flow'],
        ['Flush flow rate', 'Quick Adjustments › Flush', 'Flush flow rate'],
    ]);
    const temperature = settingsSearchResults(pages, 'temperature');
    assert.deepEqual(temperature.map(r => r.title), ['Steam temperature', 'Temperature']);
    assert.deepEqual(settingsSearchResults(pages, 'fahrenheit').map(r => [r.title, r.context]), [['Temperature', 'Miscellaneous']]);
    assert.deepEqual(settingsSearchResults(pages, 'steam').map(r => r.title), ['Steam temperature', 'Steam']);
});

test('an edited setting shows what it was, and nothing once it is back or untouched', async () => {
    const { wasValueText } = await import('../src/settings/nav-markers.js');
    const fahrenheit = (c) => Math.round(c * 9 / 5 + 32);
    const options = { formatTemp: (c) => `${c}°c`, translate: (t) => ({ was: 'era', Off: 'Desligado' })[t] ?? t };
    assert.equal(wasValueText(160, 165, { ...options, temperature: true }), 'era 160°c');
    assert.equal(wasValueText(1.2, 1.5, { ...options, unit: 'ml/s' }), 'era 1.2 ml/s');
    assert.equal(wasValueText(160, 160, { ...options, temperature: true }), null);
    assert.equal(wasValueText(160, 320, { ...options, temperature: true, toDisplay: fahrenheit }), null);
    assert.equal(wasValueText(0, 60, { ...options, temperature: true, zeroIsOff: true }), 'era Desligado');
    assert.equal(wasValueText(165, 0, { ...options, temperature: true, zeroIsOff: true }), 'era 165°c');
    assert.equal(wasValueText(0, 0, { ...options, temperature: true, zeroIsOff: true, toDisplay: fahrenheit }), null);
    assert.equal(wasValueText(undefined, 5, options), null);
    assert.equal(wasValueText(5, NaN, options), null);
});

test('a main category counts as edited when any of its pages is', async () => {
    const { stagedMainCategories } = await import('../src/settings/nav-markers.js');
    const edited = new Set(['steam', 'watertank', 'calib_fan']);
    assert.deepEqual(stagedMainCategories(category => edited.has(category)), ['quickadjustments', 'calibration']);
    assert.deepEqual(stagedMainCategories(() => false), []);
});
