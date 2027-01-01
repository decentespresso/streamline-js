#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { check, inject } from './vendor.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'plugin-ui-'));
try {
    const plugin = join(dir, 'plugin.js');
    await writeFile(plugin, 'function createPlugin(host) {\n/* plugin-ui:begin */\n/* plugin-ui:end */\nreturn {};\n}\n');
    const injected = await inject(plugin);
    assert.deepEqual(await check(plugin, here), injected);
    assert.deepEqual(await check(plugin), injected);
    const text = await readFile(plugin, 'utf8');
    await writeFile(plugin, text.replace('--pu-tap:56px', '--pu-tap:40px'));
    await assert.rejects(check(plugin), /edited by hand/);
    const olderKit = await mkdtemp(join(dir, 'kit-'));
    await writeFile(join(olderKit, 'plugin-ui.css'), (await readFile(join(here, 'plugin-ui.css'), 'utf8')).replace('--pu-tap:56px', '--pu-tap:40px'));
    await writeFile(join(olderKit, 'plugin-ui.js'), await readFile(join(here, 'plugin-ui.js'), 'utf8'));
    await inject(plugin, olderKit);
    await check(plugin);
    await assert.rejects(check(plugin, here), /out of date/);

    const remotePlugin = join(dir, 'remote-plugin.js');
    await writeFile(remotePlugin, 'function createPlugin(host) {\n/* plugin-ui:begin */\n/* plugin-ui:end */\nreturn {};\n}\n');
    const realFetch = globalThis.fetch;
    try {
        globalThis.fetch = async url => ({ ok: false, status: 404, text: async () => 'Not Found' });
        await assert.rejects(inject(remotePlugin, 'https://example.invalid/plugin-ui'), error => {
            assert.equal(error.message, 'https://example.invalid/plugin-ui/plugin-ui.css: HTTP 404');
            return true;
        });
        globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'Server Error' });
        await assert.rejects(inject(remotePlugin, 'https://example.invalid/plugin-ui'), /plugin-ui\.css: HTTP 500/);
        globalThis.fetch = async url => ({ ok: true, status: 200, text: async () => url.endsWith('.css') ? '.pu{}' : '/* pu */' });
        const remoteHashes = await inject(remotePlugin, 'https://example.invalid/plugin-ui');
        assert.deepEqual(Object.keys(remoteHashes).sort(), ['css', 'js']);
    } finally {
        globalThis.fetch = realFetch;
    }

    await writeFile(plugin, 'no markers');
    await assert.rejects(inject(plugin), /no \/\* plugin-ui:begin/);
    console.log('vendor: ok');
} finally {
    await rm(dir, { recursive: true, force: true });
}

