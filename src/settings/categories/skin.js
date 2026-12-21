import { readSurfaceOverview } from '../../modules/plugin-surfaces-ui.js';
import { placementKey, placementOptions, normalizePlacement, slotOwners, isPlaceable, modeTiles } from '../../modules/plugin-surfaces.js';
import { getTranslation, translatePage } from '../../modules/i18n.js';
import { logger } from '../../modules/logger.js';

const TILE_ORDER = ['grind', 'dose', 'drink', 'temperature'];
const TILE_LABELS = { grind: 'Grind', dose: 'Dose', drink: 'Drink', temperature: 'Brew' };
const MODE_TILE_LABELS = { ...TILE_LABELS, steam: 'Steam', hotwater: 'Hot Water', flush: 'Flush' };
const OTHER_PLACES = {
    'header-button': () => 'Header',
    'menu-item': surface => ({ 'shot-history': 'Shot history long-press menu', profile: 'Profile selection long-press menu', favourite: 'Favourite long-press menu' })[surface.menu],
    'screensaver-button': () => 'Screen saver',
    'screensaver-panel': () => 'Screen saver',
    'shot-strip': () => 'Shot strip',
    'ratio-action': () => 'Ratio',
    'telemetry-label': () => 'Puck',
    'tile-mode': surface => MODE_TILE_LABELS[surface.tile],
    'tile-sync': surface => MODE_TILE_LABELS[surface.tile],
};
const SLOT_LABELS = { label: 'Under label', value: 'Under value' };
const VALUE_IDS = { grind: 'grind-value', dose: 'dose-in-value', drink: 'drink-out-value', temperature: 'temp-value' };
const BODY = 'font-normal leading-[1.4] not-italic text-[var(--text-primary)] text-[24px]';
const HEADING = 'font-semibold not-italic text-[var(--mimoja-blue-v2)] text-[30px] leading-[1.2]';
const HR = '<hr class="border-t border-[var(--border-primary)] w-full" />';
const PILL = 'flex-1 h-[62px] rounded-[67.5px] border-2 text-[24px] font-bold';
const MINUS_ICON = '<svg width="37.5" height="37.5" viewBox="0 0 50 50" fill="none"><path d="M10.416 25H39.5827" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const PLUS_ICON = '<svg width="37.5" height="37.5" viewBox="0 0 50 50" fill="none"><path d="M24.9993 10.4165V39.5832M10.416 24.9998H39.5827" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const keyOf = ({ plugin, surface }) => placementKey(plugin.id, surface.id);
const storedPlacement = (pluginId, surfaceId) => localStorage.getItem(placementKey(pluginId, surfaceId));
const tileValue = tile => {
    const text = document.getElementById(VALUE_IDS[tile])?.textContent.trim() || '';
    return /\d/.test(text) ? text : '—';
};

const otherText = surface => surface.label || surface.text || surface.title || '';

function whereShown(entry, owners) {
    if (storedPlacement(entry.plugin.id, entry.surface.id) === 'hidden') return 'Hidden';
    const slot = Object.keys(owners).find(key => owners[key] === keyOf(entry));
    return slot ? TILE_LABELS[slot.split(':')[0]] : '';
}

function slotMark(slot, owner, lit, allowed) {
    const [, side] = slot.split(':');
    const target = allowed ? 'cursor-pointer' : 'pointer-events-none';
    const outline = allowed && !owner ? 'outline:1.5px dashed color-mix(in srgb, var(--mimoja-blue-v2) 45%, transparent);outline-offset:-1.5px;' : '';
    const tone = lit ? 'color:var(--mimoja-blue-v2);font-weight:700;' : 'color:var(--low-contrast-white);';
    const text = owner ? esc(owner.surface.text) : '';
    const mark = side === 'label'
        ? `<span class="block truncate text-[14px] leading-[17px]" style="${tone}">${text}</span>`
        : owner ? `<span class="inline-block max-w-full truncate h-[17px] leading-[17px] px-[10px] rounded-full text-[13px] font-semibold bg-[var(--button-grey)]" style="${tone}${lit ? 'box-shadow:inset 0 0 0 1.5px var(--mimoja-blue-v2);' : ''}">${text}</span>` : '';
    const place = side === 'label' ? 'w-[112.5px] justify-start px-[4px]' : 'w-[246px] justify-center';
    return `<button type="button" data-slot="${slot}" ${allowed ? '' : 'disabled tabindex="-1"'} aria-label="${esc(`${getTranslation(TILE_LABELS[slot.split(':')[0]])} ${getTranslation(SLOT_LABELS[side])}`)}"
        class="flex items-center h-[36px] rounded-[8px] ${place} ${target}" style="${outline}">${mark}</button>`;
}

