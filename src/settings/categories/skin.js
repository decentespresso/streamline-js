import { readPlaceableSurfaces } from '../../modules/plugin-surfaces-ui.js';
import { placementKey, placementOptions, normalizePlacement } from '../../modules/plugin-surfaces.js';
import { getTranslation, translatePage } from '../../modules/i18n.js';
import { logger } from '../../modules/logger.js';

const TILE_LABELS = { grind: 'Grind', dose: 'Dose', drink: 'Drink', temperature: 'Brew' };
const SLOT_LABELS = { label: 'Under label', value: 'Under value' };
const HEADING = 'font-semibold not-italic text-[var(--mimoja-blue-v2)] text-[30px] leading-[1.2]';
const BODY = 'font-normal leading-[1.4] not-italic text-[var(--text-primary)] text-[24px]';
const SELECT = 'bg-[var(--button-primary-bg)] border-2 border-[var(--mimoja-blue-v2)] border-solid h-[62.88px] rounded-[2617.374px] w-[330px] text-white text-[24px] p-2 max-w-[330px] shrink-0';
const HR = '<hr class="border-t border-[var(--border-primary)] w-full" />';

const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function placementLabel(placement) {
    if (placement === 'hidden') return getTranslation('Hidden');
    const [tile, slot] = placement.split(':');
    return `${getTranslation(TILE_LABELS[tile])} · ${getTranslation(SLOT_LABELS[slot])}`;
}

function surfaceRow({ plugin, surface }) {
    const current = normalizePlacement(surface, localStorage.getItem(placementKey(plugin.id, surface.id)));
    const tile = TILE_LABELS[surface.tile] || surface.tile;
    const options = [`<option value="" ${current ? '' : 'selected'}>${esc(getTranslation('Plugin default'))}</option>`,
        ...placementOptions(surface).map(p => `<option value="${p}" ${p === current ? 'selected' : ''}>${esc(placementLabel(p))}</option>`)].join('');
    return `<div class="flex items-center justify-between gap-[24px] w-full">
        <p class="${BODY} min-w-0 truncate"><span data-i18n-key="${tile}">${tile}</span> · ${esc(surface.text)}</p>
        <select class="${SELECT}" data-plugin="${esc(plugin.id)}" data-surface="${esc(surface.id)}">${options}</select>
    </div>`;
}

function view(entries) {
    const byPlugin = new Map();
    for (const entry of entries) {
        if (!byPlugin.has(entry.plugin.id)) byPlugin.set(entry.plugin.id, []);
        byPlugin.get(entry.plugin.id).push(entry);
    }
    const groups = [...byPlugin.values()].map(group => `<div class="flex flex-col gap-[24px] w-full">
            <p class="${HEADING}">${esc(group[0].plugin.name || group[0].plugin.id)}</p>
            ${group.map(surfaceRow).join('')}
        </div>`).join(HR);
    const body = groups || `<p class="${BODY} opacity-60" data-i18n-key="No plugin shows anything on the tiles.">No plugin shows anything on the tiles.</p>`;
    return `<div class="flex flex-col gap-[32px] items-start w-full">
        <p class="w-full text-center font-semibold not-italic text-[var(--text-primary)] text-[36px] leading-[1.2]" data-i18n-key="Plugin Surfaces">Plugin Surfaces</p>
        ${HR}
        ${body}
    </div>`;
}

async function mountPluginSurfaces(container) {
    container.innerHTML = '<div data-plugin-surfaces-page class="w-full"></div>';
    const root = container.firstElementChild;
    const onChange = event => {
        const { plugin, surface } = event.target.dataset;
        if (!plugin || !surface) return;
        const key = placementKey(plugin, surface);
        if (event.target.value) localStorage.setItem(key, event.target.value);
        else localStorage.removeItem(key);
    };
    root.addEventListener('change', onChange);
    const entries = await readPlaceableSurfaces().catch(error => {
        logger.warn('Plugin surfaces list failed:', error);
        return [];
    });
    if (root.isConnected) {
        root.innerHTML = view(entries);
        translatePage();
    }
    return () => root.removeEventListener('change', onChange);
}

export async function mountSettingsCategory(context) {
    if (context.category === 'pluginsurfaces') return mountPluginSurfaces(context.container);
    const legacy = await import('./legacy-category.js');
    return legacy.mountSettingsCategory(context);
}
