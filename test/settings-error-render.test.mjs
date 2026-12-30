import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isPlaceholderRender } from '../src/modules/settings-search.js';

function loadRenderer() {
    const source = readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    // escapeHtml moved to the DOM-free plugin-view.js so one implementation
    // serves settings.js and the plugin cards; settings.js imports it.
    const viewSource = readFileSync(new URL('../src/settings/plugin-view.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const helpers = viewSource.match(/export function escapeHtml\(str\) \{[\s\S]*?\n\}/)?.[0].replace('export ', '');
    const rendererStart = source.indexOf('function renderErrorState');
    const rendererEnd = source.indexOf('function updateSettingsContentArea', rendererStart);
    assert.ok(helpers && rendererStart >= 0 && rendererEnd > rendererStart);

    return new Function(`
        ${helpers}
        ${source.slice(rendererStart, rendererEnd)}
        return renderErrorState;
    `)();
}

test('settings error values render literally', () => {
    const render = loadRenderer();
    const title = 'Profile <draft>';
    const message = 'DE1 returned <offline>';
    const html = render(title, message);

    assert.doesNotMatch(html, /<(?:draft|offline)>/i);
    assert.match(html, /Profile &lt;draft&gt;/);
    assert.match(html, /DE1 returned &lt;offline&gt;/);
});

test('Advanced Brewing keeps the look-ahead settings when the machine settings are missing', () => {
    const source = readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const form = source.match(/export function renderDe1AdvancedSettingsForm\(settings\) \{[\s\S]*?\n\}/)?.[0].replace('export ', '');
    assert.ok(form);
    const render = (settings, de1AdvancedError) => new Function('settings', 'settingsCache', `
        const renderEspressoStartRows = () => 'MACHINE ROWS';
        const renderLookAheadRows = () => 'LOOK-AHEAD ROWS';
        ${form}
        return renderDe1AdvancedSettingsForm(settings);
    `)(settings, { rea: {}, de1AdvancedError });

    for (const html of [render(null, null), render({ heaterIdleTemp: 99 }, 'offline')]) {
        assert.match(html, /LOOK-AHEAD ROWS/);
        assert.match(html, /Failed to load DE1 advanced settings/);
        assert.match(html, /retryLoadSettings/);
        assert.equal(isPlaceholderRender(html), true);
        assert.doesNotMatch(html, /MACHINE ROWS/);
    }
    const working = render({ heaterIdleTemp: 99 }, null);
    assert.match(working, /MACHINE ROWS[\s\S]*LOOK-AHEAD ROWS/);
    assert.doesNotMatch(working, /Failed to load/);
    assert.equal(isPlaceholderRender(working), false);
});