function sidebar(entries, selected, owners, blockedLabels) {
    const byKey = new Map(entries.map(entry => [keyOf(entry), entry]));
    const allowed = new Set(placementOptions(selected.surface).filter(slot => !blockedLabels.has(slot)));
    const mark = slot => slotMark(slot, byKey.get(owners[slot]), owners[slot] === keyOf(selected), allowed.has(slot));
    const tiles = TILE_ORDER.map(tile => `<div class="flex flex-col gap-[2px] py-[18px]">
            <div class="flex items-center gap-[39px]">
                <span class="w-[112.5px] text-[var(--left-label-text)] text-[25.5px] font-bold break-words" data-i18n-key="${TILE_LABELS[tile]}">${TILE_LABELS[tile]}</span>
                <div class="relative w-[246px] h-[72px]" aria-hidden="true">
                    <div class="absolute left-0 top-0 w-[72px] h-[72px] bg-[var(--button-grey)] rounded-[15px] flex items-center justify-center text-[var(--text-primary)]">${MINUS_ICON}</div>
                    <span class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[96px] text-center text-[var(--text-primary)] text-[25.5px] font-bold truncate">${esc(tileValue(tile))}</span>
                    <div class="absolute left-[174px] top-0 w-[72px] h-[72px] bg-[var(--button-grey)] rounded-[15px] flex items-center justify-center text-[var(--text-primary)]">${PLUS_ICON}</div>
                </div>
            </div>
            <div class="flex items-center gap-[39px]">${mark(`${tile}:label`)}${mark(`${tile}:value`)}</div>
        </div>`).join('<div class="border-t border-[var(--border-primary)] ml-[-37.5px] mr-[-24px]" role="separator"></div>');
    return `<div class="shrink-0 bg-[var(--box-color)] border border-[var(--border-primary)] rounded-[18px] pl-[37.5px] pr-[24px] py-[6px] overflow-hidden">${tiles}</div>`;
}

function surfaceList(entries, selected, owners) {
    const groups = new Map();
    entries.forEach((entry, index) => {
        if (!groups.has(entry.plugin.id)) groups.set(entry.plugin.id, []);
        groups.get(entry.plugin.id).push({ entry, index });
    });
    return [...groups.values()].map(group => `<div class="flex flex-col gap-[16px] w-full">
            <p class="${HEADING} truncate">${esc(group[0].entry.plugin.name || group[0].entry.plugin.id)}</p>
            ${group.map(({ entry, index }) => {
                const on = keyOf(entry) === keyOf(selected);
                const where = whereShown(entry, owners);
                return `<button type="button" data-pick="${index}" aria-pressed="${on}" class="flex items-center justify-between gap-[16px] w-full h-[72px] px-[24px] rounded-[18px] border-2 text-left ${on ? 'border-[var(--mimoja-blue-v2)] bg-[var(--box-color)]' : 'border-[var(--border-primary)]'}">
                    <span class="text-[24px] font-semibold text-[var(--text-primary)] truncate ${where === 'Hidden' ? 'line-through opacity-50' : ''}">${esc(entry.surface.text)}</span>
                    ${where ? `<span class="text-[20px] shrink-0 ${on ? 'text-[var(--mimoja-blue-v2)]' : 'text-[var(--low-contrast-white)]'}" data-i18n-key="${where}">${where}</span>` : ''}
                </button>`;
            }).join('')}
        </div>`).join('');
}

function groupByPlugin(entries) {
    const groups = new Map();
    entries.forEach(entry => {
        if (!groups.has(entry.plugin.id)) groups.set(entry.plugin.id, []);
        groups.get(entry.plugin.id).push(entry);
    });
    return [...groups.values()];
}

function otherList(others, failed) {
    const pluginName = plugin => `<p class="${HEADING} truncate">${esc(plugin.name || plugin.id)}</p>`;
    const row = (text, place, right) => `<div class="flex items-center justify-between gap-[16px] w-full h-[72px] px-[24px] rounded-[18px] border-2 border-[var(--border-primary)]">
            <span class="flex flex-col min-w-0">
                <span class="text-[24px] font-semibold text-[var(--text-primary)] truncate">${text}</span>
                ${place ? `<span class="text-[18px] text-[var(--low-contrast-white)] truncate" data-i18n-key="${place}">${place}</span>` : ''}
            </span>${right}</div>`;
    const toggle = entry => {
        const hidden = storedPlacement(entry.plugin.id, entry.surface.id) === 'hidden';
        const label = hidden ? 'Hidden' : 'Show';
        return `<button type="button" data-toggle="${esc(keyOf(entry))}" aria-pressed="${!hidden}" class="shrink-0 min-w-[160px] px-[20px] h-[62px] rounded-[67.5px] border-2 text-[24px] font-bold ${hidden
            ? 'border-[var(--mimoja-blue-v2)] text-[var(--mimoja-blue-v2)]'
            : 'border-[var(--button-primary-bg)] bg-[var(--button-primary-bg)] text-white'}" data-i18n-key="${label}">${label}</button>`;
    };
    const groups = groupByPlugin(others).map(group => `<div class="flex flex-col gap-[16px] w-full">${pluginName(group[0].plugin)}
            ${group.map(entry => {
                const place = OTHER_PLACES[entry.surface.kind]?.(entry.surface) || '';
                return row(esc(otherText(entry.surface)) || `<span data-i18n-key="${place}">${place}</span>`, otherText(entry.surface) ? place : '', toggle(entry));
            }).join('')}</div>`);
    const down = failed.map(plugin => `<div class="flex flex-col gap-[16px] w-full">${pluginName(plugin)}
            ${row('', '', '<span class="text-[20px] text-[var(--low-contrast-white)]" data-i18n-key="Unavailable">Unavailable</span>')}</div>`);
    return [...groups, ...down].join('');
}

