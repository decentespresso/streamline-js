import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SETTINGS_TREE } from '../src/settings/settings-tree.js';
import { celsiusLabelText, lowercaseCelsius } from '../src/settings/celsius-label.js';
import { trackNavHover } from '../src/settings/nav-hover.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('settings route swaps after the shell is initialized', () => {
    const router = read('src/modules/router.js');
    const shellInit = router.indexOf('await initializeSettingsShell()');
    const mainHide = router.indexOf("mainPage.style.display = 'none'", shellInit);

    assert.ok(shellInit > 0);
    assert.ok(mainHide > shellInit);
    assert.doesNotMatch(router, /import\('\.\.\/settings\/settings\.js'\)/);
});

test('settings shell routes the extracted categories to their own modules', () => {
    const shell = read('src/settings/settings-shell.js');
    const maintenance = read('src/settings/categories/maintenance.js');
    const app = read('src/modules/app.js');

    assert.match(shell, /bluetooth:\s*\(\) => import\('\.\/categories\/connections\.js'\)/);
    assert.match(shell, /maintenance:\s*\(\) => import\('\.\/categories\/maintenance\.js'\)/);
    assert.match(shell, /getElementById\('settings-body'\)\?\.parentElement/);
    assert.doesNotMatch(maintenance, /settings\.js/);
    // Cleaning, descaling and transport mode share one templated view and one
    // state machine, so the three cannot drift. Transport mode used to run its
    // own bespoke flow with its own toasts: the literal state name is what that
    // looked like, and its absence is what keeps it folded in.
    assert.match(maintenance, /action === 'clean' \|\| action === 'descale' \|\| action === 'air-purge'/);
    assert.match(maintenance, /setMachineState\(procedure\.state\)/);
    assert.doesNotMatch(maintenance, /setMachineState\('airPurge'\)/);
    assert.match(app, /addEventListener\('pointerdown',[\s\S]*prefetchSettingsPage/);
});

test('the shell nav tree and the legacy nav tree share one source, so they cannot drift', () => {
    const shell = read('src/settings/settings-shell.js');
    const legacy = read('src/settings/settings.js');

    assert.match(shell, /import\s*\{\s*SETTINGS_TREE as CANONICAL_SETTINGS_TREE\s*\}\s*from\s*'\.\/settings-tree\.js'/);
    assert.match(legacy, /import\s*\{\s*SETTINGS_TREE as settingsTree\s*\}\s*from\s*'\.\/settings-tree\.js'/);
    // Guards against a hand-authored duplicate creeping back into the shell,
    // like the one that dropped calib_sensors and split Skin's two entries
    // into one before the tree was unified.
    assert.doesNotMatch(shell, /quickadjustments:\s*Object\.freeze\(\[/);
    assert.doesNotMatch(legacy, /'quickadjustments':\s*\{/);

    const mainCategories = Object.keys(SETTINGS_TREE);
    for (const category of mainCategories) {
        assert.match(shell, new RegExp(`${category}:\\s*\\(\\)\\s*=>\\s*import\\(`), `${category} has no CATEGORY_LOADERS entry in the shell`);
    }

    // calib_sensors and the split Skin entries (theme + appearance) are the
    // exact spots that had drifted; assert they still round-trip.
    assert.ok(SETTINGS_TREE.calibration.subcategories.some(sub => sub.settingsCategory === 'calib_sensors'));
    assert.deepEqual(SETTINGS_TREE.skin.subcategories.map(sub => sub.settingsCategory), ['theme', 'appearance', 'pluginsurfaces']);
});

// The legacy module owns nav clicks once it mounts, and its category switch
// ends in `default: renderGeneralSettings()`. So a subcategory added to the
// tree without a case there does not fail loudly — it silently shows General
// Settings, which is exactly what maint_cleaning did.
test('every subcategory in the tree is routed by the legacy switch, not swallowed by its default', () => {
    const legacy = read('src/settings/settings.js');

    for (const [mainCategory, category] of Object.entries(SETTINGS_TREE)) {
        for (const sub of category.subcategories) {
            assert.ok(
                legacy.includes(`case '${sub.settingsCategory}':`),
                `${mainCategory}/${sub.settingsCategory} has no case in renderSettingsContent — it would fall through to renderGeneralSettings()`
            );
        }
    }
});

test('maintenance screens exist once, mounted from the extracted module by both paths', () => {
    const legacy = read('src/settings/settings.js');

    // The legacy switch hands these to categories/maintenance.js rather than
    // rendering a second copy that would drift from the extracted one.
    assert.match(legacy, /import\('\.\/categories\/maintenance\.js'\)/);
    assert.match(legacy, /MAINTENANCE_CATEGORIES\s*=\s*new Set\(\['maint_cleaning', 'maint_descaling', 'maint_airpurge', 'maint_pistonpurge'\]\)/);
    assert.doesNotMatch(legacy, /renderMainDescalingSettings|renderMainAirPurgeSettings/);
    assert.doesNotMatch(legacy, /window\.startAirPurge|window\.startDescaling/);
    // A mount left running after navigating away keeps polling the machine.
    assert.match(legacy, /maintenanceCleanup\?\.\(\)/);
});

test('the settings nav lists its categories in the canonical order, numbered from 1', () => {
    const html = read('src/settings/settings.html');
    const buttons = [...html.matchAll(/<button id="(\w+)-btn" class="settings-nav-btn[^"]*">(\d+)\. <span/g)];
    assert.deepEqual(buttons.map(match => match[1]), Object.keys(SETTINGS_TREE));
    assert.deepEqual(buttons.map(match => Number(match[2])), Object.keys(SETTINGS_TREE).map((_, index) => index + 1));
    assert.ok(buttons.every(match => !/\bflex\b/.test(match[0])), 'a flex button drops the space after the number');

    for (const path of ['src/settings/settings-shell.js', 'src/settings/settings.js']) {
        const subnav = read(path).match(/class="settings-subnav-btn[^"]*"/)[0];
        assert.doesNotMatch(subnav, /\bflex\b/, `${path}: a flex sub-category button drops the space after its number`);
        assert.match(read(path), /const prefix = `\$\{index \+ 1\}\. `;/, `${path}: sub-category pages are numbered by position`);
    }
});

test('nav hover follows mousemove and ignores mouseover, which macOS reports 32px too low', () => {
    const handlers = {};
    const root = { addEventListener: (type, handler) => { handlers[type] = handler; } };
    const row = () => {
        const classes = new Set();
        const element = { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
        element.closest = () => element;
        return { element, hovered: () => classes.has('nav-hover') };
    };
    const first = row();
    const second = row();
    trackNavHover(root);
    assert.deepEqual(Object.keys(handlers).sort(), ['mouseleave', 'mousemove']);

    handlers.mousemove({ target: first.element });
    assert.deepEqual([first.hovered(), second.hovered()], [true, false]);
    handlers.mousemove({ target: second.element });
    assert.deepEqual([first.hovered(), second.hovered()], [false, true]);
    handlers.mousemove({ target: { closest: () => null } });
    assert.equal(second.hovered(), false);
    handlers.mousemove({ target: first.element });
    handlers.mouseleave();
    assert.equal(first.hovered(), false);

    for (const path of ['src/settings/settings.html', 'src/settings/settings-shell.js', 'src/settings/settings.js']) {
        for (const [markup] of read(path).matchAll(/class="settings-(?:sub)?nav-btn[^"]*"/g)) {
            assert.doesNotMatch(markup, /hover:/, `${path}: nav rows must not use CSS :hover`);
        }
    }
});

test('settings labels show celsius in lowercase, whichever symbol the translation uses', () => {
    assert.equal(lowercaseCelsius('Celsius (°C)'), 'Celsius (°c)');
    assert.equal(lowercaseCelsius('Température (ºC)'), 'Température (°c)');
    assert.equal(lowercaseCelsius('水箱溫度（℃）'), '水箱溫度（°c）');
    assert.equal(lowercaseCelsius('Fahrenheit (°F)'), 'Fahrenheit (°F)');
    assert.equal(lowercaseCelsius('°Celsius'), '°Celsius');
    assert.equal(celsiusLabelText('Stop at Milk Temperature (°C)', 'F'), 'Stop at Milk Temperature (°F)');
    assert.equal(celsiusLabelText('水箱溫度（℃）', 'F'), '水箱溫度（°F）');
    assert.equal(celsiusLabelText('Stop at Milk Temperature (°C)', 'C'), 'Stop at Milk Temperature (°c)');
    assert.equal(celsiusLabelText('Set the water tank temperature (10-40°C)', 'F'), 'Set the water tank temperature (10-40°c)');
});