const scriptSource = await readFile(join(here, 'plugin-ui.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function loadKit(query = '', { parent = null, fetchImpl = null } = {}) {
    const calls = { assigned: [], back: 0, fetched: [] };
    const location = {
        search: query,
        href: `https://decaid.local/api/v1/plugins/demo.reaplugin/ui${query}`,
        hostname: 'decaid.local',
        assign(url) { calls.assigned.push(url); },
    };
    const ctx = {
        URL, URLSearchParams, setTimeout, clearTimeout, console,
        location,
        history: { back() { calls.back += 1; } },
        fetch: fetchImpl || (async (url, init) => {
            calls.fetched.push([url, init]);
            return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
        }),
        document: {
            documentElement: { setAttribute() {} },
            addEventListener() {},
            querySelectorAll() { return []; },
            querySelector() { return null; },
            body: {},
        },
        ResizeObserver: class { observe() {} },
    };
    ctx.window = ctx;
    ctx.parent = parent || ctx;
    vm.runInNewContext(scriptSource, ctx, { filename: 'plugin-ui.js' });
    return { pu: ctx.window.pu, calls, ctx };
}

{
    let kit = loadKit('?returnTo=' + encodeURIComponent('https://decaid.local/skin/history?x=1'));
    await kit.pu.done();
    assert.deepEqual(kit.calls.assigned, ['https://decaid.local/skin/history?x=1']);
    assert.equal(kit.calls.back, 0, 'same-host returnTo navigates');

    kit = loadKit('?returnTo=' + encodeURIComponent('https://decaid.local:24803/skin/history'));
    await kit.pu.done();
    assert.deepEqual(kit.calls.assigned, ['https://decaid.local:24803/skin/history'], 'returnTo may use the skin port');

    for (const target of [
        'https://user:pass@decaid.local/skin',
        'https://evil.example/skin',
        'http://evil.example/skin',
        'javascript:alert(1)',
        '/relative-path',
    ]) {
        kit = loadKit('?returnTo=' + encodeURIComponent(target));
        await kit.pu.done();
        assert.deepEqual(kit.calls.assigned, [], `rejected returnTo: ${target}`);
        assert.equal(kit.calls.back, 1, `rejected returnTo falls back: ${target}`);
    }

    let statusFetchUrl = null;
    kit = loadKit('?return=' + encodeURIComponent('/history?x=1'), {
        fetchImpl: async url => {
            statusFetchUrl = url;
            return { ok: true, status: 200, json: async () => ({ serving: true, port: 24803 }) };
        },
    });
    await kit.pu.done();
    assert.equal(statusFetchUrl, '/api/v1/webui/server/status');
    assert.deepEqual(kit.calls.assigned, ['https://decaid.local:24803/history?x=1'], 'return resolves against the live skin port');

    for (const path of ['//evil.example/x', '/\\evil.example/x', 'https://evil.example/x', 'history']) {
        kit = loadKit('?return=' + encodeURIComponent(path), { fetchImpl: async () => { throw new Error('must not fetch'); } });
        await kit.pu.done();
        assert.deepEqual(kit.calls.assigned, [], `rejected return: ${path}`);
        assert.equal(kit.calls.back, 1, `rejected return falls back: ${path}`);
    }
    kit = loadKit('?return=' + encodeURIComponent('/history'), {
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ serving: false, port: 24803 }) }),
    });
    await kit.pu.done();
    assert.deepEqual(kit.calls.assigned, [], 'no skin origin when not serving');
    assert.equal(kit.calls.back, 1);

    const posted = [];
    kit = loadKit('', { parent: { postMessage(message, target) { posted.push([message, target]); } } });
    await kit.pu.done();
    assert.deepEqual(plain(posted), [[{ type: 'streamline:close' }, '*']], 'framed page asks the host to close');
    assert.equal(kit.calls.back, 0);

    let bridgeCalls = [];
    kit = loadKit('');
    kit.ctx.flutter_inappwebview = { callHandler(...args) { bridgeCalls.push(args); } };
    await kit.pu.done();
    assert.deepEqual(plain(bridgeCalls), [], 'a standalone page does not call the Decaid bridge');
    assert.equal(kit.calls.back, 1, 'a standalone page without a valid target goes back');

    kit = loadKit('?embed=1');
    kit.ctx.flutter_inappwebview = { callHandler(...args) { bridgeCalls.push(args); } };
    await kit.pu.done();
    assert.deepEqual(plain(bridgeCalls), [['pluginSurface', { type: 'close' }]], 'an embedded page closes through the Decaid surface sheet handler');
    assert.equal(kit.calls.back, 0, 'the Decaid bridge close replaces history.back');

    bridgeCalls = [];
    kit = loadKit('?embed=1', { parent: { postMessage() {} } });
    kit.ctx.flutter_inappwebview = { callHandler(...args) { bridgeCalls.push(args); } };
    await kit.pu.done();
    assert.deepEqual(plain(bridgeCalls), [], 'a framed page posts streamline:close instead of using the Decaid bridge');

    kit = loadKit('?embed=1');
    await kit.pu.done();
    assert.equal(kit.calls.back, 1, 'an embedded page without a bridge falls back to history.back');

    kit = loadKit('');
    assert.equal(kit.pu.secureValue({ value: 's3cret' }, true), 's3cret');
    assert.deepEqual(plain(kit.pu.secureValue({ value: '' }, true)), { isSet: true });
    assert.equal(kit.pu.secureValue({ value: '' }, false), undefined);

    let fetched = [];
    kit = loadKit('', {
        fetchImpl: async (url, init) => {
            fetched.push([url, init]);
            return { ok: true, status: 200, json: async () => ({ saved: true }) };
        },
    });
    assert.deepEqual(plain(await kit.pu.api('/api/v1/plugins/demo.reaplugin/settings', { body: { a: 1 } })), { saved: true });
    assert.equal(fetched[0][0], 'https://decaid.local/api/v1/plugins/demo.reaplugin/settings');
    assert.equal(fetched[0][1].method, 'POST');
    assert.equal(fetched[0][1].headers['Content-Type'], 'application/json');
    assert.equal(fetched[0][1].body, '{"a":1}');
    await kit.pu.api('/api/v1/plugins/demo.reaplugin/settings');
    assert.equal(fetched[1][1].method, 'GET');
    assert.equal(fetched[1][1].body, undefined);

    kit = loadKit('', {
        fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'Setting invalid' }) }),
    });
    await assert.rejects(kit.pu.api('/api/v1/x'), error => {
        assert.equal(error.message, 'Setting invalid');
        assert.equal(error.status, 400);
        assert.deepEqual(plain(error.data), { error: 'Setting invalid' });
        return true;
    });
    kit = loadKit('', {
        fetchImpl: async () => ({ ok: false, status: 500, json: async () => { throw new Error('not json'); } }),
    });
    await assert.rejects(kit.pu.api('/api/v1/x'), error => {
        assert.equal(error.message, 'HTTP 500');
        assert.equal(error.status, 500);
        assert.equal(error.data, null);
        return true;
    });
    let crossOriginFetches = 0;
    kit = loadKit('', {
        fetchImpl: async () => { crossOriginFetches += 1; return { ok: true, json: async () => ({}) }; },
    });
    for (const target of ['https://evil.example/steal', '//evil.example/steal']) {
        await assert.rejects(kit.pu.api(target), /origin/);
    }
    assert.equal(crossOriginFetches, 0, 'cross-origin pu.api is rejected before fetch');

    const readyMessages = [];
    const frameParent = { postMessage(message, target) { readyMessages.push([message, target]); } };
    kit = loadKit('', { parent: frameParent });
    kit.pu.init();
    assert.deepEqual(plain(readyMessages), [], 'no ready message without embed=1');
    kit = loadKit('?embed=1', { parent: frameParent });
    kit.pu.init();
    assert.deepEqual(plain(readyMessages), [[{ type: 'streamline:ready' }, '*']], 'embed=1 posts ready to the host');

    kit = loadKit('');
    for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
        assert.equal(kit.pu.t(key), key, `untranslated ${key} falls back to the key`);
    }
    const emptyContainer = { querySelectorAll() { return []; }, querySelector() { return null; } };
    const emptyWizard = loadKit('').pu.wizard(emptyContainer);
    assert.equal(emptyWizard.index, -1);
    emptyWizard.show(0);

    const createWizardDom = count => {
        const button = () => {
            const listeners = {};
            return {
                disabled: false, hidden: false, textContent: '',
                addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
                async click() {
                    if (this.disabled) return;
                    for (const fn of listeners.click || []) await fn({ target: this, currentTarget: this });
                },
            };
        };
        const steps = Array.from({ length: count }, (_, index) => {
            const heading = { tabIndex: 0, focus() {} };
            return { hidden: index !== 0, querySelector(selector) { return selector === 'h2' ? heading : null; } };
        });
        const back = button(), next = button();
        const bar = {
            lastChild: { textContent: '' },
            set innerHTML(value) { this._html = value; this.lastChild = { textContent: '' }; },
            get innerHTML() { return this._html; },
        };
        const container = {
            querySelectorAll(selector) { return selector === '[data-pu-step]' ? steps : []; },
            querySelector(selector) {
                if (selector === '[data-pu-back]') return back;
                if (selector === '[data-pu-next]') return next;
                if (selector === '[data-pu-stepper]') return bar;
                return null;
            },
        };
        return { container, steps, back, next, bar };
    };
    let resolveValidation;
    const validation = new Promise(resolve => { resolveValidation = resolve; });
    const wizardDom = createWizardDom(3);
    const wizard = loadKit('').pu.wizard(wizardDom.container, index => index === 1 ? validation : true);
    assert.equal(wizard.index, 0);
    await wizardDom.next.click();
    assert.equal(wizard.index, 1, 'valid Next advances');
    assert.deepEqual(wizardDom.steps.map(step => step.hidden), [true, false, true]);
    const pendingNext = wizardDom.next.click();
    assert.equal(wizardDom.next.disabled, true, 'Next is disabled while validation is pending');
    await wizardDom.back.click();
    assert.equal(wizard.index, 0, 'Back works while validation is pending');
    assert.equal(wizardDom.next.disabled, false, 'Back re-enables Next before pending validation settles');
    assert.deepEqual(wizardDom.steps.map(step => step.hidden), [false, true, true]);
    resolveValidation(true);
    await pendingNext;
    assert.equal(wizard.index, 0, 'late validation cannot override Back');
    assert.deepEqual(wizardDom.steps.map(step => step.hidden), [false, true, true]);
    assert.equal(wizardDom.next.disabled, false, 'Next is re-enabled after validation settles');
    const sizeMessages = [];
    kit = loadKit('?embed=1', { parent: { postMessage(message) { sizeMessages.push(message); } } });
    let rect = { width: 305.4, height: 200.2 };
    kit.ctx.innerWidth = 320;
    kit.ctx.document.documentElement.clientWidth = 305;
    kit.ctx.document.querySelector = () => ({ getBoundingClientRect: () => rect });
    kit.pu.init({ fit: true });
    assert.deepEqual(plain(sizeMessages.filter(message => message.type === 'streamline:size')), [{ type: 'streamline:size', width: 321, height: 201 }], 'scrollbar width is included in fitted width');
    kit.pu.size();
    kit.pu.size();
    assert.equal(sizeMessages.filter(message => message.type === 'streamline:size').length, 1, 'unchanged fit size is not resent');
    rect = { width: 306.1, height: 201.2 };
    kit.pu.size();
    assert.equal(sizeMessages.filter(message => message.type === 'streamline:size').length, 2, 'changed fit size is sent once');
    assert.deepEqual(plain(sizeMessages.filter(message => message.type === 'streamline:size')[1]), { type: 'streamline:size', width: 322, height: 202 });
    let resolveA, resolveB;
    const validationA = new Promise(resolve => { resolveA = resolve; });
    const validationB = new Promise(resolve => { resolveB = resolve; });
    const raceDom = createWizardDom(3);
    const raceWizard = loadKit('').pu.wizard(raceDom.container, index => index === 1 ? validationA : index === 0 ? validationB : true);
    raceWizard.show(1);
    const pendingA = raceDom.next.click();
    assert.equal(raceDom.next.disabled, true, 'validation A pending');
    await raceDom.back.click();
    assert.equal(raceWizard.index, 0);
    assert.equal(raceDom.next.disabled, false, 'Back re-enables Next');
    const pendingB = raceDom.next.click();
    assert.equal(raceDom.next.disabled, true, 'validation B pending');
    resolveA(true);
    await pendingA;
    assert.equal(raceWizard.index, 0, 'stale validation A cannot navigate');
    assert.equal(raceDom.next.disabled, true, 'stale validation A cannot re-enable Next while B is pending');
    resolveB(true);
    await pendingB;
    assert.equal(raceWizard.index, 1, 'current validation B advances');
    assert.equal(raceDom.next.disabled, false, 'Next re-enabled when current validation settles');
    console.log('script: ok');
}