function view(entries, failed, selected) {
    const title = `<p class="settings-page-title mb-[28px] flex flex-col justify-center w-full text-center font-semibold not-italic text-[var(--text-primary)] text-[36px] leading-[1.2]" data-i18n-key="Plugin Surfaces">Plugin Surfaces</p>`;
    const tiles = entries.filter(entry => isPlaceable(entry.surface));
    const others = entries.filter(entry => !isPlaceable(entry.surface));
    const rest = others.length || failed.length ? `${HR}
        <p class="w-full font-semibold not-italic text-[var(--text-primary)] text-[30px] leading-[1.2]" data-i18n-key="Other surfaces">Other surfaces</p>
        <div class="flex flex-col gap-[32px] w-full">${otherList(others, failed)}</div>` : '';
    if (!tiles.length) {
        return `<div class="flex flex-col gap-[32px] items-start w-full">${title}
            <p class="${BODY} opacity-60" data-i18n-key="No plugin shows anything on the tiles.">No plugin shows anything on the tiles.</p>${rest}</div>`;
    }
    const owners = slotOwners(entries, storedPlacement);
    const visibleModes = modeTiles(entries.filter(entry => storedPlacement(entry.plugin.id, entry.surface.id) !== 'hidden'));
    const blockedLabels = new Set([...visibleModes].map(tile => `${tile}:label`));
    const current = normalizePlacement(selected.surface, storedPlacement(selected.plugin.id, selected.surface.id));
    const pill = (value, label) => `<button type="button" data-place="${value}" aria-pressed="${current === value}" class="${PILL} ${current === value
        ? 'border-[var(--button-primary-bg)] bg-[var(--button-primary-bg)] text-white'
        : 'border-[var(--mimoja-blue-v2)] text-[var(--mimoja-blue-v2)]'}" data-i18n-key="${label}">${label}</button>`;
    return `<div class="flex flex-col gap-[32px] items-start w-full">${title}
        <div class="flex gap-[40px] items-start w-full">
            <div class="flex flex-col gap-[32px] flex-1 min-w-0">
                ${surfaceList(tiles, selected, owners)}
                <div class="flex gap-[16px] w-full">${pill('hidden', 'Hidden')}${pill('', 'Plugin default')}</div>
            </div>
            ${sidebar(tiles, selected, owners, blockedLabels)}
        </div>${rest}
    </div>`;
}

async function mountPluginSurfaces(container) {
    container.innerHTML = '<div data-plugin-surfaces-page class="w-full"></div>';
    const root = container.firstElementChild;
    let entries = [];
    let tiles = [];
    let failed = [];
    let selected = null;
    const paint = () => {
        root.innerHTML = view(entries, failed, selected);
        translatePage();
    };
    const place = value => {
        const key = keyOf(selected);
        if (value) localStorage.setItem(key, value);
        else localStorage.removeItem(key);
        paint();
    };
    const onClick = event => {
        const button = event.target.closest('button');
        if (!button || button.disabled) return;
        const { pick, slot, place: placement, toggle } = button.dataset;
        if (toggle) {
            if (localStorage.getItem(toggle) === 'hidden') localStorage.removeItem(toggle);
            else localStorage.setItem(toggle, 'hidden');
            paint();
        } else if (pick !== undefined) { selected = tiles[Number(pick)]; paint(); }
        else if (slot && selected) place(slot);
        else if (placement !== undefined && selected) place(placement);
    };
    root.addEventListener('click', onClick);
    ({ entries, failed } = await readSurfaceOverview().catch(error => {
        logger.warn('Plugin surfaces list failed:', error);
        return { entries: [], failed: [] };
    }));
    tiles = entries.filter(entry => isPlaceable(entry.surface));
    selected = tiles[0] || null;
    if (root.isConnected) paint();
    return () => root.removeEventListener('click', onClick);
}

export async function mountSettingsCategory(context) {
    if (context.category === 'pluginsurfaces') return mountPluginSurfaces(context.container);
    const legacy = await import('./legacy-category.js');
    return legacy.mountSettingsCategory(context);
}
