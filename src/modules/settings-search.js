// settings-search.js — what the settings search box is allowed to match.
//
// The nav tree only knows page names, so a plugin's own vocabulary ("upload",
// "visualizer", "threshold") was unreachable: a user searching for a setting had
// to already know which page it lives on. GET /plugins carries each plugin's
// name, description and its manifest settings declarations, which is exactly
// that vocabulary — folded in here as extra keywords on the pages that host it.

import { isPluginSettingVisible } from '../settings/plugin-view.js';

// Manifest setting names are PascalCase identifiers ("AutoUpload",
// "LengthThreshold"). Searching for "upload" should find them, so index the split
// words alongside the raw name.
function splitIdentifier(name) {
    return String(name)
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ');
}

// One lowercase blob per plugin: name, description, and each visible setting's name and
// description. Blob rather than a structure because the search is a substring
// test, and a structure would only be flattened at the point of use.
export function pluginKeywords(plugin) {
    if (!plugin) return '';
    const parts = [plugin.name, plugin.description, plugin.id];
    for (const [key, declaration] of Object.entries(plugin.settings || {})) {
        if (!isPluginSettingVisible(declaration)) continue;
        parts.push(key, splitIdentifier(key), declaration?.description);
    }
    return parts.filter(Boolean).join(' ').toLowerCase();
}

export function pluginListKeywords(plugins) {
    return (plugins || []).map(pluginKeywords).filter(Boolean).join(' ');
}

// A query is a set of words, all of which must appear somewhere. "shot upload"
// used to find nothing, because the whole string had to occur verbatim and no
// label contains it; the words are next to each other in the user's head, not in
// the text. Order does not matter and neither does where each word lands.
export function foldText(value) {
    return String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

export const SEARCH_ALIASES = Object.freeze({
    flowmultiplier: 'look-ahead lookahead flow multiplier weight volume stop drip',
    steam: 'milk froth wand purge',
    hotwater: 'tea americano',
    tempunit: 'celsius fahrenheit °c °f degrees',
    brightness: 'dim screen backlight',
    fontsize: 'text font zoom larger readable',
    wakelock: 'keep screen awake',
    usbchargermode: 'battery tablet charging',
    maint_cleaning: 'backflush detergent group',
    maint_descaling: 'limescale citric',
    maint_airpurge: 'empty drain travel ship',
    ble_scale: 'bluetooth weight',
    ble_machine: 'bluetooth connect',
    ble_grinder: 'grind',
    firmware: 'version',
    sounds: 'beep audio',
});

export function searchTokens(searchTerm) {
    return foldText(searchTerm).split(/\s+/).filter(Boolean);
}

// Everything a subcategory can be found by: its label, its id, the vocabulary
// of any plugin it hosts, and the words rendered on the page itself.
function haystack(subcat) {
    return foldText([subcat.name, subcat.id, subcat.keywords, subcat.pageText, SEARCH_ALIASES[subcat.settingsCategory]]
        .filter(Boolean).join(' '));
}

// The one predicate both the filter pass and the render pass use, so a term that
// surfaces a category always finds the same rows inside it.
export function subcategoryMatches(subcat, searchTerm) {
    const tokens = searchTokens(searchTerm);
    if (tokens.length === 0) return true;
    const text = haystack(subcat);
    return tokens.every(token => text.includes(token));
}

// Same rule for a main category, which has only its name to go on.
export function categoryMatches(name, searchTerm) {
    const tokens = searchTokens(searchTerm);
    if (tokens.length === 0) return true;
    const text = foldText(name);
    return tokens.every(token => text.includes(token));
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One alternation over every search word, rather than a pass per word: a second
// pass would match inside the <mark> markup the first one inserted. Longest word
// first, so where "temp" and "temperature" both match, the longer one claims the
// text. null when there is nothing to look for.
export function tokenPattern(searchTerm) {
    const tokens = searchTokens(searchTerm);
    if (tokens.length === 0) return null;
    const alternation = [...new Set(tokens)]
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join('|');
    return new RegExp(`(${alternation})`, 'gi');
}

/** The class the highlighter marks matches with, shared by both call sites. */
export const HIGHLIGHT_CLASS = 'bg-yellow-300 text-black';

// Wrap every occurrence of every search word, for text going into innerHTML.
export function highlightTokens(text, searchTerm) {
    const pattern = tokenPattern(searchTerm);
    if (!pattern) return text;
    return String(text).replace(pattern, `<mark class="${HIGHLIGHT_CLASS}">$1</mark>`);
}

// A page that rendered its loading or error placeholder instead of its own
// content — the Bengle pages fetch their machine state, so an index pass that
// runs before the first snapshot lands would otherwise cache "loading settings"
// as that page's entire vocabulary, permanently. Both placeholders are the only
// renders carrying these landmark roles.
export function isPlaceholderRender(html) {
    return /role="(?:status|alert)"/i.test(String(html || ''));
}

// Strip a rendered settings page down to the words a person would read, so the
// search can reach the copy on the page and not just its title. Tags, and the
// script/style bodies that would otherwise contribute code, are dropped.
export function textFromHtml(html) {
    return String(html || '')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

const HTML_TAG = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'source', 'wbr', 'col', 'area', 'embed', 'track', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon']);
const LABEL_CLASS = /\bclass="(?=[^"]*\bfont-semibold\b)(?=[^"]*\btext-\[30px\])[^"]*"/;
const I18N_KEY = /\bdata-i18n-key="([^"]+)"/;
const PROSE_CLASS = /\bclass="[^"]*\bfont-normal\b/;

export function settingLabelsFromHtml(html) {
    const labels = [];
    const open = [];
    for (const [, closing, name, attrs, selfClosing] of String(html || '').matchAll(HTML_TAG)) {
        const tag = name.toLowerCase();
        if (closing) {
            const index = open.map(entry => entry.tag).lastIndexOf(tag);
            if (index !== -1) open.length = index;
            continue;
        }
        const entry = { tag, isLabel: LABEL_CLASS.test(attrs), collected: false };
        const label = entry.isLabel ? entry : [...open].reverse().find(candidate => candidate.isLabel);
        const key = attrs.match(I18N_KEY)?.[1];
        if (key && label && !label.collected && !PROSE_CLASS.test(attrs)) {
            label.collected = true;
            if (!labels.includes(key)) labels.push(key);
        }
        if (!selfClosing && !VOID_TAGS.has(tag)) open.push(entry);
    }
    return labels;
}

export function matchingSettingLabels(labels, searchTerm, translate = (text) => text) {
    const tokens = searchTokens(searchTerm);
    if (tokens.length === 0) return [];
    return (labels || []).filter(key => {
        const text = foldText(`${key} ${translate(key)}`);
        return tokens.every(token => text.includes(token));
    });
}

export function settingsSearchResults(pages, searchTerm, translate = (text) => text) {
    const settingResults = [];
    const pageResults = [];
    for (const { mainCategory, mainLabel, pageLabel, subcategory } of pages) {
        const context = `${mainLabel} › ${pageLabel}`;
        const settings = matchingSettingLabels(subcategory.settingLabels, searchTerm, translate);
        settings.forEach(key => settingResults.push({
            mainCategory, category: subcategory.settingsCategory, title: translate(key), context, settingKey: key,
        }));
        const named = categoryMatches(mainLabel, searchTerm) || categoryMatches(pageLabel, searchTerm);
        if (named || (settings.length === 0 && subcategoryMatches(subcategory, searchTerm))) {
            pageResults.push({ mainCategory, category: subcategory.settingsCategory, title: pageLabel, context: mainLabel });
        }
    }
    return [...settingResults, ...pageResults];
}