let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    console.log('render: skipped (playwright not installed)');
    process.exit(0);
}
const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
try {
    for (const [theme, width] of [['light', 320], ['dark', 320], ['light', 412], ['dark', 412], ['light', 1280], ['dark', 1280]]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.goto(`file://${join(here, 'demo.html')}?theme=${theme}&lang=de`);
        const report = await page.evaluate(() => {
            const visible = el => el.getClientRects().length > 0;
            const tooSmall = (selector, min) => [...document.querySelectorAll(selector)].filter(visible)
                .filter(el => el.getBoundingClientRect().height < min).map(el => el.outerHTML.slice(0, 60));
            const steps = [];
            const next = document.querySelector('[data-pu-next]');
            document.getElementById('host').value = 'grinder.local';
            return (async () => {
                for (let i = 0; i < 4; i += 1) {
                    const step = {
                        small: [
                            ...tooSmall('.pu-btn', 56),
                            ...tooSmall('.pu-row, .pu-switch, input:not([type=checkbox]):not([type=radio]), select, .pu-choice label, summary', 48),
                        ],
                        overflow: document.documentElement.scrollWidth > innerWidth,
                        secure: null,
                    };
                    const secure = document.querySelector('.pu-secure');
                    if (secure && visible(secure)) {
                        const input = secure.querySelector('input');
                        const toggle = secure.querySelector('[data-pu-reveal]');
                        const initialLabel = toggle.textContent;
                        toggle.click();
                        const toggledLabel = toggle.textContent;
                        const box = secure.getBoundingClientRect();
                        const inputBox = input.getBoundingClientRect();
                        const toggleBox = toggle.getBoundingClientRect();
                        const container = secure.closest('.pu-card').getBoundingClientRect();
                        step.secure = {
                            minWidth: getComputedStyle(secure).minWidth,
                            inputMinWidth: getComputedStyle(input).minWidth,
                            initialLabel,
                            toggledLabel,
                            overflow: document.documentElement.scrollWidth > innerWidth,
                            withinCard: box.left >= container.left - 0.5 && box.right <= container.right + 0.5,
                            inputPositive: inputBox.width > 0 && inputBox.height >= 48,
                            toggleInside: toggleBox.left >= box.left - 0.5 && toggleBox.right <= box.right + 0.5,
                        };
                        toggle.click();
                    }
                    steps.push(step);
                    if (!next.hidden) { next.click(); await new Promise(r => setTimeout(r, 0)); }
                }
                return {
                    steps,
                    overflow: document.documentElement.scrollWidth > innerWidth,
                    themeAttr: document.documentElement.dataset.theme,
                    bg: getComputedStyle(document.body).backgroundColor,
                    stepper: document.querySelector('[data-pu-stepper] span').textContent,
                    back: document.querySelector('[data-pu-back]').textContent,
                };
            })();
        });
        assert.deepEqual(report.steps.flatMap(step => step.small), [], `${theme}@${width}: undersized targets`);
        report.steps.forEach((step, index) => assert.equal(step.overflow, false, `${theme}@${width}: horizontal overflow on step ${index + 1}`));
        assert.equal(report.overflow, false, `${theme}@${width}: horizontal overflow`);
        const secure = report.steps.find(step => step.secure)?.secure;
        assert.ok(secure, `${theme}@${width}: secure input is rendered`);
        assert.equal(secure.minWidth, '0px', `${theme}@${width}: secure wrapper can shrink`);
        assert.equal(secure.inputMinWidth, '0px', `${theme}@${width}: secure input can shrink`);
        assert.equal(secure.overflow, false, `${theme}@${width}: secure row has no horizontal overflow`);
        assert.equal(secure.withinCard, true, `${theme}@${width}: secure row stays within its card`);
        assert.equal(secure.inputPositive, true, `${theme}@${width}: secure input keeps a usable width`);
        assert.equal(secure.toggleInside, true, `${theme}@${width}: Show/Hide stays inside the secure row`);
        assert.equal(secure.initialLabel, 'Anzeigen', `${theme}@${width}: German Show label`);
        assert.equal(secure.toggledLabel, 'Verbergen', `${theme}@${width}: German Hide label`);
        assert.equal(report.themeAttr, theme);
        assert.equal(report.bg, theme === 'dark' ? 'rgb(16, 18, 23)' : 'rgb(255, 255, 255)');
        assert.equal(report.stepper, 'Schritt 4 von 4');
        assert.equal(report.back, 'Zurück');
        await page.close();
    }
    console.log('render: ok');
} finally {
    await browser.close();
}
